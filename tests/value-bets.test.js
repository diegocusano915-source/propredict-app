const { test } = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const path = require("path");
const { valueEdge, valueBets } = require("../public/js/value-bets.js");

test("crazy underdog edges from screenshot are hidden, not advertised", () => {
  // Leeds @3.44 shown +92.6% => model p=0.56; Hull @6.50 +91% => p=0.294;
  // Brentford @6.00 +57.2% => p=0.262. All raw edges >40%: hidden.
  assert.strictEqual(valueEdge(0.56, 3.44), null);
  assert.strictEqual(valueEdge(0.294, 6.50), null);
  assert.strictEqual(valueEdge(0.262, 6.00), null);
});

test("modest edge is shrunk toward market implied probability", () => {
  const v = valueEdge(0.55, 2.0); // raw edge +10%, implied 50%
  assert.ok(v);
  assert.ok(Math.abs(v.adjustedProbability - 0.5175) < 1e-9);
  assert.ok(Math.abs(v.edge - 0.035) < 1e-9); // only 35% of disagreement kept
  assert.ok(v.displayEdge <= 0.15);
});

test("no edge / bad inputs return null; display never exceeds +15%", () => {
  assert.strictEqual(valueEdge(0.4, 2.0), null);
  assert.strictEqual(valueEdge(0, 2.0), null);
  assert.strictEqual(valueEdge(0.5, 1.0), null);
  assert.strictEqual(valueEdge(0.9, 25), null);
  for (let p = 0.05; p < 0.95; p += 0.05)
    for (const odds of [1.5, 2, 3, 5, 8]) {
      const v = valueEdge(p, odds);
      if (v) assert.ok(v.displayEdge <= 0.15 && v.edge <= 0.20);
    }
});

test("valueBets filters, sorts and limits; page wiring present", () => {
  const picks = [
    { probability: 0.56, bookOdds: 3.44, market: "Win: Leeds" },
    { probability: 0.55, bookOdds: 2.0, market: "A" },
    { probability: 0.6, bookOdds: 2.0, market: "B" },
  ];
  const out = valueBets(picks, 3);
  assert.deepStrictEqual(out.map(x => x.market), ["B", "A"]);
  const html = fs.readFileSync(path.join(__dirname, "..", "public", "index.html"), "utf8");
  assert.ok(html.includes("/js/value-bets.js?v=valuefix-20270101"));
  const picksJs = fs.readFileSync(path.join(__dirname, "..", "public", "js", "picks.js"), "utf8");
  assert.ok(picksJs.includes("ppValueBets") && picksJs.includes("displayEdge"));
  assert.ok(!picksJs.includes("edge: p.probability * p.bookOdds - 1"));
});
