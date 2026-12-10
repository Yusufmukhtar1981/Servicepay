const { once } = require("node:events");
const profitAnalytics = require("../services/profitAnalytics.service");

const endpoint = (fn) => async (req, res) => {
  try {
    const data = await fn(req);
    return res.json({ success: true, data });
  } catch (error) {
    const status = error.statusCode || 503;
    return res.status(status).json({
      success: false,
      message: error.statusCode
        ? error.message
        : "Profit analytics reporting is temporarily unavailable.",
    });
  }
};

exports.overview = endpoint((req) => profitAnalytics.getOverview(req.query));
exports.customers = endpoint((req) => profitAnalytics.getCustomers(req.query));
exports.customerTransactions = endpoint((req) =>
  profitAnalytics.getCustomerTransactions(req.params.customerId, req.query),
);
exports.transactions = endpoint((req) =>
  profitAnalytics.getTransactions(req.query),
);

function formatLagosDateTime(iso) {
  if (!iso) return "";
  const shifted = new Date(new Date(iso).getTime() + 3600 * 1000);
  return shifted.toISOString().replace("T", " ").slice(0, 19) + " WAT";
}

function sanitizeExcelText(v) {
  if (typeof v !== "string") return v;
  if (/^[\s\u0000-\u001f]*[=+\-@]/u.test(v)) return "'" + v;
  return v;
}

exports.exportReport = async (req, res) => {
  let pdfDoc;
  try {
    const format = String(req.query.format || "xlsx").trim().toLowerCase();
    const reportType = String(req.query.reportType || "transactions")
      .trim()
      .toLowerCase();

    if (!["xlsx", "pdf"].includes(format)) {
      return res.status(400).json({
        success: false,
        message: "Choose Excel (xlsx) or PDF (pdf) export format.",
      });
    }
    if (!["customers", "transactions"].includes(reportType)) {
      return res.status(400).json({
        success: false,
        message: "Choose customers or transactions reportType.",
      });
    }

    // Validate all query filters before setting headers
    profitAnalytics.parseFilters(req.query);

    const isCustomers = reportType === "customers";
    const headers = isCustomers
      ? [
          "Customer Name",
          "Customer ID",
          "Phone Number",
          "Total Transactions",
          "Verified Tx",
          "Unverified Tx",
          "Total Amount Paid (NGN)",
          "Total Provider Cost (NGN)",
          "Total Profit Generated (NGN)",
        ]
      : [
          "Transaction Reference",
          "Customer",
          "Phone",
          "Service",
          "Amount Paid (NGN)",
          "Provider Cost (NGN)",
          "Net Profit (NGN)",
          "Status",
          "Profit Verification",
          "Date & Time (WAT)",
        ];

    const rowValues = isCustomers
      ? (r) => [
          sanitizeExcelText(r.customerName),
          sanitizeExcelText(r.customerId),
          sanitizeExcelText(r.phone),
          r.totalTransactions,
          r.verifiedTransactions,
          r.unverifiedTransactions,
          r.totalAmountPaid,
          r.totalProviderCost,
          r.totalProfitGenerated,
        ]
      : (r) => [
          sanitizeExcelText(r.reference),
          sanitizeExcelText(r.customerName),
          sanitizeExcelText(r.phone),
          sanitizeExcelText(r.serviceType),
          r.amountPaid,
          r.providerCost === null ? "Unverified Profit" : r.providerCost,
          r.netProfit === null ? "Unverified Profit" : r.netProfit,
          sanitizeExcelText(r.status),
          sanitizeExcelText(r.profitLabel),
          formatLagosDateTime(r.createdAt),
        ];

    const cancelled = new AbortController();
    res.once("close", () => {
      if (!res.writableFinished) cancelled.abort();
    });

    const dateStamp = new Date(Date.now() + 3600 * 1000).toISOString().slice(0, 10);
    const filename = `ServicePay-${isCustomers ? "Customer-Profit" : "Transaction-Profit"}-${dateStamp}.${format}`;
    res.set("Cache-Control", "no-store");
    res.attachment(filename);

    const rows = profitAnalytics.streamExportRows(reportType, req.query);

    if (format === "xlsx") {
      const Excel = require("exceljs");
      res.type("application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
      const book = new Excel.stream.xlsx.WorkbookWriter({
        stream: res,
        useStyles: true,
        useSharedStrings: false,
      });
      const sheet = book.addWorksheet(
        isCustomers ? "Customer Profit Report" : "Transaction Profit History",
        { views: [{ state: "frozen", ySplit: 1 }] },
      );
      sheet.columns = headers.map(() => ({ width: 22 }));
      const headerRow = sheet.addRow(headers);
      headerRow.font = { bold: true };
      headerRow.commit();

      const currencyCols = isCustomers ? [7, 8, 9] : [5, 6, 7];
      for (const colIdx of currencyCols) {
        sheet.getColumn(colIdx).numFmt = "#,##0.00";
      }

      for await (const row of rows) {
        if (res.destroyed) throw new Error("Profit export cancelled");
        sheet.addRow(rowValues(row)).commit();
        if (res.writableNeedDrain) {
          await once(res, "drain", { signal: cancelled.signal });
        }
      }
      sheet.commit();
      return await book.commit();
    }

    // PDF export
    const PDFDocument = require("pdfkit");
    const doc = new PDFDocument({ size: "A4", layout: "landscape", margin: 24 });
    pdfDoc = doc;
    res.type("application/pdf");
    doc.pipe(res);

    doc
      .fontSize(15)
      .font("Helvetica-Bold")
      .text(
        isCustomers
          ? "ServicePay Customer Profit Report"
          : "ServicePay Transaction Profit History",
      );
    doc
      .fontSize(8.5)
      .font("Helvetica")
      .text(
        `Generated: ${formatLagosDateTime(new Date().toISOString())} | Formula: Net Profit = Customer Amount Paid - Actual Provider Cost. Missing provider costs are marked Unverified Profit.`,
      );
    doc.moveDown(0.75);

    const weights = isCustomers
      ? [120, 115, 85, 55, 55, 55, 85, 85, 90]
      : [115, 95, 75, 65, 65, 75, 75, 65, 75, 95];
    const weightSum = weights.reduce((a, b) => a + b, 0);
    const widths = weights.map((w) => (w * (doc.page.width - 48)) / weightSum);

    const renderRow = (cells, isHeader = false) => {
      doc.font(isHeader ? "Helvetica-Bold" : "Helvetica").fontSize(7.2);
      const texts = cells.map((v) =>
        typeof v === "number" && !Number.isInteger(v)
          ? v.toFixed(2)
          : String(v ?? ""),
      );
      const height = Math.max(
        18,
        ...texts.map((t, i) => doc.heightOfString(t, { width: widths[i] - 4 }) + 6),
      );
      if (!isHeader && doc.y + height > doc.page.height - 24) {
        doc.addPage();
        renderRow(headers, true);
      }
      const y = doc.y;
      let x = 24;
      texts.forEach((t, i) => {
        doc
          .font(isHeader ? "Helvetica-Bold" : "Helvetica")
          .fontSize(7.2)
          .text(t, x, y, { width: widths[i] - 4, height: height - 4 });
        x += widths[i];
      });
      doc.y = y + height;
    };

    renderRow(headers, true);
    for await (const row of rows) {
      if (res.destroyed) throw new Error("Profit export cancelled");
      renderRow(rowValues(row));
      if (doc.isPaused()) {
        await once(doc, "resume", { signal: cancelled.signal });
      }
    }
    doc.end();
  } catch (error) {
    pdfDoc?.destroy();
    if (!res.headersSent) {
      return res.status(error.statusCode || 503).json({
        success: false,
        message: error.statusCode
          ? error.message
          : "Profit analytics export is temporarily unavailable.",
      });
    }
    res.destroy();
  }
};
