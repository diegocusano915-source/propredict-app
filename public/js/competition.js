// ==========================================================
// ProPredict — Multi-Sport Probability Intelligence Dashboard
// SPLIT BUILD — /public/js/competition.js
// PURPOSE: Competition dropdown population + team analysis availability
// REQUIRES: app-state.js, helpers.js, dom.js, auth.js
// ==========================================================

window.addOption = function addOption(value, text) {
  if (!window.DOM.competitionSelect) return;

  const option = document.createElement("option");
  option.value = value;
  option.textContent = text;
  window.DOM.competitionSelect.appendChild(option);
};

window.updateCompetitionOptions = function updateCompetitionOptions() {

  if (!window.DOM.competitionSelect) return;

  window.DOM.competitionSelect.innerHTML = "";

  if (window.currentSport === "football") {

    // Freemium data plan: only leagues the free API actually
    // serves. Paid/other codes used to error and burn quota.
    window.addOption("PL", "Premier League");
    window.addOption("PD", "La Liga");
    window.addOption("SA", "Serie A");
    window.addOption("BL1", "Bundesliga");
    window.addOption("FL1", "Ligue 1");
    window.addOption("ELC", "Championship");

  } else if (window.currentSport === "basketball") {
    // Basketball: NBA + NCAA only (real freemium data, cached).
    window.addOption("NBA", "NBA");
    window.addOption("NCAAB", "NCAA");
  } else if (window.currentSport === "nfl") {
    window.addOption("NFL", "NFL");
  } else if (window.currentSport === "nhl") {
    window.addOption("NHL", "NHL");
  } else if (window.currentSport === "rugbyleague") {
    window.addOption("NRL", "NRL");
  } else if (window.currentSport === "rugbyunion") {
    // Rugby union: ESPN freemium competitions only, cached.
    window.addOption("TOP14", "Top 14");
    window.addOption("PREMIERSHIP", "Premiership");
    window.addOption("URC", "United Rugby Championship");
    window.addOption("CHAMPIONS", "Champions Cup");
    window.addOption("SIXNATIONS", "Six Nations");
    window.addOption("SUPERRUGBY", "Super Rugby Pacific");
  } else if (window.currentSport === "mlb") {
    window.addOption("MLB", "MLB");
  } else if (window.currentSport === "tennis") {
    window.addOption("ATP", "ATP");
    window.addOption("WTA", "WTA");
  } else if (window.currentSport === "darts") {
    window.addOption("PDC", "PDC");
  } else if (window.currentSport === "mma") {
    window.addOption("UFC", "UFC");
    window.addOption("PFL", "PFL");
  } else if (window.currentSport === "golf") {
    // Golf: PGA Tour + DP World Tour + LPGA (real freemium data, cached).
    window.addOption("PGA", "PGA Tour");
    window.addOption("EUR", "DP World Tour");
    window.addOption("LPGA", "LPGA");
  } else if (window.currentSport === "tabletennis") {
    // Table tennis: WTT senior singles only (real freemium data, cached).
    window.addOption("MS", "Men's Singles (WTT)");
    window.addOption("WS", "Women's Singles (WTT)");
  }

  // ✅ Force-select first option to avoid stale values (mobile-safe)
  const first = window.DOM.competitionSelect.options[0];
  if (first) {
    window.DOM.competitionSelect.value = first.value;
    window.currentCompetition = first.value;
  } else {
    window.currentCompetition = "";
  }

  // Team analysis availability
  if (window.currentSport === "football") {
    if (typeof window.loadTeams === "function") {
      window.loadTeams(window.currentCompetition);
    }
  } else {
    if (window.DOM.teamSelect) {
      window.DOM.teamSelect.innerHTML = `<option value="">Football Only</option>`;
    }

    if (window.DOM.teamAnalysisContainer) {
      window.DOM.teamAnalysisContainer.innerHTML =
        `<p class="placeholder">Team analysis available for football only.</p>`;
    }
  }
};
