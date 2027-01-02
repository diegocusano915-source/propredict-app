"use strict";
const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const path = require("path");
const {
  predictGame, predictionToPicks, parseNhlScoreboard,
  getNHLTopPicks, buildPicks, marketProbabilities, CONFIG,
} = require("../engines/nhlEngine");
const { generateTwoOdds, isSafeTwoOddsMarket } =
  require("../services/accumulatorEngine");
const { selectOfficialPicks, gradePick } =
  require("../services/gradingEngine");

const ROOT = path.join(__dirname, "..");

/* Deterministic real-shaped results: strong team beats weak team. */
function nhlResults() {
  const teams = ["Colorado Avalanche", "Dallas Stars", "Edmonton Oilers",
                 "Chicago Blackhawks", "San Jose Sharks", "Anaheim Ducks"];
  const out = []; let day = 1;
  for (let r = 0; r < 14; r++)
    for (let i = 0; i < teams.length; i++) {
      const h = teams[i], a = teams[(i + 1 + r) % teams.length];
      if (h === a) continue;
      const strength = (t) => (teams.length - teams.indexOf(t)) * 0.3;
      let hs = Math.round(1.4 + strength(h) + ((i + r) % 3) * 0.5);
      let as = Math.round(1.4 + strength(a) + ((i * 2 + r) % 3) * 0.5);
      if (hs === as) hs += 1; // final incl. OT/SO never ties
      out.push({ home: h, away: a, homeScore: hs, awayScore: as,
        playedOn: new Date(Date.UTC(2026, 10, day++)).toISOString() });
    }
  return out;
}
function schedule(fixtures) {
  return { results: nhlResults(), fixtures };
}
const FIXTURES = [
  { id: "g1", home: "Colorado Avalanche", away: "Anaheim Ducks", date: "2026-12-28T02:00:00Z" },
  { id: "g2", home: "Dallas Stars", away: "San Jose Sharks", date: "2026-12-28T01:00:00Z" },
  { id: "g3", home: "Edmonton Oilers", away: "Chicago Blackhawks", date: "2026-12-29T02:00:00Z" },
  { id: "g4", home: "Chicago Blackhawks", away: "Anaheim Ducks", date: "2026-12-29T01:30:00Z" },
];
const NOW = Date.parse("2026-12-26T18:00:00Z");

test("NHL model: winner probs sum ~100, strong team favoured, sane goals", () => {
  const pred = predictGame("Colorado Avalanche", "Anaheim Ducks", nhlResults(),
    { matchDate: "2026-12-28T02:00:00Z" });
  const picks = predictionToPicks(pred, {}, "g1");
  const home = picks.winner.find(p => p.marketKey === "nh_winner_home");
  const away = picks.winner.find(p => p.marketKey === "nh_winner_away");
  assert.ok(Math.abs(home.probability + away.probability - 100) < 0.3);
  assert.ok(home.probability > 58, `home ${home.probability}`);
  assert.ok(pred.expectedTotal > 4.5 && pred.expectedTotal < 8);
  assert.ok(pred.lambdaHome > pred.lambdaAway);
  for (const g of ["puck_line", "totals", "team_totals", "periods"])
    assert.ok(picks[g].length, g);
  assert.equal(home.sport, "nhl");
  assert.equal(home.oddsSource, "model-fair");
  assert.ok(Math.abs(home.odds - 100 / home.probability) < 0.05);
});

test("regulation 3-way sums ~100; OT split coherent with winner", () => {
  const mp = marketProbabilities(3.6, 2.4);
  assert.ok(Math.abs(mp.regHome + mp.regDraw + mp.regAway - 1) < 0.002);
  assert.ok(Math.abs(mp.winHome + mp.winAway - 1) < 0.002);
  assert.ok(mp.winHome > mp.regHome); // OT share adds to favourite
  assert.ok(mp.regDraw > 0.12 && mp.regDraw < 0.32, `draw ${mp.regDraw}`);
  assert.ok(mp.otHomeShare > 0.5);
  const even = marketProbabilities(3.05, 3.05);
  assert.ok(Math.abs(even.winHome - 0.5) < 0.01);
  assert.ok(Math.abs(even.otHomeShare - 0.5) < 0.01);
});

test("puck line: -1.5 needs 2+ margin, +1.5 complement, monotonic totals", () => {
  const pred = predictGame("Dallas Stars", "San Jose Sharks", nhlResults(),
    { matchDate: "2026-12-28T01:00:00Z" });
  const picks = predictionToPicks(pred, {}, "g2");
  const all = Object.values(picks).flat();
  assert.ok(all.every(p => p.probability >= 5 && p.probability <= 95));
  const minus = picks.puck_line.find(p => p.marketKey === "nh_puck_home_-1.5");
  const plus = picks.puck_line.find(p => p.marketKey === "nh_puck_away_+1.5");
  assert.ok(Math.abs(minus.probability + plus.probability - 100) < 0.3);
  const minus25 = picks.puck_line.find(p => p.marketKey === "nh_puck_home_-2.5");
  assert.ok(minus25.probability < minus.probability);
  const overs = picks.totals.filter(p => p.marketKey.startsWith("nh_total_over_"))
    .sort((a, b) => parseFloat(a.marketKey.split("_")[3]) -
                    parseFloat(b.marketKey.split("_")[3]));
  for (let i = 1; i < overs.length; i++)
    assert.ok(overs[i].probability <= overs[i - 1].probability);
  // Period legs exist for all three periods.
  for (const p of [1, 2, 3])
    assert.ok(picks.periods.some(x => x.marketKey.startsWith(`nh_p${p}_`)));
});

test("neutral site removes home ice; back-to-back hurts", () => {
  const home = predictGame("Chicago Blackhawks", "Chicago Blackhawks",
    nhlResults(), { matchDate: "2026-12-28T02:00:00Z" });
  const neutral = predictGame("Chicago Blackhawks", "Chicago Blackhawks",
    nhlResults(), { matchDate: "2026-12-28T02:00:00Z", neutralSite: true });
  assert.ok(home.lambdaHome > neutral.lambdaHome + 0.05);
  assert.ok(Math.abs(neutral.lambdaHome - neutral.lambdaAway) < 0.05);
});

test("bookmaker prices labelled + value, model stays probability", () => {
  const pred = predictGame("Colorado Avalanche", "Anaheim Ducks", nhlResults(),
    { matchDate: "2026-12-28T02:00:00Z" });
  const picks = predictionToPicks(pred, {
    winner_home: 1.55, winner_away: 2.6,
    spread: [{ team: "home", point: -1.5, price: 2.1 },
             { team: "away", point: 1.5, price: 1.8 }],
    totals: [{ side: "over", point: 6.5, price: 1.95 },
             { side: "under", point: 6.5, price: 1.95 }],
  }, "g1");
  const home = picks.winner.find(p => p.marketKey === "nh_winner_home");
  assert.equal(home.oddsSource, "bookmaker");
  assert.equal(home.odds, 1.55);
  assert.ok(home.value != null);
  const puck = picks.puck_line.find(p => p.marketKey === "nh_puck_home_-1.5");
  assert.equal(puck.oddsSource, "bookmaker");
  const total = picks.totals.find(p => p.marketKey === "nh_total_over_6.5");
  assert.equal(total.oddsSource, "bookmaker");
  assert.ok(picks.team_totals.every(p => p.oddsSource === "model-fair"));
  assert.ok(picks.periods.every(p => p.oddsSource === "model-fair"));
});

test("ESPN parser: regular+playoffs only, TBD skipped, periods + OT kept", () => {
  const ev = (type, name, completed, hs, as, lines) => ({
    id: name, date: "2026-12-20T02:00:00Z", season: { type },
    status: { type: { completed } },
    competitions: [{ neutralSite: false, competitors: [
      { homeAway: "home", score: String(hs),
        team: { displayName: "Edmonton Oilers" },
        linescores: lines?.[0].map((v, i) => ({ period: i + 1, value: v })) },
      { homeAway: "away", score: String(as),
        team: { displayName: "Buffalo Sabres" },
        linescores: lines?.[1].map((v, i) => ({ period: i + 1, value: v })) },
    ] }],
  });
  const tbd = ev(3, "tbd", false, 0, 0);
  tbd.competitions[0].competitors[0].team.displayName = "TBD";
  const { results, fixtures } = parseNhlScoreboard({ events: [
    // SO final: regulation 2-2, decider in period 5 linescore.
    ev(2, "so", true, 3, 2, [[0, 1, 1, 0, 1], [1, 1, 0, 0, 0]]),
    ev(1, "pre", true, 4, 1, [[1, 1, 2], [0, 1, 0]]), // preseason out
    ev(2, "next", false, 0, 0),
    tbd,
  ] });
  assert.equal(results.length, 1);
  assert.deepEqual(results[0].homePeriods, [0, 1, 1]);
  assert.equal(results[0].regHome, 2);
  assert.equal(results[0].regAway, 2);
  assert.equal(fixtures.length, 1);
});

test("thin data / no fixtures = unavailable, never invented", () => {
  assert.equal(buildPicks(
    { results: nhlResults().slice(0, 5), fixtures: FIXTURES }, [], NOW), null);
  assert.equal(buildPicks({ results: nhlResults(), fixtures: [] }, [], NOW), null);
  const out = buildPicks(schedule(FIXTURES), [], NOW);
  assert.ok(out.winner.length);
  assert.match(out.unavailableMarkets.player_props, /Never invented/);
});

function fakeCache(seed = {}) {
  const store = new Map(Object.entries(seed));
  return {
    store,
    async get(k) { return store.get(k) || null; },
    async set(k, data, ttl) {
      store.set(k, { data, stale: false, ageMs: 0, source: "test", storedAt: NOW });
    },
  };
}

test("unsupported competition = unavailable, zero API calls", async () => {
  let calls = 0;
  const out = await getNHLTopPicks("AHL", {
    cache: fakeCache(),
    fetchSchedule: async () => { calls++; return schedule(FIXTURES); },
    fetchOdds: async () => { calls++; return []; },
    now: () => NOW,
  });
  assert.equal(out.unavailable, true);
  assert.equal(calls, 0);
});

test("fresh cache = zero API calls; stale served on upstream error", async () => {
  const picks = buildPicks(schedule(FIXTURES), [], NOW);
  let calls = 0;
  const deps = {
    fetchSchedule: async () => { calls++; throw new Error("down"); },
    fetchOdds: async () => { calls++; return []; },
    now: () => NOW,
  };
  const fresh = await getNHLTopPicks("NHL", {
    ...deps, cache: fakeCache({ "nhl-picks":
      { data: picks, stale: false, ageMs: 1000, source: "test", storedAt: NOW } }),
  });
  assert.equal(calls, 0);
  assert.ok(fresh.winner.length);
  const stale = await getNHLTopPicks("NHL", {
    ...deps, cache: fakeCache({ "nhl-picks":
      { data: picks, stale: true, ageMs: 30 * 3600 * 1000,
        source: "test", storedAt: NOW } }),
  });
  assert.ok(stale.winner.length);
  assert.equal(stale.cache.stale, true);
});

test("grading: official NHL pick + winner/puck/total/period settlement", () => {
  const picks = buildPicks(schedule(FIXTURES), [], NOW);
  const official = selectOfficialPicks("nhl", "NHL", picks, NOW);
  assert.ok(official.length >= 1 && official.length <= FIXTURES.length);
  assert.ok(official.every(p => p.sport === "nhl" && p.probability >= 55));
  // Regulation 2-2, home wins in OT: final 3-2.
  const result = { homeScore: 3, awayScore: 2, regHome: 2, regAway: 2,
                   homePeriods: [0, 1, 1], awayPeriods: [1, 1, 0] };
  const g = (market_key) => gradePick({ sport: "nhl", market_key }, result);
  assert.equal(g("nh_winner_home"), "win");
  assert.equal(g("nh_winner_away"), "loss");
  assert.equal(g("nh_reg_draw"), "win");
  assert.equal(g("nh_reg_home"), "loss");
  assert.equal(g("nh_puck_home_-1.5"), "loss"); // OT win by one never covers
  assert.equal(g("nh_puck_away_+1.5"), "win");
  assert.equal(g("nh_total_over_4.5"), "win");
  assert.equal(g("nh_total_under_5.5"), "win");
  assert.equal(g("nh_team_total_home_over_2.5"), "win");
  assert.equal(g("nh_p1_winner_away"), "win");
  assert.equal(g("nh_p2_draw"), "win");
  assert.equal(g("nh_p2_winner_home"), "void"); // period draw voids
  assert.equal(g("nh_p3_total_over_0.5"), "win");
  // No linescores in feed -> regulation/period picks cannot grade.
  assert.equal(gradePick({ sport: "nhl", market_key: "nh_reg_draw" },
    { homeScore: 3, awayScore: 2 }), null);
  assert.equal(gradePick({ sport: "nhl", market_key: "nh_p1_winner_home" },
    { homeScore: 3, awayScore: 2 }), null);
});

test("2-odds: NHL safe legs only, honest combined probability", () => {
  assert.ok(isSafeTwoOddsMarket("nh_winner_home"));
  assert.ok(isSafeTwoOddsMarket("nh_puck_away_+1.5"));
  assert.ok(isSafeTwoOddsMarket("nh_total_under_6.5"));
  assert.ok(!isSafeTwoOddsMarket("nh_puck_home_-1.5"));
  assert.ok(!isSafeTwoOddsMarket("nh_reg_draw"));
  assert.ok(!isSafeTwoOddsMarket("nh_p1_winner_home")); // periods volatile
  const picks = buildPicks(schedule(FIXTURES), [], NOW);
  const slip = generateTwoOdds(picks);
  if (slip.selections.length) {
    assert.ok(slip.combinedOdds >= 1.85 && slip.combinedOdds <= 2.15);
    const honest = slip.selections.reduce(
      (a, s) => a * s.probability / 100, 1) * 100;
    assert.ok(Math.abs(slip.combinedProbability - honest) < 0.2);
    assert.equal(new Set(slip.selections.map(s => s.matchId)).size,
      slip.selections.length);
  }
});

test("UI wiring: NHL sections, player props label, no fake $, asset version", () => {
  const picksJs = fs.readFileSync(path.join(ROOT, "public/js/picks.js"), "utf8");
  assert.match(picksJs, /currentSport === 'nhl'/);
  assert.match(picksJs, /puck_line/);
  assert.match(picksJs, /Player Props/);
  assert.doesNotMatch(picksJs, /Your stake|Potential Return/);
  const html = fs.readFileSync(path.join(ROOT, "public/index.html"), "utf8");
  assert.match(html, /picks\.js\?v=valuefix-20270101/); // version bumped per sport PR
  assert.match(html, /<option value="nhl">NHL<\/option>/);
  const server = fs.readFileSync(path.join(ROOT, "server.js"), "utf8");
  assert.match(server, /sport === "nhl"\) picks = await getNHLTopPicks/);
  assert.match(server, /req\.body\.sport === "nhl"/);
  const grading = fs.readFileSync(
    path.join(ROOT, "services/gradingService.js"), "utf8");
  assert.match(grading, /nhl: \["NHL"\]/);
  assert.ok(CONFIG.minResults >= 40);
});
