"use strict";
/* Persistent cache for freemium API data.
   Layers: in-memory -> local file (survives process restarts on the
   same disk) -> Supabase table `propredict_cache` when configured
   (survives Render deploys/spin-downs; see docs/migrations).
   Every layer is best-effort: a missing table, unwritable disk or
   network error degrades to the next layer, never to a user error.
   Entries carry storedAt/expiresAt so callers can serve STALE data
   when an upstream API is rate-limited instead of erroring. */
const fs = require("fs");
const fsp = require("fs").promises;
const path = require("path");
const crypto = require("crypto");

const DEFAULT_DIR = process.env.PROPREDICT_CACHE_DIR ||
  path.join(__dirname, "..", "data", "cache");
const TABLE = process.env.PROPREDICT_CACHE_TABLE || "propredict_cache";

function withTimeout(promise, ms) {
  return Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error("cache timeout")), ms)),
  ]);
}

function createPersistentCache(opts = {}) {
  const dir = opts.dir || DEFAULT_DIR;
  const table = opts.table || TABLE;
  const now = opts.now || (() => Date.now());
  const memory = new Map();
  const stats = {
    memoryHits: 0, fileHits: 0, supabaseHits: 0, misses: 0,
    writes: 0, errors: 0, supabaseDisabled: false, supabaseErrorCode: null,
  };
  let supabaseClient = opts.supabaseClient || null;
  let supabaseTried = !!opts.supabaseClient;

  function client() {
    if (supabaseClient || supabaseTried) return supabaseClient;
    supabaseTried = true;
    const url = process.env.SUPABASE_URL;
    const key = process.env.SUPABASE_SERVICE_KEY;
    if (!url || !key) return null;
    try {
      supabaseClient = require("@supabase/supabase-js").createClient(url, key, {
        auth: { persistSession: false },
      });
    } catch { supabaseClient = null; }
    return supabaseClient;
  }

  const fileFor = (key) =>
    path.join(dir, crypto.createHash("sha256").update(key).digest("hex") + ".json");

  function decorate(entry, source) {
    if (!entry || entry.data === undefined) return null;
    const ageMs = Math.max(0, now() - entry.storedAt);
    return {
      data: entry.data, storedAt: entry.storedAt, expiresAt: entry.expiresAt,
      ageMs, stale: now() > entry.expiresAt, source,
    };
  }

  async function readFile(key) {
    try {
      const raw = await fsp.readFile(fileFor(key), "utf8");
      const entry = JSON.parse(raw);
      if (entry && entry.key === key) { stats.fileHits++; return entry; }
    } catch { /* miss or unreadable: fall through */ }
    return null;
  }

  async function readSupabase(key) {
    const sb = client();
    if (!sb || stats.supabaseDisabled) return null;
    try {
      const { data, error } = await withTimeout(
        sb.from(table).select("cache_key,payload,stored_at,expires_at")
          .eq("cache_key", key).maybeSingle(), 2500);
      if (error) throw error;
      if (!data) return null;
      stats.supabaseHits++;
      return {
        key, data: data.payload,
        storedAt: new Date(data.stored_at).getTime(),
        expiresAt: new Date(data.expires_at).getTime(),
      };
    } catch (e) {
      // Missing table / RLS / network: disable for this process so we
      // don't pay a failing round-trip on every request. File+memory
      // keep working; diagnostics expose only the error code.
      stats.errors++;
      stats.supabaseDisabled = true;
      stats.supabaseErrorCode = String(e.code || e.message || "error").slice(0, 60);
      return null;
    }
  }

  /* Returns { data, storedAt, expiresAt, ageMs, stale, source } | null.
     Stale entries ARE returned (flagged) — callers decide max age. */
  async function get(key) {
    const mem = memory.get(key);
    if (mem && now() <= mem.expiresAt) { stats.memoryHits++; return decorate(mem, "memory"); }
    const file = await readFile(key);
    if (file && now() <= file.expiresAt) {
      memory.set(key, file);
      return decorate(file, "file");
    }
    const remote = await readSupabase(key);
    const candidates = [mem, file, remote].filter(Boolean)
      .sort((a, b) => b.storedAt - a.storedAt);
    if (!candidates.length) { stats.misses++; return null; }
    const best = candidates[0];
    memory.set(key, best);
    return decorate(best, best === remote ? "supabase" : best === file ? "file" : "memory");
  }

  async function set(key, data, ttlMs) {
    const entry = { key, data, storedAt: now(), expiresAt: now() + ttlMs };
    memory.set(key, entry);
    stats.writes++;
    try {
      await fsp.mkdir(dir, { recursive: true });
      const tmp = fileFor(key) + ".tmp-" + process.pid;
      await fsp.writeFile(tmp, JSON.stringify(entry));
      await fsp.rename(tmp, fileFor(key)); // atomic replace
    } catch { stats.errors++; }
    const sb = client();
    if (sb && !stats.supabaseDisabled) {
      try {
        const { error } = await withTimeout(sb.from(table).upsert({
          cache_key: key, payload: data,
          stored_at: new Date(entry.storedAt).toISOString(),
          expires_at: new Date(entry.expiresAt).toISOString(),
        }, { onConflict: "cache_key" }), 2500);
        if (error) throw error;
      } catch (e) {
        stats.errors++;
        stats.supabaseDisabled = true;
        stats.supabaseErrorCode = String(e.code || e.message || "error").slice(0, 60);
      }
    }
    return decorate(entry, "memory");
  }

  function diagnostics() {
    return {
      layers: ["memory", "file", client() && !stats.supabaseDisabled ? "supabase" : "supabase-off"],
      memoryEntries: memory.size,
      memoryHits: stats.memoryHits, fileHits: stats.fileHits,
      supabaseHits: stats.supabaseHits, misses: stats.misses,
      writes: stats.writes, errors: stats.errors,
      supabaseDisabled: stats.supabaseDisabled,
      supabaseErrorCode: stats.supabaseErrorCode,
      // Deliberately no URLs, keys or payloads.
    };
  }

  return { get, set, diagnostics, _memory: memory };
}

const shared = createPersistentCache();
module.exports = { createPersistentCache, persistentCache: shared };
