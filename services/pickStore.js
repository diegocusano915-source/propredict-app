"use strict";
/* Persistent store for official graded picks.
   Primary: Supabase table `propredict_picks` (service key, RLS on,
   no public policies — see docs/migrations). Fallback: local JSON
   file + memory, so grading works before the migration is run and
   never crashes the app. Recorded picks are IMMUTABLE: insert uses
   ignore-duplicates on pick_key, so odds/probability can never be
   rewritten after the fact. Only grading fields update.
   One official pick per match: inserts also dedupe on
   sport+competition+match_id (first recorded wins), because the
   strongest market can change between recording sweeps while
   pick_key includes the market. Historical rows are kept as-is. */
const fs = require("fs");
const fsp = require("fs").promises;
const path = require("path");

const TABLE = process.env.PROPREDICT_PICKS_TABLE || "propredict_picks";
const DEFAULT_FILE = process.env.PROPREDICT_PICKS_FILE ||
  path.join(__dirname, "..", "data", "picks.json");

function withTimeout(promise, ms) {
  return Promise.race([promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error("pick store timeout")), ms))]);
}

function createPickStore(opts = {}) {
  const file = opts.file || DEFAULT_FILE;
  const table = opts.table || TABLE;
  let memory = null; // array cache of file layer
  let supabaseClient = opts.supabaseClient || null;
  let supabaseTried = "supabaseClient" in opts; // explicit null = file layer (tests)
  const stats = { supabaseDisabled: false, supabaseErrorCode: null, writes: 0, errors: 0 };

  function client() {
    if (supabaseClient || supabaseTried) return supabaseClient;
    supabaseTried = true;
    const url = process.env.SUPABASE_URL, key = process.env.SUPABASE_SERVICE_KEY;
    if (!url || !key) return null;
    try {
      supabaseClient = require("@supabase/supabase-js")
        .createClient(url, key, { auth: { persistSession: false } });
    } catch { supabaseClient = null; }
    return supabaseClient;
  }
  function disableSupabase(e) {
    stats.errors++;
    stats.supabaseDisabled = true;
    stats.supabaseErrorCode = String(e.code || e.message || "error").slice(0, 60);
  }

  async function readFile() {
    if (memory) return memory;
    try { memory = JSON.parse(await fsp.readFile(file, "utf8")); }
    catch { memory = []; }
    if (!Array.isArray(memory)) memory = [];
    return memory;
  }
  async function writeFile() {
    try {
      await fsp.mkdir(path.dirname(file), { recursive: true });
      const tmp = file + ".tmp-" + process.pid;
      await fsp.writeFile(tmp, JSON.stringify(memory));
      await fsp.rename(tmp, file);
    } catch { stats.errors++; }
  }

  const matchIdentity = r => `${r.sport}|${r.competition}|${r.match_id}`;

  /* Insert new picks only; existing rows are untouched, and a match
     that already has an official pick never gets a second one. */
  async function insertPicks(rows) {
    if (!rows.length) return { inserted: 0 };
    // Dedupe within the batch first (first recorded wins).
    const seen = new Set();
    const batch = rows.filter(r => {
      const id = matchIdentity(r);
      if (seen.has(id)) return false;
      seen.add(id); return true;
    });
    const sb = client();
    if (sb && !stats.supabaseDisabled) {
      try {
        const { data: existing, error: readError } = await withTimeout(
          sb.from(table).select("sport,competition,match_id")
            .in("match_id", batch.map(r => r.match_id)), 4000);
        if (readError) throw readError;
        const knownMatches = new Set((existing || []).map(matchIdentity));
        const fresh = batch.filter(r => !knownMatches.has(matchIdentity(r)));
        if (fresh.length) {
          const { error } = await withTimeout(sb.from(table)
            .upsert(fresh, { onConflict: "pick_key", ignoreDuplicates: true }), 4000);
          if (error) throw error;
          stats.writes++;
        }
        return { inserted: fresh.length, layer: "supabase" };
      } catch (e) { disableSupabase(e); }
    }
    const all = await readFile();
    const known = new Set(all.map(r => r.pick_key));
    const knownMatches = new Set(all.map(matchIdentity));
    let inserted = 0;
    for (const row of batch) {
      if (!known.has(row.pick_key) && !knownMatches.has(matchIdentity(row))) {
        all.push(row); inserted++;
      }
    }
    if (inserted) { stats.writes++; await writeFile(); }
    return { inserted, layer: "file" };
  }

  async function listPicks(limit = 1000) {
    const sb = client();
    if (sb && !stats.supabaseDisabled) {
      try {
        const { data, error } = await withTimeout(sb.from(table).select("*")
          .order("match_date", { ascending: false }).limit(limit), 4000);
        if (error) throw error;
        return data || [];
      } catch (e) { disableSupabase(e); }
    }
    const all = await readFile();
    return [...all].sort((a, b) =>
      String(b.match_date).localeCompare(String(a.match_date))).slice(0, limit);
  }

  async function updateGrade(pickKey, { result, finalScore, gradedAt }) {
    const patch = { status: result, result, final_score: finalScore || null,
                    graded_at: gradedAt || new Date().toISOString() };
    const sb = client();
    if (sb && !stats.supabaseDisabled) {
      try {
        const { error } = await withTimeout(sb.from(table).update(patch)
          .eq("pick_key", pickKey).eq("status", "pending"), 4000);
        if (error) throw error;
        return true;
      } catch (e) { disableSupabase(e); }
    }
    const all = await readFile();
    const row = all.find(r => r.pick_key === pickKey);
    if (!row || row.status !== "pending") return false;
    Object.assign(row, patch);
    await writeFile();
    return true;
  }

  function diagnostics() {
    return { table, layer: client() && !stats.supabaseDisabled ? "supabase" : "file",
             supabaseDisabled: stats.supabaseDisabled,
             supabaseErrorCode: stats.supabaseErrorCode,
             writes: stats.writes, errors: stats.errors };
  }

  return { insertPicks, listPicks, updateGrade, diagnostics };
}

const shared = createPickStore();
module.exports = { createPickStore, pickStore: shared };
