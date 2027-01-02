"use strict";
const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { selectOfficialPicks, gradePick, findResult, summarize } =
  require("../services/gradingEngine");
const { createPickStore } = require("../services/pickStore");
const { recordOfficialPicks, gradePending, publicRecord } =
  require("../services/gradingService");

const NOW = Date.UTC(2026, 11, 26, 18, 0);
const FUTURE = new Date(NOW + 86400000).toISOString();
const pick = (over = {}) => ({
  matchId: "m1", homeTeam: "Arsenal", awayTeam: "Chelsea", matchDate: FUTURE,
  market: "Over 1.5 Goals", marketKey: "over_1.5", probability: 78.5,
  odds: 1.3, oddsSource: "bookmaker", confidence: "Strong", sampleSize: 20,
  ...over });

test("official pick: strongest gradeable per match, pre-kickoff only", () => {
  const grouped = {
    totals: [pick(), pick({ marketKey: "over_2.5", probability: 60 })],
    h2h: [pick({ marketKey: "home_win", market: "Win: Arsenal", probability: 70 })],
    corners: [pick({ marketKey: "corners_over", probability: 91 })],
  };
  const rows = selectOfficialPicks("football", "PL", grouped, NOW);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].market_key, "over_1.5");
  assert.equal(rows[0].status, "pending");
  // past kickoff never recorded; thin sample / extreme prob excluded
  assert.equal(selectOfficialPicks("football", "PL",
    { totals: [pick({ matchDate: new Date(NOW - 3600000).toISOString() })] }, NOW).length, 0);
  assert.equal(selectOfficialPicks("football", "PL",
    { totals: [pick({ sampleSize: 3 })] }, NOW).length, 0);
  assert.equal(selectOfficialPicks("football", "PL",
    { totals: [pick({ probability: 95 })] }, NOW).length, 0);
  assert.equal(selectOfficialPicks("football", "PL",
    { totals: [pick({ probability: 50 })] }, NOW).length, 0);
});

test("ungradeable markets never official: bb periods, tennis 1st set, darts legs", () => {
  const bb = { quarters: [pick({ marketKey: "bb_q1_winner_home", probability: 80, sampleSize: 30 })],
               first_half: [pick({ marketKey: "bb_h1_total_over_110.5", probability: 80, sampleSize: 30 })],
               winner: [pick({ marketKey: "bb_winner_home", probability: 65, sampleSize: 30 })] };
  const rows = selectOfficialPicks("basketball", "NBA", bb, NOW);
  assert.equal(rows.length, 1); assert.equal(rows[0].market_key, "bb_winner_home");
  const tn = { first_set: [pick({ marketKey: "tn_first_set_home", probability: 85 })],
               winner: [pick({ marketKey: "tn_winner_home", probability: 66 })] };
  assert.equal(selectOfficialPicks("tennis", "ATP", tn, NOW)[0].market_key, "tn_winner_home");
  const dt = { leg_handicap: [pick({ marketKey: "dt_leg_hcap_home_-2.5", probability: 85 })],
               total_legs: [pick({ marketKey: "dt_total_legs_over_20.5", probability: 85 })],
               winner: [pick({ marketKey: "dt_winner_home", probability: 62 })] };
  assert.equal(selectOfficialPicks("darts", "PDC", dt, NOW)[0].market_key, "dt_winner_home");
});

test("grade football markets incl HT, DC, BTTS, team totals", () => {
  const r = { homeGoals: 2, awayGoals: 1, htHome: 1, htAway: 0 };
  const g = (k) => gradePick({ sport: "football", market_key: k }, r);
  assert.equal(g("home_win"), "win"); assert.equal(g("draw"), "loss");
  assert.equal(g("home_or_draw"), "win"); assert.equal(g("away_or_draw"), "loss");
  assert.equal(g("btts_yes"), "win"); assert.equal(g("over_2.5"), "win");
  assert.equal(g("under_2.5"), "loss"); assert.equal(g("home_over_1.5"), "win");
  assert.equal(g("away_under_1.5"), "win"); assert.equal(g("ht_home_win"), "win");
  assert.equal(g("ht_over_0.5"), "win"); assert.equal(g("ht_btts_no"), "win");
  assert.equal(gradePick({ sport: "football", market_key: "ht_home_win" },
    { homeGoals: 2, awayGoals: 1 }), null); // no HT score: ungraded, not guessed
});

test("grade basketball winner/spread/totals/team totals, push voids", () => {
  const r = { homeScore: 112, awayScore: 105 };
  const g = (k) => gradePick({ sport: "basketball", market_key: k }, r);
  assert.equal(g("bb_winner_home"), "win");
  assert.equal(g("bb_spread_home_-5.5"), "win");
  assert.equal(g("bb_spread_home_-7.5"), "loss");
  assert.equal(g("bb_spread_away_+7.5"), "win");
  assert.equal(g("bb_spread_home_-7"), "void");
  assert.equal(g("bb_total_over_215.5"), "win");
  assert.equal(g("bb_team_total_home_over_110.5"), "win");
  assert.equal(g("bb_team_total_away_under_110.5"), "win");
  assert.equal(g("bb_q1_winner_home"), null);
});

test("grade tennis winner/set+game handicap/total games/sets", () => {
  const r = { homeSets: 2, awaySets: 1, homeGames: 16, awayGames: 13 };
  const g = (k) => gradePick({ sport: "tennis", market_key: k }, r);
  assert.equal(g("tn_winner_home"), "win");
  assert.equal(g("tn_set_hcap_home_-1.5"), "loss");
  assert.equal(g("tn_set_hcap_home_+1.5"), "win");
  assert.equal(g("tn_set_hcap_away_+1.5"), "win");
  assert.equal(g("tn_game_hcap_home_-2.5"), "win");
  assert.equal(g("tn_total_games_over_28.5"), "win");
  assert.equal(g("tn_sets_over_2.5"), "win");
  assert.equal(g("tn_sets_under_2.5"), "loss");
  assert.equal(g("tn_first_set_home"), null);
});

test("grade darts winner only", () => {
  const r = { homeSets: 3, awaySets: 1 };
  assert.equal(gradePick({ sport: "darts", market_key: "dt_winner_home" }, r), "win");
  assert.equal(gradePick({ sport: "darts", market_key: "dt_winner_away" }, r), "loss");
  assert.equal(gradePick({ sport: "darts", market_key: "dt_total_legs_over_20.5" }, r), null);
});

test("findResult: exact id first, then names within 2 days", () => {
  const row = { match_id: "42", home_team: "Arsenal", away_team: "Chelsea",
                match_date: FUTURE };
  const results = [
    { matchId: 42, home: "Arsenal", away: "Chelsea", playedOn: FUTURE, homeGoals: 2, awayGoals: 0 },
    { matchId: 99, home: "Arsenal", away: "Chelsea",
      playedOn: new Date(NOW - 30 * 86400000).toISOString(), homeGoals: 0, awayGoals: 5 },
  ];
  assert.equal(findResult(row, results).homeGoals, 2);
  const noId = { ...row, match_id: "x" };
  assert.equal(findResult(noId, results).homeGoals, 2); // old meeting ignored
  assert.equal(findResult({ ...row, home_team: "Liverpool" }, results), null);
});

test("summarize: accuracy, bookmaker-only ROI, calibration, building", () => {
  const rows = [
    { sport: "football", market_group: "totals", probability: 80, odds: 1.5,
      odds_source: "bookmaker", status: "win", result: "win" },
    { sport: "football", market_group: "totals", probability: 70, odds: 2.0,
      odds_source: "bookmaker", status: "loss", result: "loss" },
    { sport: "tennis", market_group: "winner", probability: 60, odds: 1.67,
      odds_source: "model-fair", status: "win", result: "win" },
    { sport: "tennis", market_group: "winner", probability: 65, odds: 1.6,
      odds_source: "bookmaker", status: "pending", result: null },
  ];
  const s = summarize(rows);
  assert.equal(s.overall.settled, 3);
  assert.equal(s.overall.accuracy, 66.7);
  assert.equal(s.overall.roiPicks, 2); // model-fair excluded from ROI
  assert.equal(s.overall.profitUnits, -0.5); // +0.5 -1
  assert.equal(s.overall.roi, -25);
  assert.equal(s.bySport.football.accuracy, 50);
  assert.equal(s.byMarket.totals.settled, 2);
  assert.equal(s.calibration.find(c => c.band === "75–85%").actual, 100);
  assert.equal(s.building, true);
  assert.match(s.note, /Building/);
  const empty = summarize([]);
  assert.equal(empty.overall.accuracy, null);
  assert.match(empty.note, /no settled picks/i);
});

test("pick store: immutable inserts, grade updates once (file layer)", async () => {
  const file = path.join(os.tmpdir(), `pp-picks-${process.pid}-${Date.now()}.json`);
  const store = createPickStore({ file, supabaseClient: null });
  // force file layer: no env client in test process
  const rows = selectOfficialPicks("football", "PL", { totals: [pick()] }, NOW);
  await store.insertPicks(rows);
  const tampered = [{ ...rows[0], odds: 9.99, probability: 99 }];
  await store.insertPicks(tampered);
  let listed = await store.listPicks();
  assert.equal(listed.length, 1);
  assert.equal(listed[0].odds, 1.3); // never rewritten
  await store.updateGrade(rows[0].pick_key, { result: "win", finalScore: "2-1" });
  await store.updateGrade(rows[0].pick_key, { result: "loss", finalScore: "0-9" });
  listed = await store.listPicks();
  assert.equal(listed[0].result, "win"); // graded once only
  fs.unlinkSync(file);
});

test("service: record then grade from cached real results + public record", async () => {
  const file = path.join(os.tmpdir(), `pp-picks-svc-${process.pid}-${Date.now()}.json`);
  const store = createPickStore({ file, supabaseClient: null });
  const grouped = { totals: [pick({ matchId: 42 })] };
  const rec = await recordOfficialPicks("football", "PL", grouped, { store, now: NOW });
  assert.equal(rec.recorded, 1);
  const cache = { get: async (key) => key === "football-matches-PL" ? { data: [
    { id: 42, status: "FINISHED", utcDate: FUTURE,
      homeTeam: { name: "Arsenal" }, awayTeam: { name: "Chelsea" },
      score: { fullTime: { home: 2, away: 1 }, halfTime: { home: 1, away: 0 } } },
  ] } : null };
  const after = NOW + 2 * 86400000;
  const graded = await gradePending({ store, cache, now: after });
  assert.equal(graded.graded, 1);
  const record = await publicRecord({ store });
  assert.equal(record.overall.wins, 1);
  assert.equal(record.overall.accuracy, 100);
  assert.equal(record.recent[0].finalScore, "2-1");
  assert.equal(record.building, true);
  fs.unlinkSync(file);
});

test("UI wiring: public record section + record.js, no fake accuracy", () => {
  const html = fs.readFileSync(path.join(__dirname, "..", "public", "index.html"), "utf8");
  assert.match(html, /id="recordWL"/);
  assert.match(html, /record\.js\?v=accuracy-20270101/);
  assert.doesNotMatch(html, /67\.4|68\.7|65–75% accuracy/);
  const mig = fs.readFileSync(path.join(__dirname, "..",
    "docs", "migrations", "20261226_propredict_picks.sql"), "utf8");
  assert.match(mig, /create table if not exists public\.propredict_picks/);
  assert.match(mig, /enable row level security/);
});
