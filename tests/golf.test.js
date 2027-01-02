"use strict";
const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const path = require("path");
const {
  buildPicks, buildRatings, simulateField, headToHeadProb,
  parseGolfScoreboard, parseGolfOdds, eventResults,
  getGolfTopPicks, cutLineFor, slug, CONFIG,
} = require("../engines/golfEngine");
const { generateTwoOdds, isSafeTwoOddsMarket } =
  require("../services/accumulatorEngine");
const { selectOfficialPicks, gradePick } =
  require("../services/gradingEngine");

const ROOT = path.join(__dirname, "..");
const NOW = Date.parse("2026-12-26T18:00:00Z");
const NAMES = Array.from({ length: 90 }, (_, i) =>
  `Golfer A${String(i + 1).padStart(2, "0")}`);
const skill = (i) => 1.2 - i * 0.025; // strokes gained / round, best first

/* Deterministic real-shaped past tournaments: 90-man fields,
   top 65 after two rounds play the weekend (real cut shape). */
function pastEvent(e) {
  const players = NAMES.map((name, i) => {
    const rounds = [0, 1, 2, 3].map(r =>
      Math.round(72 - skill(i) + ((i * 7 + e * 3 + r * 5) % 5 - 2) * 0.9));
    return { id: String(i), name, order: null, scoreToPar: null, rounds };
  });
  const twoRound = [...players].sort((a, b) =>
    (a.rounds[0] + a.rounds[1]) - (b.rounds[0] + b.rounds[1]));
  const madeCut = new Set(twoRound.slice(0, 65).map(p => p.name));
  for (const p of players) {
    if (!madeCut.has(p.name)) p.rounds = p.rounds.slice(0, 2);
    p.totalStrokes = p.rounds.reduce((s, v) => s + v, 0);
    p.madeCut = madeCut.has(p.name);
  }
  const weekend = players.filter(p => p.madeCut)
    .sort((a, b) => a.totalStrokes - b.totalStrokes);
  weekend.forEach((p, idx) => {
    p.order = idx + 1;
    p.tiedPosition = 1 + weekend.filter(q => q.totalStrokes < p.totalStrokes).length;
    p.scoreToPar = p.totalStrokes - 288;
  });
  players.filter(p => !p.madeCut).forEach((p, idx) => {
    p.order = 66 + idx; p.tiedPosition = null;
    p.scoreToPar = p.totalStrokes - 144;
  });
  return { id: `past${e}`, name: `Past Open ${e}`,
    date: new Date(Date.UTC(2026, 10, 5 + e * 7)).toISOString(),
    completed: true, hasCut: true, players };
}
function golfData(upcoming = {}) {
  return {
    pastEvents: [0, 1, 2, 3, 4, 5].map(pastEvent),
    upcoming: {
      id: "next1", name: "Sample Open", date: "2026-12-31T13:00:00Z",
      completed: false,
      players: NAMES.map((name, i) => ({ id: String(i), name, rounds: [] })),
      ...upcoming,
    },
  };
}

test("ratings: best recent scorer rated top, shrunk, sample counted", () => {
  const ratings = buildRatings(golfData().pastEvents, new Date(NOW));
  const best = ratings.get("Golfer A01"), worst = ratings.get("Golfer A90");
  assert.ok(best.rating > 0.5, `best ${best.rating}`);
  assert.ok(best.rating > worst.rating + 0.8);
  assert.ok(best.rating <= 1.6);
  assert.equal(best.events, 6);
  assert.ok(best.rounds >= 20);
});

test("simulation: winner probs sum ~100, monotonic top-finish, cut sane", () => {
  const ratings = buildRatings(golfData().pastEvents, new Date(NOW));
  const field = NAMES.map(name => ({
    name, rating: ratings.get(name).rating,
    sampleRounds: ratings.get(name).rounds,
  }));
  const simmed = simulateField(field, { seed: "test" });
  const sumWin = simmed.reduce((s, p) => s + p.pWin, 0);
  assert.ok(Math.abs(sumWin - 1) < 0.01, `sumWin ${sumWin}`);
  const fav = simmed.reduce((a, b) => (b.pWin > a.pWin ? b : a));
  assert.ok(fav.pWin > 0.03 && fav.pWin < 0.35, `fav win ${fav.pWin}`);
  for (const p of simmed) {
    assert.ok(p.pTop20 >= p.pTop10 && p.pTop10 >= p.pTop5 &&
              p.pTop5 >= p.pWin - 0.001);
    assert.ok(p.pMakeCut >= 0 && p.pMakeCut <= 1);
  }
  assert.ok(fav.pMakeCut > 0.8);
  assert.equal(cutLineFor(156), 65);
  assert.equal(cutLineFor(80), 50);
  assert.equal(cutLineFor(60), null); // limited field: no cut assumed
  // Deterministic: same seed, same probabilities.
  const again = simulateField(field, { seed: "test" });
  assert.equal(again[0].pWin, simmed[0].pWin);
});

test("head-to-head: favourite >50, complements sum ~100", () => {
  assert.ok(headToHeadProb(1.0, 0) > 0.55);
  assert.ok(Math.abs(headToHeadProb(1, 0) + headToHeadProb(0, 1) - 1) < 0.001);
  assert.ok(Math.abs(headToHeadProb(0.5, 0.5) - 0.5) < 0.001);
});

test("buildPicks: all market groups, labels, dates, no fake odds", () => {
  const out = buildPicks(golfData(), [], NOW, "PGA");
  for (const g of ["winner", "top_finish", "make_cut", "head_to_head"])
    assert.ok(out[g].length, g);
  const all = Object.values(out).filter(Array.isArray).flat();
  assert.ok(all.every(p => p.sport === "golf" && p.matchDate &&
    p.homeTeam && p.awayTeam === "Sample Open"));
  assert.ok(all.every(p => p.probability >= 0.5 && p.probability <= 95));
  assert.ok(all.every(p => p.oddsSource === "model-fair"));
  assert.ok(all.every(p => Math.abs(p.odds - 100 / p.probability) < Math.max(0.6, p.odds * 0.08)));
  assert.match(out.unavailableMarkets.hole_props, /Never invented/);
  assert.ok(out.make_cut[0].probability > 70);
  assert.ok(out.top_finish.some(p => p.marketKey.startsWith("gf_top20_")));
  // Market keys unique per player (official pick_key safety).
  const keys = all.map(p => `${p.matchId}|${p.marketKey}`);
  assert.equal(new Set(keys).size, keys.length);
});

test("limited field: make-cut unavailable labelled, other markets live", () => {
  const data = golfData();
  data.upcoming.players = data.upcoming.players.slice(0, 30);
  const out = buildPicks(data, [], NOW, "PGA");
  assert.equal(out.make_cut.length, 0);
  assert.match(out.unavailableMarkets.make_cut, /Never invented/);
  assert.ok(out.winner.length && out.top_finish.length);
});

test("bookmaker outright price labelled + value, model stays probability", () => {
  const odds = parseGolfOdds([{ sport_title: "Sample Open", bookmakers: [
    { markets: [{ key: "outrights", outcomes: [
      { name: "Golfer A01", price: 9.0 }, { name: "Golfer A02", price: 11.0 }] }] },
    { markets: [{ key: "outrights", outcomes: [
      { name: "Golfer A01", price: 10.0 }] }] },
  ] }]);
  assert.equal(odds[0].prices["golfer a01"], 10.0); // best price kept
  const out = buildPicks(golfData(), odds, NOW, "PGA");
  const fav = out.winner.find(p => p.homeTeam === "Golfer A01");
  if (fav) {
    assert.equal(fav.oddsSource, "bookmaker");
    assert.equal(fav.odds, 10.0);
    assert.ok(fav.value != null);
  }
  assert.ok(out.top_finish.every(p => p.oddsSource === "model-fair"));
  assert.ok(out.make_cut.every(p => p.oddsSource === "model-fair"));
});

test("ESPN parser: cut inferred, ties, padded 0 linescores dropped", () => {
  const comp = (name, order, score, rounds) => ({
    id: name, order, score, athlete: { displayName: name },
    linescores: rounds.map((v, i) => ({ period: i + 1, value: v })),
  });
  const { calendar, events } = parseGolfScoreboard({
    leagues: [{ calendar: [{ id: "1", label: "Sample Open",
      startDate: "2026-12-31T08:00Z", endDate: "2027-01-03T08:00Z" }] }],
    events: [{ id: "e1", name: "Sample Open", date: "2026-12-31T13:00Z",
      status: { type: { completed: true, state: "post" } },
      competitions: [{ competitors: [
        comp("Winner One", 1, "-14", [68, 67, 69, 70]),
        comp("Tied Two", 2, "-12", [69, 68, 69, 70]),
        comp("Tied Three", 3, "-12", [70, 67, 70, 69]),
        comp("Missed Cut", 4, "+4", [74, 74, 0, 0]),
        comp("TBD", 5, "E", []),
      ] }] }],
  });
  assert.equal(calendar[0].label, "Sample Open");
  const ev = events[0];
  assert.equal(ev.players.length, 4); // TBD skipped
  assert.equal(ev.hasCut, true);
  const tied = ev.players.find(p => p.name === "Tied Three");
  assert.equal(tied.tiedPosition, 2); // ties share position
  assert.equal(tied.madeCut, true);
  const mc = ev.players.find(p => p.name === "Missed Cut");
  assert.equal(mc.madeCut, false);
  assert.equal(mc.rounds.length, 2); // 0-padding dropped
  const results = eventResults(ev);
  assert.equal(results[0].home, "Winner One");
  assert.equal(results[0].totalsBySlug[slug("Tied Two")], 276);
});

test("thin data / no field / started event = unavailable, never invented", () => {
  const thin = golfData(); thin.pastEvents = thin.pastEvents.slice(0, 2);
  assert.equal(buildPicks(thin, [], NOW, "PGA"), null);
  const noField = golfData({ players: [] });
  assert.equal(buildPicks(noField, [], NOW, "PGA"), null);
  const started = golfData({ date: "2026-12-20T13:00:00Z" });
  assert.equal(buildPicks(started, [], NOW, "PGA"), null);
  assert.ok(CONFIG.minPastEvents >= 3);
});

function fakeCache(seed = {}) {
  const store = new Map(Object.entries(seed));
  return {
    store,
    async get(k) { return store.get(k) || null; },
    async set(k, data) {
      store.set(k, { data, stale: false, ageMs: 0, source: "test", storedAt: NOW });
    },
  };
}

test("unsupported competition = unavailable, zero API calls", async () => {
  let calls = 0;
  const out = await getGolfTopPicks("LIV", {
    cache: fakeCache(),
    fetchData: async () => { calls++; return golfData(); },
    fetchOdds: async () => { calls++; return []; },
    now: () => NOW,
  });
  assert.equal(out.unavailable, true);
  assert.equal(calls, 0);
});

test("off-season / no field = honest unavailable", async () => {
  const out = await getGolfTopPicks("LPGA", {
    cache: fakeCache(),
    fetchData: async () => ({ pastEvents: golfData().pastEvents, upcoming: null }),
    fetchOdds: async () => [],
    now: () => NOW,
  });
  assert.equal(out.unavailable, true);
  assert.match(out.reason, /field/);
});

test("fresh cache = zero API calls; stale served on upstream error", async () => {
  const picks = buildPicks(golfData(), [], NOW, "PGA");
  let calls = 0;
  const deps = {
    fetchData: async () => { calls++; throw new Error("down"); },
    fetchOdds: async () => { calls++; return []; },
    now: () => NOW,
  };
  const fresh = await getGolfTopPicks("PGA", {
    ...deps, cache: fakeCache({ "pga-golf-picks":
      { data: picks, stale: false, ageMs: 1000, source: "test", storedAt: NOW } }),
  });
  assert.equal(calls, 0);
  assert.ok(fresh.winner.length);
  const stale = await getGolfTopPicks("PGA", {
    ...deps, cache: fakeCache({ "pga-golf-picks":
      { data: picks, stale: true, ageMs: 30 * 3600 * 1000,
        source: "test", storedAt: NOW } }),
  });
  assert.ok(stale.winner.length);
  assert.equal(stale.cache.stale, true);
});

test("grading: official one per tournament + winner/top/cut/H2H settlement", () => {
  const picks = buildPicks(golfData(), [], NOW, "PGA");
  const official = selectOfficialPicks("golf", "PGA", picks, NOW);
  assert.equal(official.length, 1); // one official pick per tournament
  assert.ok(official[0].probability >= 55 && official[0].probability <= 92);
  assert.ok(official[0].sample_size >= 12);
  const result = { position: 1, tiedPosition: 1, madeCut: true,
    totalStrokes: 274, totalsBySlug: { golfer_a02: 276, golfer_a03: 274 } };
  const g = (market_key) => gradePick({ sport: "golf", market_key }, result);
  assert.equal(g("gf_winner_golfer_a01"), "win");
  assert.equal(g("gf_top5_golfer_a01"), "win");
  assert.equal(g("gf_top20_golfer_a01"), "win");
  assert.equal(g("gf_make_cut_golfer_a01"), "win");
  assert.equal(g("gf_h2h_golfer_a02"), "win");  // 274 < 276
  assert.equal(g("gf_h2h_golfer_a03"), "void"); // tied total voids
  const mc = { position: 90, tiedPosition: null, madeCut: false,
    totalStrokes: 148, totalsBySlug: {} };
  const gm = (market_key) => gradePick({ sport: "golf", market_key }, mc);
  assert.equal(gm("gf_winner_golfer_a90"), "loss");
  assert.equal(gm("gf_top20_golfer_a90"), "loss"); // missed cut can't top-20
  assert.equal(gm("gf_make_cut_golfer_a90"), "loss");
  assert.equal(gm("gf_h2h_golfer_a01"), null); // opponent total missing: never guessed
  const noCut = { position: 25, tiedPosition: 25, madeCut: null,
    totalStrokes: 285, totalsBySlug: {} };
  assert.equal(gradePick({ sport: "golf", market_key: "gf_make_cut_x" }, noCut), null);
});

test("2-odds: golf safe legs only, honest combined probability", () => {
  assert.ok(isSafeTwoOddsMarket("gf_top20_golfer_a01"));
  assert.ok(isSafeTwoOddsMarket("gf_make_cut_golfer_a01"));
  assert.ok(isSafeTwoOddsMarket("gf_h2h_golfer_a02"));
  assert.ok(!isSafeTwoOddsMarket("gf_winner_golfer_a01")); // volatile
  assert.ok(!isSafeTwoOddsMarket("gf_top5_golfer_a01"));
  // Two tournaments (one leg per tournament rule still applies).
  const a = buildPicks(golfData(), [], NOW, "PGA");
  const b = buildPicks(golfData({ id: "next2", name: "Second Open",
    date: "2027-01-07T13:00:00Z" }), [], NOW, "EUR");
  const merged = {};
  for (const g of Object.keys(a))
    if (Array.isArray(a[g])) merged[g] = [...a[g], ...(b[g] || [])];
  const slip = generateTwoOdds(merged);
  if (slip.selections.length) {
    assert.ok(slip.exact
      ? slip.combinedOdds >= 1.85 && slip.combinedOdds <= 2.15
      : /Closest safe slip/.test(slip.note)); // labelled actual odds, never faked
    const honest = slip.selections.reduce(
      (x, s) => x * s.probability / 100, 1) * 100;
    assert.ok(Math.abs(slip.combinedProbability - honest) < 0.2);
    assert.equal(new Set(slip.selections.map(s => s.matchId)).size,
      slip.selections.length);
  }
});

test("UI wiring: golf sections, make-cut label, no fake $, asset version", () => {
  const picksJs = fs.readFileSync(path.join(ROOT, "public/js/picks.js"), "utf8");
  assert.match(picksJs, /currentSport === 'golf'/);
  assert.match(picksJs, /'top_finish', 'make_cut', 'head_to_head'\]/);
  assert.match(picksJs, /Make Cut · Hole Props/);
  assert.doesNotMatch(picksJs, /Your stake|Potential Return/);
  const html = fs.readFileSync(path.join(ROOT, "public/index.html"), "utf8");
  assert.match(html, /picks\.js\?v=valuefix-20270101/); // version bumped per sport PR
  assert.match(html, /<option value="golf">Golf<\/option>/);
  const comp = fs.readFileSync(path.join(ROOT, "public/js/competition.js"), "utf8");
  assert.match(comp, /addOption\("PGA", "PGA Tour"\)/);
  assert.match(comp, /addOption\("EUR", "DP World Tour"\)/);
  assert.match(comp, /addOption\("LPGA", "LPGA"\)/);
  const server = fs.readFileSync(path.join(ROOT, "server.js"), "utf8");
  assert.match(server, /sport === "golf"\) picks = await getGolfTopPicks/);
  assert.match(server, /req\.body\.sport === "golf"/);
  const grading = fs.readFileSync(
    path.join(ROOT, "services/gradingService.js"), "utf8");
  assert.match(grading, /golf: \["PGA", "EUR", "LPGA"\]/);
});
