"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto");
const { rateLimit, timingSafeEqualStr, verifyPaystackSignature, isProActive, subscriptionDays } = require("../services/security");

test("rateLimit blocks after max and sets Retry-After", () => {
  const mw = rateLimit({ windowMs: 60000, max: 2 });
  const req = { ip: "1.2.3.4" };
  let passed = 0, status = null, retry = null;
  const res = { setHeader: (k, v) => { if (k === "Retry-After") retry = v; }, status: (c) => { status = c; return res; }, json: () => res };
  mw(req, res, () => passed++); mw(req, res, () => passed++); mw(req, res, () => passed++);
  assert.equal(passed, 2); assert.equal(status, 429); assert.ok(retry);
});
test("timingSafeEqualStr", () => {
  assert.equal(timingSafeEqualStr("abc", "abc"), true);
  assert.equal(timingSafeEqualStr("abc", "abd"), false);
  assert.equal(timingSafeEqualStr("abc", "abcd"), false);
  assert.equal(timingSafeEqualStr("", ""), false);
});
test("paystack signature verify", () => {
  const body = Buffer.from(JSON.stringify({ event: "charge.success" }));
  const sig = crypto.createHmac("sha512", "test-secret").update(body).digest("hex");
  assert.equal(verifyPaystackSignature(body, sig, "test-secret"), true);
  assert.equal(verifyPaystackSignature(body, sig, "wrong"), false);
  assert.equal(verifyPaystackSignature(body, "deadbeef", "test-secret"), false);
  assert.equal(verifyPaystackSignature(body, sig, ""), false);
});
test("isProActive uses DB expiry, not role alone", () => {
  const now = new Date("2026-12-26T00:00:00Z");
  assert.equal(isProActive({ role: "admin" }, now), true);
  assert.equal(isProActive({ role: "pro", subscription_status: "active", subscription_end_date: "2027-01-26" }, now), true);
  assert.equal(isProActive({ role: "pro", subscription_status: "active", subscription_end_date: "2026-11-26" }, now), false);
  assert.equal(isProActive({ role: "vvip", subscription_status: "inactive", subscription_end_date: "2026-11-26" }, now), false);
  assert.equal(isProActive({ role: "free", subscription_status: "active", subscription_end_date: "2027-01-26" }, now), false);
  assert.equal(isProActive({ role: "pro", subscription_status: "active", subscription_end_date: null }, now), true); // legacy
  assert.equal(isProActive({ role: "pro", subscription_status: "inactive", subscription_end_date: null }, now), false);
  assert.equal(isProActive(null, now), false);
});
test("subscriptionDays", () => {
  assert.equal(subscriptionDays("weekly"), 7);
  assert.equal(subscriptionDays("monthly"), 30);
  assert.equal(subscriptionDays("quarterly"), 90);
  assert.equal(subscriptionDays("yearly"), 365);
  assert.equal(subscriptionDays("pro-yearly-plan"), 365);
  assert.equal(subscriptionDays(undefined), 30);
});
