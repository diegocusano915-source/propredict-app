"use strict";
/* Real football engine: Poisson scoreline model (Dixon-Coles low-score
   correction) with expected goals from recency-weighted attack/defence,
   Elo gap and head-to-head history. Data: football-data.org finished +
   scheduled matches. Bookmaker prices (The Odds API) are only used to
   compute value vs the model — never as the probability itself.
   No random odds, no random confidence, no invented fixtures/teams.
   Markets the data cannot support (corners) stay unavailable. */
const { persistentCache } = require("../services/persistentCache");
const { footballData } = require("../services/footballDataClient");
const { getFootballBookmakerOdds } = require("./footballOddsEngine");

/* Freemium budget: only competitions the free football-data.org
   tier actually serves. Anything else returns "unavailable"
   WITHOUT an API call (paid-tier codes used to burn quota and
   403/429 the whole app). Preload covers the top five. */
const SUPPORTED_COMPETITIONS = ["PL", "PD", "SA", "BL1", "FL1", "ELC"];
const PRELOAD_COMPETITIONS = ["PL", "PD", "SA", "BL1", "FL1"];
const PICKS_TTL_MS = 6 * 3600 * 1000;          // fresh picks: 6h
const MATCHES_TTL_MS = 12 * 3600 * 1000;       // raw fixtures/results: 12h
const MAX_STALE_MS = 7 * 24 * 3600 * 1000;     // serve stale up to 7 days
const STALE_WHILE_REVALIDATE_MS = 24 * 3600 * 1000;

const MAX_GOALS = 10;
const LEAGUE_AVG_GOALS = 1.35;
const HOME_EDGE = 1.12;
const HT_GOAL_SHARE = 0.45;

function recencyWeight(playedOn, today) {
  if (!playedOn) return 0.7;
  const ageDays = Math.max(0, (today - new Date(playedOn)) / 86400000);
  if (!Number.isFinite(ageDays)) return 0.7;
  return Math.pow(0.5, ageDays / 60);
}

function buildForm(results, today = new Date()) {
  const forms = new Map();
  const get = (team) => {
    if (!forms.has(team)) forms.set(team, {
      team, played: 0, wins: 0, draws: 0, losses: 0,
      goalsFor: 0, goalsAgainst: 0, weight: 0, elo: 1500, lastResults: [],
    });
    return forms.get(team);
  };
  const sorted = [...results].sort((a, b) =>
    String(a.playedOn || "").localeCompare(String(b.playedOn || "")));
  for (const r of sorted) {
    const home = get(r.home), away = get(r.away);
    const w = recencyWeight(r.playedOn, today);
    for (const [t, gf, ga] of [[home, r.homeGoals, r.awayGoals], [away, r.awayGoals, r.homeGoals]]) {
      t.played += 1; t.goalsFor += gf * w; t.goalsAgainst += ga * w; t.weight += w;
      if (gf > ga) t.wins += 1; else if (gf === ga) t.draws += 1; else t.losses += 1;
      t.lastResults.push(gf > ga ? "W" : gf === ga ? "D" : "L");
    }
    const expectedHome = 1 / (1 + Math.pow(10, -(home.elo + 60 - away.elo) / 400));
    const actualHome = r.homeGoals > r.awayGoals ? 1 : r.homeGoals === r.awayGoals ? 0.5 : 0;
    const gd = Math.abs(r.homeGoals - r.awayGoals);
    const k = 24 * (1 + 0.25 * Math.max(0, gd - 1));
    const delta = k * (actualHome - expectedHome);
    home.elo += delta; away.elo -= delta;
  }
  for (const t of forms.values()) {
    const priorW = 3;
    t.attack = (t.goalsFor + LEAGUE_AVG_GOALS * priorW) / (t.weight + priorW);
    t.defence = (t.goalsAgainst + LEAGUE_AVG_GOALS * priorW) / (t.weight + priorW);
    t.formString = t.lastResults.slice(-5).join("") || "no recent data";
  }
  return forms;
}

function headToHead(results, home, away) {
  const meetings = results.filter(r =>
    (r.home === home && r.away === away) || (r.home === away && r.away === home));
  const homeWins = meetings.filter(r =>
    (r.home === home && r.homeGoals > r.awayGoals) ||
    (r.away === home && r.awayGoals > r.homeGoals)).length;
  const draws = meetings.filter(r => r.homeGoals === r.awayGoals).length;
  return {
    meetings: meetings.length, homeWins, draws,
    awayWins: meetings.length - homeWins - draws,
    avgGoals: meetings.length
      ? meetings.reduce((s, r) => s + r.homeGoals + r.awayGoals, 0) / meetings.length
      : null,
  };
}

function blankForm(team) {
  return { team, played: 0, elo: 1500, attack: LEAGUE_AVG_GOALS, defence: LEAGUE_AVG_GOALS, formString: "no recent data" };
}

function expectedGoals(home, away, h2h) {
  let lamHome = home.attack * (away.defence / LEAGUE_AVG_GOALS) * HOME_EDGE;
  let lamAway = away.attack * (home.defence / LEAGUE_AVG_GOALS) / HOME_EDGE;
  const eloGap = Math.max(-200, Math.min(200, home.elo + 60 - away.elo));
  lamHome *= 1 + eloGap / 2000;
  lamAway *= 1 - eloGap / 2000;
  if (h2h && h2h.meetings >= 3 && h2h.avgGoals) {
    const total = lamHome + lamAway;
    const blended = 0.8 * total + 0.2 * h2h.avgGoals;
    if (total > 0) { lamHome *= blended / total; lamAway *= blended / total; }
  }
  return [Math.max(0.15, Math.min(4.5, lamHome)), Math.max(0.15, Math.min(4.5, lamAway))];
}

function poisson(k, lam) {
  let fact = 1; for (let i = 2; i <= k; i++) fact *= i;
  return Math.exp(-lam) * Math.pow(lam, k) / fact;
}

function scorelineMatrix(lamHome, lamAway, rho = -0.08) {
  const m = [];
  for (let i = 0; i <= MAX_GOALS; i++) {
    m.push([]);
    for (let j = 0; j <= MAX_GOALS; j++) m[i].push(poisson(i, lamHome) * poisson(j, lamAway));
  }
  m[0][0] *= 1 - lamHome * lamAway * rho;
  m[1][0] *= 1 + lamAway * rho;
  m[0][1] *= 1 + lamHome * rho;
  m[1][1] *= 1 - rho;
  const total = m.flat().reduce((s, p) => s + p, 0);
  return m.map(row => row.map(p => p / total));
}

function marketsFromMatrix(m) {
  const total = (pred) => {
    let s = 0;
    for (let i = 0; i <= MAX_GOALS; i++) for (let j = 0; j <= MAX_GOALS; j++) if (pred(i, j)) s += m[i][j];
    return s;
  };
  const home = total((i, j) => i > j), draw = total((i, j) => i === j), away = total((i, j) => i < j);
  const markets = {
    home_win: home, draw, away_win: away,
    home_or_draw: home + draw, away_or_draw: away + draw, home_or_away: home + away,
    btts_yes: total((i, j) => i > 0 && j > 0),
  };
  markets.btts_no = 1 - markets.btts_yes;
  for (const line of [0.5, 1.5, 2.5, 3.5, 4.5]) {
    markets[`over_${line}`] = total((i, j) => i + j > line);
    markets[`under_${line}`] = 1 - markets[`over_${line}`];
  }
  for (const line of [0.5, 1.5, 2.5]) {
    markets[`home_over_${line}`] = total((i) => i > line);
    markets[`away_over_${line}`] = total((i, j) => j > line);
    markets[`home_under_${line}`] = 1 - markets[`home_over_${line}`];
    markets[`away_under_${line}`] = 1 - markets[`away_over_${line}`];
  }
  return markets;
}

function halfTimeMarkets(lamHome, lamAway) {
  const base = marketsFromMatrix(scorelineMatrix(lamHome * HT_GOAL_SHARE, lamAway * HT_GOAL_SHARE));
  const out = {};
  for (const k of ["home_win", "draw", "away_win", "home_or_draw", "away_or_draw", "over_0.5", "under_0.5", "over_1.5", "under_1.5", "btts_yes", "btts_no"]) out[`ht_${k}`] = base[k];
  return out;
}

const PICKABLE = ["home_win", "draw", "away_win", "home_or_draw", "away_or_draw",
  "btts_yes", "btts_no", "over_1.5", "under_1.5", "over_2.5", "under_2.5", "over_3.5",
  "home_over_1.5", "away_over_1.5", "ht_home_win", "ht_draw", "ht_away_win"];

function confidenceScore(probability, sampleSize) {
  let score = probability;
  if (sampleSize < 6) score -= 0.12; else if (sampleSize < 12) score -= 0.05;
  let level = score >= 0.75 ? 5 : score >= 0.65 ? 4 : score >= 0.55 ? 3 : score >= 0.45 ? 2 : 1;
  if (sampleSize < 6) level = Math.min(level, 2);
  else if (sampleSize < 12) level = Math.min(level, 3);
  return level;
}
function confidenceLabel(probability, sampleSize) {
  const s = confidenceScore(probability, sampleSize);
  return s >= 5 ? "Elite" : s === 4 ? "Strong" : s === 3 ? "Medium" : "Low";
}

function predictMatch(home, away, results, opts = {}) {
  const forms = buildForm(results, opts.today || new Date());
  const homeForm = forms.get(home) || blankForm(home);
  const awayForm = forms.get(away) || blankForm(away);
  const h2h = headToHead(results, home, away);
  const [lamHome, lamAway] = expectedGoals(homeForm, awayForm, h2h);
  const markets = marketsFromMatrix(scorelineMatrix(lamHome, lamAway));
  Object.assign(markets, halfTimeMarkets(lamHome, lamAway));
  markets.corners = null; // no corner data source: unavailable, never invented
  markets.goal_kicks = null; // no goal-kick data source either
  const sampleSize = (homeForm.played || 0) + (awayForm.played || 0);
  let best = null;
  for (const key of PICKABLE) {
    const p = markets[key];
    if (p != null && p <= 0.92 && (!best || p > best.probability)) best = { market: key, probability: p };
  }
  return {
    home, away, league: opts.league || "", matchDate: opts.matchDate || "",
    expectedHomeGoals: lamHome, expectedAwayGoals: lamAway,
    markets, sampleSize, h2h, bestMarket: best,
    confidence: best ? confidenceScore(best.probability, sampleSize) : 1,
    homeForm: homeForm.formString, awayForm: awayForm.formString,
    homeElo: Math.round(homeForm.elo), awayElo: Math.round(awayForm.elo),
  };
}

const MARKET_LABELS = {
  home_win: (p) => `Win: ${p.home}`, draw: () => "Draw", away_win: (p) => `Win: ${p.away}`,
  home_or_draw: (p) => `Double Chance: ${p.home} or Draw`,
  away_or_draw: (p) => `Double Chance: ${p.away} or Draw`,
  home_or_away: () => "Double Chance: Home or Away",
  btts_yes: () => "BTTS: Yes", btts_no: () => "BTTS: No",
};
function marketLabel(pred, key) {
  if (MARKET_LABELS[key]) return MARKET_LABELS[key](pred);
  const m = key.match(/^(ht_)?(home_|away_)?(over|under)_([\d.]+)$/);
  if (m) {
    const who = m[2] === "home_" ? `${pred.home} ` : m[2] === "away_" ? `${pred.away} ` : "";
    return `${m[1] ? "HT " : ""}${who}${m[3] === "over" ? "Over" : "Under"} ${m[4]} Goals`;
  }
  if (key.startsWith("ht_")) return `HT ${key.slice(3).replace(/_/g, " ")}`;
  return key.replace(/_/g, " ");
}

const GROUP_OF = (key) =>
  key.startsWith("ht_") ? "half_time" :
  ["home_win", "draw", "away_win"].includes(key) ? "h2h" :
  key.includes("_or_") ? "double_chance" :
  key.startsWith("btts") ? "btts" :
  /^(home|away)_(over|under)/.test(key) ? "team_totals" : "totals";

/* bookmakerOdds: { home_win, draw, away_win, over_2.5, under_2.5 } best real prices or {} */
function predictionToPicks(pred, bookmakerOdds = {}, matchId = null) {
  const groups = { h2h: [], double_chance: [], totals: [], btts: [], team_totals: [], half_time: [] };
  for (const [key, p] of Object.entries(pred.markets)) {
    if (p == null || key === "corners" || key === "goal_kicks") continue;
    const fairOdds = p > 0 ? Math.round((1 / p) * 100) / 100 : null;
    const bookOdds = bookmakerOdds[key] || null;
    groups[GROUP_OF(key)].push({
      matchId: matchId || `${pred.home}|${pred.away}|${pred.matchDate}`,
      homeTeam: pred.home, awayTeam: pred.away, matchDate: pred.matchDate,
      competition: pred.league || "",
      market: marketLabel(pred, key), marketKey: key,
      probability: Math.round(p * 1000) / 10,
      adjustedProbability: (p * 100).toFixed(1), // model probability, no cosmetic boost
      impliedProbability: bookOdds ? ((1 / bookOdds) * 100).toFixed(1) : null,
      confidence: confidenceLabel(p, pred.sampleSize),
      confidenceScore: confidenceScore(p, pred.sampleSize),
      odds: bookOdds || fairOdds,
      oddsSource: bookOdds ? "bookmaker" : "model-fair",
      fairOdds,
      value: bookOdds ? Math.round((p * bookOdds - 1) * 1000) / 1000 : null,
      expectedHomeGoals: Math.round(pred.expectedHomeGoals * 100) / 100,
      expectedAwayGoals: Math.round(pred.expectedAwayGoals * 100) / 100,
      sampleSize: pred.sampleSize, h2h: pred.h2h,
      homeForm: pred.homeForm, awayForm: pred.awayForm,
    });
  }
  for (const g of Object.values(groups)) g.sort((a, b) => b.probability - a.probability);
  return groups;
}

/* ---------- football-data.org fetching (queued + cached) ---------- */
function isoDate(d) { return d.toISOString().split("T")[0]; }

async function fetchCompetitionMatches(competition, deps) {
  const today = new Date(deps.now());
  const from = new Date(today); from.setDate(from.getDate() - 120);
  const to = new Date(today); to.setDate(to.getDate() + 14);
  const data = await deps.client.get(
    `/competitions/${encodeURIComponent(competition)}/matches`,
    { dateFrom: isoDate(from), dateTo: isoDate(to) });
  return data?.matches || null;
}

function normalizeName(name) {
  return String(name || "").toLowerCase()
    .replace(/\b(fc|cf|sc|afc|ac|ss|as|rc|cd|ud|sd|club|de|the)\b/g, "")
    .replace(/[^a-z0-9 ]/g, " ").replace(/\s+/g, " ").trim();
}
function namesMatch(a, b) {
  const na = normalizeName(a), nb = normalizeName(b);
  if (!na || !nb) return false;
  if (na === nb || na.includes(nb) || nb.includes(na)) return true;
  const ta = new Set(na.split(" ")), tb = nb.split(" ");
  return tb.filter(t => ta.has(t)).length >= Math.min(2, tb.length);
}

function emptyPicks(extra = {}) {
  return { h2h: [], double_chance: [], totals: [], btts: [], team_totals: [],
           half_time: [], source: "poisson-elo", unavailable: true, ...extra };
}

function buildPicks(competition, matches, oddsByMatch, nowMs) {
  const results = [], fixtures = [];
  for (const m of matches) {
    const home = m.homeTeam?.name, away = m.awayTeam?.name;
    if (!home || !away) continue;
    if (m.status === "FINISHED" && m.score?.fullTime?.home != null) {
      results.push({ home, away, homeGoals: m.score.fullTime.home,
                     awayGoals: m.score.fullTime.away, playedOn: m.utcDate });
    } else if (["SCHEDULED", "TIMED"].includes(m.status)) {
      fixtures.push({ id: m.id, home, away, date: m.utcDate });
    }
  }
  const upcoming = fixtures
    .filter(f => !f.date || new Date(f.date).getTime() >= nowMs - 2 * 3600 * 1000)
    .sort((a, b) => String(a.date || "").localeCompare(String(b.date || "")));
  if (!upcoming.length || results.length < 10) return null;
  const groups = { h2h: [], double_chance: [], totals: [], btts: [], team_totals: [], half_time: [] };
  for (const f of upcoming.slice(0, 20)) {
    const pred = predictMatch(f.home, f.away, results, { matchDate: f.date, league: competition });
    const oddsEntry = (oddsByMatch || []).find(o => namesMatch(o.homeTeam, f.home) && namesMatch(o.awayTeam, f.away));
    const picks = predictionToPicks(pred, oddsEntry?.prices || {}, f.id);
    for (const g of Object.keys(groups)) groups[g].push(...picks[g]);
  }
  for (const g of Object.values(groups)) if (Array.isArray(g)) g.sort((a, b) => b.probability - a.probability);
  return { ...groups, source: "poisson-elo", sampleSize: results.length, fixtures: upcoming.length,
    unavailableMarkets: {
      corners: "Unavailable — no real corner data on the free plan. Never invented.",
      goal_kicks: "Unavailable — no real goal-kick data on the free plan. Never invented.",
    } };
}

const refreshInFlight = new Map();

async function refreshPicks(competition, deps) {
  if (refreshInFlight.has(competition)) return refreshInFlight.get(competition);
  const task = (async () => {
    const matches = await fetchCompetitionMatches(competition, deps);
    if (!matches) throw new Error("no match data returned");
    await deps.cache.set(`football-matches-${competition}`, matches, MATCHES_TTL_MS);
    let oddsByMatch = [];
    try { oddsByMatch = await deps.getOdds(competition); } catch { oddsByMatch = []; }
    const out = buildPicks(competition, matches, oddsByMatch, deps.now());
    if (!out) return null;
    await deps.cache.set(`football-picks-${competition}`, out, PICKS_TTL_MS);
    return out;
  })();
  refreshInFlight.set(competition, task);
  task.then(() => refreshInFlight.delete(competition),
            () => refreshInFlight.delete(competition));
  return task;
}

function withCacheMeta(picks, entry, refreshError) {
  return { ...picks, cache: {
    stale: !!entry?.stale,
    ageSeconds: entry ? Math.round(entry.ageMs / 1000) : 0,
    source: entry?.source || "live",
    storedAt: entry ? new Date(entry.storedAt).toISOString() : null,
    refreshError: refreshError || null,
  } };
}

/* deps injectable for tests: { cache, client, getOdds, now } */
async function getFootballTopPicks(competition = "PL", deps = {}) {
  const d = {
    cache: deps.cache || persistentCache,
    client: deps.client || footballData,
    getOdds: deps.getOdds || getFootballBookmakerOdds,
    now: deps.now || (() => Date.now()),
  };
  competition = String(competition || "PL").toUpperCase();
  if (!SUPPORTED_COMPETITIONS.includes(competition)) {
    return emptyPicks({ competition,
      reason: `${competition} is not on the free data plan. Supported: ${SUPPORTED_COMPETITIONS.join(", ")}.` });
  }
  const entry = await d.cache.get(`football-picks-${competition}`);
  if (entry && !entry.stale) return withCacheMeta(entry.data, entry, null);
  if (entry && entry.ageMs <= STALE_WHILE_REVALIDATE_MS) {
    // Serve stale instantly; refresh once in the background through
    // the shared queue. Users never wait on / error from the API.
    refreshPicks(competition, d).catch(() => {});
    return withCacheMeta(entry.data, entry, null);
  }
  try {
    const fresh = await refreshPicks(competition, d);
    if (fresh) return withCacheMeta(fresh, { stale: false, ageMs: 0, source: "live", storedAt: d.now() }, null);
    if (entry && entry.ageMs <= MAX_STALE_MS) return withCacheMeta(entry.data, entry, "no-upcoming-fixtures");
    return emptyPicks({ competition, reason: "No upcoming fixtures with enough data right now." });
  } catch (e) {
    // Rate-limited / API down: stale cache beats an error screen.
    if (entry && entry.ageMs <= MAX_STALE_MS) {
      return withCacheMeta(entry.data, entry,
        e.rateLimited ? "rate-limited" : "upstream-error");
    }
    // Last resort: rebuild picks from cached raw matches (no API call).
    const raw = await d.cache.get(`football-matches-${competition}`);
    if (raw && raw.ageMs <= MAX_STALE_MS) {
      const rebuilt = buildPicks(competition, raw.data, [], d.now());
      if (rebuilt) return withCacheMeta(rebuilt, raw,
        e.rateLimited ? "rate-limited" : "upstream-error");
    }
    return emptyPicks({ competition,
      reason: e.rateLimited
        ? "Data provider rate limit reached and no cached picks yet. Try again shortly."
        : "Match data temporarily unavailable. Nothing invented." });
  }
}

/* Daily preload: warm the top-five leagues one at a time through
   the shared queue so the first visitor of the day hits cache.
   Fresh entries are skipped by getFootballTopPicks itself. */
async function preloadFootballPicks(deps = {}) {
  const results = {};
  for (const code of PRELOAD_COMPETITIONS) {
    try {
      const picks = await getFootballTopPicks(code, deps);
      results[code] = picks.unavailable ? "unavailable" : (picks.cache?.stale ? "stale" : "ready");
    } catch { results[code] = "error"; }
  }
  return results;
}

module.exports = {
  buildForm, headToHead, expectedGoals, scorelineMatrix, marketsFromMatrix,
  predictMatch, predictionToPicks, confidenceScore, getFootballTopPicks, namesMatch,
  preloadFootballPicks, SUPPORTED_COMPETITIONS, PRELOAD_COMPETITIONS,
};
