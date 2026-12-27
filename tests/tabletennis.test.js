"use strict";
const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const path = require("path");
const {
  predictMatch, predictionToPicks, parseRankings, selectEvents,
  parseOfficialResults, parseGameScores, parseWttUtc,
  parseBookmakerOdds, getTableTennisTopPicks, buildPicks,
  matchDistribution, setPointsDistribution, rankingPriorElo,
} = require("../engines/tableTennisEngine");
const { generateTwoOdds, isSafeTwoOddsMarket } =
  require("../services/accumulatorEngine");
const { selectOfficialPicks, gradePick } = require("../services/gradingEngine");

const ROOT = path.join(__dirname, "..");
const NOW = Date.UTC(2026, 11, 26, 23, 56); // 2026-12-26 evening EST

function ttResults(competition = "MS") {
  const players = ["ALPHA Ace", "BRAVO Pro", "CHARLIE Mid",
                   "DELTA Journeyman", "ECHO Qualifier", "FOXTROT Rookie"];
  const out = []; let day = 1;
  for (let r = 0; r < 8; r++)
    for (let i = 0; i < players.length; i++) {
      const h = players[i], a = players[(i + 1 + r) % players.length];
      if (h === a) continue;
      const hStronger = players.indexOf(h) < players.indexOf(a);
      const straight = Math.abs(players.indexOf(h) - players.indexOf(a)) >= 3;
      const homeSets = hStronger ? 3 : (straight ? 0 : 1);
      const awaySets = hStronger ? (straight ? 0 : 1) : 3;
      const games = [];
      for (let g = 0; g < homeSets + awaySets; g++) {
        const homeGame = g < homeSets;
        games.push(homeGame ? [11, 5 + (g % 4)] : [6 + (g % 3), 11]);
      }
      out.push({ matchId: `sample-${competition}-${out.length}`, competition,
        home: h, away: a, homeSets, awaySets, games,
        homePoints: games.reduce((s, g) => s + g[0], 0),
        awayPoints: games.reduce((s, g) => s + g[1], 0),
        playedOn: new Date(Date.UTC(2026, 10, day++)).toISOString(),
        tournament: "Sample WTT", bestOf: 5 });
    }
  return out;
}
const rankings = parseRankings({ Result: [
  { SubEventCode: "MS", IttfId: "1", PlayerName: "Ace ALPHA", CurrentRank: "1", RankingPointsYTD: "7000" },
  { SubEventCode: "MS", IttfId: "2", PlayerName: "Pro BRAVO", CurrentRank: "9", RankingPointsYTD: "3000" },
  { SubEventCode: "MS", IttfId: "6", PlayerName: "Rookie FOXTROT", CurrentRank: "120", RankingPointsYTD: "100" },
  { SubEventCode: "MDI", IttfId: "1", PlayerName: "Ace ALPHA", CurrentRank: "1", RankingPointsYTD: "7000" },
  { SubEventCode: "WS", IttfId: "11", PlayerName: "Queen SUN", CurrentRank: "1", RankingPointsYTD: "9000" },
] });

function sampleData() {
  const fixtures = [
    ["ALPHA Ace", "FOXTROT Rookie", "2026-12-28T13:00:00.000Z", 5],
    ["BRAVO Pro", "ECHO Qualifier", "2026-12-28T14:00:00.000Z", 5],
    ["CHARLIE Mid", "DELTA Journeyman", "2026-12-28T15:00:00.000Z", 7],
    ["ALPHA Ace", "BRAVO Pro", "2026-12-29T13:00:00.000Z", 7],
  ].map(([home, away, date, bestOf], i) => ({
    id: `fx-${i}`, matchId: `fx-${i}`, competition: "MS", home, away,
    date, bestOf, tournament: "Sample WTT Event", stage: "Round of 32",
  }));
  return { results: ttResults("MS"), fixtures, rankings,
           upcomingEvents: [{ id: 1, name: "Sample WTT Event", start: "2026-12-28" }] };
}
function fakeCache() {
  const store = new Map();
  return { store,
    get: async (k) => store.get(k) || null,
    set: async (k, data) => store.set(k,
      { data, storedAt: NOW, ageMs: 0, stale: false, source: "test" }) };
}

test("model: winner probs sum ~100, favourite favoured, sane sets/points", () => {
  const pred = predictMatch("ALPHA Ace", "FOXTROT Rookie", ttResults(),
    { matchDate: "2026-12-28T13:00:00.000Z", rankings, bestOf: 5 });
  const picks = predictionToPicks(pred, {}, 1);
  const home = picks.winner.find(p => p.marketKey === "tt_winner_home");
  const away = picks.winner.find(p => p.marketKey === "tt_winner_away");
  assert.ok(Math.abs(home.probability + away.probability - 100) < 0.3);
  assert.ok(home.probability > 65, `home ${home.probability}`);
  assert.ok(pred.expectedSets > 3 && pred.expectedSets < 5);
  assert.ok(pred.expectedPoints > 45 && pred.expectedPoints < 95,
    `points ${pred.expectedPoints}`);
  assert.ok(picks.set_handicap.length >= 6); // extreme legs filtered
  assert.ok(picks.total_sets.length >= 4 && picks.total_points.length >= 6);
  assert.ok(picks.winner.every(p => p.oddsSource === "model-fair" && p.odds > 1));
  assert.strictEqual(home.matchDate, "2026-12-28T13:00:00.000Z");
  assert.strictEqual(home.sport, "tabletennis");
  assert.strictEqual(home.competition, "MS");
});

test("distribution exact: probs sum 1, longer format helps favourite", () => {
  const dist5 = setPointsDistribution(ttResults());
  assert.ok(Math.abs(Object.values(dist5).reduce((a, b) => a + b, 0) - 1) < 1e-9);
  const short = matchDistribution(0.58, 5, dist5);
  const long = matchDistribution(0.58, 7, dist5);
  for (const d of [short, long]) {
    assert.ok(Math.abs(d.setScores.reduce((s, f) => s + f.prob, 0) - 1) < 1e-9);
    assert.ok(Math.abs(d.finals.reduce((s, f) => s + f.prob, 0) - 1) < 1e-9);
  }
  assert.ok(long.homeWin > short.homeWin);
  assert.ok(long.expectedPoints > short.expectedPoints);
  const even = matchDistribution(0.5, 5, dist5);
  assert.ok(Math.abs(even.homeWin - 0.5) < 1e-9);
});

test("set handicap complements exact, totals monotonic", () => {
  const pred = predictMatch("CHARLIE Mid", "DELTA Journeyman", ttResults(),
    { rankings, bestOf: 7 });
  const picks = predictionToPicks(pred, {}, 2);
  const minus = picks.set_handicap.find(p => p.marketKey === "tt_set_hcap_home_-1.5");
  const plusAway = picks.set_handicap.find(p => p.marketKey === "tt_set_hcap_away_+1.5");
  assert.ok(Math.abs(minus.probability + plusAway.probability - 100) < 0.3);
  for (const group of ["total_sets", "total_points"]) {
    const overs = picks[group].filter(p => p.marketKey.includes("_over_"))
      .sort((a, b) => parseFloat(a.marketKey.split("_").pop()) -
                      parseFloat(b.marketKey.split("_").pop()));
    assert.ok(overs.length >= 2, group);
    for (let i = 1; i < overs.length; i++)
      assert.ok(overs[i].probability <= overs[i - 1].probability + 0.01, group);
    for (const o of overs) {
      const under = picks[group].find(p =>
        p.marketKey === o.marketKey.replace("_over_", "_under_"));
      assert.ok(Math.abs(o.probability + under.probability - 100) < 0.3);
    }
  }
});

test("ranking prior: better rank = higher Elo, clamped; doubles excluded", () => {
  assert.ok(rankingPriorElo(1) > rankingPriorElo(16));
  assert.ok(rankingPriorElo(16) > rankingPriorElo(128));
  assert.ok(rankingPriorElo(1) <= 1780 && rankingPriorElo(999) >= 1280);
  assert.strictEqual(Object.keys(rankings.MS).length, 6); // 3 players x id+name
  assert.strictEqual(rankings.WS["id:11"].rank, 1);
});

test("bookmaker winner labelled + value, other markets stay model-fair", () => {
  const pred = predictMatch("ALPHA Ace", "FOXTROT Rookie", ttResults(), { rankings });
  const picks = predictionToPicks(pred, { winner_home: 1.9 }, 3);
  const home = picks.winner.find(p => p.marketKey === "tt_winner_home");
  assert.strictEqual(home.oddsSource, "bookmaker");
  assert.strictEqual(home.odds, 1.9);
  assert.ok(home.value > 0);
  for (const g of ["set_handicap", "total_sets", "total_points"])
    assert.ok(picks[g].every(p => p.oddsSource === "model-fair"), g);
});

test("WTT parsers: padded 0-0, walkover void, TBD/doubles skipped, UTC date", () => {
  assert.deepStrictEqual(parseGameScores("9-11,11-8,0-0,0-0"), [[9, 11], [11, 8]]);
  assert.strictEqual(parseWttUtc("12/13/2026 13:00:00"), "2026-12-13T13:00:00.000Z");
  const row = (sub, home, away, games, overall, date, bestOf = 7) => ({
    documentCode: `DOC-${sub}-${home}`,
    match_card: { subEventName: sub, subEventDescription: `${sub} - Final - Match 1`,
      matchConfig: { bestOfXGames: bestOf },
      competitiors: [
        { competitiorId: "115641", competitiorName: home },
        { competitiorId: "133694", competitiorName: away }],
      gameScores: games, overallScores: overall, resultStatus: "OFFICIAL",
      matchDateTime: { startDateUTC: date } },
  });
  const parsed = parseOfficialResults([
    row("Men's Singles", "CALDERANO Hugo", "TOGAMI Shunsuke",
      "9-11,11-8,7-11,11-9,11-5,9-11,11-2", "4-3", "12/13/2026 13:00:00"),
    row("Women's Singles", "SUN Yingsha", "WANG Yidi",
      "11-8,11-9,11-7,0-0,0-0,0-0,0-0", "4-0", "12/13/2026 12:00:00"), // incomplete: void
    row("Mixed Doubles", "LIM Jonghoon/SHIN Yubin", "CALDERANO Hugo/TAKAHASHI Bruna",
      "9-11,10-12,11-8,9-11,0-0", "1-3", "12/09/2026 04:00:00", 5),
    row("Men's Singles", "TBD", "WANG Chuqin", "", "", "12/28/2026 13:00:00", 5),
    row("Men's Singles", "ALPHA Ace", "BRAVO Pro", "", "", "12/28/2026 13:00:00", 5),
  ], { id: 3255, name: "WTT Finals Hong Kong 2026" }, NOW);
  assert.strictEqual(parsed.results.length, 2);
  const final = parsed.results[0];
  assert.strictEqual(final.competition, "MS");
  assert.strictEqual(final.homeSets, 4);
  assert.strictEqual(final.homePoints, 69);
  assert.strictEqual(final.awayPoints, 57);
  assert.strictEqual(final.playedOn, "2026-12-13T13:00:00.000Z");
  assert.strictEqual(parsed.results[1].void, true);
  assert.strictEqual(parsed.fixtures.length, 1);
  assert.strictEqual(parsed.fixtures[0].bestOf, 5);
  assert.strictEqual(parsed.fixtures[0].date, "2026-12-28T13:00:00.000Z");
});

test("event selection: senior MS+WS only, youth excluded, windows + caps", () => {
  const ev = (id, name, start, end, codes, tier = "WTT Series") => ({
    eventId: id, eventName: name, startDateTime: start, endDateTime: end,
    event_Tier_name: tier,
    subEvents: JSON.stringify(codes.map(c => ({ subEventCode: c }))),
  });
  const { events, upcoming } = selectEvents([
    ev(3255, "WTT Finals Hong Kong 2026", "2026-12-09", "2026-12-13", ["MS", "WS", "XD"]),
    ev(3608, "WTT Feeder Vadodara 2027", "2027-01-08", "2027-01-12", ["MS", "WS", "MD"], "WTT Feeder Series"),
    ev(999, "WTT Youth Contender Gaborone 2027", "2027-01-05", "2027-01-08", ["MS", "WS"], "WTT Youth Series"),
    ev(998, "Far Future Smash 2027", "2027-06-01", "2027-06-05", ["MS", "WS"]),
    ev(997, "Doubles Only Cup", "2027-01-03", "2027-01-05", ["MD", "WD"]),
  ], NOW);
  assert.deepStrictEqual(events.map(e => e.id).sort(), [3255, 3608]);
  assert.deepStrictEqual(upcoming.map(e => e.id), [3608]);
});

test("odds parser: h2h only, flipped names matched, spreads never mislabelled", () => {
  const parsed = parseBookmakerOdds([{ home_team: "Hugo Calderano",
    away_team: "Shunsuke Togami", commence_time: "2026-12-28T13:00:00Z",
    bookmakers: [{ markets: [
      { key: "h2h", outcomes: [{ name: "Hugo Calderano", price: 1.8 },
                               { name: "Shunsuke Togami", price: 2.0 }] },
      { key: "spreads", outcomes: [{ name: "Hugo Calderano", price: 1.9 }] },
    ] }] }]);
  assert.strictEqual(parsed[0].prices.winner_home, 1.8);
  assert.strictEqual(parsed[0].prices.winner_away, 2.0);
});

test("buildPicks: markets + unavailable props; thin/no-draw = honest unavailable", () => {
  const picks = buildPicks(sampleData(), [], NOW, "MS");
  assert.ok(!picks.unavailable);
  assert.ok(picks.winner.length >= 8 && picks.total_points.length >= 10);
  assert.match(picks.unavailableMarkets.player_props, /Unavailable/);
  const noDraw = buildPicks({ ...sampleData(), fixtures: [] }, [], NOW, "MS");
  assert.strictEqual(noDraw.unavailable, true);
  assert.match(noDraw.reason, /No published draw\/schedule for Sample WTT Event/);
  const thin = buildPicks({ results: ttResults().slice(0, 5),
    fixtures: sampleData().fixtures, rankings }, [], NOW, "MS");
  assert.strictEqual(thin.unavailable, true);
  assert.match(thin.reason, /Not enough recent/);
  const wrongGender = buildPicks(sampleData(), [], NOW, "WS");
  assert.strictEqual(wrongGender.unavailable, true); // MS data never leaks into WS
});

test("unsupported competition = unavailable, zero API calls", async () => {
  let calls = 0;
  const out = await getTableTennisTopPicks("ALL", {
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
  const first = await getTableTennisTopPicks("MS", deps);
  assert.ok(first.winner.length >= 8);
  const afterFirst = calls;
  const second = await getTableTennisTopPicks("MS", deps);
  assert.strictEqual(calls, afterFirst);
  assert.ok(second.winner.length >= 8);
  const entry = cache.store.get("wtt-tabletennis-picks-ms");
  cache.get = async (k) => k === "wtt-tabletennis-picks-ms"
    ? { data: entry.data, storedAt: NOW - 30 * 3600000, ageMs: 30 * 3600000, stale: true, source: "test" }
    : null;
  const stale = await getTableTennisTopPicks("MS", { cache, now: () => NOW,
    fetchData: async () => { throw new Error("upstream down"); },
    fetchOdds: async () => [] });
  assert.ok(stale.winner.length >= 8);
  assert.strictEqual(stale.cache.stale, true);
});

test("grading: official table tennis pick + winner/handicap/sets/points settlement", () => {
  const picks = buildPicks(sampleData(), [], NOW, "MS");
  const official = selectOfficialPicks("tabletennis", "MS", picks, NOW);
  assert.ok(official.length >= 1 && official.length <= 4);
  assert.ok(official.every(p => p.probability >= 55 && p.probability <= 92));
  assert.strictEqual(new Set(official.map(p => p.match_id)).size, official.length);
  const result = { homeSets: 3, awaySets: 1, homePoints: 42, awayPoints: 30 };
  const grade = (key, r = result) =>
    gradePick({ sport: "tabletennis", market_key: key }, r);
  assert.strictEqual(grade("tt_winner_home"), "win");
  assert.strictEqual(grade("tt_winner_away"), "loss");
  assert.strictEqual(grade("tt_set_hcap_home_-1.5"), "win");
  assert.strictEqual(grade("tt_set_hcap_away_+1.5"), "loss");
  assert.strictEqual(grade("tt_set_hcap_home_-2.5"), "loss");
  assert.strictEqual(grade("tt_total_sets_over_3.5"), "win");
  assert.strictEqual(grade("tt_total_sets_under_3.5"), "loss");
  assert.strictEqual(grade("tt_total_points_over_70.5"), "win");
  assert.strictEqual(grade("tt_total_points_under_70.5"), "loss");
  assert.strictEqual(grade("tt_winner_home", { ...result, void: true }), "void");
  assert.strictEqual(grade("tt_total_points_over_70.5",
    { homeSets: 3, awaySets: 1, homePoints: null, awayPoints: null }), null);
});

test("2-odds: safe table tennis legs only, honest combined probability", () => {
  assert.ok(isSafeTwoOddsMarket("tt_winner_home"));
  assert.ok(isSafeTwoOddsMarket("tt_set_hcap_away_+2.5"));
  assert.ok(isSafeTwoOddsMarket("tt_total_sets_under_4.5"));
  assert.ok(isSafeTwoOddsMarket("tt_total_points_under_84.5"));
  assert.ok(!isSafeTwoOddsMarket("tt_set_hcap_home_-1.5"));
  assert.ok(!isSafeTwoOddsMarket("tt_total_points_over_64.5"));
  assert.ok(!isSafeTwoOddsMarket("tt_total_sets_over_3.5"));
  const picks = buildPicks(sampleData(), [], NOW, "MS");
  const slip = generateTwoOdds(picks);
  if (slip.selections.length) {
    assert.ok(slip.combinedOdds >= 1.85 && slip.combinedOdds <= 2.15);
    const honest = slip.selections.reduce((a, s) => a * s.probability / 100, 1) * 100;
    assert.ok(Math.abs(slip.combinedProbability - honest) < 0.2);
    const ids = slip.selections.map(s => s.matchId);
    assert.strictEqual(new Set(ids).size, ids.length);
    assert.ok(slip.selections.every(s => isSafeTwoOddsMarket(s.marketKey)));
  } else {
    assert.match(slip.reason, /No safe|No slip/);
  }
});

test("UI wiring: table tennis sections, unavailable labels, no fake $, asset version", () => {
  const picks = fs.readFileSync(path.join(ROOT, "public/js/picks.js"), "utf8");
  assert.match(picks, /total_sets/);
  assert.match(picks, /Total Sets Over \/ Under/);
  assert.match(picks, /Total Points Over \/ Under/);
  assert.match(picks, /currentSport === 'tabletennis'/);
  assert.ok(!/Your stake|Potential Return/.test(picks));
  const comp = fs.readFileSync(path.join(ROOT, "public/js/competition.js"), "utf8");
  assert.match(comp, /addOption\("MS", "Men's Singles \(WTT\)"\)/);
  assert.match(comp, /addOption\("WS", "Women's Singles \(WTT\)"\)/);
  const index = fs.readFileSync(path.join(ROOT, "public/index.html"), "utf8");
  assert.match(index, /picks\.js\?v=tabletennis-20261226/);
  assert.match(index, /competition\.js\?v=tabletennis-20261226/);
  const server = fs.readFileSync(path.join(ROOT, "server.js"), "utf8");
  assert.match(server, /sport === "tabletennis"\) picks = await getTableTennisTopPicks/);
  assert.match(server, /req\.body\.sport === "tabletennis"/);
  const grading = fs.readFileSync(path.join(ROOT, "services/gradingService.js"), "utf8");
  assert.match(grading, /tabletennis: \["MS", "WS"\]/);
});
