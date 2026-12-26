const { getCache, setCache } = require("../services/multiSportCache");
const { persistentCache } = require("../services/persistentCache");

const BASE_URL = "https://api.the-odds-api.com/v4/sports";

/* ==========================================================
   COVERAGE UPDATE
   ----------------------------------------------------------
   Using controlled configuration:
   Regions: uk,eu
   Markets: h2h
========================================================== */

/* --------------------------------------------------
   CONFIDENCE ENGINE
-------------------------------------------------- */
function getConfidenceLabel(value) {
  const num = parseFloat(value);
  if (num >= 80) return "Elite";
  if (num >= 70) return "Strong";
  if (num >= 60) return "Medium";
  return "Low";
}

/* --------------------------------------------------
   IMPLIED PROBABILITY
-------------------------------------------------- */
function calculateImpliedProbability(decimalOdds) {
  if (!decimalOdds || decimalOdds <= 0) return 0;
  return (1 / decimalOdds) * 100;
}

/* --------------------------------------------------
   REMOVE OVERROUND
-------------------------------------------------- */
function removeOverround(impliedProbabilities) {
  const total = impliedProbabilities.reduce((sum, p) => sum + p, 0);
  if (!total || total <= 0) return impliedProbabilities;
  return impliedProbabilities.map(p => (p / total) * 100);
}

/* --------------------------------------------------
   HYBRID MODEL
-------------------------------------------------- */
function calculateHybridProbability(impliedProbability) {
  // No cosmetic boost: market-implied probability is reported as-is.
  // Model probabilities come from engines/footballEngine.js.
  return Math.max(0, Math.min(100, impliedProbability));
}

/* --------------------------------------------------
   MAP COMPETITION
-------------------------------------------------- */
function mapCompetitionToSportKey(code) {
  const c = code.toUpperCase();

  if (c === "PL") return "soccer_epl";
  if (c === "SA") return "soccer_italy_serie_a";
  if (c === "BL1") return "soccer_germany_bundesliga";
  if (c === "PD") return "soccer_spain_la_liga";
  if (c === "FL1") return "soccer_france_ligue_one";
  if (c === "EFL") return "soccer_england_championship";
  if (c === "BL2") return "soccer_germany_bundesliga2";
  if (c === "SB") return "soccer_italy_serie_b";
  if (c === "FL2") return "soccer_france_ligue_two";
  if (c === "SD") return "soccer_spain_segunda_division";
  if (c === "SPL") return "soccer_saudi_arabia_pro_league";
  if (c === "J1") return "soccer_japan_j1_league";
  if (c === "ALLS") return "soccer_sweden_allsvenskan";
  if (c === "UCL") return "soccer_uefa_champs_league";
  if (c === "UEL") return "soccer_uefa_europa_league";

  return "soccer_epl";
}

/* --------------------------------------------------
   SAFE REQUEST
-------------------------------------------------- */
async function safeRequest(url, params) {
  const axios = require("axios");
  try {
    const response = await axios.get(url, { params });
    return response.data;
  } catch (error) {
    console.error("Football Odds API error:", error.response?.data || error.message);
    return null;
  }
}

/* --------------------------------------------------
   EXTRACT MARKETS
-------------------------------------------------- */
function extractMarkets(data, groupedMarkets) {

  for (const game of data.slice(0, 15)) {

    if (!game.bookmakers || !Array.isArray(game.bookmakers)) continue;

    const bestH2HPrices = {};

    for (const bookmaker of game.bookmakers) {

      if (!bookmaker.markets) continue;

      for (const market of bookmaker.markets) {

        if (market.key === "h2h" && Array.isArray(market.outcomes)) {
          for (const outcome of market.outcomes) {
            if (!bestH2HPrices[outcome.name] ||
                outcome.price > bestH2HPrices[outcome.name]) {
              bestH2HPrices[outcome.name] = outcome.price;
            }
          }
        }
      }
    }

    const h2hNames = Object.keys(bestH2HPrices);
    const h2hPrices = Object.values(bestH2HPrices);

    if (h2hNames.length > 1) {

      const h2hImplied = h2hPrices.map(price =>
        calculateImpliedProbability(price)
      );

      const h2hAdjusted = removeOverround(h2hImplied);

      for (let i = 0; i < h2hNames.length; i++) {

        const name = h2hNames[i];
        const implied = h2hAdjusted[i] || 0;
        const hybrid = calculateHybridProbability(implied);

        groupedMarkets.h2h.push({
          matchId: game.id,
          homeTeam: game.home_team,
          awayTeam: game.away_team,
          market: `Win: ${name}`,
          impliedProbability: implied.toFixed(1),
          adjustedProbability: hybrid.toFixed(1),
          confidence: getConfidenceLabel(hybrid),
          // REAL best bookmaker price for this outcome (no invented odds)
          odds: h2hPrices[i]
        });
      }
    }
  }
}

/* --------------------------------------------------
   MAIN FUNCTION
-------------------------------------------------- */
async function getFootballOddsTopPicks(competition) {

  const cacheKey = `football-${competition}`;
  const cached = getCache(cacheKey);
  if (cached) return cached;

  const apiKey = process.env.ODDS_API_KEY;
  if (!apiKey) {
    return { h2h: [], double_chance: [], totals: [] };
  }

  const sportKey = mapCompetitionToSportKey(competition);

  const groupedMarkets = {
    h2h: [],
    double_chance: [],
    totals: []
  };

  const data = await safeRequest(
    `${BASE_URL}/${sportKey}/odds`,
    {
      apiKey: apiKey,
      regions: "uk,eu",
      markets: "h2h",
      oddsFormat: "decimal"
    }
  );

  if (Array.isArray(data) && data.length > 0) {
    extractMarkets(data, groupedMarkets);
  }

  setCache(cacheKey, groupedMarkets);

  return groupedMarkets;
}

/* Best real bookmaker prices per match for value calculation.
   Returns [{ homeTeam, awayTeam, prices: { home_win, draw, away_win,
   over_2.5, under_2.5 } }] — prices only, no probabilities invented. */
const oddsInFlight = new Map();

/* Persistent (memory/file/Supabase) + stale-on-error: The Odds API
   free credits are precious, so prices are cached 12h and stale
   prices (up to 7 days) beat burning credits or losing value data.
   On any failure with no cache we return [] and the model shows
   labelled model-fair odds — never invented bookmaker prices. */
async function getFootballBookmakerOdds(competition, deps = {}) {
  const cache = deps.cache || persistentCache;
  const cacheKey = `football-bookmaker-odds-${competition}`;
  const entry = await cache.get(cacheKey);
  if (entry && !entry.stale) return entry.data;
  if (oddsInFlight.has(cacheKey)) return oddsInFlight.get(cacheKey);
  const task = (async () => {
    const apiKey = process.env.ODDS_API_KEY;
    if (!apiKey) return entry ? entry.data : [];
    const sportKey = mapCompetitionToSportKey(competition);
    const data = await safeRequest(`${BASE_URL}/${sportKey}/odds`, {
      apiKey, regions: "uk,eu", markets: "h2h,totals", oddsFormat: "decimal"
    });
    if (!Array.isArray(data)) return entry ? entry.data : [];
    const mapped = data.map(game => {
      const prices = {};
      for (const bookmaker of game.bookmakers || []) {
        for (const market of bookmaker.markets || []) {
          for (const outcome of market.outcomes || []) {
            let key = null;
            if (market.key === "h2h") {
              key = outcome.name === game.home_team ? "home_win"
                  : outcome.name === game.away_team ? "away_win"
                  : outcome.name === "Draw" ? "draw" : null;
            } else if (market.key === "totals" && outcome.point === 2.5) {
              key = outcome.name === "Over" ? "over_2.5" : outcome.name === "Under" ? "under_2.5" : null;
            }
            if (key && (!prices[key] || outcome.price > prices[key])) prices[key] = outcome.price;
          }
        }
      }
      return { homeTeam: game.home_team, awayTeam: game.away_team, prices };
    });
    await cache.set(cacheKey, mapped, 12 * 3600 * 1000);
    return mapped;
  })();
  oddsInFlight.set(cacheKey, task);
  task.then(() => oddsInFlight.delete(cacheKey), () => oddsInFlight.delete(cacheKey));
  return task;
}

module.exports = {
  getFootballOddsTopPicks,
  getFootballBookmakerOdds
};
