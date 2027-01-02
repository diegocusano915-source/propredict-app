require("dotenv").config();
const express = require("express");
const axios = require("axios");
const path = require("path");
const fsp = require("fs").promises;

/* ===========================
   PAYSTACK ADDITIONS (SAFE - ADDITIVE ONLY)
=========================== */
const crypto = require("crypto");

/* ===========================
   AUTH + DATABASE ADDITIONS
=========================== */
const { Pool } = require("pg");
const bcrypt = require("bcrypt");
const jwt = require("jsonwebtoken");
const { v4: uuidv4 } = require("uuid");
const helmet = require("helmet");
const { rateLimit, timingSafeEqualStr, verifyPaystackSignature, isProActive, subscriptionDays } = require("./services/security");
const { launchCountdown } = require("./services/launchCountdown");

/* ===========================
   IP TRACKING ADDITION
=========================== */
const UAParser = require("ua-parser-js");

/* ===========================
   SUPABASE ADDITION
=========================== */
const { createClient } = require("@supabase/supabase-js");

/* ===========================
   RESEND EMAIL ADDITION
=========================== */
const { Resend } = require("resend");
const resend = new Resend(process.env.RESEND_API_KEY);

const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_ANON_KEY = process.env.SUPABASE_ANON_KEY;
const SUPABASE_SERVICE_KEY = process.env.SUPABASE_SERVICE_KEY;

const supabase = createClient(SUPABASE_URL, SUPABASE_ANON_KEY);
const supabaseAdmin = createClient(SUPABASE_URL, SUPABASE_SERVICE_KEY);

/* ===========================
   ADMIN CONFIG
=========================== */
const ADMIN_EMAIL = (process.env.ADMIN_EMAIL || "").trim().toLowerCase(); // env only; admin role lives in DB

/* ===========================
   REFERRAL CONFIG
=========================== */const REFERRAL_REWARD_DAYS = 7;

/* ===========================
   ORIGINAL ENGINE IMPORTS
=========================== */
const { getFootballTopPicks, preloadFootballPicks, SUPPORTED_COMPETITIONS } = require("./engines/footballEngine"); // Poisson/Elo model
const { footballData } = require("./services/footballDataClient");
const { computeForm, injuriesUnavailable, computeH2H, normalizeScores, normalizeStandings, normalizeScorers, FREE_TOOL_COMPETITIONS } = require("./services/freeTools");
const { persistentCache } = require("./services/persistentCache");
const { unavailable: otherUnavailable, summarizeNba, summarizeTennis, summarizeUfc, F1_UNAVAILABLE } = require("./services/otherSportsTools");
const { generateSportyBetCode } = require("./services/sportybetCode");
const { getBasketballTopPicks } = require("./engines/basketballEngine");
const { getNFLTopPicks } = require("./engines/nflEngine");
const { getNHLTopPicks } = require("./engines/nhlEngine");
const { getRugbyTopPicks } = require("./engines/rugbyEngine");
const { getMLBTopPicks } = require("./engines/mlbEngine");
const { getTennisTopPicks } = require("./engines/tennisEngine");
const { getDartsTopPicks } = require("./engines/dartsEngine");
const { getMmaTopPicks } = require("./engines/mmaEngine");
const { getGolfTopPicks } = require("./engines/golfEngine");
const { getTableTennisTopPicks } = require("./engines/tableTennisEngine");
const { calculateAccumulator, generateSmartAccumulator, generateTwoOdds } = require("./services/accumulatorEngine");
const { pickStore } = require("./services/pickStore");
const { recordOfficialPicks, gradePending, gradingSweep, publicRecord } =
  require("./services/gradingService");

/* ===========================
   EXPRESS INIT
=========================== */
const app = express();
app.set("trust proxy", 1); // Render proxy: correct req.ip for rate limits
const PORT = process.env.PORT || 3000;

/* ===========================
   SECURITY MIDDLEWARE
=========================== */
app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      scriptSrc: [
        "'self'", 
        "'unsafe-inline'", 
        "'unsafe-eval'",
        "'unsafe-hashes'", 
        "https://js.paystack.co", 
        "https://propredict-app.onrender.com", 
        "https://embed.tawk.to", 
        "https://tawk.to", 
        "https://va.tawk.to",
        "https://*.tawk.to",
        "https://*.tawk.to/*",
        "https://cdn.jsdelivr.net",
        "https://*.jsdelivr.net",        "wss://*.tawk.to"
      ],
      scriptSrcAttr: ["'self'", "'unsafe-inline'", "'unsafe-hashes'"],
      styleSrc: [
        "'self'", 
        "'unsafe-inline'", 
        "https://fonts.googleapis.com", 
        "https://embed.tawk.to",
        "https://*.tawk.to",
        "https://cdn.jsdelivr.net",
        "https://cdnjs.cloudflare.com" // ADDED: Fixes Font Awesome
      ],
      fontSrc: [
        "'self'", 
        "data:", 
        "https://fonts.gstatic.com",
        "https://*.tawk.to",
        "https://cdn.jsdelivr.net",
        "https://cdnjs.cloudflare.com" // ADDED: Fixes Font Awesome
      ],
      imgSrc: [
        "'self'", 
        "data:", 
        "https:",
        "https://*.tawk.to",
        "https://cdn.jsdelivr.net"
      ],
      connectSrc: [
        "'self'",
        "https://api.paystack.co",
        "https://propredict-app.onrender.com",
        "https://veyydrngucgtnwqffnew.supabase.co",
        "https://fonts.googleapis.com", 
        "https://fonts.gstatic.com", 
        "https://embed.tawk.to", 
        "https://tawk.to", 
        "https://va.tawk.to",
        "https://*.tawk.to",
        "https://cdn.jsdelivr.net",
        "https://*.jsdelivr.net",
        "wss://embed.tawk.to", 
        "wss://va.tawk.to",
        "wss://*.tawk.to",
        "http://ip-api.com",
        "https://api-american-football.p.rapidapi.com",
        "https://api-baseball.p.rapidapi.com",
        "https://api-hockey.p.rapidapi.com",
        "https://api-tennis.p.rapidapi.com",
        "https://api-rugby.p.rapidapi.com",
        "https://v1.basketball.api-sports.io",        "https://v1.american-football.api-sports.io",
        "https://v1.baseball.api-sports.io",
        "https://v1.hockey.api-sports.io",
        "https://v1.rugby.api-sports.io",
        "https://openrouter.ai",
        "https://api.football-data.org",
        "https://www.thesportsdb.com"
      ],
      frameSrc: [
        "'self'", 
        "https://checkout.paystack.co", 
        "https://embed.tawk.to", 
        "https://tawk.to", 
        "https://va.tawk.to",
        "https://*.tawk.to"
      ],
      workerSrc: [
        "'self'",
        "blob:",
        "https://*.tawk.to",
        "https://cdn.jsdelivr.net"
      ],
      childSrc: [
        "'self'",
        "blob:",
        "https://*.tawk.to"
      ]
    },
  },
  crossOriginEmbedderPolicy: false,
  crossOriginResourcePolicy: { policy: "cross-origin" }
}));

/* ===========================
   IP GEOLOCATION CACHE
=========================== */
const geoCache = new Map();
const GEO_CACHE_DURATION = 24 * 60 * 60 * 1000;

async function getGeoLocation(ip) {
  if (!ip || ip === "unknown" || ip === "::1" || ip === "127.0.0.1" || ip.startsWith("192.168.") || ip.startsWith("10.") || ip.startsWith("172.")) {
    return { country: "Local", countryCode: "🏠", city: "Development", region: "Local" };
  }
  const cached = geoCache.get(ip);
  if (cached && (Date.now() - cached.timestamp) < GEO_CACHE_DURATION) return cached.data;
  try {
    const response = await axios.get(`http://ip-api.com/json/${ip}?fields=status,message,country,countryCode,region,city`);
    if (response.data.status === "success") {
      const geoData = { country: response.data.country || "Unknown", countryCode: response.data.countryCode || "🌍", city: response.data.city || "Unknown", region: response.data.region || "Unknown" };
      geoCache.set(ip, { data: geoData, timestamp: Date.now() });      return geoData;
    }
    return { country: "Unknown", countryCode: "🌍", city: "Unknown", region: "Unknown" };
  } catch (error) { return { country: "Unknown", countryCode: "🌍", city: "Unknown", region: "Unknown" }; }
}

/* ===========================
   IP TRACKING MIDDLEWARE
=========================== */
async function trackVisitor(req, res, next) {
  try {
    const ip = req.headers["x-forwarded-for"]?.split(",")[0] || req.socket.remoteAddress || req.ip || "unknown";
    const userAgent = req.headers["user-agent"] || "unknown";
    const parser = new UAParser(userAgent);
    const uaResult = parser.getResult();
    const pageVisited = req.originalUrl || "/";
    const referrer = req.headers["referer"] || req.headers["referrer"] || "direct";
    const geoData = await getGeoLocation(ip);
    const isAdmin = req.user?.email === ADMIN_EMAIL;
    await supabaseAdmin.from("ip_logs").insert([{ ip_address: ip, user_agent: userAgent, device_type: uaResult.device?.type || "desktop", browser: uaResult.browser?.name || "unknown", os: uaResult.os?.name || "unknown", page_visited: pageVisited, referrer: referrer, country: geoData.country, country_code: geoData.countryCode, city: geoData.city, region: geoData.region, user_id: req.user?.id || null, is_admin: isAdmin }]);
  } catch (error) {}
  next();
}
app.use(trackVisitor);
app.use("/api/paystack/webhook", express.raw({ type: "application/json" }));
app.use(express.json());
// Shared fixed launch countdown (400 days from 2026-12-26 -> 2028-01-30).
app.get("/api/launch-countdown", (req, res) => { res.setHeader("Cache-Control", "no-store"); res.json(launchCountdown()); });
// Never serve stale HTML/assets after a deploy: no-store everywhere + no ETag revalidation games.
app.use((req, res, next) => { if (req.path === "/" || req.path.endsWith(".html")) { res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, private"); res.setHeader("Pragma", "no-cache"); res.setHeader("Expires", "0"); } next(); });
// One news surface: old blog URLs land on the News Desk / canonical article.
app.get(["/blog", "/blog.html"], (req, res) => res.redirect(301, "/news.html"));
app.get("/blog-post.html", (req, res) => {
  const slug = String(req.query.slug || "");
  return res.redirect(301, slug ? `/article/${encodeURIComponent(slug)}` : "/news.html");
});
app.use(express.static(path.join(__dirname, "public"), { etag: false, lastModified: false, setHeaders: (res, path) => { res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private'); res.setHeader('Pragma', 'no-cache'); res.setHeader('Expires', '0'); res.setHeader('X-Content-Type-Options', 'nosniff'); } }));

/* ===========================
   SITE ENHANCEMENTS — inject GA4 (when GA_MEASUREMENT_ID env is set),
   EU cookie banner and sticky mobile CTA into every HTML page served.
   One edit point instead of patching 20 files; admin pages excluded.
=========================== */
const GA_MEASUREMENT_ID = process.env.GA_MEASUREMENT_ID || "";
const GA_SNIPPET = GA_MEASUREMENT_ID ? `
  <script async src="https://www.googletagmanager.com/gtag/js?id=${GA_MEASUREMENT_ID}"></script>
  <script>window.dataLayer=window.dataLayer||[];function gtag(){dataLayer.push(arguments);}gtag('js',new Date());gtag('config','${GA_MEASUREMENT_ID}');</script>` : "";
const SITE_EXTRAS_HEAD = GA_SNIPPET;
const SITE_EXTRAS_BODY = `
<style>
  #ppCookieBar{position:fixed;bottom:0;left:0;right:0;z-index:99998;background:rgba(10,14,26,.96);border-top:1px solid rgba(0,245,255,.25);color:#cfd6e4;font:13px/1.5 'Segoe UI',Arial,sans-serif;padding:12px 16px;display:none;gap:12px;align-items:center;justify-content:center;flex-wrap:wrap}
  #ppCookieBar button{background:linear-gradient(135deg,#00f5ff,#9c27b0);border:0;color:#fff;font-weight:700;padding:8px 18px;border-radius:20px;cursor:pointer}
  #ppCookieBar a{color:#00f5ff}
  #ppStickyCta{position:fixed;bottom:0;left:0;right:0;z-index:99997;display:none;justify-content:space-around;align-items:center;background:rgba(10,14,26,.97);border-top:1px solid rgba(0,245,255,.2);padding:8px 10px calc(8px + env(safe-area-inset-bottom))}
  #ppStickyCta a{color:#e8eaf0;text-decoration:none;font:700 13px 'Segoe UI',Arial,sans-serif;padding:9px 16px;border-radius:22px}
  #ppStickyCta a.pp-cta-main{background:linear-gradient(135deg,#00f5ff,#9c27b0);color:#fff}
  #ppStickyCta .pp-close{color:#4a5a7a;background:none;border:0;font-size:16px;cursor:pointer;padding:4px}
  @media (min-width: 900px){ #ppStickyCta{display:none !important} }
</style>
<div id="ppCookieBar" role="dialog" aria-label="Cookie consent">
  <span>We use cookies for analytics and to improve your experience. See our <a href="/cookie-policy.html">Cookie Policy</a>.</span>
  <button id="ppCookieOk">Accept</button>
</div>
<div id="ppStickyCta">
  <a href="/tips.html">Today's Tips</a>
  <a class="pp-cta-main" href="/pricing.html">Go Pro</a>
  <button class="pp-close" id="ppCtaClose" aria-label="Dismiss">×</button>
</div>
<script>
(function(){
  try{
    if(!localStorage.getItem('pp_cookie_choice')){
      var bar=document.getElementById('ppCookieBar');
      bar.style.display='flex';
      document.getElementById('ppCookieOk').onclick=function(){
        localStorage.setItem('pp_cookie_choice','accepted');
        bar.style.display='none';
      };
    }
    var cta=document.getElementById('ppStickyCta');
    var loggedIn=localStorage.getItem('propredict_token')||localStorage.getItem('token');
    var dismissed=localStorage.getItem('pp_cta_dismissed');
    if(!loggedIn&&!dismissed&&window.innerWidth<900){cta.style.display='flex';}
    var x=document.getElementById('ppCtaClose');
    if(x)x.onclick=function(){cta.style.display='none';localStorage.setItem('pp_cta_dismissed','1');};
  }catch(e){}
})();
</script>`;
app.use((req, res, next) => {
  if (req.path.startsWith("/admin") || req.path.startsWith("/direct-admin")) return next();
  const origSendFile = res.sendFile.bind(res);
  res.sendFile = function (p, opts, cb) {
    const filePath = typeof p === "string" ? p : (p && p.path);
    if (typeof filePath === "string" && filePath.toLowerCase().endsWith(".html")) {
      fsp.readFile(filePath, "utf8").then(html => {
        let out = html;
        if (SITE_EXTRAS_HEAD && out.includes("</head>") && !out.includes("googletagmanager")) {
          out = out.replace("</head>", SITE_EXTRAS_HEAD + "\n</head>");
        }
        if (out.includes("</body>") && !out.includes("ppCookieBar")) {
          out = out.replace("</body>", SITE_EXTRAS_BODY + "\n</body>");
        }
        res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, private");
        res.setHeader("X-Content-Type-Options", "nosniff");
        res.type("html").status(res.statusCode !== 200 ? res.statusCode : 200).send(out);
      }).catch(() => origSendFile(p, opts, cb));
      return;
    }
    return origSendFile(p, opts, cb);
  };
  next();
});
app.use((req, res, next) => { res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private'); res.setHeader('Pragma', 'no-cache'); res.setHeader('Expires', '0'); next(); });

/* ===========================
   DATABASE CONNECTION
=========================== */
const pool = new Pool({ connectionString: process.env.DATABASE_URL, ssl: { rejectUnauthorized: false } });

async function initializeAuthTables() {
  try {
    await pool.query(`CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY, email TEXT UNIQUE NOT NULL, password_hash TEXT NOT NULL, role TEXT DEFAULT 'free', stripe_customer_id TEXT, subscription_status TEXT DEFAULT 'inactive', created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP);`);
    await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS paystack_customer_code TEXT;`);
    await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS paystack_subscription_code TEXT;`);
    await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS paystack_plan_code TEXT;`);
    await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS telegram_id TEXT;`);
    await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS referral_code TEXT UNIQUE;`);
    await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS referred_by TEXT;`);
    await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS referral_reward_claimed BOOLEAN DEFAULT false;`);
    // ADDED: Prevents hidden 500 errors when granting pro access
    await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS subscription_end_date TIMESTAMP;`);
    await pool.query(`CREATE TABLE IF NOT EXISTS paystack_references (reference TEXT PRIMARY KEY, user_id TEXT, tier TEXT, interval TEXT, amount NUMERIC, currency TEXT, processed_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP);`);
    await pool.query(`CREATE TABLE IF NOT EXISTS manual_payments (id BIGSERIAL PRIMARY KEY, user_id TEXT, user_email TEXT, currency TEXT, plan TEXT, amount NUMERIC, status TEXT DEFAULT 'pending', created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP, reviewed_at TIMESTAMP);`);
    console.log("✅ Users table ready");
  } catch (err) { console.error("❌ Users table error:", err.message); }
}
function generateReferralCode(email) { const base = email.split('@')[0].toUpperCase().replace(/[^A-Z0-9]/g, '').substring(0, 6); const random = Math.random().toString(36).substring(2, 6).toUpperCase(); return `${base}-${random}`; }
async function grantProAccess(userId, days = REFERRAL_REWARD_DAYS) {
  const safeDays = Math.max(1, Math.min(366, parseInt(days, 10) || REFERRAL_REWARD_DAYS));
  const r = await pool.query(
    `UPDATE users SET role = CASE WHEN role IN ('vvip','admin') THEN role ELSE 'pro' END,
       subscription_status = 'active',
       subscription_end_date = GREATEST(COALESCE(subscription_end_date, NOW()), NOW()) + ($1 || ' days')::interval
     WHERE id = $2 RETURNING subscription_end_date`, [String(safeDays), userId]);
  return r.rows[0]?.subscription_end_date || null;
}
async function claimReferralReward(referrerId, newUserId) {
  if (!referrerId || !newUserId || String(referrerId) === String(newUserId)) return false;
  try {
    // Atomic once-only claim: only the first caller flips the flag.
    const claimed = await pool.query(
      "UPDATE users SET referral_reward_claimed = true WHERE id = $1 AND COALESCE(referral_reward_claimed, false) = false RETURNING id",
      [referrerId]);
    if (claimed.rows.length === 0) return false;
    await grantProAccess(referrerId, REFERRAL_REWARD_DAYS);
    return true;
  } catch (error) { return false; }
}
async function sendEmail(to, subject, html) { try { const { data, error } = await resend.emails.send({ from: 'ProPredict <onboarding@resend.dev>', to: [to], subject: subject, html: html }); if (error) { console.error("Resend error:", error); return { success: false, error }; } return { success: true, data }; } catch (error) { return { success: false, error }; } }

const PAYSTACK_SECRET_KEY = process.env.PAYSTACK_SECRET_KEY;
const PAYSTACK_PUBLIC_KEY = process.env.PAYSTACK_PUBLIC_KEY;
const PAYSTACK_PRO_MONTHLY_PLAN = process.env.PAYSTACK_PRO_MONTHLY_PLAN;
const PAYSTACK_PRO_YEARLY_PLAN = process.env.PAYSTACK_PRO_YEARLY_PLAN;
const PAYSTACK_VVIP_MONTHLY_PLAN = process.env.PAYSTACK_VVIP_MONTHLY_PLAN;
const PAYSTACK_VVIP_YEARLY_PLAN = process.env.PAYSTACK_VVIP_YEARLY_PLAN;
const PAYSTACK_PREDICT_WEEKLY = process.env.PAYSTACK_PREDICT_WEEKLY;
const PAYSTACK_PREDICT_MONTHLY = process.env.PAYSTACK_PREDICT_MONTHLY;
const PAYSTACK_PREDICT_QUARTERLY = process.env.PAYSTACK_PREDICT_QUARTERLY;
const PAYSTACK_PREDICT_YEARLY = process.env.PAYSTACK_PREDICT_YEARLY;
const JWT_SECRET = process.env.JWT_SECRET || ""; // env only, no fallback: rotate the leaked one

const authLimiter = rateLimit({ windowMs: 15 * 60 * 1000, max: 30, message: "Too many auth attempts, try again later" });
const contactLimiter = rateLimit({ windowMs: 60 * 60 * 1000, max: 10 });
const paymentLimiter = rateLimit({ windowMs: 60 * 60 * 1000, max: 30 });
const triggerLimiter = rateLimit({ windowMs: 60 * 60 * 1000, max: 10 });
const referralLimiter = rateLimit({ windowMs: 60 * 60 * 1000, max: 20 });
const codeGenLimiter = rateLimit({ windowMs: 60 * 60 * 1000, max: 20, message: "Too many code requests, try again later" });

function authenticateToken(req, res, next) {
  if (!JWT_SECRET) return res.status(503).json({ error: "Auth not configured" });
  const authHeader = req.headers["authorization"];
  const token = authHeader && authHeader.split(" ")[1];
  if (!token) return res.status(401).json({ error: "Unauthorized" });
  jwt.verify(token, JWT_SECRET, (err, user) => {
    if (err) return res.status(403).json({ error: "Forbidden" });
    req.user = user; next();
  });
}
async function loadDbUser(req) {
  const r = await pool.query("SELECT id, email, role, subscription_status, subscription_end_date, referred_by FROM users WHERE id = $1", [req.user.id]);
  return r.rows[0] || null;
}
async function requirePro(req, res, next) {
  try {
    const dbUser = await loadDbUser(req);
    if (!isProActive(dbUser)) {
      if (dbUser && (dbUser.role === "pro" || dbUser.role === "vvip")) {
        await pool.query("UPDATE users SET role = 'free', subscription_status = 'inactive' WHERE id = $1 AND role IN ('pro','vvip')", [dbUser.id]).catch(() => {});
      }
      return res.status(403).json({ error: "Pro subscription required" });
    }
    req.dbUser = dbUser; next();
  } catch (e) { return res.status(500).json({ error: "Failed" }); }
}
async function requireAdmin(req, res, next) {
  try {
    const dbUser = await loadDbUser(req);
    if (!dbUser || dbUser.role !== "admin") return res.status(403).json({ error: "Admin only" });
    req.dbUser = dbUser; next();
  } catch (e) { return res.status(500).json({ error: "Failed" }); }
}

/* ===========================
   AUTH ROUTES
=========================== */
app.post("/api/auth/register", authLimiter, async (req, res) => {
  try {
    const password = req.body.password; const referralCode = req.body.referralCode; const email = String(req.body.email || "").trim().toLowerCase();
    if (!email || !password) return res.status(400).json({ error: "Email and password required" });
    const existing = await pool.query("SELECT * FROM users WHERE email = $1", [email]);
    if (existing.rows.length > 0) return res.status(400).json({ error: "Email already registered" });
    let referredBy = null;
    if (referralCode) { const referrerResult = await pool.query("SELECT id FROM users WHERE referral_code = $1", [referralCode]); if (referrerResult.rows.length > 0) referredBy = referrerResult.rows[0].id; }
    const { data: authData, error: authError } = await supabaseAdmin.auth.admin.createUser({ email: email, password: password, email_confirm: true, user_metadata: { source: "propredict" } });
    if (authError) return res.status(400).json({ error: authError.message });
    const supabaseUserId = authData.user.id;
    const hashedPassword = await bcrypt.hash(password, 10);
    const role = "free"; // never auto-admin on registration
    const newReferralCode = generateReferralCode(email);
    await pool.query(`INSERT INTO users (id, email, password_hash, role, referral_code, referred_by) VALUES ($1, $2, $3, $4, $5, $6)`, [supabaseUserId, email, hashedPassword, role, newReferralCode, referredBy]);
    if (referredBy) await grantProAccess(supabaseUserId, REFERRAL_REWARD_DAYS);
    try { await sendEmail(email, "Welcome to ProPredict!", `<div><h1>Welcome to ProPredict!</h1><p>Your referral code: <strong>${newReferralCode}</strong></p></div>`); } catch (e) {}
    res.json({ message: "Registration successful!", referralCode: newReferralCode });
  } catch (err) { res.status(500).json({ error: "Registration failed", details: err.message }); }
});

app.post("/api/auth/google", authLimiter, async (req, res) => {
  try {
    const { accessToken, email, supabaseId } = req.body;
    if (!accessToken || !email || !supabaseId) {
      return res.status(400).json({ error: "Missing Google session data" });    }

    const verifyRes = await axios.get(`${process.env.SUPABASE_URL}/auth/v1/user`, {
      headers: {
        Authorization: `Bearer ${accessToken}`,
        apikey: process.env.SUPABASE_SERVICE_KEY,
      },
      timeout: 15000,
    });
    if (verifyRes.status !== 200 || !verifyRes.data || verifyRes.data.id !== supabaseId) {
      return res.status(401).json({ error: "Google session could not be verified" });
    }
    const verified = verifyRes.data;
    const verifiedEmail = (verified.email || email || "").toLowerCase();
    if (!verifiedEmail) return res.status(400).json({ error: "Google account has no email" });

    let user = null;
    const byId = await pool.query("SELECT * FROM users WHERE id = $1", [supabaseId]);
    if (byId.rows.length > 0) {
      user = byId.rows[0];
    } else {
      const byEmail = await pool.query("SELECT * FROM users WHERE email = $1", [verifiedEmail]);
      if (byEmail.rows.length > 0) {
        user = byEmail.rows[0];
      } else {
        const role = "free"; // never auto-admin on sign-up
        const newReferralCode = generateReferralCode(verifiedEmail);
        await pool.query(
          `INSERT INTO users (id, email, password_hash, role, referral_code) VALUES ($1, $2, 'GOOGLE_OAUTH', $3, $4)
           ON CONFLICT (id) DO NOTHING`,
          [supabaseId, verifiedEmail, role, newReferralCode]
        );
        const created = await pool.query("SELECT * FROM users WHERE id = $1", [supabaseId]);
        user = created.rows[0];
        try { await sendEmail(verifiedEmail, "Welcome to ProPredict!", `<div><h1>Welcome to ProPredict!</h1><p>Your Google account is ready. Your referral code: <strong>${user.referral_code}</strong></p></div>`); } catch (e) {}
      }
    }
    if (!user) return res.status(500).json({ error: "Could not create your account" });

    if (!JWT_SECRET) return res.status(503).json({ error: "Auth not configured" });
    const token = jwt.sign({ id: user.id, email: user.email, role: user.role }, JWT_SECRET, { expiresIn: "30d" });
    const name = (verified.user_metadata && (verified.user_metadata.full_name || verified.user_metadata.name)) || null;
    res.json({
      token,
      role: user.role,
      email: user.email,
      name: name,
      referralCode: user.referral_code,
      expiresIn: "30d",
    });
  } catch (e) {    console.error("[auth] google sign-in failed:", e.response?.data?.message || e.message);
    res.status(500).json({ error: "Google sign-in failed: " + (e.response?.data?.message || e.message) });
  }
});

app.post("/api/auth/email-verified", authenticateToken, async (req, res) => {
  try {
    const email = String(req.body.email || "").trim().toLowerCase();
    if (!email || email !== String(req.user.email || "").toLowerCase()) return res.status(403).json({ error: "Forbidden" });
    const userResult = await pool.query("SELECT id, referred_by FROM users WHERE id = $1", [req.user.id]);
    if (userResult.rows.length === 0) return res.status(404).json({ error: "User not found" });
    if (userResult.rows[0].referred_by) await claimReferralReward(userResult.rows[0].referred_by, userResult.rows[0].id);
    res.json({ success: true });
  } catch (error) { res.status(500).json({ error: "Failed" }); }
});

app.post("/api/auth/login", authLimiter, async (req, res) => {
  try {
    const { password, rememberMe } = req.body;
    const email = String(req.body.email || "").trim().toLowerCase();
    if (!JWT_SECRET) return res.status(503).json({ error: "Auth not configured" });
    const result = await pool.query("SELECT * FROM users WHERE LOWER(email) = $1", [email]);
    if (result.rows.length === 0) return res.status(400).json({ error: "Invalid credentials" });
    const user = result.rows[0];
    const valid = await bcrypt.compare(password, user.password_hash);
    if (!valid) return res.status(400).json({ error: "Invalid credentials" });
    const expiresIn = rememberMe ? "30d" : "7d";
    const token = jwt.sign({ id: user.id, email: user.email, role: user.role }, JWT_SECRET, { expiresIn });
    res.json({ token, role: user.role, isAdmin: user.role === "admin", expiresIn, referralCode: user.referral_code });
  } catch (err) { res.status(500).json({ error: "Login failed" }); }
});

app.post("/api/contact", contactLimiter, async (req, res) => {
  try {
    const { name, email, subject, message } = req.body;
    if (!name || !email || !subject || !message) return res.status(400).json({ error: "All fields required" });
    const contactTo = ADMIN_EMAIL || process.env.MANUAL_PAYMENT_EMAIL; if (!contactTo) return res.status(503).json({ error: "Contact not configured" });
    await sendEmail(contactTo, `[Contact] ${subject}`, `<p>From: ${name} (${email})</p><p>${message}</p>`);
    res.json({ success: true, message: "Message sent!" });
  } catch (error) { res.status(500).json({ error: "Failed" }); }
});

app.get("/api/user/referral-stats", authenticateToken, async (req, res) => {  try {
    const userResult = await pool.query("SELECT referral_code, referral_reward_claimed FROM users WHERE id = $1", [req.user.id]);
    if (userResult.rows.length === 0) return res.status(404).json({ error: "User not found" });
    const countResult = await pool.query("SELECT COUNT(*) FROM users WHERE referred_by = $1", [req.user.id]);
    res.json({ referralCode: userResult.rows[0].referral_code, referralLink: `https://propredict-app.onrender.com/?ref=${userResult.rows[0].referral_code}`, referralCount: parseInt(countResult.rows[0].count), rewardDays: REFERRAL_REWARD_DAYS });
  } catch (error) { res.status(500).json({ error: "Failed" }); }
});

app.post("/api/user/apply-referral", authenticateToken, referralLimiter, async (req, res) => {
  try {
    const { referralCode } = req.body;
    if (!referralCode) return res.status(400).json({ error: "Referral code required" });
    const referrerResult = await pool.query("SELECT id FROM users WHERE referral_code = $1", [referralCode]);
    if (referrerResult.rows.length === 0) return res.status(400).json({ error: "Invalid referral code" });
    const referrerId = referrerResult.rows[0].id;
    if (String(referrerId) === String(req.user.id)) return res.status(400).json({ error: "You cannot use your own referral code" });
    const applied = await pool.query(
      "UPDATE users SET referred_by = $1 WHERE id = $2 AND referred_by IS NULL RETURNING id",
      [referrerId, req.user.id]);
    if (applied.rows.length === 0) return res.status(409).json({ error: "Referral already applied" });
    await grantProAccess(req.user.id, REFERRAL_REWARD_DAYS);
    await claimReferralReward(referrerId, req.user.id);
    res.json({ success: true, message: `Referral applied! ${REFERRAL_REWARD_DAYS} free days!` });
  } catch (error) { res.status(500).json({ error: "Failed" }); }
});

// FIXED FORGOT PASSWORD ROUTE
app.post("/api/auth/forgot-password", authLimiter, async (req, res) => {
  try {
    const { email } = req.body;
    if (!email) return res.status(400).json({ error: "Email required" });

    if (!SUPABASE_URL || !SUPABASE_ANON_KEY) {
       console.error("[Auth] Supabase env vars missing");
       return res.status(500).json({ error: "Server configuration error." });
    }

    // Replaced fetch with axios and added error logging
    await axios.post(
      `${SUPABASE_URL}/auth/v1/recover`, 
      { 
        email: email, 
        redirect_to: "https://propredict-app.onrender.com/reset-password.html" 
      }, 
      { 
        headers: { 
          "apikey": SUPABASE_ANON_KEY, 
          "Content-Type": "application/json" 
        } 
      }
    );

    console.log(`[Auth] Password reset requested for: ${email}`);
    res.json({ message: "Reset email sent." });
  } catch (error) {     console.error("[Auth] Forgot password failed:", error.response?.data || error.message);
    res.status(500).json({ error: "Failed to send reset email." }); 
  }
});

/* ===========================
   ADMIN ROUTES
=========================== */
app.get("/api/admin/stats", authenticateToken, requireAdmin, async (req, res) => {
  try { const userCount = await pool.query("SELECT COUNT(*) FROM users"); const activeSubs = await pool.query("SELECT COUNT(*) FROM users WHERE subscription_status = 'active'"); const { count } = await supabaseAdmin.from("ip_logs").select("*", { count: "exact", head: true }); res.json({ totalUsers: parseInt(userCount.rows[0].count), activeSubscriptions: parseInt(activeSubs.rows[0].count), totalVisitors: count || 0 }); } catch (e) { res.status(500).json({ error: "Failed" }); }
});
app.get("/api/admin/users", authenticateToken, requireAdmin, async (req, res) => {
  try { const result = await pool.query("SELECT id, email, role, subscription_status, referral_code, referred_by, created_at FROM users ORDER BY created_at DESC"); res.json({ users: result.rows }); } catch (e) { res.status(500).json({ error: "Failed" }); }
});
app.get("/api/admin/ip-logs", authenticateToken, requireAdmin, async (req, res) => {
  try { const { data, error } = await supabaseAdmin.from("ip_logs").select("*").order("created_at", { ascending: false }).limit(500); if (error) throw error; res.json({ logs: data }); } catch (e) { res.status(500).json({ error: "Failed" }); }
});
app.post("/api/admin/predictions", authenticateToken, requireAdmin, async (req, res) => {
  try { const { sport, league, match_name, prediction, odds, confidence, match_date } = req.body; const { data, error } = await supabaseAdmin.from("predictions").insert([{ sport, league, match_name, prediction, odds, confidence, result: "pending", match_date }]).select(); if (error) throw error; res.json({ success: true, prediction: data[0] }); } catch (e) { res.status(500).json({ error: "Failed" }); }
});
app.delete("/api/admin/predictions/:id", authenticateToken, requireAdmin, async (req, res) => {
  try { const { error } = await supabaseAdmin.from("predictions").delete().eq("id", req.params.id); if (error) throw error; res.json({ success: true }); } catch (e) { res.status(500).json({ error: "Failed" }); }
});

async function safeRequest(config) { try { const response = await axios(config); return response.data; } catch (error) { if (error.response?.status === 429) return { rateLimited: true }; return null; } }
const teamAnalysisCache = {}; const TEAM_CACHE_DURATION = 10 * 60 * 1000;


app.get("/api/basketball/teams/:competition", async (req, res) => { try { if (process.env.API_SPORTS_KEY) { const response = await safeRequest({ method: "GET", url: "https://v1.basketball.api-sports.io/teams", headers: { "x-apisports-key": process.env.API_SPORTS_KEY }, params: { league: req.params.competition, season: "2024-2025" } }); if (response?.response) return res.json(response.response.map(t => ({ id: t.team?.id, name: t.team?.name }))); } res.status(503).json({ error: 'Basketball team data unavailable', teams: [] }); } catch (e) { res.status(503).json({ error: 'Basketball team data unavailable', teams: [] }); } });
app.get("/api/nfl/teams/:competition", (req, res) => res.status(503).json({ error: "No live data source for this sport yet", teams: [] }));
app.get("/api/nhl/teams/:competition", (req, res) => res.status(503).json({ error: "No live data source for this sport yet", teams: [] }));
app.get("/api/mlb/teams/:competition", (req, res) => res.status(503).json({ error: "No live data source for this sport yet", teams: [] }));
app.get("/api/tennis/teams/:competition", (req, res) => res.status(503).json({ error: "No live data source for this sport yet", teams: [] }));
app.get("/api/rugby-league/teams/:competition", (req, res) => res.status(503).json({ error: "No live data source for this sport yet", teams: [] }));
app.get("/api/rugby-union/teams/:competition", (req, res) => res.status(503).json({ error: "No live data source for this sport yet", teams: [] }));
app.get("/api/darts/teams/:competition", (req, res) => res.status(503).json({ error: "No live data source for this sport yet", teams: [] }));
app.get("/api/mma/teams/:competition", (req, res) => res.status(503).json({ error: "No live data source for this sport yet", teams: [] }));
app.get("/api/golf/teams/:competition", (req, res) => res.status(503).json({ error: "No live data source for this sport yet", teams: [] }));
app.get("/api/table-tennis/teams/:competition", (req, res) => res.status(503).json({ error: "No live data source for this sport yet", teams: [] }));

/* Team endpoints share the football-data queue + persistent cache
   (stale-on-error) instead of firing unpaced API calls per visitor. */
async function cachedFootballData(cacheKey, ttlMs, pathname, params) {
  const entry = await persistentCache.get(cacheKey);
  if (entry && !entry.stale) return entry.data;
  try {
    const data = await footballData.get(pathname, params);
    await persistentCache.set(cacheKey, data, ttlMs);
    return data;
  } catch (e) {
    if (entry && entry.ageMs <= 7 * 24 * 3600 * 1000) return entry.data;
    throw e;
  }
}

app.get("/api/league-teams/:leagueCode", async (req, res) => {
  try {
    const code = String(req.params.leagueCode || "").toUpperCase();
    if (!SUPPORTED_COMPETITIONS.includes(code))
      return res.status(503).json({ error: "League not on the free data plan", teams: [] });
    const response = await cachedFootballData(
      `league-teams-${code}`, 7 * 24 * 3600 * 1000,
      `/competitions/${encodeURIComponent(code)}/teams`, {});
    if (!response?.teams) return res.status(503).json({ error: "Team data unavailable", teams: [] });
    res.json(response.teams.map(t => ({ id: t.id, name: t.name })));
  } catch (e) { res.status(503).json({ error: "Team data unavailable", teams: [] }); }
});

app.get("/api/team-analysis/:teamId", async (req, res) => {
  try {
    const teamId = Number(req.params.teamId);
    if (!Number.isInteger(teamId) || teamId <= 0)
      return res.status(400).json({ error: "Invalid team id" });
    const response = await cachedFootballData(
      `team-matches-${teamId}`, 24 * 3600 * 1000,
      `/teams/${teamId}/matches`, { status: "FINISHED", limit: 20 });
    const matches = (response?.matches || []).filter(m => m.score?.fullTime?.home != null);
    if (!matches.length) return res.status(503).json({ error: "No finished-match data for this team", sampleSize: 0 });
    let wins = 0, over25 = 0, btts = 0, fhMatches = 0, fhOver05 = 0, gf = 0, ga = 0;
    for (const m of matches) {
      const isHome = m.homeTeam?.id === teamId;
      const scored = isHome ? m.score.fullTime.home : m.score.fullTime.away;
      const conceded = isHome ? m.score.fullTime.away : m.score.fullTime.home;
      if (scored > conceded) wins++;
      if (scored + conceded > 2.5) over25++;
      if (scored > 0 && conceded > 0) btts++;
      gf += scored; ga += conceded;
      const ht = m.score.halfTime;
      if (ht?.home != null && ht?.away != null) { fhMatches++; if (ht.home + ht.away > 0.5) fhOver05++; }
    }
    const pct = (n, d) => d ? (100 * n / d).toFixed(1) : null;
    res.json({ sampleSize: matches.length,
      fullTime: { "Win %": pct(wins, matches.length), "Over 2.5 %": pct(over25, matches.length), "BTTS %": pct(btts, matches.length),
                  "Avg Goals For": (gf / matches.length).toFixed(2), "Avg Goals Against": (ga / matches.length).toFixed(2) },
      firstHalf: { "FH Over 0.5 %": pct(fhOver05, fhMatches) } });
  } catch (e) { res.status(503).json({ error: "Team analysis unavailable" }); }
});

/* Free tools: real form from finished matches (shared queue + cache);
   injuries unavailable on the free plan — labelled, never invented. */
app.get("/api/free-tools/form/:teamId", async (req, res) => {
  try {
    const teamId = Number(req.params.teamId);
    if (!Number.isInteger(teamId) || teamId <= 0)
      return res.status(400).json({ available: false, error: "Invalid team id" });
    const response = await cachedFootballData(
      `team-matches-${teamId}`, 24 * 3600 * 1000,
      `/teams/${teamId}/matches`, { status: "FINISHED", limit: 20 });
    const form = computeForm(response?.matches || [], teamId, 10);
    if (!form)
      return res.status(503).json({ available: false, error: "No finished-match data for this team" });
    res.json(form);
  } catch (e) { res.status(503).json({ available: false, error: "Team form unavailable" }); }
});

app.get("/api/free-tools/injuries/:teamId", (req, res) => {
  const teamId = Number(req.params.teamId);
  if (!Number.isInteger(teamId) || teamId <= 0)
    return res.status(400).json({ available: false, error: "Invalid team id" });
  res.json(injuriesUnavailable(teamId));
});


app.get("/api/free-tools/h2h/:teamId/:opponentId", async (req, res) => {
  try {
    const teamId=Number(req.params.teamId), opponentId=Number(req.params.opponentId);
    if(!Number.isInteger(teamId)||!Number.isInteger(opponentId)||teamId<=0||opponentId<=0||teamId===opponentId)
      return res.status(400).json({available:false,error:"Pick two different teams"});
    const response=await cachedFootballData(`team-matches-h2h-${teamId}`,24*3600*1000,`/teams/${teamId}/matches`,{status:"FINISHED",limit:100});
    const h2h=computeH2H(response?.matches||[],teamId,opponentId,10);
    if(!h2h) return res.status(503).json({available:false,error:"No finished head-to-head data for these teams"});
    res.json(h2h);
  } catch(e){res.status(503).json({available:false,error:"Head-to-head unavailable"});}
});
function freeToolCode(req,res){const code=String(req.params.code||"").toUpperCase();if(!FREE_TOOL_COMPETITIONS[code]){res.status(503).json({available:false,error:"League not on the free data plan"});return null}return code}
app.get("/api/free-tools/scores/:code", async (req,res)=>{
  const code=freeToolCode(req,res); if(!code)return;
  try{
    const fmt=d=>d.toISOString().slice(0,10); const now=new Date();
    const from=fmt(new Date(now-3*864e5)), to=fmt(new Date(now.getTime()+7*864e5));
    const data=await cachedFootballData(`free-scores-${code}-${from}-${to}`,15*60*1000,`/competitions/${code}/matches`,{dateFrom:from,dateTo:to});
    const out=normalizeScores(data?.matches||[]);
    if(!out)return res.status(503).json({available:false,error:"No scores or fixtures in this window"});
    res.json(out);
  }catch(e){res.status(503).json({available:false,error:"Scores unavailable"});}
});
app.get("/api/free-tools/table/:code", async (req,res)=>{
  const code=freeToolCode(req,res); if(!code)return;
  try{const data=await cachedFootballData(`free-table-${code}`,6*3600*1000,`/competitions/${code}/standings`,{});
    const out=normalizeStandings(data); if(!out)return res.status(503).json({available:false,error:"League table unavailable"}); res.json(out);
  }catch(e){res.status(503).json({available:false,error:"League table unavailable"});}
});
app.get("/api/free-tools/scorers/:code", async (req,res)=>{
  const code=freeToolCode(req,res); if(!code)return;
  try{const data=await cachedFootballData(`free-scorers-${code}`,6*3600*1000,`/competitions/${code}/scorers`,{limit:20});
    const out=normalizeScorers(data); if(!out)return res.status(503).json({available:false,error:"Top scorers unavailable"}); res.json(out);
  }catch(e){res.status(503).json({available:false,error:"Top scorers unavailable"});}
});

/* Other-sports free tools: read ONLY the raw data the engines
   already cached — zero new upstream calls, zero invented rows.
   No cache yet (or no verified source, e.g. F1) = unavailable. */
app.get("/api/free-tools/other/:sport", async (req, res) => {
  const sport = String(req.params.sport || "").toLowerCase();
  try {
    if (sport === "f1") return res.json(otherUnavailable("f1", F1_UNAVAILABLE));
    const conf = {
      nba: ["nba-schedule", summarizeNba, "NBA form unavailable — engine cache is empty right now. Nothing invented."],
      tennis: ["atp-tennis-data", summarizeTennis, "Tennis rankings/results unavailable — engine cache is empty right now. Nothing invented."],
      ufc: ["ufc-mma-data", summarizeUfc, "UFC records/fixtures unavailable — engine cache is empty right now. Nothing invented."],
    }[sport];
    if (!conf) return res.status(404).json(otherUnavailable(sport, "Unknown free tool."));
    const entry = await persistentCache.get(conf[0]);
    const out = entry?.data ? conf[1](entry.data) : null;
    if (!out) return res.json(otherUnavailable(sport, conf[2]));
    res.json(out);
  } catch (e) { res.json(otherUnavailable(sport, "Unavailable right now — nothing invented in its place.")); }
});

/* SportyBet code generation PROOF: terms-gated, verified legs only.
   Off (available:false, no code) until provider key + owner terms
   acknowledgement are set in env. Other bookmakers: not proven yet,
   honestly unavailable — copy-slip remains the fallback. */
app.post("/api/slip-builder/generate-code", codeGenLimiter, async (req, res) => {
  const bookmaker = String((req.body || {}).bookmaker || "").toLowerCase();
  if (bookmaker !== "sportybet")
    return res.json({ available: false, error: "Code generation is only in proof for SportyBet. Copy the slip and build it on your bookmaker." });
  try { res.json(await generateSportyBetCode((req.body || {}).legs)); }
  catch { res.json({ available: false, error: "Code generation unavailable right now — copy the slip instead." }); }
});

/* Admin-only data diagnostics: queue/cache health, NO secrets,
   no keys, no payloads — safe to screenshot. */
app.get("/api/admin/data-diagnostics", authenticateToken, requireAdmin, (req, res) => {
  res.json({
    footballData: footballData.diagnostics(),
    cache: persistentCache.diagnostics(),
    supportedCompetitions: SUPPORTED_COMPETITIONS,
  });
});

app.get("/api/top-picks/:sport/:competition", async (req, res) => {
  try { let picks; const { sport, competition } = req.params; if (sport === "football") picks = await getFootballTopPicks(competition); else if (sport === "basketball") picks = await getBasketballTopPicks(competition); else if (sport === "tennis") picks = await getTennisTopPicks(competition); else if (sport === "darts") picks = await getDartsTopPicks(competition); else if (sport === "nfl") picks = await getNFLTopPicks(competition); else if (sport === "mma") picks = await getMmaTopPicks(competition); else if (sport === "nhl") picks = await getNHLTopPicks(competition); else if (sport === "mlb") picks = await getMLBTopPicks(competition); else if (sport === "golf") picks = await getGolfTopPicks(competition); else if (sport === "rugbyunion" || sport === "rugbyleague") picks = await getRugbyTopPicks(competition); else if (sport === "tabletennis") picks = await getTableTennisTopPicks(competition); else picks = []; recordOfficialPicks(sport, competition, picks).catch(() => {}); res.json({ sport, competition, topPicks: picks }); } catch (e) { res.json({ topPicks: [] }); }
});

app.get("/api/elite/:sport/:competition", authenticateToken, requirePro, async (req, res) => {
  try { let picks; const { sport, competition } = req.params; if (sport === "football") picks = await getFootballTopPicks(competition); else if (sport === "basketball") picks = await getBasketballTopPicks(competition); else if (sport === "tennis") picks = await getTennisTopPicks(competition); else if (sport === "darts") picks = await getDartsTopPicks(competition); else if (sport === "nfl") picks = await getNFLTopPicks(competition); else if (sport === "mma") picks = await getMmaTopPicks(competition); else if (sport === "nhl") picks = await getNHLTopPicks(competition); else if (sport === "mlb") picks = await getMLBTopPicks(competition); else if (sport === "golf") picks = await getGolfTopPicks(competition); else if (sport === "rugbyunion" || sport === "rugbyleague") picks = await getRugbyTopPicks(competition); else if (sport === "tabletennis") picks = await getTableTennisTopPicks(competition); else picks = []; res.json({ sport, competition, elitePicks: picks || [] }); } catch (e) { res.json({ elitePicks: [] }); }
});

app.post("/api/accumulator", (req, res) => { try { res.json(calculateAccumulator(req.body.selections || [])); } catch (e) { res.json({ combinedProbability: 0 }); } });
app.post("/api/accumulator/smart", authenticateToken, requirePro, async (req, res) => { try { const markets = req.body.sport === "basketball" ? await getBasketballTopPicks(req.body.competition || "NBA") : req.body.sport === "tennis" ? await getTennisTopPicks(req.body.competition || "ATP") : req.body.sport === "darts" ? await getDartsTopPicks(req.body.competition || "PDC") : req.body.sport === "nfl" ? await getNFLTopPicks(req.body.competition || "NFL") : req.body.sport === "mma" ? await getMmaTopPicks(req.body.competition || "UFC") : req.body.sport === "nhl" ? await getNHLTopPicks(req.body.competition || "NHL") : req.body.sport === "mlb" ? await getMLBTopPicks(req.body.competition || "MLB") : req.body.sport === "golf" ? await getGolfTopPicks(req.body.competition || "PGA") : (req.body.sport === "rugbyunion" || req.body.sport === "rugbyleague") ? await getRugbyTopPicks(req.body.competition || (req.body.sport === "rugbyleague" ? "NRL" : "TOP14")) : req.body.sport === "tabletennis" ? await getTableTennisTopPicks(req.body.competition || "MS") : await getFootballTopPicks(req.body.competition || "PL"); res.json(generateSmartAccumulator(markets || {}, { tier: req.body.riskProfile || "balanced", sport: req.body.sport })); } catch (e) { res.json({ selections: [] }); } });
app.post("/api/accumulator/two-odds", authenticateToken, async (req, res) => { try { const markets = req.body.sport === "basketball" ? await getBasketballTopPicks(req.body.competition || "NBA") : req.body.sport === "tennis" ? await getTennisTopPicks(req.body.competition || "ATP") : req.body.sport === "darts" ? await getDartsTopPicks(req.body.competition || "PDC") : req.body.sport === "nfl" ? await getNFLTopPicks(req.body.competition || "NFL") : req.body.sport === "mma" ? await getMmaTopPicks(req.body.competition || "UFC") : req.body.sport === "nhl" ? await getNHLTopPicks(req.body.competition || "NHL") : req.body.sport === "mlb" ? await getMLBTopPicks(req.body.competition || "MLB") : req.body.sport === "golf" ? await (async () => { const tours = await Promise.all(["PGA", "EUR", "LPGA"].map(c => getGolfTopPicks(c).catch(() => null))); const merged = {}; for (const t of tours) for (const g of Object.keys(t || {})) if (Array.isArray(t[g])) merged[g] = [...(merged[g] || []), ...t[g]]; return merged; })() : (req.body.sport === "rugbyunion" || req.body.sport === "rugbyleague") ? await getRugbyTopPicks(req.body.competition || (req.body.sport === "rugbyleague" ? "NRL" : "TOP14")) : req.body.sport === "tabletennis" ? await (async () => { const draws = await Promise.all(["MS", "WS"].map(c => getTableTennisTopPicks(c).catch(() => null))); const merged = {}; for (const t of draws) for (const g of Object.keys(t || {})) if (Array.isArray(t[g])) merged[g] = [...(merged[g] || []), ...t[g]]; return merged; })()  : await (async () => { const comps = await Promise.all(SUPPORTED_COMPETITIONS.map(c => getFootballTopPicks(c).catch(() => null))); const merged = {}; for (const t of comps) for (const g of Object.keys(t || {})) if (Array.isArray(t[g])) merged[g] = [...(merged[g] || []), ...t[g]]; return merged; })(); res.json(generateTwoOdds(markets || {}, { windowDays: 7 })); } catch (e) { res.json({ selections: [], reason: "Could not load real fixtures." }); } });
/* Public graded record: official picks recorded pre-kickoff,
   graded against real results. Accuracy/ROI/calibration by
   sport and market; ROI at recorded bookmaker odds only. */
app.get("/api/record", async (req, res) => { try { res.json(await publicRecord()); } catch { res.json({ overall: { settled: 0, pending: 0 }, building: true, recent: [], pendingPicks: [] }); } });
app.post("/api/performance/result", authenticateToken, requireAdmin, async (req, res) => { const r = ["win","loss","void"].includes(req.body.result) ? req.body.result : null; if (!r || !req.body.id) return res.status(400).json({ error: "Invalid result" }); res.json({ ok: await pickStore.updateGrade(req.body.id, { result: r, finalScore: "admin graded" }) }); });
app.post("/api/admin/grade", authenticateToken, requireAdmin, async (req, res) => { try { res.json(await gradePending()); } catch { res.json({ error: "Grading failed" }); } });
app.get("/api/performance/summary", async (req, res) => { try { const r = await publicRecord(); const o = r.overall; res.json({ totalPicks: o.picks, settledPicks: o.settled, pendingPicks: o.pending, wins: o.wins, losses: o.losses, winRate: o.accuracy, accuracy: o.accuracy, averageProbability: o.avgProbability, roi: o.roi, roiPicks: o.roiPicks, building: r.building }); } catch { res.json({ totalPicks: 0, settledPicks: 0, pendingPicks: 0, wins: 0, losses: 0, winRate: null, accuracy: null, roi: null, roiPicks: 0, building: true }); } });
app.get("/api/performance/log", authenticateToken, requirePro, async (req, res) => { try { const r = await publicRecord(); res.json([...r.recent.map(p => ({ ...p, status: p.result })), ...r.pendingPicks.map(p => ({ ...p, status: "pending" }))]); } catch { res.json([]); } });

/* ==================================================
   ================= AUTO-POST BOT v3 ================
================================================== */
const BOT_AI_KEY = process.env.OPENROUTER_API_KEY || ""; // OpenRouter endpoint needs OpenRouter key
const BOT_SPORTSDB_KEY = process.env.THESPORTSDB_API_KEY || "123";
const postedMatches = new Set();

async function botGenerateText(prompt, maxTokens = 500) {
  try {
    const response = await axios.post("https://openrouter.ai/api/v1/chat/completions", {
      model: "google/gemini-flash-1.0",
      messages: [{ role: "user", content: prompt }],
      max_tokens: maxTokens,
      temperature: 0.9
    }, { headers: { "Authorization": `Bearer ${BOT_AI_KEY}`, "Content-Type": "application/json" }, timeout: 30000 });
    return response.data?.choices?.[0]?.message?.content || null;
  } catch (e) { console.error("Bot AI error:", e.message); return null; }
}

/* Bot posts ONLY real engine output: Poisson/Elo model picks from
   football-data.org form/H2H. No invented fixtures, no random
   confidence/odds. AI text may only rewrite the model facts given. */
const BOT_COMPETITIONS = [
  { code: "PL", name: "Premier League" }, { code: "PD", name: "La Liga" },
  { code: "SA", name: "Serie A" }, { code: "BL1", name: "Bundesliga" },
  { code: "FL1", name: "Ligue 1" }, // free-tier leagues only; UCL removed (paid data)
];

async function botPostPrediction(matchName, predictionText, sport, league, confidence, odds, matchDate) {
  const key = `${matchName}-${matchDate}`;
  if (postedMatches.has(key)) { console.log(`  Skip duplicate: ${matchName}`); return false; }
  // Dedupe against the database too (survives restarts): same match+date once.
  const { data: existing } = await supabaseAdmin.from("predictions")
    .select("id").eq("match_name", matchName).eq("match_date", matchDate).limit(1);
  if (existing && existing.length) { postedMatches.add(key); return false; }
  postedMatches.add(key);
  try {
    const { error } = await supabaseAdmin.from("predictions").insert([{ sport, league, match_name: matchName, prediction: predictionText, odds, confidence, result: "pending", match_date: matchDate }]);
    if (error) { console.error(`  DB error: ${error.message}`); return false; }
    console.log(`  Posted: ${matchName}`);
    return true;
  } catch (e) { return false; }
}

async function botFridayPreview() {
  console.log("\nBOT: model preview run");
  let posted = 0;
  for (const comp of BOT_COMPETITIONS) {
    if (posted >= 5) break;
    const picks = await getFootballTopPicks(comp.code);
    const candidates = [...(picks.double_chance || []), ...(picks.totals || []), ...(picks.h2h || [])]
      .filter(x => x.probability >= 55 && x.probability <= 92 && x.sampleSize >= 6)
      .sort((a, b) => b.probability - a.probability);
    const seenMatches = new Set();
    for (const pick of candidates) {
      if (posted >= 5) break;
      if (seenMatches.has(pick.matchId)) continue;
      seenMatches.add(pick.matchId);
      const facts = `${pick.homeTeam} vs ${pick.awayTeam} (${comp.name}, ${pick.matchDate}). ` +
        `Model expected goals ${pick.expectedHomeGoals}-${pick.expectedAwayGoals}. ` +
        `Best angle: ${pick.market} at ${pick.probability}% model probability ` +
        `(fair odds ${pick.fairOdds}${pick.oddsSource === "bookmaker" ? `, best bookmaker price ${pick.odds}, value ${pick.value}` : ""}). ` +
        `Form: ${pick.homeTeam} ${pick.homeForm}, ${pick.awayTeam} ${pick.awayForm}. ` +
        `Head-to-head meetings in sample: ${pick.h2h.meetings}. Based on ${pick.sampleSize} recent results.`;
      const prompt = `Rewrite ONLY these model facts into a 250-350 word match preview. Do not invent scores, injuries, lineups, form or odds beyond the facts. No guaranteed-win language. Facts: ${facts}`;
      const text = await botGenerateText(prompt, 700);
      const body = text || facts;
      const ok = await botPostPrediction(`${pick.homeTeam} vs ${pick.awayTeam}`,
        `${body}\n\nModel pick: ${pick.market} (${pick.probability}%, fair odds ${pick.fairOdds})`,
        "Football", comp.name, pick.confidenceScore, pick.odds,
        String(pick.matchDate || "").split("T")[0]);
      if (ok) posted++;
      await new Promise(r => setTimeout(r, 2000));
    }
  }
  console.log(`BOT done, posted ${posted} (0 means no real data/picks - nothing invented)`);
}

app.get("/api/bot/test-ai", authenticateToken, requireAdmin, triggerLimiter, async (req, res) => {
  try {
    const response = await axios.post("https://openrouter.ai/api/v1/chat/completions", {
      model: "google/gemini-flash-1.0",
      messages: [{ role: "user", content: "Say 'AI working perfectly' in one sentence." }],
      max_tokens: 50
    }, { headers: { "Authorization": `Bearer ${BOT_AI_KEY}`, "Content-Type": "application/json" }, timeout: 30000 });
    res.json({ success: true, ai_response: response.data?.choices?.[0]?.message?.content || "No response" });
  } catch (e) { res.json({ success: false, error: e.message, details: e.response?.data }); }
});

app.get("/api/bot/run-now", authenticateToken, requireAdmin, triggerLimiter, async (req, res) => {
  res.json({ message: "Bot running..." });
  // ADDED: catch to prevent background crash
  botFridayPreview().catch(err => console.error("Bot manual run failed:", err));
});

setInterval(() => { const today = new Date().toLocaleString("en-US", { weekday: "long", timeZone: "UTC" }); if (["Monday","Wednesday","Friday"].includes(today)) botFridayPreview().catch(err => console.error("Bot scheduled run failed:", err)); }, 6 * 60 * 60 * 1000);

console.log("✅ Bot v3 Active");

/* ==================================================
   ================= TELEGRAM CONFIGURATION ==========
================================================== */
const TELEGRAM_BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN || ""; // env only: rotate the leaked token
const TELEGRAM_CHAT_ID = process.env.TELEGRAM_CHAT_ID || "";
const TELEGRAM_WEBHOOK_SECRET = process.env.TELEGRAM_WEBHOOK_SECRET || "";
const SPORT_COMPETITION_MAP = {
  'PL': { sport: 'football', competition: 'PL', name: 'Premier League', emoji: '⚽' },
  'UCL': { sport: 'football', competition: 'UCL', name: 'Champions League', emoji: '🏆' },
  'NFL': { sport: 'nfl', competition: 'NFL', name: 'NFL', emoji: '🏈' },
  'NBA': { sport: 'basketball', competition: 'NBA', name: 'NBA', emoji: '🏀' },
};

async function sendTelegramMessage(text, keyboard = null) {
  if (!TELEGRAM_BOT_TOKEN || !TELEGRAM_CHAT_ID) return;
  const payload = { chat_id: TELEGRAM_CHAT_ID, text: text, parse_mode: "Markdown" };
  if (keyboard) payload.reply_markup = keyboard;
  try { await axios.post(`https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMessage`, payload); } catch (e) {}
}

async function getPicksForSport(sportKey, isElite = false) {
  const config = SPORT_COMPETITION_MAP[sportKey];
  if (!config) return null;  try {
    let picks;
    if (config.sport === 'football') picks = await getFootballTopPicks(config.competition);
    else if (config.sport === 'basketball') picks = await getBasketballTopPicks(config.competition);
    else if (config.sport === 'nfl') picks = await getNFLTopPicks(config.competition);
    else return null;
    return { config, picks };
  } catch (error) { return null; }
}

function formatPicksMessage(config, picks, limit = 5, isElite = false) {
  const pickArray = picks.h2h || picks.winner || [];
  let filteredPicks = pickArray;
  if (isElite) filteredPicks = pickArray.filter(p => (parseFloat(p.adjustedProbability) || 0) >= 50);
  const top = filteredPicks.slice(0, limit);
  if (top.length === 0) return null;
  let message = `*${config.emoji} ${config.name} - Top Picks*\n_${new Date().toLocaleDateString()}_\n\n`;
  top.forEach((p, i) => {
    message += `${i+1}. *${p.market}*\n   📊 ${p.adjustedProbability}% confidence\n`;
    if (p.odds) message += `   💰 Odds: ${p.odds}\n`;
    message += `\n`;
  });
  message += `_🤖 AI-powered by ProPredict_`;
  return message;
}

async function isPaidSubscriber(telegramId) {
  if (!telegramId) return false;
  try {
    const result = await pool.query("SELECT role, subscription_status, subscription_end_date FROM users WHERE telegram_id = $1", [String(telegramId)]);
    return result.rows.length > 0 && isProActive(result.rows[0]);
  } catch (e) { return false; }
}

app.post("/api/telegram/link", authenticateToken, referralLimiter, async (req, res) => {
  try { await pool.query("UPDATE users SET telegram_id = $1 WHERE id = $2", [req.body.telegramId, req.user.id]); res.json({ success: true }); } catch (e) { res.status(500).json({ error: "Failed" }); }
});

app.post("/telegram-webhook", async (req, res) => {
  if (!TELEGRAM_WEBHOOK_SECRET || !timingSafeEqualStr(String(req.headers["x-telegram-bot-api-secret-token"] || ""), TELEGRAM_WEBHOOK_SECRET)) return res.sendStatus(401);
  try {
    const body = req.body;
    const telegramUserId = body.callback_query?.from?.id || body.message?.from?.id;
    const chatId = body.callback_query?.message?.chat?.id || body.message?.chat?.id;
    if (String(chatId) !== String(TELEGRAM_CHAT_ID)) return res.sendStatus(200);
    const text = (body.message?.text || "").toUpperCase().trim();
    if (text === "/START") {
      const keyboard = { inline_keyboard: [[{ text: "📊 View Today's Picks", callback_data: "menu_sports" }]] };
      await sendTelegramMessage("*🏆 Welcome to ProPredict Bot!*\n\nCommands:\n/picks PL - Premier League\n/help - All commands", keyboard);
    } else if (text.startsWith("/PICKS")) {
      const sportKey = text.split(" ")[1] || "PL";      const result = await getPicksForSport(sportKey, false);
      if (result) { const msg = formatPicksMessage(result.config, result.picks); if (msg) await sendTelegramMessage(msg); }
      else await sendTelegramMessage("❌ No picks available.");
    } else if (text === "/HELP") {
      await sendTelegramMessage("*Commands:*\n/picks PL - Premier League\n/picks NFL - NFL\n/picks NBA - Basketball");
    }
    return res.sendStatus(200);
  } catch (error) { return res.sendStatus(200); }
});

/* ==================================================
   ================= PAYSTACK ROUTES =================
================================================== */
app.post("/api/paystack/initialize-subscription", authenticateToken, paymentLimiter, async (req, res) => {
  try {
    const { tier, interval } = req.body;

    const PLAN_MAP = {
      weekly:    PAYSTACK_PREDICT_WEEKLY    || PAYSTACK_PRO_MONTHLY_PLAN,
      monthly:   PAYSTACK_PREDICT_MONTHLY   || PAYSTACK_PRO_MONTHLY_PLAN,
      quarterly: PAYSTACK_PREDICT_QUARTERLY || PAYSTACK_PRO_YEARLY_PLAN,
      yearly:    PAYSTACK_PREDICT_YEARLY    || PAYSTACK_PRO_YEARLY_PLAN,
    };
    let selectedPlan = PLAN_MAP[String(interval || tier || "monthly").toLowerCase()] || PAYSTACK_PRO_MONTHLY_PLAN;
    if (tier === "vvip") {
      selectedPlan = interval === "yearly"
        ? (PAYSTACK_VVIP_YEARLY_PLAN || PAYSTACK_VVIP_MONTHLY_PLAN)
        : PAYSTACK_VVIP_MONTHLY_PLAN;
    }

    if (!PAYSTACK_SECRET_KEY) {
      console.error("[payments] PAYSTACK_SECRET_KEY is not set in the environment");
      return res.status(500).json({ error: "Payment gateway not configured. Contact support." });
    }
    if (!selectedPlan) {
      console.error("[payments] No Paystack plan code configured for tier=" + tier + " interval=" + interval);
      return res.status(500).json({ error: "No payment plan configured for the " + (interval || tier) + " tier. Contact support." });
    }

    const userResult = await pool.query("SELECT * FROM users WHERE id = $1", [req.user.id]);
    const user = userResult.rows[0];
    let customerCode = user.paystack_customer_code;
    if (!customerCode) {
      const resp = await axios.post("https://api.paystack.co/customer", { email: user.email, first_name: user.email.split("@")[0] }, { headers: { Authorization: `Bearer ${PAYSTACK_SECRET_KEY}` } });
      customerCode = resp.data.data.customer_code;
      await pool.query("UPDATE users SET paystack_customer_code = $1 WHERE id = $2", [customerCode, user.id]);
    }
    const reference = `sub_${uuidv4()}`;
    const subResp = await axios.post("https://api.paystack.co/transaction/initialize", { email: user.email, plan: selectedPlan, reference, metadata: { userId: user.id, tier, interval } }, { headers: { Authorization: `Bearer ${PAYSTACK_SECRET_KEY}` } });
    if (!subResp.data?.status || !subResp.data.data?.authorization_url) {      console.error("[payments] Paystack rejected initialization:", JSON.stringify(subResp.data));
      return res.status(502).json({ error: "Paystack rejected this payment: " + (subResp.data?.message || "unknown error") });
    }
    res.json({ authorization_url: subResp.data.data.authorization_url, reference });
  } catch (e) {
    console.error("[payments] initialize-subscription failed:", e.response?.data?.message || e.message);
    res.status(500).json({ error: "Payment initialization failed: " + (e.response?.data?.message || e.message) });
  }
});

async function activatePaystackPayment({ reference, userId, tier, interval, amount, currency, customerCode }) {
  const role = tier === "vvip" ? "vvip" : "pro";
  const days = subscriptionDays(interval);
  const ledger = await pool.query(
    `INSERT INTO paystack_references (reference, user_id, tier, interval, amount, currency)
     VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (reference) DO NOTHING RETURNING reference`,
    [reference, userId, tier || null, interval || null, amount || null, currency || null]);
  if (ledger.rows.length === 0) {
    const existing = await pool.query("SELECT user_id FROM paystack_references WHERE reference = $1", [reference]);
    return { alreadyProcessed: true, ownerMatches: existing.rows[0] && String(existing.rows[0].user_id) === String(userId), role };
  }
  await pool.query(
    `UPDATE users SET role = CASE WHEN role = 'admin' THEN 'admin' ELSE $1 END,
       subscription_status = 'active',
       subscription_end_date = GREATEST(COALESCE(subscription_end_date, NOW()), NOW()) + ($2 || ' days')::interval,
       paystack_customer_code = COALESCE($3, paystack_customer_code)
     WHERE id = $4`, [role, String(days), customerCode || null, userId]);
  return { alreadyProcessed: false, ownerMatches: true, role };
}

app.get("/api/paystack/verify/:reference", authenticateToken, paymentLimiter, async (req, res) => {
  try {
    if (!PAYSTACK_SECRET_KEY) return res.status(503).json({ error: "Payment gateway not configured" });
    const reference = String(req.params.reference || "");
    const resp = await axios.get(`https://api.paystack.co/transaction/verify/${encodeURIComponent(reference)}`, { headers: { Authorization: `Bearer ${PAYSTACK_SECRET_KEY}` } });
    const data = resp.data?.data || {};
    if (data.status !== "success") return res.status(400).json({ error: "Payment not successful" });
    if (String(data.reference || "") !== reference) return res.status(400).json({ error: "Reference mismatch" });
    const meta = data.metadata || {};
    if (!meta.userId || String(meta.userId) !== String(req.user.id)) return res.status(403).json({ error: "Payment does not belong to this account" });
    const result = await activatePaystackPayment({
      reference, userId: req.user.id, tier: meta.tier, interval: meta.interval,
      amount: data.amount ? data.amount / 100 : null, currency: data.currency,
      customerCode: data.customer?.customer_code });
    if (result.alreadyProcessed && !result.ownerMatches) return res.status(403).json({ error: "Payment already used" });
    res.json({ message: "Activated", role: result.role, alreadyProcessed: result.alreadyProcessed });
  } catch (e) { res.status(500).json({ error: "Failed" }); }
});

app.post("/api/paystack/webhook", async (req, res) => {
  try {
    if (!PAYSTACK_SECRET_KEY) return res.sendStatus(503);
    if (!verifyPaystackSignature(req.body, req.headers["x-paystack-signature"], PAYSTACK_SECRET_KEY)) return res.sendStatus(401);
    const event = JSON.parse(req.body.toString());
    if (event.event === "charge.success") {
      const data = event.data || {};
      const meta = data.metadata || {};
      if (data.reference && meta.userId) {
        await activatePaystackPayment({
          reference: String(data.reference), userId: String(meta.userId), tier: meta.tier,
          interval: meta.interval, amount: data.amount ? data.amount / 100 : null,
          currency: data.currency, customerCode: data.customer?.customer_code });
      }
    } else if (event.event === "subscription.disable") {
      const customerCode = event.data.customer?.customer_code;
      if (customerCode) await pool.query("UPDATE users SET role = CASE WHEN role = 'admin' THEN 'admin' ELSE 'free' END, subscription_status = 'inactive' WHERE paystack_customer_code = $1", [customerCode]);
    }
    res.sendStatus(200);
  } catch (e) { res.sendStatus(200); }
});

/* ==================================================
   ================= SUPABASE ROUTES =================
================================================== */
app.get("/api/supabase/predictions", async (req, res) => {
  try { const { data, error } = await supabase.from("predictions").select("*").order("created_at", { ascending: false }); if (error) return res.json({ predictions: [] }); res.json({ predictions: data }); } catch (e) { res.json({ predictions: [] }); }
});
app.get("/api/supabase/subscriptions/:userId", authenticateToken, async (req, res) => {
  try {
    if (String(req.params.userId) !== String(req.user.id)) {
      const dbUser = await loadDbUser(req);
      if (!dbUser || dbUser.role !== "admin") return res.status(403).json({ error: "Forbidden" });
    }
    const { data } = await supabaseAdmin.from("subscriptions").select("*").eq("user_id", req.params.userId);
    res.json({ subscriptions: data || [] });
  } catch (e) { res.json({ subscriptions: [] }); }
});
app.post("/api/supabase/user-predictions", authenticateToken, async (req, res) => {
  try { await supabase.from("user_predictions").insert([{ user_id: req.user.id, prediction_id: req.body.prediction_id }]); res.json({ success: true }); } catch (e) { res.status(500).json({ error: "Failed" }); }
});

/* ==================================================
   ====== MULTI-CURRENCY MANUAL PAYMENT ROUTES ========================================================= */
app.post("/api/get-payment-details", authenticateToken, paymentLimiter, async (req, res) => {
  try {
    const { currency, plan, amount } = req.body;
    const supportEmail = process.env.MANUAL_PAYMENT_EMAIL || "propredict.support@gmail.com";
    let details = { currency, plan, amount, supportEmail };

    if (currency === "USD") {
      if (!process.env.GREY_USD_ACCOUNT_NUMBER || !process.env.GREY_USD_ACCOUNT_NAME || !process.env.GREY_USD_BANK_NAME) {
        console.error("[payments] USD details not configured: need GREY_USD_BANK_NAME, GREY_USD_ACCOUNT_NAME, GREY_USD_ACCOUNT_NUMBER, GREY_USD_ROUTING");
        return res.status(503).json({ error: "USD payment details are not configured yet. Please contact " + supportEmail });
      }
      details = { ...details,
        bankName: process.env.GREY_USD_BANK_NAME,
        accountName: process.env.GREY_USD_ACCOUNT_NAME,
        accountNumber: process.env.GREY_USD_ACCOUNT_NUMBER,
        routing: process.env.GREY_USD_ROUTING,
        instructions: "Send the exact amount to the account above, then paste your transaction reference below. Verified within 24 hours.",
      };
    } else if (currency === "GBP") {
      if (!process.env.GREY_GBP_ACCOUNT_NUMBER || !process.env.GREY_GBP_ACCOUNT_NAME || !process.env.GREY_GBP_BANK_NAME) {
        console.error("[payments] GBP details not configured: need GREY_GBP_BANK_NAME, GREY_GBP_ACCOUNT_NAME, GREY_GBP_ACCOUNT_NUMBER, GREY_GBP_SORT_CODE, GREY_GBP_IBAN, GREY_GBP_SWIFT");
        return res.status(503).json({ error: "GBP payment details are not configured yet. Please contact " + supportEmail });
      }
      details = { ...details,
        bankName: process.env.GREY_GBP_BANK_NAME,
        accountName: process.env.GREY_GBP_ACCOUNT_NAME,
        accountNumber: process.env.GREY_GBP_ACCOUNT_NUMBER,
        sortCode: process.env.GREY_GBP_SORT_CODE,
        iban: process.env.GREY_GBP_IBAN,
        swift: process.env.GREY_GBP_SWIFT,
        instructions: "Send the exact amount via Faster Payments or wire, then paste your transaction reference below. Verified within 24 hours.",
      };
    } else if (currency === "USDT" || currency === "USDC") {
      const cryptoAddress = currency === "USDC"
        ? (process.env.GREY_USDC_ADDRESS || process.env.GREY_CRYPTO_ADDRESS)
        : (process.env.GREY_USDT_ADDRESS || process.env.GREY_CRYPTO_ADDRESS);
      if (!cryptoAddress) {
        console.error("[payments] crypto details not configured: need GREY_USDT_ADDRESS (TRC20) and GREY_USDC_ADDRESS (SOLANA)");
        return res.status(503).json({ error: (currency + " payment details are not configured yet. Please contact " + supportEmail) });
      }
      const rawNets = currency === "USDC"
        ? (process.env.GREY_CRYPTO_USDC_NETWORKS || "SOLANA")
        : (process.env.GREY_CRYPTO_USDT_NETWORKS || "TRC20");
      details = { ...details,
        address: cryptoAddress,
        networks: rawNets.split(",").map(s => s.trim()).filter(Boolean),
        instructions: "Send the exact amount on a listed network, then paste your transaction hash below. Verified within 24 hours.",
      };
    } else {      details = { ...details, instructions: "This currency is not currently supported for manual payment. Contact support." };
    }

    console.log("[payments] details served:", currency, "plan:", plan, "amount:", amount);
    res.json({ success: true, paymentDetails: details });
  } catch (e) {
    console.error("[payments] get-payment-details failed:", e.message);
    res.status(500).json({ error: "Failed to load payment details: " + e.message });
  }
});

app.post("/api/submit-manual-payment", authenticateToken, paymentLimiter, async (req, res) => {
  try {
    await supabaseAdmin.from("manual_payments").insert([{ user_id: req.user.id, user_email: req.user.email, currency: req.body.currency, plan: req.body.plan, amount: req.body.amount, status: "pending", created_at: new Date().toISOString() }]);
    res.json({ success: true, message: "Payment proof submitted!" });
  } catch (e) { res.status(500).json({ error: "Failed" }); }
});

app.get("/api/admin/manual-payments", authenticateToken, requireAdmin, async (req, res) => {
  try { const { data } = await supabaseAdmin.from("manual_payments").select("*").order("created_at", { ascending: false }); res.json({ payments: data || [] }); } catch (e) { res.status(500).json({ error: "Failed" }); }
});

app.post("/api/admin/manual-payments/:paymentId/status", authenticateToken, requireAdmin, async (req, res) => {
  try {
    const { status } = req.body;
    if (!["approved","rejected","pending"].includes(status)) return res.status(400).json({ error: "Invalid status" });
    await supabaseAdmin.from("manual_payments").update({ status, reviewed_at: new Date().toISOString() }).eq("id", req.params.paymentId);
    if (status === "approved") {
      const { data } = await supabaseAdmin.from("manual_payments").select("user_id, plan").eq("id", req.params.paymentId).single();
      if (data) {
        const days = data.plan?.includes("yearly") ? 365 : data.plan?.includes("quarterly") ? 90 : data.plan?.includes("monthly") ? 30 : 7;
        const expiry = new Date(); expiry.setDate(expiry.getDate() + days);
        await pool.query("UPDATE users SET role = 'pro', subscription_status = 'active', subscription_end_date = $1 WHERE id = $2", [expiry, data.user_id]);
      }
    }
    res.json({ success: true });
  } catch (e) { res.status(500).json({ error: "Failed" }); }
});

/* ==================================================
   ================= NEWS SYSTEM =====================
================================================== */
const {
  getArticles,
  loadArticles,
  getArticle,
  incrementViews,
  deleteArticle,
  getRecentArticles,
  getActiveLeagues,
  loadMeta} = require("./services/newsStorage");
const { generateNews, startScheduler } = require("./services/newsScheduler");
const { LEAGUES } = require("./services/newsDataService");

/* ==================================================
   ================= SEO / TRACTION ==================
================================================== */
const SITE_URL = process.env.SITE_URL || `https://propredict-app.onrender.com`;

function xmlEscape(s) {
  return String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

app.get('/sitemap.xml', async (req, res) => {
  try {
    const staticPages = ['', '/news.html', '/about.html', '/contact.html', '/faq.html', '/pricing.html'];
    const articles = await loadArticles();
    const urls = [
      ...staticPages.map(u => `  <url><loc>${xmlEscape(SITE_URL + u)}</loc><changefreq>${u === '' ? 'daily' : 'weekly'}</changefreq><priority>${u === '' ? '1.0' : '0.7'}</priority></url>`),
      ...articles.map(a => `  <url><loc>${xmlEscape(`${SITE_URL}/article/${encodeURIComponent(a.slug)}`)}</loc><lastmod>${xmlEscape((a.generatedAt || new Date().toISOString()).substring(0, 10))}</lastmod><changefreq>monthly</changefreq><priority>0.8</priority></url>`)
    ].join('\n');
    res.type('application/xml').send(`<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls}\n</urlset>`);
  } catch (e) { res.status(500).end(); }
});

app.get('/robots.txt', (req, res) => {
  res.type('text/plain').send(
    `User-agent: *\nAllow: /\nDisallow: /admin\nDisallow: /api/\n\nSitemap: ${SITE_URL}/sitemap.xml\n`
  );
});

app.get('/feed.xml', async (req, res) => {
  try {
    const articles = (await loadArticles()).slice(0, 30);
    const items = articles.map(a => `  <item>
    <title>${xmlEscape(a.title)}</title>
    <link>${xmlEscape(`${SITE_URL}/article/${encodeURIComponent(a.slug)}`)}</link>
    <guid isPermaLink="true">${xmlEscape(`${SITE_URL}/article/${encodeURIComponent(a.slug)}`)}</guid>
    <pubDate>${new Date(a.generatedAt || Date.now()).toUTCString()}</pubDate>
    <description>${xmlEscape(a.summary || '')}</description>
    <category>${xmlEscape(a.category || 'Football')}</category>
  </item>`).join('\n');
    res.type('application/xml').send(`<?xml version="1.0" encoding="UTF-8"?>\n<rss version="2.0"><channel>
  <title>ProPredict News Desk</title>
  <link>${SITE_URL}/news.html</link>
  <description>Previews before matches and result reports 30-50 minutes after full time across 10 football competitions plus cache-backed NBA, tennis, UFC, NFL, NHL, MLB and darts. Every card names its source.</description>
  <language>en</language>
${items}
</channel></rss>`);
  } catch (e) { res.status(500).end(); }});

app.get("/news", async (req, res) => {
  try {
    const { page, limit, league, category, search, sport } = req.query;
    const result = await getArticles({
      page: parseInt(page) || 1,
      limit: Math.min(parseInt(limit) || 20, 50),
      league,
      category,
      search,
      sport
    });
    res.json(result);
  } catch (err) {
    console.error("News list error:", err);
    res.status(500).json({ error: "Failed to load articles" });
  }
});

app.get("/news/recent", async (req, res) => {
  try {
    const count = Math.min(parseInt(req.query.count) || 6, 20);
    const articles = await getRecentArticles(count);
    res.json({ articles });
  } catch (err) {
    res.status(500).json({ error: "Failed to load recent articles" });
  }
});

app.get("/news/leagues", async (req, res) => {
  try {
    const leagues = await getActiveLeagues();
    res.json({ leagues });
  } catch (err) {
    res.status(500).json({ error: "Failed to load leagues" });
  }
});

app.get("/news/available-leagues", async (req, res) => {
  res.json({ leagues: LEAGUES.map(l => ({ id: l.id, name: l.name, country: l.country, flag: l.flag, priority: l.priority })) });
});

app.get("/news/meta", async (req, res) => {
  try {
    const meta = await loadMeta();
    res.json({
      ...meta,
      schedulerActive: !!(process.env.FOOTBALL_DATA_KEY && process.env.OPENROUTER_API_KEY),
      supportedLeagues: LEAGUES.length,
      supportedLeaguesList: LEAGUES.map(l => l.name),
      supportedSports: ['football','basketball','tennis','mma','nfl','nhl','mlb','darts'],
      otherSportsSource: 'existing engine cache only; unavailable when cache empty',
      resultTiming: '30-50 minutes after estimated full time, final statistics checked'
    });
  } catch (err) {
    res.status(500).json({ error: "Failed to load news metadata" });
  }
});

app.get("/news/:slug", async (req, res) => {
  try {
    const article = await getArticle(req.params.slug);
    if (!article) return res.status(404).json({ error: "Article not found" });
    const views = await incrementViews(req.params.slug);
    res.json({ ...article, views });
  } catch (err) {
    res.status(500).json({ error: "Failed to load article" });  }
});

app.post("/news/generate", authenticateToken, requireAdmin, triggerLimiter, async (req, res) => {
  try {
    if (!process.env.FOOTBALL_DATA_KEY || !process.env.OPENROUTER_API_KEY) {
      return res.status(503).json({ error: "News API keys not configured. Set FOOTBALL_DATA_KEY and OPENROUTER_API_KEY in .env" });
    }
    const result = await generateNews({ manual: true });
    res.json(result);
  } catch (err) {
    console.error("Manual news gen error:", err);
    res.status(500).json({ error: "News generation failed", details: err.message });
  }
});

/* ================= SEO: robots, sitemap, crawlable articles ================= */

app.get("/robots.txt", (req, res) => {
  res.type("text/plain").send(
`User-agent: *
Allow: /
Disallow: /admin
Disallow: /direct-admin
Disallow: /api/
Disallow: /auth/
Sitemap: https://propredict-app.onrender.com/sitemap.xml
`);
});

app.get("/sitemap.xml", async (req, res) => {
  try {
    const BASE = "https://propredict-app.onrender.com";
    const staticPages = [
      "", "/news.html", "/tips", "/pricing", "/about", "/contact",
      "/faq", "/affiliates", "/careers",
      "/privacy", "/terms", "/disclaimer", "/no-guarantee",
      "/cookie-policy", "/accessibility"
    ];
    let urls = staticPages.map(p =>
      `  <url><loc>${BASE}${p}</loc><changefreq>daily</changefreq><priority>${p === "" ? "1.0" : "0.7"}</priority></url>`);
    try {
      const result = await getArticles({ page: 1, limit: 50 });
      for (const a of (result.articles || [])) {
        const last = a.date ? new Date(a.date).toISOString().slice(0, 10) : "";
        urls.push(`  <url><loc>${BASE}/article/${encodeURIComponent(a.slug)}</loc><lastmod>${last}</lastmod><changefreq>weekly</changefreq><priority>0.8</priority></url>`);
      }
    } catch (e) {
      console.error("Sitemap article fetch failed:", e.message);
    }
    res.type("application/xml").send(`<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls.join("\n")}\n</urlset>`);
  } catch (err) {
    res.status(500).type("application/xml").send('<?xml version="1.0"?><urlset/>');
  }
});

// Crawlable article pages: same SPA the users see, but with REAL title,
// description and Open Graph tags injected server-side (crawlers don't run JS).
app.get("/article/:slug", async (req, res) => {
  try {
    const article = await getArticle(req.params.slug);
    if (!article) return res.status(404).sendFile(path.join(__dirname, "public", "404.html"));
    const htmlPath = path.join(__dirname, "public", "news-article.html");
    let html = await fsp.readFile(htmlPath, "utf8");
    const BASE = "https://propredict-app.onrender.com";
    const title = `${article.title} | ProPredict`;
    const desc = (article.summary || article.title).slice(0, 155);
    const image = article.coverImage || `${BASE}/og-image.png`;
    const url = `${BASE}/article/${encodeURIComponent(article.slug)}`;
    const meta =
`  <title>${title.replace(/</g, "&lt;")}</title>
  <meta name="description" content="${desc.replace(/</g, "&lt;").replace(/"/g, "&quot;")}">
  <link rel="canonical" href="${url}">
  <meta property="og:type" content="article">
  <meta property="og:title" content="${title.replace(/</g, "&lt;")}">
  <meta property="og:description" content="${desc.replace(/</g, "&lt;").replace(/"/g, "&quot;")}">
  <meta property="og:image" content="${image}">
  <meta property="og:url" content="${url}">
  <meta name="twitter:card" content="summary_large_image">`;
    html = html.replace(/  <title>[\s\S]*?<\/title>/, meta);
    res.send(html);
  } catch (err) {
    console.error("Article page error:", err);
    res.status(500).sendFile(path.join(__dirname, "public", "404.html"));
  }
});

// Custom 404: branded page for browser requests, JSON for API calls.
app.use((req, res) => {
  if (req.accepts("html")) {
    res.status(404).sendFile(path.join(__dirname, "public", "404.html"));
  } else {
    res.status(404).json({ error: "Not found" });
  }
});

/* ==================================================
   ================= SERVER START ====================
================================================== */

// NEWS CATCH-UP: Render free tier sleeps the server after ~15 idle minutes,
// so node-cron windows (Mon/Wed/Fri/Sun) get missed while asleep. Whenever
// the server WAKES, if the newest article is stale (>20h), generate the
// missed content immediately — the reader never notices the nap.
let lastCatchUpDay = "";
async function catchUpNews(reason) {
  try {
    const today = new Date().toISOString().slice(0, 10);
    if (lastCatchUpDay === today) return; // one catch-up per day, no doubles
    const result = await getArticles({ page: 1, limit: 1 });
    const newest = result && result.articles && result.articles[0];
    const lastDate = newest ? new Date(newest.generatedAt || newest.date || newest.created_at || 0).getTime() : 0;
    const hoursSince = (Date.now() - lastDate) / 3600000;
    if (hoursSince > 20) {
      lastCatchUpDay = today;
      console.log(`[news] catch-up (${reason}): newest article is ${Math.round(hoursSince)}h old — generating missed news`);
      await generateNews({ manual: true });
      console.log("[news] catch-up complete");
    }
  } catch (e) {
    console.error("[news] catch-up failed:", e.message);
  }
}

initializeAuthTables().then(() => {
  app.listen(PORT, () => {
    console.log(`ProPredict Server running on port ${PORT}`);
    startScheduler();
    // Freemium preload: warm top-5 picks cache sequentially through
    // the shared queue so first visitors never wait on the API.
    if (process.env.PRELOAD_FOOTBALL !== "0") {
      const preload = () => preloadFootballPicks()
        .then(r => console.log("[preload] football picks:", JSON.stringify(r)))
        .catch(e => console.error("[preload] failed:", e.message));
      setTimeout(preload, 20000);
      setInterval(preload, 6 * 60 * 60 * 1000);
    }
    // Grading sweep: record official picks pre-kickoff + grade
    // pending picks from cached real results (no extra API calls).
    if (process.env.GRADING_SWEEP !== "0") {
      const getPicks = (sport, comp) => sport === "football" ? getFootballTopPicks(comp)
        : sport === "basketball" ? getBasketballTopPicks(comp)
        : sport === "tennis" ? getTennisTopPicks(comp)
        : sport === "nfl" ? getNFLTopPicks(comp)
        : sport === "mma" ? getMmaTopPicks(comp)
        : sport === "nhl" ? getNHLTopPicks(comp)
        : sport === "mlb" ? getMLBTopPicks(comp)
        : sport === "golf" ? getGolfTopPicks(comp)
        : (sport === "rugbyunion" || sport === "rugbyleague") ? getRugbyTopPicks(comp)
        : sport === "tabletennis" ? getTableTennisTopPicks(comp) : getDartsTopPicks(comp);
      const sweep = () => gradingSweep(getPicks)
        .then(r => console.log("[grading]", JSON.stringify(r)))
        .catch(e => console.error("[grading] failed:", e.message));
      setTimeout(sweep, 45000);
      setInterval(sweep, 6 * 60 * 60 * 1000);
    }
    // Catch up on wake + re-check every 30 min while awake
    setTimeout(() => catchUpNews("boot"), 15000);
    setInterval(() => catchUpNews("interval"), 30 * 60 * 1000);
  });
});
