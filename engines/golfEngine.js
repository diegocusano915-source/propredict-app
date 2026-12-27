"use strict";
/* Real Golf engine (PGA Tour / DP World Tour / LPGA) — no
   market echo, no invented prices.
   Model: player rating = recency-weighted strokes gained per
   round vs the field in recent real tournaments (shrunk on
   thin samples) -> seeded field simulation of 4-round totals
   (two 2-round halves, so the cut after round 2 is coherent
   with the final total) -> Winner, Top 5/10/20 (incl. ties),
   Make Cut, and Head-to-Head for adjacent-rated pairs.
   Cut line heuristic from field size (full fields ~top 65 and
   ties; limited fields assumed no-cut, make-cut labelled
   unavailable there — never priced off a guessed cut).
   Data (freemium): ESPN public golf scoreboards (no key,
   calendar + per-event leaderboards with round linescores,
   cached 12h raw / 6h picks in the persistent cache); The
   Odds API (existing ODDS_API_KEY, outright winner keys
   discovered quota-free and capped, cached 12h) only for
   real bookmaker outright prices / value — never as the
   probability itself. Top-5/10/20, make-cut and head-to-head
   are model-fair unless a real price exists.
   No field published / off-season / thin data = honest
   unavailable. Nothing invented. */
const axios = require("axios");
const { persistentCache } = require("../services/persistentCache");

const COMPETITIONS = {
  PGA: { tour: "pga", label: "PGA Tour" },
  EUR: { tour: "eur", label: "DP World Tour" },
  LPGA: { tour: "lpga", label: "LPGA" },
};
const SUPPORTED_COMPETITIONS = Object.keys(COMPETITIONS);
const BASE = process.env.ESPN_GOLF_BASE ||
  "https://site.api.espn.com/apis/site/v2/sports/golf";
const ODDS_BASE = "https://api.the-odds-api.com/v4/sports";
const CONFIG = {
  minPastEvents: 3,       // rated form needs real tournaments
  minField: 20,           // a published field, not a stub
  pastEventsToFetch: 6,   // recent completed events per tour
  sims: 6000,             // seeded: same field -> same probs
  halfSd: 3.8,            // 2-round score SD (strokes)
  unknownRating: -0.35,   // no recent data: below field average
};
const PICKS_TTL_MS = 6 * 3600 * 1000;
const RAW_TTL_MS = 12 * 3600 * 1000;
const MAX_STALE_MS = 7 * 24 * 3600 * 1000;
const STALE_WHILE_REVALIDATE_MS = 24 * 3600 * 1000;

/* ---------- helpers ---------- */
function slug(name) {
  return String(name || "").toLowerCase().normalize("NFD")
    .replace(/[̀-ͯ]/g, "").replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
}
function normalizeName(name) {
  return String(name || "").toLowerCase().normalize("NFD")
    .replace(/[̀-ͯ]/g, "").replace(/[^a-z0-9 ]/g, " ")
    .replace(/\s+/g, " ").trim();
}
function namesMatch(a, b) {
  const na = normalizeName(a), nb = normalizeName(b);
  return !!na && !!nb && (na === nb || na.includes(nb) || nb.includes(na));
}
/* Deterministic RNG so published probabilities are stable. */
function seededRng(seedText) {
  let h = 2166136261;
  for (const ch of String(seedText)) { h ^= ch.codePointAt(0); h = Math.imul(h, 16777619); }
  let a = h >>> 0;
  return () => {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
function normalCdf(x) {
  const t = 1 / (1 + 0.2316419 * Math.abs(x));
  const d = 0.3989422804014327 * Math.exp(-x * x / 2);
  const p = d * t * (0.31938153 + t * (-0.356563782 + t * (1.781477937 +
    t * (-1.821255978 + t * 1.330274429))));
  return x >= 0 ? 1 - p : p;
}

/* ---------- ESPN parsing ---------- */
function parseScoreToPar(score) {
  if (score == null) return null;
  const s = String(score).trim();
  if (s === "E") return 0;
  const n = Number(s.replace("+", ""));
  return Number.isFinite(n) ? n : null;
}
const validRounds = (competitor) => (competitor?.linescores || [])
  .filter(l => l.period >= 1 && l.period <= 4 &&
    Number(l.value) >= 55 && Number(l.value) <= 95)
  .sort((a, b) => a.period - b.period)
  .map(l => Number(l.value));

/* One ESPN golf event -> { id, name, date, endDate, completed,
   players: [{ id, name, order, scoreToPar, rounds, totalStrokes,
   madeCut, tiedPosition }] }. Cut inferred from real linescores:
   an event has a cut when some players have 3+ valid rounds and
   others stopped at 2. Tied position from total strokes among
   players who played the weekend (or everyone, no-cut events). */
function parseGolfEvent(ev) {
  if (!ev) return null;
  const comp = ev.competitions?.[0];
  const completed = ev.status?.type?.completed === true ||
    comp?.status?.type?.completed === true;
  const players = [];
  for (const c of comp?.competitors || []) {
    const name = c.athlete?.displayName || c.athlete?.fullName;
    if (!name || name === "TBD") continue;
    const rounds = validRounds(c);
    players.push({
      id: c.id || slug(name), name,
      order: Number.isFinite(Number(c.order)) ? Number(c.order) : null,
      scoreToPar: parseScoreToPar(c.score),
      rounds,
      totalStrokes: rounds.length ? rounds.reduce((s, v) => s + v, 0) : null,
    });
  }
  const weekend = players.filter(p => p.rounds.length >= 3);
  const stopped = players.filter(p => p.rounds.length > 0 && p.rounds.length < 3);
  const hasCut = completed && weekend.length > 0 && stopped.length > 0;
  const rankedPool = hasCut ? weekend : players.filter(p => p.rounds.length >= 3);
  for (const p of players) {
    p.madeCut = !completed ? null : hasCut ? p.rounds.length >= 3 : null;
    p.tiedPosition = completed && rankedPool.includes(p)
      ? 1 + rankedPool.filter(q => q.totalStrokes < p.totalStrokes).length
      : null;
  }
  return {
    id: ev.id || null, name: ev.name || ev.shortName || "Tournament",
    date: ev.date || comp?.date || null,
    endDate: ev.endDate || comp?.endDate || null,
    completed, state: ev.status?.type?.state || null,
    hasCut, players,
  };
}

function parseGolfScoreboard(data) {
  const calendar = ((data?.leagues || [])[0]?.calendar || []).map(c => ({
    id: c.id, label: c.label, startDate: c.startDate, endDate: c.endDate,
  }));
  const events = (data?.events || []).map(parseGolfEvent).filter(Boolean);
  return { calendar, events };
}

/* Player result entries for grading (one per player per event). */
function eventResults(event) {
  if (!event?.completed) return [];
  const totalsBySlug = {};
  for (const p of event.players)
    if (p.rounds.length >= 3 && p.totalStrokes != null)
      totalsBySlug[slug(p.name)] = p.totalStrokes;
  return event.players.map(p => ({
    matchId: event.id, home: p.name, away: event.name,
    playedOn: event.date,
    position: p.order, tiedPosition: p.tiedPosition,
    madeCut: p.madeCut, totalStrokes: p.totalStrokes,
    roundsPlayed: p.rounds.length, totalsBySlug,
    scoreLabel: `${p.name} ${p.tiedPosition ? "T" + p.tiedPosition : "—"}` +
      `${p.scoreToPar != null ? ` (${p.scoreToPar > 0 ? "+" : ""}${p.scoreToPar === 0 ? "E" : p.scoreToPar})` : ""}` +
      `${p.madeCut === false ? " · missed cut" : ""}`,
  }));
}

/* ---------- ratings from real recent form ---------- */
function buildRatings(pastEvents, today = new Date()) {
  const ratings = new Map();
  const get = (name) => {
    if (!ratings.has(name)) ratings.set(name, {
      name, events: 0, rounds: 0, weight: 0, sgWeighted: 0,
      lastFinish: null, lastPlayedOn: null,
    });
    return ratings.get(name);
  };
  const sorted = [...(pastEvents || [])]
    .filter(e => e.completed)
    .sort((a, b) => String(a.date || "").localeCompare(String(b.date || "")));
  for (const event of sorted) {
    const ageDays = event.date
      ? Math.max(0, (today - new Date(event.date)) / 86400000) : 60;
    const w = Math.pow(0.5, ageDays / 90); // form fades over a season
    // Field mean per round (only rounds the player actually played).
    const roundMeans = [0, 1, 2, 3].map(r => {
      const scores = event.players.map(p => p.rounds[r]).filter(v => v != null);
      return scores.length >= 10
        ? scores.reduce((s, v) => s + v, 0) / scores.length : null;
    });
    for (const p of event.players) {
      if (!p.rounds.length) continue;
      const t = get(p.name);
      t.events += 1;
      p.rounds.forEach((strokes, r) => {
        if (roundMeans[r] == null) return;
        t.sgWeighted += (roundMeans[r] - strokes) * w;
        t.weight += w; t.rounds += 1;
      });
      if (p.tiedPosition != null) t.lastFinish = p.tiedPosition;
      if (event.date && (!t.lastPlayedOn || event.date > t.lastPlayedOn))
        t.lastPlayedOn = event.date;
    }
  }
  for (const t of ratings.values()) {
    // Shrink thin samples toward field average (0 sg/round).
    const priorRounds = 6;
    t.rating = Math.max(-1.6, Math.min(1.6,
      t.sgWeighted / (t.weight + priorRounds)));
  }
  return ratings;
}

function cutLineFor(fieldSize) {
  if (fieldSize >= 90) return 65;  // full field: top 65 and ties
  if (fieldSize >= 75) return 50;  // invitational with a cut
  return null;                     // limited field: assume no cut
}

/* Seeded field simulation. Each player: two independent
   2-round halves around their rating, so make-cut (half 1
   rank) and final position (total rank) stay coherent.
   Top-N includes ties; winner ties split (playoff coin flip). */
function simulateField(field, opts = {}) {
  const sims = opts.sims || CONFIG.sims;
  const cutLine = opts.cutLine !== undefined
    ? opts.cutLine : cutLineFor(field.length);
  const rng = seededRng(opts.seed || field.map(p => p.name).join("|"));
  const gauss = () => {
    let u = 0, v = 0;
    while (!u) u = rng();
    while (!v) v = rng();
    return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
  };
  const counts = field.map(() => ({
    win: 0, top5: 0, top10: 0, top20: 0, makeCut: 0,
  }));
  const n = field.length;
  const half = new Float64Array(n), total = new Float64Array(n);
  for (let s = 0; s < sims; s++) {
    for (let i = 0; i < n; i++) {
      const mean = -2 * field[i].rating;
      half[i] = mean + gauss() * CONFIG.halfSd;
      total[i] = half[i] + mean + gauss() * CONFIG.halfSd;
    }
    let madeCut = null;
    if (cutLine) {
      const sortedHalf = [...half].sort((a, b) => a - b);
      const threshold = sortedHalf[Math.min(cutLine - 1, n - 1)];
      madeCut = half.map(v => v <= threshold); // ties at the line get in
      for (let i = 0; i < n; i++) if (madeCut[i]) counts[i].makeCut += 1;
    }
    const pool = [];
    for (let i = 0; i < n; i++) if (!madeCut || madeCut[i]) pool.push(i);
    let best = Infinity;
    for (const i of pool) if (total[i] < best) best = total[i];
    const tiedBest = pool.filter(i => total[i] === best).length;
    for (const i of pool) {
      const tiedPos = 1 + pool.filter(j => total[j] < total[i]).length;
      if (total[i] === best) counts[i].win += 1 / tiedBest;
      if (tiedPos <= 5) counts[i].top5 += 1;
      if (tiedPos <= 10) counts[i].top10 += 1;
      if (tiedPos <= 20) counts[i].top20 += 1;
    }
  }
  return field.map((p, i) => ({
    ...p,
    pWin: counts[i].win / sims,
    pTop5: counts[i].top5 / sims,
    pTop10: counts[i].top10 / sims,
    pTop20: counts[i].top20 / sims,
    pMakeCut: cutLine ? counts[i].makeCut / sims : null,
    cutLine,
  }));
}

/* Head-to-head: lower 4-round total wins, tie voids. */
function headToHeadProb(ratingA, ratingB) {
  const diff = 4 * (ratingA - ratingB);       // expected strokes edge
  const sd = CONFIG.halfSd * 2;               // diff of two 4-round totals
  return normalCdf(diff / sd);
}

function confidenceScore(probability, sampleRounds) {
  let score = probability;
  if (sampleRounds < 12) score -= 0.12; else if (sampleRounds < 24) score -= 0.05;
  let level = score >= 0.75 ? 5 : score >= 0.65 ? 4 : score >= 0.55 ? 3
    : score >= 0.45 ? 2 : 1;
  if (sampleRounds < 12) level = Math.min(level, 2);
  else if (sampleRounds < 24) level = Math.min(level, 3);
  return level;
}
function confidenceLabel(probability, sampleRounds) {
  const s = confidenceScore(probability, sampleRounds);
  return s >= 5 ? "Elite" : s === 4 ? "Strong" : s === 3 ? "Medium" : "Low";
}

function unavailableMarkets(hasCut) {
  const out = {
    first_round_leader: "Unavailable — no real first-round-leader data on the free plan. Never invented.",
    hole_props: "Unavailable — no real hole/birdie prop data on the free plan. Never invented.",
  };
  if (!hasCut)
    out.make_cut = "Unavailable — limited-field event, no cut assumed on the free plan. Never invented.";
  return out;
}
function emptyPicks(extra = {}) {
  return { winner: [], top_finish: [], make_cut: [], head_to_head: [],
           source: "golf-rating-sim", unavailable: true,
           unavailableMarkets: unavailableMarkets(false), ...extra };
}

/* data: { pastEvents, upcoming } ; odds: [{ tournament,
   prices: { normalizedPlayerName: bestPrice } }] outright only. */
function buildPicks(data, odds, nowMs, competition = "PGA") {
  const past = (data?.pastEvents || []).filter(e => e.completed);
  const upcoming = data?.upcoming;
  if (!upcoming || past.length < CONFIG.minPastEvents) return null;
  if (!upcoming.players || upcoming.players.length < CONFIG.minField) return null;
  if (upcoming.date && new Date(upcoming.date).getTime() <= nowMs) return null;

  const ratings = buildRatings(past, new Date(nowMs));
  const field = upcoming.players.map(p => {
    const r = ratings.get(p.name);
    return {
      name: p.name,
      rating: r ? r.rating : CONFIG.unknownRating,
      sampleRounds: r ? r.rounds : 0,
      sampleEvents: r ? r.events : 0,
      lastFinish: r ? r.lastFinish : null,
    };
  }).sort((a, b) => b.rating - a.rating);
  const cutLine = cutLineFor(field.length);
  const simmed = simulateField(field, { seed: upcoming.id || upcoming.name });

  const oddsEntry = (odds || []).find(o => namesMatch(o.tournament, upcoming.name) ||
    normalizeName(upcoming.name).split(" ")
      .some(t => t.length > 4 && normalizeName(o.tournament).includes(t)));
  const bookPrice = (name) => oddsEntry?.prices?.[normalizeName(name)] || null;

  const groups = { winner: [], top_finish: [], make_cut: [], head_to_head: [] };
  const push = (group, key, label, player, p, bookOdds) => {
    if (!(p >= 0.005 && p <= 0.95)) return; // no trivial extreme legs
    const fairOdds = Math.round((1 / p) * 100) / 100;
    groups[group].push({
      matchId: upcoming.id || `${upcoming.name}|${upcoming.date}`,
      homeTeam: player.name, awayTeam: upcoming.name,
      matchDate: upcoming.date, competition, sport: "golf",
      tournament: upcoming.name, fieldSize: field.length,
      market: label, marketKey: key, group,
      probability: Math.round(p * 1000) / 10,
      adjustedProbability: (p * 100).toFixed(1),
      impliedProbability: bookOdds ? ((1 / bookOdds) * 100).toFixed(1) : null,
      confidence: confidenceLabel(p, player.sampleRounds),
      confidenceScore: confidenceScore(p, player.sampleRounds),
      odds: bookOdds || fairOdds,
      oddsSource: bookOdds ? "bookmaker" : "model-fair",
      fairOdds,
      value: bookOdds ? Math.round((p * bookOdds - 1) * 1000) / 1000 : null,
      rating: Math.round(player.rating * 100) / 100,
      sampleSize: player.sampleRounds, sampleEvents: player.sampleEvents,
      lastFinish: player.lastFinish,
    });
  };
  const byProb = (key) => [...simmed].sort((a, b) => b[key] - a[key]);
  for (const p of byProb("pWin").slice(0, 10))
    push("winner", `gf_winner_${slug(p.name)}`, `Winner: ${p.name}`,
      p, p.pWin, bookPrice(p.name));
  for (const [n, key] of [[5, "pTop5"], [10, "pTop10"], [20, "pTop20"]])
    for (const p of byProb(key).slice(0, n === 20 ? 15 : 12))
      push("top_finish", `gf_top${n}_${slug(p.name)}`,
        `Top ${n}: ${p.name}`, p, p[key], null);
  if (cutLine)
    for (const p of byProb("pMakeCut").slice(0, 12))
      push("make_cut", `gf_make_cut_${slug(p.name)}`,
        `Make Cut: ${p.name}`, p, p.pMakeCut, null);
  // Head-to-head: adjacent-rated pairs among the top of the field.
  const top = simmed.slice(0, 16);
  for (let i = 0; i + 1 < top.length; i += 2) {
    const [a, b] = [top[i], top[i + 1]];
    const pA = headToHeadProb(a.rating, b.rating);
    push("head_to_head", `gf_h2h_${slug(b.name)}`,
      `Head-to-Head: ${a.name} beats ${b.name}`, a, pA, null);
    push("head_to_head", `gf_h2h_${slug(a.name)}`,
      `Head-to-Head: ${b.name} beats ${a.name}`, b, 1 - pA, null);
  }
  for (const g of Object.values(groups))
    g.sort((a, b) => b.probability - a.probability);
  return { ...groups, source: "golf-rating-sim",
           sampleSize: past.length, fieldSize: field.length,
           tournament: upcoming.name, cutLine,
           unavailableMarkets: unavailableMarkets(!!cutLine) };
}

/* ---------- Odds API outrights (real prices only) ---------- */
function parseGolfOdds(events) {
  const out = [];
  for (const ev of events || []) {
    const prices = {};
    for (const book of ev.bookmakers || [])
      for (const market of book.markets || []) {
        if (market.key !== "outrights") continue;
        for (const o of market.outcomes || []) {
          const price = Number(o.price);
          if (!o.name || !(price > 1)) continue;
          const key = normalizeName(o.name);
          if (!prices[key] || price > prices[key]) prices[key] = price;
        }
      }
    if (Object.keys(prices).length)
      out.push({ tournament: ev.sport_title || ev.sport_key || "", prices });
  }
  return out;
}
async function defaultFetchOdds() {
  const apiKey = process.env.ODDS_API_KEY;
  if (!apiKey) return [];
  const list = await axios.get(`${ODDS_BASE}`, {
    timeout: 15000, params: { apiKey },
  });
  const keys = (list.data || [])
    .filter(s => s.active && String(s.key).startsWith("golf_"))
    .map(s => s.key).slice(0, 2); // cap credits
  const out = [];
  for (const key of keys) {
    try {
      const res = await axios.get(`${ODDS_BASE}/${key}/odds`, {
        timeout: 15000,
        params: { apiKey, regions: "us", markets: "outrights",
                  oddsFormat: "decimal" },
      });
      out.push(...parseGolfOdds(res.data));
    } catch { /* one tournament failing never blocks picks */ }
  }
  return out;
}

/* ---------- data fetching (cached, freemium) ---------- */
async function defaultFetchData(competition) {
  const { tour } = COMPETITIONS[competition];
  const url = `${BASE}/${tour}/scoreboard`;
  const now = Date.now();
  const current = parseGolfScoreboard(
    (await axios.get(url, { timeout: 20000 })).data);
  const cal = current.calendar;
  const pastCal = cal.filter(c => c.endDate && new Date(c.endDate).getTime() < now)
    .slice(-CONFIG.pastEventsToFetch);
  const nextCal = cal.find(c => c.startDate && new Date(c.startDate).getTime() > now);
  const fetchEvent = async (calEntry) => {
    const ymd = String(calEntry.startDate).slice(0, 10).replace(/-/g, "");
    const parsed = parseGolfScoreboard((await axios.get(url, {
      timeout: 20000, params: { dates: ymd },
    })).data);
    return parsed.events.find(e => String(e.id) === String(calEntry.id)) ||
      parsed.events[0] || null;
  };
  const pastEvents = [];
  for (const c of pastCal) {
    try { const ev = await fetchEvent(c); if (ev?.completed) pastEvents.push(ev); }
    catch { /* skip one event, keep the rest */ }
  }
  // Current event may already be the completed latest / next field.
  for (const ev of current.events) {
    if (ev.completed && !pastEvents.some(p => String(p.id) === String(ev.id)))
      pastEvents.push(ev);
  }
  let upcoming = null;
  if (nextCal) {
    try { upcoming = await fetchEvent(nextCal); } catch { upcoming = null; }
    if (upcoming && !upcoming.players.length)
      upcoming = { ...upcoming, name: nextCal.label, date: nextCal.startDate };
  }
  return { pastEvents, upcoming };
}

const refreshInFlight = new Map();
async function refreshPicks(competition, deps) {
  if (refreshInFlight.has(competition)) return refreshInFlight.get(competition);
  const task = (async () => {
    const data = await deps.fetchData(competition);
    if (!data) throw new Error("no golf data");
    if (!data.pastEvents?.length && !data.upcoming) return null;
    await deps.cache.set(`${competition.toLowerCase()}-golf-data`, data, RAW_TTL_MS);
    let odds = [];
    const oddsEntry = await deps.cache.get("golf-bookmaker-odds");
    if (oddsEntry && !oddsEntry.stale) odds = oddsEntry.data;
    else {
      try {
        odds = await deps.fetchOdds();
        if (odds.length) await deps.cache.set("golf-bookmaker-odds", odds, RAW_TTL_MS);
        else if (oddsEntry) odds = oddsEntry.data;
      } catch { odds = oddsEntry ? oddsEntry.data : []; }
    }
    const out = buildPicks(data, odds, deps.now(), competition);
    if (!out) return null;
    await deps.cache.set(`${competition.toLowerCase()}-golf-picks`, out, PICKS_TTL_MS);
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

/* deps injectable for tests: { cache, fetchData, fetchOdds, now } */
async function getGolfTopPicks(competition = "PGA", deps = {}) {
  const d = {
    cache: deps.cache || persistentCache,
    fetchData: deps.fetchData || defaultFetchData,
    fetchOdds: deps.fetchOdds || defaultFetchOdds,
    now: deps.now || (() => Date.now()),
  };
  competition = String(competition || "PGA").toUpperCase();
  if (!SUPPORTED_COMPETITIONS.includes(competition)) {
    return emptyPicks({ competition,
      reason: `${competition} is not covered. Golf is PGA Tour, DP World Tour and LPGA only.` });
  }
  const picksKey = `${competition.toLowerCase()}-golf-picks`;
  const entry = await d.cache.get(picksKey);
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
      return withCacheMeta(entry.data, entry, "no-upcoming-field");
    return emptyPicks({ competition,
      reason: "No upcoming golf tournament with a published field and enough form data right now (off-season or field not out yet)." });
  } catch (e) {
    if (entry && entry.ageMs <= MAX_STALE_MS)
      return withCacheMeta(entry.data, entry, "upstream-error");
    const raw = await d.cache.get(`${competition.toLowerCase()}-golf-data`);
    if (raw && raw.ageMs <= MAX_STALE_MS) {
      const rebuilt = buildPicks(raw.data, [], d.now(), competition);
      if (rebuilt) return withCacheMeta(rebuilt, raw, "upstream-error");
    }
    return emptyPicks({ competition,
      reason: "Golf data temporarily unavailable. Nothing invented." });
  }
}

module.exports = {
  getGolfTopPicks, buildPicks, buildRatings, simulateField,
  headToHeadProb, parseGolfScoreboard, parseGolfEvent, eventResults,
  parseGolfOdds, cutLineFor, slug, SUPPORTED_COMPETITIONS,
  COMPETITIONS, CONFIG,
};
