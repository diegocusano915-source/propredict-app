"use strict";
const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const path = require("path");
const {
  predictGame, predictionToPicks, parseNflScoreboard,
  getNFLTopPicks, buildPicks, CONFIG,
} = require("../engines/nflEngine");
const { generateTwoOdds, isSafeTwoOddsMarket } =
  require("../services/accumulatorEngine");
const { selectOfficialPicks, gradePick } =
  require("../services/gradingEngine");

const ROOT = path.join(__dirname, "..");

/* Deterministic real-shaped results: strong team beats weak team. */
function nflResults() {
  const teams = ["Kansas City Chiefs", "Buffalo Bills", "Detroit Lions",
                 "Chicago Bears", "New York Jets", "Las Vegas Raiders"];
  const out = []; let day = 1;
  for (let r = 0; r < 10; r++)
    for (let i = 0; i < teams.length; i++) {
      const h = teams[i], a = teams[(i + 1 + r) % teams.length];
      if (h === a) continue;
      const strength = (t) => (teams.length - teams.indexOf(t)) * 2;
      out.push({ home: h, away: a,
        homeScore: 17 + strength(h) + ((i + r) % 5),
        awayScore: 17 + strength(a) + ((i * 2 + r) % 5),
        playedOn: new Date(Date.UTC(2026, 8, day++)).toISOString() });
    }
  return out;
}
function schedule(fixtures) {
  return { results: nflResults(), fixtures };
}
const FIXTURES = [
  { id: "g1", home: "Kansas City Chiefs", away: "Las Vegas Raiders", date: "2026-12-28T18:00:00Z" },
  { id: "g2", home: "Buffalo Bills", away: "New York Jets", date: "2026-12-28T21:25:00Z" },
  { id: "g3", home: "Detroit Lions", away: "Chicago Bears", date: "2026-12-29T01:15:00Z" },
  { id: "g4", home: "Chicago Bears", away: "Las Vegas Raiders", date: "2026-12-29T18:00:00Z" },
];
const NOW = Date.parse("2026-12-26T18:00:00Z");

test("NFL model: winner probs sum ~100, strong team favoured, sane total", () => {
  const pred = predictGame("Kansas City Chiefs", "Las Vegas Raiders", nflResults(),
    { matchDate: "2026-12-28T18:00:00Z" });
  const picks = predictionToPicks(pred, {}, "g1");
  const home = picks.winner.find(p => p.marketKey === "nf_winner_home");
  const away = picks.winner.find(p => p.marketKey === "nf_winner_away");
  assert.ok(Math.abs(home.probability + away.probability - 100) < 0.3);
  assert.ok(home.probability > 60, `home ${home.probability}`);
  assert.ok(pred.expectedTotal > 32 && pred.expectedTotal < 60);
  assert.ok(pred.expectedHomePoints > pred.expectedAwayPoints);
  for (const g of ["spread", "totals", "team_totals", "first_half", "quarters"])
    assert.ok(picks[g].length, g);
  assert.equal(home.sport, "nfl");
  assert.equal(home.oddsSource, "model-fair");
  assert.ok(Math.abs(home.odds - 100 / home.probability) < 0.05);
});

test("NFL spread/totals monotonic, no trivial extreme legs", () => {
  const pred = predictGame("Buffalo Bills", "New York Jets", nflResults(),
    { matchDate: "2026-12-28T21:25:00Z" });
  const picks = predictionToPicks(pred, {}, "g2");
  const all = Object.values(picks).flat();
  assert.ok(all.every(p => p.probability >= 5 && p.probability <= 95));
  const plus = picks.spread.filter(p => p.marketKey.startsWith("nf_spread_home_+"))
    .sort((a, b) => parseFloat(a.marketKey.split("+")[1]) - parseFloat(b.marketKey.split("+")[1]));
  for (let i = 1; i < plus.length; i++)
    assert.ok(plus[i].probability >= plus[i - 1].probability);
  const overs = picks.totals.filter(p => p.marketKey.startsWith("nf_total_over_"))
    .sort((a, b) => parseFloat(a.marketKey.split("_")[3]) - parseFloat(b.marketKey.split("_")[3]));
  for (let i = 1; i < overs.length; i++)
    assert.ok(overs[i].probability <= overs[i - 1].probability);
  // 1H + quarters derived shares: expected 1H total < game total.
  const h1 = picks.first_half.find(p => p.marketKey.startsWith("nf_h1_total_over_"));
  assert.ok(h1 && /1st Half Over/.test(h1.market));
  assert.ok(picks.quarters.some(p => p.marketKey.startsWith("nf_q4_")));
});

test("NFL neutral site removes home field", () => {
  const home = predictGame("Chicago Bears", "Chicago Bears", nflResults(),
    { matchDate: "2026-12-28T18:00:00Z" });
  const neutral = predictGame("Chicago Bears", "Chicago Bears", nflResults(),
    { matchDate: "2026-12-28T18:00:00Z", neutralSite: true });
  assert.ok(home.expectedMargin > neutral.expectedMargin + 1);
  assert.ok(Math.abs(neutral.expectedMargin) < 1.5);
});

test("bookmaker prices labelled + value, model stays probability", () => {
  const pred = predictGame("Kansas City Chiefs", "Las Vegas Raiders", nflResults(),
    { matchDate: "2026-12-28T18:00:00Z" });
  const picks = predictionToPicks(pred, {
    winner_home: 1.5, winner_away: 2.8,
    spread: [{ team: "home", point: -6.5, price: 1.91 },
             { team: "away", point: 6.5, price: 1.91 }],
    totals: [{ side: "over", point: 44.5, price: 1.91 },
             { side: "under", point: 44.5, price: 1.91 }],
  }, "g1");
  const home = picks.winner.find(p => p.marketKey === "nf_winner_home");
  assert.equal(home.oddsSource, "bookmaker");
  assert.equal(home.odds, 1.5);
  assert.ok(home.value != null);
  const spread = picks.spread.find(p => p.marketKey === "nf_spread_home_-6.5");
  assert.equal(spread.oddsSource, "bookmaker");
  const total = picks.totals.find(p => p.marketKey === "nf_total_over_44.5");
  assert.equal(total.oddsSource, "bookmaker");
  assert.ok(picks.team_totals.every(p => p.oddsSource === "model-fair"));
});

test("ESPN parser: regular+playoffs only, TBD skipped, linescores kept", () => {
  const ev = (type, name, completed, hs, as, lines) => ({
    id: name, date: "2026-12-20T18:00:00Z", season: { type },
    status: { type: { completed } },
    competitions: [{ neutralSite: false, competitors: [
      { homeAway: "home", score: String(hs), team: { displayName: "Buffalo Bills" },
        linescores: lines?.[0].map((v, i) => ({ period: i + 1, value: v })) },
      { homeAway: "away", score: String(as), team: { displayName: "New York Jets" },
        linescores: lines?.[1].map((v, i) => ({ period: i + 1, value: v })) },
    ] }],
  });
  const tbd = ev(3, "tbd", false, 0, 0);
  tbd.competitions[0].competitors[0].team.displayName = "TBD";
  const { results, fixtures } = parseNflScoreboard({ events: [
    ev(2, "reg", true, 27, 17, [[7, 10, 3, 7], [3, 7, 0, 7]]),
    ev(1, "pre", true, 20, 10, [[7, 3, 7, 3], [0, 7, 3, 0]]), // preseason out
    ev(2, "next", false, 0, 0),
    tbd,
  ] });
  assert.equal(results.length, 1);
  assert.equal(results[0].htHome, 17);
  assert.equal(results[0].htAway, 10);
  assert.deepEqual(results[0].homeQuarters, [7, 10, 3, 7]);
  assert.equal(fixtures.length, 1);
});

test("thin data / no fixtures = unavailable, never invented", () => {
  assert.equal(buildPicks({ results: nflResults().slice(0, 5), fixtures: FIXTURES }, [], NOW), null);
  assert.equal(buildPicks({ results: nflResults(), fixtures: [] }, [], NOW), null);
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
  const out = await getNFLTopPicks("CFL", {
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
  const fresh = await getNFLTopPicks("NFL", {
    ...deps, cache: fakeCache({ "nfl-picks":
      { data: picks, stale: false, ageMs: 1000, source: "test", storedAt: NOW } }),
  });
  assert.equal(calls, 0);
  assert.ok(fresh.winner.length);
  const stale = await getNFLTopPicks("NFL", {
    ...deps, cache: fakeCache({ "nfl-picks":
      { data: picks, stale: true, ageMs: 30 * 3600 * 1000, source: "test", storedAt: NOW } }),
  });
  assert.ok(stale.winner.length);
  assert.equal(stale.cache.stale, true);
});

test("grading: official NFL pick + winner/spread/total/1H/quarter settlement", () => {
  const picks = buildPicks(schedule(FIXTURES), [], NOW);
  const official = selectOfficialPicks("nfl", "NFL", picks, NOW);
  assert.ok(official.length >= 1 && official.length <= FIXTURES.length);
  assert.ok(official.every(p => p.sport === "nfl" && p.probability >= 55));
  const result = { homeScore: 27, awayScore: 17, htHome: 17, htAway: 10,
                   homeQuarters: [7, 10, 3, 7], awayQuarters: [3, 7, 0, 7] };
  const g = (market_key) => gradePick({ sport: "nfl", market_key }, result);
  assert.equal(g("nf_winner_home"), "win");
  assert.equal(g("nf_winner_away"), "loss");
  assert.equal(g("nf_spread_home_-6.5"), "win");
  assert.equal(g("nf_spread_away_+6.5"), "loss");
  assert.equal(g("nf_spread_home_-10"), "void"); // push on whole number
  assert.equal(g("nf_total_over_43.5"), "win");
  assert.equal(g("nf_total_under_43.5"), "loss");
  assert.equal(g("nf_team_total_home_over_24.5"), "win");
  assert.equal(g("nf_h1_winner_home"), "win");
  assert.equal(g("nf_h1_spread_home_-3.5"), "win");
  assert.equal(g("nf_h1_total_over_24.5"), "win");
  assert.equal(g("nf_q1_winner_home"), "win");
  assert.equal(g("nf_q3_winner_away"), "loss");
  assert.equal(g("nf_q2_total_over_16.5"), "win");
  // No linescores in feed -> period picks cannot grade, never guessed.
  assert.equal(gradePick({ sport: "nfl", market_key: "nf_h1_winner_home" },
    { homeScore: 27, awayScore: 17 }), null);
});

test("2-odds: NFL safe legs only, honest combined probability", () => {
  assert.ok(isSafeTwoOddsMarket("nf_winner_home"));
  assert.ok(isSafeTwoOddsMarket("nf_spread_away_+6.5"));
  assert.ok(isSafeTwoOddsMarket("nf_total_under_47.5"));
  assert.ok(!isSafeTwoOddsMarket("nf_q1_winner_home")); // quarters volatile
  assert.ok(!isSafeTwoOddsMarket("nf_spread_home_-6.5"));
  const picks = buildPicks(schedule(FIXTURES), [], NOW);
  const slip = generateTwoOdds(picks);
  if (slip.selections.length) {
    assert.ok(slip.combinedOdds >= 1.85 && slip.combinedOdds <= 2.15);
    const honest = slip.selections.reduce((a, s) => a * s.probability / 100, 1) * 100;
    assert.ok(Math.abs(slip.combinedProbability - honest) < 0.2);
    assert.equal(new Set(slip.selections.map(s => s.matchId)).size,
      slip.selections.length);
  }
});

test("UI wiring: NFL sections, player props label, no fake $, asset version", () => {
  const picksJs = fs.readFileSync(path.join(ROOT, "public/js/picks.js"), "utf8");
  assert.match(picksJs, /currentSport === 'nfl'/);
  assert.match(picksJs, /nf_q/);
  assert.match(picksJs, /Player Props/);
  assert.doesNotMatch(picksJs, /Your stake|Potential Return/);
  const html = fs.readFileSync(path.join(ROOT, "public/index.html"), "utf8");
  assert.match(html, /picks\.js\?v=valuefix-20270101/); // version bumped per sport PR
  assert.match(html, /<option value="nfl">NFL<\/option>/);
  const server = fs.readFileSync(path.join(ROOT, "server.js"), "utf8");
  assert.match(server, /sport === "nfl"\) picks = await getNFLTopPicks/);
  assert.match(server, /req\.body\.sport === "nfl"/);
  const grading = fs.readFileSync(path.join(ROOT, "services/gradingService.js"), "utf8");
  assert.match(grading, /nfl: \["NFL"\]/);
  assert.ok(CONFIG.minResults >= 32);
});
