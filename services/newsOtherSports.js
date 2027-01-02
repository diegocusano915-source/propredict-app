"use strict";
/* Other-sports news — cache-only, zero new upstream calls.
   Reads raw data existing prediction engines already cached.
   No cache / no real fixture or result = no article (unavailable).
   Articles are deterministic fact reports (aiWritten:false), built
   only from cached names/scores/dates/records. Nothing invented. */
const { persistentCache } = require("./persistentCache");

const SPORTS = [
  { sport: "basketball", label: "NBA", league: "NBA", flag: "🏀", keys: ["nba-schedule"], source: "NBA schedule/results feed via existing engine cache" },
  { sport: "tennis", label: "Tennis", league: "ATP Tennis", flag: "🎾", keys: ["atp-tennis-data", "wta-tennis-data"], source: "ESPN tennis scoreboard via existing engine cache" },
  { sport: "mma", label: "UFC", league: "UFC", flag: "🥊", keys: ["ufc-mma-data"], source: "ESPN MMA scoreboard via existing engine cache" },
  { sport: "nfl", label: "NFL", league: "NFL", flag: "🏈", keys: ["nfl-schedule"], source: "ESPN NFL scoreboard via existing engine cache" },
  { sport: "nhl", label: "NHL", league: "NHL", flag: "🏒", keys: ["nhl-schedule"], source: "ESPN NHL scoreboard via existing engine cache" },
  { sport: "mlb", label: "MLB", league: "MLB", flag: "⚾", keys: ["mlb-schedule"], source: "ESPN MLB scoreboard via existing engine cache" },
  { sport: "darts", label: "Darts", league: "PDC Darts", flag: "🎯", keys: ["pdc-darts-data"], source: "PDC darts feed via existing engine cache" },
];

const esc = v => String(v ?? "").replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
const slugify = v => String(v).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 90);

function scoreText(r) {
  if (r.homeScore != null && r.awayScore != null) return `${r.homeScore}-${r.awayScore}`;
  if (r.homeSets != null && r.awaySets != null) return `${r.homeSets}-${r.awaySets} sets`;
  if (r.winnerSide) return r.winnerSide === "home" ? `${r.home} won` : `${r.away} won`;
  return null;
}
function recordText(rec) {
  return rec && rec.wins != null ? `${rec.wins}-${rec.losses ?? 0}-${rec.draws ?? 0}` : null;
}

/* Pure builder (tested): one Preview (next fixture) and/or one Result
   (latest completed) per sport from cached data. */
function buildOtherSportArticles(def, data, now = Date.now()) {
  if (!data) return [];
  const out = [];
  const results = [...(data.results || [])]
    .filter(r => r.home && r.away && scoreText(r))
    .sort((a, b) => String(b.playedOn || "").localeCompare(String(a.playedOn || "")));
  const fixtures = [...(data.fixtures || [])]
    .filter(f => f.home && f.away && f.date && new Date(f.date).getTime() > now)
    .sort((a, b) => String(a.date).localeCompare(String(b.date)));

  if (results[0]) {
    const r = results[0], score = scoreText(r);
    const when = r.playedOn ? new Date(r.playedOn).toUTCString() : "date not in feed";
    const extra = [
      r.tournament ? `Tournament: ${r.tournament}.` : "",
      r.event ? `Event: ${r.event}.` : "",
      r.method ? `Method: ${r.method}${r.finishRound ? `, round ${r.finishRound}` : ""}.` : "",
      r.homeGames != null ? `Games: ${r.homeGames}-${r.awayGames}.` : "",
    ].filter(Boolean).join(" ");
    out.push({
      slug: slugify(`${def.sport}-result-${r.home}-${r.away}-${String(r.playedOn || "").slice(0, 10)}`),
      title: `${def.label} Result: ${r.home} ${score} ${r.away}`,
      category: "Match Report", type: "report",
      summary: `${r.home} ${score} ${r.away} in the latest cached ${def.label} result. Source: ${def.source}.`,
      content: `<h2>Result</h2><p>${esc(r.home)} finished ${esc(score)} against ${esc(r.away)} (${esc(when)}).</p>${extra ? `<p>${esc(extra)}</p>` : ""}<h2>Source check</h2><p>This report uses only the cached ${esc(def.source)}. Statistics not present in that feed are unavailable and are not invented.</p>`,
      league: { name: def.league, country: def.label, flag: def.flag, code: def.sport, sport: def.sport, source: def.source },
      matchData: { homeTeam: { name: r.home }, awayTeam: { name: r.away }, date: r.playedOn || null, score, sport: def.sport, source: def.source },
      tags: ["result", def.sport, slugify(r.home), slugify(r.away)],
      source: def.source, aiWritten: false, sport: def.sport,
    });
  }
  if (fixtures[0]) {
    const f = fixtures[0];
    const recs = [recordText(f.homeRecord), recordText(f.awayRecord)];
    const extra = [
      f.tournament ? `Tournament: ${f.tournament}.` : "",
      f.event ? `Event: ${f.event}.` : "",
      recs[0] || recs[1] ? `Records in feed: ${f.home} ${recs[0] || "unavailable"}, ${f.away} ${recs[1] || "unavailable"}.` : "",
    ].filter(Boolean).join(" ");
    out.push({
      slug: slugify(`${def.sport}-preview-${f.home}-${f.away}-${String(f.date).slice(0, 10)}`),
      title: `${def.label} Preview: ${f.home} vs ${f.away}`,
      category: "Match Preview", type: "preview",
      summary: `${f.home} vs ${f.away} is the next cached ${def.label} fixture. Source: ${def.source}.`,
      content: `<h2>Preview</h2><p>${esc(f.home)} face ${esc(f.away)} on ${esc(new Date(f.date).toUTCString())}.</p>${extra ? `<p>${esc(extra)}</p>` : ""}<h2>Source check</h2><p>This preview uses only the cached ${esc(def.source)}. Team news or statistics not present in that feed are unavailable and are not invented.</p>`,
      league: { name: def.league, country: def.label, flag: def.flag, code: def.sport, sport: def.sport, source: def.source },
      matchData: { homeTeam: { name: f.home }, awayTeam: { name: f.away }, date: f.date, sport: def.sport, source: def.source },
      tags: ["preview", def.sport, slugify(f.home), slugify(f.away)],
      source: def.source, aiWritten: false, sport: def.sport,
    });
  }
  return out;
}

async function collectOtherSportArticles({ cache = persistentCache, now = Date.now(), cap = 3 } = {}) {
  const articles = [], unavailable = [];
  for (const def of SPORTS) {
    let built = [];
    for (const key of def.keys) {
      try {
        const entry = await cache.get(key);
        if (entry?.data) built.push(...buildOtherSportArticles(def, entry.data, now));
      } catch (_) {}
    }
    // One per sport per run, Result first, to cap volume.
    built.sort((a, b) => (a.type === "report" ? 0 : 1) - (b.type === "report" ? 0 : 1));
    if (built[0]) articles.push(built[0]);
    else unavailable.push(def.sport);
    if (articles.length >= cap) break;
  }
  return { articles: articles.slice(0, cap), unavailable };
}

module.exports = { SPORTS, buildOtherSportArticles, collectOtherSportArticles, slugify };
