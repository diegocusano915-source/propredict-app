/**
 * ProPredict News Data Service
 * Fetches REAL match data from football-data.org (FREE tier: 10 req/min)
 * Covers 10 football-data.org free-tier competitions with rotation
 * caps so news never starves the picks engine
 * 
 * Required env vars:
 *   FOOTBALL_DATA_KEY - Free API key from football-data.org (no credit card needed)
 *   OPENROUTER_API_KEY - OpenRouter key for AI content generation
 */

const { footballData } = require('./footballDataClient');
const { persistentCache } = require('./persistentCache');

const BASE = 'https://api.football-data.org/v4';

// Competitions verified on football-data.org FREE tier (12 total;
// WC/EC tournaments omitted from weekly news rotation).
const LEAGUES = [
  // Top 5 European leagues
  { code: 'PL',  name: 'Premier League',    country: 'England', flag: '\u{1F3F4}\u{E0067}\u{E0062}\u{E0065}\u{E006E}\u{E0067}\u{E007F}', priority: 1 },
  { code: 'PD',  name: 'La Liga',            country: 'Spain',   flag: '\ud83c\uddea\ud83c\udddf8', priority: 1 },
  { code: 'SA',  name: 'Serie A',            country: 'Italy',   flag: '\ud83c\uddee\ud83c\uddf9', priority: 1 },
  { code: 'BL1', name: 'Bundesliga',         country: 'Germany', flag: '\ud83c\udde9\ud83c\uddea', priority: 1 },
  { code: 'FL1', name: 'Ligue 1',            country: 'France',  flag: '\ud83c\uddeb\ud83c\uddf7', priority: 1 },
  { code: 'CL',  name: 'Champions League',   country: 'Europe', flag: '\u{1F3C6}', priority: 1 },
  // Secondary free-tier leagues (rotated, capped per scan)
  { code: 'ELC', name: 'Championship',       country: 'England', flag: '\u{1F3F4}\u{E0067}\u{E0062}\u{E0065}\u{E006E}\u{E0067}\u{E007F}', priority: 2 },
  { code: 'DED', name: 'Eredivisie',         country: 'Netherlands', flag: '\u{1F1F3}\u{1F1F1}', priority: 2 },
  { code: 'PPL', name: 'Primeira Liga',      country: 'Portugal', flag: '\u{1F1F5}\u{1F1F9}', priority: 2 },
  { code: 'BSA', name: 'Brazil Serie A',     country: 'Brazil', flag: '\u{1F1E7}\u{1F1F7}', priority: 2 },
];

/* Shared queue + persistent cache: news no longer competes with
   the picks engine for the 10 req/min free quota. Responses are
   cached 12h (memory/file/Supabase); on 429 or upstream error we
   serve stale cache (up to 7 days) instead of failing the run. */
const CACHE_TTL = 12 * 60 * 60 * 1000;
const MAX_STALE_MS = 7 * 24 * 60 * 60 * 1000;

async function apiGet(endpoint, ttlMs = CACHE_TTL) {
  const key = `news-fd:${endpoint}`;
  const entry = await persistentCache.get(key);
  if (entry && !entry.stale) return entry.data;
  try {
    const [pathname, query] = endpoint.split('?');
    const params = Object.fromEntries(new URLSearchParams(query || ''));
    const data = await footballData.get(pathname, params);
    await persistentCache.set(key, data, ttlMs);
    return data;
  } catch (e) {
    if (entry && entry.ageMs <= MAX_STALE_MS) {
      console.log(`  ♻️ Serving stale cached data for ${pathname} (${e.rateLimited ? 'rate limited' : 'upstream error'})`);
      return entry.data;
    }
    throw e;
  }
}

/**
 * Get fixtures for a competition in a date range
 */
async function getFixtures(competitionCode, dateFrom, dateTo) {
  const data = await apiGet(`/competitions/${competitionCode}/matches?dateFrom=${dateFrom}&dateTo=${dateTo}`);
  return (data.matches || []).map(m => normalizeMatch(m));
}

/**
 * Get all upcoming fixtures for a competition (next 7 days)
 */
async function getUpcomingFixtures(competitionCode) {
  const today = formatDate(new Date());
  const nextWeek = new Date();
  nextWeek.setDate(nextWeek.getDate() + 7);
  const to = formatDate(nextWeek);
  return getFixtures(competitionCode, today, to);
}

/**
 * Get recent finished fixtures for a competition (last 7 days)
 */
async function getRecentFixtures(competitionCode) {
  const today = formatDate(new Date());
  const lastWeek = new Date();
  lastWeek.setDate(lastWeek.getDate() - 7);
  const from = formatDate(lastWeek);
  // Short TTL: Result reports target 30-50 min after FT, so a 12h
  // cache would hide fresh results. 10 min, shared queue, capped runs.
  const data = await apiGet(`/competitions/${competitionCode}/matches?dateFrom=${from}&dateTo=${today}&status=FINISHED`, 10 * 60 * 1000);
  return (data.matches || []).map(m => normalizeMatch(m));
}

/**
 * Get league standings
 */
async function getStandings(competitionCode) {
  const data = await apiGet(`/competitions/${competitionCode}/standings`, 6 * 60 * 60 * 1000);
  return (data.standings?.[0]?.table || []).map(s => ({
    rank: s.position,
    team: s.team.name,
    logo: s.team.crest,
    teamId: s.team.id,
    played: s.playedGames,
    wins: s.won,
    draws: s.draw,
    losses: s.lost,
    goalsFor: s.goalsFor,
    goalsAgainst: s.goalsAgainst,
    goalDiff: s.goalDifference,
    points: s.points,
    form: s.form || ''
  }));
}

/**
 * Get head-to-head between two teams
 */
async function getHeadToHead(team1Id, team2Id) {
  // football-data.org has no opponent filter, so fetch team1's matches & filter
  try {
    const data = await apiGet(`/teams/${team1Id}/matches?limit=50&status=FINISHED`);
    const h2h = (data.matches || []).filter(m =>
      (m.homeTeam.id === team2Id || m.awayTeam.id === team2Id)
    ).slice(-5).map(m => ({
      date: m.utcDate,
      homeTeam: m.homeTeam.name,
      awayTeam: m.awayTeam.name,
      homeGoals: m.score?.fullTime?.home,
      awayGoals: m.score?.fullTime?.away,
      winner: m.score?.winner || 'draw',
      competition: m.competition?.name || ''
    }));
    return h2h;
  } catch (err) {
    console.error(`H2H lookup failed for teams ${team1Id}/${team2Id}: ${err.message}`);
    return [];
  }
}

/**
 * Get top scorers for a competition
 */
async function getTopScorers(competitionCode) {
  const data = await apiGet(`/competitions/${competitionCode}/scorers`);
  return (data.scorers || []).slice(0, 10).map(s => ({
    name: s.player.name,
    team: s.team.name,
    goals: s.goals || 0,
    assists: s.assists || 0,
    playedMinutes: s.playedMinutes || 0,
    rating: s.rating || '0'
  }));
}

/* Final match statistics check. Free tier may omit goals/bookings/
   substitutions; return only fields actually present, never invented. */
async function getMatchStatistics(matchId) {
  try {
    const data = await apiGet(`/matches/${matchId}`, 6 * 60 * 60 * 1000);
    const m = data.match || data;
    const stats = {
      status: m.status || null,
      halfTime: m.score?.halfTime || null,
      fullTime: m.score?.fullTime || null,
      winner: m.score?.winner || null,
      goals: Array.isArray(m.goals) ? m.goals.map(g => ({
        minute: g.minute ?? null, team: g.team?.name || null,
        scorer: g.scorer?.name || null, assist: g.assist?.name || null,
        type: g.type || null })).filter(g => g.scorer) : [],
      bookings: Array.isArray(m.bookings) ? m.bookings.map(b => ({
        minute: b.minute ?? null, team: b.team?.name || null,
        player: b.player?.name || null, card: b.card || null })).filter(b => b.player) : [],
      substitutions: Array.isArray(m.substitutions) ? m.substitutions.length : null,
      referees: Array.isArray(m.referees) ? m.referees.map(r => r.name).filter(Boolean) : []
    };
    stats.available = !!(stats.fullTime && (stats.goals.length || stats.bookings.length || stats.halfTime));
    if (!stats.available) stats.reason = 'Detailed final statistics unavailable on current football-data.org plan; final score only.';
    return stats;
  } catch (e) {
    return { available: false, goals: [], bookings: [], substitutions: null,
      reason: 'Detailed final statistics unavailable from football-data.org; final score only.' };
  }
}

/**
 * Normalize a football-data.org match to our internal format
 */
function normalizeMatch(m) {
  const ftHome = m.score?.fullTime?.home;
  const ftAway = m.score?.fullTime?.away;
  const isFinished = m.status === 'FINISHED';
  const isScheduled = m.status === 'SCHEDULED' || m.status === 'TIMED';
  const isInPlay = ['IN_PLAY', 'PAUSED', 'HALFTIME'].includes(m.status);

  return {
    id: m.id,
    date: m.utcDate,
    status: isFinished ? 'FT' : isInPlay ? 'LIVE' : isScheduled ? 'NS' : m.status,
    homeTeam: {
      id: m.homeTeam.id,
      name: m.homeTeam.name,
      logo: m.homeTeam.crest || '',
      winner: isFinished ? (ftHome > ftAway) : null
    },
    awayTeam: {
      id: m.awayTeam.id,
      name: m.awayTeam.name,
      logo: m.awayTeam.crest || '',
      winner: isFinished ? (ftAway > ftHome) : null
    },
    goals: {
      home: isFinished ? ftHome : null,
      away: isFinished ? ftAway : null
    },
    league: {
      code: m.competition?.code || '',
      name: m.competition?.name || '',
      country: '',
      flag: '',
      logo: m.competition?.emblem || '',
      round: m.matchday ? `Matchday ${m.matchday}` : ''
    },
    matchday: m.matchday || null
  };
}

/**
 * Scan this week's matches across all leagues
 * Returns fixtures grouped by league
 */
async function scanWeeklyMatches() {
  const today = new Date();
  const lastWeek = new Date(today);
  lastWeek.setDate(today.getDate() - 7);
  const nextWeek = new Date(today);
  nextWeek.setDate(today.getDate() + 7);

  const dateFrom = formatDate(lastWeek);
  const dateTo = formatDate(nextWeek);

  console.log(`\ud83d\udccd Scanning fixtures from ${dateFrom} to ${dateTo}...`);

  const results = [];
  let apiCalls = 0;

  const sortedLeagues = [...LEAGUES].sort((a, b) => a.priority - b.priority);
  // Quota cap: all priority-1 + rotate 2 priority-2 per scan (8 calls max,
  // 12h cache, shared queue) instead of every league every run.
  const p1 = sortedLeagues.filter(l => l.priority === 1);
  const p2 = sortedLeagues.filter(l => l.priority > 1);
  const rot = p2.length ? Math.floor(Date.now() / 86400000) % p2.length : 0;
  const scanLeagues = [...p1, ...p2.slice(rot).concat(p2.slice(0, rot)).slice(0, 2)];

  for (const league of scanLeagues) {
    try {
      const fixtures = await getFixtures(league.code, dateFrom, dateTo);
      apiCalls++;

      if (!fixtures || fixtures.length === 0) continue;

      // Tag with our league metadata
      const tagged = fixtures.map(f => ({
        ...f,
        league: { ...f.league, id: league.code, country: league.country, flag: league.flag, name: league.name }
      }));

      results.push({
        league,
        fixtures: tagged,
        matchCount: tagged.length
      });

      console.log(`  \u2705 ${league.name}: ${tagged.length} matches`);
    } catch (err) {
      const msg = err.response?.data?.message || err.message;
      console.error(`  \u274c ${league.name}: ${msg}`);
    }
  }

  console.log(`\ud83d\udcca Scan complete: ${results.length} leagues, ${results.reduce((s, r) => s + r.matchCount, 0)} total matches, ${apiCalls} API calls`);
  return { dateFrom, dateTo, results, apiCalls };
}

/**
 * Select matches for news articles (2-3 PL + 2-3 from other leagues)
 */
function selectNewsMatches(weeklyData) {
  const selected = [];
  const usedLeagues = new Set();

  // Pick 2-3 Premier League matches
  const pl = weeklyData.results.find(r => r.league.code === 'PL');
  if (pl && pl.fixtures.length > 0) {
    const plMatches = pickBestMatches(pl.fixtures, 3);
    selected.push(...plMatches.map(m => ({ ...m, selectionReason: 'Premier League spotlight' })));
    usedLeagues.add('PL');
  }

  // Pick 2-3 from other priority-1 leagues
  const otherTopLeagues = weeklyData.results
    .filter(r => r.league.priority === 1 && !usedLeagues.has(r.league.code))
    .sort((a, b) => b.matchCount - a.matchCount);

  for (const item of otherTopLeagues.slice(0, 2)) {
    const matches = pickBestMatches(item.fixtures, 2);
    selected.push(...matches.map(m => ({ ...m, selectionReason: `${item.league.name} spotlight` })));
    usedLeagues.add(item.league.code);
  }

  // Pick 1-2 from priority-2 leagues for variety
  const otherLeagues = weeklyData.results
    .filter(r => !usedLeagues.has(r.league.code))
    .sort((a, b) => b.matchCount - a.matchCount);

  for (const item of otherLeagues.slice(0, 2)) {
    const matches = pickBestMatches(item.fixtures, 1);
    selected.push(...matches.map(m => ({ ...m, selectionReason: `${item.league.name} feature` })));
  }

  return selected;
}

/**
 * Pick the most interesting matches
 */
function pickBestMatches(fixtures, count) {
  const scored = fixtures.map(f => {
    let score = 0;
    if (f.status === 'NS' || f.status === 'LIVE') score += 10;
    if (f.status === 'FT') score += 3;
    const day = new Date(f.date).getDay();
    if (day === 0 || day === 6) score += 5;
    return { ...f, _score: score };
  });
  scored.sort((a, b) => b._score - a._score);
  return scored.slice(0, count);
}

/**
 * Get enrichment data for selected matches (H2H)
 */
async function enrichMatchData(matches) {
  const enriched = [];
  matches = matches.slice(0, 4); // freemium cap: max 4 H2H calls per run

  for (const match of matches) {
    try {
      const h2h = await getHeadToHead(match.homeTeam.id, match.awayTeam.id);
      enriched.push({ ...match, headToHead: h2h });
    } catch (err) {
      console.error(`H2H failed for ${match.homeTeam.name} vs ${match.awayTeam.name}: ${err.message}`);
      enriched.push({ ...match, headToHead: [] });
    }
  }

  return enriched;
}

/**
 * Get league standings for article context
 */
async function getLeagueContext(leagueCode) {
  try {
    // Freemium: standings only — the scorers call doubled the
    // per-league cost for minor article colour.
    const standings = await getStandings(leagueCode);
    return { standings, topScorers: [] };
  } catch (err) {
    console.error(`League context failed for ${leagueCode}: ${err.message}`);
    return { standings: [], topScorers: [] };
  }
}

function formatDate(date) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function formatDatePretty(dateStr) {
  const d = new Date(dateStr);
  return d.toLocaleDateString('en-US', {
    weekday: 'long', year: 'numeric', month: 'long', day: 'numeric'
  });
}

module.exports = {
  LEAGUES,
  scanWeeklyMatches,
  selectNewsMatches,
  enrichMatchData,
  getLeagueContext,
  getFixtures,
  getUpcomingFixtures,
  getRecentFixtures,
  getStandings,
  getHeadToHead,
  getTopScorers,
  getMatchStatistics,
  formatDate,
  formatDatePretty
};
