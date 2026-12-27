"use strict";
/* Real table tennis engine — WTT senior singles (MS + WS) only.
   Model: player Elo seeded by the official ITTF/WTT senior singles
   ranking prior + recent real official WTT singles results (per-game
   scores from the public WTT static feed, no key) -> per-set win
   probability -> exact best-of-3/5/7 set-score distribution ->
   winner / set handicap / total sets. Total points convolves the
   set distribution with the per-set total-points distribution
   observed in those same real game scores, shrunk to a sane prior
   (model-derived, labelled model-fair). Cached 12h raw / 6h picks
   in the persistent cache, stale-while-revalidate, stale-on-error.
   The Odds API (existing ODDS_API_KEY) only for real bookmaker
   winner prices/value when an active table-tennis key exists —
   handicap/total-sets/total-points units are not documented there,
   so they stay model-fair, never mislabelled. Doubles, youth and
   team events are excluded. Player props: no real prop data on the
   free feed, unavailable, labelled, never invented. Before an
   event's draw is published the feed has no fixtures (404), so the
   engine says so honestly instead of inventing matches. */
const axios = require("axios");
const { persistentCache } = require("../services/persistentCache");

const SUPPORTED_COMPETITIONS = ["MS", "WS"];
const WTT_BASE = process.env.WTT_TABLE_TENNIS_BASE ||
  "https://wtt-web-frontdoor-cthahjeqhbh6aqe3.a01.azurefd.net";
const ODDS_BASE = "https://api.the-odds-api.com/v4/sports";
const PICKS_TTL_MS = 6 * 3600 * 1000;
const EMPTY_TTL_MS = 1 * 3600 * 1000; // re-check for a published draw hourly
const RAW_TTL_MS = 12 * 3600 * 1000;
const MAX_STALE_MS = 7 * 24 * 3600 * 1000;
const STALE_WHILE_REVALIDATE_MS = 24 * 3600 * 1000;
const MIN_RESULTS = 20;

/* ---------- names / rankings ---------- */
function normalizeName(name) {
  return String(name || "").toLowerCase().normalize("NFD")
    .replace(/[̀-ͯ]/g, "").replace(/[^a-z0-9 ]/g, " ")
    .replace(/\s+/g, " ").trim();
}
/* WTT names are "SURNAME Given"; bookmakers/rankings may flip the
   order, so compare token sets, not raw strings. */
function namesMatch(a, b) {
  const na = normalizeName(a), nb = normalizeName(b);
  if (!na || !nb) return false;
  if (na === nb) return true;
  const ta = na.split(" ").sort().join(" "), tb = nb.split(" ").sort().join(" ");
  if (ta === tb) return true;
  const sa = new Set(na.split(" ")), sb = new Set(nb.split(" "));
  const shared = [...sb].filter(t => sa.has(t)).length;
  return shared >= Math.min(2, sb.size) && shared >= Math.min(2, sa.size);
}

function rankingPriorElo(rank) {
  if (!(rank > 0)) return 1420;
  return Math.max(1280, Math.min(1780, 1780 - 170 * Math.log10(rank)));
}

/* SEN_SINGLES.json: { Result: [ { SubEventCode MS|WS|MDI|WDI|XDI,
   IttfId, PlayerName, CurrentRank, RankingPointsYTD } ] }.
   Only MS/WS are kept; competitorId in match cards is the IttfId. */
function parseRankings(data) {
  const rows = Array.isArray(data) ? data : (data?.Result || []);
  const rankings = { MS: {}, WS: {} };
  for (const r of rows) {
    const code = String(r.SubEventCode || "").toUpperCase();
    if (!SUPPORTED_COMPETITIONS.includes(code)) continue;
    const rank = Number(r.CurrentRank);
    if (!(rank > 0) || !r.PlayerName) continue;
    const entry = { rank, name: r.PlayerName, id: r.IttfId ? String(r.IttfId) : null,
                    points: Number(r.RankingPointsYTD) || null };
    if (entry.id) rankings[code][`id:${entry.id}`] = entry;
    rankings[code][normalizeName(r.PlayerName)] = entry;
  }
  return rankings;
}
function lookupRanking(rankings, competition, name, id) {
  const pool = (rankings && rankings[competition]) || {};
  if (id && pool[`id:${id}`]) return pool[`id:${id}`];
  if (pool[normalizeName(name)]) return pool[normalizeName(name)];
  for (const [key, entry] of Object.entries(pool))
    if (!key.startsWith("id:") && namesMatch(entry.name, name)) return entry;
  return null;
}

/* ---------- Elo / form ---------- */
function recencyWeight(playedOn, today) {
  if (!playedOn) return 0.7;
  const ageDays = Math.max(0, (today - new Date(playedOn)) / 86400000);
  if (!Number.isFinite(ageDays)) return 0.7;
  return Math.pow(0.5, ageDays / 150);
}

function buildForm(results, rankings = {}, competition = "MS", today = new Date()) {
  const forms = new Map();
  const get = (player, id) => {
    if (!forms.has(player)) {
      const r = lookupRanking(rankings, competition, player, id);
      forms.set(player, {
        player, id: id || null, played: 0, wins: 0, losses: 0,
        setsWon: 0, setsLost: 0, pointsWon: 0, pointsLost: 0,
        elo: rankingPriorElo(r?.rank), rank: r?.rank ?? null, lastResults: [],
      });
    }
    return forms.get(player);
  };
  const sorted = [...results].sort((a, b) =>
    String(a.playedOn || "").localeCompare(String(b.playedOn || "")));
  for (const r of sorted) {
    if (r.void || r.homeSets == null || r.awaySets == null ||
        r.homeSets === r.awaySets) continue;
    const home = get(r.home, r.homeId), away = get(r.away, r.awayId);
    const w = recencyWeight(r.playedOn, today);
    const homeWon = r.homeSets > r.awaySets;
    for (const [t, won, sw, sl, pw, pl] of [
      [home, homeWon, r.homeSets, r.awaySets, r.homePoints || 0, r.awayPoints || 0],
      [away, !homeWon, r.awaySets, r.homeSets, r.awayPoints || 0, r.homePoints || 0]]) {
      t.played += 1; t.setsWon += sw; t.setsLost += sl;
      t.pointsWon += pw; t.pointsLost += pl;
      if (won) t.wins += 1; else t.losses += 1;
      t.lastResults.push(won ? "W" : "L");
    }
    const expectedHome = 1 / (1 + Math.pow(10, -(home.elo - away.elo) / 400));
    const k = 30 * (0.7 + 0.12 * Math.abs(r.homeSets - r.awaySets)) * w;
    const delta = k * ((homeWon ? 1 : 0) - expectedHome);
    home.elo += delta; away.elo -= delta;
  }
  for (const t of forms.values())
    t.formString = t.lastResults.slice(-5).join("") || "no recent data";
  return forms;
}

function headToHead(results, home, away) {
  const meetings = results.filter(r => !r.void &&
    ((r.home === home && r.away === away) || (r.home === away && r.away === home)));
  const homeWins = meetings.filter(r =>
    (r.home === home && r.homeSets > r.awaySets) ||
    (r.away === home && r.awaySets > r.homeSets)).length;
  return { meetings: meetings.length, homeWins, awayWins: meetings.length - homeWins };
}

function blankForm(player, rankings = {}, competition = "MS", id = null) {
  const r = lookupRanking(rankings, competition, player, id);
  return { player, id, played: 0, wins: 0, losses: 0, setsWon: 0, setsLost: 0,
           pointsWon: 0, pointsLost: 0, elo: rankingPriorElo(r?.rank),
           rank: r?.rank ?? null, formString: "no recent data" };
}

/* Per-set win probability: Elo gap scaled down to set level (sets
   are noisier than matches), shrunk by sample, nudged by H2H. */
function setWinProbability(homeForm, awayForm, h2h) {
  const sample = Math.min(homeForm.played || 0, awayForm.played || 0);
  const shrink = 0.55 + 0.45 * (sample / (sample + 5));
  const gap = (homeForm.elo - awayForm.elo) * shrink * 0.5;
  let p = 1 / (1 + Math.pow(10, -gap / 400));
  if (h2h && h2h.meetings >= 2) {
    const h2hRate = (h2h.homeWins + 1) / (h2h.meetings + 2);
    p = 0.88 * p + 0.12 * h2hRate;
  }
  return Math.max(0.30, Math.min(0.70, p)); // sets stay noisy: cap extremes
}

/* Per-set total-points distribution. Prior weights over set totals
   (winner 11+, loser usually 4–9, deuce sets 20+) shrunk with the
   totals actually observed in recent official game scores. */
const SET_POINTS_PRIOR = (() => {
  const weights = {};
  for (let total = 11; total <= 34; total++) {
    weights[total] = total < 20
      ? Math.exp(-((total - 17.5) ** 2) / 18)
      : 0.55 * Math.exp(-(total - 20) / 3.2);
  }
  const sum = Object.values(weights).reduce((a, b) => a + b, 0);
  for (const k of Object.keys(weights)) weights[k] /= sum;
  return weights;
})();

function setPointsDistribution(results) {
  const counts = {}; let n = 0;
  for (const r of results || []) {
    if (r.void) continue;
    for (const g of r.games || []) {
      const total = g[0] + g[1];
      if (total >= 11 && total <= 60) { counts[total] = (counts[total] || 0) + 1; n++; }
    }
  }
  const alpha = 200; // prior strength in observed sets
  const dist = {};
  const totals = new Set([...Object.keys(SET_POINTS_PRIOR), ...Object.keys(counts)]);
  for (const t of totals)
    dist[t] = ((counts[t] || 0) + alpha * (SET_POINTS_PRIOR[t] || 0)) / (n + alpha);
  return dist;
}

function convolve(dist, times) {
  let out = { 0: 1 };
  for (let i = 0; i < times; i++) {
    const next = {};
    for (const [a, pa] of Object.entries(out))
      for (const [b, pb] of Object.entries(dist)) {
        const k = Number(a) + Number(b);
        next[k] = (next[k] || 0) + pa * pb;
      }
    out = next;
  }
  return out;
}

/* Exact match distribution: negative-binomial set scores for a
   best-of-N, each expanded by the total-points convolution for the
   number of sets played. */
function matchDistribution(pSet, bestOf = 5, pointsDist = SET_POINTS_PRIOR) {
  const setsToWin = Math.floor(bestOf / 2) + 1;
  const q = 1 - pSet;
  const choose = (n, k) => {
    let r = 1; for (let i = 0; i < k; i++) r = r * (n - i) / (i + 1); return r;
  };
  const setScores = [];
  for (let loser = 0; loser < setsToWin; loser++) {
    const ways = choose(setsToWin - 1 + loser, loser);
    setScores.push({ homeSets: setsToWin, awaySets: loser,
                     margin: setsToWin - loser,
                     prob: ways * pSet ** setsToWin * q ** loser });
    setScores.push({ homeSets: loser, awaySets: setsToWin,
                     margin: loser - setsToWin,
                     prob: ways * q ** setsToWin * pSet ** loser });
  }
  const pointsBySets = {};
  const finals = [];
  for (const s of setScores) {
    const played = s.homeSets + s.awaySets;
    if (!pointsBySets[played]) pointsBySets[played] = convolve(pointsDist, played);
    for (const [total, pp] of Object.entries(pointsBySets[played]))
      finals.push({ homeSets: s.homeSets, awaySets: s.awaySets,
                    totalSets: played, totalPoints: Number(total),
                    margin: s.margin, prob: s.prob * pp });
  }
  const homeWin = setScores.filter(s => s.homeSets > s.awaySets)
    .reduce((sum, s) => sum + s.prob, 0);
  const expectedSets = setScores.reduce((sum, s) =>
    sum + s.prob * (s.homeSets + s.awaySets), 0);
  const expectedPoints = finals.reduce((sum, f) => sum + f.prob * f.totalPoints, 0);
  return { finals, setScores, homeWin, expectedSets, expectedPoints };
}

function confidenceScore(probability, sampleSize) {
  let score = probability;
  if (sampleSize < 8) score -= 0.12; else if (sampleSize < 20) score -= 0.05;
  let level = score >= 0.75 ? 5 : score >= 0.65 ? 4 : score >= 0.55 ? 3 : score >= 0.45 ? 2 : 1;
  if (sampleSize < 8) level = Math.min(level, 2);
  else if (sampleSize < 20) level = Math.min(level, 3);
  return level;
}
function confidenceLabel(probability, sampleSize) {
  const s = confidenceScore(probability, sampleSize);
  return s >= 5 ? "Elite" : s === 4 ? "Strong" : s === 3 ? "Medium" : "Low";
}

function predictMatch(home, away, results, opts = {}) {
  const competition = opts.competition || "MS";
  const rankings = opts.rankings || {};
  const forms = buildForm(results, rankings, competition, opts.today || new Date());
  const homeForm = forms.get(home) || blankForm(home, rankings, competition, opts.homeId);
  const awayForm = forms.get(away) || blankForm(away, rankings, competition, opts.awayId);
  const h2h = headToHead(results, home, away);
  const bestOf = [3, 5, 7].includes(opts.bestOf) ? opts.bestOf : 5;
  const pSet = setWinProbability(homeForm, awayForm, h2h);
  const pointsDist = opts.pointsDist || setPointsDistribution(results);
  const dist = matchDistribution(pSet, bestOf, pointsDist);
  return {
    home, away, competition, matchDate: opts.matchDate || "",
    tournament: opts.tournament || "", stage: opts.stage || "", bestOf,
    pSet, ...dist,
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
  const groups = { winner: [], set_handicap: [], total_sets: [], total_points: [] };
  const id = matchId || `${pred.home}|${pred.away}|${pred.matchDate}`;
  const push = (group, key, label, p, bookOdds) => {
    if (!(p > 0.05 && p < 0.95)) return; // extreme legs filtered
    const fairOdds = Math.round((1 / p) * 100) / 100;
    groups[group].push({
      matchId: id, homeTeam: pred.home, awayTeam: pred.away,
      matchDate: pred.matchDate, competition: pred.competition,
      sport: "tabletennis", tournament: pred.tournament, stage: pred.stage,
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
      expectedSets: Math.round(pred.expectedSets * 10) / 10,
      expectedPoints: Math.round(pred.expectedPoints),
      bestOf: pred.bestOf,
      sampleSize: pred.sampleSize, h2h: pred.h2h,
      homeForm: pred.homeForm, awayForm: pred.awayForm,
      homeElo: pred.homeElo, awayElo: pred.awayElo,
      homeRank: pred.homeRank, awayRank: pred.awayRank,
    });
  };
  const probMarginOver = (line) => pred.setScores
    .filter(f => f.margin > line).reduce((s, f) => s + f.prob, 0);
  const probSetsOver = (line) => pred.setScores
    .filter(f => (f.homeSets + f.awaySets) > line).reduce((s, f) => s + f.prob, 0);
  const probPointsOver = (line) => pred.finals
    .filter(f => f.totalPoints > line).reduce((s, f) => s + f.prob, 0);

  push("winner", "tt_winner_home", `Win: ${pred.home}`, pred.homeWin, bookPrices.winner_home);
  push("winner", "tt_winner_away", `Win: ${pred.away}`, 1 - pred.homeWin, bookPrices.winner_away);

  /* Set handicap, exact from the set-score distribution. Margin is
     an integer and lines are x.5, so complements are exact. */
  for (const line of [1.5, 2.5, 3.5]) {
    if (line >= pred.bestOf) continue;
    push("set_handicap", `tt_set_hcap_home_-${line}`,
      `Set Handicap: ${pred.home} -${line}`, probMarginOver(line), null);
    push("set_handicap", `tt_set_hcap_away_+${line}`,
      `Set Handicap: ${pred.away} +${line}`, 1 - probMarginOver(line), null);
    push("set_handicap", `tt_set_hcap_away_-${line}`,
      `Set Handicap: ${pred.away} -${line}`, 1 - probMarginOver(-line), null);
    push("set_handicap", `tt_set_hcap_home_+${line}`,
      `Set Handicap: ${pred.home} +${line}`, probMarginOver(-line), null);
  }

  const setsLines = pred.bestOf === 7 ? [4.5, 5.5, 6.5]
    : pred.bestOf === 3 ? [2.5] : [3.5, 4.5];
  for (const line of setsLines) {
    push("total_sets", `tt_total_sets_over_${line}`, `Over ${line} Sets`,
      probSetsOver(line), null);
    push("total_sets", `tt_total_sets_under_${line}`, `Under ${line} Sets`,
      1 - probSetsOver(line), null);
  }

  const base = Math.floor(pred.expectedPoints) + 0.5;
  for (const offset of [-10, -5, 0, 5, 10]) {
    const line = base + offset;
    if (line < 30.5) continue;
    push("total_points", `tt_total_points_over_${line}`, `Over ${line} Points`,
      probPointsOver(line), null);
    push("total_points", `tt_total_points_under_${line}`, `Under ${line} Points`,
      1 - probPointsOver(line), null);
  }

  for (const g of Object.values(groups)) g.sort((a, b) => b.probability - a.probability);
  return groups;
}

/* ---------- WTT feed parsing (exported for tests) ---------- */
function parseSubEventCodes(event) {
  let subs = event?.subEvents;
  if (typeof subs === "string") { try { subs = JSON.parse(subs); } catch { subs = []; } }
  return (Array.isArray(subs) ? subs : [])
    .map(s => String(s.subEventCode || "").toUpperCase()).filter(Boolean);
}

/* Senior singles events only: MS + WS present, no youth events.
   Recent events feed Elo/results; current/upcoming (21d) feed
   fixtures. One event can be in both windows (in progress). */
function selectEvents(listData, nowMs, caps = {}) {
  const rows = (Array.isArray(listData) ? listData : [])
    .map(e => ({ id: e.eventId, name: String(e.eventName || "").trim(),
                 start: e.startDateTime || "", end: e.endDateTime || "",
                 tier: e.event_Tier_name || "", codes: parseSubEventCodes(e) }))
    .filter(e => e.id && e.start && e.end &&
      e.codes.includes("MS") && e.codes.includes("WS") &&
      !/youth/i.test(e.name) && !/youth/i.test(e.tier));
  const recent = rows
    .filter(e => new Date(e.end).getTime() >= nowMs - 150 * 86400000 &&
                 new Date(e.start).getTime() <= nowMs + 86400000)
    .sort((a, b) => String(b.end).localeCompare(String(a.end)))
    .slice(0, caps.recent ?? 10);
  const upcoming = rows
    .filter(e => new Date(e.end).getTime() >= nowMs - 86400000 &&
                 new Date(e.start).getTime() <= nowMs + 21 * 86400000)
    .sort((a, b) => String(a.start).localeCompare(String(b.start)))
    .slice(0, caps.upcoming ?? 4);
  const byId = new Map();
  for (const e of [...recent, ...upcoming]) byId.set(String(e.id), e);
  return { events: [...byId.values()], recent, upcoming };
}

/* "12/13/2026 13:00:00" (UTC) -> ISO string, or null. */
function parseWttUtc(value) {
  const m = String(value || "").match(
    /^(\d{1,2})\/(\d{1,2})\/(\d{4})\s+(\d{1,2}):(\d{2})(?::(\d{2}))?/);
  if (!m) return null;
  const d = new Date(Date.UTC(+m[3], +m[1] - 1, +m[2], +m[4], +m[5], +(m[6] || 0)));
  return Number.isFinite(d.getTime()) ? d.toISOString() : null;
}

/* "9-11,11-8,...,0-0" -> [[9,11],[11,8]] with padded 0-0 removed. */
function parseGameScores(value) {
  return String(value || "").split(",").map(s => s.trim()).filter(Boolean)
    .map(s => s.split("-").map(Number))
    .filter(([h, a]) => Number.isFinite(h) && Number.isFinite(a) && !(h === 0 && a === 0));
}

function isRealPlayerName(name) {
  const n = String(name || "").trim();
  return !!n && !n.includes("/") && !/^(tbd|bye|winner|loser|qualifier)\b/i.test(n);
}

/* Official-result rows for one event -> singles results + fixtures.
   A completed result must have game scores that add up to the
   overall set score with the winner reaching the sets needed;
   anything else with an overall score (walkover/retirement) is a
   void result for grading and never feeds Elo. Rows with no score
   and a future start are fixtures; TBD/bye rows are skipped. */
function parseOfficialResults(rows, event = {}, nowMs = Date.now()) {
  const results = [], fixtures = [];
  for (const row of Array.isArray(rows) ? rows : []) {
    const card = row?.match_card;
    if (!card) continue;
    const sub = String(card.subEventName || "");
    const competition = sub === "Men's Singles" ? "MS"
      : sub === "Women's Singles" ? "WS" : null;
    if (!competition) continue; // doubles/team/youth excluded
    const comps = card.competitiors || card.competitors || [];
    if (comps.length !== 2) continue;
    const home = String(comps[0].competitiorName || comps[0].competitorName || "").trim();
    const away = String(comps[1].competitiorName || comps[1].competitorName || "").trim();
    if (!isRealPlayerName(home) || !isRealPlayerName(away)) continue;
    const homeId = comps[0].competitiorId || comps[0].competitorId || null;
    const awayId = comps[1].competitiorId || comps[1].competitorId || null;
    const bestOfRaw = Number(card.matchConfig?.bestOfXGames);
    const bestOf = [3, 5, 7].includes(bestOfRaw) ? bestOfRaw : null;
    const date = parseWttUtc(card.matchDateTime?.startDateUTC);
    const stage = String(card.subEventDescription || "").split(" - ").slice(1).join(" - ");
    const matchId = `${event.id || card.eventId || ""}-${row.documentCode || card.documentCode || `${home}|${away}|${date}`}`;
    const games = parseGameScores(card.gameScores || card.resultsGameScores);
    const overall = String(card.overallScores || card.resultOverallScores || "")
      .match(/^(\d+)-(\d+)$/);
    const base = { matchId, competition, home, away,
                   homeId: homeId ? String(homeId) : null,
                   awayId: awayId ? String(awayId) : null,
                   tournament: event.name || "", stage, bestOf };
    if (overall) {
      const homeSets = Number(overall[1]), awaySets = Number(overall[2]);
      const derivedHome = games.filter(([h, a]) => h > a).length;
      const derivedAway = games.filter(([h, a]) => a > h).length;
      const setsToWin = bestOf ? Math.floor(bestOf / 2) + 1 : Math.max(homeSets, awaySets);
      const complete = games.length === homeSets + awaySets &&
        derivedHome === homeSets && derivedAway === awaySets &&
        Math.max(homeSets, awaySets) >= setsToWin && homeSets !== awaySets &&
        games.every(([h, a]) => Math.max(h, a) >= 11 && Math.abs(h - a) >= 2);
      if (complete) {
        results.push({ ...base, playedOn: date, homeSets, awaySets, games,
          homePoints: games.reduce((s, g) => s + g[0], 0),
          awayPoints: games.reduce((s, g) => s + g[1], 0) });
      } else {
        results.push({ ...base, playedOn: date, homeSets, awaySets,
                       homePoints: null, awayPoints: null, games: [], void: true });
      }
    } else if (date && new Date(date).getTime() >= nowMs - 3 * 3600 * 1000 && bestOf) {
      fixtures.push({ ...base, id: matchId, date });
    }
  }
  return { results, fixtures };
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
    player_props: "Unavailable — no real player-prop data on the free plan. Never invented.",
  };
}
function emptyPicks(extra = {}) {
  return { winner: [], set_handicap: [], total_sets: [], total_points: [],
           source: "elo", unavailable: true,
           unavailableMarkets: unavailableMarkets(), ...extra };
}

function buildPicks(data, oddsByMatch, nowMs, competition = "MS") {
  const results = (data?.results || [])
    .filter(r => r.competition === competition && !r.void);
  const fixtures = (data?.fixtures || [])
    .filter(f => f.competition === competition &&
      f.date && new Date(f.date).getTime() >= nowMs - 3 * 3600 * 1000)
    .sort((a, b) => String(a.date).localeCompare(String(b.date)));
  if (results.length < MIN_RESULTS)
    return emptyPicks({ competition,
      reason: "Not enough recent official WTT singles results yet. Nothing invented." });
  if (!fixtures.length) {
    const next = (data?.upcomingEvents || [])[0];
    return emptyPicks({ competition,
      reason: next
        ? `No published draw/schedule for ${next.name} in the official WTT feed yet. Nothing invented.`
        : "No upcoming WTT senior singles fixtures with a published draw right now. Nothing invented." });
  }
  const rankings = data.rankings || {};
  const pointsDist = setPointsDistribution(results);
  const groups = { winner: [], set_handicap: [], total_sets: [], total_points: [] };
  let used = 0;
  for (const f of fixtures.slice(0, 24)) {
    const pred = predictMatch(f.home, f.away, results,
      { competition, matchDate: f.date, tournament: f.tournament,
        stage: f.stage, bestOf: f.bestOf, rankings, pointsDist,
        homeId: f.homeId, awayId: f.awayId });
    const known = (played, rank) => played >= 1 || rank != null;
    if (!known(pred.homePlayed, pred.homeRank) ||
        !known(pred.awayPlayed, pred.awayRank)) continue;
    const oddsEntry = (oddsByMatch || []).find(o =>
      (namesMatch(o.homeTeam, f.home) && namesMatch(o.awayTeam, f.away)) ||
      (namesMatch(o.homeTeam, f.away) && namesMatch(o.awayTeam, f.home)));
    let prices = oddsEntry?.prices || {};
    if (oddsEntry && namesMatch(oddsEntry.homeTeam, f.away) &&
        !namesMatch(oddsEntry.homeTeam, f.home))
      prices = { winner_home: prices.winner_away, winner_away: prices.winner_home };
    const picks = predictionToPicks(pred, prices, f.id);
    for (const g of Object.keys(groups)) groups[g].push(...picks[g]);
    used += 1;
  }
  if (!used)
    return emptyPicks({ competition,
      reason: "Published fixtures have too little player data to model honestly yet." });
  for (const g of Object.values(groups)) g.sort((a, b) => b.probability - a.probability);
  return { ...groups, source: "elo", sampleSize: results.length,
           fixtures: used, unavailableMarkets: unavailableMarkets() };
}

/* ---------- Data fetching (cached, freemium) ---------- */
async function defaultFetchData(nowMs = Date.now()) {
  const [eventsRes, rankingsRes] = await Promise.all([
    axios.get(`${WTT_BASE}/websitestaticapifiles/general/wtt_upcoming_only_events_list.json`,
      { timeout: 30000 }),
    axios.get(`${WTT_BASE}/ranking/SEN_SINGLES.json`, { timeout: 30000 })
      .catch(() => ({ data: null })),
  ]);
  const { events, upcoming } = selectEvents(eventsRes.data, nowMs);
  const results = [], fixtures = [], seen = new Set();
  let fetched = 0;
  // Static files, fetched in parallel; one event failing (or a 404
  // for an unpublished draw) never kills the rest.
  await Promise.all(events.map(async (event) => {
    try {
      const res = await axios.get(
        `${WTT_BASE}/websitearchivedresults/${event.id}/officialresult/officialresult.json`,
        { timeout: 30000 });
      fetched += 1;
      const parsed = parseOfficialResults(res.data, event, nowMs);
      for (const r of parsed.results)
        if (!seen.has(r.matchId)) { seen.add(r.matchId); results.push(r); }
      for (const f of parsed.fixtures)
        if (!seen.has(f.matchId)) { seen.add(f.matchId); fixtures.push(f); }
    } catch (e) {
      if (e.response?.status === 404) fetched += 1; // draw not published yet
    }
  }));
  if (!fetched && events.length) throw new Error("no WTT event data");
  results.sort((a, b) => String(b.playedOn || "").localeCompare(String(a.playedOn || "")));
  return {
    results: results.slice(0, 1200), fixtures,
    rankings: parseRankings(rankingsRes.data),
    upcomingEvents: upcoming.map(e => ({ id: e.id, name: e.name, start: e.start })),
  };
}

async function defaultFetchOdds() {
  const apiKey = process.env.ODDS_API_KEY;
  if (!apiKey) return [];
  const list = await axios.get(`${ODDS_BASE}/`, { timeout: 15000, params: { apiKey } });
  const keys = (Array.isArray(list.data) ? list.data : [])
    .filter(s => s.active && /table_?tennis/i.test(String(s.key)))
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
async function refreshPicks(competition, deps) {
  const flightKey = `tt-${competition}`;
  if (refreshInFlight.has(flightKey)) return refreshInFlight.get(flightKey);
  const task = (async () => {
    let data = null;
    const rawEntry = await deps.cache.get("wtt-tabletennis-data");
    if (rawEntry && !rawEntry.stale) data = rawEntry.data;
    else {
      data = await deps.fetchData(deps.now());
      if (!data || !data.results?.length) throw new Error("no table tennis data");
      await deps.cache.set("wtt-tabletennis-data", data, RAW_TTL_MS);
    }
    let odds = [];
    const oddsEntry = await deps.cache.get("wtt-tabletennis-odds");
    if (oddsEntry && !oddsEntry.stale) odds = oddsEntry.data;
    else {
      try {
        odds = await deps.fetchOdds();
        if (odds.length) await deps.cache.set("wtt-tabletennis-odds", odds, RAW_TTL_MS);
        else if (oddsEntry) odds = oddsEntry.data;
      } catch { odds = oddsEntry ? oddsEntry.data : []; }
    }
    const out = buildPicks(data, odds, deps.now(), competition);
    await deps.cache.set(`wtt-tabletennis-picks-${competition.toLowerCase()}`,
      out, out.unavailable ? EMPTY_TTL_MS : PICKS_TTL_MS);
    return out;
  })();
  refreshInFlight.set(flightKey, task);
  task.then(() => refreshInFlight.delete(flightKey),
            () => refreshInFlight.delete(flightKey));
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

async function getTableTennisTopPicks(competition = "MS", deps = {}) {
  const d = {
    cache: deps.cache || persistentCache,
    fetchData: deps.fetchData || defaultFetchData,
    fetchOdds: deps.fetchOdds || defaultFetchOdds,
    now: deps.now || (() => Date.now()),
  };
  competition = String(competition || "MS").toUpperCase();
  if (!SUPPORTED_COMPETITIONS.includes(competition)) {
    return emptyPicks({ competition,
      reason: `${competition} is not covered. Table tennis is WTT men's/women's singles (MS/WS) only.` });
  }
  const picksKey = `wtt-tabletennis-picks-${competition.toLowerCase()}`;
  const entry = await d.cache.get(picksKey);
  if (entry && !entry.stale) return withCacheMeta(entry.data, entry, null);
  if (entry && entry.ageMs <= STALE_WHILE_REVALIDATE_MS) {
    refreshPicks(competition, d).catch(() => {});
    return withCacheMeta(entry.data, entry, null);
  }
  try {
    const fresh = await refreshPicks(competition, d);
    return withCacheMeta(fresh,
      { stale: false, ageMs: 0, source: "live", storedAt: d.now() }, null);
  } catch (e) {
    if (entry && entry.ageMs <= MAX_STALE_MS)
      return withCacheMeta(entry.data, entry, "upstream-error");
    const raw = await d.cache.get("wtt-tabletennis-data");
    if (raw && raw.ageMs <= MAX_STALE_MS) {
      const rebuilt = buildPicks(raw.data, [], d.now(), competition);
      if (!rebuilt.unavailable) return withCacheMeta(rebuilt, raw, "upstream-error");
    }
    return emptyPicks({ competition,
      reason: "Table tennis data temporarily unavailable. Nothing invented." });
  }
}

module.exports = {
  getTableTennisTopPicks, predictMatch, predictionToPicks, buildForm,
  headToHead, setWinProbability, matchDistribution, setPointsDistribution,
  rankingPriorElo, parseRankings, selectEvents, parseOfficialResults,
  parseGameScores, parseWttUtc, parseBookmakerOdds, buildPicks,
  confidenceScore, SUPPORTED_COMPETITIONS,
};
