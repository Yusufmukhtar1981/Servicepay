const revenue = require("../services/revenueAccount.service");
const { Readable } = require("node:stream");
const { pipeline } = require("node:stream/promises");
const { once } = require("node:events");
const HEADERS = ["Transaction ID","Customer Name","Service","Customer Payment","Provider Cost","Gross Profit","Fees","Commissions","Other Direct Costs","Net Profit","Date","Status","Accounting Status","Verified Company Revenue"];
const values = r => [r.reference || r.transactionId,r.customerName,r.serviceType,r.customerPayment,r.providerCost,r.grossProfit,r.fees,r.commissions,r.otherDirectCosts,r.netProfit,r.date,r.status,r.accountingStatus,r.companyRevenue];
const endpoint = fn => async (req,res) => {
  try { return res.json({ success: true, data: await fn(req) }); }
  catch (e) { return res.status(e.statusCode || 503).json({ success: false, message: e.statusCode ? e.message : "Revenue reporting is temporarily unavailable." }); }
};
exports.summary = endpoint(req => revenue.summary(req.query));
exports.transactions = endpoint(req => revenue.transactions(req.query));
exports.ledger = endpoint(req => revenue.ledger(req.query));
exports.reconcile = endpoint(req => revenue.reconcile(req.user));
const csv = v => {
  let s = v === null ? "UNCONFIRMED" : String(v ?? "");
  if (typeof v === "string" && /^[\s\u0000-\u001f]*[=+\-@]/u.test(s)) s = "'" + s;
  return '"' + s.replaceAll('"','""') + '"';
};
exports.export = async (req,res) => {
  let document;
  try {
    const format = req.query.format;
    if (!["csv","xlsx","pdf"].includes(format)) return res.status(400).json({ success:false,message:"Choose CSV, Excel or PDF." });
    revenue.filters(req.query);
    const cancelled = new AbortController();
    res.once("close", () => { if (!res.writableFinished) cancelled.abort(); });
    const rows = revenue.exportRows(req.query);
    res.set("Cache-Control","no-store");
    res.attachment("Servicepay-Revenue-" + new Date().toISOString().slice(0,10) + "." + format);
    if (format === "csv") {
      res.type("text/csv; charset=utf-8");
      async function* csvLines() {
        yield "\ufeff" + HEADERS.map(csv).join(",") + "\r\n";
        for await (const row of rows) yield values(row).map(csv).join(",") + "\r\n";
      }
      return await pipeline(Readable.from(csvLines()), res);
    }
    if (format === "xlsx") {
      const Excel = require("exceljs");
      res.type("application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
      const book = new Excel.stream.xlsx.WorkbookWriter({ stream: res, useStyles: true, useSharedStrings: false });
      const sheet = book.addWorksheet("Revenue Account", { views: [{state:"frozen",ySplit:1}] });
      sheet.columns = HEADERS.map(() => ({ width: 23 }));
      const header = sheet.addRow(HEADERS); header.font={bold:true}; header.commit();
      for(let column=4;column<=10;column++) sheet.getColumn(column).numFmt="#,##0.00";
      sheet.getColumn(14).numFmt="#,##0.00";
      for await (const row of rows) {
        if (res.destroyed) throw new Error("Revenue download cancelled");
        sheet.addRow(values(row).map(v=>v===null?"UNCONFIRMED":v)).commit();
        if (res.writableNeedDrain) await once(res, "drain", { signal: cancelled.signal });
      }
      sheet.commit();
      return await book.commit();
    }
    const PDF = require("pdfkit"); const doc = new PDF({size:"A3",layout:"landscape",margin:24});
    document = doc;
    res.type("application/pdf"); doc.pipe(res);
    doc.fontSize(17).text("Servicepay Revenue Account");
    doc.fontSize(9).text("Amounts in NGN. Customer payments are sales, not company revenue. UNCONFIRMED means no verified historical evidence. Marketplace income excludes delivery and merchant principal; net profit remains unknown without cost evidence.");
    doc.moveDown();
    const weights=[112,120,67,82,82,82,65,80,80,82,135,85,120,90];
    const widthSum=weights.reduce((a,b)=>a+b,0);
    const widths=weights.map(w=>w*(doc.page.width-48)/widthSum);
    function line(cells,header=false) {
      doc.font(header?"Helvetica-Bold":"Helvetica").fontSize(7);
      const texts=cells.map(v=>v===null?"UNCONFIRMED":String(v));
      const height=Math.max(24,...texts.map((v,i)=>doc.heightOfString(v,{width:widths[i]-4})+6));
      if(!header&&doc.y+height>doc.page.height-24){doc.addPage();line(HEADERS,true);}
      const y=doc.y;let x=24;
      texts.forEach((v,i)=>{doc.font(header?"Helvetica-Bold":"Helvetica").fontSize(7).text(v,x,y,{width:widths[i]-4,height:height-4});x+=widths[i];});
      doc.y=y+height;
    }
    line(HEADERS,true);
    for await (const row of rows) {
      if (res.destroyed) throw new Error("Revenue download cancelled");
      line(values(row));
      // PDFKit flushes pages to the response; honour pipe backpressure.
      if (doc.isPaused()) await once(doc, "resume", { signal: cancelled.signal });
    }
    doc.end();
  } catch(e) {
    document?.destroy();
    if (!res.headersSent) res.status(e.statusCode||503).json({success:false,message:e.statusCode?e.message:"Revenue export unavailable."});
    else res.destroy();
  }
};
