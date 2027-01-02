// Public graded record — real settled picks only, honest building state.
// Also wires the dashboard accuracy tiles to the same /api/record data,
// so the headline number can never disagree with the public record.
(function () {
  var wl = document.getElementById("recordWL");
  if (!wl) return;
  var acc = document.getElementById("recordAccuracy");
  var roi = document.getElementById("recordROI");
  var note = document.getElementById("recordNote");
  var settledEl = document.getElementById("recordSettled");
  var list = document.getElementById("recordRecent");
  var sports = document.getElementById("recordBySport");
  var markets = document.getElementById("recordByMarket");
  var calibration = document.getElementById("recordCalibration");
  function esc(s) {
    return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }
  function setText(id, text) {
    var el = document.getElementById(id);
    if (el) el.textContent = text;
  }
  function prettyName(s) {
    var special = { nhl: "NHL", nfl: "NFL", mma: "MMA", mlb: "MLB",
      rugbyunion: "Rugby Union", rugbyleague: "Rugby League",
      tabletennis: "Table Tennis" };
    if (special[s]) return special[s];
    return String(s).replace(/_/g, " ").replace(/\b\w/g, function (c) {
      return c.toUpperCase();
    });
  }
  function bucketRows(obj) {
    var names = Object.keys(obj || {}).filter(function (s) { return obj[s].settled; });
    names.sort(function (a, b) { return obj[b].settled - obj[a].settled; });
    return names.length ? names.map(function (s) {
      var b = obj[s];
      var small = b.settled < 10 ? " · small sample" : "";
      return "<div class='record-row'><span>" + esc(prettyName(s)) + " (" + b.settled +
        " settled" + small + ")</span><b>" + b.wins + "–" + b.losses +
        " · " + b.accuracy + "%</b></div>";
    }).join("") : "<p class='emerald-muted'>No settled picks yet.</p>";
  }
  fetch("/api/record").then(function (r) { return r.json(); }).then(function (d) {
    var o = d.overall || {};
    wl.textContent = o.settled ? o.wins + "–" + o.losses : "W–L";
    acc.textContent = o.settled ? o.accuracy + "%" : "—";
    roi.textContent = o.roiPicks ? (o.roi > 0 ? "+" : "") + o.roi + "%" : "—";
    if (settledEl) {
      settledEl.textContent = o.settled
        ? "Accuracy on " + o.settled + " settled picks (" + o.wins + "W–" +
          o.losses + "L)" +
          (o.avgProbability != null
            ? " · average model probability " + o.avgProbability +
              "% — safe-market picks, not even-odds picks."
            : ".")
        : "Accuracy on settled picks.";
    }
    note.textContent = d.note || "Building the graded record.";
    setText("perfAccuracy", o.settled ? o.accuracy + "%" : "—");
    setText("perfAccuracyNote", o.settled
      ? o.wins + "W–" + o.losses + "L · " + o.settled + " settled"
      : "Building graded record");
    setText("perfTotal", o.picks != null ? String(o.picks) : "—");
    setText("perfTotalNote", o.settled != null
      ? o.settled + " settled · " + (o.pending || 0) + " pending"
      : "Settled + pending official picks");
    setText("perfROI", o.roiPicks && o.roi != null
      ? (o.roi > 0 ? "+" : "") + o.roi + "%" : "—");
    setText("perfROINote", o.roiPicks
      ? "Flat 1u at recorded bookmaker odds (" + o.roiPicks + " priced picks)"
      : "No priced picks yet — no ROI claimed");
    setText("perfWinRate", o.settled ? o.accuracy + "%" : "—");
    if (sports) sports.innerHTML = bucketRows(d.bySport);
    if (markets) markets.innerHTML = bucketRows(d.byMarket);
    if (calibration) {
      var bands = (d.calibration || []).filter(function (c) { return c.settled; });
      calibration.innerHTML = bands.length ? bands.map(function (c) {
        var width = Math.max(0, Math.min(100, c.actual || 0));
        return "<div class='record-row'><span>" + esc(c.band) + " (" + c.settled +
          " settled)<br><span style='display:inline-block;height:8px;border-radius:4px;" +
          "background:#2ee6a8;width:" + width + "%;min-width:2px'></span></span><b>" +
          "predicted " + c.predicted + "% → actual " + c.actual + "%</b></div>";
      }).join("") : "<p class='emerald-muted'>No settled picks yet.</p>";
    }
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
