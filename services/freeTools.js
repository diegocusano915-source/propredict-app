"use strict";
/* Free tools (football injuries + form) — real data only.
   Form is computed from real finished matches (football-data.org,
   shared queue + persistent cache in server.js).
   Injuries: the current free football-data.org plan has no injuries
   endpoint, so injuries are reported unavailable — never invented,
   never scraped. Unlocks only with a real injuries data source. */

const FREE_TOOL_COMPETITIONS = {
  PL: "Premier League",
  PD: "La Liga",
  SA: "Serie A",
  BL1: "Bundesliga",
  FL1: "Ligue 1",
  ELC: "Championship",
};

function injuriesUnavailable(teamId) {
  return {
    available: false,
    tool: "injuries",
    teamId: Number(teamId) || null,
    reason:
      "Injuries unavailable on the current free data plan. " +
      "ProPredict does not invent team news — this unlocks with a real injuries source.",
    players: [],
  };
}

/* matches: football-data.org match objects (any order).
   Returns null when there is no usable finished-match data. */
function computeForm(matches, teamId, limit = 10) {
  const id = Number(teamId);
  if (!Number.isInteger(id) || id <= 0 || !Array.isArray(matches)) return null;
  const finished = matches
    .filter(
      (m) =>
        m &&
        m.score &&
        m.score.fullTime &&
        m.score.fullTime.home != null &&
        m.score.fullTime.away != null &&
        (m.homeTeam?.id === id || m.awayTeam?.id === id)
    )
    .sort((a, b) => String(b.utcDate || "").localeCompare(String(a.utcDate || "")))
    .slice(0, limit);
  if (!finished.length) return null;

  const results = finished.map((m) => {
    const isHome = m.homeTeam.id === id;
    const goalsFor = isHome ? m.score.fullTime.home : m.score.fullTime.away;
    const goalsAgainst = isHome ? m.score.fullTime.away : m.score.fullTime.home;
    return {
      date: m.utcDate || null,
      competition: m.competition?.name || null,
      opponent: (isHome ? m.awayTeam?.name : m.homeTeam?.name) || "Unknown",
      venue: isHome ? "H" : "A",
      goalsFor,
      goalsAgainst,
      result: goalsFor > goalsAgainst ? "W" : goalsFor === goalsAgainst ? "D" : "L",
    };
  });

  const sum = (rows, key) => rows.reduce((n, r) => n + r[key], 0);
  const last5 = results.slice(0, 5);
  return {
    available: true,
    tool: "form",
    teamId: id,
    sampleSize: results.length,
    sequence: results.map((r) => r.result), // most recent first
    last5: {
      sequence: last5.map((r) => r.result),
      wins: last5.filter((r) => r.result === "W").length,
      draws: last5.filter((r) => r.result === "D").length,
      losses: last5.filter((r) => r.result === "L").length,
      goalsFor: sum(last5, "goalsFor"),
      goalsAgainst: sum(last5, "goalsAgainst"),
    },
    goalsFor: sum(results, "goalsFor"),
    goalsAgainst: sum(results, "goalsAgainst"),
    results,
    source: "football-data.org finished matches (cached)",
  };
}

module.exports = { FREE_TOOL_COMPETITIONS, injuriesUnavailable, computeForm };
