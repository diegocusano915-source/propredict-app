"use strict";
/* SportyBet booking-code generation — PROOF, terms-gated.
 *
 * Facts (researched 2027-01-01, see mapping-research):
 * - SportyBet offers NO official public API. Auto-generating codes by
 *   mimicking its website requests carries terms/breakage risk, so this
 *   module never does that.
 * - Manual proof passed logged-out on SportyBet NG: 3 legs
 *   (1X2 + Over/Under + BTTS/GG-NG) -> Book Bet -> code WKZ6WQ ->
 *   reload restored the exact legs/odds, stake 0, no bet placed.
 * - The only programmatic route used here is a third-party provider API
 *   (Manage Bet Codes, POST /v1/book, strict mode, load-back verified).
 *   It is NOT SportyBet's official API, it costs credits per code, and
 *   it stays OFF until BOTH env gates are set by the owner:
 *     MANAGEBETCODES_API_KEY        provider key (server-only)
 *     CODE_GENERATION_TERMS_ACK=true owner has accepted the terms risk
 *   Without both, generate returns available:false and NO code — the
 *   copy-slip fallback is the product. A code is only returned when the
 *   provider load-back verifies every selected leg (verified:true,
 *   zero failures, pick count matches). Never a fake code. */
const crypto = require("crypto");

const PROVIDER_URL = "https://api.managebetcodes.app/v1/book";

/* Only market families proven in the manual SportyBet proof
   (1X2, Over/Under, BTTS) plus Double Chance from the same canonical
   set. Team totals / half-time / corners etc. are NOT proven here:
   a leg using one fails the whole request by name — never silently
   dropped, never swapped. */
function mapLeg(leg) {
  if (!leg || !leg.homeTeam || !leg.awayTeam) return null;
  const key = String(leg.marketKey || "");
  const base = {
    home_team: String(leg.homeTeam), away_team: String(leg.awayTeam),
    sport: "football", period: "full", stat: "goals",
  };
  const simple = {
    home_win: ["result_3way", "home"], draw: ["result_3way", "draw"],
    away_win: ["result_3way", "away"],
    home_or_draw: ["double_chance", "1X"], home_or_away: ["double_chance", "12"],
    away_or_draw: ["double_chance", "2X"],
    btts_yes: ["btts", "yes"], btts_no: ["btts", "no"],
  }[key];
  if (simple) return { ...base, kind: simple[0], outcome: simple[1] };
  const m = key.match(/^(over|under)_(\d+\.5)$/);
  if (m) return { ...base, kind: "total", outcome: m[1], line: Number(m[2]) };
  return null;
}

function validateLegs(legs) {
  if (!Array.isArray(legs) || !legs.length)
    return { ok: false, error: "Tick at least one leg first." };
  if (legs.length > 20)
    return { ok: false, error: "Proof limit is 20 legs per code." };
  const seen = new Set();
  const picks = [], failures = [];
  for (const leg of legs) {
    const id = `${leg && leg.homeTeam}|${leg && leg.awayTeam}`;
    if (seen.has(id)) { failures.push(`${id.replace("|", " vs ")} — duplicate match`); continue; }
    seen.add(id);
    const pick = mapLeg(leg);
    if (!pick) failures.push(`${id.replace("|", " vs ")} — market "${(leg && (leg.market || leg.marketKey)) || "unknown"}" is not proven for SportyBet code generation yet`);
    else {
      /* Only send a price the bookmaker actually quoted; a model-fair
         price sent as fact would (rightly) fail odds re-check. */
      if (leg.oddsSource === "bookmaker" && Number(leg.odds) > 1)
        pick.odds = String(Number(leg.odds).toFixed(2));
      picks.push(pick);
    }
  }
  if (failures.length) return { ok: false, failures };
  return { ok: true, picks };
}

function gate(env) {
  if (!env.MANAGEBETCODES_API_KEY)
    return "Code generation is not switched on yet (no provider key configured). Copy the slip and build it on SportyBet — Book Bet there gives your code.";
  if (String(env.CODE_GENERATION_TERMS_ACK || "").toLowerCase() !== "true")
    return "Code generation is held at the terms-risk gate: SportyBet has no official code API, so the owner must accept that risk before this turns on. Copy the slip for now.";
  return null;
}

/* fetchImpl injected for tests. Returns one of:
   { available:false, error }            gated / failed — no code
   { available:false, failures:[...] }   unproven legs named — no code
   { available:true, code, shareUrl, totalOdds, legs } verified only */
async function generateSportyBetCode(legs, { env = process.env, fetchImpl = fetch } = {}) {
  const v = validateLegs(legs);
  if (!v.ok) return { available: false, error: v.error || "Some legs cannot be verified for a SportyBet code.", failures: v.failures || [] };
  const held = gate(env);
  if (held) return { available: false, error: held, gated: true };

  const idempotency = "pp-" + crypto.createHash("sha256")
    .update(JSON.stringify(v.picks)).digest("hex").slice(0, 32);
  let res, data;
  try {
    res = await fetchImpl(PROVIDER_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-API-Key": env.MANAGEBETCODES_API_KEY,
        "Idempotency-Key": idempotency,
      },
      body: JSON.stringify({
        bookmaker: "sportybet", picks: v.picks,
        strict: true, accept_odds_change: false,
      }),
      signal: AbortSignal.timeout(30000),
    });
    data = await res.json().catch(() => null);
  } catch {
    return { available: false, error: "Code provider unreachable right now — nothing generated. Copy the slip instead." };
  }
  const code = data && typeof data.code === "string" ? data.code.trim().toUpperCase() : "";
  const verified = !!(data && data.success && data.verified === true &&
    /^[A-Z0-9]{5,8}$/.test(code) &&
    Array.isArray(data.picks) && data.picks.length === v.picks.length &&
    (!Array.isArray(data.failures) || data.failures.length === 0));
  if (!res.ok || !verified)
    return { available: false, error: "SportyBet could not verify every leg, so no code was generated. Copy the slip and build it there — check each leg." };
  return {
    available: true, code,
    shareUrl: `https://www.sportybet.com/?shareCode=${code}&c=ng`,
    totalOdds: data.total_odds != null ? String(data.total_odds) : null,
    legs: v.picks.length,
  };
}

module.exports = { mapLeg, validateLegs, gate, generateSportyBetCode, PROVIDER_URL };
