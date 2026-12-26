"use strict";
const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const path = require("path");
const {
  predictMatch, predictionToPicks, parseTournament, selectTournaments,
  parseBookmakerOdds, getDartsTopPicks, buildPicks, matchDistribution,
  setOutcomes, rankingPriorElo,
} = require("../engines/dartsEngine");
const { generateTwoOdds, isSafeTwoOddsMarket } =
  require("../services/accumulatorEngine");

const ROOT = path.join(__dirname, "..");

function dartsResults() {
  const players = ["Alpha Ace", "Bravo Pro", "Charlie Mid",
                   "Delta Journeyman", "Echo Qualifier", "Foxtrot Rookie"];
  const out = []; let day = 1;
  for (let r = 0; r < 8; r++)
    for (let i = 0; i < players.length; i++) {
      const h = players[i], a = players[(i + 1 + r) % players.length];
      if (h === a) continue;
      const hStronger = players.indexOf(h) < players.indexOf(a);
      const straight = Math.abs(players.indexOf(h) - players.indexOf(a)) >= 3;
      out.push({ home: h, away: a,
        homeSets: hStronger ? 3 : (straight ? 0 : 1),
        awaySets: hStronger ? (straight ? 0 : 1) : 3,
        playedOn: new Date(Date.UTC(2026, 11, day++)).toISOString(),
        tournament: "Sample Worlds", format: { setsToWin: 3, legsToWin: 3 } });
    }
  return out;
}
const rankings = {
  "alpha ace": { rank: 1, name: "Alpha Ace" },
  "bravo pro": { rank: 9, name: "Bravo Pro" },
  "foxtrot rookie": { rank: 120, name: "Foxtrot Rookie" },
};

test("model: winner probs sum ~100, favourite favoured, sane legs", () => {
  const pred = predictMatch("Alpha Ace", "Foxtrot Rookie", dartsResults(),
    { matchDate: "2026-12-28T20:00:00Z", rankings,
      format: { setsToWin: 3, legsToWin: 3 } });
  const picks = predictionToPicks(pred, {}, 1);
  const home = picks.winner.find(p => p.marketKey === "dt_winner_home");
  const away = picks.winner.find(p => p.marketKey === "dt_winner_away");
  assert.ok(Math.abs(home.probability + away.probability - 100) < 0.3);
  assert.ok(home.probability > 65, `home ${home.probability}`);
  assert.ok(pred.expectedLegs > 9 && pred.expectedLegs < 25);
  assert.ok(picks.leg_handicap.length >= 8 && picks.total_legs.length >= 6);
  assert.ok(picks.winner.every(p => p.oddsSource === "model-fair" && p.odds > 1));
  assert.strictEqual(home.matchDate, "2026-12-28T20:00:00Z");
  assert.strictEqual(home.sport, "darts");
});

test("distribution exact: probs sum 1, longer format helps favourite", () => {
  const so = setOutcomes(0.55, 3);
  assert.ok(Math.abs(so.reduce((s, o) => s + o.prob, 0) - 1) < 1e-9);
  const short = matchDistribution(0.55, { setsToWin: 1, legsToWin: 4 });
  const long = matchDistribution(0.55, { setsToWin: 4, legsToWin: 3 });
  for (const d of [short, long])
    assert.ok(Math.abs(d.finals.reduce((s, f) => s + f.prob, 0) - 1) < 1e-9);
  assert.ok(long.homeWin > short.homeWin);
  const even = matchDistribution(0.5, { setsToWin: 3, legsToWin: 3 });
  assert.ok(Math.abs(even.homeWin - 0.5) < 1e-9);
  assert.ok(Math.abs(even.expectedMargin) < 1e-9);
});

test("leg handicap complements exact, total legs monotonic", () => {
  const pred = predictMatch("Charlie Mid", "Delta Journeyman", dartsResults(), { rankings });
  const picks = predictionToPicks(pred, {}, 2);
  const minus = picks.leg_handicap.find(p => p.marketKey === "dt_leg_hcap_home_-2.5");
  const plusAway = picks.leg_handicap.find(p => p.marketKey === "dt_leg_hcap_away_+2.5");
  assert.ok(Math.abs(minus.probability + plusAway.probability - 100) < 0.3);
  const awayMinus = picks.leg_handicap.find(p => p.marketKey === "dt_leg_hcap_away_-1.5");
  const plusHome = picks.leg_handicap.find(p => p.marketKey === "dt_leg_hcap_home_+1.5");
  assert.ok(Math.abs(awayMinus.probability + plusHome.probability - 100) < 0.3);
  const overs = picks.total_legs.filter(p => p.marketKey.includes("_over_"))
    .sort((a, b) => parseFloat(a.marketKey.split("_").pop()) -
                    parseFloat(b.marketKey.split("_").pop()));
  for (let i = 1; i < overs.length; i++)
    assert.ok(overs[i].probability <= overs[i - 1].probability + 0.01);
});

test("ranking prior: better rank = higher Elo, clamped", () => {
  assert.ok(rankingPriorElo(1) > rankingPriorElo(16));
  assert.ok(rankingPriorElo(16) > rankingPriorElo(128));
  assert.ok(rankingPriorElo(1) <= 1780 && rankingPriorElo(999) >= 1250);
});

test("bookmaker winner labelled + value, handicap stays model-fair", () => {
  const pred = predictMatch("Alpha Ace", "Foxtrot Rookie", dartsResults(), { rankings });
  const picks = predictionToPicks(pred, { winner_home: 1.9 }, 3);
  const home = picks.winner.find(p => p.marketKey === "dt_winner_home");
  assert.strictEqual(home.oddsSource, "bookmaker");
  assert.strictEqual(home.odds, 1.9);
  assert.ok(home.value > 0);
  assert.ok(picks.leg_handicap.every(p => p.oddsSource === "model-fair"));
  assert.ok(picks.total_legs.every(p => p.oddsSource === "model-fair"));
});

test("PDC tournament parser: format, results, fixtures, TBD skipped", () => {
  const fx = (id, h, a, status, hs, as) => ({
    fixtureID: id, status, startDate: "2026-12-27", startTime: "20:00:00.000000",
    participant1Score: hs, participant2Score: as,
    participant1: h ? { firstName: h.split(" ")[0], lastName: h.split(" ")[1], ranking: 1 } : null,
    participant2: a ? { firstName: a.split(" ")[0], lastName: a.split(" ")[1], ranking: 51 } : null,
  });
  const data = { data: { attributes: { name: "World Championship", stages: [
    { numberOfSets: 7, numberOfLegsPerSet: 5, stage: { name: "Last 32" }, fixtures: [
      fx("1", "Luke Littler", "Scott Williams", "Fixture", 0, 0),
      fx("2", "Alpha Ace", "Foxtrot Rookie", "Result", 4, 1),
      fx("3", null, null, "Fixture", null, null),
    ] },
    { numberOfSets: 1, numberOfLegsPerSet: 11, stage: { name: "League" }, fixtures: [
      fx("4", "Bravo Pro", "Charlie Mid", "Fixture", 0, 0),
    ] },
  ] } } };
  const parsed = parseTournament(data);
  assert.strictEqual(parsed.results.length, 1);
  assert.strictEqual(parsed.fixtures.length, 2);
  assert.deepStrictEqual(parsed.fixtures[0].format, { setsToWin: 4, legsToWin: 3 });
  assert.deepStrictEqual(parsed.fixtures[1].format, { setsToWin: 1, legsToWin: 6 });
  assert.strictEqual(parsed.fixtures[0].date, "2026-12-27T20:00:00Z");
  assert.strictEqual(parsed.rankings["luke littler"].rank, 1);
});

test("tournament selection: window + televised first + cap", () => {
  const now = Date.parse("2026-12-26T18:00:00Z");
  const list = { data: [
    { id: "old", attributes: { name: "Old", startDate: "2020-01-01", endDate: "2020-01-02", isTelevised: true } },
    { id: "worlds", attributes: { name: "Worlds", startDate: "2026-12-11", endDate: "2027-01-03", isTelevised: true } },
    { id: "floor", attributes: { name: "Floor", startDate: "2026-12-20", endDate: "2026-12-21", isTelevised: false } },
    { id: "future", attributes: { name: "Future", startDate: "2027-06-01", endDate: "2027-06-02", isTelevised: true } },
  ] };
  const sel = selectTournaments(list, now);
  assert.deepStrictEqual(sel.map(t => t.id), ["worlds", "floor"]);
});

test("odds parser: h2h only, spreads/totals never mislabelled", () => {
  const parsed = parseBookmakerOdds([{ home_team: "Alpha Ace", away_team: "Foxtrot Rookie",
    commence_time: "2026-12-28T20:00:00Z", bookmakers: [{ markets: [
      { key: "h2h", outcomes: [{ name: "Alpha Ace", price: 1.25 },
                               { name: "Foxtrot Rookie", price: 4.0 }] },
      { key: "spreads", outcomes: [{ name: "Alpha Ace", point: -2.5, price: 1.9 }] },
      { key: "totals", outcomes: [{ name: "Over", point: 17.5, price: 1.9 }] },
    ] }] }]);
  assert.strictEqual(parsed[0].prices.winner_home, 1.25);
  assert.strictEqual(parsed[0].prices.winner_away, 4.0);
  assert.deepStrictEqual(Object.keys(parsed[0].prices).sort(),
    ["winner_away", "winner_home"]);
});

function fakeCache() {
  const store = new Map();
  return { store,
    async get(k) { const e = store.get(k); return e ? { ...e, ageMs: 0, stale: false, source: "test" } : null; },
    async set(k, data) { store.set(k, { data, storedAt: Date.now() }); } };
}
const sampleData = () => ({ results: dartsResults(), rankings, fixtures: [
  { id: "d1", home: "Alpha Ace", away: "Foxtrot Rookie", date: "2026-12-28T20:00:00Z",
    tournament: "Sample Worlds", stage: "Last 32", format: { setsToWin: 4, legsToWin: 3 },
    homeRank: 1, awayRank: 120 },
  { id: "d2", home: "Bravo Pro", away: "Echo Qualifier", date: "2026-12-28T21:30:00Z",
    tournament: "Sample Worlds", stage: "Last 32", format: { setsToWin: 4, legsToWin: 3 },
    homeRank: 9, awayRank: 64 },
  { id: "d3", home: "Charlie Mid", away: "Delta Journeyman", date: "2026-12-29T20:00:00Z",
    tournament: "Sample Worlds", stage: "Last 32", format: { setsToWin: 4, legsToWin: 3 },
    homeRank: 24, awayRank: 40 },
] });
const NOW = Date.parse("2026-12-26T18:00:00Z");

test("buildPicks: markets + unavailable 180s/checkout, thin data null", () => {
  const picks = buildPicks(sampleData(), [], NOW);
  assert.ok(picks.winner.length >= 4 && picks.leg_handicap.length >= 8);
  assert.ok(picks.total_legs.length >= 6);
  assert.match(picks.unavailableMarkets.total_180s, /Never invented/);
  assert.match(picks.unavailableMarkets.first_leg_checkout, /Never invented/);
  assert.strictEqual(buildPicks({ results: [], fixtures: sampleData().fixtures, rankings }, [], NOW), null);
});

test("unsupported competition = unavailable, zero API calls", async () => {
  let calls = 0;
  const out = await getDartsTopPicks("BDO", {
    cache: fakeCache(), now: () => NOW,
    fetchData: async () => { calls++; throw new Error("should not run"); },
    fetchOdds: async () => { calls++; return []; },
  });
  assert.strictEqual(calls, 0);
  assert.strictEqual(out.unavailable, true);
});

test("fresh cache = zero API calls; stale served on upstream error", async () => {
  const cache = fakeCache();
  let calls = 0;
  const deps = { cache, now: () => NOW,
    fetchData: async () => { calls++; return sampleData(); },
    fetchOdds: async () => [] };
  const first = await getDartsTopPicks("PDC", deps);
  assert.ok(first.winner.length >= 4);
  const afterFirst = calls;
  const second = await getDartsTopPicks("PDC", deps);
  assert.strictEqual(calls, afterFirst);
  assert.ok(second.winner.length >= 4);
  // Age the picks entry past SWR but inside max-stale, upstream dies.
  const entry = cache.store.get("pdc-darts-picks");
  cache.get = async (k) => k === "pdc-darts-picks"
    ? { data: entry.data, storedAt: NOW - 30 * 3600000, ageMs: 30 * 3600000, stale: true, source: "test" }
    : null;
  const stale = await getDartsTopPicks("PDC", { cache, now: () => NOW,
    fetchData: async () => { throw new Error("upstream down"); },
    fetchOdds: async () => [] });
  assert.ok(stale.winner.length >= 4);
  assert.strictEqual(stale.cache.stale, true);
});

test("2-odds: safe darts legs only, honest combined probability", () => {
  assert.ok(isSafeTwoOddsMarket("dt_winner_home"));
  assert.ok(isSafeTwoOddsMarket("dt_leg_hcap_away_+2.5"));
  assert.ok(isSafeTwoOddsMarket("dt_total_legs_under_19.5"));
  assert.ok(!isSafeTwoOddsMarket("dt_leg_hcap_home_-2.5"));
  assert.ok(!isSafeTwoOddsMarket("dt_total_legs_over_19.5"));
  const picks = buildPicks(sampleData(), [], NOW);
  const slip = generateTwoOdds(picks);
  if (slip.selections.length) {
    assert.ok(slip.combinedOdds >= 1.85 && slip.combinedOdds <= 2.15);
    const honest = slip.selections.reduce((a, s) => a * s.probability / 100, 1) * 100;
    assert.ok(Math.abs(slip.combinedProbability - honest) < 0.2);
    const ids = slip.selections.map(s => s.matchId);
    assert.strictEqual(new Set(ids).size, ids.length);
  } else {
    assert.match(slip.reason, /No safe|No slip/);
  }
});

test("UI wiring: darts sections, unavailable labels, no fake $", () => {
  const picks = fs.readFileSync(path.join(ROOT, "public/js/picks.js"), "utf8");
  assert.match(picks, /leg_handicap/);
  assert.match(picks, /Total Legs Over \/ Under/);
  assert.match(picks, /180s · 1st Leg Checkout Under 40\.5/);
  assert.match(picks, /currentSport === 'darts'/);
  assert.ok(!/Your stake|Potential Return/.test(picks));
  const server = fs.readFileSync(path.join(ROOT, "server.js"), "utf8");
  assert.match(server, /sport === "darts"\) picks = await getDartsTopPicks/);
  assert.match(server, /req\.body\.sport === "darts"/);
});
