"use strict";
const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const path = require("path");
const {
  predictMatch, predictionToPicks, parseScoreboard, parseBookmakerOdds,
  getMmaTopPicks, buildPicks, baseRates, recordPriorElo, parseRecord,
  monthKeys,
} = require("../engines/mmaEngine");
const { generateTwoOdds, isSafeTwoOddsMarket } =
  require("../services/accumulatorEngine");
const { selectOfficialPicks, gradePick } = require("../services/gradingEngine");

const ROOT = path.join(__dirname, "..");

function mmaResults(method = true) {
  const fighters = ["Alpha Striker", "Bravo Grappler", "Charlie Veteran",
                    "Delta Journeyman", "Echo Prospect", "Foxtrot Rookie"];
  const out = []; let day = 1;
  for (let r = 0; r < 8; r++)
    for (let i = 0; i < fighters.length; i++) {
      const h = fighters[i], a = fighters[(i + 1 + r) % fighters.length];
      if (h === a) continue;
      const hStronger = fighters.indexOf(h) < fighters.indexOf(a);
      const winnerSide = hStronger ? "home" : "away";
      const winnerIdx = fighters.indexOf(hStronger ? h : a);
      const scheduledRounds = (i + r) % 6 === 0 ? 5 : 3;
      const m = !method ? null
        : winnerIdx <= 1 ? (r % 3 === 2 ? "decision" : winnerIdx === 0 ? "ko" : "submission")
        : r % 2 ? "decision" : "ko";
      const distance = m ? m === "decision" : (i + r) % 2 === 0;
      out.push({ home: h, away: a, winnerSide,
        method: m, scheduledRounds, distance,
        finishRound: distance ? scheduledRounds : 1 + ((i + r) % scheduledRounds),
        finishClock: distance ? 300 : 60 + ((i * 37 + r * 53) % 220),
        playedOn: new Date(Date.UTC(2026, 8, day++)).toISOString(),
        event: "Sample Card", weightClass: "Lightweight", competition: "UFC" });
    }
  return out;
}
const records = {
  "alpha striker": { wins: 18, losses: 1, draws: 0 },
  "bravo grappler": { wins: 15, losses: 3, draws: 0 },
  "foxtrot rookie": { wins: 4, losses: 5, draws: 0 },
};

test("model: winner/method/distance coherent, favourite favoured", () => {
  const pred = predictMatch("Alpha Striker", "Foxtrot Rookie", mmaResults(),
    { matchDate: "2026-12-28T03:00:00Z", records, scheduledRounds: 3 });
  const picks = predictionToPicks(pred, {}, 1);
  const home = picks.winner.find(p => p.marketKey === "mm_winner_home");
  const away = picks.winner.find(p => p.marketKey === "mm_winner_away");
  assert.ok(Math.abs(home.probability + away.probability - 100) < 0.3);
  assert.ok(home.probability > 65, `home ${home.probability}`);
  const joint = [...Object.values(pred.homeJoint), ...Object.values(pred.awayJoint)]
    .reduce((s, x) => s + x, 0);
  assert.ok(Math.abs(joint - 1) < 1e-9);
  assert.ok(Math.abs(pred.homeJoint.decision + pred.awayJoint.decision
    - pred.distanceProb) < 1e-9);
  assert.ok(picks.method.length >= 4 && picks.rounds.length === 4);
  assert.strictEqual(picks.distance.length, 2);
  const yes = picks.distance.find(p => p.marketKey === "mm_distance_yes");
  const no = picks.distance.find(p => p.marketKey === "mm_distance_no");
  assert.ok(Math.abs(yes.probability + no.probability - 100) < 0.3);
  assert.strictEqual(home.sport, "mma");
  assert.strictEqual(home.matchDate, "2026-12-28T03:00:00Z");
});

test("rounds over monotonic; 5-round lines; distance raises overs", () => {
  const three = predictMatch("Charlie Veteran", "Delta Journeyman", mmaResults(),
    { records, scheduledRounds: 3 });
  assert.ok(three.roundsOver[1.5] > three.roundsOver[2.5]);
  assert.ok(three.roundsOver[2.5] >= three.distanceProb - 0.02);
  const five = predictMatch("Alpha Striker", "Bravo Grappler", mmaResults(),
    { records, scheduledRounds: 5 });
  assert.deepStrictEqual(Object.keys(five.roundsOver), ["1.5", "2.5", "3.5", "4.5"]);
  const lines = [1.5, 2.5, 3.5, 4.5];
  for (let i = 1; i < lines.length; i++)
    assert.ok(five.roundsOver[lines[i]] <= five.roundsOver[lines[i - 1]] + 1e-9);
});

test("method unavailable without feed method data (PFL shape)", () => {
  const results = mmaResults(false);
  const base = baseRates(results);
  assert.strictEqual(base.methodKnown, 0);
  const pred = predictMatch("Alpha Striker", "Foxtrot Rookie", results,
    { records, competition: "PFL" });
  assert.strictEqual(pred.methodAvailable, false);
  const picks = predictionToPicks(pred, {}, 2);
  assert.strictEqual(picks.method.length, 0);
  assert.ok(picks.winner.length && picks.rounds.length && picks.distance.length);
  const built = buildPicks({ results, records, fixtures: [
    { id: "p1", home: "Alpha Striker", away: "Foxtrot Rookie",
      date: "2026-12-28T03:00:00Z", scheduledRounds: 3,
      homeRecord: records["alpha striker"], awayRecord: records["foxtrot rookie"] },
  ] }, [], Date.parse("2026-12-26T18:00:00Z"), "PFL");
  assert.match(built.unavailableMarkets.method_of_victory, /Never invented/);
});

test("record prior + parser", () => {
  assert.deepStrictEqual(parseRecord("18-1-0"), { wins: 18, losses: 1, draws: 0 });
  assert.strictEqual(parseRecord(""), null);
  assert.ok(recordPriorElo({ wins: 18, losses: 1, draws: 0 }) >
            recordPriorElo({ wins: 9, losses: 9, draws: 0 }));
  assert.ok(recordPriorElo({ wins: 30, losses: 0, draws: 0 }) <= 1780);
  assert.ok(recordPriorElo(null) === 1500);
});

test("bookmaker winner labelled + value, other markets model-fair", () => {
  const pred = predictMatch("Alpha Striker", "Foxtrot Rookie", mmaResults(), { records });
  const picks = predictionToPicks(pred, { winner_home: 1.9 }, 3);
  const home = picks.winner.find(p => p.marketKey === "mm_winner_home");
  assert.strictEqual(home.oddsSource, "bookmaker");
  assert.strictEqual(home.odds, 1.9);
  assert.ok(home.value > 0);
  for (const g of ["method", "rounds", "distance"])
    assert.ok(picks[g].every(p => p.oddsSource === "model-fair"));
});

test("ESPN parser: order, winner, method, distance, TBD skipped", () => {
  const bout = (id, state, completed, period, clock, details, winnerIdx) => ({
    id, date: "2026-12-28T03:00:00Z",
    type: { abbreviation: "Lightweight" },
    format: { regulation: { periods: 3 } },
    status: { period, clock, type: { state, completed } },
    details,
    competitors: [
      { order: 2, winner: winnerIdx === 1,
        athlete: { fullName: "Foxtrot Rookie" },
        records: [{ type: "total", summary: "4-5-0" }] },
      { order: 1, winner: winnerIdx === 0,
        athlete: { fullName: "Alpha Striker" },
        records: [{ type: "total", summary: "18-1-0" }] },
    ],
  });
  const data = { events: [{ name: "UFC Sample", date: "2026-12-28T03:00:00Z",
    competitions: [
      bout("1", "post", true, 1, 154, [{ type: { text: "Unofficial Winner Kotko" } }], 0),
      bout("2", "post", true, 3, 300, [], 1),
      bout("3", "post", true, 2, 90, [], 0), // finish, method unknown
      bout("4", "pre", false, 0, 0, [], -1),
      { id: "5", status: { type: { state: "pre", completed: false } },
        competitors: [{ order: 1, athlete: { fullName: "TBD" } },
                      { order: 2, athlete: { fullName: "Alpha Striker" } }] },
    ] }] };
  const parsed = parseScoreboard(data, "UFC");
  assert.strictEqual(parsed.results.length, 3);
  assert.strictEqual(parsed.fixtures.length, 1);
  assert.strictEqual(parsed.results[0].home, "Alpha Striker"); // order 1 first
  assert.strictEqual(parsed.results[0].winnerSide, "home");
  assert.strictEqual(parsed.results[0].method, "ko");
  assert.strictEqual(parsed.results[0].distance, false);
  assert.strictEqual(parsed.results[1].method, "decision"); // full time = decision
  assert.strictEqual(parsed.results[1].distance, true);
  assert.strictEqual(parsed.results[2].method, null); // never guessed
  assert.strictEqual(parsed.results[2].distance, false);
  assert.deepStrictEqual(parsed.records["alpha striker"],
    { wins: 18, losses: 1, draws: 0 });
  assert.strictEqual(parsed.fixtures[0].scheduledRounds, 3);
});

test("odds parser h2h only; month window", () => {
  const parsed = parseBookmakerOdds([{ home_team: "Alpha Striker",
    away_team: "Foxtrot Rookie", commence_time: "2026-12-28T03:00:00Z",
    bookmakers: [{ markets: [
      { key: "h2h", outcomes: [{ name: "Alpha Striker", price: 1.3 },
                               { name: "Foxtrot Rookie", price: 3.6 }] },
      { key: "totals", outcomes: [{ name: "Over", point: 1.5, price: 1.9 }] },
    ] }] }]);
  assert.deepStrictEqual(Object.keys(parsed[0].prices).sort(),
    ["winner_away", "winner_home"]);
  assert.deepStrictEqual(monthKeys(Date.parse("2026-12-26T18:00:00Z")),
    ["202609", "202610", "202611", "202612", "202701", "202702"]);
});

function fakeCache() {
  const store = new Map();
  return { store,
    async get(k) { const e = store.get(k); return e ? { ...e, ageMs: 0, stale: false, source: "test" } : null; },
    async set(k, data) { store.set(k, { data, storedAt: Date.now() }); } };
}
const sampleData = () => ({ results: mmaResults(), records, fixtures: [
  { id: "m1", home: "Alpha Striker", away: "Foxtrot Rookie",
    date: "2026-12-28T03:00:00Z", scheduledRounds: 3, event: "Sample Card",
    weightClass: "Lightweight",
    homeRecord: records["alpha striker"], awayRecord: records["foxtrot rookie"] },
  { id: "m2", home: "Bravo Grappler", away: "Echo Prospect",
    date: "2026-12-28T04:00:00Z", scheduledRounds: 3, event: "Sample Card",
    weightClass: "Welterweight",
    homeRecord: records["bravo grappler"], awayRecord: { wins: 6, losses: 4, draws: 0 } },
  { id: "m3", home: "Charlie Veteran", away: "Delta Journeyman",
    date: "2026-12-29T03:00:00Z", scheduledRounds: 5, event: "Sample Card",
    weightClass: "Heavyweight",
    homeRecord: { wins: 14, losses: 6, draws: 0 }, awayRecord: { wins: 10, losses: 9, draws: 0 } },
] });
const NOW = Date.parse("2026-12-26T18:00:00Z");

test("buildPicks markets; thin data null", () => {
  const picks = buildPicks(sampleData(), [], NOW, "UFC");
  assert.ok(picks.winner.length >= 4 && picks.method.length >= 6);
  assert.ok(picks.rounds.length >= 6 && picks.distance.length >= 4);
  assert.match(picks.unavailableMarkets.exact_finish, /Never invented/);
  assert.strictEqual(buildPicks(
    { results: [], fixtures: sampleData().fixtures, records }, [], NOW, "UFC"), null);
});

test("unsupported competition = unavailable, zero API calls", async () => {
  let calls = 0;
  const out = await getMmaTopPicks("BELLATOR", {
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
  const first = await getMmaTopPicks("UFC", deps);
  assert.ok(first.winner.length >= 4);
  const afterFirst = calls;
  const second = await getMmaTopPicks("UFC", deps);
  assert.strictEqual(calls, afterFirst);
  assert.ok(second.winner.length >= 4);
  const entry = cache.store.get("ufc-mma-picks");
  cache.get = async (k) => k === "ufc-mma-picks"
    ? { data: entry.data, storedAt: NOW - 30 * 3600000, ageMs: 30 * 3600000, stale: true, source: "test" }
    : null;
  const stale = await getMmaTopPicks("UFC", { cache, now: () => NOW,
    fetchData: async () => { throw new Error("upstream down"); },
    fetchOdds: async () => [] });
  assert.ok(stale.winner.length >= 4);
  assert.strictEqual(stale.cache.stale, true);
});

test("grading: winner/rounds/distance official, method display-only", () => {
  const picks = buildPicks(sampleData(), [], NOW, "UFC");
  const official = selectOfficialPicks("mma", "UFC", picks, NOW);
  assert.ok(official.length >= 1 && official.length <= 3);
  assert.ok(official.every(p => p.market_group !== "method"));
  const result = { winnerSide: "home", method: "ko", finishRound: 2,
                   finishClock: 200, scheduledRounds: 3, distance: false };
  const grade = (marketKey) => gradePick({ sport: "mma", market_key: marketKey }, result);
  assert.strictEqual(grade("mm_winner_home"), "win");
  assert.strictEqual(grade("mm_winner_away"), "loss");
  assert.strictEqual(grade("mm_method_home_ko"), "win");
  assert.strictEqual(grade("mm_method_home_submission"), "loss");
  assert.strictEqual(grade("mm_rounds_over_1.5"), "win");  // lasted 1.67 rounds
  assert.strictEqual(grade("mm_rounds_over_2.5"), "loss");
  assert.strictEqual(grade("mm_rounds_under_2.5"), "win");
  assert.strictEqual(grade("mm_distance_no"), "win");
  assert.strictEqual(grade("mm_distance_yes"), "loss");
  // Method unknown in feed = cannot grade, never guessed.
  assert.strictEqual(gradePick({ sport: "mma", market_key: "mm_method_home_ko" },
    { ...result, method: null }), null);
  // Draw voids winner.
  assert.strictEqual(gradePick({ sport: "mma", market_key: "mm_winner_home" },
    { ...result, winnerSide: null }), "void");
});

test("2-odds: safe MMA legs only, honest combined probability", () => {
  assert.ok(isSafeTwoOddsMarket("mm_winner_home"));
  assert.ok(isSafeTwoOddsMarket("mm_distance_yes"));
  assert.ok(isSafeTwoOddsMarket("mm_rounds_over_1.5"));
  assert.ok(!isSafeTwoOddsMarket("mm_method_home_ko"));
  assert.ok(!isSafeTwoOddsMarket("mm_rounds_under_1.5"));
  assert.ok(!isSafeTwoOddsMarket("mm_distance_no"));
  const picks = buildPicks(sampleData(), [], NOW, "UFC");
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

test("UI wiring: MMA sections, unavailable labels, no fake $", () => {
  const picks = fs.readFileSync(path.join(ROOT, "public/js/picks.js"), "utf8");
  assert.match(picks, /Method of Victory/);
  assert.match(picks, /Rounds Over \/ Under/);
  assert.match(picks, /Goes the Distance/);
  assert.match(picks, /currentSport === 'mma'/);
  assert.ok(!/Your stake|Potential Return/.test(picks));
  const competition = fs.readFileSync(path.join(ROOT, "public/js/competition.js"), "utf8");
  assert.match(competition, /addOption\("UFC", "UFC"\)/);
  assert.match(competition, /addOption\("PFL", "PFL"\)/);
  const index = fs.readFileSync(path.join(ROOT, "public/index.html"), "utf8");
  assert.match(index, /<option value="mma">MMA<\/option>/);
  assert.match(index, /picks\.js\?v=valuefix-20270101/);
  const server = fs.readFileSync(path.join(ROOT, "server.js"), "utf8");
  assert.match(server, /sport === "mma"\) picks = await getMmaTopPicks/);
  assert.match(server, /req\.body\.sport === "mma"/);
});
