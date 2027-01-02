"use strict";
/* Exact odds calculators — pure maths, no data feed, no invented
   numbers. UMD so the same file runs in the browser and in tests. */
(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.ProPredictCalculators = api;
})(typeof self !== "undefined" ? self : this, function () {
  function gcd(a, b) { return b ? gcd(b, a % b) : a; }

  /* Decimal odds -> fractional / American / implied probability.
     Returns null for anything that is not a real price (> 1). */
  function convertDecimalOdds(decimal) {
    const d = Number(decimal);
    if (!Number.isFinite(d) || d <= 1) return null;
    const profit = d - 1;
    // Exact fraction from the decimal string the user typed (max 4dp
    // is plenty for bookmaker prices); reduced by gcd.
    const scaled = Math.round(profit * 10000);
    const g = gcd(scaled, 10000) || 1;
    const american = d >= 2
      ? Math.round(profit * 100)
      : -Math.round(100 / profit);
    return {
      decimal: d,
      fractional: `${scaled / g}/${10000 / g}`,
      american: american > 0 ? `+${american}` : String(american),
      impliedProbability: Math.round((100 / d) * 10) / 10,
    };
  }

  /* Accumulator: stake + decimal leg odds -> total odds, payout,
     profit, implied probability. Null on any invalid leg/stake. */
  function accumulator(stake, legs) {
    const s = Number(stake);
    if (!Number.isFinite(s) || s <= 0 || !Array.isArray(legs) || !legs.length)
      return null;
    const odds = legs.map(Number);
    if (odds.some((o) => !Number.isFinite(o) || o <= 1)) return null;
    const totalOdds = odds.reduce((a, b) => a * b, 1);
    const payout = s * totalOdds;
    const round2 = (n) => Math.round(n * 100) / 100;
    return {
      legs: odds.length,
      totalOdds: Math.round(totalOdds * 100) / 100,
      stake: round2(s),
      payout: round2(payout),
      profit: round2(payout - s),
      impliedProbability: Math.round((100 / totalOdds) * 10) / 10,
    };
  }

  return { convertDecimalOdds, accumulator };
});
