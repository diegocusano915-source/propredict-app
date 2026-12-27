"use strict";
/* Real MMA engine — UFC + PFL.
   Model: fighter Elo seeded by career-record prior + recent real
   results from ESPN public scoreboards (no key, month windows:
   fixtures, winner flags, scheduled rounds, finish round/clock,
   and UFC method details where the feed carries them) -> win
   probability; method split (KO/TKO, submission, decision) from
   each fighter's real finish history shrunk to promotion base
   rates; rounds/distance from scheduled rounds + real finish
   round/clock distributions. Cached 12h raw / 6h picks in the
   persistent cache, stale-while-revalidate, stale-on-error.
   The Odds API (existing ODDS_API_KEY) only for real bookmaker
   winner prices/value; method/rounds/distance stay model-fair,
   never mislabelled. Where the feed carries no method detail
   (PFL), method markets are unavailable, labelled, never
   invented from a generic base rate. Thin data = unavailable. */
const axios = require("axios");
const { persistentCache } = require("../services/persistentCache");

const SUPPORTED_COMPETITIONS = ["UFC", "PFL"];
const ESPN_BASE = process.env.ESPN_MMA_BASE ||
  "https://site.api.espn.com/apis/site/v2/sports/mma";
const ODDS_BASE = "https://api.the-odds-api.com/v4/sports";
const PICKS_TTL_MS = 6 * 3600 * 1000;
const RAW_TTL_MS = 12 * 3600 * 1000;
const MAX_STALE_MS = 7 * 24 * 3600 * 1000;
const STALE_WHILE_REVALIDATE_MS = 24 * 3600 * 1000;
const MIN_RESULTS = 20;
const METHODS = ["ko", "submission", "decision"];

/* ---------- names / records ---------- */
function normalizeName(name) {
  return String(name || "").toLowerCase().normalize("NFD")
    .replace(/[̀-ͯ]/g, "").replace(/[^a-z0-9 ]/g, " ")
    .replace(/\s+/g, " ").trim();
}
function namesMatch(a, b) {
  const na = normalizeName(a), nb = normalizeName(b);
  if (!na || !nb) return false;
  if (na === nb) return true;
  const last = (n) => n.split(" ").pop();
  return last(na) === last(nb) && na[0] === nb[0];
}
function parseRecord(summary) {
  const m = String(summary || "").match(/(\d+)\s*-\s*(\d+)(?:\s*-\s*(\d+))?/);
  if (!m) return null;
  return { wins: Number(m[1]), losses: Number(m[2]), draws: Number(m[3] || 0) };
}
/* Career-record prior: win rate shrunk by experience, clamped. */
function recordPriorElo(record) {
  if (!record) return 1500;
  const bouts = record.wins + record.losses + record.draws;
  if (!bouts) return 1500;
  const rate = (record.wins + 0.5 * record.draws) / bouts;
  const shrink = bouts / (bouts + 8);
  return Math.max(1280, Math.min(1780, 1500 + 650 * (rate - 0.5) * shrink));
}
function careerBouts(record) {
  return record ? record.wins + record.losses + record.draws : 0;
}
function recencyWeight(playedOn, today) {
  if (!playedOn) return 0.7;
  const ageDays = Math.max(0, (today - new Date(playedOn)) / 86400000);
  if (!Number.isFinite(ageDays)) return 0.7;
  return Math.pow(0.5, ageDays / 365);
}

/* ---------- form / Elo / finish history ---------- */
function blankForm(fighter, records = {}) {
  const record = records[normalizeName(fighter)] || null;
  return {
    fighter, played: 0, wins: 0, losses: 0, draws: 0,
    elo: recordPriorElo(record), record,
    winsBy: { ko: 0, submission: 0, decision: 0 },
    lossesBy: { ko: 0, submission: 0, decision: 0 },
    methodKnown: 0, decisions: 0, finishes: 0, lastResults: [],
    formString: "no recent data",
  };
}

function buildForm(results, records = {}, today = new Date()) {
  const forms = new Map();
  const get = (fighter) => {
    if (!forms.has(fighter)) forms.set(fighter, blankForm(fighter, records));
    return forms.get(fighter);
  };
  const sorted = [...results].sort((a, b) =>
    String(a.playedOn || "").localeCompare(String(b.playedOn || "")));
  for (const r of sorted) {
    const home = get(r.home), away = get(r.away);
    const w = recencyWeight(r.playedOn, today);
    const homeScore = r.winnerSide === "home" ? 1
      : r.winnerSide === "away" ? 0 : 0.5; // draw / no contest
    for (const [t, score] of [[home, homeScore], [away, 1 - homeScore]]) {
      t.played += 1;
      if (score === 1) t.wins += 1;
      else if (score === 0) t.losses += 1;
      else t.draws += 1;
      t.lastResults.push(score === 1 ? "W" : score === 0 ? "L" : "D");
      if (r.method && METHODS.includes(r.method)) {
        t.methodKnown += 1;
        if (score === 1) t.winsBy[r.method] += 1;
        if (score === 0) t.lossesBy[r.method] += 1;
      }
      if (r.distance === true) t.decisions += 1;
      else if (r.distance === false) t.finishes += 1;
    }
    const expectedHome = 1 / (1 + Math.pow(10, -(home.elo - away.elo) / 400));
    // Finish wins move Elo a little more than decisions.
    const k = 42 * (r.distance === false ? 1.15 : 1) * w;
    const delta = k * (homeScore - expectedHome);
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
    (r.home === home && r.winnerSide === "home") ||
    (r.away === home && r.winnerSide === "away")).length;
  const awayWins = meetings.filter(r =>
    (r.home === away && r.winnerSide === "home") ||
    (r.away === away && r.winnerSide === "away")).length;
  return { meetings: meetings.length, homeWins, awayWins };
}

/* Promotion base rates from real results only. Method rates use
   method-known bouts; distance/round rates use bouts whose
   finish round/clock the feed records. */
function baseRates(results) {
  const methodCounts = { ko: 0, submission: 0, decision: 0 };
  let methodKnown = 0, distanceKnown = 0, distances = 0;
  const byRounds = {};
  for (const r of results) {
    if (r.method && METHODS.includes(r.method)) {
      methodCounts[r.method] += 1; methodKnown += 1;
    }
    if (r.distance === true || r.distance === false) {
      distanceKnown += 1;
      if (r.distance) distances += 1;
      const sched = r.scheduledRounds || 3;
      byRounds[sched] = byRounds[sched] || { known: 0, distances: 0, finishRounds: {} };
      byRounds[sched].known += 1;
      if (r.distance) byRounds[sched].distances += 1;
      else if (r.finishRound >= 1) {
        const fr = Math.min(r.finishRound, sched);
        const bucket = byRounds[sched].finishRounds[fr] =
          byRounds[sched].finishRounds[fr] || { count: 0, lateClock: 0, clockKnown: 0 };
        bucket.count += 1;
        if (r.finishClock != null) {
          bucket.clockKnown += 1;
          if (r.finishClock > 150) bucket.lateClock += 1; // past halfway
        }
      }
    }
  }
  const method = {};
  for (const m of METHODS)
    method[m] = methodKnown ? methodCounts[m] / methodKnown : 1 / 3;
  return {
    method, methodKnown,
    methodCoverage: results.length ? methodKnown / results.length : 0,
    distanceRate: distanceKnown ? distances / distanceKnown : null,
    distanceKnown, byRounds,
  };
}

/* Conditional method split if `winner` beats `loser`: winner's
   real win methods + loser's real loss methods, shrunk to base. */
function methodSplit(winner, loser, base) {
  const prior = 6; // pseudo-bouts of base rate
  const counts = {};
  let total = prior;
  for (const m of METHODS) {
    counts[m] = prior * base.method[m] + (winner.winsBy[m] || 0) +
      0.7 * (loser.lossesBy[m] || 0);
    total += (winner.winsBy[m] || 0) + 0.7 * (loser.lossesBy[m] || 0);
  }
  const out = {};
  for (const m of METHODS) out[m] = counts[m] / total;
  return out;
}

/* Target distance probability: scheduled-rounds base rate nudged
   by both fighters' real decision tendencies. */
function distanceProbability(homeForm, awayForm, scheduledRounds, base) {
  const bucket = base.byRounds[scheduledRounds];
  let p = bucket && bucket.known >= 12
    ? (bucket.distances + 4 * (base.distanceRate ?? 0.45)) / (bucket.known + 4)
    : (base.distanceRate ?? 0.45);
  const tendency = (t) => {
    const known = t.decisions + t.finishes;
    return known ? (t.decisions + 3 * p) / (known + 3) : p;
  };
  p = 0.55 * p + 0.225 * tendency(homeForm) + 0.225 * tendency(awayForm);
  return Math.max(0.12, Math.min(0.85, p));
}

/* P(fight lasts beyond `line` rounds), e.g. over 1.5 = still
   going halfway through round 2. Finish-round shares come from
   real finishes at this scheduled length (shrunk to all lengths),
   within-round timing from real finish clocks (shrunk to half). */
function roundsOverProbability(line, scheduledRounds, distanceProb, base) {
  if (line >= scheduledRounds) return 0;
  const finishProb = 1 - distanceProb;
  const bucket = base.byRounds[scheduledRounds];
  const all = Object.values(base.byRounds);
  const share = (round) => {
    const here = bucket?.finishRounds?.[round]?.count || 0;
    const hereTotal = Object.values(bucket?.finishRounds || {})
      .reduce((s, b) => s + b.count, 0);
    const everywhere = all.reduce((s, b) => s + (b.finishRounds?.[round]?.count || 0), 0);
    const everywhereTotal = all.reduce((s, b) =>
      s + Object.values(b.finishRounds || {}).reduce((x, y) => x + y.count, 0), 0);
    const priorShare = everywhereTotal ? everywhere / everywhereTotal : 1 / scheduledRounds;
    return (here + 8 * priorShare) / (hereTotal + 8);
  };
  const lateShare = (round) => {
    const b = bucket?.finishRounds?.[round];
    if (!b || !b.clockKnown) return 0.5;
    return (b.lateClock + 2) / (b.clockKnown + 4);
  };
  const cutRound = Math.ceil(line); // over 1.5 cuts inside round 2
  let survive = distanceProb;
  for (let round = 1; round <= scheduledRounds; round++) {
    if (round > cutRound) survive += finishProb * share(round);
    else if (round === cutRound) survive += finishProb * share(round) * lateShare(round);
  }
  return Math.max(0.02, Math.min(0.98, survive));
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
  const records = opts.records || {};
  const forms = buildForm(results, records, opts.today || new Date());
  const homeForm = forms.get(home) || blankForm(home, records);
  const awayForm = forms.get(away) || blankForm(away, records);
  if (opts.homeRecord) homeForm.record = opts.homeRecord;
  if (opts.awayRecord) awayForm.record = opts.awayRecord;
  const h2h = headToHead(results, home, away);
  const scheduledRounds = [3, 5].includes(opts.scheduledRounds)
    ? opts.scheduledRounds : 3;
  const base = opts.baseRates || baseRates(results);

  const sample = Math.min(homeForm.played || 0, awayForm.played || 0);
  const shrink = 0.8 + 0.2 * (sample / (sample + 4));
  let homeWin = 1 / (1 + Math.pow(10, -(homeForm.elo - awayForm.elo) * shrink / 400));
  if (h2h.meetings >= 1) {
    const h2hRate = (h2h.homeWins + 1) / (h2h.meetings + 2);
    homeWin = 0.9 * homeWin + 0.1 * h2hRate;
  }
  homeWin = Math.max(0.08, Math.min(0.92, homeWin));

  /* Joint winner x method distribution, coherent with the
     distance target: decision mass = distance probability,
     KO/submission share the remaining win mass per fighter. */
  const homeMethod = methodSplit(homeForm, awayForm, base);
  const awayMethod = methodSplit(awayForm, homeForm, base);
  const targetDistance = distanceProbability(homeForm, awayForm, scheduledRounds, base);
  let homeDecision = homeWin * homeMethod.decision;
  let awayDecision = (1 - homeWin) * awayMethod.decision;
  const rawDecision = homeDecision + awayDecision;
  const scale = rawDecision > 0 ? targetDistance / rawDecision : 1;
  homeDecision = Math.min(homeWin * 0.97, homeDecision * scale);
  awayDecision = Math.min((1 - homeWin) * 0.97, awayDecision * scale);
  const joint = (winProb, split, decisionMass) => {
    const rest = Math.max(0, winProb - decisionMass);
    const finishShare = split.ko + split.submission;
    return {
      ko: finishShare > 0 ? rest * split.ko / finishShare : rest / 2,
      submission: finishShare > 0 ? rest * split.submission / finishShare : rest / 2,
      decision: decisionMass,
    };
  };
  const homeJoint = joint(homeWin, homeMethod, homeDecision);
  const awayJoint = joint(1 - homeWin, awayMethod, awayDecision);
  const distanceProb = homeJoint.decision + awayJoint.decision;

  const roundsOver = {};
  for (const line of scheduledRounds === 5 ? [1.5, 2.5, 3.5, 4.5] : [1.5, 2.5])
    roundsOver[line] = roundsOverProbability(line, scheduledRounds, distanceProb, base);

  return {
    home, away, matchDate: opts.matchDate || "",
    competition: opts.competition || "UFC",
    event: opts.event || "", weightClass: opts.weightClass || "",
    scheduledRounds, homeWin, homeJoint, awayJoint, distanceProb, roundsOver,
    methodAvailable: base.methodKnown >= 20 && base.methodCoverage >= 0.5,
    // Effective sample: recent feed bouts + the thinner career
    // record (career record is real data the prior is built on).
    sampleSize: (homeForm.played || 0) + (awayForm.played || 0) +
      Math.min(careerBouts(homeForm.record), careerBouts(awayForm.record)),
    minSample: sample, h2h,
    homeForm: homeForm.formString, awayForm: awayForm.formString,
    homeElo: Math.round(homeForm.elo), awayElo: Math.round(awayForm.elo),
    homeRecord: homeForm.record, awayRecord: awayForm.record,
    homePlayed: homeForm.played || 0, awayPlayed: awayForm.played || 0,
  };
}

/* bookPrices: { winner_home, winner_away } real prices only. */
function predictionToPicks(pred, bookPrices = {}, matchId = null) {
  const groups = { winner: [], method: [], rounds: [], distance: [] };
  const id = matchId || `${pred.home}|${pred.away}|${pred.matchDate}`;
  const push = (group, key, label, p, bookOdds) => {
    if (!(p > 0.03 && p < 0.97)) return; // extreme legs filtered
    const fairOdds = Math.round((1 / p) * 100) / 100;
    groups[group].push({
      matchId: id, homeTeam: pred.home, awayTeam: pred.away,
      matchDate: pred.matchDate, competition: pred.competition, sport: "mma",
      tournament: pred.event, stage: pred.weightClass,
      scheduledRounds: pred.scheduledRounds,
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
      sampleSize: pred.sampleSize, h2h: pred.h2h,
      homeForm: pred.homeForm, awayForm: pred.awayForm,
      homeElo: pred.homeElo, awayElo: pred.awayElo,
    });
  };

  push("winner", "mm_winner_home", `Win: ${pred.home}`, pred.homeWin, bookPrices.winner_home);
  push("winner", "mm_winner_away", `Win: ${pred.away}`, 1 - pred.homeWin, bookPrices.winner_away);

  if (pred.methodAvailable) {
    const label = { ko: "KO/TKO", submission: "Submission", decision: "Decision" };
    for (const m of METHODS) {
      push("method", `mm_method_home_${m}`,
        `${pred.home} by ${label[m]}`, pred.homeJoint[m], null);
      push("method", `mm_method_away_${m}`,
        `${pred.away} by ${label[m]}`, pred.awayJoint[m], null);
    }
  }

  for (const [line, p] of Object.entries(pred.roundsOver)) {
    push("rounds", `mm_rounds_over_${line}`, `Over ${line} Rounds`, p, null);
    push("rounds", `mm_rounds_under_${line}`, `Under ${line} Rounds`, 1 - p, null);
  }

  push("distance", "mm_distance_yes", "Goes the Distance: Yes", pred.distanceProb, null);
  push("distance", "mm_distance_no", "Goes the Distance: No", 1 - pred.distanceProb, null);

  for (const g of Object.values(groups)) g.sort((a, b) => b.probability - a.probability);
  return groups;
}

/* ---------- ESPN feed parsing (exported for tests) ---------- */
function methodFromDetails(details) {
  for (const d of details || []) {
    const text = String(d?.type?.text || "").toLowerCase();
    if (text.includes("kotko") || text.includes("ko/tko")) return "ko";
    if (text.includes("winner submission")) return "submission";
    if (text.includes("winner decision")) return "decision";
  }
  return null;
}

function parseScoreboard(data, competition = "UFC") {
  const results = [], fixtures = [], records = {};
  for (const event of data?.events || []) {
    for (const comp of event.competitions || []) {
      const competitors = [...(comp.competitors || [])]
        .sort((a, b) => (a.order || 99) - (b.order || 99));
      if (competitors.length !== 2) continue;
      const names = competitors.map(c =>
        c.athlete?.fullName || c.athlete?.displayName || null);
      if (!names[0] || !names[1] || /tbd/i.test(names[0]) || /tbd/i.test(names[1]))
        continue;
      const recs = competitors.map(c =>
        parseRecord((c.records || []).find(r => r.type === "total")?.summary ||
                    c.records?.[0]?.summary));
      names.forEach((name, i) => { if (recs[i]) records[normalizeName(name)] = recs[i]; });
      const scheduledRounds = [3, 5].includes(comp.format?.regulation?.periods)
        ? comp.format.regulation.periods : 3;
      const date = comp.date || event.date || null;
      const common = {
        home: names[0], away: names[1], scheduledRounds,
        event: event.name || "", weightClass: comp.type?.abbreviation || "",
        competition,
      };
      const status = comp.status || {};
      if (status.type?.completed) {
        const winnerSide = competitors[0].winner ? "home"
          : competitors[1].winner ? "away" : null; // draw / no contest
        const finishRound = status.period >= 1 ? status.period : null;
        const finishClock = Number.isFinite(status.clock) ? status.clock : null;
        let method = methodFromDetails(comp.details);
        let distance = null;
        if (finishRound != null && finishClock != null) {
          distance = finishRound >= scheduledRounds && finishClock >= 300;
          if (distance && !method) method = "decision";
          if (!distance && method === "decision") method = null;
        } else if (method === "decision") distance = true;
        else if (method) distance = false;
        results.push({ ...common, matchId: comp.id || null, playedOn: date,
          winnerSide, method, finishRound, finishClock, distance });
      } else if (status.type?.state === "pre") {
        fixtures.push({ ...common, id: comp.id || `${names[0]}|${names[1]}|${date}`,
          date, homeRecord: recs[0], awayRecord: recs[1] });
      }
    }
  }
  return { results, fixtures, records };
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

function unavailableMarkets(methodAvailable) {
  const out = {
    exact_finish: "Unavailable — no real exact round/time data on the free plan. Never invented.",
  };
  if (!methodAvailable)
    out.method_of_victory =
      "Unavailable — this promotion's free feed carries no method-of-victory data. Never invented.";
  return out;
}
function emptyPicks(extra = {}) {
  return { winner: [], method: [], rounds: [], distance: [],
           source: "elo", unavailable: true,
           unavailableMarkets: unavailableMarkets(false), ...extra };
}

function buildPicks(data, oddsByMatch, nowMs, competition = "UFC") {
  const { results, fixtures, records } = data;
  const upcoming = fixtures
    .filter(f => !f.date || new Date(f.date).getTime() >= nowMs - 3 * 3600 * 1000)
    .sort((a, b) => String(a.date || "").localeCompare(String(b.date || "")));
  if (!upcoming.length || results.length < MIN_RESULTS) return null;
  const base = baseRates(results);
  const groups = { winner: [], method: [], rounds: [], distance: [] };
  let used = 0;
  for (const f of upcoming.slice(0, 40)) {
    const pred = predictMatch(f.home, f.away, results,
      { matchDate: f.date, competition, event: f.event,
        weightClass: f.weightClass, scheduledRounds: f.scheduledRounds,
        records, homeRecord: f.homeRecord, awayRecord: f.awayRecord,
        baseRates: base, today: new Date(nowMs) });
    const known = (played, record) => played >= 1 || record != null;
    if (!known(pred.homePlayed, pred.homeRecord) &&
        !known(pred.awayPlayed, pred.awayRecord)) continue;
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
           fixtures: used,
           unavailableMarkets: unavailableMarkets(
             base.methodKnown >= 20 && base.methodCoverage >= 0.5) };
}

/* ---------- Data fetching (cached, freemium) ---------- */
function monthKeys(nowMs) {
  const keys = [];
  const d = new Date(nowMs);
  for (let offset = -3; offset <= 2; offset++) {
    const m = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + offset, 1));
    keys.push(`${m.getUTCFullYear()}${String(m.getUTCMonth() + 1).padStart(2, "0")}`);
  }
  return keys;
}

async function defaultFetchData(competition, nowMs = Date.now()) {
  const league = competition.toLowerCase();
  const results = [], fixtures = [], records = {}, seen = new Set();
  let ok = 0;
  for (const month of monthKeys(nowMs)) {
    try {
      const res = await axios.get(`${ESPN_BASE}/${league}/scoreboard`,
        { timeout: 30000, params: { dates: month } });
      ok += 1;
      const parsed = parseScoreboard(res.data, competition);
      Object.assign(records, parsed.records);
      for (const r of parsed.results) {
        const k = `r|${r.matchId || `${r.home}|${r.away}|${r.playedOn}`}`;
        if (!seen.has(k)) { seen.add(k); results.push(r); }
      }
      for (const f of parsed.fixtures) {
        const k = `f|${f.id}`;
        if (!seen.has(k)) { seen.add(k); fixtures.push(f); }
      }
    } catch { /* one month failing never kills the rest */ }
  }
  if (!ok) throw new Error("no mma data");
  return { results, fixtures, records };
}

async function defaultFetchOdds() {
  const apiKey = process.env.ODDS_API_KEY;
  if (!apiKey) return [];
  const list = await axios.get(`${ODDS_BASE}/`, { timeout: 15000, params: { apiKey } });
  const keys = (Array.isArray(list.data) ? list.data : [])
    .filter(s => s.active && String(s.key).startsWith("mma"))
    .slice(0, 1).map(s => s.key);
  const out = [];
  for (const key of keys) {
    try {
      const res = await axios.get(`${ODDS_BASE}/${key}/odds`, {
        timeout: 15000,
        params: { apiKey, regions: "us", markets: "h2h", oddsFormat: "decimal" },
      });
      out.push(...parseBookmakerOdds(res.data));
    } catch { /* odds failing never kills picks */ }
  }
  return out;
}

const refreshInFlight = new Map();
async function refreshPicks(competition, deps) {
  const cacheKey = competition.toLowerCase();
  if (refreshInFlight.has(cacheKey)) return refreshInFlight.get(cacheKey);
  const task = (async () => {
    const data = await deps.fetchData(competition, deps.now());
    if (!data || !data.results?.length) throw new Error("no mma data");
    await deps.cache.set(`${cacheKey}-mma-data`, data, RAW_TTL_MS);
    let odds = [];
    const oddsEntry = await deps.cache.get("mma-odds");
    if (oddsEntry && !oddsEntry.stale) odds = oddsEntry.data;
    else {
      try {
        odds = await deps.fetchOdds();
        if (odds.length) await deps.cache.set("mma-odds", odds, RAW_TTL_MS);
        else if (oddsEntry) odds = oddsEntry.data;
      } catch { odds = oddsEntry ? oddsEntry.data : []; }
    }
    const out = buildPicks(data, odds, deps.now(), competition);
    if (!out) return null;
    await deps.cache.set(`${cacheKey}-mma-picks`, out, PICKS_TTL_MS);
    return out;
  })();
  refreshInFlight.set(cacheKey, task);
  task.then(() => refreshInFlight.delete(cacheKey),
            () => refreshInFlight.delete(cacheKey));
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

async function getMmaTopPicks(competition = "UFC", deps = {}) {
  const d = {
    cache: deps.cache || persistentCache,
    fetchData: deps.fetchData || defaultFetchData,
    fetchOdds: deps.fetchOdds || defaultFetchOdds,
    now: deps.now || (() => Date.now()),
  };
  competition = String(competition || "UFC").toUpperCase();
  if (!SUPPORTED_COMPETITIONS.includes(competition)) {
    return emptyPicks({ competition,
      reason: `${competition} is not covered. MMA is UFC + PFL only.` });
  }
  const cacheKey = competition.toLowerCase();
  const entry = await d.cache.get(`${cacheKey}-mma-picks`);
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
      reason: `No upcoming ${competition} bouts with enough data right now.` });
  } catch (e) {
    if (entry && entry.ageMs <= MAX_STALE_MS)
      return withCacheMeta(entry.data, entry, "upstream-error");
    const raw = await d.cache.get(`${cacheKey}-mma-data`);
    if (raw && raw.ageMs <= MAX_STALE_MS) {
      const rebuilt = buildPicks(raw.data, [], d.now(), competition);
      if (rebuilt) return withCacheMeta(rebuilt, raw, "upstream-error");
    }
    return emptyPicks({ competition,
      reason: "MMA data temporarily unavailable. Nothing invented." });
  }
}

module.exports = {
  getMmaTopPicks, predictMatch, predictionToPicks, buildForm,
  headToHead, baseRates, methodSplit, distanceProbability,
  roundsOverProbability, recordPriorElo, parseRecord, parseScoreboard,
  methodFromDetails, parseBookmakerOdds, buildPicks, monthKeys,
  confidenceScore, SUPPORTED_COMPETITIONS,
};
