const { test } = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const path = require("path");
const { convertDecimalOdds, accumulator } = require("../public/js/calculators");
const { summarizeNba, summarizeTennis, summarizeUfc, unavailable, F1_UNAVAILABLE } =
  require("../services/otherSportsTools");

test("odds converter: exact maths, invalid prices rejected", () => {
  assert.deepStrictEqual(convertDecimalOdds(2.5),
    { decimal: 2.5, fractional: "3/2", american: "+150", impliedProbability: 40 });
  assert.deepStrictEqual(convertDecimalOdds(1.5),
    { decimal: 1.5, fractional: "1/2", american: "-200", impliedProbability: 66.7 });
  assert.strictEqual(convertDecimalOdds(2).fractional, "1/1");
  assert.strictEqual(convertDecimalOdds(1), null);
  assert.strictEqual(convertDecimalOdds(0.5), null);
  assert.strictEqual(convertDecimalOdds("x"), null);
});

test("accumulator calculator: exact payout/profit, invalid rejected", () => {
  const r = accumulator(100, [1.8, 2.1, 1.65]);
  assert.strictEqual(r.legs, 3);
  assert.strictEqual(r.totalOdds, 6.24); // 1.8*2.1*1.65 = 6.237
  assert.strictEqual(r.payout, 623.7);
  assert.strictEqual(r.profit, 523.7);
  assert.strictEqual(r.impliedProbability, 16);
  assert.strictEqual(accumulator(0, [2]), null);
  assert.strictEqual(accumulator(100, []), null);
  assert.strictEqual(accumulator(100, [2, 1]), null);
  assert.strictEqual(accumulator(100, ["x"]), null);
});

test("NBA form: from cached results only, injuries unavailable labelled", () => {
  const out = summarizeNba({ results: [
    { home: "A", away: "B", homeScore: 110, awayScore: 100, playedOn: "2027-01-01" },
    { home: "B", away: "A", homeScore: 90, awayScore: 95, playedOn: "2026-12-30" },
  ] });
  assert.strictEqual(out.available, true);
  const a = out.rows.find((r) => r.team === "A");
  assert.deepStrictEqual(a.sequence, ["W", "W"]); // most recent first
  assert.strictEqual(out.injuries.available, false);
  assert.deepStrictEqual(out.injuries.players, []);
  assert.strictEqual(summarizeNba({ results: [] }), null);
  assert.strictEqual(summarizeNba(null), null);
});

test("tennis/UFC summaries: cached rows only, empty cache = null", () => {
  const t = summarizeTennis({
    results: [{ home: "P1", away: "P2", homeSets: 2, awaySets: 0, playedOn: "2027-01-01", tournament: "T" }],
    rankings: { p1: { rank: 1, points: 100, name: "P1" } },
  });
  assert.strictEqual(t.rows[0].player, "P1");
  assert.strictEqual(t.recent[0].score, "2 – 0");
  assert.strictEqual(summarizeTennis({ results: [], rankings: {} }), null);
  const u = summarizeUfc({ results: [], fixtures: [
    { home: "F1", away: "F2", date: "2027-01-10", event: "UFC X",
      homeRecord: { wins: 10, losses: 1, draws: 0 },
      awayRecord: { wins: 8, losses: 2, draws: 1 } },
  ] });
  assert.strictEqual(u.rows[0].homeRecord, "10-1-0");
  assert.strictEqual(u.rows[0].awayRecord, "8-2-1");
  assert.strictEqual(summarizeUfc({ results: [], fixtures: [] }), null);
  const f1 = unavailable("f1", F1_UNAVAILABLE);
  assert.strictEqual(f1.available, false);
  assert.deepStrictEqual(f1.rows, []);
});

test("other-sports page + route: gate copy, calculators wired, no samples", () => {
  const root = path.join(__dirname, "..");
  const html = fs.readFileSync(path.join(root, "public", "free-tools.html"), "utf8");
  for (const s of ["NBA form", "Tennis", "UFC records", "F1", "Odds converter",
                   "Accumulator calculator", "unavailable", "exact maths"])
    assert.ok(html.includes(s), s);
  for (const fake of ["Sample Player", "SAMPLE", "illustrative"])
    assert.ok(!html.includes(fake), `sample leaked: ${fake}`);
  assert.ok(html.includes("/js/calculators.js?v=freetools-v4-20270101"));
  assert.ok(html.includes("/js/other-tools.js?v=freetools-v4-20270101"));
  const js = fs.readFileSync(path.join(root, "public", "js", "other-tools.js"), "utf8");
  assert.ok(js.includes("/api/free-tools/other/"));
  const server = fs.readFileSync(path.join(root, "server.js"), "utf8");
  assert.ok(server.includes('"/api/free-tools/other/:sport"'));
  assert.ok(server.includes("nba-schedule") && server.includes("atp-tennis-data")
    && server.includes("ufc-mma-data"), "reads existing engine cache only");
});
