"use strict";
/* Other-sports free tools: real engine cache via server, unavailable
   labelled, never invented. Calculators: exact maths, no feed. */
(function () {
  var titleEl = document.getElementById("ftOtherTitle");
  var bodyEl = document.getElementById("ftOtherBody");
  if (!titleEl || !bodyEl) return;
  var titles = { nba: "🏀 NBA form", tennis: "🎾 Tennis rankings & results", ufc: "🥊 UFC records & fixtures", f1: "🏎️ F1 standings" };
  function esc(s) { return String(s == null ? "" : s).replace(/[&<>"]/g, function (c) { return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]; }); }
  function unavailable(m) { bodyEl.innerHTML = '<div class="ft-unavailable">' + esc(m) + "</div>"; }
  function source(d) { return '<p class="ft-muted">Source: ' + esc(d.source) + ".</p>"; }
  function when(d) { return d ? new Date(d).toLocaleString("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }) : ""; }

  function renderNba(d) {
    var html = '<p class="ft-muted">Last-10 form from ' + d.sampleSize + " real finished games.</p>";
    html += '<div class="ft-rows">' + d.rows.slice(0, 15).map(function (r) {
      return '<div class="ft-row"><div><b>' + esc(r.team) + "</b><small>" + r.wins + "W · " + r.losses + 'L (last ' + r.sequence.length + ')</small></div><div class="ft-form">' +
        r.sequence.map(function (x) { return '<span class="ft-f ft-' + x + '">' + x + "</span>"; }).join("") + "</div></div>";
    }).join("") + "</div>";
    if (d.injuries && !d.injuries.available)
      html += '<div class="ft-unavailable" style="margin-top:14px">' + esc(d.injuries.reason) + "</div>";
    bodyEl.innerHTML = html + source(d);
  }
  function renderTennis(d) {
    var html = "";
    if (d.rows.length) {
      html += '<div class="ft-tablewrap"><table class="ft-table"><thead><tr><th>Rank</th><th>Player</th><th>Points</th></tr></thead><tbody>' +
        d.rows.map(function (r) { return "<tr><td>" + r.rank + "</td><td><b>" + esc(r.player) + "</b></td><td>" + (r.points == null ? "—" : r.points) + "</td></tr>"; }).join("") +
        "</tbody></table></div>";
    } else {
      html += '<div class="ft-unavailable">Rankings unavailable in the cached feed right now — nothing invented.</div>';
    }
    if (d.recent && d.recent.length) {
      html += '<p class="ft-muted">Recent real results</p><div class="ft-rows">' + d.recent.map(function (r) {
        return '<div class="ft-row"><div><b>' + esc(r.home) + " vs " + esc(r.away) + "</b><small>" + esc(when(r.date)) + (r.tournament ? " · " + esc(r.tournament) : "") + '</small></div><div class="ft-score">' + esc(r.score) + "</div></div>";
      }).join("") + "</div>";
    }
    bodyEl.innerHTML = html + source(d);
  }
  function renderUfc(d) {
    if (!d.rows.length) { unavailable("No upcoming UFC fixtures in the cached feed right now — nothing invented."); return; }
    bodyEl.innerHTML = '<div class="ft-rows">' + d.rows.map(function (r) {
      var rec = [r.homeRecord, r.awayRecord].filter(Boolean).join(" vs ");
      return '<div class="ft-row"><div><b>' + esc(r.home) + " vs " + esc(r.away) + "</b><small>" + esc(when(r.date)) + (r.event ? " · " + esc(r.event) : "") + '</small></div><div class="ft-score">' + esc(rec || "—") + "</div></div>";
    }).join("") + "</div>" + source(d);
  }
  var render = { nba: renderNba, tennis: renderTennis, ufc: renderUfc };

  function load(sport) {
    titleEl.textContent = titles[sport];
    bodyEl.innerHTML = '<p class="ft-muted">Loading real data…</p>';
    fetch("/api/free-tools/other/" + encodeURIComponent(sport))
      .then(function (r) { return r.json(); })
      .then(function (d) {
        if (!d.available) { unavailable(d.reason || "Unavailable right now — nothing invented."); return; }
        render[sport](d);
      })
      .catch(function () { unavailable("Could not load real data — nothing invented in its place."); });
  }
  document.querySelectorAll(".ft-otab").forEach(function (el) {
    el.addEventListener("click", function () {
      document.querySelectorAll(".ft-otab").forEach(function (t) { t.classList.toggle("on", t === el); });
      load(el.dataset.sport);
    });
  });
  load("nba");

  /* Calculators — exact maths from calculators.js */
  var calc = window.ProPredictCalculators;
  var oddsIn = document.getElementById("ftOddsIn"), oddsOut = document.getElementById("ftOddsOut");
  var stakeIn = document.getElementById("ftStakeIn"), legsIn = document.getElementById("ftLegsIn"), accaOut = document.getElementById("ftAccaOut");
  function runOdds() {
    var r = calc && calc.convertDecimalOdds(oddsIn.value);
    oddsOut.innerHTML = r
      ? "Decimal <b>" + r.decimal.toFixed(2) + "</b> = fractional <b>" + r.fractional + "</b> = American <b>" + r.american + "</b> · implied probability <b>" + r.impliedProbability + "%</b>"
      : "Enter decimal odds above 1.00.";
  }
  function runAcca() {
    var legs = String(legsIn.value).split(/[,\s]+/).filter(Boolean);
    var r = calc && calc.accumulator(stakeIn.value, legs);
    accaOut.innerHTML = r
      ? r.legs + " legs · total odds <b>" + r.totalOdds.toFixed(2) + "</b> · stake <b>" + r.stake + "</b> → payout <b>" + r.payout + "</b> (profit <b>" + r.profit + "</b>) · implied probability <b>" + r.impliedProbability + "%</b>"
      : "Enter a stake and leg odds above 1.00, comma separated.";
  }
  [oddsIn].forEach(function (el) { el.addEventListener("input", runOdds); });
  [stakeIn, legsIn].forEach(function (el) { el.addEventListener("input", runAcca); });
  runOdds(); runAcca();
})();
