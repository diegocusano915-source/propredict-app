"use strict";
const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { createPersistentCache } = require("../services/persistentCache");
const { createFootballDataClient } = require("../services/footballDataClient");
const { getFootballTopPicks, preloadFootballPicks, PRELOAD_COMPETITIONS } =
  require("../engines/footballEngine");

const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), "pp-cache-"));

test("persistent cache: file layer survives a new instance, stale flagged", async () => {
  const dir = tmpDir();
  let clock = 1_000_000;
  const a = createPersistentCache({ dir, now: () => clock });
  await a.set("football-picks-PL", { h2h: [1] }, 3600_000);
  const b = createPersistentCache({ dir, now: () => clock }); // "restart"
  const hit = await b.get("football-picks-PL");
  assert.deepStrictEqual(hit.data, { h2h: [1] });
  assert.strictEqual(hit.stale, false);
  assert.strictEqual(hit.source, "file");
  clock += 2 * 3600_000; // past TTL: still returned, flagged stale
  const stale = await b.get("football-picks-PL");
  assert.strictEqual(stale.stale, true);
  assert.ok(stale.ageMs >= 3600_000);
});

test("persistent cache: Supabase layer used when present, missing table degrades", async () => {
  const rows = new Map();
  const fakeSb = { from: () => ({
    select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: rows.get("k") || null, error: null }) }) }),
    upsert: async (row) => { rows.set(row.cache_key, row); return { error: null }; },
  }) };
  const c = createPersistentCache({ dir: tmpDir(), supabaseClient: fakeSb });
  await c.set("k", { v: 1 }, 60000);
  assert.ok(rows.has("k"), "written to Supabase");
  const fresh = createPersistentCache({ dir: tmpDir(), supabaseClient: fakeSb });
  const hit = await fresh.get("k");
  assert.deepStrictEqual(hit.data, { v: 1 });
  assert.strictEqual(hit.source, "supabase");

  const brokenSb = { from: () => ({
    select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: null, error: { code: "42P01" } }) }) }),
    upsert: async () => ({ error: { code: "42P01" } }),
  }) };
  const d = createPersistentCache({ dir: tmpDir(), supabaseClient: brokenSb });
  await d.set("x", { v: 2 }, 60000); // must not throw
  assert.deepStrictEqual((await d.get("x")).data, { v: 2 }); // file fallback
  assert.strictEqual(d.diagnostics().supabaseDisabled, true);
});

test("football-data client: serialized spacing, dedupe, 429 cooldown fail-fast", async () => {
  let clock = 0;
  const calls = [];
  const client = createFootballDataClient({
    apiKey: "secret-key-value", minIntervalMs: 6500,
    now: () => clock,
    sleep: async (ms) => { clock += ms; },
    httpGet: async (url) => {
      calls.push({ url, at: clock });
      if (url.includes("/boom")) {
        const e = new Error("429"); e.response = { status: 429, headers: {} }; throw e;
      }
      return { status: 200, data: { ok: true }, headers: { "x-requests-available-minute": "7" } };
    },
  });
  const [r1, r2] = await Promise.all([
    client.get("/competitions/PL/matches", { a: 1 }),
    client.get("/competitions/PL/matches", { a: 1 }), // identical: deduped
  ]);
  assert.deepStrictEqual(r1, r2);
  await client.get("/competitions/PD/matches", {});
  assert.strictEqual(calls.length, 2, "one upstream call for the duplicate");
  assert.ok(calls[1].at - calls[0].at >= 6500, "paced under free-tier limit");
  await assert.rejects(client.get("/boom"), (e) => e.rateLimited === true);
  const before = calls.length;
  await assert.rejects(client.get("/competitions/SA/matches"),
    (e) => e.rateLimited === true && e.retryAfterMs > 0);
  assert.strictEqual(calls.length, before, "cooldown fails fast, no upstream call");
  const diag = JSON.stringify(client.diagnostics());
  assert.ok(!diag.includes("secret-key-value"), "diagnostics never leak the key");
  assert.strictEqual(client.diagnostics().configured, true);
});

function fakeMatches(nowMs) {
  const teams = ["Alpha", "Beta", "Gamma", "Delta"];
  const matches = [];
  let day = 1;
  for (let round = 0; round < 8; round++)
    for (const [h, a] of [[0,1],[2,3],[1,2],[3,0],[0,2],[1,3]])
      matches.push({ id: day, status: "FINISHED",
        utcDate: new Date(nowMs - (60 - day) * 86400000).toISOString(),
        homeTeam: { name: teams[h] }, awayTeam: { name: teams[a] },
        score: { fullTime: { home: h === 0 ? 3 : 1, away: a === 0 ? 2 : 1 } } , _d: day++ });
  matches.push({ id: 999, status: "SCHEDULED",
    utcDate: new Date(nowMs + 2 * 86400000).toISOString(),
    homeTeam: { name: "Alpha" }, awayTeam: { name: "Delta" }, score: {} });
  return matches;
}

function memoryCache(seed = {}) {
  const store = new Map(Object.entries(seed));
  return {
    store,
    async get(key) {
      const e = store.get(key);
      if (!e) return null;
      return { data: e.data, storedAt: e.storedAt, expiresAt: e.expiresAt,
               ageMs: e.ageMs, stale: e.ageMs > 0 && Date.now() > e.expiresAt, source: "file" };
    },
    async set(key, data, ttl) {
      store.set(key, { data, storedAt: Date.now(), expiresAt: Date.now() + ttl, ageMs: 0 });
    },
  };
}

test("engine: fresh cache = zero API calls; stale served on 429; unsupported = no call", async () => {
  const nowMs = Date.now();
  const cachedPicks = { h2h: [{ homeTeam: "Alpha" }], source: "poisson-elo" };
  let apiCalls = 0;
  const rateLimitedClient = { get: async () => {
    apiCalls++;
    const e = new Error("429"); e.rateLimited = true; throw e;
  } };

  // Fresh entry: served without touching the API.
  let cache = memoryCache({ "football-picks-PL": {
    data: cachedPicks, storedAt: nowMs, expiresAt: nowMs + 3600000, ageMs: 0 } });
  let out = await getFootballTopPicks("PL",
    { cache, client: rateLimitedClient, getOdds: async () => [], now: () => nowMs });
  assert.strictEqual(apiCalls, 0);
  assert.strictEqual(out.cache.stale, false);

  // 2-day-old entry + 429: stale picks served, not an error.
  cache = memoryCache({ "football-picks-PL": {
    data: cachedPicks, storedAt: nowMs - 2 * 86400000,
    expiresAt: nowMs - 86400000, ageMs: 2 * 86400000 } });
  out = await getFootballTopPicks("PL",
    { cache, client: rateLimitedClient, getOdds: async () => [], now: () => nowMs });
  assert.strictEqual(out.h2h[0].homeTeam, "Alpha");
  assert.strictEqual(out.cache.stale, true);
  assert.strictEqual(out.cache.refreshError, "rate-limited");

  // Unsupported (paid-tier) competition: unavailable, zero API calls.
  apiCalls = 0;
  out = await getFootballTopPicks("UCL",
    { cache: memoryCache(), client: rateLimitedClient, getOdds: async () => [], now: () => nowMs });
  assert.strictEqual(out.unavailable, true);
  assert.strictEqual(apiCalls, 0);

  // Cold cache + live data: builds picks and caches them.
  cache = memoryCache();
  const okClient = { get: async () => ({ matches: fakeMatches(nowMs) }) };
  out = await getFootballTopPicks("PL",
    { cache, client: okClient, getOdds: async () => [], now: () => nowMs });
  assert.ok(out.h2h.length > 0 && out.half_time.length > 0);
  assert.ok(cache.store.has("football-picks-PL"), "picks persisted");
  assert.ok(cache.store.has("football-matches-PL"), "raw fixtures/results persisted");
});

test("preload: top-five leagues only, sequential through the queue", async () => {
  assert.deepStrictEqual(PRELOAD_COMPETITIONS, ["PL", "PD", "SA", "BL1", "FL1"]);
  const order = [];
  const nowMs = Date.now();
  const client = { get: async (pathname) => {
    order.push(pathname.split("/")[2]);
    return { matches: fakeMatches(nowMs) };
  } };
  const results = await preloadFootballPicks(
    { cache: memoryCache(), client, getOdds: async () => [], now: () => nowMs });
  assert.deepStrictEqual(order, PRELOAD_COMPETITIONS);
  assert.ok(Object.values(results).every(v => v === "ready"));
});

test("UI/server regression: no API-limits overwrite, free leagues, diagnostics", () => {
  const root = path.join(__dirname, "..");
  const ui = fs.readFileSync(path.join(root, "public/ui-enhancements.js"), "utf8");
  assert.ok(ui.includes(".pp-match-card"), "recognises current match cards");
  assert.ok(!ui.includes("Live match data could not be loaded due to API limits"),
    "never overwrites matches with the API-limits error");
  const comp = fs.readFileSync(path.join(root, "public/js/competition.js"), "utf8");
  for (const paid of ['"UCL"', '"SPL"', '"J1"', '"WC"'])
    assert.ok(!comp.includes(`addOption(${paid}`), paid + " removed from free UI");
  assert.ok(comp.includes('addOption("ELC"'));
  const server = fs.readFileSync(path.join(root, "server.js"), "utf8");
  assert.ok(server.includes("/api/admin/data-diagnostics"));
  assert.ok(server.includes("preloadFootballPicks"));
  const news = fs.readFileSync(path.join(root, "services/newsDataService.js"), "utf8");
  assert.ok(news.includes("footballDataClient"), "news shares the queue");
  assert.ok(news.includes("code: 'BSA'") && news.includes("rotate 2 priority-2"), "news expansion capped/rotated, preload unchanged");
});
