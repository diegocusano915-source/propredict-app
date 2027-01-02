const { test } = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const path = require("path");
const { mapLeg, validateLegs, generateSportyBetCode } =
  require("../services/sportybetCode");

const legs = [
  { homeTeam: "Arsenal", awayTeam: "Ipswich Town", marketKey: "home_win", market: "Win: Arsenal", odds: 1.16, oddsSource: "bookmaker" },
  { homeTeam: "Brentford", awayTeam: "Crystal Palace", marketKey: "over_2.5", market: "Over 2.5 Goals", odds: 1.91, oddsSource: "model-fair" },
  { homeTeam: "Brighton", awayTeam: "Man Utd", marketKey: "btts_yes", market: "BTTS: Yes", odds: 1.55, oddsSource: "bookmaker" },
];

test("mapLeg: only proven families map, rest rejected", () => {
  assert.deepStrictEqual(mapLeg(legs[0]), {
    home_team: "Arsenal", away_team: "Ipswich Town", sport: "football",
    period: "full", stat: "goals", kind: "result_3way", outcome: "home",
  });
  assert.strictEqual(mapLeg(legs[1]).kind, "total");
  assert.strictEqual(mapLeg(legs[1]).line, 2.5);
  assert.strictEqual(mapLeg(legs[2]).kind, "btts");
  assert.strictEqual(mapLeg({ homeTeam: "A", awayTeam: "B", marketKey: "home_over_1.5" }), null);
  assert.strictEqual(mapLeg({ homeTeam: "A", awayTeam: "B", marketKey: "ht_home_win" }), null);
  assert.strictEqual(mapLeg({ homeTeam: "A", awayTeam: "B", marketKey: "corners" }), null);
});

test("validateLegs: unproven/duplicate legs named, model-fair price not sent as fact", () => {
  const ok = validateLegs(legs);
  assert.strictEqual(ok.ok, true);
  assert.strictEqual(ok.picks[0].odds, "1.16"); // bookmaker price sent
  assert.strictEqual(ok.picks[1].odds, undefined); // model-fair never sent
  const bad = validateLegs([...legs, legs[0],
    { homeTeam: "C", awayTeam: "D", marketKey: "ht_draw", market: "HT draw" }]);
  assert.strictEqual(bad.ok, false);
  assert.ok(bad.failures.some((f) => f.includes("duplicate")));
  assert.ok(bad.failures.some((f) => f.includes("not proven")));
  assert.strictEqual(validateLegs([]).ok, false);
});

test("gate: no key or no terms ack = no code, provider never called", async () => {
  let called = 0;
  const fetchImpl = async () => { called++; throw new Error("must not call"); };
  for (const env of [{}, { MANAGEBETCODES_API_KEY: "k" },
                     { CODE_GENERATION_TERMS_ACK: "true" }]) {
    const r = await generateSportyBetCode(legs, { env, fetchImpl });
    assert.strictEqual(r.available, false);
    assert.strictEqual(r.code, undefined);
    assert.ok(r.error.includes("Copy the slip") || r.error.includes("copy the slip"));
  }
  assert.strictEqual(called, 0);
});

test("generate: verified load-back returns code + share link, strict payload", async () => {
  let seen;
  const fetchImpl = async (url, opts) => {
    seen = { url, opts, body: JSON.parse(opts.body) };
    return { ok: true, json: async () => ({
      success: true, verified: true, code: "WKZ6WQ",
      picks: [{}, {}, {}], failures: [], total_odds: "3.43",
    }) };
  };
  const env = { MANAGEBETCODES_API_KEY: "test-key", CODE_GENERATION_TERMS_ACK: "true" };
  const r = await generateSportyBetCode(legs, { env, fetchImpl });
  assert.strictEqual(r.available, true);
  assert.strictEqual(r.code, "WKZ6WQ");
  assert.strictEqual(r.shareUrl, "https://www.sportybet.com/?shareCode=WKZ6WQ&c=ng");
  assert.strictEqual(seen.body.bookmaker, "sportybet");
  assert.strictEqual(seen.body.strict, true);
  assert.strictEqual(seen.body.accept_odds_change, false);
  assert.strictEqual(seen.opts.headers["X-API-Key"], "test-key");
  assert.ok(seen.opts.headers["Idempotency-Key"].startsWith("pp-"));
});

test("generate: unverified/partial/failed provider result = no code shown", async () => {
  const env = { MANAGEBETCODES_API_KEY: "k", CODE_GENERATION_TERMS_ACK: "true" };
  const cases = [
    { ok: true, body: { success: true, verified: false, code: "ABC123", picks: [{}, {}, {}], failures: [] } },
    { ok: true, body: { success: true, verified: true, code: "ABC123", picks: [{}, {}], failures: [{}] } },
    { ok: false, body: { success: false, error: "games_not_bookable" } },
    { ok: true, body: { success: true, verified: true, code: "not a code!", picks: [{}, {}, {}], failures: [] } },
  ];
  for (const c of cases) {
    const r = await generateSportyBetCode(legs, {
      env, fetchImpl: async () => ({ ok: c.ok, json: async () => c.body }),
    });
    assert.strictEqual(r.available, false);
    assert.strictEqual(r.code, undefined);
  }
  const down = await generateSportyBetCode(legs, {
    env, fetchImpl: async () => { throw new Error("down"); },
  });
  assert.strictEqual(down.available, false);
});

test("wiring: route gated + rate-limited, UI loading/copy-code flow", () => {
  const server = fs.readFileSync(path.join(__dirname, "../server.js"), "utf8");
  assert.ok(server.includes('"/api/slip-builder/generate-code"'));
  assert.ok(server.includes("codeGenLimiter"));
  const js = fs.readFileSync(path.join(__dirname, "../public/js/slip-builder.js"), "utf8");
  assert.ok(js.includes("Generate code for:"));
  assert.ok(js.includes("verifying every leg"));
  assert.ok(js.includes("Copy code"));
  assert.ok(js.includes("marketKey: p.marketKey"));
  const html = fs.readFileSync(path.join(__dirname, "../public/free-tools.html"), "utf8");
  assert.ok(html.includes("SportyBet proof"));
  assert.ok(html.includes("/js/slip-builder.js?v=freetools-v5-20270101"));
});
