const { test } = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const path = require("path");
const { computeForm, injuriesUnavailable, FREE_TOOL_COMPETITIONS, computeH2H, normalizeScores, normalizeStandings, normalizeScorers } =
  require("../services/freeTools");

const match = (date, homeId, awayId, home, away) => ({
  utcDate: date,
  competition: { name: "Premier League" },
  homeTeam: { id: homeId, name: "Home " + homeId },
  awayTeam: { id: awayId, name: "Away " + awayId },
  score: { fullTime: { home, away } },
});

test("free tools form: real finished matches, most recent first", () => {
  const form = computeForm(
    [
      match("2026-12-20T15:00:00Z", 57, 61, 2, 0), // W home
      match("2026-12-27T15:00:00Z", 61, 57, 1, 1), // D away
      match("2027-01-01T15:00:00Z", 57, 65, 0, 3), // L home, most recent
      match("2026-12-01T15:00:00Z", 99, 98, 5, 5), // other teams: ignored
      { utcDate: "2027-01-02T15:00:00Z", homeTeam: { id: 57 }, awayTeam: { id: 61 },
        score: { fullTime: { home: null, away: null } } }, // unfinished: ignored
    ],
    57
  );
  assert.strictEqual(form.available, true);
  assert.strictEqual(form.sampleSize, 3);
  assert.deepStrictEqual(form.sequence, ["L", "D", "W"]);
  assert.strictEqual(form.last5.wins, 1);
  assert.strictEqual(form.last5.draws, 1);
  assert.strictEqual(form.last5.losses, 1);
  assert.strictEqual(form.last5.goalsFor, 3);
  assert.strictEqual(form.last5.goalsAgainst, 4);
  assert.strictEqual(form.results[0].opponent, "Away 65");
  assert.strictEqual(form.results[1].venue, "A");
});

test("free tools form: no usable data returns null, never invented", () => {
  assert.strictEqual(computeForm([], 57), null);
  assert.strictEqual(computeForm(null, 57), null);
  assert.strictEqual(computeForm([match("2026-12-20T15:00:00Z", 1, 2, 1, 0)], 57), null);
  assert.strictEqual(computeForm([match("2026-12-20T15:00:00Z", 57, 61, 1, 0)], 0), null);
});

test("free tools injuries: unavailable labelled, no invented players", () => {
  const out = injuriesUnavailable(57);
  assert.strictEqual(out.available, false);
  assert.deepStrictEqual(out.players, []);
  assert.ok(/unavailable/i.test(out.reason));
  assert.ok(/does not invent/i.test(out.reason));
});

test("free tools page + routes: versioned assets, honest copy, home link", () => {
  const root = path.join(__dirname, "..");
  const html = fs.readFileSync(path.join(root, "public", "free-tools.html"), "utf8");
  assert.ok(html.includes("free-tools.css?v=freetools-v2-20270101"));
  assert.ok(html.includes("/js/free-tools.js?v=freetools-v2-20270101"));
  assert.ok(/unavailable/i.test(html), "injuries honesty on page");
  for (const fake of ["Sample Player", "SAMPLE — ILLUSTRATIVE DATA", "Arsenal vs Chelsea (sample"])
    assert.ok(!html.includes(fake), `sample data leaked: ${fake}`);
  const css = fs.readFileSync(path.join(root, "public", "free-tools.css"), "utf8");
  assert.ok(css.includes("prefers-reduced-motion"));
  assert.ok(css.includes("@media(max-width:760px)"), "mobile layout");
  const js = fs.readFileSync(path.join(root, "public", "js", "free-tools.js"), "utf8");
  assert.ok(js.includes("/api/free-tools/") && js.includes("/api/league-teams/"));
  const server = fs.readFileSync(path.join(root, "server.js"), "utf8");
  assert.ok(server.includes('"/api/free-tools/form/:teamId"'));
  assert.ok(server.includes('"/api/free-tools/injuries/:teamId"'));
  assert.ok(server.includes("cachedFootballData"), "form shares queue + cache");
  const home = fs.readFileSync(path.join(root, "public", "index.html"), "utf8");
  assert.ok(home.includes('href="/free-tools.html"'), "homepage links free tools");
  assert.ok(home.includes('id="freeToolsTopBtn"'), "big free tools button at top");
  assert.ok(home.indexOf('id="freeToolsTopBtn"') < home.indexOf('<main id="appRoot">'),
    "free tools button above app, visible logged in and out");
  assert.ok(home.includes("FREE TOOLS — H2H · Injuries · Form · Scores"));
  assert.deepStrictEqual(Object.keys(FREE_TOOL_COMPETITIONS),
    ["PL", "PD", "SA", "BL1", "FL1", "ELC"]);
});

test("free tools h2h/scores/table/scorers normalize real payloads only",()=>{
 const ms=[match("2026-12-20T15:00:00Z",57,61,2,0),match("2026-12-27T15:00:00Z",61,57,1,1),match("2026-12-01T15:00:00Z",57,65,9,0)];
 const h=computeH2H(ms,57,61); assert.strictEqual(h.sampleSize,2);assert.strictEqual(h.teamWins,1);assert.strictEqual(h.draws,1);assert.strictEqual(h.teamGoals,3);
 assert.strictEqual(computeH2H(ms,57,57),null); assert.strictEqual(computeH2H([],57,61),null);
 const sc=normalizeScores(ms); assert.strictEqual(sc.sampleSize,3); assert.strictEqual(normalizeScores([]),null);
 const tb=normalizeStandings({competition:{name:"Premier League"},standings:[{type:"TOTAL",table:[{position:1,team:{name:"A"},playedGames:2,won:2,draw:0,lost:0,goalsFor:5,goalsAgainst:1,goalDifference:4,points:6}]}]});
 assert.strictEqual(tb.rows[0].points,6); assert.strictEqual(normalizeStandings({standings:[]}),null);
 const sr=normalizeScorers({competition:{name:"Premier League"},scorers:[{player:{name:"P"},team:{name:"A"},goals:9,assists:2,penalties:1}]});
 assert.strictEqual(sr.rows[0].goals,9); assert.strictEqual(normalizeScorers({scorers:[]}),null);
 const server=fs.readFileSync(path.join(__dirname,"..","server.js"),"utf8");
 for(const r of ["/api/free-tools/h2h/:teamId/:opponentId","/api/free-tools/scores/:code","/api/free-tools/table/:code","/api/free-tools/scorers/:code"])assert.ok(server.includes(r),r);
 const html=fs.readFileSync(path.join(__dirname,"..","public","free-tools.html"),"utf8");
 for(const t of ["Head-to-head","Scores","League table","Top scorers"])assert.ok(html.includes(t),t);
});
