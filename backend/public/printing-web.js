/* ServicePay browser printing for the Logistics Partner dashboard. */
(function () {
  "use strict";
  var KEY = "sp_print_settings";
  var TYPES = [["receipt", "Receipt"], ["waybill", "Waybill"], ["label", "Parcel label"], ["barcode", "Barcode & QR code"]];
  var ROLL = [["80mm", "80mm thermal"], ["58mm", "58mm thermal"], ["a4", "A4"]];
  var LABELS = [["100x150", "Label 100 x 150mm"], ["100x100", "Label 100 x 100mm"], ["80x50", "Label 80 x 50mm"]];

  function load() {
    var s = {};
    try { s = JSON.parse(localStorage.getItem(KEY) || "{}"); } catch (e) { s = {}; }
    return { paper: s.paper || "80mm", label: s.label || "100x150", copies: s.copies || 1, autoPrint: !!s.autoPrint };
  }
  function save(s) { localStorage.setItem(KEY, JSON.stringify(s)); }
  function el(tag, props, children) {
    var node = document.createElement(tag);
    Object.keys(props || {}).forEach(function (k) {
      if (k === "click") node.addEventListener("click", props[k]); else node[k] = props[k];
    });
    (children || []).forEach(function (c) { node.appendChild(c); });
    return node;
  }
  function select(options, value) {
    var s = el("select");
    options.forEach(function (o) { s.appendChild(el("option", { value: o[0], textContent: o[1] })); });
    s.value = value;
    return s;
  }
  function field(label, control) { return el("div", {}, [el("label", { textContent: label }), control]); }
  function button(text, click, outline) { return el("button", { type: "button", className: outline ? "btn btn-out" : "btn", textContent: text, click: click }); }

  function modal(title) {
    var box = el("div", { className: "card" }, [el("h3", { textContent: title })]);
    box.style.cssText = "max-width:460px;width:92%;max-height:90vh;overflow:auto;margin:0;";
    var shade = el("div", {}, [box]);
    shade.style.cssText = "position:fixed;inset:0;background:rgba(0,0,0,.45);display:flex;align-items:center;justify-content:center;z-index:1000;";
    document.body.appendChild(shade);
    return { box: box, close: function () { shade.remove(); } };
  }

  function auth() { return { Authorization: "Bearer " + (localStorage.getItem("sp_lpn_token") || "") }; }

  function pdf(url, needsAuth) {
    return fetch(url, { headers: needsAuth ? auth() : {} }).then(function (r) {
      if (r.ok) return r.blob();
      return r.json().catch(function () { return {}; }).then(function (j) { throw new Error(j.message || "Unable to prepare the document."); });
    });
  }

  function record(id, data) {
    var headers = auth();
    headers["Content-Type"] = "application/json";
    return fetch("/api/printing/partner/" + encodeURIComponent(id) + "/events", { method: "POST", headers: headers, body: JSON.stringify(data) }).catch(function () {});
  }

  function printBlob(blob) {
    return new Promise(function (resolve, reject) {
      var frame = el("iframe", { src: URL.createObjectURL(blob) });
      frame.style.cssText = "position:fixed;right:0;bottom:0;width:1px;height:1px;border:0;";
      var timer = setTimeout(function () { reject(new Error("The print window did not open. Use Preview or Download PDF instead.")); }, 8000);
      frame.addEventListener("load", function () {
        setTimeout(function () {
          clearTimeout(timer);
          try { frame.contentWindow.focus(); frame.contentWindow.print(); resolve(); }
          catch (e) { reject(new Error("This browser cannot print directly. Use Preview or Download PDF.")); }
        }, 300);
      });
      document.body.appendChild(frame);
      setTimeout(function () { URL.revokeObjectURL(frame.src); frame.remove(); }, 120000);
    });
  }

  function download(blob, name) {
    var a = el("a", { href: URL.createObjectURL(blob), download: name });
    document.body.appendChild(a); a.click(); a.remove();
  }

  function open(id, tracking, docType) {
    var settings = load();
    var m = modal("Print " + tracking);
    var type = select(TYPES, docType || "receipt");
    var labelled = type.value === "label" || type.value === "barcode";
    var size = select(labelled ? LABELS.concat(ROLL) : ROLL, labelled ? settings.label : settings.paper);
    var copies = el("input", { type: "number", min: "1", max: "10", value: String(settings.copies) });
    var status = el("p", { textContent: "" });
    var history = el("p", { textContent: "" });
    history.style.fontSize = "12px";
    type.addEventListener("change", function () {
      var fixed = type.value === "label" || type.value === "barcode";
      var list = fixed ? LABELS.concat(ROLL) : ROLL;
      size.textContent = "";
      list.forEach(function (o) { size.appendChild(el("option", { value: o[0], textContent: o[1] })); });
      size.value = fixed ? settings.label : settings.paper;
    });
    function refresh() {
      fetch("/api/printing/partner/" + encodeURIComponent(id) + "/events", { headers: auth() }).then(function (r) { return r.json(); }).then(function (j) {
        var n = (j.data || []).filter(function (e) { return /PRINT/.test(e.action) && e.metadata.result !== "failed"; }).length;
        history.textContent = n ? "Sent to print " + n + " time(s) before. Printing again is recorded as a reprint." : "";
      }).catch(function () {});
    }
    function run(mode) {
      var n = Math.min(10, Math.max(1, parseInt(copies.value, 10) || 1));
      var url = "/api/printing/partner/" + encodeURIComponent(id) + "/document.pdf?type=" + type.value + "&size=" + size.value + "&copies=" + (mode === "print" || mode === "preview" ? n : 1);
      var name = "servicepay-" + type.value + "-" + tracking + ".pdf";
      var preview = mode === "preview" ? window.open("", "_blank") : null;
      var event = { docType: type.value, size: size.value, copies: n };
      status.textContent = "Preparing...";
      pdf(url, true).then(function (blob) {
        if (mode === "preview") {
          if (!preview) { download(blob, name); status.textContent = "Pop-up blocked, so the PDF was downloaded."; return; }
          preview.location.href = URL.createObjectURL(blob); status.textContent = ""; return;
        }
        if (mode === "print") {
          return printBlob(blob).then(function () {
            status.textContent = "Print window opened. Check the printer for the paper.";
            event.action = "print"; event.method = "browser"; event.result = "dialog_opened";
            return record(id, event).then(refresh);
          });
        }
        var file = new File([blob], name, { type: "application/pdf" });
        if (mode === "share" && navigator.canShare && navigator.canShare({ files: [file] })) {
          return navigator.share({ files: [file], title: name }).then(function () {
            status.textContent = "Shared.";
            event.action = "share"; event.method = "browser"; event.result = "completed";
            return record(id, event);
          });
        }
        download(blob, name);
        status.textContent = mode === "share" ? "This browser cannot share files. The PDF was downloaded." : "PDF downloaded.";
        event.action = "download"; event.method = "file"; event.result = "completed";
        return record(id, event);
      }).catch(function (e) {
        if (preview) preview.close();
        status.textContent = e && e.name === "AbortError" ? "Share cancelled." : e.message;
        if (mode === "print") { event.action = "print"; event.method = "browser"; event.result = "failed"; record(id, event); }
      });
    }
    [field("Document", type), field("Paper size", size), field("Copies", copies), history,
      button("Print", function () { run("print"); }), button("Preview", function () { run("preview"); }, true),
      button("Download PDF", function () { run("download"); }, true), button("Share", function () { run("share"); }, true),
      button("Close", m.close, true), status].forEach(function (n) { m.box.appendChild(n); });
    refresh();
  }

  function settings() {
    var s = load();
    var m = modal("Printer settings");
    var paper = select(ROLL, s.paper);
    var label = select(LABELS.concat(ROLL), s.label);
    var copies = el("input", { type: "number", min: "1", max: "10", value: String(s.copies) });
    var auto = el("input", { type: "checkbox", checked: s.autoPrint });
    auto.style.cssText = "width:18px;height:18px;margin-right:8px;";
    var status = el("p", { textContent: "" });
    function current() { return { paper: paper.value, label: label.value, copies: Math.min(10, Math.max(1, parseInt(copies.value, 10) || 1)), autoPrint: auto.checked }; }
    var note = el("p", { textContent: "The printer and connection (USB, Wi-Fi, LAN or Bluetooth) are chosen in your browser's print window. Install the printer on this computer or phone first." });
    note.style.fontSize = "12px";
    [field("Receipt and waybill paper", paper), field("Label and barcode paper", label), field("Copies", copies),
      el("label", {}, [auto, document.createTextNode("Open printing automatically after registering a delivery")]), note,
      button("Save", function () { save(current()); status.textContent = "Saved on this device."; }),
      button("Test print", function () {
        pdf("/api/printing/test-page.pdf?size=" + paper.value, false).then(printBlob).then(function () { status.textContent = "Print window opened. Check the printer for the test page."; }).catch(function (e) { status.textContent = e.message; });
      }, true),
      button("Close", m.close, true), status].forEach(function (n) { m.box.appendChild(n); });
  }

  function afterRegistration(id, tracking) { if (load().autoPrint) open(id, tracking); }

  window.SPPrint = { open: open, settings: settings, afterRegistration: afterRegistration };
})();
