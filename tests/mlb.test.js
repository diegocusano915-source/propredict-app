"use strict";
const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const path = require("path");
const {
  predictGame, predictionToPicks, parseMlbScoreboard,
  getMLBTopPicks, buildPicks, marketProbabilities, CONFIG,
} = require("../engines/mlbEngine");
const { generateTwoOdds, isSafeTwoOddsMarket } =
  require("../services/accumulatorEngine");
const { selectOfficialPicks, gradePick } =
  require("../services/gradingEngine");

const ROOT = path.join(__dirname, "..");

/* Deterministic real-shaped results: strong team beats weak team. */
function mlbResults() {
  const teams = ["Los Angeles Dodgers", "New York Yankees", "Houston Astros",
                 "Chicago White Sox", "Colorado Rockies", "Oakland Athletics"];
  const out = []; let day = 1;
  for (let r = 0; r < 20; r++)
    for (let i = 0; i < teams.length; i++) {
      const h = teams[i], a = teams[(i + 1 + r) % teams.length];
      if (h === a) continue;
      const strength = (t) => (teams.length - teams.indexOf(t)) * 0.55;
      let hs = Math.round(2.2 + strength(h) + ((i + r) % 3));
      let as = Math.round(2.2 + strength(a) + ((i * 2 + r) % 3));
      if (hs === as) hs += 1; // final incl. extras never ties
      out.push({ home: h, away: a, homeScore: hs, awayScore: as,
        playedOn: new Date(Date.UTC(2026, 5, day++)).toISOString() });
    }
  return out;
}
function schedule(fixtures) {
  return { results: mlbResults(), fixtures };
}
const FIXTURES = [
  { id: "g1", home: "Los Angeles Dodgers", away: "Oakland Athletics", date: "2026-12-28T02:00:00Z" },
  { id: "g2", home: "New York Yankees", away: "Colorado Rockies", date: "2026-12-28T01:00:00Z" },
  { id: "g3", home: "Houston Astros", away: "Chicago White Sox", date: "2026-12-29T02:00:00Z" },
  { id: "g4", home: "Chicago White Sox", away: "Oakland Athletics", date: "2026-12-29T01:30:00Z" },
];
const NOW = Date.parse("2026-12-26T18:00:00Z");

test("MLB model: winner probs sum ~100, strong team favoured, sane runs", () => {
  const pred = predictGame("Los Angeles Dodgers", "Oakland Athletics", mlbResults(),
    { matchDate: "2026-12-28T02:00:00Z" });
  const picks = predictionToPicks(pred, {}, "g1");
  const home = picks.winner.find(p => p.marketKey === "ml_winner_home");
  const away = picks.winner.find(p => p.marketKey === "ml_winner_away");
  assert.ok(Math.abs(home.probability + away.probability - 100) < 0.3);
  assert.ok(home.probability > 58, `home ${home.probability}`);
  assert.ok(pred.expectedTotal > 6 && pred.expectedTotal < 13);
  assert.ok(pred.lambdaHome > pred.lambdaAway);
  for (const g of ["run_line", "totals", "team_totals", "first_five"])
    assert.ok(picks[g].length, g);
  assert.equal(home.sport, "mlb");
  assert.equal(home.oddsSource, "model-fair");
  assert.ok(Math.abs(home.odds - 100 / home.probability) < 0.05);
});

test("9-inning 3-way sums ~100; extras split coherent with winner", () => {
  const mp = marketProbabilities(5.2, 3.8);
  assert.ok(Math.abs(mp.regHome + mp.regDraw + mp.regAway - 1) < 0.002);
  assert.ok(Math.abs(mp.winHome + mp.winAway - 1) < 0.002);
  assert.ok(mp.winHome > mp.regHome); // extras share adds to favourite
  assert.ok(mp.regDraw > 0.05 && mp.regDraw < 0.2, `tied ${mp.regDraw}`);
  assert.ok(mp.extrasHomeShare > 0.52);
  const even = marketProbabilities(4.5, 4.5);
  assert.ok(even.winHome > 0.5 && even.winHome < 0.53); // home bats last
});

test("run line: -1.5 needs 2+ margin, +1.5 complement, monotonic totals", () => {
  const pred = predictGame("New York Yankees", "Colorado Rockies", mlbResults(),
    { matchDate: "2026-12-28T01:00:00Z" });
  const picks = predictionToPicks(pred, {}, "g2");
  const all = Object.values(picks).flat();
  assert.ok(all.every(p => p.probability >= 5 && p.probability <= 95));
  const minus = picks.run_line.find(p => p.marketKey === "ml_run_home_-1.5");
  const plus = picks.run_line.find(p => p.marketKey === "ml_run_away_+1.5");
  assert.ok(Math.abs(minus.probability + plus.probability - 100) < 0.3);
  const minus25 = picks.run_line.find(p => p.marketKey === "ml_run_home_-2.5");
  assert.ok(minus25.probability < minus.probability);
  const overs = picks.totals.filter(p => p.marketKey.startsWith("ml_total_over_"))
    .sort((a, b) => parseFloat(a.marketKey.split("_")[3]) -
                    parseFloat(b.marketKey.split("_")[3]));
  for (let i = 1; i < overs.length; i++)
    assert.ok(overs[i].probability <= overs[i - 1].probability);
  // First-5 legs exist: winner both ways, draw, totals.
  for (const k of ["ml_f5_winner_home", "ml_f5_winner_away", "ml_f5_draw",
                   "ml_f5_total_over_4.5", "ml_f5_total_under_4.5"])
    assert.ok(picks.first_five.some(x => x.marketKey === k), k);
});

test("neutral site removes home field", () => {
  const home = predictGame("Houston Astros", "Houston Astros",
    mlbResults(), { matchDate: "2026-12-28T02:00:00Z" });
  const neutral = predictGame("Houston Astros", "Houston Astros",
    mlbResults(), { matchDate: "2026-12-28T02:00:00Z", neutralSite: true });
  assert.ok(home.lambdaHome > neutral.lambdaHome + 0.03);
  assert.ok(Math.abs(neutral.lambdaHome - neutral.lambdaAway) < 0.05);
});

test("bookmaker prices labelled + value, model stays probability", () => {
  const pred = predictGame("Los Angeles Dodgers", "Oakland Athletics", mlbResults(),
    { matchDate: "2026-12-28T02:00:00Z" });
  const picks = predictionToPicks(pred, {
    winner_home: 1.55, winner_away: 2.6,
    spread: [{ team: "home", point: -1.5, price: 2.1 },
             { team: "away", point: 1.5, price: 1.8 }],
    totals: [{ side: "over", point: 8.5, price: 1.95 },
             { side: "under", point: 8.5, price: 1.95 }],
  }, "g1");
  const home = picks.winner.find(p => p.marketKey === "ml_winner_home");
  assert.equal(home.oddsSource, "bookmaker");
  assert.equal(home.odds, 1.55);
  assert.ok(home.value != null);
  const run = picks.run_line.find(p => p.marketKey === "ml_run_home_-1.5");
  assert.equal(run.oddsSource, "bookmaker");
  const total = picks.totals.find(p => p.marketKey === "ml_total_over_8.5");
  assert.equal(total.oddsSource, "bookmaker");
  assert.ok(picks.team_totals.every(p => p.oddsSource === "model-fair"));
  assert.ok(picks.first_five.every(p => p.oddsSource === "model-fair"));
});

test("ESPN parser: regular+postseason only, TBD skipped, innings + F5 kept", () => {
  const ev = (type, name, completed, hs, as, lines) => ({
    id: name, date: "2026-06-20T02:00:00Z", season: { type },
    status: { type: { completed } },
    competitions: [{ neutralSite: false, competitors: [
      { homeAway: "home", score: String(hs),
        team: { displayName: "Los Angeles Dodgers" },
        linescores: lines?.[0].map((v, i) => ({ period: i + 1, value: v })) },
      { homeAway: "away", score: String(as),
        team: { displayName: "San Diego Padres" },
        linescores: lines?.[1].map((v, i) => ({ period: i + 1, value: v })) },
    ] }],
  });
  const tbd = ev(3, "tbd", false, 0, 0);
  tbd.competitions[0].competitors[0].team.displayName = "TBD";
  const { results, fixtures } = parseMlbScoreboard({ events: [
    // Home wins 5-3, no bottom 9th needed (8 home innings).
    ev(2, "reg", true, 5, 3, [[2, 0, 1, 0, 0, 1, 0, 1], [0, 1, 0, 0, 1, 0, 1, 0, 0]]),
    ev(1, "spring", true, 7, 2, [[1, 1, 1, 1, 1, 1, 1, 0], [0, 0, 1, 0, 1, 0, 0, 0, 0]]),
    ev(2, "next", false, 0, 0),
    tbd,
  ] });
  assert.equal(results.length, 1);
  assert.equal(results[0].f5Home, 3);
  assert.equal(results[0].f5Away, 2);
  assert.equal(fixtures.length, 1);
});

test("thin data / no fixtures = unavailable, never invented", () => {
  assert.equal(buildPicks(
    { results: mlbResults().slice(0, 10), fixtures: FIXTURES }, [], NOW), null);
  assert.equal(buildPicks({ results: mlbResults(), fixtures: [] }, [], NOW), null);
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
  const out = await getMLBTopPicks("NPB", {
    cache: fakeCache(),
    fetchSchedule: async () => { calls++; return schedule(FIXTURES); },
    fetchOdds: async () => { calls++; return []; },
    now: () => NOW,
  });
  assert.equal(out.unavailable, true);
  assert.equal(calls, 0);
});

test("off-season empty feed = honest unavailable, not upstream error", async () => {
  const out = await getMLBTopPicks("MLB", {
    cache: fakeCache(),
    fetchSchedule: async () => ({ results: [], fixtures: [] }),
    fetchOdds: async () => [],
    now: () => NOW,
  });
  assert.equal(out.unavailable, true);
  assert.match(out.reason, /off-season/);
});

test("fresh cache = zero API calls; stale served on upstream error", async () => {
  const picks = buildPicks(schedule(FIXTURES), [], NOW);
  let calls = 0;
  const deps = {
    fetchSchedule: async () => { calls++; throw new Error("down"); },
    fetchOdds: async () => { calls++; return []; },
    now: () => NOW,
  };
  const fresh = await getMLBTopPicks("MLB", {
    ...deps, cache: fakeCache({ "mlb-picks":
      { data: picks, stale: false, ageMs: 1000, source: "test", storedAt: NOW } }),
  });
  assert.equal(calls, 0);
  assert.ok(fresh.winner.length);
  const stale = await getMLBTopPicks("MLB", {
    ...deps, cache: fakeCache({ "mlb-picks":
      { data: picks, stale: true, ageMs: 30 * 3600 * 1000,
        source: "test", storedAt: NOW } }),
  });
  assert.ok(stale.winner.length);
  assert.equal(stale.cache.stale, true);
});

test("grading: official MLB pick + winner/run/total/F5 settlement", () => {
  const picks = buildPicks(schedule(FIXTURES), [], NOW);
  const official = selectOfficialPicks("mlb", "MLB", picks, NOW);
  assert.ok(official.length >= 1 && official.length <= FIXTURES.length);
  assert.ok(official.every(p => p.sport === "mlb" && p.probability >= 55));
  // Home wins 5-3; F5 was 3-2.
  const result = { homeScore: 5, awayScore: 3, f5Home: 3, f5Away: 2 };
  const g = (market_key) => gradePick({ sport: "mlb", market_key }, result);
  assert.equal(g("ml_winner_home"), "win");
  assert.equal(g("ml_winner_away"), "loss");
  assert.equal(g("ml_run_home_-1.5"), "win"); // 2-run margin covers
  assert.equal(g("ml_run_away_+1.5"), "loss");
  assert.equal(g("ml_run_home_-2.5"), "loss");
  assert.equal(g("ml_total_over_7.5"), "win");
  assert.equal(g("ml_total_under_8.5"), "win");
  assert.equal(g("ml_team_total_home_over_4.5"), "win");
  assert.equal(g("ml_f5_winner_home"), "win");
  assert.equal(g("ml_f5_draw"), "loss");
  assert.equal(g("ml_f5_total_over_4.5"), "win");
  assert.equal(g("ml_f5_total_under_5.5"), "win");
  // Extras 1-run final never covers -1.5; F5 tie voids winner legs.
  const extras = { homeScore: 4, awayScore: 3, f5Home: 2, f5Away: 2 };
  const ge = (market_key) => gradePick({ sport: "mlb", market_key }, extras);
  assert.equal(ge("ml_run_home_-1.5"), "loss");
  assert.equal(ge("ml_run_away_+1.5"), "win");
  assert.equal(ge("ml_f5_winner_home"), "void");
  assert.equal(ge("ml_f5_draw"), "win");
  // No linescores in feed -> F5 picks cannot grade, never guessed.
  assert.equal(gradePick({ sport: "mlb", market_key: "ml_f5_winner_home" },
    { homeScore: 5, awayScore: 3 }), null);
});

test("2-odds: MLB safe legs only, honest combined probability", () => {
  assert.ok(isSafeTwoOddsMarket("ml_winner_home"));
  assert.ok(isSafeTwoOddsMarket("ml_run_away_+1.5"));
  assert.ok(isSafeTwoOddsMarket("ml_total_under_9.5"));
  assert.ok(!isSafeTwoOddsMarket("ml_run_home_-1.5"));
  assert.ok(!isSafeTwoOddsMarket("ml_f5_winner_home")); // F5 volatile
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

test("UI wiring: MLB sections, player props label, no fake $, asset version", () => {
  const picksJs = fs.readFileSync(path.join(ROOT, "public/js/picks.js"), "utf8");
  assert.match(picksJs, /currentSport === 'mlb'/);
  assert.match(picksJs, /run_line/);
  assert.match(picksJs, /first_five/);
  assert.match(picksJs, /'run_line', 'first_five',/); // normalizePicks keeps groups
  assert.match(picksJs, /Player Props/);
  assert.doesNotMatch(picksJs, /Your stake|Potential Return/);
  const html = fs.readFileSync(path.join(ROOT, "public/index.html"), "utf8");
  assert.match(html, /picks\.js\?v=valuefix-20270101/);
  assert.match(html, /<option value="mlb">MLB<\/option>/);
  const server = fs.readFileSync(path.join(ROOT, "server.js"), "utf8");
  assert.match(server, /sport === "mlb"\) picks = await getMLBTopPicks/);
  assert.match(server, /req\.body\.sport === "mlb"/);
  const grading = fs.readFileSync(
    path.join(ROOT, "services/gradingService.js"), "utf8");
  assert.match(grading, /mlb: \["MLB"\]/);
  assert.ok(CONFIG.minResults >= 60);
});
