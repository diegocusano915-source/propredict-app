"use strict";
/* Grading orchestration: record official picks when engines publish
   them, grade pending picks against real results already sitting in
   the persistent cache (no extra API calls — engines refresh their
   raw caches on their normal 6h cycle). */
const { selectOfficialPicks, gradePick, findResult, summarize } =
  require("./gradingEngine");
const { pickStore } = require("./pickStore");
const { persistentCache } = require("./persistentCache");

const COMPETITIONS = {
  football: ["PL", "PD", "SA", "BL1", "FL1", "ELC"],
  basketball: ["NBA", "NCAA"],
  tennis: ["ATP", "WTA"],
  darts: ["PDC"],
  nfl: ["NFL"],
  mma: ["UFC", "PFL"],
  nhl: ["NHL"],
  mlb: ["MLB"],
  golf: ["PGA", "EUR", "LPGA"],
  rugbyunion: ["TOP14", "SIXNATIONS", "PREMIERSHIP", "URC", "CHAMPIONS", "SUPERRUGBY"],
  rugbyleague: ["NRL"],
  tabletennis: ["MS", "WS"],
};
const VOID_AFTER_MS = 14 * 86400000; // no real result in 14d = void, never guessed

async function recordOfficialPicks(sport, competition, grouped, deps = {}) {
  try {
    const store = deps.store || pickStore;
    const rows = selectOfficialPicks(sport, competition, grouped, deps.now || Date.now());
    if (!rows.length) return { recorded: 0 };
    const out = await store.insertPicks(rows);
    return { recorded: out.inserted, layer: out.layer };
  } catch { return { recorded: 0 }; } // recording must never break picks
}

/* Real final results from each engine's cached raw data. */
async function cachedResults(sport, competition, cache) {
  const get = async (key) => (await cache.get(key))?.data || null;
  if (sport === "football") {
    const matches = await get(`football-matches-${competition}`);
    return (matches || [])
      .filter(m => m.status === "FINISHED" && m.score?.fullTime?.home != null)
      .map(m => ({ matchId: m.id, home: m.homeTeam?.name, away: m.awayTeam?.name,
        playedOn: m.utcDate, homeGoals: m.score.fullTime.home,
        awayGoals: m.score.fullTime.away,
        htHome: m.score.halfTime?.home ?? null,
        htAway: m.score.halfTime?.away ?? null,
        scoreLabel: `${m.score.fullTime.home}-${m.score.fullTime.away}` }));
  }
  if (sport === "basketball") {
    const schedule = await get(`${competition.toLowerCase()}-schedule`);
    return (schedule?.results || []).map(r => ({ ...r,
      scoreLabel: `${r.homeScore}-${r.awayScore}` }));
  }
  if (sport === "tennis") {
    const data = await get(`${competition.toLowerCase()}-tennis-data`);
    return (data?.results || []).map(r => ({ ...r,
      scoreLabel: `${r.homeSets}-${r.awaySets} sets` }));
  }
  if (sport === "nfl") {
    const schedule = await get("nfl-schedule");
    return (schedule?.results || []).map(r => ({ ...r,
      scoreLabel: `${r.homeScore}-${r.awayScore}` }));
  }
  if (sport === "mma") {
    const data = await get(`${competition.toLowerCase()}-mma-data`);
    return (data?.results || []).map(r => ({ ...r,
      scoreLabel: r.winnerSide
        ? `${r.winnerSide === "home" ? r.home : r.away} won${r.method ? " by " + r.method : ""}${r.finishRound ? " R" + r.finishRound : ""}`
        : "draw / no contest" }));
  }
  if (sport === "nhl") {
    const schedule = await get("nhl-schedule");
    return (schedule?.results || []).map(r => ({ ...r,
      scoreLabel: `${r.homeScore}-${r.awayScore}` }));
  }
  if (sport === "mlb") {
    const schedule = await get("mlb-schedule");
    return (schedule?.results || []).map(r => ({ ...r,
      scoreLabel: `${r.homeScore}-${r.awayScore}` }));
  }
  if (sport === "golf") {
    const data = await get(`${competition.toLowerCase()}-golf-data`);
    const { eventResults } = require("../engines/golfEngine");
    return (data?.pastEvents || []).flatMap(ev => eventResults(ev));
  }
  if (sport === "rugbyunion" || sport === "rugbyleague") {
    const schedule = await get(`${competition.toLowerCase()}-rugby-schedule`);
    return (schedule?.results || []).map(r => ({ ...r,
      scoreLabel: `${r.homeScore}-${r.awayScore}` }));
  }
  if (sport === "tabletennis") {
    const data = await get("wtt-tabletennis-data");
    return (data?.results || [])
      .filter(r => r.competition === competition)
      .map(r => ({ ...r,
        scoreLabel: r.void ? "walkover / retirement — void"
          : `${r.homeSets}-${r.awaySets} sets · ${r.homePoints + r.awayPoints} pts` }));
  }
  if (sport === "darts") {
    const data = await get("pdc-darts-data");
    return (data?.results || []).map(r => ({ ...r,
      scoreLabel: `${r.homeSets}-${r.awaySets}` }));
  }
  return [];
}

async function gradePending(deps = {}) {
  const store = deps.store || pickStore;
  const cache = deps.cache || persistentCache;
  const now = deps.now || Date.now();
  const rows = await store.listPicks(2000);
  const pending = rows.filter(r => r.status === "pending"
    && new Date(r.match_date).getTime() < now);
  const resultsByKey = new Map();
  let graded = 0, voided = 0;
  for (const pick of pending) {
    const key = `${pick.sport}|${pick.competition}`;
    if (!resultsByKey.has(key))
      resultsByKey.set(key, await cachedResults(pick.sport, pick.competition, cache));
    const result = findResult(pick, resultsByKey.get(key));
    const outcome = result ? gradePick(pick, result) : null;
    if (outcome) {
      await store.updateGrade(pick.pick_key,
        { result: outcome, finalScore: result.scoreLabel || null });
      graded++;
    } else if (now - new Date(pick.match_date).getTime() > VOID_AFTER_MS) {
      await store.updateGrade(pick.pick_key,
        { result: "void", finalScore: "no result in feed" });
      voided++;
    }
  }
  return { pending: pending.length, graded, voided };
}

/* Record + grade sweep across every covered competition. Engine
   calls go through their caches, so this adds no API pressure
   beyond the normal 6h refresh the preload already does. */
async function gradingSweep(getPicks, deps = {}) {
  let recorded = 0;
  for (const [sport, comps] of Object.entries(COMPETITIONS)) {
    for (const comp of comps) {
      try {
        const grouped = await getPicks(sport, comp);
        if (grouped && !grouped.unavailable)
          recorded += (await recordOfficialPicks(sport, comp, grouped, deps)).recorded;
      } catch { /* one competition failing never stops the sweep */ }
    }
  }
  const graded = await gradePending(deps);
  return { recorded, ...graded };
}

async function publicRecord(deps = {}) {
  const store = deps.store || pickStore;
  const rows = await store.listPicks(2000);
  const summary = summarize(rows);
  const recent = rows
    .filter(r => r.result === "win" || r.result === "loss" || r.result === "void")
    .slice(0, 50)
    .map(r => ({ sport: r.sport, competition: r.competition,
      match: `${r.home_team} vs ${r.away_team}`, matchDate: r.match_date,
      market: r.market_label, probability: Number(r.probability),
      odds: r.odds, oddsSource: r.odds_source,
      result: r.result, finalScore: r.final_score }));
  const pending = rows.filter(r => r.status === "pending").slice(0, 50)
    .map(r => ({ sport: r.sport, competition: r.competition,
      match: `${r.home_team} vs ${r.away_team}`, matchDate: r.match_date,
      market: r.market_label, probability: Number(r.probability),
      odds: r.odds, oddsSource: r.odds_source }));
  return { ...summary, recent, pendingPicks: pending,
           store: store.diagnostics ? store.diagnostics() : null };
}

module.exports = { COMPETITIONS, recordOfficialPicks, gradePending,
                   gradingSweep, publicRecord, cachedResults };
