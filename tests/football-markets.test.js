"use strict";
const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const path = require("path");
const { predictMatch, predictionToPicks } = require("../engines/footballEngine");
const { generateTwoOdds } = require("../services/accumulatorEngine");

function results() {
  const out = [];
  const teams = ["Alpha", "Beta", "Gamma", "Delta"];
  let day = 1;
  for (let round = 0; round < 8; round++)
    for (const [h, a] of [[0,1],[2,3],[1,2],[3,0],[0,2],[1,3]])
      out.push({ home: teams[h], away: teams[a],
        homeGoals: h === 0 ? 3 : h === 3 ? 0 : 1,
        awayGoals: a === 0 ? 2 : a === 3 ? 0 : 1,
        playedOn: new Date(Date.UTC(2026, 9, day++)).toISOString() });
  return out;
}

test("corners and goal kicks unavailable, never invented", () => {
  const p = predictMatch("Alpha", "Delta", results());
  assert.strictEqual(p.markets.corners, null);
  assert.strictEqual(p.markets.goal_kicks, null);
  const groups = predictionToPicks(p, {}, 7);
  const all = Object.values(groups).flat();
  assert.ok(!all.some(x => /corner|goal.?kick/i.test(x.market + x.marketKey)));
  // HT + totals + BTTS + team totals + double chance all present
  for (const g of ["h2h","double_chance","totals","btts","team_totals","half_time"])
    assert.ok(groups[g].length > 0, g);
  assert.ok(groups.half_time.some(x => x.marketKey === "ht_draw"));
  assert.ok(groups.totals.some(x => x.marketKey === "over_1.5"));
});

test("picks carry real match date and competition", () => {
  const p = predictMatch("Alpha", "Delta", results(),
    { matchDate: "2026-12-27T17:30:00Z", league: "PL" });
  const pick = predictionToPicks(p, {}, 7).h2h[0];
  assert.strictEqual(pick.matchDate, "2026-12-27T17:30:00Z");
  assert.strictEqual(pick.competition, "PL");
  assert.strictEqual(pick.oddsSource, "model-fair"); // labelled, not bookmaker
});

function safePick(matchId, prob, odds, extra = {}) {
  return { matchId, homeTeam: "H" + matchId, awayTeam: "A" + matchId,
    matchDate: new Date(Date.now() + 2*24*3600*1000).toISOString(), market: "Over 1.5 Goals",
    marketKey: "over_1.5", adjustedProbability: String(prob),
    odds, oddsSource: "model-fair", sampleSize: 24, ...extra };
}

test("2-odds: safe legs, ~2 combined, honest probability", () => {
  const markets = { totals: [
    safePick(1, 78, 1.28), safePick(2, 74, 1.35), safePick(3, 70, 1.43),
    safePick(4, 66, 1.52),
    // risky legs that must be excluded:
    safePick(5, 40, 2.5, { marketKey: "draw", market: "Draw" }),
    safePick(6, 90, 1.11, { sampleSize: 2 }), // thin data
    safePick(1, 85, 1.18, { marketKey: "home_or_draw" }), // same match as 1
  ]};
  const slip = generateTwoOdds(markets);
  assert.ok(slip.selections.length >= 2 && slip.selections.length <= 4);
  assert.ok(slip.combinedOdds >= 1.85 && slip.combinedOdds <= 2.15, slip.combinedOdds);
  const ids = slip.selections.map(s => s.matchId);
  assert.strictEqual(new Set(ids).size, ids.length, "one leg per match");
  assert.ok(!ids.includes(5) && !ids.includes(6), "risky/thin legs excluded");
  const honest = slip.selections.reduce((a, s) => a * (s.probability / 100), 1) * 100;
  assert.ok(Math.abs(slip.combinedProbability - honest) < 0.2);
  assert.ok(slip.combinedProbability < 80, "never dressed up as 80%");
  for (const s of slip.selections) assert.ok(s.probability >= 62, "safe leg floor");
});

test("2-odds: no safe combo -> empty, nothing forced", () => {
  const slip = generateTwoOdds({ totals: [safePick(1, 65, 1.54)] });
  assert.strictEqual(slip.selections.length, 0);
  assert.ok(/No safe/.test(slip.reason));
});

test("UI: no fake $ stake/return, date+times, expandable markets, 2-odds", () => {
  const html = fs.readFileSync(path.join(__dirname, "..", "public", "index.html"), "utf8");
  const picks = fs.readFileSync(path.join(__dirname, "..", "public", "js", "picks.js"), "utf8");
  const css = fs.readFileSync(path.join(__dirname, "..", "public", "home-emerald.css"), "utf8");
  for (const fake of ["Your stake", "Potential Return", "accaStakeInput", "Add to Betslip"])
    assert.ok(!html.includes(fake) && !picks.includes(fake), fake);
  for (const id of ["topPicksContainer", "twoOddsBtn", "accaCombinedProb", "clearSlipBtn"])
    assert.ok(html.includes(`id="${id}"`), id);
  assert.ok(html.includes("Date &amp; Kickoff"));
  for (const tz of ["Europe/London", "America/New_York", "Africa/Lagos"])
    assert.ok(picks.includes(tz), tz);
  for (const section of ["Double Chance", "Over / Under", "Both Teams To Score",
                         "Team Totals", "Half Time", "Corners"])
    assert.ok(picks.includes(section), section);
  assert.ok(picks.includes("oddsSource === 'bookmaker'"), "bookmaker label only for real prices");
  assert.ok(!picks.includes("return 1.50"), "no invented fallback odds");
  assert.ok(css.includes("position:static"), "header not a sticky blocking overlay on phone");
  const server = fs.readFileSync(path.join(__dirname, "..", "server.js"), "utf8");
  assert.ok(server.includes("/api/accumulator/two-odds"));
  const odds = fs.readFileSync(path.join(__dirname, "..", "engines", "footballOddsEngine.js"), "utf8");
  assert.ok(odds.includes("football-bookmaker-odds-"), "odds API cached for freemium");
});

test("2-odds: closest safe slip labelled when ~2.00 unreachable", () => {
  const slip = generateTwoOdds({ totals: [safePick(1, 88, 1.12), safePick(2, 86, 1.15), safePick(3, 84, 1.18)] }, { windowDays: 7 });
  assert.ok(slip.selections.length >= 2, "legs added, not empty");
  assert.strictEqual(slip.exact, false);
  assert.ok(slip.combinedOdds < 1.85, slip.combinedOdds);
  assert.match(slip.note, /Closest safe slip/);
  assert.match(slip.note, /actual combined odds/);
});

test("2-odds: upcoming window excludes past and far fixtures", () => {
  const past = safePick(1, 78, 1.28, { matchDate: new Date(Date.now() - 86400000).toISOString() });
  const far = safePick(2, 74, 1.35, { matchDate: new Date(Date.now() + 20*86400000).toISOString() });
  const slip = generateTwoOdds({ totals: [past, far] }, { windowDays: 7 });
  assert.strictEqual(slip.selections.length, 0);
});

test("2-odds: diverse pool reaches ~2 despite many short safe legs", () => {
  const shorts = Array.from({length: 45}, (_, i) => safePick(100 + i, 90, 1.08));
  const slip = generateTwoOdds({ totals: [...shorts, safePick(1, 70, 1.43), safePick(2, 68, 1.45)] }, { windowDays: 7 });
  assert.strictEqual(slip.exact, true);
  assert.ok(slip.combinedOdds >= 1.85 && slip.combinedOdds <= 2.15, slip.combinedOdds);
});
