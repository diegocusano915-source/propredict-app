"use strict";
const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const path = require("path");
const {
  predictGame, predictionToPicks, parseSchedule, parseNcaaScoreboard,
  parseBookmakerOdds, getBasketballTopPicks, buildPicks, CONFIGS,
} = require("../engines/basketballEngine");
const { generateTwoOdds, isSafeTwoOddsMarket } =
  require("../services/accumulatorEngine");

const ROOT = path.join(__dirname, "..");

/* Deterministic real-shaped results: strong team beats weak team. */
function nbaResults() {
  const teams = ["Boston Celtics", "New York Knicks", "Miami Heat",
                 "Chicago Bulls", "Phoenix Suns", "Utah Jazz"];
  const out = []; let day = 1;
  for (let r = 0; r < 12; r++)
    for (let i = 0; i < teams.length; i++) {
      const h = teams[i], a = teams[(i + 1 + r) % teams.length];
      if (h === a) continue;
      const strength = (t) => (teams.length - teams.indexOf(t)) * 4;
      out.push({ home: h, away: a,
        homeScore: 104 + strength(h) + ((i + r) % 7),
        awayScore: 104 + strength(a) + ((i * 2 + r) % 7),
        playedOn: new Date(Date.UTC(2026, 10, day++)).toISOString() });
    }
  return out;
}
function ncaaResults() {
  const teams = ["Duke Blue Devils", "Kansas Jayhawks", "UConn Huskies",
                 "Purdue Boilermakers", "Houston Cougars", "Auburn Tigers",
                 "Tennessee Volunteers", "Alabama Crimson Tide"];
  const out = []; let day = 1;
  for (let r = 0; r < 12; r++)
    for (let i = 0; i < teams.length; i++) {
      const h = teams[i], a = teams[(i + 1 + r) % teams.length];
      if (h === a) continue;
      const strength = (t) => (teams.length - teams.indexOf(t)) * 3;
      out.push({ home: h, away: a,
        homeScore: 66 + strength(h) + ((i + r) % 6),
        awayScore: 66 + strength(a) + ((i * 2 + r) % 6),
        playedOn: new Date(Date.UTC(2026, 10, day++)).toISOString() });
    }
  return out;
}

test("NBA model: winner probs sum ~100, strong team favoured, sane total", () => {
  const pred = predictGame("Boston Celtics", "Utah Jazz", nbaResults(),
    { matchDate: "2026-12-27T00:30:00Z", league: "NBA" });
  const picks = predictionToPicks(pred, {}, 1);
  const [home, away] = [picks.winner.find(p => p.marketKey === "bb_winner_home"),
                        picks.winner.find(p => p.marketKey === "bb_winner_away")];
  assert.ok(Math.abs(home.probability + away.probability - 100) < 0.3);
  assert.ok(home.probability > 60, `home ${home.probability}`);
  assert.ok(pred.expectedTotal > 200 && pred.expectedTotal < 260);
  assert.ok(pred.expectedHomePoints > pred.expectedAwayPoints);
  assert.ok(picks.spread.length && picks.totals.length && picks.team_totals.length);
  assert.ok(picks.first_half.length && picks.quarters.length);
  assert.ok(picks.winner.every(p => p.oddsSource === "model-fair" && p.odds > 1));
  assert.strictEqual(picks.winner[0].matchDate, "2026-12-27T00:30:00Z");
});

test("spread/total probabilities are monotonic in the line", () => {
  const pred = predictGame("Boston Celtics", "Miami Heat", nbaResults(), { league: "NBA" });
  const picks = predictionToPicks(pred, {}, 2);
  const overs = picks.totals.filter(p => p.marketKey.includes("_over_"))
    .sort((a, b) => parseFloat(a.marketKey.split("_").pop()) - parseFloat(b.marketKey.split("_").pop()));
  for (let i = 1; i < overs.length; i++)
    assert.ok(overs[i].probability <= overs[i - 1].probability + 0.01);
  const homeSpreads = picks.spread.filter(p => p.marketKey.startsWith("bb_spread_home_-"))
    .sort((a, b) => parseFloat(a.marketKey.split("-").pop()) - parseFloat(b.marketKey.split("-").pop()));
  for (let i = 1; i < homeSpreads.length; i++)
    assert.ok(homeSpreads[i].probability <= homeSpreads[i - 1].probability + 0.01);
});

test("bookmaker prices labelled + value, model-fair never passed off", () => {
  const pred = predictGame("Boston Celtics", "Utah Jazz", nbaResults(), { league: "NBA" });
  const book = { winner_home: 1.4, winner_away: 3.1,
    spread: [{ team: "home", point: -8.5, price: 1.91 },
             { team: "away", point: 8.5, price: 1.91 }],
    totals: [{ side: "over", point: 224.5, price: 1.95 },
             { side: "under", point: 224.5, price: 1.87 }] };
  const picks = predictionToPicks(pred, book, 3);
  const spread = picks.spread.find(p => p.marketKey === "bb_spread_home_-8.5");
  assert.strictEqual(spread.odds, 1.91);
  assert.strictEqual(spread.oddsSource, "bookmaker");
  assert.ok(spread.value != null);
  assert.ok(picks.team_totals.every(p => p.oddsSource === "model-fair"));
  const parsed = parseBookmakerOdds([{ home_team: "Boston Celtics", away_team: "Utah Jazz",
    commence_time: "2026-12-27T00:30:00Z", bookmakers: [{ markets: [
      { key: "h2h", outcomes: [{ name: "Boston Celtics", price: 1.4 }] },
      { key: "spreads", outcomes: [{ name: "Boston Celtics", point: -8.5, price: 1.91 }] },
      { key: "totals", outcomes: [{ name: "Over", point: 224.5, price: 1.95 }] },
    ] }] }]);
  assert.strictEqual(parsed[0].prices.winner_home, 1.4);
  assert.strictEqual(parsed[0].prices.spread[0].point, -8.5);
});

test("NCAA model: college scoring level, not NBA numbers", () => {
  const pred = predictGame("Duke Blue Devils", "Auburn Tigers", ncaaResults(),
    { matchDate: "2026-12-27T19:00:00Z", league: "NCAAB", config: CONFIGS.NCAAB });
  assert.ok(pred.expectedTotal > 120 && pred.expectedTotal < 180,
    `total ${pred.expectedTotal}`);
  const picks = predictionToPicks(pred, {}, 4);
  assert.ok(picks.winner.length === 2 && picks.first_half.length && picks.quarters.length);
});

test("schedule parsers: NBA + NCAA real shapes, finals vs fixtures", () => {
  const nba = parseSchedule({ leagueSchedule: { gameDates: [{ games: [
    { gameId: "1", gameStatus: 3, gameDateTimeUTC: "2026-12-20T00:00:00Z",
      homeTeam: { teamCity: "Boston", teamName: "Celtics", score: 120 },
      awayTeam: { teamCity: "Miami", teamName: "Heat", score: 110 } },
    { gameId: "2", gameStatus: 1, gameDateTimeUTC: "2026-12-27T00:30:00Z",
      homeTeam: { teamCity: "Boston", teamName: "Celtics", score: 0 },
      awayTeam: { teamCity: "Utah", teamName: "Jazz", score: 0 } },
  ] }] } });
  assert.strictEqual(nba.results.length, 1);
  assert.strictEqual(nba.fixtures[0].home, "Boston Celtics");
  const ncaa = parseNcaaScoreboard({ events: [
    { id: "9", date: "2026-12-20T19:00:00Z", status: { type: { completed: true } },
      competitions: [{ competitors: [
        { homeAway: "home", score: "80", team: { displayName: "Duke Blue Devils" } },
        { homeAway: "away", score: "70", team: { displayName: "Kansas Jayhawks" } } ] }] },
    { id: "10", date: "2026-12-27T19:00:00Z", status: { type: { completed: false } },
      competitions: [{ competitors: [
        { homeAway: "home", score: "0", team: { displayName: "Duke Blue Devils" } },
        { homeAway: "away", score: "0", team: { displayName: "Auburn Tigers" } } ] }] },
  ] });
  assert.strictEqual(ncaa.results[0].homeScore, 80);
  assert.strictEqual(ncaa.fixtures.length, 1);
});

function fakeCache() {
  const store = new Map();
  return {
    store,
    async get(key) {
      const e = store.get(key); if (!e) return null;
      return { data: e.data, storedAt: e.storedAt, expiresAt: e.expiresAt,
               ageMs: Date.now() - e.storedAt, stale: Date.now() > e.expiresAt, source: "memory" };
    },
    async set(key, data, ttl) {
      store.set(key, { data, storedAt: Date.now(), expiresAt: Date.now() + ttl });
    },
  };
}

test("NBA+NCAA only: unsupported league = unavailable, zero API calls", async () => {
  let calls = 0;
  const deps = { cache: fakeCache(),
    fetchSchedule: async () => { calls++; return { results: [], fixtures: [] }; },
    fetchOdds: async () => { calls++; return []; } };
  const out = await getBasketballTopPicks("WNBA", deps);
  assert.strictEqual(out.unavailable, true);
  assert.match(out.reason, /NBA \+ NCAA only/);
  assert.strictEqual(calls, 0);
  assert.match(out.unavailableMarkets.player_props, /Never invented/);
});

test("cached picks: fresh cache = zero API calls; stale served on upstream error", async () => {
  const cache = fakeCache();
  const schedule = { results: nbaResults(), fixtures: [
    { id: 1, home: "Boston Celtics", away: "Utah Jazz", date: "2026-12-27T00:30:00Z" },
    { id: 2, home: "Miami Heat", away: "Chicago Bulls", date: "2026-12-27T01:00:00Z" } ] };
  let calls = 0;
  const deps = { cache,
    fetchSchedule: async () => { calls++; return schedule; },
    fetchOdds: async () => { calls++; return []; },
    now: () => Date.parse("2026-12-26T18:00:00Z") };
  const first = await getBasketballTopPicks("NBA", deps);
  assert.ok(first.winner.length >= 2 && first.cache.stale === false);
  const callsAfterFirst = calls;
  const second = await getBasketballTopPicks("NBA", deps);
  assert.strictEqual(calls, callsAfterFirst, "fresh cache must not call APIs");
  assert.ok(second.winner.length >= 2);
  // Expire picks beyond SWR window, upstream dies -> stale, not error.
  const e = cache.store.get("nba-picks");
  e.storedAt = Date.now() - 30 * 3600 * 1000; e.expiresAt = e.storedAt + 3600 * 1000;
  const stale = await getBasketballTopPicks("NBA", { ...deps,
    fetchSchedule: async () => { throw new Error("down"); } });
  assert.strictEqual(stale.cache.stale, true);
  assert.ok(stale.winner.length >= 2);
});

test("thin/no results -> unavailable, never market echo", () => {
  const out = buildPicks({ results: [], fixtures: [
    { id: 1, home: "Boston Celtics", away: "Utah Jazz", date: "2026-12-27T00:30:00Z" }] },
    [], Date.parse("2026-12-26T18:00:00Z"), "NBA");
  assert.strictEqual(out, null);
});

test("2-odds basketball: safe legs, honest combined probability", () => {
  const schedule = { results: nbaResults(), fixtures: [
    { id: 1, home: "Boston Celtics", away: "Utah Jazz", date: "2026-12-27T00:30:00Z" },
    { id: 2, home: "New York Knicks", away: "Phoenix Suns", date: "2026-12-27T01:00:00Z" },
    { id: 3, home: "Miami Heat", away: "Chicago Bulls", date: "2026-12-27T02:00:00Z" } ] };
  const picks = buildPicks(schedule, [], Date.parse("2026-12-26T18:00:00Z"), "NBA");
  assert.ok(isSafeTwoOddsMarket("bb_winner_home"));
  assert.ok(isSafeTwoOddsMarket("bb_total_under_234.5"));
  assert.ok(!isSafeTwoOddsMarket("bb_q1_winner_home"));
  const slip = generateTwoOdds(picks);
  if (slip.selections.length) {
    assert.ok(slip.combinedOdds >= 1.85 && slip.combinedOdds <= 2.15);
    const honest = slip.selections.reduce((a, x) => a * (x.probability / 100), 1) * 100;
    assert.ok(Math.abs(slip.combinedProbability - honest) < 0.2);
    assert.ok(slip.combinedProbability < 80, "never dressed up as 80%");
    assert.strictEqual(new Set(slip.selections.map(x => x.matchId)).size, slip.selections.length);
  } else {
    assert.match(slip.reason, /No safe combination/);
  }
});

test("UI: NBA+NCAA options, basketball sections, player props unavailable, no fake $", () => {
  const comp = fs.readFileSync(path.join(ROOT, "public/js/competition.js"), "utf8");
  assert.match(comp, /addOption\("NBA", "NBA"\)/);
  assert.match(comp, /addOption\("NCAAB", "NCAA"\)/);
  assert.ok(!comp.includes("WNBA"));
  const picks = fs.readFileSync(path.join(ROOT, "public/js/picks.js"), "utf8");
  for (const s of ["Winner", "Spread Handicap", "1st Half (derived from pace)",
                   "Quarters (derived from pace)", "Player Props",
                   "sport: window.currentSport"])
    assert.ok(picks.includes(s), s);
  assert.ok(!/Your stake|Potential Return/.test(picks));
  const server = fs.readFileSync(path.join(ROOT, "server.js"), "utf8");
  assert.match(server, /sport === "basketball" \? await getBasketballTopPicks/);
});
