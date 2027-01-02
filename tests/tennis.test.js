"use strict";
const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const path = require("path");
const {
  predictMatch, predictionToPicks, parseScoreboard, parseRankings,
  parseBookmakerOdds, getTennisTopPicks, buildPicks, setDistribution,
  rankingPriorElo,
} = require("../engines/tennisEngine");
const { generateTwoOdds, isSafeTwoOddsMarket } =
  require("../services/accumulatorEngine");

const ROOT = path.join(__dirname, "..");

/* Deterministic real-shaped results: strong player beats weak. */
function tennisResults() {
  const players = ["Alpha Star", "Bravo Pro", "Charlie Mid",
                   "Delta Journeyman", "Echo Qualifier", "Foxtrot Rookie"];
  const out = []; let day = 1;
  for (let r = 0; r < 10; r++)
    for (let i = 0; i < players.length; i++) {
      const h = players[i], a = players[(i + 1 + r) % players.length];
      if (h === a) continue;
      const hStronger = players.indexOf(h) < players.indexOf(a);
      const straight = Math.abs(players.indexOf(h) - players.indexOf(a)) >= 3;
      out.push({ home: h, away: a,
        homeSets: hStronger ? 2 : (straight ? 0 : 1),
        awaySets: hStronger ? (straight ? 0 : 1) : 2,
        homeGames: hStronger ? 12 : 7, awayGames: hStronger ? 7 : 12,
        playedOn: new Date(Date.UTC(2026, 10, day++)).toISOString(),
        tournament: "Sample Open", bestOf: 3 });
    }
  return out;
}
const rankings = {
  "alpha star": { rank: 3, points: 8000, name: "Alpha Star" },
  "foxtrot rookie": { rank: 180, points: 320, name: "Foxtrot Rookie" },
};

test("model: winner probs sum ~100, favourite favoured, sane games", () => {
  const pred = predictMatch("Alpha Star", "Foxtrot Rookie", tennisResults(),
    { matchDate: "2026-12-28T10:00:00Z", tour: "ATP", rankings });
  const picks = predictionToPicks(pred, {}, 1);
  const home = picks.winner.find(p => p.marketKey === "tn_winner_home");
  const away = picks.winner.find(p => p.marketKey === "tn_winner_away");
  assert.ok(Math.abs(home.probability + away.probability - 100) < 0.3);
  assert.ok(home.probability > 65, `home ${home.probability}`);
  assert.ok(pred.expectedGames > 16 && pred.expectedGames < 26);
  assert.ok(picks.set_handicap.length >= 2 && picks.total_games.length >= 6);
  assert.ok(picks.sets.length >= 2 && picks.first_set.length === 2);
  assert.ok(picks.winner.every(p => p.oddsSource === "model-fair" && p.odds > 1));
  assert.strictEqual(home.matchDate, "2026-12-28T10:00:00Z");
  assert.strictEqual(home.sport, "tennis");
});

test("set distribution exact: BO3 + BO5, decider, handicap logic", () => {
  const d3 = setDistribution(0.6, 3);
  assert.ok(Math.abs(d3.homeWin - 0.648) < 0.001);
  assert.ok(Math.abs(d3.decider - 0.48) < 0.001);
  const d5 = setDistribution(0.6, 5);
  assert.ok(d5.homeWin > d3.homeWin); // longer format helps favourite
  assert.ok(d5.expectedSets > 3 && d5.expectedSets < 5);
  const pred = predictMatch("Alpha Star", "Charlie Mid", tennisResults(), { rankings });
  const picks = predictionToPicks(pred, {}, 2);
  const minus = picks.set_handicap.find(p => p.marketKey === "tn_set_hcap_home_-1.5");
  const plusAway = picks.set_handicap.find(p => p.marketKey === "tn_set_hcap_away_+1.5");
  assert.ok(Math.abs(minus.probability + plusAway.probability - 100) < 0.3);
  const over = picks.sets.find(p => p.marketKey === "tn_sets_over_2.5");
  const under = picks.sets.find(p => p.marketKey === "tn_sets_under_2.5");
  assert.ok(Math.abs(over.probability + under.probability - 100) < 0.3);
});

test("total games over probabilities monotonic in line", () => {
  const pred = predictMatch("Bravo Pro", "Charlie Mid", tennisResults(), { rankings });
  const picks = predictionToPicks(pred, {}, 3);
  const overs = picks.total_games.filter(p => p.marketKey.includes("_over_"))
    .sort((a, b) => parseFloat(a.marketKey.split("_").pop()) - parseFloat(b.marketKey.split("_").pop()));
  for (let i = 1; i < overs.length; i++)
    assert.ok(overs[i].probability <= overs[i - 1].probability + 0.01);
});

test("ranking prior: more points = higher Elo, clamped", () => {
  assert.ok(rankingPriorElo(10000) > rankingPriorElo(1000));
  assert.ok(rankingPriorElo(1000) > rankingPriorElo(100));
  assert.ok(rankingPriorElo(999999) <= 1900 && rankingPriorElo(1) >= 1350);
  assert.strictEqual(rankingPriorElo(0), 1500);
});

test("bookmaker prices labelled + value, model-fair never passed off", () => {
  const pred = predictMatch("Alpha Star", "Foxtrot Rookie", tennisResults(), { rankings });
  const picks = predictionToPicks(pred,
    { winner_home: 1.9, totalGames: [{ side: "over", point: 20.5, price: 1.95 }],
      gameHandicap: [{ team: "home", point: -4.5, price: 2.0 }] }, 4);
  const home = picks.winner.find(p => p.marketKey === "tn_winner_home");
  assert.strictEqual(home.oddsSource, "bookmaker");
  assert.strictEqual(home.odds, 1.9);
  assert.ok(home.value > 0);
  const away = picks.winner.find(p => p.marketKey === "tn_winner_away");
  assert.strictEqual(away.oddsSource, "model-fair");
  assert.ok(picks.set_handicap.some(p => p.marketKey.startsWith("tn_game_hcap")));
});

test("ESPN scoreboard parser: singles only, sets/games, TBD skipped", () => {
  const comp = (id, home, away, completed, hs, as) => ({
    id, date: "2026-12-20T10:00Z", timeValid: true,
    status: { type: { completed, state: completed ? "post" : "pre" } },
    format: { regulation: { periods: 3 } },
    competitors: [
      { homeAway: "home", winner: completed && hs > as,
        athlete: { displayName: home },
        linescores: completed ? [{ value: 6, winner: hs > 0 }, { value: 6, winner: hs > 1 }] : [] },
      { homeAway: "away", winner: completed && as > hs,
        athlete: { displayName: away },
        linescores: completed ? [{ value: 3, winner: as > 0 }, { value: 4, winner: as > 1 }] : [] },
    ] });
  const data = { events: [{ name: "Sample Open", groupings: [
    { grouping: { slug: "mens-singles" }, competitions: [
      comp("1", "Alpha Star", "Foxtrot Rookie", true, 2, 0),
      comp("2", "Bravo Pro", "Charlie Mid", false, 0, 0),
      comp("3", "TBD", "Delta Journeyman", false, 0, 0)] },
    { grouping: { slug: "mens-doubles" }, competitions: [
      comp("4", "Alpha Star", "Bravo Pro", true, 2, 0)] },
  ] }] };
  const { results, fixtures } = parseScoreboard(data);
  assert.strictEqual(results.length, 1);
  assert.strictEqual(results[0].homeSets, 2);
  assert.strictEqual(results[0].homeGames, 12);
  assert.strictEqual(fixtures.length, 1);
  assert.strictEqual(fixtures[0].tournament, "Sample Open");
});

test("ESPN rankings + Odds API parsers", () => {
  const rk = parseRankings({ rankings: [{ ranks: [
    { current: 1, points: 10350, athlete: { displayName: "Alexander Zverev" } }] }] });
  assert.strictEqual(rk["alexander zverev"].rank, 1);
  const odds = parseBookmakerOdds([{ home_team: "Alpha Star", away_team: "Foxtrot Rookie",
    bookmakers: [{ markets: [
      { key: "h2h", outcomes: [{ name: "Alpha Star", price: 1.25 },
                               { name: "Foxtrot Rookie", price: 4.0 }] },
      { key: "spreads", outcomes: [{ name: "Alpha Star", point: -5.5, price: 1.9 }] },
      { key: "totals", outcomes: [{ name: "Over", point: 20.5, price: 1.85 }] },
    ] }] }]);
  assert.strictEqual(odds[0].prices.winner_home, 1.25);
  assert.strictEqual(odds[0].prices.gameHandicap[0].point, -5.5);
  assert.strictEqual(odds[0].prices.totalGames[0].side, "over");
});

function fakeCache(seed = {}) {
  const store = new Map(Object.entries(seed));
  return { store,
    async get(k) { return store.get(k) || null; },
    async set(k, data, ttl) { store.set(k, { data, stale: false, ageMs: 0, source: "test", storedAt: Date.now() }); } };
}
const future = () => new Date(Date.now() + 86400000).toISOString();

test("unsupported tour = unavailable, zero API calls", async () => {
  let calls = 0;
  const picks = await getTennisTopPicks("CHALLENGER", {
    cache: fakeCache(),
    fetchData: async () => { calls++; throw new Error("should not be called"); },
    fetchOdds: async () => { calls++; return []; },
  });
  assert.strictEqual(picks.unavailable, true);
  assert.strictEqual(calls, 0);
});

test("fresh cache = zero API calls; stale served on upstream error", async () => {
  const data = { results: tennisResults(), rankings,
    fixtures: [{ id: "f1", home: "Alpha Star", away: "Foxtrot Rookie",
                 date: future(), tournament: "Sample Open", bestOf: 3 }] };
  const built = buildPicks(data, [], Date.now(), "ATP");
  assert.ok(built && built.winner.length);
  let calls = 0;
  const fresh = await getTennisTopPicks("ATP", {
    cache: fakeCache({ "atp-tennis-picks": { data: built, stale: false, ageMs: 0, source: "test", storedAt: Date.now() } }),
    fetchData: async () => { calls++; throw new Error("no"); },
    fetchOdds: async () => { calls++; return []; },
  });
  assert.strictEqual(calls, 0);
  assert.ok(fresh.winner.length);
  const stale = await getTennisTopPicks("ATP", {
    cache: fakeCache({ "atp-tennis-picks": { data: built, stale: true, ageMs: 48 * 3600 * 1000, source: "test", storedAt: Date.now() - 48 * 3600 * 1000 } }),
    fetchData: async () => { throw new Error("upstream down"); },
    fetchOdds: async () => [],
  });
  assert.ok(stale.winner.length);
  assert.strictEqual(stale.cache.stale, true);
});

test("thin data = unavailable, never invented", async () => {
  const picks = await getTennisTopPicks("WTA", {
    cache: fakeCache(),
    fetchData: async () => ({ results: tennisResults().slice(0, 5), rankings: {},
      fixtures: [{ id: "x", home: "Unknown One", away: "Unknown Two", date: future(), bestOf: 3 }] }),
    fetchOdds: async () => [],
  });
  assert.strictEqual(picks.unavailable, true);
  assert.strictEqual(picks.winner.length, 0);
});

test("2-odds safe tennis legs, honest combined probability", () => {
  assert.ok(isSafeTwoOddsMarket("tn_winner_home"));
  assert.ok(isSafeTwoOddsMarket("tn_set_hcap_away_+1.5"));
  assert.ok(!isSafeTwoOddsMarket("tn_set_hcap_home_-1.5"));
  assert.ok(!isSafeTwoOddsMarket("tn_first_set_home"));
  const data = { results: tennisResults(), rankings, fixtures: [
    { id: "a", home: "Alpha Star", away: "Foxtrot Rookie", date: future(), bestOf: 3 },
    { id: "b", home: "Bravo Pro", away: "Echo Qualifier", date: future(), bestOf: 3 },
    { id: "c", home: "Charlie Mid", away: "Foxtrot Rookie", date: future(), bestOf: 3 },
    { id: "d", home: "Alpha Star", away: "Echo Qualifier", date: future(), bestOf: 3 },
  ] };
  const picks = buildPicks(data, [], Date.now(), "ATP");
  const slip = generateTwoOdds(picks, {});
  if (slip.selections.length) {
    assert.ok(slip.combinedOdds >= 1.85 && slip.combinedOdds <= 2.15);
    const honest = slip.selections.reduce((a, x) => a * x.probability / 100, 1) * 100;
    assert.ok(Math.abs(slip.combinedProbability - honest) < 0.2);
    assert.strictEqual(new Set(slip.selections.map(x => x.matchId)).size, slip.selections.length);
  } else {
    assert.ok(slip.reason); // no safe combo = empty + reason, nothing forced
  }
});

test("UI: tennis sections wired, no fake $, asset version bumped", () => {
  const picksJs = fs.readFileSync(path.join(ROOT, "public/js/picks.js"), "utf8");
  assert.ok(picksJs.includes("set_handicap") && picksJs.includes("total_games"));
  assert.ok(picksJs.includes("Aces"));
  assert.ok(!/Your stake|Potential Return/.test(picksJs));
  const index = fs.readFileSync(path.join(ROOT, "public/index.html"), "utf8");
  assert.match(index, /picks\.js\?v=valuefix-20270101/); // version bumped per sport PR
  const server = fs.readFileSync(path.join(ROOT, "server.js"), "utf8");
  assert.ok(server.includes('sport === "tennis"'));
});
