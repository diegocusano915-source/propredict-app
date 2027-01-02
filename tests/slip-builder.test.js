const { test } = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const path = require("path");
const { BOOKMAKERS, bestPicks, slipMaths, slipText, warnings } =
  require("../public/js/slip-builder");

const raw = { h2h: [
  { homeTeam: "A", awayTeam: "B", matchId: "m1", market: "Home win", probability: 80, odds: 1.24, oddsSource: "bookmaker" },
  { homeTeam: "A", awayTeam: "B", matchId: "m1", market: "Draw", probability: 10, odds: 5 },
  { homeTeam: "C", awayTeam: "D", matchId: "m2", market: "Over 2.5", probability: 76, odds: 1.31 },
  { homeTeam: "E", awayTeam: "F", matchId: "m3", market: "BTTS Yes", probability: 78, odds: 1.28 },
  { homeTeam: "G", awayTeam: "H", matchId: "m4", market: "Home win", probability: 90 },
  { homeTeam: "", awayTeam: "X", probability: 99, odds: 1.01 },
]};

test("bestPicks: one best per match, sorted, no invented price", () => {
  const picks = bestPicks(raw, 8);
  assert.strictEqual(picks.length, 4);
  assert.strictEqual(picks[0].homeTeam, "G");
  assert.strictEqual(picks[0].odds, null); // unavailable, never faked
  assert.strictEqual(picks.find((p) => p.matchId === "m1").market, "Home win");
  assert.strictEqual(picks.find((p) => p.matchId === "m1").oddsSource, "bookmaker");
  assert.strictEqual(picks.find((p) => p.matchId === "m2").oddsSource, "model-fair");
  assert.deepStrictEqual(bestPicks(null), []);
});

test("slipMaths: exact totals, invalid/unpriced rejected", () => {
  const legs = bestPicks(raw).filter((p) => p.odds);
  const m = slipMaths(legs, 500);
  assert.strictEqual(m.totalOdds, 2.08); // 1.24*1.31*1.28 = 2.079232
  assert.strictEqual(m.payout, 1039.62);
  assert.strictEqual(m.profit, 539.62);
  assert.strictEqual(m.combinedProbability, 47.4); // .8*.76*.78 = .47424
  assert.strictEqual(slipMaths([], 500), null);
  assert.strictEqual(slipMaths(legs, 0), null);
  assert.strictEqual(slipMaths(bestPicks(raw), 500), null); // unpriced leg blocks totals
});

test("slipText: copyable, labelled not a booking code, per bookmaker", () => {
  const legs = bestPicks(raw).filter((p) => p.odds);
  for (const b of BOOKMAKERS) {
    const t = slipText(b, legs, 500);
    assert.ok(t.includes(b.name) && t.includes("not a booking code"));
    assert.ok(t.includes("A vs B") && t.includes("Total odds 2.08"));
    assert.ok(t.includes("model fair") && t.includes("bookmaker"));
  }
  assert.strictEqual(BOOKMAKERS.length, 5);
  assert.strictEqual(slipText(BOOKMAKERS[0], [], 500), null);
});

test("warnings: Goka cap/minimum only where known", () => {
  const goka = BOOKMAKERS.find((b) => b.id === "goka");
  assert.ok(warnings(goka, { totalOdds: 1200 }, 50).length === 2);
  assert.deepStrictEqual(warnings(goka, { totalOdds: 2.08 }, 500), []);
  assert.deepStrictEqual(warnings(BOOKMAKERS[0], { totalOdds: 1200 }, 50), []);
});

test("page wiring: tabs, generate flow, asset version", () => {
  const html = fs.readFileSync(path.join(__dirname, "../public/free-tools.html"), "utf8");
  for (const id of ["sportybet", "1xbet", "footballcom", "bet9ja", "goka"])
    assert.ok(html.includes(`data-slip-book="${id}"`), id);
  assert.ok(html.includes('id="ftSlipGenerate"'));
  assert.ok(html.includes('id="ftGenBox"'));
  assert.ok(html.includes("/js/slip-builder.js?v=freetools-v5-20270101"));
  assert.ok(html.includes('id="ftSlipCopy"'));
});
