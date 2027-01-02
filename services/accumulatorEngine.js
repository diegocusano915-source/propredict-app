/* ==========================================================
   RISK CLASSIFICATION ENGINE
========================================================== */
function classifyRisk(combinedProbability) {
  const value = parseFloat(combinedProbability);

  if (value >= 70) return "Low Risk";
  if (value >= 50) return "Moderate Risk";
  if (value >= 30) return "High Risk";
  return "Extreme Risk";
}

/* ==========================================================
   EXTRACT BEST AVAILABLE PROBABILITY
========================================================== */
function extractProbability(pick) {

  if (pick.adjustedProbability !== undefined) {
    return parseFloat(pick.adjustedProbability);
  }

  if (pick.impliedProbability !== undefined) {
    return parseFloat(pick.impliedProbability);
  }

  if (pick.probability !== undefined) {
    return parseFloat(pick.probability);
  }

  return 0;
}

/* ==========================================================
   BASIC ACCUMULATOR CALCULATION (MANUAL MODE)
   — UNCHANGED
========================================================== */
function calculateAccumulator(selections) {

  if (!Array.isArray(selections) || selections.length === 0) {
    return {
      combinedProbability: 0,
      decimalOdds: 0,
      riskLevel: "No Selections"
    };
  }

  let combinedProbabilityDecimal = 1;

  for (const pick of selections) {

    const probabilityPercent = extractProbability(pick);
    if (!probabilityPercent || probabilityPercent <= 0) continue;

    const probabilityDecimal = probabilityPercent / 100;
    combinedProbabilityDecimal *= probabilityDecimal;
  }

  const combinedProbabilityPercent =
    (combinedProbabilityDecimal * 100).toFixed(2);

  const decimalOdds =
    combinedProbabilityDecimal > 0
      ? (1 / combinedProbabilityDecimal).toFixed(2)
      : 0;

  return {
    combinedProbability: combinedProbabilityPercent,
    decimalOdds: decimalOdds,
    riskLevel: classifyRisk(combinedProbabilityPercent)
  };
}

/* ==========================================================
   SPORT-SPECIFIC TIER CONFIGURATION (V2)
========================================================== */
function getTierConfig(tier, sport) {

  const baseConfig = {
    conservative: { minOdds: 8, maxOdds: 18, minProb: 72 },
    balanced: { minOdds: 18, maxOdds: 45, minProb: 65 },
    aggressive: { minOdds: 45, maxOdds: 90, minProb: 60 },
    highrisk: { minOdds: 90, maxOdds: 160, minProb: 55 }
  };

  let config = baseConfig[tier] || baseConfig.balanced;

  // ✅ Sport-based calibration
  if (sport === "mlb" || sport === "nhl") {
    config = { ...config, minProb: config.minProb - 3 };
  }

  if (sport === "basketball") {
    config = { ...config, minProb: config.minProb - 2 };
  }

  if (sport === "football") {
    config = { ...config, minProb: config.minProb };
  }

  return config;
}

/* ==========================================================
   CORRELATION GUARD (BASIC VERSION)
   Prevent:
   - Same match duplicate
   - Same market type stacking
========================================================== */
function isCorrelated(pick, selected) {

  for (const existing of selected) {

    if (existing.matchId === pick.matchId) return true;

    // Prevent stacking totals + spreads from same match
    if (
      existing.matchId === pick.matchId &&
      existing.market !== pick.market
    ) {
      return true;
    }
  }

  return false;
}

/* ==========================================================
   SMART ACCUMULATOR GENERATOR V2
========================================================== */
function generateSmartAccumulator(allMarkets, options = {}) {

  const tier = options.tier || "balanced";
  const sport = options.sport || "football";

  const { minOdds, maxOdds, minProb } = getTierConfig(tier, sport);
  const targetMid = (minOdds + maxOdds) / 2;

  if (!allMarkets || typeof allMarkets !== "object") {
    return { selections: [], combinedProbability: 0, decimalOdds: 0 };
  }

  // Accept a flat pick array OR grouped markets { h2h: [...], totals: [...] }
  // (the football engine returns grouped markets).
  const groups = Array.isArray(allMarkets) ? [allMarkets] : Object.values(allMarkets);
  const flattened = [];
  const seen = new Set();
  for (const picks of groups) {
    if (!Array.isArray(picks)) continue;
    for (const pick of picks) {
      const probability = extractProbability(pick); // model probability, no boost
      const dedupeKey = `${pick.matchId}|${pick.marketKey || pick.market}`;
      if (probability >= minProb && probability < 100 && !seen.has(dedupeKey)) {
        seen.add(dedupeKey);
        flattened.push({ ...pick, probability });
      }
    }
  }

  // ✅ Sort by weighted probability
  flattened.sort((a, b) => b.probability - a.probability);

  let bestResult = null;

  for (let start = 0; start < flattened.length; start++) {

    const selected = [];
    let combinedProbabilityDecimal = 1;
    let currentOdds = 1;

    for (let i = start; i < flattened.length; i++) {

      const pick = flattened[i];

      if (isCorrelated(pick, selected)) continue;

      const probabilityDecimal = pick.probability / 100;

      combinedProbabilityDecimal *= probabilityDecimal;
      // Real bookmaker/fair odds product when picks carry odds, else fair price.
      currentOdds = [...selected, pick].reduce(
        (acc, x) => acc * (parseFloat(x.odds) > 1 ? parseFloat(x.odds) : 100 / x.probability), 1);

      selected.push(pick);

      if (currentOdds >= minOdds && currentOdds <= maxOdds) {

        const distanceFromMid = Math.abs(currentOdds - targetMid);

        if (!bestResult || distanceFromMid < bestResult.distance) {

          bestResult = {
            selections: [...selected],
            combinedProbabilityDecimal,
            decimalOdds: currentOdds,
            distance: distanceFromMid
          };
        }
      }

      if (currentOdds > maxOdds) break;
    }
  }

  if (!bestResult) {
    return {
      tier,
      selections: [],
      combinedProbability: 0,
      decimalOdds: 0,
      riskLevel: "No Valid Combination"
    };
  }

  const combinedProbabilityPercent =
    (bestResult.combinedProbabilityDecimal * 100).toFixed(2);

  return {
    tier,
    selections: bestResult.selections,
    combinedProbability: combinedProbabilityPercent,
    decimalOdds: bestResult.decimalOdds.toFixed(2),
    riskLevel: classifyRisk(combinedProbabilityPercent)
  };
}


/* ==========================================================
   2-ODDS GENERATOR (Peter's safe-legs slip)
   Target combined odds ~2.00 from safe legs only: high model
   probability, different matches, no draws/longshots. The
   combined probability is the honest product of leg
   probabilities — never dressed up as 80% or a sure win.
   Odds used: real bookmaker price when present, otherwise
   the model's fair odds, labelled as such.
========================================================== */
const SAFE_TWO_ODDS_MARKETS = new Set([
  "home_or_draw", "away_or_draw", "home_or_away",
  "over_1.5", "over_0.5", "under_3.5", "under_4.5",
  "home_over_0.5", "away_over_0.5", "home_under_2.5", "away_under_2.5",
  "ht_over_0.5", "ht_under_1.5",
]);

/* Basketball safe legs: winner / easier spread side / under a high
   total / under a high team total / 1st-half under. Probability and
   sample filters below still decide — a market name alone is never
   "safe", and combined probability stays the honest product. */
function isSafeTwoOddsMarket(key) {
  if (!key) return false;
  if (SAFE_TWO_ODDS_MARKETS.has(key)) return true;
  if (/^bb_(winner_(home|away)|spread_(home|away)_[+-]|total_under_|team_total_(home|away)_under_|h1_total_under_)/.test(key)) return true;
  // Tennis safe legs: strong winner / +1.5 sets (win a set) /
  // under a high total-games line. First-set legs excluded (volatile).
  if (/^tn_(winner_(home|away)|set_hcap_(home|away)_\+1\.5|total_games_under_)/.test(key)) return true;
  // Darts safe legs: strong winner / plus leg handicap / under a
  // high total-legs line. 180s/checkout legs never exist (no data).
  if (/^dt_(winner_(home|away)|leg_hcap_(home|away)_\+|total_legs_under_)/.test(key)) return true;
  // NFL safe legs: strong winner / plus spread / under a high
  // total / under a high team total / 1st-half under. Quarter
  // legs excluded (volatile, low scoring).
  if (/^nf_(winner_(home|away)|spread_(home|away)_\+|total_under_|team_total_(home|away)_under_|h1_total_under_)/.test(key)) return true;
  // MMA safe legs: strong winner / goes the distance / over a
  // rounds line. Method and under-rounds legs excluded (volatile).
  if (/^mm_(winner_(home|away)|distance_yes|rounds_over_)/.test(key)) return true;
  // NHL safe legs: strong winner (incl. OT) / +1.5 puck line /
  // under a high total / under a high team total. Regulation
  // 3-way and period legs excluded (draw/volatile).
  if (/^nh_(winner_(home|away)|puck_(home|away)_\+1\.5|total_under_|team_total_(home|away)_under_)/.test(key)) return true;
  // MLB safe legs: strong winner / +1.5 run line / under a high
  // total / under a high team total. First-5 legs excluded
  // (starter-dependent, volatile).
  if (/^ml_(winner_(home|away)|run_(home|away)_\+1\.5|total_under_|team_total_(home|away)_under_)/.test(key)) return true;
  // Golf safe legs: strong top-20 / make-cut / head-to-head
  // favourite. Outright winner and top-5/10 excluded (volatile);
  // one leg per tournament still applies via matchId.
  if (/^gf_(top20_|make_cut_|h2h_)/.test(key)) return true;
  // Table tennis safe legs: strong winner / plus set handicap /
  // under a high total-sets or total-points line. Minus handicaps
  // and overs excluded (volatile).
  if (/^tt_(winner_(home|away)|set_hcap_(home|away)_\+|total_sets_under_|total_points_under_)/.test(key)) return true;
  // Rugby (union ru_ / league rl_) safe legs: strong winner /
  // plus handicap / under a high total / under a high team
  // total. Draw and half-time legs excluded (volatile).
  return /^r[ul]_(winner_(home|away)|handicap_(home|away)_\+|total_under_|team_total_(home|away)_under_)/.test(key);
}

function generateTwoOdds(allMarkets, options = {}) {
  const target = options.target || 2.0;
  const minOdds = options.minOdds || 1.85;
  const maxOdds = options.maxOdds || 2.15;
  const minLegProb = options.minLegProb || 62; // percent, safe legs only
  const maxLegs = options.maxLegs || 4;
  const windowDays = options.windowDays || null; // upcoming window when set (server sets 7)
  const nowMs = options.now != null ? options.now : Date.now();
  if (!allMarkets || typeof allMarkets !== "object") {
    return { selections: [], combinedOdds: 0, combinedProbability: 0, target,
             reason: "No market data available." };
  }
  const groups = Array.isArray(allMarkets) ? [allMarkets] : Object.values(allMarkets);
  const seen = new Set();
  const candidates = [];
  for (const picks of groups) {
    if (!Array.isArray(picks)) continue;
    for (const pick of picks) {
      const probability = extractProbability(pick);
      if (!isSafeTwoOddsMarket(pick.marketKey)) continue;
      if (probability < minLegProb || probability > 95) continue;
      if (pick.sampleSize != null && pick.sampleSize < 6) continue; // thin data, not safe
      const odds = parseFloat(pick.odds);
      if (!odds || odds <= 1.01 || odds > 1.9) continue;
      // Upcoming only: skip started/finished and fixtures beyond the window.
      const kickoff = pick.matchDate ? new Date(pick.matchDate).getTime() : NaN;
      if (windowDays && Number.isFinite(kickoff)) {
        if (kickoff < nowMs - 2 * 3600 * 1000) continue;
        if (kickoff > nowMs + windowDays * 24 * 3600 * 1000) continue;
      }
      const key = `${pick.matchId}|${pick.marketKey}`;
      if (seen.has(key)) continue;
      seen.add(key);
      candidates.push({ ...pick, probability, odds });
    }
  }
  candidates.sort((a, b) => b.probability - a.probability);
  // Diverse pool: taking only the highest-probability legs starves the
  // search (their odds are too short to combine to ~2.00). Round-robin
  // across odds buckets, safest first inside each bucket.
  const buckets = [[1.01,1.15],[1.15,1.30],[1.30,1.45],[1.45,1.60],[1.60,1.91]]
    .map(([lo,hi]) => candidates.filter(c => c.odds >= lo && c.odds < hi));
  const pool = [];
  for (let i = 0; pool.length < 48; i++) {
    let added = false;
    for (const b of buckets) if (b[i] && pool.length < 48) { pool.push(b[i]); added = true; }
    if (!added) break;
  }
  let best = null;      // inside the ~2.00 band
  let closest = null;   // closest safe slip when the band is unreachable
  const consider = (combo) => {
    const combinedOdds = combo.reduce((a, x) => a * x.odds, 1);
    if (combinedOdds < 1.30 || combinedOdds > 2.30) return;
    const combinedProb = combo.reduce((a, x) => a * (x.probability / 100), 1);
    const weakest = Math.min(...combo.map(x => x.probability));
    // Prefer honest probability, closeness to target, fewer legs, and a
    // stronger weakest leg (riskiest options removed, never added).
    const score = combinedProb - Math.abs(combinedOdds - target) * 0.05
      - combo.length * 0.002 + weakest * 0.0005;
    const entry = { combo: [...combo], combinedOdds, combinedProb, score };
    if (combinedOdds >= minOdds && combinedOdds <= maxOdds) {
      if (!best || score > best.score) best = entry;
    } else if (!closest
        || Math.abs(combinedOdds - target) < Math.abs(closest.combinedOdds - target) - 0.01
        || (Math.abs(Math.abs(combinedOdds - target) - Math.abs(closest.combinedOdds - target)) <= 0.01
            && score > closest.score)) {
      closest = entry;
    }
  };
  const walk = (start, combo, usedMatches, oddsSoFar) => {
    if (combo.length >= 2) consider(combo);
    if (combo.length >= maxLegs) return;
    for (let i = start; i < pool.length; i++) {
      const pick = pool[i];
      if (usedMatches.has(pick.matchId)) continue; // one leg per match
      if (oddsSoFar * pick.odds > 2.30) continue; // beyond closest-slip cap
      combo.push(pick); usedMatches.add(pick.matchId);
      walk(i + 1, combo, usedMatches, oddsSoFar * pick.odds);
      combo.pop(); usedMatches.delete(pick.matchId);
    }
  };
  walk(0, [], new Set(), 1);
  const chosen = best || closest;
  if (!chosen) {
    return { selections: [], combinedOdds: 0, combinedProbability: 0, target,
             reason: windowDays ? `No safe legs in the next ${windowDays} days of real fixtures. No slip forced.` : "No safe combination from real fixtures. No slip forced." };
  }
  const exact = !!best;
  const combinedOdds = Math.round(chosen.combinedOdds * 100) / 100;
  const sources = new Set(chosen.combo.map(x => x.oddsSource || "model-fair"));
  return {
    selections: chosen.combo,
    combinedOdds,
    combinedProbability: Math.round(chosen.combinedProb * 1000) / 10, // honest %, e.g. 52.4
    target,
    exact,
    windowDays,
    oddsSource: sources.size === 1 ? [...sources][0] : "mixed",
    riskLevel: classifyRisk(chosen.combinedProb * 100),
    note: exact
      ? "Model probability, not a guarantee. Safe legs only; riskiest options excluded."
      : `Closest safe slip: ${combinedOdds.toFixed(2)} actual combined odds — no safe combination reaches ~2.00${windowDays ? ` in the next ${windowDays} days` : ""}. Nothing forced or faked.`,
  };
}

module.exports = {
  calculateAccumulator,
  generateSmartAccumulator,
  generateTwoOdds,
  SAFE_TWO_ODDS_MARKETS,
  isSafeTwoOddsMarket
};
