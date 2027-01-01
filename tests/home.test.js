const { test } = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const path = require("path");
const { launchCountdown, LAUNCH_TARGET_ISO } = require("../services/launchCountdown");

test("countdown fixed shared target 2028-01-30, starts at 400 days", () => {
  assert.strictEqual(LAUNCH_TARGET_ISO, "2028-01-30T00:00:00.000Z");
  const c = launchCountdown(Date.parse("2026-12-26T22:52:00Z"));
  assert.strictEqual(c.days, 400);
  assert.strictEqual(c.launched, false);
  const later = launchCountdown(Date.parse("2028-01-29T00:00:00Z"));
  assert.strictEqual(later.days, 1);
  assert.strictEqual(launchCountdown(Date.parse("2028-02-01T00:00:00Z")).launched, true);
});

test("homepage emerald: rotating banner, countdown, preserved auth/news, no fake", () => {
  const html = fs.readFileSync(path.join(__dirname, "..", "public", "index.html"), "utf8");
  for (const id of ["rotmsg", "rotdots", "cdDays", "cdHours", "cdMins", "cdSecs",
    "heroLoginBtn", "heroRegisterBtn", "loginBtn", "registerBtn", "authModal",
    "news-feed-home", "protectedApp", "predictionsTableBody"])
    assert.ok(html.includes(`id="${id}"`), `missing #${id}`);
  assert.ok(html.includes("home-emerald.css?v="), "versioned emerald css");
  assert.ok(html.includes("home-emerald.js?v="), "versioned emerald js");
  assert.ok(html.includes("/pricing.html") && html.includes("/blog.html"));
  for (const fake of ["67.4", "Oct 20, 2026", "betaCountdownBanner", "oracle has spoken"])
    assert.ok(!html.includes(fake), `fake/old content present: ${fake}`);
});

test("cache-busting: no-store HTML, versioned assets, SW cleanup", () => {
  const server = fs.readFileSync(path.join(__dirname, "..", "server.js"), "utf8");
  assert.ok(server.includes("/api/launch-countdown"));
  assert.ok(server.includes("no-store, no-cache, must-revalidate"));
  assert.ok(server.includes("etag: false"));
  const js = fs.readFileSync(path.join(__dirname, "..", "public", "js", "home-emerald.js"), "utf8");
  assert.ok(js.includes("serviceWorker") && js.includes("unregister"));
  assert.ok(js.includes("caches.delete") || js.includes("caches.keys"));
  assert.ok(!js.includes("localStorage."), "countdown must not reset per visitor");
});

test("premium layer: versioned assets, true count-up stats, reduced motion", () => {
  const html = fs.readFileSync(path.join(__dirname, "..", "public", "index.html"), "utf8");
  assert.ok(html.includes("premium.css?v=premium-20270101"), "versioned premium css");
  assert.ok(html.includes("/js/premium.js?v=premium-20270101"), "versioned premium js");
  for (const v of ['data-count="11"', 'data-count="3"', 'data-count="0"', 'data-count="1"'])
    assert.ok(html.includes(v), `missing stat ${v}`);
  assert.ok(html.includes("SAMPLE — ILLUSTRATIVE"), "sample preview labelled illustrative");
  const css = fs.readFileSync(path.join(__dirname, "..", "public", "premium.css"), "utf8");
  assert.ok(css.includes("prefers-reduced-motion"), "reduced-motion support");
  assert.ok(css.includes("@media(max-width:760px)"), "mobile stats layout");
  const js = fs.readFileSync(path.join(__dirname, "..", "public", "js", "premium.js"), "utf8");
  assert.ok(js.includes("IntersectionObserver") && js.includes("data-count"));
});
