"use strict";
/* Real NFL engine — replaces the old market-echo + cosmetic-boost
   engine (implied probability dressed up as a model).
   Model: recency-weighted points for/against, margin-of-victory
   Elo, head-to-head, rest days (short week / bye) and home field
   -> expected margin + expected total -> Normal distributions for
   winner / spread / game & team totals. 1st-half and quarter
   markets are DERIVED from the same margin/total (labelled
   derived in the UI), never invented player data. Ties (~0.3% of
   regular-season games) are not priced as a separate outcome.
   Data (freemium): ESPN public NFL scoreboard (no key, cached
   12h in the persistent cache) for results + fixtures, including
   quarter linescores so 1H/quarter picks can be graded honestly;
   The Odds API (existing ODDS_API_KEY, regions=us,
   h2h/spreads/totals, cached 12h) only for real bookmaker prices
   / value — never as the probability itself. No random
   odds/confidence, no market echo, no player props (unavailable
   on free data, labelled). */
const axios = require("axios");
const { persistentCache } = require("../services/persistentCache");
const { parseBookmakerOdds } = require("./basketballEngine");

const SUPPORTED_COMPETITIONS = ["NFL"];
const SCOREBOARD_URL = process.env.ESPN_NFL_URL ||
  "https://site.api.espn.com/apis/site/v2/sports/football/nfl/scoreboard";
const ODDS_BASE = "https://api.the-odds-api.com/v4/sports";
/* NFL calibration from the league's real scoring level (~22.5
   pts/team, margin SD ~13.5, total SD ~10). */
const CONFIG = {
  label: "NFL", oddsKey: "americanfootball_nfl", homeField: 1.8,
  marginSd: 13.5, totalSd: 10, minTotal: 28, maxTotal: 68,
  maxMargin: 24, minResults: 32,
  h1MarginSd: 9, h1TotalSd: 7, qMarginSd: 6.5, qTotalSd: 5.5,
  totalOffsets: [-7, -3, 0, 3, 7], teamOffsets: [-7, -3, 0, 3, 7],
  spreadOffsets: [-7, -3, 0, 3, 7],
};
const PICKS_TTL_MS = 6 * 3600 * 1000;
const RAW_TTL_MS = 12 * 3600 * 1000;
const MAX_STALE_MS = 7 * 24 * 3600 * 1000;
const STALE_WHILE_REVALIDATE_MS = 24 * 3600 * 1000;
const H1_TOTAL_SHARE = 0.49, H1_MARGIN_SHARE = 0.5;
const Q_TOTAL_SHARE = 0.245, Q_MARGIN_SHARE = 0.25;

/* ---------- Normal distribution ---------- */
function erf(x) {
  const s = x < 0 ? -1 : 1; x = Math.abs(x);
  const t = 1 / (1 + 0.3275911 * x);
  const y = 1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-x * x);
  return s * y;
}
function normCdf(x) { return 0.5 * (1 + erf(x / Math.SQRT2)); }
function probOver(mu, sd, line) { return 1 - normCdf((line - mu) / sd); }

/* ---------- Form / scoring / Elo ---------- */
function recencyWeight(playedOn, today) {
  if (!playedOn) return 0.7;
  const ageDays = Math.max(0, (today - new Date(playedOn)) / 86400000);
  if (!Number.isFinite(ageDays)) return 0.7;
  return Math.pow(0.5, ageDays / 60); // 17-game season: slower decay
}

function buildForm(results, today = new Date()) {
  const forms = new Map();
  const get = (team) => {
    if (!forms.has(team)) forms.set(team, {
      team, played: 0, wins: 0, losses: 0, ptsFor: 0, ptsAgainst: 0,
      weight: 0, elo: 1500, lastResults: [], lastPlayedOn: null,
    });
    return forms.get(team);
  };
  const sorted = [...results].sort((a, b) =>
    String(a.playedOn || "").localeCompare(String(b.playedOn || "")));
  for (const r of sorted) {
    const home = get(r.home), away = get(r.away);
    const w = recencyWeight(r.playedOn, today);
    for (const [t, pf, pa] of [[home, r.homeScore, r.awayScore], [away, r.awayScore, r.homeScore]]) {
      t.played += 1; t.ptsFor += pf * w; t.ptsAgainst += pa * w; t.weight += w;
      if (pf > pa) t.wins += 1; else if (pf < pa) t.losses += 1;
      t.lastResults.push(pf > pa ? "W" : pf < pa ? "L" : "T");
      if (r.playedOn && (!t.lastPlayedOn || r.playedOn > t.lastPlayedOn)) t.lastPlayedOn = r.playedOn;
    }
    // Home field ~48 Elo points; margin-of-victory K, capped blowouts.
    const expectedHome = 1 / (1 + Math.pow(10, -(home.elo + 48 - away.elo) / 400));
    const actualHome = r.homeScore > r.awayScore ? 1 : r.homeScore < r.awayScore ? 0 : 0.5;
    const mov = Math.min(Math.abs(r.homeScore - r.awayScore), 28);
    const k = 20 * Math.pow(Math.max(mov, 1), 0.3);
    const delta = k * (actualHome - expectedHome);
    home.elo += delta; away.elo -= delta;
  }
  let totPf = 0, totW = 0;
  for (const t of forms.values()) { totPf += t.ptsFor; totW += t.weight; }
  const leagueAvg = totW > 0 ? totPf / totW : 22.5;
  for (const t of forms.values()) {
    const priorW = 3; // shrink thin samples toward league average
    t.offence = (t.ptsFor + leagueAvg * priorW) / (t.weight + priorW);
    t.defence = (t.ptsAgainst + leagueAvg * priorW) / (t.weight + priorW);
    t.net = t.offence - t.defence;
    t.pace = (t.offence + t.defence) / 2; // scoring environment per team
    t.formString = t.lastResults.slice(-5).join("") || "no recent data";
  }
  return { forms, leagueAvg };
}

function headToHead(results, home, away) {
  const meetings = results.filter(r =>
    (r.home === home && r.away === away) || (r.home === away && r.away === home));
  const homeWins = meetings.filter(r =>
    (r.home === home && r.homeScore > r.awayScore) ||
    (r.away === home && r.awayScore > r.homeScore)).length;
  const marginFor = (r) => r.home === home ? r.homeScore - r.awayScore : r.awayScore - r.homeScore;
  return {
    meetings: meetings.length, homeWins, awayWins: meetings.length - homeWins,
    avgMargin: meetings.length ? meetings.reduce((s, r) => s + marginFor(r), 0) / meetings.length : null,
    avgTotal: meetings.length
      ? meetings.reduce((s, r) => s + r.homeScore + r.awayScore, 0) / meetings.length : null,
  };
}

function blankForm(team, leagueAvg) {
  return { team, played: 0, elo: 1500, offence: leagueAvg, defence: leagueAvg,
           net: 0, pace: leagueAvg, formString: "no recent data", lastPlayedOn: null };
}

function restDays(form, matchDate) {
  if (!form.lastPlayedOn || !matchDate) return null;
  const d = (new Date(matchDate) - new Date(form.lastPlayedOn)) / 86400000;
  return Number.isFinite(d) ? Math.max(0, Math.floor(d)) : null;
}

/* Expected margin (home - away) and expected total points. */
function expectedMarginTotal(home, away, h2h, opts = {}) {
  const cfg = opts.config || CONFIG;
  const sample = Math.min(home.played || 0, away.played || 0);
  const shrink = sample / (sample + 4); // thin data -> trust ratings less
  const netDiff = (home.net - away.net) * (0.4 + 0.6 * shrink);
  const eloMargin = ((home.elo - away.elo) / 16) * (0.4 + 0.6 * shrink);
  let margin = 0.55 * netDiff + 0.45 * eloMargin +
    (opts.neutralSite ? 0 : cfg.homeField);
  const rh = restDays(home, opts.matchDate), ra = restDays(away, opts.matchDate);
  if (rh != null && ra != null) {
    // Short week (Thu) vs bye-rested is worth about a point; cap it.
    margin += Math.max(-1, Math.min(1, (Math.min(rh, 10) - Math.min(ra, 10)) * 0.15));
  }
  let total = home.pace + away.pace;
  if (h2h && h2h.meetings >= 2) {
    if (h2h.avgMargin != null) margin = 0.88 * margin + 0.12 * h2h.avgMargin;
    if (h2h.avgTotal) total = 0.88 * total + 0.12 * h2h.avgTotal;
  }
  return {
    margin: Math.max(-cfg.maxMargin, Math.min(cfg.maxMargin, margin)),
    total: Math.max(cfg.minTotal, Math.min(cfg.maxTotal, total)),
    restHome: rh, restAway: ra,
  };
}

function confidenceScore(probability, sampleSize) {
  let score = probability;
  if (sampleSize < 8) score -= 0.12; else if (sampleSize < 16) score -= 0.05;
  let level = score >= 0.75 ? 5 : score >= 0.65 ? 4 : score >= 0.55 ? 3 : score >= 0.45 ? 2 : 1;
  if (sampleSize < 8) level = Math.min(level, 2);
  else if (sampleSize < 16) level = Math.min(level, 3);
  return level;
}
function confidenceLabel(probability, sampleSize) {
  const s = confidenceScore(probability, sampleSize);
  return s >= 5 ? "Elite" : s === 4 ? "Strong" : s === 3 ? "Medium" : "Low";
}

function predictGame(home, away, results, opts = {}) {
  const { forms, leagueAvg } = buildForm(results, opts.today || new Date());
  const homeForm = forms.get(home) || blankForm(home, leagueAvg);
  const awayForm = forms.get(away) || blankForm(away, leagueAvg);
  const h2h = headToHead(results, home, away);
  const { margin, total, restHome, restAway } =
    expectedMarginTotal(homeForm, awayForm, h2h, opts);
  const sampleSize = (homeForm.played || 0) + (awayForm.played || 0);
  return {
    home, away, league: "NFL", matchDate: opts.matchDate || "",
    neutralSite: !!opts.neutralSite,
    expectedMargin: margin, expectedTotal: total,
    expectedHomePoints: (total + margin) / 2,
    expectedAwayPoints: (total - margin) / 2,
    sampleSize, h2h, leagueAvg,
    homeForm: homeForm.formString, awayForm: awayForm.formString,
    homeElo: Math.round(homeForm.elo), awayElo: Math.round(awayForm.elo),
    homeNet: Math.round(homeForm.net * 10) / 10,
    awayNet: Math.round(awayForm.net * 10) / 10,
    restHome, restAway,
  };
}

/* Lines around an expectation, always on .5 so no pushes. */
function linesAround(expected, offsets) {
  const base = Math.floor(expected) + 0.5;
  return [...new Set(offsets.map(o => Math.round((base + o) * 2) / 2))]
    .filter(l => l > 0);
}
const fmtLine = (n) => (n > 0 ? `+${n}` : `${n}`);

/* bookPrices: { winner_home, winner_away,
     spread: [{team:'home'|'away', point, price}],
     totals: [{side:'over'|'under', point, price}] } real prices only. */
function predictionToPicks(pred, bookPrices = {}, matchId = null) {
  const groups = { winner: [], spread: [], totals: [], team_totals: [], first_half: [], quarters: [] };
  const id = matchId || `${pred.home}|${pred.away}|${pred.matchDate}`;
  const push = (group, key, label, p, bookOdds) => {
    if (!(p >= 0.05 && p <= 0.95)) return; // no trivial extreme legs
    const fairOdds = Math.round((1 / p) * 100) / 100;
    groups[group].push({
      matchId: id, homeTeam: pred.home, awayTeam: pred.away,
      matchDate: pred.matchDate, competition: "NFL", sport: "nfl",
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
      expectedHomePoints: Math.round(pred.expectedHomePoints * 10) / 10,
      expectedAwayPoints: Math.round(pred.expectedAwayPoints * 10) / 10,
      expectedMargin: Math.round(pred.expectedMargin * 10) / 10,
      expectedTotal: Math.round(pred.expectedTotal * 10) / 10,
      sampleSize: pred.sampleSize, h2h: pred.h2h,
      homeForm: pred.homeForm, awayForm: pred.awayForm,
      homeElo: pred.homeElo, awayElo: pred.awayElo,
      restHome: pred.restHome, restAway: pred.restAway,
    });
  };
  const M = pred.expectedMargin, T = pred.expectedTotal;
  const MARGIN_SD = CONFIG.marginSd, TOTAL_SD = CONFIG.totalSd;
  const teamSd = Math.sqrt((TOTAL_SD ** 2 + MARGIN_SD ** 2) / 4);

  // Winner (moneyline)
  push("winner", "nf_winner_home", `Win: ${pred.home}`, probOver(M, MARGIN_SD, 0), bookPrices.winner_home);
  push("winner", "nf_winner_away", `Win: ${pred.away}`, probOver(-M, MARGIN_SD, 0), bookPrices.winner_away);

  // Spread handicap: bookmaker lines first (real price), else model lines.
  const bookSpreads = bookPrices.spread || [];
  if (bookSpreads.length) {
    for (const s of bookSpreads) {
      const isHome = s.team === "home";
      // Home -3.5 covers when margin > 3.5; home +3.5 when margin > -3.5.
      const p = isHome ? probOver(M, MARGIN_SD, -s.point) : probOver(-M, MARGIN_SD, -s.point);
      push("spread", `nf_spread_${s.team}_${s.point}`,
        `Spread: ${isHome ? pred.home : pred.away} ${fmtLine(s.point)}`, p, s.price);
    }
  } else {
    for (const line of linesAround(Math.abs(M), CONFIG.spreadOffsets)) {
      push("spread", `nf_spread_home_-${line}`, `Spread: ${pred.home} -${line}`,
        probOver(M, MARGIN_SD, line), null);
      push("spread", `nf_spread_away_-${line}`, `Spread: ${pred.away} -${line}`,
        probOver(-M, MARGIN_SD, line), null);
      push("spread", `nf_spread_home_+${line}`, `Spread: ${pred.home} +${line}`,
        probOver(M, MARGIN_SD, -line), null);
      push("spread", `nf_spread_away_+${line}`, `Spread: ${pred.away} +${line}`,
        probOver(-M, MARGIN_SD, -line), null);
    }
  }

  // Game totals: bookmaker line (real price) + model lines.
  const bookTotals = bookPrices.totals || [];
  const totalLines = new Set(linesAround(T, CONFIG.totalOffsets));
  for (const t of bookTotals) totalLines.add(t.point);
  for (const line of [...totalLines].sort((a, b) => a - b)) {
    const over = bookTotals.find(t => t.side === "over" && t.point === line);
    const under = bookTotals.find(t => t.side === "under" && t.point === line);
    push("totals", `nf_total_over_${line}`, `Over ${line} Points`, probOver(T, TOTAL_SD, line), over?.price);
    push("totals", `nf_total_under_${line}`, `Under ${line} Points`, 1 - probOver(T, TOTAL_SD, line), under?.price);
  }

  // Team totals (model lines; no free bookmaker team-total feed wired).
  for (const [side, team, exp] of [["home", pred.home, pred.expectedHomePoints],
                                   ["away", pred.away, pred.expectedAwayPoints]]) {
    for (const line of linesAround(exp, CONFIG.teamOffsets)) {
      push("team_totals", `nf_team_total_${side}_over_${line}`,
        `${team} Over ${line} Points`, probOver(exp, teamSd, line), null);
      push("team_totals", `nf_team_total_${side}_under_${line}`,
        `${team} Under ${line} Points`, 1 - probOver(exp, teamSd, line), null);
    }
  }

  // 1st half (derived from margin/total shares, labelled in UI;
  // graded from real quarter linescores).
  const h1M = M * H1_MARGIN_SHARE, h1T = T * H1_TOTAL_SHARE;
  push("first_half", "nf_h1_winner_home", `1st Half Win: ${pred.home}`, probOver(h1M, CONFIG.h1MarginSd, 0), null);
  push("first_half", "nf_h1_winner_away", `1st Half Win: ${pred.away}`, probOver(-h1M, CONFIG.h1MarginSd, 0), null);
  for (const line of [3.5, 7.5]) {
    push("first_half", `nf_h1_spread_home_-${line}`, `1st Half Spread: ${pred.home} -${line}`,
      probOver(h1M, CONFIG.h1MarginSd, line), null);
    push("first_half", `nf_h1_spread_away_-${line}`, `1st Half Spread: ${pred.away} -${line}`,
      probOver(-h1M, CONFIG.h1MarginSd, line), null);
    push("first_half", `nf_h1_spread_home_+${line}`, `1st Half Spread: ${pred.home} +${line}`,
      probOver(h1M, CONFIG.h1MarginSd, -line), null);
    push("first_half", `nf_h1_spread_away_+${line}`, `1st Half Spread: ${pred.away} +${line}`,
      probOver(-h1M, CONFIG.h1MarginSd, -line), null);
  }
  for (const line of linesAround(h1T, [-7, -3, 0, 3, 7])) {
    push("first_half", `nf_h1_total_over_${line}`, `1st Half Over ${line} Points`, probOver(h1T, CONFIG.h1TotalSd, line), null);
    push("first_half", `nf_h1_total_under_${line}`, `1st Half Under ${line} Points`, 1 - probOver(h1T, CONFIG.h1TotalSd, line), null);
  }

  // Quarters (derived; each quarter same share).
  const qM = M * Q_MARGIN_SHARE, qT = T * Q_TOTAL_SHARE;
  for (let q = 1; q <= 4; q++) {
    push("quarters", `nf_q${q}_winner_home`, `Q${q} Win: ${pred.home}`, probOver(qM, CONFIG.qMarginSd, 0), null);
    push("quarters", `nf_q${q}_winner_away`, `Q${q} Win: ${pred.away}`, probOver(-qM, CONFIG.qMarginSd, 0), null);
    for (const line of linesAround(qT, [-3, 0, 3])) {
      push("quarters", `nf_q${q}_total_over_${line}`, `Q${q} Over ${line} Points`, probOver(qT, CONFIG.qTotalSd, line), null);
      push("quarters", `nf_q${q}_total_under_${line}`, `Q${q} Under ${line} Points`, 1 - probOver(qT, CONFIG.qTotalSd, line), null);
    }
  }
  for (const g of Object.values(groups)) g.sort((a, b) => b.probability - a.probability);
  return groups;
}

/* ---------- Data fetching (cached, freemium) ---------- */
function normalizeName(name) {
  return String(name || "").toLowerCase().replace(/[^a-z0-9 ]/g, " ")
    .replace(/\s+/g, " ").trim();
}
function namesMatch(a, b) {
  const na = normalizeName(a), nb = normalizeName(b);
  return !!na && !!nb && (na === nb || na.includes(nb) || nb.includes(na));
}

const quarterScores = (competitor) => {
  const lines = (competitor?.linescores || [])
    .filter(l => l.period >= 1 && l.period <= 4)
    .sort((a, b) => a.period - b.period)
    .map(l => Number(l.value));
  return lines.length === 4 && lines.every(Number.isFinite) ? lines : null;
};

/* Parse ESPN NFL scoreboard (free, no key) into results +
   fixtures. Regular season + playoffs only (preseason excluded —
   starters sit, it would poison the ratings); TBD playoff slots
   skipped. Results carry quarter linescores for 1H/quarter
   grading. Exported for tests. */
function parseNflScoreboard(data) {
  const results = [], fixtures = [];
  for (const ev of data?.events || []) {
    const seasonType = ev.season?.type;
    if (seasonType !== 2 && seasonType !== 3) continue;
    const comp = ev.competitions?.[0];
    const homeC = comp?.competitors?.find(c => c.homeAway === "home");
    const awayC = comp?.competitors?.find(c => c.homeAway === "away");
    const home = homeC?.team?.displayName, away = awayC?.team?.displayName;
    if (!home || !away || home === "TBD" || away === "TBD") continue;
    const date = ev.date || comp?.date || null;
    const hs = Number(homeC.score), as = Number(awayC.score);
    const completed = ev.status?.type?.completed === true ||
      comp?.status?.type?.completed === true;
    if (completed && Number.isFinite(hs) && Number.isFinite(as) && hs + as > 0) {
      const homeQuarters = quarterScores(homeC);
      const awayQuarters = quarterScores(awayC);
      results.push({
        matchId: ev.id || null, home, away, homeScore: hs, awayScore: as,
        playedOn: date, homeQuarters, awayQuarters,
        htHome: homeQuarters ? homeQuarters[0] + homeQuarters[1] : null,
        htAway: awayQuarters ? awayQuarters[0] + awayQuarters[1] : null,
      });
    } else if (!completed) {
      fixtures.push({
        id: ev.id || `${home}|${away}|${date}`, home, away, date,
        neutralSite: comp?.neutralSite === true,
      });
    }
  }
  return { results, fixtures };
}

function emptyPicks(extra = {}) {
  return { winner: [], spread: [], totals: [], team_totals: [], first_half: [],
           quarters: [], source: "points-elo", unavailable: true,
           unavailableMarkets: unavailableMarkets(), ...extra };
}
function unavailableMarkets() {
  return {
    player_props: "Unavailable — no real player-prop data on the free plan. Never invented.",
  };
}

function buildPicks(schedule, oddsByGame, nowMs) {
  const { results, fixtures } = schedule;
  const upcoming = fixtures
    .filter(f => !f.date || new Date(f.date).getTime() >= nowMs - 3 * 3600 * 1000)
    .sort((a, b) => String(a.date || "").localeCompare(String(b.date || "")));
  // Need a real results sample; without it (early season / off-season)
  // we show nothing, not market echo.
  if (!upcoming.length || results.length < CONFIG.minResults) return null;
  const groups = { winner: [], spread: [], totals: [], team_totals: [], first_half: [], quarters: [] };
  for (const f of upcoming.slice(0, 16)) {
    const pred = predictGame(f.home, f.away, results,
      { matchDate: f.date, neutralSite: f.neutralSite });
    const oddsEntry = (oddsByGame || []).find(o =>
      namesMatch(o.homeTeam, f.home) && namesMatch(o.awayTeam, f.away));
    const picks = predictionToPicks(pred, oddsEntry?.prices || {}, f.id);
    for (const g of Object.keys(groups)) groups[g].push(...picks[g]);
  }
  for (const g of Object.values(groups)) g.sort((a, b) => b.probability - a.probability);
  return { ...groups, source: "points-elo", sampleSize: results.length,
           fixtures: upcoming.length, unavailableMarkets: unavailableMarkets() };
}

async function defaultFetchSchedule() {
  // One cached call per calendar year (dates=YYYY returns that
  // year's regular season + playoffs); in December also pull next
  // year so January playoff fixtures are covered. Windowed to
  // recent results + near fixtures so stale seasons never rate.
  const now = new Date();
  const years = [now.getUTCFullYear()];
  if (now.getUTCMonth() >= 11) years.push(now.getUTCFullYear() + 1);
  const byId = new Map();
  for (const year of years) {
    const res = await axios.get(SCOREBOARD_URL, {
      timeout: 20000, params: { dates: String(year), limit: 1000 },
    });
    const parsed = parseNflScoreboard(res.data);
    for (const r of parsed.results)
      byId.set(`r|${r.matchId || `${r.home}|${r.away}|${r.playedOn}`}`, r);
    for (const f of parsed.fixtures) byId.set(`f|${f.id}`, f);
  }
  const nowMs = now.getTime();
  const results = [...byId.values()].filter(x => x.homeScore != null &&
    new Date(x.playedOn).getTime() >= nowMs - 170 * 86400000);
  const fixtures = [...byId.values()].filter(x => x.homeScore == null &&
    new Date(x.date).getTime() <= nowMs + 24 * 86400000);
  return { results, fixtures };
}
async function defaultFetchOdds() {
  const apiKey = process.env.ODDS_API_KEY;
  if (!apiKey) return [];
  const res = await axios.get(`${ODDS_BASE}/${CONFIG.oddsKey}/odds`, {
    timeout: 15000,
    params: { apiKey, regions: "us", markets: "h2h,spreads,totals", oddsFormat: "decimal" },
  });
  return parseBookmakerOdds(res.data);
}

let refreshInFlight = null;
async function refreshPicks(deps) {
  if (refreshInFlight) return refreshInFlight;
  const task = (async () => {
    const schedule = await deps.fetchSchedule();
    if (!schedule || !schedule.results?.length) throw new Error("no NFL schedule data");
    await deps.cache.set("nfl-schedule", schedule, RAW_TTL_MS);
    let odds = [];
    const oddsEntry = await deps.cache.get("nfl-bookmaker-odds");
    if (oddsEntry && !oddsEntry.stale) odds = oddsEntry.data;
    else {
      try {
        odds = await deps.fetchOdds();
        if (odds.length) await deps.cache.set("nfl-bookmaker-odds", odds, RAW_TTL_MS);
        else if (oddsEntry) odds = oddsEntry.data;
      } catch { odds = oddsEntry ? oddsEntry.data : []; }
    }
    const out = buildPicks(schedule, odds, deps.now());
    if (!out) return null;
    await deps.cache.set("nfl-picks", out, PICKS_TTL_MS);
    return out;
  })();
  refreshInFlight = task;
  task.then(() => { refreshInFlight = null; }, () => { refreshInFlight = null; });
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

/* deps injectable for tests: { cache, fetchSchedule, fetchOdds, now } */
async function getNFLTopPicks(competition = "NFL", deps = {}) {
  const d = {
    cache: deps.cache || persistentCache,
    fetchSchedule: deps.fetchSchedule || defaultFetchSchedule,
    fetchOdds: deps.fetchOdds || defaultFetchOdds,
    now: deps.now || (() => Date.now()),
  };
  competition = String(competition || "NFL").toUpperCase();
  if (!SUPPORTED_COMPETITIONS.includes(competition)) {
    return emptyPicks({ competition,
      reason: `${competition} is not covered. American football is NFL only.` });
  }
  const entry = await d.cache.get("nfl-picks");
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
      reason: "No upcoming NFL games with enough data right now (off-season or early season)." });
  } catch (e) {
    if (entry && entry.ageMs <= MAX_STALE_MS)
      return withCacheMeta(entry.data, entry, "upstream-error");
    const raw = await d.cache.get("nfl-schedule");
    if (raw && raw.ageMs <= MAX_STALE_MS) {
      const rebuilt = buildPicks(raw.data, [], d.now());
      if (rebuilt) return withCacheMeta(rebuilt, raw, "upstream-error");
    }
    return emptyPicks({ competition,
      reason: "NFL data temporarily unavailable. Nothing invented." });
  }
}

module.exports = {
  getNFLTopPicks, predictGame, predictionToPicks, buildForm,
  headToHead, expectedMarginTotal, parseNflScoreboard,
  buildPicks, confidenceScore, SUPPORTED_COMPETITIONS, CONFIG,
};
