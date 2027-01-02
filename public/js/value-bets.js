// Value-bet edge with shrinkage toward the market.
// Raw edge = modelProbability * bookOdds - 1. A raw model probability is
// overconfident on underdogs, so +90% "edges" are model error, not value.
// We shrink the model probability toward the bookmaker's implied
// probability (1/odds), keep only 35% of the model's disagreement, hide
// picks whose raw edge is unrealistic (>40%), and cap displayed edge.
(function (root, factory) {
  const api = factory();
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  if (root) { root.ppValueEdge = api.valueEdge; root.ppValueBets = api.valueBets; }
})(typeof window !== "undefined" ? window : null, function () {
  const MODEL_WEIGHT = 0.35;      // share of model-vs-market disagreement kept
  const MAX_RAW_EDGE = 0.40;      // above this the model is presumed wrong: hide
  const MAX_EDGE = 0.20;          // adjusted edge ceiling to show at all
  const DISPLAY_CAP = 0.15;       // never display more than +15%
  const MIN_EDGE = 0.01;

  function valueEdge(probability, bookOdds) {
    const p = Number(probability), odds = Number(bookOdds);
    if (!(p > 0 && p < 1) || !(odds > 1.01 && odds <= 20)) return null;
    const implied = 1 / odds;
    const rawEdge = p * odds - 1;
    if (rawEdge > MAX_RAW_EDGE) return null; // unrealistic: hide, don't advertise
    const adjustedProbability = implied + MODEL_WEIGHT * (p - implied);
    const edge = adjustedProbability * odds - 1; // = MODEL_WEIGHT * rawEdge
    if (!(edge > MIN_EDGE) || edge > MAX_EDGE) return null;
    return { edge, displayEdge: Math.min(edge, DISPLAY_CAP), rawEdge, adjustedProbability, implied };
  }

  function valueBets(picks, limit) {
    return (Array.isArray(picks) ? picks : [])
      .map(p => { const v = valueEdge(p && p.probability, p && p.bookOdds); return v ? Object.assign({}, p, v) : null; })
      .filter(Boolean)
      .sort((a, b) => b.edge - a.edge)
      .slice(0, limit || 3);
  }

  return { valueEdge, valueBets, MODEL_WEIGHT, MAX_RAW_EDGE, MAX_EDGE, DISPLAY_CAP };
});
