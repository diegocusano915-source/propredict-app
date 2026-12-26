"use strict";
const crypto = require("crypto");

// In-process fixed-window rate limiter (no new dependency; resets on restart,
// which is acceptable on Render free tier as a first line of defence).
function rateLimit({ windowMs, max, message }) {
  const hits = new Map();
  return function rateLimitMiddleware(req, res, next) {
    const now = Date.now();
    const key = req.ip || req.socket?.remoteAddress || "unknown";
    let entry = hits.get(key);
    if (!entry || now - entry.start >= windowMs) {
      entry = { start: now, count: 0 };
      hits.set(key, entry);
    }
    entry.count += 1;
    if (hits.size > 10000) { // bound memory
      for (const [k, v] of hits) if (now - v.start >= windowMs) hits.delete(k);
    }
    if (entry.count > max) {
      res.setHeader("Retry-After", String(Math.ceil((entry.start + windowMs - now) / 1000)));
      return res.status(429).json({ error: message || "Too many requests, try again later" });
    }
    return next();
  };
}

function timingSafeEqualStr(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length === 0 || b.length === 0) return false;
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

function verifyPaystackSignature(rawBody, signature, secret) {
  if (!secret || !signature || !rawBody) return false;
  const hash = crypto.createHmac("sha512", secret).update(rawBody).digest("hex");
  return timingSafeEqualStr(hash, String(signature));
}

// Pro access is decided from the DB row, never from JWT claims alone.
// Legacy rows activated before subscription_end_date existed (no end date,
// status active) keep access; an explicit past end date always denies.
function isProActive(user, now = new Date()) {
  if (!user) return false;
  if (user.role === "admin") return true;
  if (user.role !== "pro" && user.role !== "vvip") return false;
  const end = user.subscription_end_date ? new Date(user.subscription_end_date) : null;
  if (end && !Number.isNaN(end.getTime())) return end.getTime() > now.getTime();
  const status = String(user.subscription_status || "").toLowerCase();
  return status === "active" || status === "";
}

function subscriptionDays(intervalOrPlan) {
  const s = String(intervalOrPlan || "").toLowerCase();
  if (s.includes("year")) return 365;
  if (s.includes("quarter")) return 90;
  if (s.includes("month")) return 30;
  if (s.includes("week")) return 7;
  return 30;
}

module.exports = { rateLimit, timingSafeEqualStr, verifyPaystackSignature, isProActive, subscriptionDays };
