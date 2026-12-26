"use strict";
/* Real tennis engine — ATP + WTA singles.
   Model: player Elo from recent real results (recency-weighted,
   seeded by an ESPN ranking-points prior) + head-to-head + form
   -> per-set win probability -> exact best-of-3 / best-of-5
   set distributions for winner / set handicap / sets total /
   first set, and a Normal approximation for total games.
   Data (freemium, no new key): ESPN public scoreboards
   (site.api.espn.com .../tennis/{atp,wta}/scoreboard?dates=YYYYMM,
   prev/current/next month, cached 12h in the persistent cache)
   + ESPN rankings. The Odds API (existing ODDS_API_KEY) only for
   real bookmaker prices/value on currently-listed tennis
   tournaments (discovered, capped, cached 12h) — never as the
   probability itself. No random odds/confidence, no market echo:
   thin data = unavailable, labelled, never invented. */
const axios = require("axios");
const { persistentCache } = require("../services/persistentCache");

const SUPPORTED_COMPETITIONS = ["ATP", "WTA"];
const ESPN_BASE = process.env.ESPN_TENNIS_BASE ||
  "https://site.api.espn.com/apis/site/v2/sports/tennis";
const ODDS_BASE = "https://api.the-odds-api.com/v4/sports";
const PICKS_TTL_MS = 6 * 3600 * 1000;
const RAW_TTL_MS = 12 * 3600 * 1000;
const MAX_STALE_MS = 7 * 24 * 3600 * 1000;
const STALE_WHILE_REVALIDATE_MS = 24 * 3600 * 1000;
const MIN_RESULTS = 20;

/* ---------- Normal distribution (total games approx) ---------- */
function erf(x) {
  const s = x < 0 ? -1 : 1; x = Math.abs(x);
  const t = 1 / (1 + 0.3275911 * x);
  const y = 1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-x * x);
  return s * y;
}
function normCdf(x) { return 0.5 * (1 + erf(x / Math.SQRT2)); }
function probOver(mu, sd, line) { return 1 - normCdf((line - mu) / sd); }

/* ---------- Elo / form ---------- */
/* Ranking-points prior: ~1000 pts = 1500 Elo, log-scaled, clamped.
   A prior only — real results move it from there. */
function rankingPriorElo(points) {
  if (!(points > 0)) return 1500;
  return Math.max(1350, Math.min(1900, 1500 + 180 * Math.log10(points / 1000)));
}

function recencyWeight(playedOn, today) {
  if (!playedOn) return 0.7;
  const ageDays = Math.max(0, (today - new Date(playedOn)) / 86400000);
  if (!Number.isFinite(ageDays)) return 0.7;
  return Math.pow(0.5, ageDays / 90);
}

/* results: [{home, away, homeSets, awaySets, homeGames, awayGames, playedOn}]
   rankings: { normalizedName: {rank, points, name} } */
function buildForm(results, rankings = {}, today = new Date()) {
  const forms = new Map();
  const get = (player) => {
    if (!forms.has(player)) {
      const r = rankings[normalizeName(player)];
      forms.set(player, {
        player, played: 0, wins: 0, losses: 0, setsWon: 0, setsLost: 0,
        elo: rankingPriorElo(r?.points), rank: r?.rank ?? null,
        points: r?.points ?? null, lastResults: [],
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
    // K scaled by set margin (straight sets moves Elo more), recency-weighted.
    const k = 32 * (0.75 + 0.25 * Math.abs(r.homeSets - r.awaySets)) * w;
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
           elo: rankingPriorElo(r?.points), rank: r?.rank ?? null,
           points: r?.points ?? null, formString: "no recent data" };
}

/* Per-set win probability for home, from Elo gap shrunk by sample
   size, nudged by head-to-head when they have actually met. */
function setWinProbability(homeForm, awayForm, h2h) {
  const sample = Math.min(homeForm.played || 0, awayForm.played || 0);
  const shrink = 0.45 + 0.55 * (sample / (sample + 6));
  let p = 1 / (1 + Math.pow(10, -((homeForm.elo - awayForm.elo) * shrink) / 400));
  if (h2h && h2h.meetings >= 2) {
    const h2hRate = (h2h.homeWins + 1) / (h2h.meetings + 2); // Laplace-smoothed
    p = 0.85 * p + 0.15 * h2hRate;
  }
  return Math.max(0.08, Math.min(0.92, p));
}

/* Exact set-score distribution. bestOf 3 or 5.
   Returns { homeWin, homeStraight, awayStraight, decider, expectedSets } */
function setDistribution(p, bestOf = 3) {
  const q = 1 - p;
  if (bestOf >= 5) {
    const homeWin = p ** 3 * (1 + 3 * q + 6 * q ** 2);
    const homeStraight = p ** 3, awayStraight = q ** 3;
    const decider = 20 * p ** 2 * q ** 2 * (p + q) - 10 * p ** 3 * q ** 2 - 10 * p ** 2 * q ** 3;
    // P(reach 5th set) = C(4,2) p^2 q^2
    const reach5 = 6 * p ** 2 * q ** 2;
    const reach4 = 1 - homeStraight - awayStraight;
    return { homeWin, homeStraight, awayStraight, decider: reach5,
             expectedSets: 3 + reach4 + reach5 };
  }
  const homeWin = p ** 2 * (3 - 2 * p);
  return { homeWin, homeStraight: p ** 2, awayStraight: q ** 2,
           decider: 2 * p * q, expectedSets: 2 + 2 * p * q };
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
  const h2h = headToHead(results, home, away);
  const bestOf = opts.bestOf >= 5 ? 5 : 3;
  const pSet = setWinProbability(homeForm, awayForm, h2h);
  const dist = setDistribution(pSet, bestOf);
  // Closer matches run longer: games/set ~9.8 even, ~8.6 one-sided.
  const gamesPerSet = 9.8 - 1.2 * Math.abs(2 * pSet - 1);
  const expectedGames = dist.expectedSets * gamesPerSet;
  const gamesSd = Math.sqrt(dist.expectedSets) * 2.7;
  const expectedGameMargin = dist.expectedSets * (2 * pSet - 1) * 3.1;
  return {
    home, away, tour: opts.tour || "ATP", matchDate: opts.matchDate || "",
    tournament: opts.tournament || "", bestOf, pSet, ...dist,
    expectedGames, gamesSd, expectedGameMargin,
    sampleSize: (homeForm.played || 0) + (awayForm.played || 0),
    minSample: Math.min(homeForm.played || 0, awayForm.played || 0),
    h2h, homeForm: homeForm.formString, awayForm: awayForm.formString,
    homeElo: Math.round(homeForm.elo), awayElo: Math.round(awayForm.elo),
    homeRank: homeForm.rank, awayRank: awayForm.rank,
    homePlayed: homeForm.played || 0, awayPlayed: awayForm.played || 0,
  };
}

/* bookPrices: { winner_home, winner_away,
     gameHandicap: [{team:'home'|'away', point, price}],
     totalGames: [{side:'over'|'under', point, price}] } real prices only. */
function predictionToPicks(pred, bookPrices = {}, matchId = null) {
  const groups = { winner: [], set_handicap: [], total_games: [], sets: [], first_set: [] };
  const id = matchId || `${pred.home}|${pred.away}|${pred.matchDate}`;
  const push = (group, key, label, p, bookOdds) => {
    if (!(p > 0.02 && p < 0.99)) return;
    const fairOdds = Math.round((1 / p) * 100) / 100;
    groups[group].push({
      matchId: id, homeTeam: pred.home, awayTeam: pred.away,
      matchDate: pred.matchDate, competition: pred.tour, sport: "tennis",
      tournament: pred.tournament, bestOf: pred.bestOf,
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
      expectedGames: Math.round(pred.expectedGames * 10) / 10,
      expectedSets: Math.round(pred.expectedSets * 100) / 100,
      sampleSize: pred.sampleSize, h2h: pred.h2h,
      homeForm: pred.homeForm, awayForm: pred.awayForm,
      homeElo: pred.homeElo, awayElo: pred.awayElo,
      homeRank: pred.homeRank, awayRank: pred.awayRank,
    });
  };
  const p = pred.pSet, q = 1 - p;

  // Winner (exact set distribution)
  push("winner", "tn_winner_home", `Win: ${pred.home}`, pred.homeWin, bookPrices.winner_home);
  push("winner", "tn_winner_away", `Win: ${pred.away}`, 1 - pred.homeWin, bookPrices.winner_away);

  // Set handicap ±1.5: -1.5 = win in straight sets (BO3) /
  // win by 2+ sets (BO5 approx via straight + 3-1); +1.5 = win a set or the match.
  const homeMinus = pred.bestOf >= 5
    ? pred.homeStraight + 3 * p ** 3 * q : pred.homeStraight;
  const awayMinus = pred.bestOf >= 5
    ? pred.awayStraight + 3 * q ** 3 * p : pred.awayStraight;
  push("set_handicap", "tn_set_hcap_home_-1.5", `Set Handicap: ${pred.home} -1.5`, homeMinus, null);
  push("set_handicap", "tn_set_hcap_away_-1.5", `Set Handicap: ${pred.away} -1.5`, awayMinus, null);
  push("set_handicap", "tn_set_hcap_home_+1.5", `Set Handicap: ${pred.home} +1.5`, 1 - awayMinus, null);
  push("set_handicap", "tn_set_hcap_away_+1.5", `Set Handicap: ${pred.away} +1.5`, 1 - homeMinus, null);
  // Real bookmaker game-handicap prices, priced off expected game margin.
  for (const s of bookPrices.gameHandicap || []) {
    const isHome = s.team === "home";
    const mu = isHome ? pred.expectedGameMargin : -pred.expectedGameMargin;
    const sd = pred.bestOf >= 5 ? 6.2 : 4.6;
    push("set_handicap", `tn_game_hcap_${s.team}_${s.point}`,
      `Game Handicap: ${isHome ? pred.home : pred.away} ${s.point > 0 ? "+" : ""}${s.point}`,
      probOver(mu, sd, -s.point), s.price);
  }

  // Total games: model lines around expectation + bookmaker line.
  const base = Math.floor(pred.expectedGames) + 0.5;
  const lines = new Set([-4, -2, 0, 2, 4].map(o => base + o));
  for (const t of bookPrices.totalGames || []) lines.add(t.point);
  for (const line of [...lines].sort((a, b) => a - b)) {
    if (line < 12) continue;
    const over = (bookPrices.totalGames || []).find(t => t.side === "over" && t.point === line);
    const under = (bookPrices.totalGames || []).find(t => t.side === "under" && t.point === line);
    push("total_games", `tn_total_games_over_${line}`, `Over ${line} Games`,
      probOver(pred.expectedGames, pred.gamesSd, line), over?.price);
    push("total_games", `tn_total_games_under_${line}`, `Under ${line} Games`,
      1 - probOver(pred.expectedGames, pred.gamesSd, line), under?.price);
  }

  // Sets total: decider probability is exact.
  const setsLine = pred.bestOf >= 5 ? 3.5 : 2.5;
  push("sets", `tn_sets_over_${setsLine}`, `Over ${setsLine} Sets`, pred.decider, null);
  push("sets", `tn_sets_under_${setsLine}`, `Under ${setsLine} Sets`, 1 - pred.decider, null);
  if (pred.bestOf >= 5) {
    const reach4 = 1 - pred.homeStraight - pred.awayStraight;
    push("sets", "tn_sets_over_4.5", "Over 4.5 Sets", pred.decider, null);
    push("sets", "tn_sets_under_4.5", "Under 4.5 Sets", 1 - pred.decider, null);
    push("sets", "tn_sets_over_3.5b", "Match Goes 4+ Sets", reach4, null);
  }

  // First set winner = per-set probability.
  push("first_set", "tn_first_set_home", `1st Set: ${pred.home}`, p, null);
  push("first_set", "tn_first_set_away", `1st Set: ${pred.away}`, q, null);

  for (const g of Object.values(groups)) g.sort((a, b) => b.probability - a.probability);
  return groups;
}

/* ---------- ESPN parsing (exported for tests) ---------- */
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

/* ESPN tennis scoreboard: events[] (tournaments) -> groupings[]
   (singles/doubles) -> competitions[] (matches). Singles only. */
function parseScoreboard(data) {
  const results = [], fixtures = [];
  for (const ev of data?.events || []) {
    for (const grouping of ev.groupings || []) {
      const slug = grouping.grouping?.slug || "";
      if (!/singles/.test(slug)) continue;
      for (const comp of grouping.competitions || []) {
        const homeC = comp.competitors?.find(c => c.homeAway === "home");
        const awayC = comp.competitors?.find(c => c.homeAway === "away");
        const home = homeC?.athlete?.displayName, away = awayC?.athlete?.displayName;
        if (!home || !away || home === "TBD" || away === "TBD") continue;
        const date = comp.date || comp.startDate || null;
        const bestOf = Number(comp.format?.regulation?.periods) >= 5 ? 5 : 3;
        const completed = comp.status?.type?.completed === true;
        const setsOf = (c) => (c.linescores || []).filter(s => s.winner).length;
        const gamesOf = (c) => (c.linescores || [])
          .reduce((sum, s) => sum + (Number(s.value) || 0), 0);
        if (completed && (homeC.winner || awayC.winner)) {
          const homeSets = setsOf(homeC), awaySets = setsOf(awayC);
          if (homeSets === awaySets) continue; // walkover/retirement noise
          results.push({ home, away, homeSets, awaySets,
            homeGames: gamesOf(homeC), awayGames: gamesOf(awayC),
            playedOn: date, tournament: ev.name || "", bestOf });
        } else if (!completed && comp.status?.type?.state === "pre") {
          fixtures.push({ id: comp.id || `${home}|${away}|${date}`,
            home, away, date, timeValid: comp.timeValid !== false,
            tournament: ev.name || "", bestOf });
        }
      }
    }
  }
  return { results, fixtures };
}

function parseRankings(data) {
  const out = {};
  for (const ranking of data?.rankings || [])
    for (const r of ranking.ranks || []) {
      const name = r.athlete?.displayName;
      if (!name) continue;
      out[normalizeName(name)] = { rank: r.current ?? null,
        points: Number(r.points) || null, name };
    }
  return out;
}

/* Best real bookmaker prices per match. Prices only.
   Tennis spreads = game handicap, totals = total games. */
function parseBookmakerOdds(data) {
  if (!Array.isArray(data)) return [];
  return data.map(game => {
    const prices = { gameHandicap: [], totalGames: [] };
    const bestHcap = new Map(), bestTotals = new Map();
    for (const bookmaker of game.bookmakers || []) {
      for (const market of bookmaker.markets || []) {
        for (const o of market.outcomes || []) {
          if (!(o.price > 1)) continue;
          if (market.key === "h2h") {
            const key = namesMatch(o.name, game.home_team) ? "winner_home"
              : namesMatch(o.name, game.away_team) ? "winner_away" : null;
            if (key && (!prices[key] || o.price > prices[key])) prices[key] = o.price;
          } else if (market.key === "spreads" && o.point != null) {
            const team = namesMatch(o.name, game.home_team) ? "home"
              : namesMatch(o.name, game.away_team) ? "away" : null;
            if (!team) continue;
            const k = `${team}|${o.point}`;
            if (!bestHcap.has(k) || o.price > bestHcap.get(k).price)
              bestHcap.set(k, { team, point: o.point, price: o.price });
          } else if (market.key === "totals" && o.point != null) {
            const side = o.name === "Over" ? "over" : o.name === "Under" ? "under" : null;
            if (!side) continue;
            const k = `${side}|${o.point}`;
            if (!bestTotals.has(k) || o.price > bestTotals.get(k).price)
              bestTotals.set(k, { side, point: o.point, price: o.price });
          }
        }
      }
    }
    prices.gameHandicap = [...bestHcap.values()];
    prices.totalGames = [...bestTotals.values()];
    return { homeTeam: game.home_team, awayTeam: game.away_team,
             commenceTime: game.commence_time, prices };
  });
}

function unavailableMarkets() {
  return {
    aces: "Unavailable — no real ace/double-fault data on the free plan. Never invented.",
  };
}
function emptyPicks(extra = {}) {
  return { winner: [], set_handicap: [], total_games: [], sets: [], first_set: [],
           source: "elo", unavailable: true,
           unavailableMarkets: unavailableMarkets(), ...extra };
}

function buildPicks(data, oddsByMatch, nowMs, tour = "ATP") {
  const { results, fixtures, rankings } = data;
  const upcoming = fixtures
    .filter(f => !f.date || new Date(f.date).getTime() >= nowMs - 3 * 3600 * 1000)
    .sort((a, b) => String(a.date || "").localeCompare(String(b.date || "")));
  if (!upcoming.length || results.length < MIN_RESULTS) return null;
  const groups = { winner: [], set_handicap: [], total_games: [], sets: [], first_set: [] };
  let used = 0;
  for (const f of upcoming.slice(0, 20)) {
    const pred = predictMatch(f.home, f.away, results,
      { matchDate: f.date, tour, tournament: f.tournament, bestOf: f.bestOf, rankings });
    // Thin data on BOTH players (no results, no ranking) = no pick.
    const known = (played, rank) => played >= 2 || rank != null;
    if (!known(pred.homePlayed, pred.homeRank) && !known(pred.awayPlayed, pred.awayRank))
      continue;
    const oddsEntry = (oddsByMatch || []).find(o =>
      namesMatch(o.homeTeam, f.home) && namesMatch(o.awayTeam, f.away));
    const picks = predictionToPicks(pred, oddsEntry?.prices || {}, f.id);
    for (const g of Object.keys(groups)) groups[g].push(...picks[g]);
    used += 1;
  }
  if (!used) return null;
  for (const g of Object.values(groups)) g.sort((a, b) => b.probability - a.probability);
  return { ...groups, source: "elo", sampleSize: results.length,
           fixtures: used, unavailableMarkets: unavailableMarkets() };
}

/* ---------- Data fetching (cached, freemium) ---------- */
const yyyymm = (d) => `${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
async function defaultFetchData(tour = "ATP") {
  const slug = tour.toLowerCase();
  const now = new Date();
  const months = [-1, 0, 1].map(offset =>
    yyyymm(new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + offset, 1))));
  const results = [], fixtures = [], seen = new Set();
  for (const month of months) {
    const res = await axios.get(`${ESPN_BASE}/${slug}/scoreboard`,
      { timeout: 20000, params: { dates: month } });
    const parsed = parseScoreboard(res.data);
    for (const r of parsed.results) {
      const k = `${r.home}|${r.away}|${r.playedOn}`;
      if (!seen.has(k)) { seen.add(k); results.push(r); }
    }
    for (const f of parsed.fixtures) {
      const k = `f|${f.id}`;
      if (!seen.has(k)) { seen.add(k); fixtures.push(f); }
    }
  }
  let rankings = {};
  try {
    const res = await axios.get(`${ESPN_BASE}/${slug}/rankings`, { timeout: 20000 });
    rankings = parseRankings(res.data);
  } catch { /* rankings are a prior only; results still stand */ }
  return { results, fixtures, rankings };
}

/* Odds API tennis keys are per-tournament; discover active ones for
   the tour (sports list is quota-free), cap at 2 to protect credits. */
async function defaultFetchOdds(tour = "ATP") {
  const apiKey = process.env.ODDS_API_KEY;
  if (!apiKey) return [];
  const prefix = `tennis_${tour.toLowerCase()}_`;
  const list = await axios.get(`${ODDS_BASE}/`, { timeout: 15000, params: { apiKey } });
  const keys = (Array.isArray(list.data) ? list.data : [])
    .filter(s => s.active && String(s.key).startsWith(prefix))
    .slice(0, 2).map(s => s.key);
  const out = [];
  for (const key of keys) {
    try {
      const res = await axios.get(`${ODDS_BASE}/${key}/odds`, {
        timeout: 15000,
        params: { apiKey, regions: "eu", markets: "h2h,spreads,totals", oddsFormat: "decimal" },
      });
      out.push(...parseBookmakerOdds(res.data));
    } catch { /* one tournament failing never kills the rest */ }
  }
  return out;
}

const refreshInFlight = new Map();
async function refreshPicks(tour, deps) {
  if (refreshInFlight.has(tour)) return refreshInFlight.get(tour);
  const slug = tour.toLowerCase();
  const task = (async () => {
    const data = await deps.fetchData(tour);
    if (!data || !data.results?.length) throw new Error("no tennis data");
    await deps.cache.set(`${slug}-tennis-data`, data, RAW_TTL_MS);
    let odds = [];
    const oddsEntry = await deps.cache.get(`${slug}-tennis-odds`);
    if (oddsEntry && !oddsEntry.stale) odds = oddsEntry.data;
    else {
      try {
        odds = await deps.fetchOdds(tour);
        if (odds.length) await deps.cache.set(`${slug}-tennis-odds`, odds, RAW_TTL_MS);
        else if (oddsEntry) odds = oddsEntry.data;
      } catch { odds = oddsEntry ? oddsEntry.data : []; }
    }
    const out = buildPicks(data, odds, deps.now(), tour);
    if (!out) return null;
    await deps.cache.set(`${slug}-tennis-picks`, out, PICKS_TTL_MS);
    return out;
  })();
  refreshInFlight.set(tour, task);
  task.then(() => refreshInFlight.delete(tour), () => refreshInFlight.delete(tour));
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

/* deps injectable for tests: { cache, fetchData, fetchOdds, now } */
async function getTennisTopPicks(competition = "ATP", deps = {}) {
  const d = {
    cache: deps.cache || persistentCache,
    fetchData: deps.fetchData || defaultFetchData,
    fetchOdds: deps.fetchOdds || defaultFetchOdds,
    now: deps.now || (() => Date.now()),
  };
  competition = String(competition || "ATP").toUpperCase();
  if (!SUPPORTED_COMPETITIONS.includes(competition)) {
    return emptyPicks({ competition,
      reason: `${competition} is not covered. Tennis is ATP + WTA singles only.` });
  }
  const slug = competition.toLowerCase();
  const entry = await d.cache.get(`${slug}-tennis-picks`);
  if (entry && !entry.stale) return withCacheMeta(entry.data, entry, null);
  if (entry && entry.ageMs <= STALE_WHILE_REVALIDATE_MS) {
    refreshPicks(competition, d).catch(() => {});
    return withCacheMeta(entry.data, entry, null);
  }
  try {
    const fresh = await refreshPicks(competition, d);
    if (fresh) return withCacheMeta(fresh, { stale: false, ageMs: 0, source: "live", storedAt: d.now() }, null);
    if (entry && entry.ageMs <= MAX_STALE_MS) return withCacheMeta(entry.data, entry, "no-upcoming-fixtures");
    return emptyPicks({ competition,
      reason: `No upcoming ${competition} singles matches with enough data right now.` });
  } catch (e) {
    if (entry && entry.ageMs <= MAX_STALE_MS)
      return withCacheMeta(entry.data, entry, "upstream-error");
    const raw = await d.cache.get(`${slug}-tennis-data`);
    if (raw && raw.ageMs <= MAX_STALE_MS) {
      const rebuilt = buildPicks(raw.data, [], d.now(), competition);
      if (rebuilt) return withCacheMeta(rebuilt, raw, "upstream-error");
    }
    return emptyPicks({ competition,
      reason: "Tennis data temporarily unavailable. Nothing invented." });
  }
}

module.exports = {
  getTennisTopPicks, predictMatch, predictionToPicks, buildForm,
  headToHead, setWinProbability, setDistribution, rankingPriorElo,
  parseScoreboard, parseRankings, parseBookmakerOdds, buildPicks,
  confidenceScore, SUPPORTED_COMPETITIONS,
};
