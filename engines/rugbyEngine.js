"use strict";
/* Real rugby engine (union + league) — replaces the old
   market-echo + cosmetic-boost engines (implied probability
   dressed up as a model).
   Model: recency-weighted points for/against, margin Elo,
   head-to-head, rest and home advantage -> expected points
   per team -> Normal margin / total distributions, calibrated
   separately for union and league scoring levels. Winner is
   3-way (union draws are real; league draws are rare but
   priced, never assumed away). Half-time markets are DERIVED
   from the first-half points share (labelled derived in the
   UI) and graded from real ESPN half linescores (period 1 =
   half-time score; period values are per-half points and sum
   to the final — verified against the live feed). No
   try-scorer / player-prop markets: unavailable on free
   data, labelled, never invented.
   Data (freemium): ESPN public rugby scoreboards (no key,
   season-year windows, cached 12h in the persistent cache)
   for results + fixtures incl. half linescores; The Odds API
   (existing ODDS_API_KEY, active rugby keys discovered via
   the quota-free sports list and capped at one matching key,
   cached 12h) only for real bookmaker prices / value — never
   as the probability itself. No random odds/confidence, no
   market echo. */
const axios = require("axios");
const { persistentCache } = require("../services/persistentCache");

const ESPN_BASE = process.env.ESPN_RUGBY_BASE ||
  "https://site.api.espn.com/apis/site/v2/sports";
const ODDS_BASE = "https://api.the-odds-api.com/v4/sports";

/* Competition configs. avg = points per team per match
   (live-feed averages Dec 2026: Top 14 ~25, Premiership ~29,
   URC ~25, Champions Cup ~30, Super Rugby ~29, NRL ~24). */
const COMPETITIONS = {
  TOP14: { sport: "rugbyunion", label: "Top 14", espnSport: "rugby",
    espnLeague: "270559", avg: 25, marginSd: 16, totalSd: 13,
    homeAdv: 2.4, minResults: 40, oddsRegions: "uk,eu",
    oddsKeywords: ["top_14", "top14"] },
  SIXNATIONS: { sport: "rugbyunion", label: "Six Nations", espnSport: "rugby",
    espnLeague: "180659", avg: 26, marginSd: 15, totalSd: 12.5,
    homeAdv: 2.0, minResults: 12, oddsRegions: "uk,eu",
    oddsKeywords: ["six_nations", "sixnations"] },
  PREMIERSHIP: { sport: "rugbyunion", label: "Premiership", espnSport: "rugby",
    espnLeague: "267979", avg: 28, marginSd: 16.5, totalSd: 13.5,
    homeAdv: 2.2, minResults: 40, oddsRegions: "uk,eu",
    oddsKeywords: ["premiership"] },
  URC: { sport: "rugbyunion", label: "United Rugby Championship",
    espnSport: "rugby", espnLeague: "270557", avg: 25, marginSd: 16,
    totalSd: 13, homeAdv: 2.4, minResults: 40, oddsRegions: "uk,eu",
    oddsKeywords: ["united_rugby", "_urc", "urc_"] },
  CHAMPIONS: { sport: "rugbyunion", label: "Champions Cup", espnSport: "rugby",
    espnLeague: "271937", avg: 29, marginSd: 17, totalSd: 14,
    homeAdv: 2.2, minResults: 24, oddsRegions: "uk,eu",
    oddsKeywords: ["champions_cup", "european_champions"] },
  SUPERRUGBY: { sport: "rugbyunion", label: "Super Rugby Pacific",
    espnSport: "rugby", espnLeague: "242041", avg: 28, marginSd: 16.5,
    totalSd: 13.5, homeAdv: 2.2, minResults: 30, oddsRegions: "au,uk",
    oddsKeywords: ["super_rugby"] },
  NRL: { sport: "rugbyleague", label: "NRL", espnSport: "rugby-league",
    espnLeague: "3", avg: 24, marginSd: 15, totalSd: 12,
    homeAdv: 1.8, minResults: 60, oddsRegions: "au,uk",
    oddsKeywords: ["nrl", "rugby_league"] },
};
const SUPPORTED_COMPETITIONS = Object.keys(COMPETITIONS);
const UNION_COMPETITIONS = SUPPORTED_COMPETITIONS
  .filter(c => COMPETITIONS[c].sport === "rugbyunion");
const PICKS_TTL_MS = 6 * 3600 * 1000;
const RAW_TTL_MS = 12 * 3600 * 1000;
const MAX_STALE_MS = 7 * 24 * 3600 * 1000;
const STALE_WHILE_REVALIDATE_MS = 24 * 3600 * 1000;
const HT_SHARE = 0.46; // first half scores slightly less than second

/* ---------- Normal distribution ---------- */
function normCdf(x) {
  const t = 1 / (1 + 0.2316419 * Math.abs(x));
  const poly = t * (0.319381530 + t * (-0.356563782 + t * (1.781477937 +
    t * (-1.821255978 + t * 1.330274429))));
  const p = 1 - Math.exp(-x * x / 2) / Math.sqrt(2 * Math.PI) * poly;
  return x >= 0 ? p : 1 - p;
}
/* P(integer-valued X > line) with continuity correction:
   half lines are exact; integer lines push on equality, so the
   win side starts half a point past the line. */
function probOver(mu, sd, line) {
  const threshold = Number.isInteger(line) ? line + 0.5 : line;
  return 1 - normCdf((threshold - mu) / sd);
}
function probUnder(mu, sd, line) {
  const threshold = Number.isInteger(line) ? line - 0.5 : line;
  return normCdf((threshold - mu) / sd);
}

/* ---------- Form / scoring / Elo ---------- */
function recencyWeight(playedOn, today) {
  if (!playedOn) return 0.7;
  const ageDays = Math.max(0, (today - new Date(playedOn)) / 86400000);
  if (!Number.isFinite(ageDays)) return 0.7;
  return Math.pow(0.5, ageDays / 150); // club + international calendars
}

function buildForm(results, today = new Date(), cfg = COMPETITIONS.TOP14) {
  const forms = new Map();
  const get = (team) => {
    if (!forms.has(team)) forms.set(team, {
      team, played: 0, wins: 0, draws: 0, losses: 0,
      pointsFor: 0, pointsAgainst: 0, weight: 0, elo: 1500,
      lastResults: [], lastPlayedOn: null,
    });
    return forms.get(team);
  };
  const sorted = [...results].sort((a, b) =>
    String(a.playedOn || "").localeCompare(String(b.playedOn || "")));
  for (const r of sorted) {
    const home = get(r.home), away = get(r.away);
    const w = recencyWeight(r.playedOn, today);
    for (const [t, pf, pa] of [[home, r.homeScore, r.awayScore],
                               [away, r.awayScore, r.homeScore]]) {
      t.played += 1; t.pointsFor += pf * w; t.pointsAgainst += pa * w;
      t.weight += w;
      if (pf > pa) t.wins += 1; else if (pf === pa) t.draws += 1;
      else t.losses += 1;
      t.lastResults.push(pf > pa ? "W" : pf === pa ? "D" : "L");
      if (r.playedOn && (!t.lastPlayedOn || r.playedOn > t.lastPlayedOn))
        t.lastPlayedOn = r.playedOn;
    }
    // Home advantage ~40 Elo points; margin K capped (blowouts lie).
    const expectedHome = 1 / (1 + Math.pow(10, -(home.elo + 40 - away.elo) / 400));
    const actualHome = r.homeScore > r.awayScore ? 1
      : r.homeScore === r.awayScore ? 0.5 : 0;
    const mov = Math.min(Math.abs(r.homeScore - r.awayScore), 35);
    const k = 16 * Math.pow(Math.max(mov, 1), 0.3);
    const delta = k * (actualHome - expectedHome);
    home.elo += delta; away.elo -= delta;
  }
  let totPf = 0, totW = 0;
  for (const t of forms.values()) { totPf += t.pointsFor; totW += t.weight; }
  const leagueAvg = totW > 0 ? totPf / totW : cfg.avg;
  for (const t of forms.values()) {
    const priorW = 3; // shrink thin samples toward league average
    t.offence = (t.pointsFor + leagueAvg * priorW) / (t.weight + priorW);
    t.defence = (t.pointsAgainst + leagueAvg * priorW) / (t.weight + priorW);
    t.net = t.offence - t.defence;
    t.pace = (t.offence + t.defence) / 2; // scoring environment per team
    t.formString = t.lastResults.slice(-5).join("") || "no recent data";
  }
  return { forms, leagueAvg };
}

function headToHead(results, home, away) {
  const meetings = results.filter(r =>
    (r.home === home && r.away === away) || (r.home === away && r.away === home));
  const marginFor = (r) => r.home === home ? r.homeScore - r.awayScore
                                           : r.awayScore - r.homeScore;
  return {
    meetings: meetings.length,
    homeWins: meetings.filter(r => marginFor(r) > 0).length,
    awayWins: meetings.filter(r => marginFor(r) < 0).length,
    draws: meetings.filter(r => marginFor(r) === 0).length,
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

/* Expected points per team. */
function expectedPoints(home, away, h2h, opts = {}) {
  const cfg = opts.config || COMPETITIONS.TOP14;
  const sample = Math.min(home.played || 0, away.played || 0);
  const shrink = sample / (sample + 8); // thin data -> trust ratings less
  const netDiff = (home.net - away.net) * (0.4 + 0.6 * shrink);
  const eloMargin = ((home.elo - away.elo) / 22) * (0.4 + 0.6 * shrink);
  let margin = 0.55 * netDiff + 0.45 * eloMargin +
    (opts.neutralSite ? 0 : cfg.homeAdv);
  const rh = restDays(home, opts.matchDate), ra = restDays(away, opts.matchDate);
  // Short turnaround (<5 days) is the real rugby rest effect.
  const restAdj = (r) => r == null ? 0 : r < 5 ? -0.9 : r >= 14 ? 0.3 : 0;
  margin += restAdj(rh) - restAdj(ra);
  let total = home.pace + away.pace;
  if (h2h && h2h.meetings >= 2) {
    if (h2h.avgMargin != null) margin = 0.9 * margin + 0.1 * h2h.avgMargin;
    if (h2h.avgTotal) total = 0.9 * total + 0.1 * h2h.avgTotal;
  }
  margin = Math.max(-34, Math.min(34, margin));
  total = Math.max(cfg.avg * 2 - 16, Math.min(cfg.avg * 2 + 18, total));
  const clamp = (v) => Math.max(6, Math.min(50, v));
  return {
    expectedHome: clamp((total + margin) / 2),
    expectedAway: clamp((total - margin) / 2),
    restHome: rh, restAway: ra,
  };
}

function confidenceScore(probability, sampleSize) {
  let score = probability;
  if (sampleSize < 12) score -= 0.12; else if (sampleSize < 24) score -= 0.05;
  let level = score >= 0.75 ? 5 : score >= 0.65 ? 4 : score >= 0.55 ? 3
    : score >= 0.45 ? 2 : 1;
  if (sampleSize < 12) level = Math.min(level, 2);
  else if (sampleSize < 24) level = Math.min(level, 3);
  return level;
}
function confidenceLabel(probability, sampleSize) {
  const s = confidenceScore(probability, sampleSize);
  return s >= 5 ? "Elite" : s === 4 ? "Strong" : s === 3 ? "Medium" : "Low";
}

function predictGame(home, away, results, opts = {}) {
  const competition = String(opts.competition || "TOP14").toUpperCase();
  const cfg = COMPETITIONS[competition] || COMPETITIONS.TOP14;
  const { forms, leagueAvg } = buildForm(results, opts.today || new Date(), cfg);
  const homeForm = forms.get(home) || blankForm(home, leagueAvg);
  const awayForm = forms.get(away) || blankForm(away, leagueAvg);
  const h2h = headToHead(results, home, away);
  const { expectedHome, expectedAway, restHome, restAway } =
    expectedPoints(homeForm, awayForm, h2h, { ...opts, config: cfg });
  return {
    home, away, competition, sport: cfg.sport, league: cfg.label,
    matchDate: opts.matchDate || "", neutralSite: !!opts.neutralSite,
    expectedHome, expectedAway,
    expectedTotal: expectedHome + expectedAway,
    expectedMargin: expectedHome - expectedAway,
    sampleSize: (homeForm.played || 0) + (awayForm.played || 0),
    h2h, leagueAvg, config: cfg,
    homeForm: homeForm.formString, awayForm: awayForm.formString,
    homeElo: Math.round(homeForm.elo), awayElo: Math.round(awayForm.elo),
    restHome, restAway,
  };
}

/* Market probabilities from Normal margin/total. Margin and
   total treated as independent (standard rugby approximation);
   team totals use each team's own mean with SD = totalSd/√2. */
function marketProbabilities(expectedHome, expectedAway, cfg) {
  const margin = expectedHome - expectedAway;
  const total = expectedHome + expectedAway;
  const teamSd = cfg.totalSd / Math.SQRT2;
  const htMargin = margin * HT_SHARE, htTotal = total * HT_SHARE;
  const htMarginSd = cfg.marginSd * Math.sqrt(HT_SHARE);
  const htTotalSd = cfg.totalSd * Math.sqrt(HT_SHARE);
  const threeWay = (mu, sd) => ({
    home: 1 - normCdf((0.5 - mu) / sd),
    draw: normCdf((0.5 - mu) / sd) - normCdf((-0.5 - mu) / sd),
    away: normCdf((-0.5 - mu) / sd),
  });
  const ft = threeWay(margin, cfg.marginSd);
  const ht = threeWay(htMargin, htMarginSd);
  return {
    winHome: ft.home, draw: ft.draw, winAway: ft.away,
    htWinHome: ht.home, htDraw: ht.draw, htWinAway: ht.away,
    // team point p covers when (team margin) + p > 0; integer
    // lines push on equality (continuity-corrected win prob).
    handicapCover: (team, point) => {
      const mu = team === "home" ? margin : -margin;
      const threshold = Number.isInteger(point) ? -point + 0.5 : -point;
      return 1 - normCdf((threshold - mu) / cfg.marginSd);
    },
    htHandicapCover: (team, point) => {
      const mu = team === "home" ? htMargin : -htMargin;
      const threshold = Number.isInteger(point) ? -point + 0.5 : -point;
      return 1 - normCdf((threshold - mu) / htMarginSd);
    },
    totalOver: (line) => probOver(total, cfg.totalSd, line),
    totalUnder: (line) => probUnder(total, cfg.totalSd, line),
    teamTotalOver: (team, line) =>
      probOver(team === "home" ? expectedHome : expectedAway, teamSd, line),
    teamTotalUnder: (team, line) =>
      probUnder(team === "home" ? expectedHome : expectedAway, teamSd, line),
    htTotalOver: (line) => probOver(htTotal, htTotalSd, line),
    htTotalUnder: (line) => probUnder(htTotal, htTotalSd, line),
  };
}

const fmtLine = (n) => (n > 0 ? `+${n}` : `${n}`);
const snapHalf = (n) => Math.round(n - 0.5) + 0.5; // nearest x.5

/* bookPrices: { winner_home, winner_draw, winner_away,
     spread: [{team:'home'|'away', point, price}] (handicap),
     totals: [{side:'over'|'under', point, price}] } real only. */
function predictionToPicks(pred, bookPrices = {}, matchId = null) {
  const cfg = pred.config;
  const prefix = cfg.sport === "rugbyleague" ? "rl" : "ru";
  const groups = { winner: [], handicap: [], totals: [], team_totals: [],
                   half_time: [] };
  const id = matchId || `${pred.home}|${pred.away}|${pred.matchDate}`;
  const push = (group, key, label, p, bookOdds, minProb = 0.05) => {
    if (!(p >= minProb && p <= 0.95)) return; // no trivial extreme legs
    const fairOdds = Math.round((1 / p) * 100) / 100;
    groups[group].push({
      matchId: id, homeTeam: pred.home, awayTeam: pred.away,
      matchDate: pred.matchDate, competition: pred.competition,
      sport: cfg.sport, market: label, marketKey: key, group,
      probability: Math.round(p * 1000) / 10,
      adjustedProbability: (p * 100).toFixed(1),
      impliedProbability: bookOdds ? ((1 / bookOdds) * 100).toFixed(1) : null,
      confidence: confidenceLabel(p, pred.sampleSize),
      confidenceScore: confidenceScore(p, pred.sampleSize),
      odds: bookOdds || fairOdds,
      oddsSource: bookOdds ? "bookmaker" : "model-fair",
      fairOdds,
      value: bookOdds ? Math.round((p * bookOdds - 1) * 1000) / 1000 : null,
      expectedHomePoints: Math.round(pred.expectedHome * 10) / 10,
      expectedAwayPoints: Math.round(pred.expectedAway * 10) / 10,
      expectedTotal: Math.round(pred.expectedTotal * 10) / 10,
      sampleSize: pred.sampleSize, h2h: pred.h2h,
      homeForm: pred.homeForm, awayForm: pred.awayForm,
      homeElo: pred.homeElo, awayElo: pred.awayElo,
      restHome: pred.restHome, restAway: pred.restAway,
    });
  };
  const mp = marketProbabilities(pred.expectedHome, pred.expectedAway, cfg);

  // Winner 3-way (draw priced, never assumed away).
  push("winner", `${prefix}_winner_home`, `Win: ${pred.home}`,
    mp.winHome, bookPrices.winner_home);
  // Draw is a real ~1-3% outcome: shown, but never a safe leg.
  push("winner", `${prefix}_winner_draw`, "Draw",
    mp.draw, bookPrices.winner_draw, 0.005);
  push("winner", `${prefix}_winner_away`, `Win: ${pred.away}`,
    mp.winAway, bookPrices.winner_away);

  // Handicap: model lines around the expected margin plus any
  // real bookmaker lines (book price attached where it exists).
  const bookSpreads = bookPrices.spread || [];
  const bookPrice = (team, point) =>
    bookSpreads.find(s => s.team === team && s.point === point)?.price || null;
  const homePoints = new Set();
  for (const delta of [-7, 0, 7])
    homePoints.add(-snapHalf(pred.expectedMargin + delta));
  for (const s of bookSpreads)
    homePoints.add(s.team === "home" ? s.point : -s.point);
  for (const point of [...homePoints].sort((a, b) => a - b)) {
    push("handicap", `${prefix}_handicap_home_${point > 0 ? "+" : ""}${point}`,
      `Handicap: ${pred.home} ${fmtLine(point)}`,
      mp.handicapCover("home", point), bookPrice("home", point));
    push("handicap", `${prefix}_handicap_away_${-point > 0 ? "+" : ""}${-point}`,
      `Handicap: ${pred.away} ${fmtLine(-point)}`,
      mp.handicapCover("away", -point), bookPrice("away", -point));
  }

  // Game totals: model lines around the expected total + book lines.
  const bookTotals = bookPrices.totals || [];
  const totalLines = new Set([-14, -7, 0, 7]
    .map(d => snapHalf(pred.expectedTotal + d)));
  for (const t of bookTotals) totalLines.add(t.point);
  for (const line of [...totalLines].sort((a, b) => a - b)) {
    const over = bookTotals.find(t => t.side === "over" && t.point === line);
    const under = bookTotals.find(t => t.side === "under" && t.point === line);
    push("totals", `${prefix}_total_over_${line}`, `Over ${line} Points`,
      mp.totalOver(line), over?.price);
    push("totals", `${prefix}_total_under_${line}`, `Under ${line} Points`,
      mp.totalUnder(line), under?.price);
  }

  // Team totals (model lines only; bookmaker team totals are
  // not in the free Odds API markets we request).
  for (const [side, team, exp] of [["home", pred.home, pred.expectedHome],
                                   ["away", pred.away, pred.expectedAway]]) {
    for (const delta of [-7, 0, 7]) {
      const line = snapHalf(exp + delta);
      push("team_totals", `${prefix}_team_total_${side}_over_${line}`,
        `${team} Over ${line} Points`, mp.teamTotalOver(side, line), null);
      push("team_totals", `${prefix}_team_total_${side}_under_${line}`,
        `${team} Under ${line} Points`, mp.teamTotalUnder(side, line), null);
    }
  }

  // Half time (derived from first-half share, labelled in UI;
  // graded from real ESPN half linescores).
  push("half_time", `${prefix}_ht_winner_home`, `Half-Time Win: ${pred.home}`,
    mp.htWinHome, null);
  push("half_time", `${prefix}_ht_draw`, "Half-Time Draw", mp.htDraw, null, 0.005);
  push("half_time", `${prefix}_ht_winner_away`, `Half-Time Win: ${pred.away}`,
    mp.htWinAway, null);
  const htMargin = pred.expectedMargin * HT_SHARE;
  for (const delta of [-3.5, 3.5]) {
    const point = -snapHalf(htMargin + delta);
    push("half_time", `${prefix}_ht_handicap_home_${point > 0 ? "+" : ""}${point}`,
      `Half-Time Handicap: ${pred.home} ${fmtLine(point)}`,
      mp.htHandicapCover("home", point), null);
    push("half_time", `${prefix}_ht_handicap_away_${-point > 0 ? "+" : ""}${-point}`,
      `Half-Time Handicap: ${pred.away} ${fmtLine(-point)}`,
      mp.htHandicapCover("away", -point), null);
  }
  const htTotal = pred.expectedTotal * HT_SHARE;
  for (const delta of [-7, 0, 7]) {
    const line = snapHalf(htTotal + delta);
    push("half_time", `${prefix}_ht_total_over_${line}`,
      `Half-Time Over ${line} Points`, mp.htTotalOver(line), null);
    push("half_time", `${prefix}_ht_total_under_${line}`,
      `Half-Time Under ${line} Points`, mp.htTotalUnder(line), null);
  }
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

/* Half-time score from ESPN linescores: period 1 value is the
   first-half points (period values are per-half and sum to the
   final — verified live Dec 2026). Null when missing/implausible
   so HT grading never guesses. */
function halfTimeScore(competitor, finalScore) {
  const line = (competitor?.linescores || []).find(l => l.period === 1);
  const value = Number(line?.value);
  return Number.isFinite(value) && value >= 0 && value <= finalScore
    ? value : null;
}

/* Parse ESPN rugby scoreboard (free, no key) into results +
   fixtures. Draws kept (union); TBD teams and STATUS_TBD
   placeholder fixtures skipped. */
function parseRugbyScoreboard(data) {
  const results = [], fixtures = [];
  for (const ev of data?.events || []) {
    const comp = ev.competitions?.[0];
    const homeC = comp?.competitors?.find(c => c.homeAway === "home");
    const awayC = comp?.competitors?.find(c => c.homeAway === "away");
    const home = homeC?.team?.displayName, away = awayC?.team?.displayName;
    if (!home || !away || home === "TBD" || away === "TBD") continue;
    const date = ev.date || comp?.date || null;
    const hs = Number(homeC.score), as = Number(awayC.score);
    const completed = ev.status?.type?.completed === true ||
      comp?.status?.type?.completed === true;
    if (completed && Number.isFinite(hs) && Number.isFinite(as)) {
      results.push({
        matchId: ev.id || null, home, away, homeScore: hs, awayScore: as,
        playedOn: date,
        htHome: halfTimeScore(homeC, hs), htAway: halfTimeScore(awayC, as),
      });
    } else if (!completed && ev.status?.type?.name !== "STATUS_TBD") {
      fixtures.push({
        id: ev.id || `${home}|${away}|${date}`, home, away, date,
        neutralSite: comp?.neutralSite === true,
      });
    }
  }
  return { results, fixtures };
}

/* Real bookmaker prices incl. the draw outcome (best price per
   outcome across books; probability always stays the model's). */
function parseRugbyOdds(data) {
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
              : o.name === game.away_team ? "winner_away"
              : o.name === "Draw" ? "winner_draw" : null;
            if (key && (!prices[key] || o.price > prices[key]))
              prices[key] = o.price;
          } else if (market.key === "spreads" && o.point != null) {
            const team = o.name === game.home_team ? "home"
              : o.name === game.away_team ? "away" : null;
            if (!team) continue;
            const k = `${team}|${o.point}`;
            if (!bestSpread.has(k) || o.price > bestSpread.get(k).price)
              bestSpread.set(k, { team, point: o.point, price: o.price });
          } else if (market.key === "totals" && o.point != null) {
            const side = o.name === "Over" ? "over"
              : o.name === "Under" ? "under" : null;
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
  return { winner: [], handicap: [], totals: [], team_totals: [],
           half_time: [], source: "points-elo", unavailable: true,
           unavailableMarkets: unavailableMarkets(), ...extra };
}
function unavailableMarkets() {
  return {
    try_scorer: "Unavailable — no real try-scorer / player-prop data on the free plan. Never invented.",
  };
}

function buildPicks(schedule, oddsByGame, nowMs, competition = "TOP14") {
  const cfg = COMPETITIONS[competition] || COMPETITIONS.TOP14;
  const { results, fixtures } = schedule;
  const upcoming = fixtures
    .filter(f => f.date && new Date(f.date).getTime() >= nowMs - 3 * 3600 * 1000)
    .sort((a, b) => String(a.date).localeCompare(String(b.date)));
  if (!upcoming.length || results.length < cfg.minResults) return null;
  const groups = { winner: [], handicap: [], totals: [], team_totals: [],
                   half_time: [] };
  for (const f of upcoming.slice(0, 16)) {
    const pred = predictGame(f.home, f.away, results,
      { matchDate: f.date, neutralSite: f.neutralSite, competition });
    const oddsEntry = (oddsByGame || []).find(o =>
      namesMatch(o.homeTeam, f.home) && namesMatch(o.awayTeam, f.away));
    const picks = predictionToPicks(pred, oddsEntry?.prices || {}, f.id);
    for (const g of Object.keys(groups)) groups[g].push(...picks[g]);
  }
  for (const g of Object.values(groups))
    g.sort((a, b) => b.probability - a.probability);
  return { ...groups, source: "points-elo", sampleSize: results.length,
           fixtures: upcoming.length, unavailableMarkets: unavailableMarkets() };
}

async function defaultFetchSchedule(competition) {
  // Season-year windows (dates=YYYY): previous + current + next
  // year covers club seasons spanning New Year and international
  // tournaments whose last edition was ~10 months ago, in 3 calls,
  // then cached 12h — well inside freemium limits.
  const cfg = COMPETITIONS[competition];
  const url = `${ESPN_BASE}/${cfg.espnSport}/${cfg.espnLeague}/scoreboard`;
  const now = new Date();
  const byId = new Map();
  for (const year of [now.getUTCFullYear() - 1, now.getUTCFullYear(),
                      now.getUTCFullYear() + 1]) {
    const res = await axios.get(url, {
      timeout: 20000, params: { dates: String(year), limit: 1000 },
    });
    const parsed = parseRugbyScoreboard(res.data);
    for (const r of parsed.results)
      byId.set(`r|${r.matchId || `${r.home}|${r.away}|${r.playedOn}`}`, r);
    for (const f of parsed.fixtures) byId.set(`f|${f.id}`, f);
  }
  const nowMs = now.getTime();
  const results = [...byId.values()]
    .filter(x => x.homeScore != null &&
      new Date(x.playedOn).getTime() >= nowMs - 400 * 86400000)
    .sort((a, b) => String(a.playedOn).localeCompare(String(b.playedOn)))
    .slice(-320);
  const fixtures = [...byId.values()].filter(x => x.homeScore == null &&
    new Date(x.date).getTime() <= nowMs + 35 * 86400000);
  return { results, fixtures };
}

async function defaultFetchOdds(competition) {
  const apiKey = process.env.ODDS_API_KEY;
  if (!apiKey) return [];
  const cfg = COMPETITIONS[competition];
  // Quota-free sports list first; fetch only the one active rugby
  // key that matches this competition (cap credits, cached 12h).
  const list = await axios.get(ODDS_BASE, { timeout: 15000, params: { apiKey } });
  const match = (list.data || []).find(s => s.active &&
    String(s.key).startsWith("rugby") &&
    cfg.oddsKeywords.some(k => String(s.key).includes(k)));
  if (!match) return [];
  const res = await axios.get(`${ODDS_BASE}/${match.key}/odds`, {
    timeout: 15000,
    params: { apiKey, regions: cfg.oddsRegions,
              markets: "h2h,spreads,totals", oddsFormat: "decimal" },
  });
  return parseRugbyOdds(res.data);
}

const refreshInFlight = new Map();
async function refreshPicks(competition, deps) {
  if (refreshInFlight.has(competition)) return refreshInFlight.get(competition);
  const slug = competition.toLowerCase();
  const task = (async () => {
    // Raw schedule cached 12h: reuse it instead of refetching
    // ESPN on every 6h picks refresh.
    let schedule = null;
    const rawEntry = await deps.cache.get(`${slug}-rugby-schedule`);
    if (rawEntry && !rawEntry.stale) schedule = rawEntry.data;
    else {
      schedule = await deps.fetchSchedule(competition);
      if (!schedule || !schedule.results?.length)
        throw new Error("no rugby schedule data");
      await deps.cache.set(`${slug}-rugby-schedule`, schedule, RAW_TTL_MS);
    }
    let odds = [];
    const oddsEntry = await deps.cache.get(`${slug}-rugby-odds`);
    if (oddsEntry && !oddsEntry.stale) odds = oddsEntry.data;
    else {
      try {
        odds = await deps.fetchOdds(competition);
        if (odds.length)
          await deps.cache.set(`${slug}-rugby-odds`, odds, RAW_TTL_MS);
        else if (oddsEntry) odds = oddsEntry.data;
      } catch { odds = oddsEntry ? oddsEntry.data : []; }
    }
    const out = buildPicks(schedule, odds, deps.now(), competition);
    if (!out) return null;
    await deps.cache.set(`${slug}-rugby-picks`, out, PICKS_TTL_MS);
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

/* deps injectable for tests: { cache, fetchSchedule, fetchOdds, now } */
async function getRugbyTopPicks(competition = "TOP14", deps = {}) {
  const d = {
    cache: deps.cache || persistentCache,
    fetchSchedule: deps.fetchSchedule || defaultFetchSchedule,
    fetchOdds: deps.fetchOdds || defaultFetchOdds,
    now: deps.now || (() => Date.now()),
  };
  competition = String(competition || "TOP14").toUpperCase();
  if (!COMPETITIONS[competition]) {
    return emptyPicks({ competition,
      reason: `${competition} is not covered. Rugby union: ${UNION_COMPETITIONS.join(", ")}; rugby league: NRL.` });
  }
  const slug = competition.toLowerCase();
  const entry = await d.cache.get(`${slug}-rugby-picks`);
  if (entry && !entry.stale) return withCacheMeta(entry.data, entry, null);
  if (entry && entry.ageMs <= STALE_WHILE_REVALIDATE_MS) {
    refreshPicks(competition, d).catch(() => {});
    return withCacheMeta(entry.data, entry, null);
  }
  try {
    const fresh = await refreshPicks(competition, d);
    if (fresh) return withCacheMeta(fresh,
      { stale: false, ageMs: 0, source: "live", storedAt: d.now() }, null);
    if (entry && entry.ageMs <= MAX_STALE_MS)
      return withCacheMeta(entry.data, entry, "no-upcoming-fixtures");
    return emptyPicks({ competition,
      reason: `No upcoming ${COMPETITIONS[competition].label} matches with enough data right now (off-season or fixtures not published).` });
  } catch (e) {
    if (entry && entry.ageMs <= MAX_STALE_MS)
      return withCacheMeta(entry.data, entry, "upstream-error");
    const raw = await d.cache.get(`${slug}-rugby-schedule`);
    if (raw && raw.ageMs <= MAX_STALE_MS) {
      const rebuilt = buildPicks(raw.data, [], d.now(), competition);
      if (rebuilt) return withCacheMeta(rebuilt, raw, "upstream-error");
    }
    return emptyPicks({ competition,
      reason: "Rugby data temporarily unavailable. Nothing invented." });
  }
}

async function getRugbyUnionTopPicks(competition = "TOP14", deps = {}) {
  competition = String(competition || "TOP14").toUpperCase();
  if (!UNION_COMPETITIONS.includes(competition))
    return emptyPicks({ competition,
      reason: `${competition} is not a covered rugby union competition.` });
  return getRugbyTopPicks(competition, deps);
}
async function getRugbyLeagueTopPicks(competition = "NRL", deps = {}) {
  competition = String(competition || "NRL").toUpperCase();
  if (competition !== "NRL")
    return emptyPicks({ competition,
      reason: `${competition} is not covered. Rugby league is NRL only.` });
  return getRugbyTopPicks("NRL", deps);
}

module.exports = {
  getRugbyTopPicks, getRugbyUnionTopPicks, getRugbyLeagueTopPicks,
  predictGame, predictionToPicks, buildForm, headToHead, expectedPoints,
  parseRugbyScoreboard, parseRugbyOdds, marketProbabilities, buildPicks,
  confidenceScore, COMPETITIONS, SUPPORTED_COMPETITIONS, UNION_COMPETITIONS,
};
