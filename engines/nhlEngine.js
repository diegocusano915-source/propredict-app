"use strict";
/* Real NHL engine — replaces the old market-echo + cosmetic-boost
   engine (implied probability dressed up as a model).
   Model: recency-weighted goals for/against, margin Elo,
   head-to-head, rest / back-to-back and home ice -> expected
   goals per team -> Poisson regulation scoreline matrix.
   Winner (incl. OT/SO) adds the OT/SO split of regulation draws;
   puck line and totals use the FINAL score distribution (an
   OT/SO decider adds exactly one goal, so a -1.5 favourite can
   only cover in regulation). Period markets are DERIVED from
   per-period goal shares (labelled derived in the UI) and graded
   from real ESPN period linescores. No player props / shots /
   saves markets: unavailable on free data, labelled, never
   invented.
   Data (freemium): ESPN public NHL scoreboard (no key, month
   windows, cached 12h in the persistent cache) for results +
   fixtures incl. period linescores; The Odds API (existing
   ODDS_API_KEY, regions=us, h2h/spreads/totals, cached 12h)
   only for real bookmaker prices / value — never as the
   probability itself. No random odds/confidence, no market echo. */
const axios = require("axios");
const { persistentCache } = require("../services/persistentCache");
const { parseBookmakerOdds } = require("./basketballEngine");

const SUPPORTED_COMPETITIONS = ["NHL"];
const SCOREBOARD_URL = process.env.ESPN_NHL_URL ||
  "https://site.api.espn.com/apis/site/v2/sports/hockey/nhl/scoreboard";
const ODDS_BASE = "https://api.the-odds-api.com/v4/sports";
/* NHL calibration: ~3.05 goals/team, home ice ~+0.18 goals,
   back-to-back (0 rest days) ~-0.15 goals. */
const CONFIG = {
  label: "NHL", oddsKey: "icehockey_nhl", homeIce: 0.18,
  minLambda: 1.5, maxLambda: 4.8, minResults: 40,
  totalLines: [4.5, 5.5, 6.5, 7.5], teamLines: [1.5, 2.5, 3.5, 4.5],
  periodShares: [0.31, 0.345, 0.345], // 1st period scores least
};
const PICKS_TTL_MS = 6 * 3600 * 1000;
const RAW_TTL_MS = 12 * 3600 * 1000;
const MAX_STALE_MS = 7 * 24 * 3600 * 1000;
const STALE_WHILE_REVALIDATE_MS = 24 * 3600 * 1000;

/* ---------- Poisson ---------- */
function poissonPmf(lambda, k) {
  let logP = -lambda + k * Math.log(lambda);
  for (let i = 2; i <= k; i++) logP -= Math.log(i);
  return Math.exp(logP);
}
/* Regulation scoreline matrix P(home=i, away=j), i,j <= 12. */
function scorelineMatrix(lambdaHome, lambdaAway) {
  const home = [], away = [];
  for (let k = 0; k <= 12; k++) {
    home.push(poissonPmf(lambdaHome, k));
    away.push(poissonPmf(lambdaAway, k));
  }
  return { home, away };
}

/* ---------- Form / scoring / Elo ---------- */
function recencyWeight(playedOn, today) {
  if (!playedOn) return 0.7;
  const ageDays = Math.max(0, (today - new Date(playedOn)) / 86400000);
  if (!Number.isFinite(ageDays)) return 0.7;
  return Math.pow(0.5, ageDays / 45); // 82-game season: steady decay
}

function buildForm(results, today = new Date()) {
  const forms = new Map();
  const get = (team) => {
    if (!forms.has(team)) forms.set(team, {
      team, played: 0, wins: 0, losses: 0, goalsFor: 0, goalsAgainst: 0,
      weight: 0, elo: 1500, lastResults: [], lastPlayedOn: null,
    });
    return forms.get(team);
  };
  const sorted = [...results].sort((a, b) =>
    String(a.playedOn || "").localeCompare(String(b.playedOn || "")));
  for (const r of sorted) {
    const home = get(r.home), away = get(r.away);
    const w = recencyWeight(r.playedOn, today);
    for (const [t, gf, ga] of [[home, r.homeScore, r.awayScore],
                               [away, r.awayScore, r.homeScore]]) {
      t.played += 1; t.goalsFor += gf * w; t.goalsAgainst += ga * w; t.weight += w;
      if (gf > ga) t.wins += 1; else if (gf < ga) t.losses += 1;
      t.lastResults.push(gf > ga ? "W" : "L");
      if (r.playedOn && (!t.lastPlayedOn || r.playedOn > t.lastPlayedOn))
        t.lastPlayedOn = r.playedOn;
    }
    // Home ice ~35 Elo points; margin K capped (empty-netters lie).
    const expectedHome = 1 / (1 + Math.pow(10, -(home.elo + 35 - away.elo) / 400));
    const actualHome = r.homeScore > r.awayScore ? 1 : 0;
    const mov = Math.min(Math.abs(r.homeScore - r.awayScore), 4);
    const k = 14 * Math.pow(Math.max(mov, 1), 0.35);
    const delta = k * (actualHome - expectedHome);
    home.elo += delta; away.elo -= delta;
  }
  let totGf = 0, totW = 0;
  for (const t of forms.values()) { totGf += t.goalsFor; totW += t.weight; }
  const leagueAvg = totW > 0 ? totGf / totW : 3.05;
  for (const t of forms.values()) {
    const priorW = 4; // shrink thin samples toward league average
    t.offence = (t.goalsFor + leagueAvg * priorW) / (t.weight + priorW);
    t.defence = (t.goalsAgainst + leagueAvg * priorW) / (t.weight + priorW);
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
  const marginFor = (r) => r.home === home ? r.homeScore - r.awayScore
                                           : r.awayScore - r.homeScore;
  return {
    meetings: meetings.length, homeWins, awayWins: meetings.length - homeWins,
    avgMargin: meetings.length
      ? meetings.reduce((s, r) => s + marginFor(r), 0) / meetings.length : null,
    avgTotal: meetings.length
      ? meetings.reduce((s, r) => s + r.homeScore + r.awayScore, 0) / meetings.length
      : null,
  };
}

function blankForm(team, leagueAvg) {
  return { team, played: 0, elo: 1500, offence: leagueAvg, defence: leagueAvg,
           net: 0, pace: leagueAvg, formString: "no recent data",
           lastPlayedOn: null };
}

function restDays(form, matchDate) {
  if (!form.lastPlayedOn || !matchDate) return null;
  const d = (new Date(matchDate) - new Date(form.lastPlayedOn)) / 86400000;
  return Number.isFinite(d) ? Math.max(0, Math.floor(d)) : null;
}

/* Expected goals per team (regulation). */
function expectedGoals(home, away, h2h, opts = {}) {
  const cfg = opts.config || CONFIG;
  const sample = Math.min(home.played || 0, away.played || 0);
  const shrink = sample / (sample + 6); // thin data -> trust ratings less
  const netDiff = (home.net - away.net) * (0.4 + 0.6 * shrink);
  const eloMargin = ((home.elo - away.elo) / 130) * (0.4 + 0.6 * shrink);
  let margin = 0.6 * netDiff + 0.4 * eloMargin +
    (opts.neutralSite ? 0 : cfg.homeIce);
  const rh = restDays(home, opts.matchDate), ra = restDays(away, opts.matchDate);
  // Back-to-back is the real NHL rest effect; 3+ days barely matters.
  const restAdj = (r) => r == null ? 0 : r === 0 ? -0.15 : r >= 3 ? 0.04 : 0;
  margin += restAdj(rh) - restAdj(ra);
  let total = home.pace + away.pace;
  if (h2h && h2h.meetings >= 2) {
    if (h2h.avgMargin != null) margin = 0.88 * margin + 0.12 * h2h.avgMargin;
    if (h2h.avgTotal) total = 0.88 * total + 0.12 * h2h.avgTotal;
  }
  margin = Math.max(-2.4, Math.min(2.4, margin));
  total = Math.max(4.2, Math.min(8.4, total));
  const clamp = (v) => Math.max(cfg.minLambda, Math.min(cfg.maxLambda, v));
  return {
    lambdaHome: clamp((total + margin) / 2),
    lambdaAway: clamp((total - margin) / 2),
    restHome: rh, restAway: ra,
  };
}

function confidenceScore(probability, sampleSize) {
  let score = probability;
  if (sampleSize < 16) score -= 0.12; else if (sampleSize < 32) score -= 0.05;
  let level = score >= 0.75 ? 5 : score >= 0.65 ? 4 : score >= 0.55 ? 3
    : score >= 0.45 ? 2 : 1;
  if (sampleSize < 16) level = Math.min(level, 2);
  else if (sampleSize < 32) level = Math.min(level, 3);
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
  const { lambdaHome, lambdaAway, restHome, restAway } =
    expectedGoals(homeForm, awayForm, h2h, opts);
  const sampleSize = (homeForm.played || 0) + (awayForm.played || 0);
  return {
    home, away, league: "NHL", matchDate: opts.matchDate || "",
    neutralSite: !!opts.neutralSite,
    lambdaHome, lambdaAway,
    expectedTotal: lambdaHome + lambdaAway,
    expectedMargin: lambdaHome - lambdaAway,
    sampleSize, h2h, leagueAvg,
    homeForm: homeForm.formString, awayForm: awayForm.formString,
    homeElo: Math.round(homeForm.elo), awayElo: Math.round(awayForm.elo),
    restHome, restAway,
  };
}

/* Market probabilities from the regulation Poisson matrix.
   Final score = regulation + (draw ? one OT/SO decider goal : 0),
   allocated to the OT/SO winner. */
function marketProbabilities(lambdaHome, lambdaAway) {
  const { home: ph, away: pa } = scorelineMatrix(lambdaHome, lambdaAway);
  let regHome = 0, regDraw = 0, regAway = 0;
  let homeBy2 = 0, awayBy2 = 0, homeBy3 = 0, awayBy3 = 0;
  const finalTotal = new Map(), finalHome = new Map(), finalAway = new Map();
  const add = (map, k, p) => map.set(k, (map.get(k) || 0) + p);
  let otHomeShare = 0.5;
  for (let i = 0; i < ph.length; i++)
    for (let j = 0; j < pa.length; j++) {
      const p = ph[i] * pa[j];
      if (i > j) regHome += p; else if (i === j) regDraw += p; else regAway += p;
      if (i - j >= 2) homeBy2 += p;
      if (j - i >= 2) awayBy2 += p;
      if (i - j >= 3) homeBy3 += p;
      if (j - i >= 3) awayBy3 += p;
    }
  if (regHome + regAway > 0)
    otHomeShare = 0.5 + 0.5 * (regHome / (regHome + regAway) - 0.5);
  for (let i = 0; i < ph.length; i++)
    for (let j = 0; j < pa.length; j++) {
      const p = ph[i] * pa[j];
      if (i === j) { // OT/SO: exactly one extra goal, to the winner
        add(finalTotal, i + j + 1, p);
        add(finalHome, i + 1, p * otHomeShare);
        add(finalHome, i, p * (1 - otHomeShare));
        add(finalAway, j + 1, p * (1 - otHomeShare));
        add(finalAway, j, p * otHomeShare);
      } else {
        add(finalTotal, i + j, p);
        add(finalHome, i, p);
        add(finalAway, j, p);
      }
    }
  const over = (map, line) => {
    let s = 0;
    for (const [k, p] of map) if (k > line) s += p;
    return s;
  };
  return {
    regHome, regDraw, regAway, otHomeShare,
    winHome: regHome + regDraw * otHomeShare,
    winAway: regAway + regDraw * (1 - otHomeShare),
    homeBy2, awayBy2, homeBy3, awayBy3,
    totalOver: (line) => over(finalTotal, line),
    homeTotalOver: (line) => over(finalHome, line),
    awayTotalOver: (line) => over(finalAway, line),
  };
}

const fmtLine = (n) => (n > 0 ? `+${n}` : `${n}`);

/* bookPrices: { winner_home, winner_away,
     spread: [{team:'home'|'away', point, price}] (puck line),
     totals: [{side:'over'|'under', point, price}] } real only. */
function predictionToPicks(pred, bookPrices = {}, matchId = null) {
  const groups = { winner: [], puck_line: [], totals: [], team_totals: [],
                   periods: [] };
  const id = matchId || `${pred.home}|${pred.away}|${pred.matchDate}`;
  const push = (group, key, label, p, bookOdds) => {
    if (!(p >= 0.05 && p <= 0.95)) return; // no trivial extreme legs
    const fairOdds = Math.round((1 / p) * 100) / 100;
    groups[group].push({
      matchId: id, homeTeam: pred.home, awayTeam: pred.away,
      matchDate: pred.matchDate, competition: "NHL", sport: "nhl",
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
      expectedHomeGoals: Math.round(pred.lambdaHome * 100) / 100,
      expectedAwayGoals: Math.round(pred.lambdaAway * 100) / 100,
      expectedTotal: Math.round(pred.expectedTotal * 10) / 10,
      sampleSize: pred.sampleSize, h2h: pred.h2h,
      homeForm: pred.homeForm, awayForm: pred.awayForm,
      homeElo: pred.homeElo, awayElo: pred.awayElo,
      restHome: pred.restHome, restAway: pred.restAway,
    });
  };
  const mp = marketProbabilities(pred.lambdaHome, pred.lambdaAway);

  // Winner incl. OT/SO (moneyline) + regulation 3-way.
  push("winner", "nh_winner_home", `Win (incl. OT): ${pred.home}`,
    mp.winHome, bookPrices.winner_home);
  push("winner", "nh_winner_away", `Win (incl. OT): ${pred.away}`,
    mp.winAway, bookPrices.winner_away);
  push("winner", "nh_reg_home", `Regulation Win: ${pred.home}`, mp.regHome, null);
  push("winner", "nh_reg_draw", "Regulation Draw (goes to OT)", mp.regDraw, null);
  push("winner", "nh_reg_away", `Regulation Win: ${pred.away}`, mp.regAway, null);

  // Puck line: bookmaker lines first (real price), else model ±1.5/±2.5.
  const coverProb = (team, point) => {
    // team -1.5 covers on a 2+ goal final margin (regulation only,
    // OT/SO wins are by one); team +1.5 fails only on a 2+ loss.
    if (point === -1.5) return team === "home" ? mp.homeBy2 : mp.awayBy2;
    if (point === 1.5) return 1 - (team === "home" ? mp.awayBy2 : mp.homeBy2);
    if (point === -2.5) return team === "home" ? mp.homeBy3 : mp.awayBy3;
    if (point === 2.5) return 1 - (team === "home" ? mp.awayBy3 : mp.homeBy3);
    return null;
  };
  const bookSpreads = (bookPrices.spread || [])
    .filter(s => coverProb(s.team, s.point) != null);
  if (bookSpreads.length) {
    for (const s of bookSpreads) {
      const isHome = s.team === "home";
      push("puck_line", `nh_puck_${s.team}_${s.point > 0 ? "+" : ""}${s.point}`,
        `Puck Line: ${isHome ? pred.home : pred.away} ${fmtLine(s.point)}`,
        coverProb(s.team, s.point), s.price);
    }
  } else {
    for (const point of [-1.5, 1.5, -2.5, 2.5])
      for (const team of ["home", "away"])
        push("puck_line", `nh_puck_${team}_${point > 0 ? "+" : ""}${point}`,
          `Puck Line: ${team === "home" ? pred.home : pred.away} ${fmtLine(point)}`,
          coverProb(team, point), null);
  }

  // Game totals (final incl. OT/SO goal): bookmaker line + model lines.
  const bookTotals = bookPrices.totals || [];
  const totalLines = new Set(CONFIG.totalLines);
  for (const t of bookTotals) totalLines.add(t.point);
  for (const line of [...totalLines].sort((a, b) => a - b)) {
    const over = bookTotals.find(t => t.side === "over" && t.point === line);
    const under = bookTotals.find(t => t.side === "under" && t.point === line);
    push("totals", `nh_total_over_${line}`, `Over ${line} Goals`,
      mp.totalOver(line), over?.price);
    push("totals", `nh_total_under_${line}`, `Under ${line} Goals`,
      1 - mp.totalOver(line), under?.price);
  }

  // Team totals (final incl. OT/SO goal; model lines only).
  for (const [side, team] of [["home", pred.home], ["away", pred.away]]) {
    const overFn = side === "home" ? mp.homeTotalOver : mp.awayTotalOver;
    for (const line of CONFIG.teamLines) {
      push("team_totals", `nh_team_total_${side}_over_${line}`,
        `${team} Over ${line} Goals`, overFn(line), null);
      push("team_totals", `nh_team_total_${side}_under_${line}`,
        `${team} Under ${line} Goals`, 1 - overFn(line), null);
    }
  }

  // Periods (derived from goal shares, labelled in UI; graded
  // from real period linescores, period draw voids winner legs).
  CONFIG.periodShares.forEach((share, idx) => {
    const p = idx + 1;
    const lh = pred.lambdaHome * share, la = pred.lambdaAway * share;
    const { home: ph, away: pa } = scorelineMatrix(lh, la);
    let pHome = 0, pDraw = 0, pAway = 0;
    const periodTotal = new Map();
    for (let i = 0; i < ph.length; i++)
      for (let j = 0; j < pa.length; j++) {
        const prob = ph[i] * pa[j];
        if (i > j) pHome += prob; else if (i === j) pDraw += prob;
        else pAway += prob;
        periodTotal.set(i + j, (periodTotal.get(i + j) || 0) + prob);
      }
    // Winner legs priced on win-vs-loss (draw voids at grading).
    push("periods", `nh_p${p}_winner_home`, `Period ${p} Win: ${pred.home}`,
      pHome / (pHome + pAway), null);
    push("periods", `nh_p${p}_winner_away`, `Period ${p} Win: ${pred.away}`,
      pAway / (pHome + pAway), null);
    push("periods", `nh_p${p}_draw`, `Period ${p} Draw`, pDraw, null);
    for (const line of [0.5, 1.5, 2.5]) {
      let overP = 0;
      for (const [k, prob] of periodTotal) if (k > line) overP += prob;
      push("periods", `nh_p${p}_total_over_${line}`,
        `Period ${p} Over ${line} Goals`, overP, null);
      push("periods", `nh_p${p}_total_under_${line}`,
        `Period ${p} Under ${line} Goals`, 1 - overP, null);
    }
  });
  for (const g of Object.values(groups))
    g.sort((a, b) => b.probability - a.probability);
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

const periodScores = (competitor) => {
  const lines = (competitor?.linescores || [])
    .filter(l => l.period >= 1 && l.period <= 3)
    .sort((a, b) => a.period - b.period)
    .map(l => Number(l.value));
  return lines.length === 3 && lines.every(Number.isFinite) ? lines : null;
};

/* Parse ESPN NHL scoreboard (free, no key) into results +
   fixtures. Regular season + playoffs only (preseason excluded —
   rosters rotate, it would poison the ratings); TBD playoff
   slots skipped. Results carry period linescores (regulation
   score = periods 1-3) for period/regulation grading. */
function parseNhlScoreboard(data) {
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
    if (completed && Number.isFinite(hs) && Number.isFinite(as) && hs !== as) {
      const homePeriods = periodScores(homeC);
      const awayPeriods = periodScores(awayC);
      results.push({
        matchId: ev.id || null, home, away, homeScore: hs, awayScore: as,
        playedOn: date, homePeriods, awayPeriods,
        regHome: homePeriods ? homePeriods.reduce((s, v) => s + v, 0) : null,
        regAway: awayPeriods ? awayPeriods.reduce((s, v) => s + v, 0) : null,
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
  return { winner: [], puck_line: [], totals: [], team_totals: [],
           periods: [], source: "poisson-elo", unavailable: true,
           unavailableMarkets: unavailableMarkets(), ...extra };
}
function unavailableMarkets() {
  return {
    player_props: "Unavailable — no real player-prop / shots / saves data on the free plan. Never invented.",
  };
}

function buildPicks(schedule, oddsByGame, nowMs) {
  const { results, fixtures } = schedule;
  const upcoming = fixtures
    .filter(f => !f.date || new Date(f.date).getTime() >= nowMs - 3 * 3600 * 1000)
    .sort((a, b) => String(a.date || "").localeCompare(String(b.date || "")));
  if (!upcoming.length || results.length < CONFIG.minResults) return null;
  const groups = { winner: [], puck_line: [], totals: [], team_totals: [],
                   periods: [] };
  for (const f of upcoming.slice(0, 16)) {
    const pred = predictGame(f.home, f.away, results,
      { matchDate: f.date, neutralSite: f.neutralSite });
    const oddsEntry = (oddsByGame || []).find(o =>
      namesMatch(o.homeTeam, f.home) && namesMatch(o.awayTeam, f.away));
    const picks = predictionToPicks(pred, oddsEntry?.prices || {}, f.id);
    for (const g of Object.keys(groups)) groups[g].push(...picks[g]);
  }
  for (const g of Object.values(groups))
    g.sort((a, b) => b.probability - a.probability);
  return { ...groups, source: "poisson-elo", sampleSize: results.length,
           fixtures: upcoming.length, unavailableMarkets: unavailableMarkets() };
}

async function defaultFetchSchedule() {
  // Month windows (dates=YYYYMM): previous + current + next month
  // covers ~8 weeks of results and the next fixtures in 3 calls,
  // then cached 12h — well inside freemium limits.
  const now = new Date();
  const months = [-1, 0, 1].map(off => {
    const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + off, 1));
    return `${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
  });
  const byId = new Map();
  for (const month of months) {
    const res = await axios.get(SCOREBOARD_URL, {
      timeout: 20000, params: { dates: month, limit: 1000 },
    });
    const parsed = parseNhlScoreboard(res.data);
    for (const r of parsed.results)
      byId.set(`r|${r.matchId || `${r.home}|${r.away}|${r.playedOn}`}`, r);
    for (const f of parsed.fixtures) byId.set(`f|${f.id}`, f);
  }
  const nowMs = now.getTime();
  const results = [...byId.values()].filter(x => x.homeScore != null &&
    new Date(x.playedOn).getTime() >= nowMs - 75 * 86400000);
  const fixtures = [...byId.values()].filter(x => x.homeScore == null &&
    new Date(x.date).getTime() <= nowMs + 21 * 86400000);
  return { results, fixtures };
}
async function defaultFetchOdds() {
  const apiKey = process.env.ODDS_API_KEY;
  if (!apiKey) return [];
  const res = await axios.get(`${ODDS_BASE}/${CONFIG.oddsKey}/odds`, {
    timeout: 15000,
    params: { apiKey, regions: "us", markets: "h2h,spreads,totals",
              oddsFormat: "decimal" },
  });
  return parseBookmakerOdds(res.data);
}

let refreshInFlight = null;
async function refreshPicks(deps) {
  if (refreshInFlight) return refreshInFlight;
  const task = (async () => {
    const schedule = await deps.fetchSchedule();
    if (!schedule || !schedule.results?.length)
      throw new Error("no NHL schedule data");
    await deps.cache.set("nhl-schedule", schedule, RAW_TTL_MS);
    let odds = [];
    const oddsEntry = await deps.cache.get("nhl-bookmaker-odds");
    if (oddsEntry && !oddsEntry.stale) odds = oddsEntry.data;
    else {
      try {
        odds = await deps.fetchOdds();
        if (odds.length) await deps.cache.set("nhl-bookmaker-odds", odds, RAW_TTL_MS);
        else if (oddsEntry) odds = oddsEntry.data;
      } catch { odds = oddsEntry ? oddsEntry.data : []; }
    }
    const out = buildPicks(schedule, odds, deps.now());
    if (!out) return null;
    await deps.cache.set("nhl-picks", out, PICKS_TTL_MS);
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
async function getNHLTopPicks(competition = "NHL", deps = {}) {
  const d = {
    cache: deps.cache || persistentCache,
    fetchSchedule: deps.fetchSchedule || defaultFetchSchedule,
    fetchOdds: deps.fetchOdds || defaultFetchOdds,
    now: deps.now || (() => Date.now()),
  };
  competition = String(competition || "NHL").toUpperCase();
  if (!SUPPORTED_COMPETITIONS.includes(competition)) {
    return emptyPicks({ competition,
      reason: `${competition} is not covered. Hockey is NHL only.` });
  }
  const entry = await d.cache.get("nhl-picks");
  if (entry && !entry.stale) return withCacheMeta(entry.data, entry, null);
  if (entry && entry.ageMs <= STALE_WHILE_REVALIDATE_MS) {
    refreshPicks(d).catch(() => {});
    return withCacheMeta(entry.data, entry, null);
  }
  try {
    const fresh = await refreshPicks(d);
    if (fresh) return withCacheMeta(fresh,
      { stale: false, ageMs: 0, source: "live", storedAt: d.now() }, null);
    if (entry && entry.ageMs <= MAX_STALE_MS)
      return withCacheMeta(entry.data, entry, "no-upcoming-fixtures");
    return emptyPicks({ competition,
      reason: "No upcoming NHL games with enough data right now (off-season or early season)." });
  } catch (e) {
    if (entry && entry.ageMs <= MAX_STALE_MS)
      return withCacheMeta(entry.data, entry, "upstream-error");
    const raw = await d.cache.get("nhl-schedule");
    if (raw && raw.ageMs <= MAX_STALE_MS) {
      const rebuilt = buildPicks(raw.data, [], d.now());
      if (rebuilt) return withCacheMeta(rebuilt, raw, "upstream-error");
    }
    return emptyPicks({ competition,
      reason: "NHL data temporarily unavailable. Nothing invented." });
  }
}

module.exports = {
  getNHLTopPicks, predictGame, predictionToPicks, buildForm,
  headToHead, expectedGoals, parseNhlScoreboard, marketProbabilities,
  buildPicks, confidenceScore, SUPPORTED_COMPETITIONS, CONFIG,
};
