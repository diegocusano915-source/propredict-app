"use strict";
/* Other-sports free tools — real-data gate.
   NBA / tennis / UFC summaries are computed ONLY from the raw data
   the existing engines already cached (persistentCache). This module
   makes no upstream calls and invents nothing: no cache, no tool —
   the endpoint labels it unavailable. F1 has no verified free source
   in the product yet, and NBA injuries have no real source either;
   both stay unavailable until a real feed is verified. */

function unavailable(sport, reason) {
  return { available: false, sport, reason, rows: [] };
}

const F1_UNAVAILABLE =
  "F1 standings unavailable — no verified free F1 data source in ProPredict yet. " +
  "Nothing invented; this unlocks only when a real source checks out.";
const NBA_INJURIES_UNAVAILABLE =
  "NBA injuries unavailable — no real injuries source on the current data plan. " +
  "ProPredict does not invent team news.";

/* schedule: { results:[{home,away,homeScore,awayScore,playedOn}],
   fixtures:[{home,away,date}] } from the basketball engine cache. */
function summarizeNba(schedule) {
  const results = schedule?.results || [];
  if (!results.length) return null;
  const teams = new Map();
  const sorted = [...results].sort((a, b) =>
    String(b.playedOn || "").localeCompare(String(a.playedOn || "")));
  for (const r of sorted) {
    for (const [name, gf, ga] of [
      [r.home, r.homeScore, r.awayScore],
      [r.away, r.awayScore, r.homeScore],
    ]) {
      if (!name || gf == null || ga == null) continue;
      if (!teams.has(name)) teams.set(name, []);
      const list = teams.get(name);
      if (list.length < 10) list.push(gf > ga ? "W" : "L");
    }
  }
  const rows = [...teams.entries()]
    .map(([team, seq]) => ({
      team,
      sequence: seq,
      wins: seq.filter((x) => x === "W").length,
      losses: seq.filter((x) => x === "L").length,
    }))
    .sort((a, b) => b.wins - a.wins || a.team.localeCompare(b.team));
  if (!rows.length) return null;
  return {
    available: true, sport: "nba", tool: "nba-form",
    sampleSize: results.length, rows,
    injuries: { available: false, reason: NBA_INJURIES_UNAVAILABLE, players: [] },
    source: "NBA schedule/results feed via existing engine cache",
  };
}

/* data: { results, fixtures, rankings } from the tennis engine cache.
   Rankings are shown only when the cached feed actually carries them. */
function summarizeTennis(data) {
  const results = data?.results || [];
  const rankings = data?.rankings || {};
  const rankRows = Object.values(rankings)
    .filter((r) => r && r.name && r.rank != null)
    .sort((a, b) => a.rank - b.rank)
    .slice(0, 20)
    .map((r) => ({ rank: r.rank, player: r.name, points: r.points ?? null }));
  if (!results.length && !rankRows.length) return null;
  const recent = [...results]
    .sort((a, b) => String(b.playedOn || "").localeCompare(String(a.playedOn || "")))
    .slice(0, 10)
    .map((r) => ({
      date: r.playedOn || null, tournament: r.tournament || null,
      home: r.home, away: r.away,
      score: `${r.homeSets} – ${r.awaySets}`,
    }));
  return {
    available: true, sport: "tennis", tool: "tennis-rankings-results",
    sampleSize: results.length, rows: rankRows, recent,
    rankingsAvailable: rankRows.length > 0,
    source: "ESPN tennis scoreboard/rankings via existing engine cache",
  };
}

/* data: { results, fixtures, records } from the MMA engine cache.
   Records are the feed's own W-L-D summaries, never computed here. */
function summarizeUfc(data) {
  const fixtures = data?.fixtures || [];
  const records = data?.records || {};
  if (!fixtures.length && !Object.keys(records).length) return null;
  const rows = [...fixtures]
    .sort((a, b) => String(a.date || "").localeCompare(String(b.date || "")))
    .slice(0, 12)
    .map((f) => ({
      date: f.date || null, event: f.event || null,
      home: f.home, away: f.away,
      homeRecord: f.homeRecord
        ? `${f.homeRecord.wins}-${f.homeRecord.losses}-${f.homeRecord.draws ?? 0}`
        : null,
      awayRecord: f.awayRecord
        ? `${f.awayRecord.wins}-${f.awayRecord.losses}-${f.awayRecord.draws ?? 0}`
        : null,
    }));
  return {
    available: true, sport: "ufc", tool: "ufc-records-fixtures",
    sampleSize: (data?.results || []).length, rows,
    source: "ESPN MMA scoreboard via existing engine cache",
  };
}

module.exports = {
  unavailable, summarizeNba, summarizeTennis, summarizeUfc,
  F1_UNAVAILABLE, NBA_INJURIES_UNAVAILABLE,
};
