// Public graded record — real settled picks only, honest building state.
(function () {
  var wl = document.getElementById("recordWL");
  if (!wl) return;
  var acc = document.getElementById("recordAccuracy");
  var roi = document.getElementById("recordROI");
  var note = document.getElementById("recordNote");
  var list = document.getElementById("recordRecent");
  var sports = document.getElementById("recordBySport");
  function esc(s) {
    return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }
  fetch("/api/record").then(function (r) { return r.json(); }).then(function (d) {
    var o = d.overall || {};
    wl.textContent = o.settled ? o.wins + "–" + o.losses : "W–L";
    acc.textContent = o.settled ? o.accuracy + "%" : "—";
    roi.textContent = o.roiPicks ? (o.roi > 0 ? "+" : "") + o.roi + "%" : "—";
    note.textContent = d.note || "Building the graded record.";
    var bySport = d.bySport || {};
    var names = Object.keys(bySport).filter(function (s) { return bySport[s].settled; });
    sports.innerHTML = names.length ? names.map(function (s) {
      var b = bySport[s];
      return "<div class='record-row'><span>" + esc(s) + "</span><b>" +
        b.wins + "–" + b.losses + " · " + b.accuracy + "%</b></div>";
    }).join("") : "";
    var recent = d.recent || [];
    list.innerHTML = recent.length ? recent.slice(0, 10).map(function (p) {
      var badge = p.result === "win" ? "✅" : p.result === "loss" ? "❌" : "↩️";
      return "<div class='record-row'><span>" + badge + " " + esc(p.match) +
        " — " + esc(p.market) + " (" + esc(p.probability) + "%)</span><b>" +
        esc(p.finalScore || "") + "</b></div>";
    }).join("") : "<p class='emerald-muted'>No settled picks yet — official picks are recorded before kickoff and graded after the real result.</p>";
  }).catch(function () {
    note.textContent = "Building the graded record — record temporarily unavailable.";
  });
})();
