"use strict";
const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const path = require("path");
const {
  predictGame, predictionToPicks, parseRugbyScoreboard, parseRugbyOdds,
  getRugbyTopPicks, getRugbyUnionTopPicks, getRugbyLeagueTopPicks,
  buildPicks, marketProbabilities, COMPETITIONS,
} = require("../engines/rugbyEngine");
const { generateTwoOdds, isSafeTwoOddsMarket } =
  require("../services/accumulatorEngine");
const { selectOfficialPicks, gradePick } =
  require("../services/gradingEngine");

const ROOT = path.join(__dirname, "..");
const NOW = Date.parse("2026-12-26T18:00:00Z");

/* Deterministic real-shaped results: strong team beats weak team,
   with the odd draw (union). */
function rugbyResults() {
  const teams = ["Toulouse", "La Rochelle", "Bordeaux Begles",
                 "Perpignan", "Montauban", "Vannes"];
  const out = []; let day = 1;
  for (let r = 0; r < 16; r++)
    for (let i = 0; i < teams.length; i++) {
      const h = teams[i], a = teams[(i + 1 + r) % teams.length];
      if (h === a) continue;
      const strength = (t) => (teams.length - teams.indexOf(t)) * 3;
      let hs = Math.round(14 + strength(h) + ((i + r) % 4) * 3);
      let as = Math.round(14 + strength(a) + ((i * 2 + r) % 4) * 3);
      if ((i + r) % 17 === 0) as = hs; // occasional draw
      out.push({ home: h, away: a, homeScore: hs, awayScore: as,
        htHome: Math.floor(hs * 0.46), htAway: Math.floor(as * 0.46),
        playedOn: new Date(Date.UTC(2026, 8, day++)).toISOString() });
    }
  return out;
}
const FIXTURES = [
  { id: "g1", home: "Toulouse", away: "Vannes", date: "2026-12-28T20:05:00Z" },
  { id: "g2", home: "La Rochelle", away: "Montauban", date: "2026-12-28T15:00:00Z" },
  { id: "g3", home: "Bordeaux Begles", away: "Perpignan", date: "2026-12-29T20:05:00Z" },
  { id: "g4", home: "Perpignan", away: "Toulouse", date: "2027-01-03T20:05:00Z" },
];
const schedule = (fixtures = FIXTURES) => ({ results: rugbyResults(), fixtures });

test("union model: 3-way winner sums ~100, strong team favoured, sane points", () => {
  const pred = predictGame("Toulouse", "Vannes", rugbyResults(),
    { matchDate: "2026-12-28T20:05:00Z", competition: "TOP14" });
  const picks = predictionToPicks(pred, {}, "g1");
  const sum = ["ru_winner_home", "ru_winner_draw", "ru_winner_away"]
    .reduce((s, k) => s + picks.winner.find(p => p.marketKey === k).probability, 0);
  assert.ok(Math.abs(sum - 100) < 0.4, `sum ${sum}`);
  const home = picks.winner.find(p => p.marketKey === "ru_winner_home");
  const draw = picks.winner.find(p => p.marketKey === "ru_winner_draw");
  assert.ok(home.probability > 62, `home ${home.probability}`);
  assert.ok(draw.probability > 0.5 && draw.probability < 6, `draw ${draw.probability}`);
  assert.ok(pred.expectedTotal > 36 && pred.expectedTotal < 68);
  assert.ok(pred.expectedHome > pred.expectedAway);
  for (const g of ["handicap", "totals", "team_totals", "half_time"])
    assert.ok(picks[g].length, g);
  assert.equal(home.sport, "rugbyunion");
  assert.equal(home.oddsSource, "model-fair");
  assert.ok(Math.abs(home.odds - 100 / home.probability) < 0.05);
});

test("league calibration differs; rl_ keys; even game ~50/50", () => {
  const cfg = COMPETITIONS.NRL;
  const mp = marketProbabilities(24, 24, cfg);
  assert.ok(Math.abs(mp.winHome - mp.winAway) < 0.001);
  assert.ok(mp.draw > 0.005 && mp.draw < 0.04);
  assert.ok(Math.abs(mp.winHome + mp.draw + mp.winAway - 1) < 0.001);
  const pred = predictGame("Toulouse", "Vannes", rugbyResults(),
    { matchDate: "2026-12-28T20:05:00Z", competition: "NRL" });
  const picks = predictionToPicks(pred, {}, "g1");
  assert.ok(picks.winner.every(p => p.marketKey.startsWith("rl_")));
  assert.equal(picks.winner[0].sport, "rugbyleague");
  assert.ok(COMPETITIONS.NRL.avg < COMPETITIONS.PREMIERSHIP.avg);
});

test("handicap complement + monotonic totals; HT derived present", () => {
  const pred = predictGame("La Rochelle", "Montauban", rugbyResults(),
    { matchDate: "2026-12-28T15:00:00Z", competition: "TOP14" });
  const picks = predictionToPicks(pred, {}, "g2");
  const all = Object.values(picks).flat();
  // Extreme legs filtered, except the real ~1-3% draw outcomes.
  assert.ok(all.every(p => p.probability <= 95 &&
    (p.probability >= 5 || p.marketKey.includes("draw"))));
  // A home handicap line and its away mirror are complements
  // (half lines: no push mass).
  const homeLine = picks.handicap.find(p =>
    p.marketKey.startsWith("ru_handicap_home_") && p.marketKey.endsWith(".5"));
  const point = parseFloat(homeLine.marketKey.split("_").pop());
  const mirror = picks.handicap.find(p =>
    p.marketKey === `ru_handicap_away_${-point > 0 ? "+" : ""}${-point}`);
  assert.ok(mirror, "mirror line exists");
  assert.ok(Math.abs(homeLine.probability + mirror.probability - 100) < 0.4);
  const overs = picks.totals.filter(p => p.marketKey.startsWith("ru_total_over_"))
    .sort((a, b) => parseFloat(a.marketKey.split("_").pop()) -
                    parseFloat(b.marketKey.split("_").pop()));
  for (let i = 1; i < overs.length; i++)
    assert.ok(overs[i].probability <= overs[i - 1].probability);
  assert.ok(picks.half_time.some(p => p.marketKey === "ru_ht_winner_home"));
  assert.ok(picks.half_time.some(p => p.marketKey.startsWith("ru_ht_total_over_")));
  assert.ok(picks.half_time.some(p => p.marketKey.startsWith("ru_ht_handicap_")));
});

test("neutral site removes home advantage", () => {
  const opts = { matchDate: "2026-12-28T20:05:00Z", competition: "TOP14" };
  const home = predictGame("Perpignan", "Perpignan", rugbyResults(), opts);
  const neutral = predictGame("Perpignan", "Perpignan", rugbyResults(),
    { ...opts, neutralSite: true });
  assert.ok(home.expectedHome > neutral.expectedHome + 0.5);
  assert.ok(Math.abs(neutral.expectedHome - neutral.expectedAway) < 0.1);
});

test("bookmaker prices labelled + value incl. draw, model stays probability", () => {
  const odds = parseRugbyOdds([{
    home_team: "Toulouse", away_team: "Vannes",
    commence_time: "2026-12-28T20:05:00Z",
    bookmakers: [{ markets: [
      { key: "h2h", outcomes: [
        { name: "Toulouse", price: 1.3 }, { name: "Draw", price: 21 },
        { name: "Vannes", price: 3.6 }] },
      { key: "spreads", outcomes: [
        { name: "Toulouse", point: -12.5, price: 1.95 },
        { name: "Vannes", point: 12.5, price: 1.95 }] },
      { key: "totals", outcomes: [
        { name: "Over", point: 49.5, price: 1.9 },
        { name: "Under", point: 49.5, price: 1.9 }] },
    ] }],
  }]);
  assert.equal(odds[0].prices.winner_draw, 21);
  const pred = predictGame("Toulouse", "Vannes", rugbyResults(),
    { matchDate: "2026-12-28T20:05:00Z", competition: "TOP14" });
  const picks = predictionToPicks(pred, odds[0].prices, "g1");
  const home = picks.winner.find(p => p.marketKey === "ru_winner_home");
  assert.equal(home.oddsSource, "bookmaker");
  assert.equal(home.odds, 1.3);
  assert.ok(home.value != null);
  const hcap = picks.handicap.find(p => p.marketKey === "ru_handicap_home_-12.5");
  assert.equal(hcap.oddsSource, "bookmaker");
  const total = picks.totals.find(p => p.marketKey === "ru_total_over_49.5");
  assert.equal(total.oddsSource, "bookmaker");
  assert.ok(picks.team_totals.every(p => p.oddsSource === "model-fair"));
  assert.ok(picks.half_time.every(p => p.oddsSource === "model-fair"));
});

test("ESPN parser: draws kept, HT from period-1 linescore, TBD skipped", () => {
  const ev = (id, completed, hs, as, lines, statusName) => ({
    id, date: "2026-12-20T20:05:00Z",
    status: { type: { completed, name: statusName ||
      (completed ? "STATUS_FINAL" : "STATUS_SCHEDULED") } },
    competitions: [{ neutralSite: false, competitors: [
      { homeAway: "home", score: String(hs),
        team: { displayName: "Bordeaux Begles" },
        linescores: lines?.[0].map((v, i) => ({ period: i + 1, value: v })) },
      { homeAway: "away", score: String(as),
        team: { displayName: "Pau" },
        linescores: lines?.[1].map((v, i) => ({ period: i + 1, value: v })) },
    ] }],
  });
  const tbd = ev("tbd", false, 0, 0);
  tbd.competitions[0].competitors[0].team.displayName = "TBD";
  const { results, fixtures } = parseRugbyScoreboard({ events: [
    ev("draw", true, 24, 24, [[10, 14], [17, 7]]), // per-half lines sum to final
    ev("final", true, 7, 30, [[0, 7], [0, 30]]),
    ev("next", false, 0, 0),
    ev("placeholder", false, 0, 0, null, "STATUS_TBD"),
    tbd,
  ] });
  assert.equal(results.length, 2);
  assert.equal(results[0].homeScore, 24); // draw kept, not dropped
  assert.equal(results[0].htHome, 10);
  assert.equal(results[0].htAway, 17);
  assert.equal(results[1].htHome, 0);
  assert.equal(fixtures.length, 1);
});

test("thin data / no fixtures = unavailable, never invented", () => {
  assert.equal(buildPicks(
    { results: rugbyResults().slice(0, 5), fixtures: FIXTURES }, [], NOW, "TOP14"), null);
  assert.equal(buildPicks({ results: rugbyResults(), fixtures: [] }, [], NOW, "TOP14"), null);
  const out = buildPicks(schedule(), [], NOW, "TOP14");
  assert.ok(out.winner.length);
  assert.match(out.unavailableMarkets.try_scorer, /Never invented/);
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
  const deps = {
    cache: fakeCache(),
    fetchSchedule: async () => { calls++; return schedule(); },
    fetchOdds: async () => { calls++; return []; },
    now: () => NOW,
  };
  assert.equal((await getRugbyTopPicks("PRO12", deps)).unavailable, true);
  assert.equal((await getRugbyUnionTopPicks("NRL", deps)).unavailable, true);
  assert.equal((await getRugbyLeagueTopPicks("SUPERLEAGUE", deps)).unavailable, true);
  assert.equal(calls, 0);
});

test("fresh cache = zero API calls; stale served on upstream error", async () => {
  const picks = buildPicks(schedule(), [], NOW, "TOP14");
  let calls = 0;
  const deps = {
    fetchSchedule: async () => { calls++; throw new Error("down"); },
    fetchOdds: async () => { calls++; return []; },
    now: () => NOW,
  };
  const fresh = await getRugbyTopPicks("TOP14", {
    ...deps, cache: fakeCache({ "top14-rugby-picks":
      { data: picks, stale: false, ageMs: 1000, source: "test", storedAt: NOW } }),
  });
  assert.equal(calls, 0);
  assert.ok(fresh.winner.length);
  const stale = await getRugbyTopPicks("TOP14", {
    ...deps, cache: fakeCache({ "top14-rugby-picks":
      { data: picks, stale: true, ageMs: 30 * 3600 * 1000,
        source: "test", storedAt: NOW } }),
  });
  assert.ok(stale.winner.length);
  assert.equal(stale.cache.stale, true);
});

test("grading: official rugby pick + winner/handicap/total/HT settlement", () => {
  const picks = buildPicks(schedule(), [], NOW, "TOP14");
  const official = selectOfficialPicks("rugbyunion", "TOP14", picks, NOW);
  assert.ok(official.length >= 1 && official.length <= FIXTURES.length);
  assert.ok(official.every(p => p.sport === "rugbyunion" && p.probability >= 55));
  const result = { homeScore: 31, awayScore: 17, htHome: 14, htAway: 10 };
  const g = (market_key) => gradePick({ sport: "rugbyunion", market_key }, result);
  assert.equal(g("ru_winner_home"), "win");
  assert.equal(g("ru_winner_draw"), "loss");
  assert.equal(g("ru_winner_away"), "loss");
  assert.equal(g("ru_handicap_home_-13.5"), "win");  // margin 14
  assert.equal(g("ru_handicap_home_-14"), "void");   // integer push
  assert.equal(g("ru_handicap_away_+13.5"), "loss");
  assert.equal(g("ru_total_over_47.5"), "win");      // total 48
  assert.equal(g("ru_total_under_48"), "void");
  assert.equal(g("ru_team_total_home_over_28.5"), "win");
  assert.equal(g("ru_ht_winner_home"), "win");
  assert.equal(g("ru_ht_draw"), "loss");
  assert.equal(g("ru_ht_total_over_23.5"), "win");   // HT total 24
  assert.equal(g("ru_ht_handicap_home_-3.5"), "win"); // HT margin 4
  // Draw result settles the draw leg; league keys grade the same way.
  const draw = { homeScore: 20, awayScore: 20, htHome: 10, htAway: 10 };
  assert.equal(gradePick({ sport: "rugbyunion", market_key: "ru_winner_draw" }, draw), "win");
  assert.equal(gradePick({ sport: "rugbyleague", market_key: "rl_winner_home" }, draw), "loss");
  assert.equal(gradePick({ sport: "rugbyleague", market_key: "rl_ht_draw" }, draw), "win");
  // No half linescores in feed -> HT picks cannot grade, never guessed.
  assert.equal(gradePick({ sport: "rugbyunion", market_key: "ru_ht_winner_home" },
    { homeScore: 31, awayScore: 17 }), null);
});

test("2-odds: rugby safe legs only, honest combined probability", () => {
  assert.ok(isSafeTwoOddsMarket("ru_winner_home"));
  assert.ok(isSafeTwoOddsMarket("rl_handicap_away_+12.5"));
  assert.ok(isSafeTwoOddsMarket("ru_total_under_56.5"));
  assert.ok(!isSafeTwoOddsMarket("ru_winner_draw"));
  assert.ok(!isSafeTwoOddsMarket("ru_handicap_home_-12.5"));
  assert.ok(!isSafeTwoOddsMarket("ru_ht_winner_home")); // HT volatile
  const picks = buildPicks(schedule(), [], NOW, "TOP14");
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

test("UI wiring: rugby sections, try-scorer label, no fake $, asset version", () => {
  const picksJs = fs.readFileSync(path.join(ROOT, "public/js/picks.js"), "utf8");
  assert.match(picksJs, /currentSport === 'rugbyunion'/);
  assert.match(picksJs, /'handicap'/);
  assert.match(picksJs, /Try Scorer/);
  assert.doesNotMatch(picksJs, /Your stake|Potential Return/);
  const competitionJs = fs.readFileSync(
    path.join(ROOT, "public/js/competition.js"), "utf8");
  assert.match(competitionJs, /addOption\("PREMIERSHIP"/);
  assert.match(competitionJs, /addOption\("NRL"/);
  const html = fs.readFileSync(path.join(ROOT, "public/index.html"), "utf8");
  assert.match(html, /picks\.js\?v=valuefix-20270101/);
  assert.match(html, /<option value="rugbyunion">Rugby Union<\/option>/);
  assert.match(html, /<option value="rugbyleague">Rugby League<\/option>/);
  const server = fs.readFileSync(path.join(ROOT, "server.js"), "utf8");
  assert.match(server, /sport === "rugbyunion" \|\| sport === "rugbyleague"\) picks = await getRugbyTopPicks/);
  assert.match(server, /req\.body\.sport === "rugbyunion"/);
  const grading = fs.readFileSync(
    path.join(ROOT, "services/gradingService.js"), "utf8");
  assert.match(grading, /rugbyleague: \["NRL"\]/);
  assert.ok(COMPETITIONS.TOP14.minResults >= 40);
});
