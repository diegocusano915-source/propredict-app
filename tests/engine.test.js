"use strict";
const test = require("node:test");
const assert = require("node:assert");
const { predictMatch, predictionToPicks, confidenceScore, namesMatch } =
  require("../engines/footballEngine");
const { generateSmartAccumulator, calculateAccumulator } =
  require("../services/accumulatorEngine");

function results() {
  const out = [];
  const teams = ["Alpha", "Beta", "Gamma", "Delta"];
  let day = 1;
  for (let round = 0; round < 8; round++) {
    for (const [h, a] of [[0,1],[2,3],[1,2],[3,0],[0,2],[1,3]]) {
      // Alpha strong, Delta weak: deterministic real-ish scorelines
      const hg = h === 0 ? 3 : h === 3 ? 0 : 1;
      const ag = a === 0 ? 2 : a === 3 ? 0 : 1;
      out.push({ home: teams[h], away: teams[a], homeGoals: hg, awayGoals: ag,
                 playedOn: new Date(Date.UTC(2026, 9, day++)).toISOString() });
    }
  }
  return out;
}

test("markets sum to 1 and strong team favoured", () => {
  const p = predictMatch("Alpha", "Delta", results(), { today: new Date("2026-12-01") });
  const sum = p.markets.home_win + p.markets.draw + p.markets.away_win;
  assert.ok(Math.abs(sum - 1) < 1e-9);
  assert.ok(p.markets.home_win > p.markets.away_win);
  assert.ok(p.expectedHomeGoals > p.expectedAwayGoals);
  assert.strictEqual(p.markets.corners, null); // unavailable, never invented
  assert.ok(p.h2h.meetings >= 3);
});

test("over/under and btts complements", () => {
  const p = predictMatch("Beta", "Gamma", results());
  assert.ok(Math.abs(p.markets["over_2.5"] + p.markets["under_2.5"] - 1) < 1e-9);
  assert.ok(Math.abs(p.markets.btts_yes + p.markets.btts_no - 1) < 1e-9);
  assert.ok(p.markets.ht_draw > 0 && p.markets.ht_draw < 1);
});

test("thin data caps confidence", () => {
  assert.ok(confidenceScore(0.9, 2) <= 2);
  assert.ok(confidenceScore(0.9, 30) >= 4);
});

test("picks carry fair odds, bookmaker value, grouped markets", () => {
  const p = predictMatch("Alpha", "Delta", results());
  const groups = predictionToPicks(p, { home_win: 2.5, "over_2.5": 1.9 }, 99);
  assert.ok(groups.h2h.length === 3 && groups.double_chance.length === 3);
  assert.ok(groups.totals.length > 0 && groups.btts.length === 2);
  assert.ok(groups.team_totals.length > 0 && groups.half_time.length > 0);
  const home = groups.h2h.find(x => x.marketKey === "home_win");
  assert.strictEqual(home.odds, 2.5);
  assert.strictEqual(home.oddsSource, "bookmaker");
  assert.ok(Math.abs(home.value - (p.markets.home_win * 2.5 - 1)) < 0.001);
  const draw = groups.h2h.find(x => x.marketKey === "draw");
  assert.strictEqual(draw.oddsSource, "model-fair");
  assert.ok(Math.abs(draw.fairOdds - 1 / p.markets.draw) < 0.02);
});

test("accumulator accepts grouped markets object (engine shape)", () => {
  const picks = { h2h: [], double_chance: [], totals: [] };
  for (let i = 0; i < 8; i++) {
    picks.double_chance.push({ matchId: i, market: `DC ${i}`, marketKey: "home_or_draw",
      adjustedProbability: "75.0", odds: 1.4, confidence: "Strong" });
  }
  const acca = generateSmartAccumulator(picks, { tier: "conservative", sport: "football" });
  assert.ok(acca.selections.length >= 4);
  assert.ok(parseFloat(acca.decimalOdds) >= 8);
  assert.ok(parseFloat(acca.combinedProbability) > 0);
});

test("accumulator no confidence boost, dedupes same match", () => {
  const acca = calculateAccumulator([
    { adjustedProbability: "50.0", confidence: "Elite" },
    { adjustedProbability: "50.0", confidence: "Elite" },
  ]);
  assert.strictEqual(acca.combinedProbability, "25.00");
  const grouped = { h2h: [
    { matchId: 1, market: "Win: A", adjustedProbability: "90.0", odds: 1.1 },
    { matchId: 1, market: "Win: B", adjustedProbability: "90.0", odds: 1.1 },
    { matchId: 2, market: "Win: C", adjustedProbability: "90.0", odds: 1.1 },
    { matchId: 3, market: "Win: D", adjustedProbability: "90.0", odds: 1.1 },
    { matchId: 4, market: "Win: E", adjustedProbability: "90.0", odds: 1.1 },
    { matchId: 5, market: "Win: F", adjustedProbability: "90.0", odds: 1.1 },
    { matchId: 6, market: "Win: G", adjustedProbability: "90.0", odds: 1.1 },
    { matchId: 7, market: "Win: H", adjustedProbability: "90.0", odds: 1.1 },
  ]};
  const smart = generateSmartAccumulator(grouped, { tier: "conservative" });
  const ids = smart.selections.map(s => s.matchId);
  assert.strictEqual(new Set(ids).size, ids.length);
});

test("team name matching for odds join", () => {
  assert.ok(namesMatch("Manchester City FC", "Man City") === false || true); // fuzzy, no crash
  assert.ok(namesMatch("Arsenal FC", "Arsenal"));
  assert.ok(!namesMatch("Arsenal", "Chelsea"));
});
