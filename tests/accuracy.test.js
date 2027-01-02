"use strict";
const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { selectOfficialPicks } = require("../services/gradingEngine");
const { createPickStore } = require("../services/pickStore");

const NOW = Date.UTC(2027, 0, 1, 18, 0);
const FUTURE = new Date(NOW + 86400000).toISOString();
const pick = (over = {}) => ({
  matchId: "m1", homeTeam: "Arsenal", awayTeam: "Chelsea", matchDate: FUTURE,
  market: "Over 1.5 Goals", marketKey: "over_1.5", probability: 78.5,
  odds: 1.3, oddsSource: "model-fair", confidence: "Strong", sampleSize: 20,
  ...over });

test("pick store: one official pick per match across sweeps (file layer)", async () => {
  const file = path.join(os.tmpdir(), `pp-acc-${process.pid}-${Date.now()}.json`);
  const store = createPickStore({ file, supabaseClient: null });
  const first = selectOfficialPicks("football", "PL", { totals: [pick()] }, NOW);
  assert.equal((await store.insertPicks(first)).inserted, 1);
  // Later sweep: strongest market changed -> different pick_key, same match.
  const second = selectOfficialPicks("football", "PL",
    { team_totals: [pick({ market: "Arsenal Over 0.5", marketKey: "home_over_0.5",
      probability: 88 })] }, NOW + 3600000);
  assert.notEqual(second[0].pick_key, first[0].pick_key);
  assert.equal((await store.insertPicks(second)).inserted, 0);
  const listed = await store.listPicks();
  assert.equal(listed.length, 1);
  assert.equal(listed[0].market_key, "over_1.5"); // first recorded wins
  // A different match still records normally.
  const other = selectOfficialPicks("football", "PL",
    { totals: [pick({ matchId: "m2" })] }, NOW);
  assert.equal((await store.insertPicks(other)).inserted, 1);
  fs.unlinkSync(file);
});

test("accuracy display: tiles wired, ROI dash, calibration/market containers", () => {
  const html = fs.readFileSync(path.join(__dirname, "..", "public", "index.html"), "utf8");
  assert.match(html, /id="perfAccuracy"/);
  assert.match(html, /id="perfAccuracyNote"/);
  assert.match(html, /Recorded Picks/);
  assert.match(html, /ROI \(all-time\)/);
  assert.doesNotMatch(html, /ROI \(30 Days\)/);
  assert.match(html, /id="recordByMarket"/);
  assert.match(html, /id="recordCalibration"/);
  assert.match(html, /id="recordSettled"/);
  assert.match(html, /early record may include more than one pick/);
  assert.match(html, /record\.js\?v=accuracy-20270101/);
  const record = fs.readFileSync(
    path.join(__dirname, "..", "public", "js", "record.js"), "utf8");
  assert.match(record, /perfAccuracy/);
  assert.match(record, /No priced picks yet — no ROI claimed/);
  assert.match(record, /safe-market picks, not even-odds picks/);
  assert.match(record, /predicted .*actual/);
  const perf = fs.readFileSync(
    path.join(__dirname, "..", "public", "js", "performance.js"), "utf8");
  assert.doesNotMatch(perf, /data\.roi \? data\.roi \+ "%" : "0%"/);
  const server = fs.readFileSync(path.join(__dirname, "..", "server.js"), "utf8");
  assert.match(server, /roi: o\.roi, roiPicks: o\.roiPicks/);
  assert.doesNotMatch(server, /roi: o\.roi \?\? 0/);
});
