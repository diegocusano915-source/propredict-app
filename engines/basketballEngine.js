"use strict";
/* Real basketball engine — NBA + NCAA (Peter final: both).
   Model: recency-weighted points for/against (pace + net rating),
   Elo with margin-of-victory, head-to-head, rest days and home
   court -> expected margin + expected total -> Normal distributions
   for winner / spread / game & team totals. 1st-half and quarter
   markets are DERIVED from the same pace/margin (labelled derived),
   never invented player data.
   Data (freemium): NBA schedule/results feed (no key, cached 12h in
   the persistent cache) for fixtures + results; The Odds API
   (existing ODDS_API_KEY, regions=us, h2h/spreads/totals, cached
   12h) only for real bookmaker prices / value — never as the
   probability itself. No random odds/confidence, no market echo,
   no player props (unavailable on free data, labelled). */
const axios = require("axios");
const { persistentCache } = require("../services/persistentCache");

const SUPPORTED_COMPETITIONS = ["NBA", "NCAAB"];
const SCHEDULE_URL = process.env.NBA_SCHEDULE_URL ||
  "https://cdn.nba.com/static/json/staticData/scheduleLeagueV2.json";
const NCAA_SCOREBOARD_URL = process.env.NCAA_SCOREBOARD_URL ||
  "https://site.api.espn.com/apis/site/v2/sports/basketball/mens-college-basketball/scoreboard";
const ODDS_BASE = "https://api.the-odds-api.com/v4/sports";
/* Per-league model calibration from the leagues' real scoring levels:
   NBA ~114/team, NCAA ~72/team. Margin/total SDs and clamps differ. */
const CONFIGS = {
  NBA: { label: "NBA", oddsKey: "basketball_nba", homeCourt: 2.2,
         marginSd: 12, totalSd: 18, minTotal: 180, maxTotal: 280,
         maxMargin: 25, minResults: 30, h1MarginSd: 8.5, h1TotalSd: 12,
         qMarginSd: 6, qTotalSd: 9, totalOffsets: [-10,-5,0,5,10],
         teamOffsets: [-8,-4,0,4,8], spreadOffsets: [-6,-3,0,3,6] },
  NCAAB: { label: "NCAA", oddsKey: "basketball_ncaab", homeCourt: 3.0,
         marginSd: 11, totalSd: 15, minTotal: 110, maxTotal: 195,
         maxMargin: 30, minResults: 40, h1MarginSd: 8, h1TotalSd: 10,
         qMarginSd: 5.5, qTotalSd: 7.5, totalOffsets: [-8,-4,0,4,8],
         teamOffsets: [-6,-3,0,3,6], spreadOffsets: [-6,-3,0,3,6] },
};
const PICKS_TTL_MS = 6 * 3600 * 1000;
const RAW_TTL_MS = 12 * 3600 * 1000;
const MAX_STALE_MS = 7 * 24 * 3600 * 1000;
const STALE_WHILE_REVALIDATE_MS = 24 * 3600 * 1000;
const H1_TOTAL_SHARE = 0.495, H1_MARGIN_SHARE = 0.5;
const Q_TOTAL_SHARE = 0.25, Q_MARGIN_SHARE = 0.25;

/* ---------- Normal distribution ---------- */
function erf(x) {
  const s = x < 0 ? -1 : 1; x = Math.abs(x);
  const t = 1 / (1 + 0.3275911 * x);
  const y = 1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-x * x);
  return s * y;
}
function normCdf(x) { return 0.5 * (1 + erf(x / Math.SQRT2)); }
/* P(X > line) for X ~ Normal(mu, sd) */
function probOver(mu, sd, line) { return 1 - normCdf((line - mu) / sd); }

/* ---------- Form / pace / Elo ---------- */
function recencyWeight(playedOn, today) {
  if (!playedOn) return 0.7;
  const ageDays = Math.max(0, (today - new Date(playedOn)) / 86400000);
  if (!Number.isFinite(ageDays)) return 0.7;
  return Math.pow(0.5, ageDays / 45);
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
      if (pf > pa) t.wins += 1; else t.losses += 1;
      t.lastResults.push(pf > pa ? "W" : "L");
      if (r.playedOn && (!t.lastPlayedOn || r.playedOn > t.lastPlayedOn)) t.lastPlayedOn = r.playedOn;
    }
    const expectedHome = 1 / (1 + Math.pow(10, -(home.elo + 65 - away.elo) / 400));
    const actualHome = r.homeScore > r.awayScore ? 1 : 0;
    const mov = Math.abs(r.homeScore - r.awayScore);
    const k = 20 * Math.pow(Math.max(mov, 1), 0.35); // margin-of-victory Elo
    const delta = k * (actualHome - expectedHome);
    home.elo += delta; away.elo -= delta;
  }
  // League averages from the same real results (no hardcoded scoring level).
  let totPf = 0, totW = 0;
  for (const t of forms.values()) { totPf += t.ptsFor; totW += t.weight; }
  const leagueAvg = totW > 0 ? totPf / totW : 114;
  for (const t of forms.values()) {
    const priorW = 4; // shrink thin samples toward league average
    t.offence = (t.ptsFor + leagueAvg * priorW) / (t.weight + priorW);
    t.defence = (t.ptsAgainst + leagueAvg * priorW) / (t.weight + priorW);
    t.net = t.offence - t.defence;
    t.pace = (t.offence + t.defence) / 2; // points environment per team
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
  const cfg = opts.config || CONFIGS.NBA;
  const sample = Math.min(home.played || 0, away.played || 0);
  const shrink = sample / (sample + 6); // thin data -> trust ratings less
  const netDiff = (home.net - away.net) * (0.4 + 0.6 * shrink);
  const eloMargin = ((home.elo - away.elo) / 28) * (0.4 + 0.6 * shrink);
  let margin = 0.55 * netDiff + 0.45 * eloMargin + cfg.homeCourt;
  const rh = restDays(home, opts.matchDate), ra = restDays(away, opts.matchDate);
  if (rh != null && ra != null) {
    // Back-to-back vs rested is worth roughly a point; cap it.
    margin += Math.max(-1.2, Math.min(1.2, (Math.min(rh, 3) - Math.min(ra, 3)) * 0.5));
  }
  let total = home.pace + away.pace;
  if (h2h && h2h.meetings >= 3) {
    if (h2h.avgMargin != null) margin = 0.85 * margin + 0.15 * h2h.avgMargin;
    if (h2h.avgTotal) total = 0.85 * total + 0.15 * h2h.avgTotal;
  }
  return {
    margin: Math.max(-cfg.maxMargin, Math.min(cfg.maxMargin, margin)),
    total: Math.max(cfg.minTotal, Math.min(cfg.maxTotal, total)),
    restHome: rh, restAway: ra,
  };
}

function confidenceScore(probability, sampleSize) {
  let score = probability;
  if (sampleSize < 10) score -= 0.12; else if (sampleSize < 24) score -= 0.05;
  let level = score >= 0.75 ? 5 : score >= 0.65 ? 4 : score >= 0.55 ? 3 : score >= 0.45 ? 2 : 1;
  if (sampleSize < 10) level = Math.min(level, 2);
  else if (sampleSize < 24) level = Math.min(level, 3);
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
  const config = opts.config || CONFIGS[opts.league] || CONFIGS.NBA;
  const { margin, total, restHome, restAway } =
    expectedMarginTotal(homeForm, awayForm, h2h, { ...opts, config });
  const sampleSize = (homeForm.played || 0) + (awayForm.played || 0);
  return {
    home, away, league: opts.league || "NBA", matchDate: opts.matchDate || "",
    expectedMargin: margin, expectedTotal: total,
    expectedHomePoints: (total + margin) / 2,
    expectedAwayPoints: (total - margin) / 2,
    sampleSize, h2h, leagueAvg, config,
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
  return [...new Set(offsets.map(o => Math.round((base + o) * 2) / 2))];
}
const fmtLine = (n) => (n > 0 ? `+${n}` : `${n}`);

/* bookPrices: { winner_home, winner_away,
     spread: [{team:'home'|'away', point, price}],
     totals: [{side:'over'|'under', point, price}] } real prices only. */
function predictionToPicks(pred, bookPrices = {}, matchId = null) {
  const groups = { winner: [], spread: [], totals: [], team_totals: [], first_half: [], quarters: [] };
  const id = matchId || `${pred.home}|${pred.away}|${pred.matchDate}`;
  const push = (group, key, label, p, bookOdds) => {
    if (!(p > 0.005 && p < 0.995)) return;
    const fairOdds = Math.round((1 / p) * 100) / 100;
    groups[group].push({
      matchId: id, homeTeam: pred.home, awayTeam: pred.away,
      matchDate: pred.matchDate, competition: pred.league, sport: "basketball",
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
    });
  };
  const M = pred.expectedMargin, T = pred.expectedTotal;
  const cfg = pred.config || CONFIGS.NBA;
  const MARGIN_SD = cfg.marginSd, TOTAL_SD = cfg.totalSd;
  const teamSd = Math.sqrt((TOTAL_SD ** 2 + MARGIN_SD ** 2) / 4);

  // Winner
  push("winner", "bb_winner_home", `Win: ${pred.home}`, probOver(M, MARGIN_SD, 0), bookPrices.winner_home);
  push("winner", "bb_winner_away", `Win: ${pred.away}`, probOver(-M, MARGIN_SD, 0), bookPrices.winner_away);

  // Spread handicap: bookmaker lines first (real price), else model lines.
  const bookSpreads = bookPrices.spread || [];
  if (bookSpreads.length) {
    for (const s of bookSpreads) {
      const isHome = s.team === "home";
      // Home -5.5 covers when margin > 5.5; home +5.5 when margin > -5.5.
      const p = isHome ? probOver(M, MARGIN_SD, -s.point) : probOver(-M, MARGIN_SD, -s.point);
      push("spread", `bb_spread_${s.team}_${s.point}`,
        `Spread: ${isHome ? pred.home : pred.away} ${fmtLine(s.point)}`, p, s.price);
    }
  } else {
    for (const line of linesAround(Math.abs(M), cfg.spreadOffsets)) {
      if (line <= 0) continue;
      push("spread", `bb_spread_home_-${line}`, `Spread: ${pred.home} -${line}`,
        probOver(M, MARGIN_SD, line), null);
      push("spread", `bb_spread_away_-${line}`, `Spread: ${pred.away} -${line}`,
        probOver(-M, MARGIN_SD, line), null);
      push("spread", `bb_spread_home_+${line}`, `Spread: ${pred.home} +${line}`,
        probOver(M, MARGIN_SD, -line), null);
      push("spread", `bb_spread_away_+${line}`, `Spread: ${pred.away} +${line}`,
        probOver(-M, MARGIN_SD, -line), null);
    }
  }

  // Game totals: bookmaker line (real price) + model lines around expectation.
  const bookTotals = bookPrices.totals || [];
  const totalLines = new Set(linesAround(T, cfg.totalOffsets));
  for (const t of bookTotals) totalLines.add(t.point);
  for (const line of [...totalLines].sort((a, b) => a - b)) {
    const over = bookTotals.find(t => t.side === "over" && t.point === line);
    const under = bookTotals.find(t => t.side === "under" && t.point === line);
    push("totals", `bb_total_over_${line}`, `Over ${line} Points`, probOver(T, TOTAL_SD, line), over?.price);
    push("totals", `bb_total_under_${line}`, `Under ${line} Points`, 1 - probOver(T, TOTAL_SD, line), under?.price);
  }

  // Team totals (model lines; no free bookmaker team-total feed wired).
  for (const [side, team, exp] of [["home", pred.home, pred.expectedHomePoints],
                                   ["away", pred.away, pred.expectedAwayPoints]]) {
    for (const line of linesAround(exp, cfg.teamOffsets)) {
      push("team_totals", `bb_team_total_${side}_over_${line}`,
        `${team} Over ${line} Points`, probOver(exp, teamSd, line), null);
      push("team_totals", `bb_team_total_${side}_under_${line}`,
        `${team} Under ${line} Points`, 1 - probOver(exp, teamSd, line), null);
    }
  }

  // 1st half (derived from pace/margin shares, labelled in UI).
  const h1M = M * H1_MARGIN_SHARE, h1T = T * H1_TOTAL_SHARE;
  push("first_half", "bb_h1_winner_home", `1st Half Win: ${pred.home}`, probOver(h1M, cfg.h1MarginSd, 0), null);
  push("first_half", "bb_h1_winner_away", `1st Half Win: ${pred.away}`, probOver(-h1M, cfg.h1MarginSd, 0), null);
  for (const line of linesAround(h1T, [-6, -3, 0, 3, 6])) {
    push("first_half", `bb_h1_total_over_${line}`, `1st Half Over ${line} Points`, probOver(h1T, cfg.h1TotalSd, line), null);
    push("first_half", `bb_h1_total_under_${line}`, `1st Half Under ${line} Points`, 1 - probOver(h1T, cfg.h1TotalSd, line), null);
  }

  // Quarters (derived; each quarter same pace share).
  const qM = M * Q_MARGIN_SHARE, qT = T * Q_TOTAL_SHARE;
  for (let q = 1; q <= 4; q++) {
    push("quarters", `bb_q${q}_winner_home`, `Q${q} Win: ${pred.home}`, probOver(qM, cfg.qMarginSd, 0), null);
    push("quarters", `bb_q${q}_winner_away`, `Q${q} Win: ${pred.away}`, probOver(-qM, cfg.qMarginSd, 0), null);
    for (const line of linesAround(qT, [-4, 0, 4])) {
      push("quarters", `bb_q${q}_total_over_${line}`, `Q${q} Over ${line} Points`, probOver(qT, cfg.qTotalSd, line), null);
      push("quarters", `bb_q${q}_total_under_${line}`, `Q${q} Under ${line} Points`, 1 - probOver(qT, cfg.qTotalSd, line), null);
    }
  }
  for (const g of Object.values(groups)) g.sort((a, b) => b.probability - a.probability);
  return groups;
}

/* ---------- Data fetching (cached, freemium) ---------- */
const ALIASES = { "la clippers": "los angeles clippers", "la lakers": "los angeles lakers" };
function normalizeName(name) {
  const n = String(name || "").toLowerCase().replace(/[^a-z0-9 ]/g, " ")
    .replace(/\s+/g, " ").trim();
  return ALIASES[n] || n;
}
function namesMatch(a, b) {
  const na = normalizeName(a), nb = normalizeName(b);
  return !!na && !!nb && (na === nb || na.includes(nb) || nb.includes(na));
}

/* Parse NBA schedule feed into results + fixtures. Exported for tests. */
function parseSchedule(data) {
  const results = [], fixtures = [];
  const days = data?.leagueSchedule?.gameDates || [];
  for (const day of days) {
    for (const g of day.games || []) {
      const home = [g.homeTeam?.teamCity, g.homeTeam?.teamName].filter(Boolean).join(" ").trim();
      const away = [g.awayTeam?.teamCity, g.awayTeam?.teamName].filter(Boolean).join(" ").trim();
      if (!home || !away) continue;
      const date = g.gameDateTimeUTC || g.gameDateUTC || null;
      const hs = Number(g.homeTeam?.score), as = Number(g.awayTeam?.score);
      if (Number(g.gameStatus) === 3 && hs > 0 && as > 0) {
        results.push({ home, away, homeScore: hs, awayScore: as, playedOn: date });
      } else if (Number(g.gameStatus) === 1) {
        fixtures.push({ id: g.gameId || `${home}|${away}|${date}`, home, away, date });
      }
    }
  }
  return { results, fixtures };
}

/* Parse ESPN men's college basketball scoreboard (free, no key)
   into results + fixtures. Exported for tests. */
function parseNcaaScoreboard(data) {
  const results = [], fixtures = [];
  for (const ev of data?.events || []) {
    const comp = ev.competitions?.[0];
    const homeC = comp?.competitors?.find(c => c.homeAway === "home");
    const awayC = comp?.competitors?.find(c => c.homeAway === "away");
    const home = homeC?.team?.displayName, away = awayC?.team?.displayName;
    if (!home || !away) continue;
    const date = ev.date || comp?.date || null;
    const hs = Number(homeC.score), as = Number(awayC.score);
    const completed = ev.status?.type?.completed === true ||
      comp?.status?.type?.completed === true;
    if (completed && hs > 0 && as > 0) {
      results.push({ home, away, homeScore: hs, awayScore: as, playedOn: date });
    } else if (!completed) {
      fixtures.push({ id: ev.id || `${home}|${away}|${date}`, home, away, date });
    }
  }
  return { results, fixtures };
}

/* Best real bookmaker prices per game. Prices only. */
function parseBookmakerOdds(data) {
  if (!Array.isArray(data)) return [];
  return data.map(game => {
    const prices = { spread: [], totals: [] };
    const bestSpread = new Map(), bestTotals = new Map();
    for (const bookmaker of game.bookmakers || []) {
      for (const market of bookmaker.markets || []) {
        for (const o of market.outcomes || []) {
          if (!(o.price > 1)) continue;
          if (market.key === "h2h") {
            const key = o.name === game.home_team ? "winner_home"
              : o.name === game.away_team ? "winner_away" : null;
            if (key && (!prices[key] || o.price > prices[key])) prices[key] = o.price;
          } else if (market.key === "spreads" && o.point != null) {
            const team = o.name === game.home_team ? "home" : o.name === game.away_team ? "away" : null;
            if (!team) continue;
            const k = `${team}|${o.point}`;
            if (!bestSpread.has(k) || o.price > bestSpread.get(k).price)
              bestSpread.set(k, { team, point: o.point, price: o.price });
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
    prices.spread = [...bestSpread.values()];
    prices.totals = [...bestTotals.values()];
    return { homeTeam: game.home_team, awayTeam: game.away_team,
             commenceTime: game.commence_time, prices };
  });
}

function emptyPicks(extra = {}) {
  return { winner: [], spread: [], totals: [], team_totals: [], first_half: [],
           quarters: [], source: "pace-elo", unavailable: true,
           unavailableMarkets: unavailableMarkets(), ...extra };
}
function unavailableMarkets() {
  return {
    player_props: "Unavailable — no real player-prop data on the free plan. Never invented.",
  };
}

function buildPicks(schedule, oddsByGame, nowMs, competition = "NBA") {
  const cfg = CONFIGS[competition] || CONFIGS.NBA;
  const { results, fixtures } = schedule;
  const upcoming = fixtures
    .filter(f => !f.date || new Date(f.date).getTime() >= nowMs - 3 * 3600 * 1000)
    .sort((a, b) => String(a.date || "").localeCompare(String(b.date || "")));
  // Need a real results sample; without it we show nothing, not market echo.
  if (!upcoming.length || results.length < cfg.minResults) return null;
  const groups = { winner: [], spread: [], totals: [], team_totals: [], first_half: [], quarters: [] };
  for (const f of upcoming.slice(0, 15)) {
    const pred = predictGame(f.home, f.away, results, { matchDate: f.date, league: competition, config: cfg });
    const oddsEntry = (oddsByGame || []).find(o =>
      namesMatch(o.homeTeam, f.home) && namesMatch(o.awayTeam, f.away));
    const picks = predictionToPicks(pred, oddsEntry?.prices || {}, f.id);
    for (const g of Object.keys(groups)) groups[g].push(...picks[g]);
  }
  for (const g of Object.values(groups)) g.sort((a, b) => b.probability - a.probability);
  return { ...groups, source: "pace-elo", sampleSize: results.length,
           fixtures: upcoming.length, unavailableMarkets: unavailableMarkets() };
}

const yyyymmdd = (d) => d.toISOString().slice(0, 10).replace(/-/g, "");
async function defaultFetchSchedule(competition = "NBA") {
  if (competition === "NCAAB") {
    // One cached call: last 60 days of results + next 7 days fixtures.
    const from = new Date(Date.now() - 60 * 86400000);
    const to = new Date(Date.now() + 7 * 86400000);
    const res = await axios.get(NCAA_SCOREBOARD_URL, {
      timeout: 20000,
      params: { dates: `${yyyymmdd(from)}-${yyyymmdd(to)}`, limit: 1000 },
    });
    return parseNcaaScoreboard(res.data);
  }
  const res = await axios.get(SCHEDULE_URL, { timeout: 15000 });
  return parseSchedule(res.data);
}
async function defaultFetchOdds(competition = "NBA") {
  const apiKey = process.env.ODDS_API_KEY;
  if (!apiKey) return [];
  const cfg = CONFIGS[competition] || CONFIGS.NBA;
  const res = await axios.get(`${ODDS_BASE}/${cfg.oddsKey}/odds`, {
    timeout: 15000,
    params: { apiKey, regions: "us", markets: "h2h,spreads,totals", oddsFormat: "decimal" },
  });
  return parseBookmakerOdds(res.data);
}

const refreshInFlight = new Map();
async function refreshPicks(competition, deps) {
  if (refreshInFlight.has(competition)) return refreshInFlight.get(competition);
  const slug = competition.toLowerCase();
  const task = (async () => {
    const schedule = await deps.fetchSchedule(competition);
    if (!schedule || !schedule.results?.length) throw new Error("no basketball schedule data");
    await deps.cache.set(`${slug}-schedule`, schedule, RAW_TTL_MS);
    let odds = [];
    const oddsEntry = await deps.cache.get(`${slug}-bookmaker-odds`);
    if (oddsEntry && !oddsEntry.stale) odds = oddsEntry.data;
    else {
      try {
        odds = await deps.fetchOdds(competition);
        if (odds.length) await deps.cache.set(`${slug}-bookmaker-odds`, odds, RAW_TTL_MS);
        else if (oddsEntry) odds = oddsEntry.data;
      } catch { odds = oddsEntry ? oddsEntry.data : []; }
    }
    const out = buildPicks(schedule, odds, deps.now(), competition);
    if (!out) return null;
    await deps.cache.set(`${slug}-picks`, out, PICKS_TTL_MS);
    return out;
  })();
  refreshInFlight.set(competition, task);
  task.then(() => refreshInFlight.delete(competition), () => refreshInFlight.delete(competition));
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
async function getBasketballTopPicks(competition = "NBA", deps = {}) {
  const d = {
    cache: deps.cache || persistentCache,
    fetchSchedule: deps.fetchSchedule || defaultFetchSchedule,
    fetchOdds: deps.fetchOdds || defaultFetchOdds,
    now: deps.now || (() => Date.now()),
  };
  competition = String(competition || "NBA").toUpperCase();
  if (!SUPPORTED_COMPETITIONS.includes(competition)) {
    // NBA + NCAA only, and zero API calls for anything else.
    return emptyPicks({ competition,
      reason: `${competition} is not covered. Basketball is NBA + NCAA only.` });
  }
  const slug = competition.toLowerCase();
  const entry = await d.cache.get(`${slug}-picks`);
  if (entry && !entry.stale) return withCacheMeta(entry.data, entry, null);
  if (entry && entry.ageMs <= STALE_WHILE_REVALIDATE_MS) {
    refreshPicks(competition, d).catch(() => {});
    return withCacheMeta(entry.data, entry, null);
  }
  try {
    const fresh = await refreshPicks(competition, d);
    if (fresh) return withCacheMeta(fresh, { stale: false, ageMs: 0, source: "live", storedAt: d.now() }, null);
    if (entry && entry.ageMs <= MAX_STALE_MS) return withCacheMeta(entry.data, entry, "no-upcoming-fixtures");
    return emptyPicks({ competition, reason: `No upcoming ${CONFIGS[competition].label} games with enough data right now.` });
  } catch (e) {
    if (entry && entry.ageMs <= MAX_STALE_MS)
      return withCacheMeta(entry.data, entry, "upstream-error");
    const raw = await d.cache.get(`${slug}-schedule`);
    if (raw && raw.ageMs <= MAX_STALE_MS) {
      const rebuilt = buildPicks(raw.data, [], d.now(), competition);
      if (rebuilt) return withCacheMeta(rebuilt, raw, "upstream-error");
    }
    return emptyPicks({ competition,
      reason: "Basketball data temporarily unavailable. Nothing invented." });
  }
}

module.exports = {
  getBasketballTopPicks, predictGame, predictionToPicks, buildForm,
  headToHead, expectedMarginTotal, parseSchedule, parseNcaaScoreboard, parseBookmakerOdds,
  buildPicks, confidenceScore, SUPPORTED_COMPETITIONS, CONFIGS,
};
