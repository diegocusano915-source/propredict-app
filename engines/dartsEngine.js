"use strict";
/* Real darts engine — PDC only.
   Model: player Elo seeded by PDC Order-of-Merit ranking prior +
   recent real set-score results from the PDC public feed
   (tournaments.darts.web.gc.pdcservices.co.uk, no key: fixtures,
   results, stage format sets/legs, rankings) -> per-leg win
   probability -> exact DP over legs -> sets -> match for winner /
   leg handicap / total legs. Cached 12h raw / 6h picks in the
   persistent cache, stale-while-revalidate, stale-on-error.
   The Odds API (existing ODDS_API_KEY) only for real bookmaker
   winner prices/value — spreads/totals units (legs vs sets) are
   not documented there, so they stay model-fair, never mislabelled.
   180s and 1st-leg checkout: the free feed carries NO 180/checkout
   data, so those markets are unavailable, labelled, never invented
   from a generic base rate. Thin data = unavailable. */
const axios = require("axios");
const { persistentCache } = require("../services/persistentCache");

const SUPPORTED_COMPETITIONS = ["PDC"];
const PDC_BASE = process.env.PDC_DARTS_BASE ||
  "https://tournaments.darts.web.gc.pdcservices.co.uk/v2";
const ODDS_BASE = "https://api.the-odds-api.com/v4/sports";
const PICKS_TTL_MS = 6 * 3600 * 1000;
const RAW_TTL_MS = 12 * 3600 * 1000;
const MAX_STALE_MS = 7 * 24 * 3600 * 1000;
const STALE_WHILE_REVALIDATE_MS = 24 * 3600 * 1000;
const MIN_RESULTS = 12;

/* ---------- Elo / form ---------- */
function rankingPriorElo(rank) {
  if (!(rank > 0)) return 1400;
  return Math.max(1300, Math.min(1760, 1740 - 150 * Math.log10(rank)));
}
function recencyWeight(playedOn, today) {
  if (!playedOn) return 0.7;
  const ageDays = Math.max(0, (today - new Date(playedOn)) / 86400000);
  if (!Number.isFinite(ageDays)) return 0.7;
  return Math.pow(0.5, ageDays / 120);
}

function buildForm(results, rankings = {}, today = new Date()) {
  const forms = new Map();
  const get = (player) => {
    if (!forms.has(player)) {
      const r = rankings[normalizeName(player)];
      forms.set(player, {
        player, played: 0, wins: 0, losses: 0, setsWon: 0, setsLost: 0,
        elo: rankingPriorElo(r?.rank), rank: r?.rank ?? null, lastResults: [],
      });
    }
    return forms.get(player);
  };
  const sorted = [...results].sort((a, b) =>
    String(a.playedOn || "").localeCompare(String(b.playedOn || "")));
  for (const r of sorted) {
    if (r.homeSets == null || r.awaySets == null || r.homeSets === r.awaySets) continue;
    const home = get(r.home), away = get(r.away);
    const w = recencyWeight(r.playedOn, today);
    const homeWon = r.homeSets > r.awaySets;
    for (const [t, won, sw, sl] of [[home, homeWon, r.homeSets, r.awaySets],
                                    [away, !homeWon, r.awaySets, r.homeSets]]) {
      t.played += 1; t.setsWon += sw; t.setsLost += sl;
      if (won) t.wins += 1; else t.losses += 1;
      t.lastResults.push(won ? "W" : "L");
    }
    const expectedHome = 1 / (1 + Math.pow(10, -(home.elo - away.elo) / 400));
    const k = 28 * (0.75 + 0.1 * Math.abs(r.homeSets - r.awaySets)) * w;
    const delta = k * ((homeWon ? 1 : 0) - expectedHome);
    home.elo += delta; away.elo -= delta;
  }
  for (const t of forms.values())
    t.formString = t.lastResults.slice(-5).join("") || "no recent data";
  return forms;
}

function headToHead(results, home, away) {
  const meetings = results.filter(r =>
    (r.home === home && r.away === away) || (r.home === away && r.away === home));
  const homeWins = meetings.filter(r =>
    (r.home === home && r.homeSets > r.awaySets) ||
    (r.away === home && r.awaySets > r.homeSets)).length;
  return { meetings: meetings.length, homeWins, awayWins: meetings.length - homeWins };
}

function blankForm(player, rankings = {}) {
  const r = rankings[normalizeName(player)];
  return { player, played: 0, wins: 0, losses: 0, setsWon: 0, setsLost: 0,
           elo: rankingPriorElo(r?.rank), rank: r?.rank ?? null,
           formString: "no recent data" };
}

/* Per-leg win probability: match-level Elo gap scaled down to leg
   level (legs are noisier), shrunk by sample, nudged by H2H. */
function legWinProbability(homeForm, awayForm, h2h) {
  const sample = Math.min(homeForm.played || 0, awayForm.played || 0);
  const shrink = 0.5 + 0.5 * (sample / (sample + 5));
  const gap = (homeForm.elo - awayForm.elo) * shrink * 0.4;
  let p = 1 / (1 + Math.pow(10, -gap / 400));
  if (h2h && h2h.meetings >= 2) {
    const h2hRate = (h2h.homeWins + 1) / (h2h.meetings + 2);
    p = 0.88 * p + 0.12 * h2hRate;
  }
  return Math.max(0.38, Math.min(0.62, p)); // legs stay noisy: cap extremes
}

/* Exact set outcomes: first to legsToWin legs (negative binomial). */
function setOutcomes(p, legsToWin) {
  const q = 1 - p, out = [];
  const choose = (n, k) => {
    let r = 1; for (let i = 0; i < k; i++) r = r * (n - i) / (i + 1); return r;
  };
  for (let loser = 0; loser < legsToWin; loser++) {
    const ways = choose(legsToWin - 1 + loser, loser);
    out.push({ homeLegs: legsToWin, awayLegs: loser,
               prob: ways * p ** legsToWin * q ** loser });
    out.push({ homeLegs: loser, awayLegs: legsToWin,
               prob: ways * q ** legsToWin * p ** loser });
  }
  return out;
}

/* Exact match distribution: DP over sets tracking total legs and
   leg margin. Legs-only events are setsToWin=1. Two-clear-legs
   final-set rules approximated by the plain race. */
function matchDistribution(pLeg, format = {}) {
  const setsToWin = Math.max(1, format.setsToWin || 3);
  const legsToWin = Math.max(1, format.legsToWin || 3);
  const outcomes = setOutcomes(pLeg, legsToWin);
  let states = new Map([["0|0|0|0", 1]]);
  const finals = [];
  while (states.size) {
    const next = new Map();
    for (const [key, prob] of states) {
      const [hs, as, total, margin] = key.split("|").map(Number);
      for (const o of outcomes) {
        const nhs = hs + (o.homeLegs > o.awayLegs ? 1 : 0);
        const nas = as + (o.awayLegs > o.homeLegs ? 1 : 0);
        const ntotal = total + o.homeLegs + o.awayLegs;
        const nmargin = margin + o.homeLegs - o.awayLegs;
        const np = prob * o.prob;
        if (nhs >= setsToWin || nas >= setsToWin) {
          finals.push({ homeSets: nhs, awaySets: nas, totalLegs: ntotal,
                        margin: nmargin, prob: np });
        } else {
          const k = `${nhs}|${nas}|${ntotal}|${nmargin}`;
          next.set(k, (next.get(k) || 0) + np);
        }
      }
    }
    states = next;
  }
  const homeWin = finals.filter(f => f.homeSets > f.awaySets)
    .reduce((s, f) => s + f.prob, 0);
  const expectedLegs = finals.reduce((s, f) => s + f.prob * f.totalLegs, 0);
  const expectedMargin = finals.reduce((s, f) => s + f.prob * f.margin, 0);
  return { finals, homeWin, expectedLegs, expectedMargin };
}

function confidenceScore(probability, sampleSize) {
  let score = probability;
  if (sampleSize < 6) score -= 0.12; else if (sampleSize < 14) score -= 0.05;
  let level = score >= 0.75 ? 5 : score >= 0.65 ? 4 : score >= 0.55 ? 3 : score >= 0.45 ? 2 : 1;
  if (sampleSize < 6) level = Math.min(level, 2);
  else if (sampleSize < 14) level = Math.min(level, 3);
  return level;
}
function confidenceLabel(probability, sampleSize) {
  const s = confidenceScore(probability, sampleSize);
  return s >= 5 ? "Elite" : s === 4 ? "Strong" : s === 3 ? "Medium" : "Low";
}

function predictMatch(home, away, results, opts = {}) {
  const rankings = opts.rankings || {};
  const forms = buildForm(results, rankings, opts.today || new Date());
  const homeForm = forms.get(home) || blankForm(home, rankings);
  const awayForm = forms.get(away) || blankForm(away, rankings);
  if (opts.homeRank != null) homeForm.rank = opts.homeRank;
  if (opts.awayRank != null) awayForm.rank = opts.awayRank;
  const h2h = headToHead(results, home, away);
  const format = opts.format || { setsToWin: 3, legsToWin: 3 };
  const pLeg = legWinProbability(homeForm, awayForm, h2h);
  const dist = matchDistribution(pLeg, format);
  return {
    home, away, matchDate: opts.matchDate || "",
    tournament: opts.tournament || "", stage: opts.stage || "", format,
    pLeg, ...dist,
    sampleSize: (homeForm.played || 0) + (awayForm.played || 0),
    minSample: Math.min(homeForm.played || 0, awayForm.played || 0),
    h2h, homeForm: homeForm.formString, awayForm: awayForm.formString,
    homeElo: Math.round(homeForm.elo), awayElo: Math.round(awayForm.elo),
    homeRank: homeForm.rank, awayRank: awayForm.rank,
    homePlayed: homeForm.played || 0, awayPlayed: awayForm.played || 0,
  };
}

/* bookPrices: { winner_home, winner_away } real prices only. */
function predictionToPicks(pred, bookPrices = {}, matchId = null) {
  const groups = { winner: [], leg_handicap: [], total_legs: [] };
  const id = matchId || `${pred.home}|${pred.away}|${pred.matchDate}`;
  const push = (group, key, label, p, bookOdds) => {
    if (!(p > 0.05 && p < 0.95)) return; // extreme legs filtered
    const fairOdds = Math.round((1 / p) * 100) / 100;
    groups[group].push({
      matchId: id, homeTeam: pred.home, awayTeam: pred.away,
      matchDate: pred.matchDate, competition: "PDC", sport: "darts",
      tournament: pred.tournament, stage: pred.stage,
      market: label, marketKey: key, group,
      probability: Math.round(p * 1000) / 10,
      adjustedProbability: (p * 100).toFixed(1),
      impliedProbability: bookOdds ? ((1 / bookOdds) * 100).toFixed(1) : null,
      confidence: confidenceLabel(p, pred.sampleSize),
      confidenceScore: confidenceScore(p, pred.sampleSize),
      odds: bookOdds || fairOdds,
      oddsSource: bookOdds ? "bookmaker" : "model-fair",
      fairOdds,
      value: bookOdds ? Math.round((p * bookOdds - 1) * 1000) / 1000 : null,
      expectedLegs: Math.round(pred.expectedLegs * 10) / 10,
      sampleSize: pred.sampleSize, h2h: pred.h2h,
      homeForm: pred.homeForm, awayForm: pred.awayForm,
      homeElo: pred.homeElo, awayElo: pred.awayElo,
      homeRank: pred.homeRank, awayRank: pred.awayRank,
    });
  };
  const probMarginOver = (line) => pred.finals
    .filter(f => f.margin > line).reduce((s, f) => s + f.prob, 0);
  const probTotalOver = (line) => pred.finals
    .filter(f => f.totalLegs > line).reduce((s, f) => s + f.prob, 0);

  push("winner", "dt_winner_home", `Win: ${pred.home}`, pred.homeWin, bookPrices.winner_home);
  push("winner", "dt_winner_away", `Win: ${pred.away}`, 1 - pred.homeWin, bookPrices.winner_away);

  /* Leg handicap, exact from margin distribution. Margin is an
     integer and lines are x.5, so complements are exact:
     home -L  <=> margin > L      away +L <=> margin <= L
     away -L  <=> margin < -L     home +L <=> margin >= -L+0.5 */
  for (const line of [1.5, 2.5, 3.5, 4.5, 5.5]) {
    push("leg_handicap", `dt_leg_hcap_home_-${line}`,
      `Leg Handicap: ${pred.home} -${line}`, probMarginOver(line), null);
    push("leg_handicap", `dt_leg_hcap_away_+${line}`,
      `Leg Handicap: ${pred.away} +${line}`, 1 - probMarginOver(line), null);
    push("leg_handicap", `dt_leg_hcap_away_-${line}`,
      `Leg Handicap: ${pred.away} -${line}`, 1 - probMarginOver(-line), null);
    push("leg_handicap", `dt_leg_hcap_home_+${line}`,
      `Leg Handicap: ${pred.home} +${line}`, probMarginOver(-line), null);
  }

  const base = Math.floor(pred.expectedLegs) + 0.5;
  for (const offset of [-4, -2, 0, 2, 4]) {
    const line = base + offset;
    if (line < 4.5) continue;
    push("total_legs", `dt_total_legs_over_${line}`, `Over ${line} Legs`,
      probTotalOver(line), null);
    push("total_legs", `dt_total_legs_under_${line}`, `Under ${line} Legs`,
      1 - probTotalOver(line), null);
  }

  for (const g of Object.values(groups)) g.sort((a, b) => b.probability - a.probability);
  return groups;
}

/* ---------- PDC feed parsing (exported for tests) ---------- */
function normalizeName(name) {
  return String(name || "").toLowerCase().normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9 ]/g, " ")
    .replace(/\s+/g, " ").trim();
}
function namesMatch(a, b) {
  const na = normalizeName(a), nb = normalizeName(b);
  if (!na || !nb) return false;
  if (na === nb) return true;
  const last = (n) => n.split(" ").pop();
  return last(na) === last(nb) && (na[0] === nb[0]);
}
function participantName(p) {
  if (!p) return null;
  const name = [p.firstName, p.lastName].filter(Boolean).join(" ").trim();
  return name && name !== "N/A" ? name : null;
}

function parseTournament(data) {
  const attrs = data?.data?.attributes || data?.attributes || {};
  const results = [], fixtures = [], rankings = {};
  for (const stage of attrs.stages || []) {
    const numberOfSets = Number(stage.numberOfSets) || 1;
    const legsPerSet = Number(stage.numberOfLegsPerSet) || 5;
    const format = {
      setsToWin: Math.floor(numberOfSets / 2) + 1,
      legsToWin: Math.floor(legsPerSet / 2) + 1,
    };
    for (const f of stage.fixtures || []) {
      const home = participantName(f.participant1);
      const away = participantName(f.participant2);
      if (!home || !away) continue;
      for (const [p, name] of [[f.participant1, home], [f.participant2, away]])
        if (p?.ranking != null)
          rankings[normalizeName(name)] = { rank: Number(p.ranking), name };
      const date = f.startDate
        ? `${f.startDate}T${String(f.startTime || "12:00:00").slice(0, 8)}Z`
        : null;
      if (f.status === "Result" &&
          f.participant1Score != null && f.participant2Score != null &&
          f.participant1Score !== f.participant2Score) {
        results.push({ home, away, homeSets: Number(f.participant1Score),
          awaySets: Number(f.participant2Score), playedOn: date,
          tournament: attrs.name || "", stage: stage.stage?.name || "", format });
      } else if (f.status === "Fixture") {
        fixtures.push({ id: f.fixtureID || `${home}|${away}|${date}`,
          home, away, date, tournament: attrs.name || "",
          stage: stage.stage?.name || "", format,
          homeRank: f.participant1?.ranking ?? null,
          awayRank: f.participant2?.ranking ?? null });
      }
    }
  }
  return { results, fixtures, rankings, name: attrs.name || "" };
}

function selectTournaments(listData, nowMs, cap = 5) {
  const rows = (listData?.data || []).map(t => ({
    id: t.id, name: t.attributes?.name || "",
    start: t.attributes?.startDate || "", end: t.attributes?.endDate || "",
    televised: !!t.attributes?.isTelevised, ranked: !!t.attributes?.isRanked,
  })).filter(t => t.id && t.start && t.end);
  const from = nowMs - 45 * 86400000, to = nowMs + 21 * 86400000;
  return rows
    .filter(t => new Date(t.end).getTime() >= from &&
                 new Date(t.start).getTime() <= to)
    .sort((a, b) => (b.televised - a.televised) || (b.ranked - a.ranked) ||
                    ((new Date(b.end) >= nowMs) - (new Date(a.end) >= nowMs)) ||
                    String(b.start).localeCompare(String(a.start)))
    .slice(0, cap);
}

function parseBookmakerOdds(data) {
  if (!Array.isArray(data)) return [];
  return data.map(game => {
    const prices = {};
    for (const bookmaker of game.bookmakers || [])
      for (const market of bookmaker.markets || []) {
        if (market.key !== "h2h") continue;
        for (const o of market.outcomes || []) {
          if (!(o.price > 1)) continue;
          const key = namesMatch(o.name, game.home_team) ? "winner_home"
            : namesMatch(o.name, game.away_team) ? "winner_away" : null;
          if (key && (!prices[key] || o.price > prices[key])) prices[key] = o.price;
        }
      }
    return { homeTeam: game.home_team, awayTeam: game.away_team,
             commenceTime: game.commence_time, prices };
  });
}

function unavailableMarkets() {
  return {
    total_180s: "Unavailable — no real 180s data on the free plan. Never invented.",
    first_leg_checkout: "Unavailable — no real 1st-leg checkout data on the free plan. Never invented.",
  };
}
function emptyPicks(extra = {}) {
  return { winner: [], leg_handicap: [], total_legs: [],
           source: "elo", unavailable: true,
           unavailableMarkets: unavailableMarkets(), ...extra };
}

function buildPicks(data, oddsByMatch, nowMs) {
  const { results, fixtures, rankings } = data;
  const upcoming = fixtures
    .filter(f => !f.date || new Date(f.date).getTime() >= nowMs - 3 * 3600 * 1000)
    .sort((a, b) => String(a.date || "").localeCompare(String(b.date || "")));
  if (!upcoming.length || results.length < MIN_RESULTS) return null;
  const groups = { winner: [], leg_handicap: [], total_legs: [] };
  let used = 0;
  for (const f of upcoming.slice(0, 24)) {
    const pred = predictMatch(f.home, f.away, results,
      { matchDate: f.date, tournament: f.tournament, stage: f.stage,
        format: f.format, rankings, homeRank: f.homeRank, awayRank: f.awayRank });
    const known = (played, rank) => played >= 1 || rank != null;
    if (!known(pred.homePlayed, pred.homeRank) && !known(pred.awayPlayed, pred.awayRank))
      continue;
    const oddsEntry = (oddsByMatch || []).find(o =>
      (namesMatch(o.homeTeam, f.home) && namesMatch(o.awayTeam, f.away)) ||
      (namesMatch(o.homeTeam, f.away) && namesMatch(o.awayTeam, f.home)));
    let prices = oddsEntry?.prices || {};
    if (oddsEntry && namesMatch(oddsEntry.homeTeam, f.away))
      prices = { winner_home: prices.winner_away, winner_away: prices.winner_home };
    const picks = predictionToPicks(pred, prices, f.id);
    for (const g of Object.keys(groups)) groups[g].push(...picks[g]);
    used += 1;
  }
  if (!used) return null;
  for (const g of Object.values(groups)) g.sort((a, b) => b.probability - a.probability);
  return { ...groups, source: "elo", sampleSize: results.length,
           fixtures: used, unavailableMarkets: unavailableMarkets() };
}

/* ---------- Data fetching (cached, freemium) ---------- */
async function defaultFetchData(nowMs = Date.now()) {
  let ids = String(process.env.PDC_TOURNAMENT_IDS || "")
    .split(",").map(s => s.trim()).filter(Boolean);
  if (!ids.length) {
    // List endpoint is paginated oldest-first; the date filter is
    // what makes the recent/upcoming window reachable in one call.
    const iso = (ms) => new Date(ms).toISOString().slice(0, 10);
    const list = await axios.get(PDC_BASE, { timeout: 30000, params: {
      filter: `startDate:gte:${iso(nowMs - 45 * 86400000)},endDate:lte:${iso(nowMs + 21 * 86400000)}`,
    } });
    ids = selectTournaments(list.data, nowMs).map(t => t.id);
  }
  const results = [], fixtures = [], rankings = {}, seen = new Set();
  for (const id of ids.slice(0, 5)) {
    try {
      const res = await axios.get(`${PDC_BASE}/${id}`, { timeout: 30000 });
      const parsed = parseTournament(res.data);
      Object.assign(rankings, parsed.rankings);
      for (const r of parsed.results) {
        const k = `r|${r.home}|${r.away}|${r.playedOn}|${r.homeSets}-${r.awaySets}`;
        if (!seen.has(k)) { seen.add(k); results.push(r); }
      }
      for (const f of parsed.fixtures) {
        const k = `f|${f.id}`;
        if (!seen.has(k)) { seen.add(k); fixtures.push(f); }
      }
    } catch { /* one tournament failing never kills the rest */ }
  }
  return { results, fixtures, rankings };
}

async function defaultFetchOdds() {
  const apiKey = process.env.ODDS_API_KEY;
  if (!apiKey) return [];
  const list = await axios.get(`${ODDS_BASE}/`, { timeout: 15000, params: { apiKey } });
  const keys = (Array.isArray(list.data) ? list.data : [])
    .filter(s => s.active && String(s.key).startsWith("darts"))
    .slice(0, 2).map(s => s.key);
  const out = [];
  for (const key of keys) {
    try {
      const res = await axios.get(`${ODDS_BASE}/${key}/odds`, {
        timeout: 15000,
        params: { apiKey, regions: "eu", markets: "h2h", oddsFormat: "decimal" },
      });
      out.push(...parseBookmakerOdds(res.data));
    } catch { /* one key failing never kills the rest */ }
  }
  return out;
}

const refreshInFlight = new Map();
async function refreshPicks(deps) {
  if (refreshInFlight.has("pdc")) return refreshInFlight.get("pdc");
  const task = (async () => {
    const data = await deps.fetchData(deps.now());
    if (!data || !data.results?.length) throw new Error("no darts data");
    await deps.cache.set("pdc-darts-data", data, RAW_TTL_MS);
    let odds = [];
    const oddsEntry = await deps.cache.get("pdc-darts-odds");
    if (oddsEntry && !oddsEntry.stale) odds = oddsEntry.data;
    else {
      try {
        odds = await deps.fetchOdds();
        if (odds.length) await deps.cache.set("pdc-darts-odds", odds, RAW_TTL_MS);
        else if (oddsEntry) odds = oddsEntry.data;
      } catch { odds = oddsEntry ? oddsEntry.data : []; }
    }
    const out = buildPicks(data, odds, deps.now());
    if (!out) return null;
    await deps.cache.set("pdc-darts-picks", out, PICKS_TTL_MS);
    return out;
  })();
  refreshInFlight.set("pdc", task);
  task.then(() => refreshInFlight.delete("pdc"), () => refreshInFlight.delete("pdc"));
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

async function getDartsTopPicks(competition = "PDC", deps = {}) {
  const d = {
    cache: deps.cache || persistentCache,
    fetchData: deps.fetchData || defaultFetchData,
    fetchOdds: deps.fetchOdds || defaultFetchOdds,
    now: deps.now || (() => Date.now()),
  };
  competition = String(competition || "PDC").toUpperCase();
  if (!SUPPORTED_COMPETITIONS.includes(competition)) {
    return emptyPicks({ competition,
      reason: `${competition} is not covered. Darts is PDC only.` });
  }
  const entry = await d.cache.get("pdc-darts-picks");
  if (entry && !entry.stale) return withCacheMeta(entry.data, entry, null);
  if (entry && entry.ageMs <= STALE_WHILE_REVALIDATE_MS) {
    refreshPicks(d).catch(() => {});
    return withCacheMeta(entry.data, entry, null);
  }
  try {
    const fresh = await refreshPicks(d);
    if (fresh) return withCacheMeta(fresh, { stale: false, ageMs: 0, source: "live", storedAt: d.now() }, null);
    if (entry && entry.ageMs <= MAX_STALE_MS) return withCacheMeta(entry.data, entry, "no-upcoming-fixtures");
    return emptyPicks({ competition,
      reason: "No upcoming PDC matches with enough data right now." });
  } catch (e) {
    if (entry && entry.ageMs <= MAX_STALE_MS)
      return withCacheMeta(entry.data, entry, "upstream-error");
    const raw = await d.cache.get("pdc-darts-data");
    if (raw && raw.ageMs <= MAX_STALE_MS) {
      const rebuilt = buildPicks(raw.data, [], d.now());
      if (rebuilt) return withCacheMeta(rebuilt, raw, "upstream-error");
    }
    return emptyPicks({ competition,
      reason: "Darts data temporarily unavailable. Nothing invented." });
  }
}

module.exports = {
  getDartsTopPicks, predictMatch, predictionToPicks, buildForm,
  headToHead, legWinProbability, setOutcomes, matchDistribution,
  rankingPriorElo, parseTournament, selectTournaments,
  parseBookmakerOdds, buildPicks, confidenceScore, SUPPORTED_COMPETITIONS,
};
