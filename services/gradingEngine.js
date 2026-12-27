"use strict";
/* ==========================================================
   ProPredict grading engine — pure logic, no I/O.

   Official record rules (honest by construction):
   - ONE official pick per match: the strongest GRADEABLE market
     the engine published, probability 55–92%, real sample size.
   - Recorded only BEFORE kickoff; never edited afterwards.
   - Graded only against real final results from the same free
     feeds the engines use. Markets the free feeds cannot settle
     (basketball periods, tennis 1st set, darts legs/180s/checkout,
     MMA method where the feed lacks it)
     are never official picks.
   - ROI counts flat 1-unit stakes at recorded BOOKMAKER odds
     only. Model-fair odds never inflate ROI.
========================================================== */
const crypto = require("crypto");

/* Groups whose markets can be settled from free-feed final scores. */
const GRADEABLE_GROUPS = {
  football: ["h2h", "double_chance", "totals", "btts", "team_totals", "half_time"],
  basketball: ["winner", "spread", "totals", "team_totals"],
  tennis: ["winner", "set_handicap", "total_games", "sets"],
  darts: ["winner"], // PDC feed has set score only: leg markets ungradeable
  // ESPN NFL linescores settle 1H/quarters too.
  nfl: ["winner", "spread", "totals", "team_totals", "first_half", "quarters"],
  // ESPN finish round/clock settles winner/rounds/distance; method
  // detail is missing for PFL (and some UFC finishes), so method
  // markets are display-only, never official.
  mma: ["winner", "rounds", "distance"],
  // ESPN NHL period linescores settle regulation + periods too.
  nhl: ["winner", "puck_line", "totals", "team_totals", "periods"],
  // ESPN MLB inning linescores settle first-5 too.
  mlb: ["winner", "run_line", "totals", "team_totals", "first_five"],
  // ESPN golf leaderboards settle winner/top-finish/make-cut/H2H.
  golf: ["winner", "top_finish", "make_cut", "head_to_head"],
  // ESPN rugby half linescores settle half-time markets too.
  rugbyunion: ["winner", "handicap", "totals", "team_totals", "half_time"],
  rugbyleague: ["winner", "handicap", "totals", "team_totals", "half_time"],
  // WTT official game scores settle sets + total points too.
  tabletennis: ["winner", "set_handicap", "total_sets", "total_points"],
};
const MIN_SAMPLE = { football: 6, basketball: 10, tennis: 4, darts: 4, nfl: 12, mma: 4, nhl: 20, mlb: 40, golf: 12, rugbyunion: 8, rugbyleague: 24, tabletennis: 8 };
const MIN_PROB = 55, MAX_PROB = 92;

function pickKey(sport, competition, matchId, marketKey) {
  return crypto.createHash("sha256")
    .update(`${sport}|${competition}|${matchId}|${marketKey}`).digest("hex").slice(0, 32);
}

/* Flatten grouped engine picks -> official picks (one per match).
   nowMs: only matches kicking off in the future are recorded, so a
   pick can never be "recorded" after its result is knowable. */
function selectOfficialPicks(sport, competition, grouped, nowMs = Date.now()) {
  const groups = GRADEABLE_GROUPS[sport] || [];
  const byMatch = new Map();
  for (const group of groups) {
    for (const pick of (grouped && grouped[group]) || []) {
      const prob = Number(pick.probability);
      if (!(prob >= MIN_PROB && prob <= MAX_PROB)) continue;
      if ((pick.sampleSize || 0) < (MIN_SAMPLE[sport] || 6)) continue;
      const kickoff = pick.matchDate ? new Date(pick.matchDate).getTime() : NaN;
      if (!Number.isFinite(kickoff) || kickoff <= nowMs) continue;
      const id = String(pick.matchId || `${pick.homeTeam}|${pick.awayTeam}|${pick.matchDate}`);
      const current = byMatch.get(id);
      if (!current || prob > current.probability)
        byMatch.set(id, { ...pick, group: pick.group || group, _matchId: id });
    }
  }
  return [...byMatch.values()].map(p => ({
    pick_key: pickKey(sport, competition, p._matchId, p.marketKey),
    sport, competition,
    match_id: p._matchId,
    home_team: p.homeTeam, away_team: p.awayTeam,
    match_date: new Date(p.matchDate).toISOString(),
    market_key: p.marketKey, market_label: p.market, market_group: p.group,
    probability: Math.round(Number(p.probability) * 10) / 10,
    odds: Number(p.odds) > 1 ? Number(p.odds) : null,
    odds_source: p.oddsSource === "bookmaker" ? "bookmaker" : "model-fair",
    confidence: p.confidence || null,
    sample_size: p.sampleSize || null,
    status: "pending", result: null, final_score: null,
    recorded_at: new Date(nowMs).toISOString(), graded_at: null,
  }));
}

/* ---------- grading one pick against a real final result ----------
   result shapes by sport:
   football:   { homeGoals, awayGoals, htHome?, htAway? }
   basketball: { homeScore, awayScore }
   tennis:     { homeSets, awaySets, homeGames, awayGames }
   darts:      { homeSets, awaySets } (set score; winner only)
   nfl:        { homeScore, awayScore, htHome?, htAway?,
                 homeQuarters?, awayQuarters? }
   mma:        { winnerSide, method?, finishRound?, finishClock?,
                 scheduledRounds, distance? }
   nhl:        { homeScore, awayScore, regHome?, regAway?,
                 homePeriods?, awayPeriods? } (final incl. OT/SO)
   mlb:        { homeScore, awayScore, f5Home?, f5Away? }
                 (final incl. extra innings)
   golf:       { position, tiedPosition, madeCut, totalStrokes,
                 totalsBySlug } (one entry per player; home_team is
                 the player, away_team the tournament)
   rugby*:     { homeScore, awayScore, htHome?, htAway? }
                 (union draws are real results)
   tabletennis:{ homeSets, awaySets, homePoints, awayPoints,
                 void? } (walkover/retirement voids, never guessed)
   Returns "win" | "loss" | "void" | null (cannot grade yet). */
const overUnder = (total, side, line) =>
  total === line ? "void" : (side === "over") === (total > line) ? "win" : "loss";

function gradeFootball(key, r) {
  let k = key, home = r.homeGoals, away = r.awayGoals;
  if (k.startsWith("ht_")) {
    if (r.htHome == null || r.htAway == null) return null;
    k = k.slice(3); home = r.htHome; away = r.htAway;
  }
  if (home == null || away == null) return null;
  const total = home + away;
  if (k === "home_win") return home > away ? "win" : "loss";
  if (k === "away_win") return away > home ? "win" : "loss";
  if (k === "draw") return home === away ? "win" : "loss";
  if (k === "home_or_draw") return home >= away ? "win" : "loss";
  if (k === "away_or_draw") return away >= home ? "win" : "loss";
  if (k === "home_or_away") return home !== away ? "win" : "loss";
  if (k === "btts_yes") return home > 0 && away > 0 ? "win" : "loss";
  if (k === "btts_no") return home === 0 || away === 0 ? "win" : "loss";
  let m = k.match(/^(home_|away_)?(over|under)_([\d.]+)$/);
  if (m) {
    const t = m[1] === "home_" ? home : m[1] === "away_" ? away : total;
    return overUnder(t, m[2], Number(m[3]));
  }
  return null;
}

function gradeBasketball(key, r) {
  const { homeScore: home, awayScore: away } = r;
  if (home == null || away == null) return null;
  const margin = home - away, total = home + away;
  if (key === "bb_winner_home") return margin > 0 ? "win" : "loss";
  if (key === "bb_winner_away") return margin < 0 ? "win" : "loss";
  let m = key.match(/^bb_spread_(home|away)_([+-]?[\d.]+)$/);
  if (m) { // home -5.5 covers when margin > 5.5; home +5.5 when margin > -5.5
    const covered = (m[1] === "home" ? margin : -margin) + Number(m[2]);
    return covered === 0 ? "void" : covered > 0 ? "win" : "loss";
  }
  m = key.match(/^bb_total_(over|under)_([\d.]+)$/);
  if (m) return overUnder(total, m[1], Number(m[2]));
  m = key.match(/^bb_team_total_(home|away)_(over|under)_([\d.]+)$/);
  if (m) return overUnder(m[1] === "home" ? home : away, m[2], Number(m[3]));
  return null; // periods: free feeds carry no period scores
}

function gradeTennis(key, r) {
  const { homeSets, awaySets, homeGames, awayGames } = r;
  if (homeSets == null || awaySets == null) return null;
  if (key === "tn_winner_home") return homeSets > awaySets ? "win" : "loss";
  if (key === "tn_winner_away") return awaySets > homeSets ? "win" : "loss";
  let m = key.match(/^tn_set_hcap_(home|away)_([+-][\d.]+)$/);
  if (m) {
    const diff = (m[1] === "home" ? homeSets - awaySets : awaySets - homeSets)
      + Number(m[2]);
    return diff === 0 ? "void" : diff > 0 ? "win" : "loss";
  }
  m = key.match(/^tn_game_hcap_(home|away)_([+-]?[\d.]+)$/);
  if (m) {
    if (homeGames == null || awayGames == null) return null;
    const diff = (m[1] === "home" ? homeGames - awayGames : awayGames - homeGames)
      + Number(m[2]);
    return diff === 0 ? "void" : diff > 0 ? "win" : "loss";
  }
  m = key.match(/^tn_total_games_(over|under)_([\d.]+)$/);
  if (m) {
    if (homeGames == null || awayGames == null) return null;
    return overUnder(homeGames + awayGames, m[1], Number(m[2]));
  }
  m = key.match(/^tn_sets_(over|under)_([\d.]+)b?$/);
  if (m) return overUnder(homeSets + awaySets, m[1], Number(m[2]));
  return null; // 1st set: not in parsed results
}

function gradeDarts(key, r) {
  if (r.homeSets == null || r.awaySets == null) return null;
  if (key === "dt_winner_home") return r.homeSets > r.awaySets ? "win" : "loss";
  if (key === "dt_winner_away") return r.awaySets > r.homeSets ? "win" : "loss";
  return null; // leg markets need leg scores the free feed lacks
}

function gradeNfl(key, r) {
  const { homeScore: home, awayScore: away } = r;
  if (home == null || away == null) return null;
  const margin = home - away, total = home + away;
  if (key === "nf_winner_home") return margin > 0 ? "win" : "loss";
  if (key === "nf_winner_away") return margin < 0 ? "win" : "loss";
  let m = key.match(/^nf_spread_(home|away)_([+-]?[\d.]+)$/);
  if (m) { // home -3.5 covers when margin > 3.5; home +3.5 when margin > -3.5
    const covered = (m[1] === "home" ? margin : -margin) + Number(m[2]);
    return covered === 0 ? "void" : covered > 0 ? "win" : "loss";
  }
  m = key.match(/^nf_total_(over|under)_([\d.]+)$/);
  if (m) return overUnder(total, m[1], Number(m[2]));
  m = key.match(/^nf_team_total_(home|away)_(over|under)_([\d.]+)$/);
  if (m) return overUnder(m[1] === "home" ? home : away, m[2], Number(m[3]));
  // 1st half from real linescores (Q1+Q2).
  if (key.startsWith("nf_h1_")) {
    if (r.htHome == null || r.htAway == null) return null;
    const hMargin = r.htHome - r.htAway, hTotal = r.htHome + r.htAway;
    if (key === "nf_h1_winner_home") return hMargin > 0 ? "win" : hMargin === 0 ? "void" : "loss";
    if (key === "nf_h1_winner_away") return hMargin < 0 ? "win" : hMargin === 0 ? "void" : "loss";
    m = key.match(/^nf_h1_spread_(home|away)_([+-]?[\d.]+)$/);
    if (m) {
      const covered = (m[1] === "home" ? hMargin : -hMargin) + Number(m[2]);
      return covered === 0 ? "void" : covered > 0 ? "win" : "loss";
    }
    m = key.match(/^nf_h1_total_(over|under)_([\d.]+)$/);
    if (m) return overUnder(hTotal, m[1], Number(m[2]));
    return null;
  }
  // Quarters from real linescores.
  m = key.match(/^nf_q([1-4])_(winner_(home|away)|(over|under)_([\d.]+))$/);
  if (m) {
    const q = Number(m[1]) - 1;
    if (!r.homeQuarters || !r.awayQuarters) return null;
    const qh = r.homeQuarters[q], qa = r.awayQuarters[q];
    if (m[3]) return qh === qa ? "void"
      : (m[3] === "home") === (qh > qa) ? "win" : "loss";
    return overUnder(qh + qa, m[4], Number(m[5]));
  }
  // Quarter totals use nf_q{n}_total_over_{line} keys.
  m = key.match(/^nf_q([1-4])_total_(over|under)_([\d.]+)$/);
  if (m) {
    const q = Number(m[1]) - 1;
    if (!r.homeQuarters || !r.awayQuarters) return null;
    return overUnder(r.homeQuarters[q] + r.awayQuarters[q], m[2], Number(m[3]));
  }
  return null;
}

function gradeMma(key, r) {
  if (key === "mm_winner_home" || key === "mm_winner_away") {
    if (!r.winnerSide) return "void"; // draw / no contest
    return (key.endsWith("_home") ? "home" : "away") === r.winnerSide
      ? "win" : "loss";
  }
  let m = key.match(/^mm_method_(home|away)_(ko|submission|decision)$/);
  if (m) {
    if (!r.method || !r.winnerSide) return null; // feed lacks method: never guessed
    return r.winnerSide === m[1] && r.method === m[2] ? "win" : "loss";
  }
  m = key.match(/^mm_rounds_(over|under)_([\d.]+)$/);
  if (m) {
    if (r.finishRound == null || r.finishClock == null) return null;
    // Fight time in rounds: full rounds before + clock fraction.
    const lasted = (r.finishRound - 1) + Math.min(r.finishClock, 300) / 300;
    return overUnder(lasted, m[1], Number(m[2]));
  }
  if (key === "mm_distance_yes" || key === "mm_distance_no") {
    if (r.distance !== true && r.distance !== false) return null;
    return (key === "mm_distance_yes") === r.distance ? "win" : "loss";
  }
  return null;
}

function gradeNhl(key, r) {
  const { homeScore: home, awayScore: away } = r;
  if (home == null || away == null) return null;
  const margin = home - away, total = home + away;
  if (key === "nh_winner_home") return margin > 0 ? "win" : "loss";
  if (key === "nh_winner_away") return margin < 0 ? "win" : "loss";
  // Regulation 3-way from period linescores (periods 1-3).
  if (key.startsWith("nh_reg_")) {
    if (r.regHome == null || r.regAway == null) return null;
    if (key === "nh_reg_home") return r.regHome > r.regAway ? "win" : "loss";
    if (key === "nh_reg_away") return r.regAway > r.regHome ? "win" : "loss";
    if (key === "nh_reg_draw") return r.regHome === r.regAway ? "win" : "loss";
    return null;
  }
  let m = key.match(/^nh_puck_(home|away)_([+-]?[\d.]+)$/);
  if (m) { // home -1.5 covers on a 2+ final margin; +1.5 fails on a 2+ loss
    const covered = (m[1] === "home" ? margin : -margin) + Number(m[2]);
    return covered === 0 ? "void" : covered > 0 ? "win" : "loss";
  }
  m = key.match(/^nh_total_(over|under)_([\d.]+)$/);
  if (m) return overUnder(total, m[1], Number(m[2]));
  m = key.match(/^nh_team_total_(home|away)_(over|under)_([\d.]+)$/);
  if (m) return overUnder(m[1] === "home" ? home : away, m[2], Number(m[3]));
  // Periods from real linescores; period draw voids winner legs.
  m = key.match(/^nh_p([1-3])_(winner_(home|away)|draw|total_(over|under)_([\d.]+))$/);
  if (m) {
    const p = Number(m[1]) - 1;
    if (!r.homePeriods || !r.awayPeriods) return null;
    const ph = r.homePeriods[p], pa = r.awayPeriods[p];
    if (m[3]) return ph === pa ? "void"
      : (m[3] === "home") === (ph > pa) ? "win" : "loss";
    if (m[2] === "draw") return ph === pa ? "win" : "loss";
    return overUnder(ph + pa, m[4], Number(m[5]));
  }
  return null;
}

function gradeMlb(key, r) {
  const { homeScore: home, awayScore: away } = r;
  if (home == null || away == null) return null;
  const margin = home - away, total = home + away;
  if (key === "ml_winner_home") return margin > 0 ? "win" : "loss";
  if (key === "ml_winner_away") return margin < 0 ? "win" : "loss";
  let m = key.match(/^ml_run_(home|away)_([+-]?[\d.]+)$/);
  if (m) { // home -1.5 covers on a 2+ final margin; +1.5 fails on a 2+ loss
    const covered = (m[1] === "home" ? margin : -margin) + Number(m[2]);
    return covered === 0 ? "void" : covered > 0 ? "win" : "loss";
  }
  m = key.match(/^ml_total_(over|under)_([\d.]+)$/);
  if (m) return overUnder(total, m[1], Number(m[2]));
  m = key.match(/^ml_team_total_(home|away)_(over|under)_([\d.]+)$/);
  if (m) return overUnder(m[1] === "home" ? home : away, m[2], Number(m[3]));
  // First 5 innings from real linescores; F5 tie voids winner legs.
  if (key.startsWith("ml_f5_")) {
    if (r.f5Home == null || r.f5Away == null) return null;
    if (key === "ml_f5_winner_home") return r.f5Home > r.f5Away ? "win" : r.f5Home === r.f5Away ? "void" : "loss";
    if (key === "ml_f5_winner_away") return r.f5Away > r.f5Home ? "win" : r.f5Home === r.f5Away ? "void" : "loss";
    if (key === "ml_f5_draw") return r.f5Home === r.f5Away ? "win" : "loss";
    m = key.match(/^ml_f5_total_(over|under)_([\d.]+)$/);
    if (m) return overUnder(r.f5Home + r.f5Away, m[1], Number(m[2]));
    return null;
  }
  return null;
}

function gradeGolf(key, r) {
  if (!key || !key.startsWith("gf_")) return null;
  if (key.startsWith("gf_winner_")) {
    if (r.position == null) return null;
    return r.position === 1 ? "win" : "loss"; // playoff winner is order 1
  }
  let m = key.match(/^gf_top(5|10|20)_/);
  if (m) {
    if (r.tiedPosition == null) return r.madeCut === false ? "loss" : null;
    return r.tiedPosition <= Number(m[1]) ? "win" : "loss"; // ties included
  }
  if (key.startsWith("gf_make_cut_")) {
    if (r.madeCut !== true && r.madeCut !== false) return null;
    return r.madeCut ? "win" : "loss";
  }
  m = key.match(/^gf_h2h_(.+)$/);
  if (m) {
    const opp = r.totalsBySlug ? r.totalsBySlug[m[1]] : null;
    if (r.totalStrokes == null || opp == null) return null;
    return r.totalStrokes < opp ? "win"
      : r.totalStrokes === opp ? "void" : "loss";
  }
  return null;
}

function gradeRugby(key, r) {
  const { homeScore: home, awayScore: away } = r;
  if (home == null || away == null) return null;
  const margin = home - away, total = home + away;
  let m = key.match(/^r[ul]_winner_(home|draw|away)$/);
  if (m) return (m[1] === "home" && margin > 0) ||
    (m[1] === "draw" && margin === 0) ||
    (m[1] === "away" && margin < 0) ? "win" : "loss";
  m = key.match(/^r[ul]_handicap_(home|away)_([+-]?[\d.]+)$/);
  if (m) { // home -6.5 covers on a 7+ margin; integer lines push
    const covered = (m[1] === "home" ? margin : -margin) + Number(m[2]);
    return covered === 0 ? "void" : covered > 0 ? "win" : "loss";
  }
  m = key.match(/^r[ul]_total_(over|under)_([\d.]+)$/);
  if (m) return overUnder(total, m[1], Number(m[2]));
  m = key.match(/^r[ul]_team_total_(home|away)_(over|under)_([\d.]+)$/);
  if (m) return overUnder(m[1] === "home" ? home : away, m[2], Number(m[3]));
  // Half time from real ESPN half linescores; missing = never guessed.
  if (/^r[ul]_ht_/.test(key)) {
    if (r.htHome == null || r.htAway == null) return null;
    const hMargin = r.htHome - r.htAway, hTotal = r.htHome + r.htAway;
    m = key.match(/^r[ul]_ht_winner_(home|away)$/);
    if (m) return (m[1] === "home") === (hMargin > 0) && hMargin !== 0
      ? "win" : "loss";
    if (/^r[ul]_ht_draw$/.test(key)) return hMargin === 0 ? "win" : "loss";
    m = key.match(/^r[ul]_ht_handicap_(home|away)_([+-]?[\d.]+)$/);
    if (m) {
      const covered = (m[1] === "home" ? hMargin : -hMargin) + Number(m[2]);
      return covered === 0 ? "void" : covered > 0 ? "win" : "loss";
    }
    m = key.match(/^r[ul]_ht_total_(over|under)_([\d.]+)$/);
    if (m) return overUnder(hTotal, m[1], Number(m[2]));
    return null;
  }
  return null;
}

function gradeTableTennis(key, r) {
  if (r.void) return "void"; // walkover / retirement / incomplete scores
  if (r.homeSets == null || r.awaySets == null) return null;
  if (key === "tt_winner_home") return r.homeSets > r.awaySets ? "win" : "loss";
  if (key === "tt_winner_away") return r.awaySets > r.homeSets ? "win" : "loss";
  let m = key.match(/^tt_set_hcap_(home|away)_([+-][\d.]+)$/);
  if (m) {
    const diff = (m[1] === "home" ? r.homeSets - r.awaySets : r.awaySets - r.homeSets)
      + Number(m[2]);
    return diff === 0 ? "void" : diff > 0 ? "win" : "loss";
  }
  m = key.match(/^tt_total_sets_(over|under)_([\d.]+)$/);
  if (m) return overUnder(r.homeSets + r.awaySets, m[1], Number(m[2]));
  m = key.match(/^tt_total_points_(over|under)_([\d.]+)$/);
  if (m) {
    if (r.homePoints == null || r.awayPoints == null) return null;
    return overUnder(r.homePoints + r.awayPoints, m[1], Number(m[2]));
  }
  return null;
}

function gradePick(pick, result) {
  if (!pick || !result) return null;
  const key = pick.market_key || pick.marketKey;
  switch (pick.sport) {
    case "football": return gradeFootball(key, result);
    case "basketball": return gradeBasketball(key, result);
    case "tennis": return gradeTennis(key, result);
    case "darts": return gradeDarts(key, result);
    case "nfl": return gradeNfl(key, result);
    case "mma": return gradeMma(key, result);
    case "nhl": return gradeNhl(key, result);
    case "mlb": return gradeMlb(key, result);
    case "golf": return gradeGolf(key, result);
    case "rugbyunion":
    case "rugbyleague": return gradeRugby(key, result);
    case "tabletennis": return gradeTableTennis(key, result);
    default: return null;
  }
}

/* ---------- name matching for result lookup ---------- */
function normalizeName(name) {
  return String(name || "").toLowerCase().normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/\b(fc|cf|sc|afc|ac|ss|as|rc|cd|ud|sd|club|de|the)\b/g, "")
    .replace(/[^a-z0-9 ]/g, " ").replace(/\s+/g, " ").trim();
}
function namesMatch(a, b) {
  const na = normalizeName(a), nb = normalizeName(b);
  if (!na || !nb) return false;
  if (na === nb || na.includes(nb) || nb.includes(na)) return true;
  const ta = na.split(" "), tb = nb.split(" ");
  if (ta[ta.length - 1] === tb[tb.length - 1] && ta[0][0] === tb[0][0]) return true;
  return tb.filter(t => ta.includes(t)).length >= Math.min(2, tb.length);
}

/* Find the real result for a pick: exact match id first, then
   home/away names within ±2 days of the recorded kickoff. */
function findResult(pick, results) {
  const kickoff = new Date(pick.match_date).getTime();
  for (const r of results || []) {
    if (r.matchId != null && String(r.matchId) === String(pick.match_id)
        && namesMatch(r.home, pick.home_team) && namesMatch(r.away, pick.away_team)) return r;
  }
  let best = null, bestGap = Infinity;
  for (const r of results || []) {
    if (!namesMatch(r.home, pick.home_team) || !namesMatch(r.away, pick.away_team))
      continue;
    const gap = Math.abs(new Date(r.playedOn).getTime() - kickoff);
    if (Number.isFinite(gap) && gap <= 2 * 86400000 && gap < bestGap) {
      best = r; bestGap = gap;
    }
  }
  return best;
}

/* ---------- summary: accuracy, ROI, calibration ---------- */
function bucketStats(rows) {
  const settled = rows.filter(r => r.result === "win" || r.result === "loss");
  const wins = settled.filter(r => r.result === "win").length;
  // ROI: flat 1u, recorded bookmaker odds only.
  const priced = settled.filter(r => r.odds_source === "bookmaker" && r.odds > 1);
  const profit = priced.reduce((s, r) =>
    s + (r.result === "win" ? r.odds - 1 : -1), 0);
  return {
    picks: rows.length,
    pending: rows.filter(r => r.status === "pending").length,
    settled: settled.length,
    wins, losses: settled.length - wins,
    voids: rows.filter(r => r.result === "void").length,
    accuracy: settled.length ? Math.round(1000 * wins / settled.length) / 10 : null,
    avgProbability: settled.length
      ? Math.round(10 * settled.reduce((s, r) => s + Number(r.probability), 0)
          / settled.length) / 10 : null,
    roiPicks: priced.length,
    roi: priced.length ? Math.round(1000 * profit / priced.length) / 10 : null,
    profitUnits: priced.length ? Math.round(profit * 100) / 100 : null,
  };
}

function summarize(rows) {
  const all = rows || [];
  const bySport = {}, byMarket = {};
  for (const sport of [...new Set(all.map(r => r.sport))])
    bySport[sport] = bucketStats(all.filter(r => r.sport === sport));
  for (const group of [...new Set(all.map(r => r.market_group).filter(Boolean))])
    byMarket[group] = bucketStats(all.filter(r => r.market_group === group));
  const bands = [[55, 65], [65, 75], [75, 85], [85, 92.01]];
  const calibration = bands.map(([lo, hi]) => {
    const inBand = all.filter(r => Number(r.probability) >= lo
      && Number(r.probability) < hi);
    const s = bucketStats(inBand);
    return { band: `${lo}–${Math.floor(hi)}%`, settled: s.settled,
             predicted: s.avgProbability, actual: s.accuracy };
  });
  const overall = bucketStats(all);
  return {
    overall, bySport, byMarket, calibration,
    // Honest label: small samples prove nothing yet.
    building: overall.settled < 30,
    note: overall.settled === 0
      ? "Building the graded record — no settled picks yet. No accuracy claimed."
      : overall.settled < 30
        ? `Building the graded record — ${overall.settled} settled pick(s). Small sample, treat with care.`
        : "Graded against real results. ROI at recorded bookmaker odds, flat 1-unit stakes.",
  };
}

module.exports = {
  GRADEABLE_GROUPS, MIN_SAMPLE, selectOfficialPicks, gradePick,
  findResult, namesMatch, summarize, bucketStats, pickKey,
};
