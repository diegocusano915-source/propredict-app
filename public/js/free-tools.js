"use strict";
/* Free tools hub: real form from /api/free-tools/form/:teamId,
   injuries availability from /api/free-tools/injuries/:teamId.
   No sample data — unavailable is shown as unavailable. */
(function () {
  var leagueEl = document.getElementById("ftLeague");
  var teamEl = document.getElementById("ftTeam");
  var titleEl = document.getElementById("ftPanelTitle");
  var bodyEl = document.getElementById("ftPanelBody");
  var tool = "form";

  function esc(s) {
    return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }
  function unavailable(msg) {
    bodyEl.innerHTML = '<div class="ft-unavailable">' + esc(msg) + "</div>";
  }

  function loadTeams() {
    teamEl.innerHTML = '<option value="">Loading teams…</option>';
    fetch("/api/league-teams/" + encodeURIComponent(leagueEl.value))
      .then(function (r) { return r.json(); })
      .then(function (teams) {
        if (!Array.isArray(teams) || !teams.length) {
          teamEl.innerHTML = '<option value="">Teams unavailable</option>';
          unavailable("Team list unavailable right now — no data is invented to fill the gap.");
          return;
        }
        teamEl.innerHTML = teams
          .map(function (t) { return '<option value="' + esc(t.id) + '">' + esc(t.name) + "</option>"; })
          .join("");
        loadTool();
      })
      .catch(function () {
        teamEl.innerHTML = '<option value="">Teams unavailable</option>';
        unavailable("Team list unavailable right now — no data is invented to fill the gap.");
      });
  }

  function renderForm(d) {
    var pills = d.last5.sequence
      .map(function (r) { return '<span class="ft-f ft-' + r + '">' + r + "</span>"; })
      .join("");
    var rows = d.results
      .map(function (r) {
        var when = r.date ? new Date(r.date).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" }) : "";
        return (
          '<div class="ft-row"><div><b>' + esc(r.venue === "H" ? "vs " : "at ") + esc(r.opponent) +
          "</b><small>" + esc(when) + (r.competition ? " · " + esc(r.competition) : "") +
          '</small></div><div class="ft-score">' + r.goalsFor + " – " + r.goalsAgainst + " · " + r.result + "</div></div>"
        );
      })
      .join("");
    bodyEl.innerHTML =
      '<p class="ft-muted">Last five (most recent first): ' + d.last5.wins + "W · " + d.last5.draws +
      "D · " + d.last5.losses + "L — scored " + d.last5.goalsFor + ", conceded " + d.last5.goalsAgainst +
      ". Sample: " + d.sampleSize + " finished matches.</p>" +
      '<div class="ft-form">' + pills + '</div><div class="ft-rows">' + rows + "</div>" +
      '<p class="ft-muted">Source: ' + esc(d.source) + ".</p>";
  }

  function loadTool() {
    var teamId = teamEl.value;
    titleEl.textContent = tool === "form" ? "📈 Team form" : "🩹 Injuries";
    if (!teamId) { bodyEl.innerHTML = '<p class="ft-muted">Pick a team first.</p>'; return; }
    bodyEl.innerHTML = '<p class="ft-muted">Loading real data…</p>';
    fetch("/api/free-tools/" + tool + "/" + encodeURIComponent(teamId))
      .then(function (r) { return r.json().then(function (d) { return { ok: r.ok, d: d }; }); })
      .then(function (x) {
        if (tool === "injuries") {
          unavailable(x.d.reason || "Injuries unavailable on the current free data plan.");
          return;
        }
        if (!x.ok || !x.d.available) {
          unavailable(x.d.error || x.d.reason || "Form unavailable for this team right now.");
          return;
        }
        renderForm(x.d);
      })
      .catch(function () { unavailable("Could not load real data right now — nothing invented in its place."); });
  }

  document.querySelectorAll(".ft-tab").forEach(function (el) {
    el.addEventListener("click", function () {
      tool = el.dataset.tool;
      document.querySelectorAll(".ft-tab").forEach(function (t) { t.classList.toggle("on", t === el); });
      loadTool();
    });
  });
  leagueEl.addEventListener("change", loadTeams);
  teamEl.addEventListener("change", loadTool);
  loadTeams();
})();
