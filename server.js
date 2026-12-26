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
const { getFootballOddsTopPicks } = require("./engines/footballOddsEngine");
const { getBasketballTopPicks } = require("./engines/basketballEngine");
const { getNFLTopPicks } = require("./engines/nflEngine");
const { getNHLTopPicks } = require("./engines/nhlEngine");
const { getRugbyLeagueTopPicks } = require("./engines/rugbyLeagueEngine");
const { getRugbyUnionTopPicks } = require("./engines/rugbyUnionEngine");
const { getMLBTopPicks } = require("./engines/mlbEngine");
const { getTennisTopPicks } = require("./engines/tennisEngine");
const { getDartsTopPicks } = require("./engines/dartsEngine");
const { getTableTennisTopPicks } = require("./engines/tableTennisEngine");
const { calculateAccumulator, generateSmartAccumulator } = require("./services/accumulatorEngine");
const {
  recordPick,
  updatePickResult,
  getPerformanceSummary,
  getPerformanceLog
} = require("./services/performanceEngine");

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
app.use(express.static(path.join(__dirname, "public"), { setHeaders: (res, path) => { res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private'); res.setHeader('Pragma', 'no-cache'); res.setHeader('Expires', '0'); res.setHeader('X-Content-Type-Options', 'nosniff'); } }));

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

function generatePlaceholderTeams(sport, competition, count = 20) {
  const teams = []; const sportNames = { football: ['United', 'City', 'Athletic', 'Rovers', 'Town', 'County', 'Wanderers', 'Rangers', 'FC', 'Sporting', 'Dynamo', 'Real'], basketball: ['Lakers', 'Warriors', 'Celtics', 'Bulls', 'Heat', 'Suns', 'Bucks', 'Nuggets', 'Mavericks', 'Raptors', 'Knicks', 'Nets'], nfl: ['Chiefs', 'Eagles', '49ers', 'Cowboys', 'Packers', 'Bills', 'Ravens', 'Bengals', 'Dolphins', 'Steelers', 'Vikings', 'Lions'], nhl: ['Maple Leafs', 'Canadiens', 'Bruins', 'Rangers', 'Blackhawks', 'Penguins', 'Oilers', 'Avalanche', 'Lightning', 'Golden Knights'], mlb: ['Yankees', 'Dodgers', 'Red Sox', 'Cubs', 'Astros', 'Braves', 'Mets', 'Cardinals', 'Giants', 'Phillies', 'Padres', 'Blue Jays'], tennis: ['Djokovic', 'Alcaraz', 'Sinner', 'Medvedev', 'Swiatek', 'Sabalenka', 'Gauff', 'Osaka'], rugbyleague: ['Warriors', 'Broncos', 'Raiders', 'Storm', 'Roosters'], rugbyunion: ['Crusaders', 'Blues', 'Chiefs', 'Hurricanes', 'Highlanders'], darts: ['Van Gerwen', 'Price', 'Wright', 'Smith', 'Humphries'], tabletennis: ['Ma Long', 'Fan Zhendong', 'Wang Chuqin', 'Harimoto'] };
  const prefixes = sport === 'nfl' ? ['New', 'Los', 'San', 'Kansas', 'Green', 'Tampa'] : ['North', 'South', 'East', 'West', 'Central', 'Metro', 'Royal', 'Athletic', 'Sporting', 'FC'];
  const names = sportNames[sport] || ['Team'];
  for (let i = 1; i <= count; i++) { if (sport === 'tennis' || sport === 'darts' || sport === 'tabletennis') { teams.push({ id: `${sport}-${i}`, name: names[i % names.length] }); } else { teams.push({ id: `${sport}-${competition}-${i}`, name: `${prefixes[i % prefixes.length]} ${names[i % names.length]}` }); } }
  return teams;
}

app.get("/api/basketball/teams/:competition", async (req, res) => { try { if (process.env.API_SPORTS_KEY) { const response = await safeRequest({ method: "GET", url: "https://v1.basketball.api-sports.io/teams", headers: { "x-apisports-key": process.env.API_SPORTS_KEY }, params: { league: req.params.competition, season: "2024-2025" } }); if (response?.response) return res.json(response.response.map(t => ({ id: t.team?.id, name: t.team?.name }))); } res.json(generatePlaceholderTeams('basketball', req.params.competition, 30)); } catch (e) { res.json(generatePlaceholderTeams('basketball', req.params.competition, 30)); } });
app.get("/api/nfl/teams/:competition", async (req, res) => { try { res.json(generatePlaceholderTeams('nfl', req.params.competition, 32)); } catch (e) { res.json([]); } });
app.get("/api/nhl/teams/:competition", async (req, res) => { try { res.json(generatePlaceholderTeams('nhl', req.params.competition, 32)); } catch (e) { res.json([]); } });
app.get("/api/mlb/teams/:competition", async (req, res) => { try { res.json(generatePlaceholderTeams('mlb', req.params.competition, 30)); } catch (e) { res.json([]); } });
app.get("/api/tennis/teams/:competition", async (req, res) => { try { res.json(generatePlaceholderTeams('tennis', req.params.competition, 50)); } catch (e) { res.json([]); } });
app.get("/api/rugby-league/teams/:competition", async (req, res) => { try { res.json(generatePlaceholderTeams('rugbyleague', req.params.competition, 20)); } catch (e) { res.json([]); } });
app.get("/api/rugby-union/teams/:competition", async (req, res) => { try { res.json(generatePlaceholderTeams('rugbyunion', req.params.competition, 20)); } catch (e) { res.json([]); } });
app.get("/api/darts/teams/:competition", async (req, res) => { try { res.json(generatePlaceholderTeams('darts', req.params.competition, 32)); } catch (e) { res.json([]); } });
app.get("/api/table-tennis/teams/:competition", async (req, res) => { try { res.json(generatePlaceholderTeams('tabletennis', req.params.competition, 24)); } catch (e) { res.json([]); } });

app.get("/api/league-teams/:leagueCode", async (req, res) => {
  try {
    const response = await safeRequest({ method: "GET", url: `https://api.football-data.org/v4/competitions/${req.params.leagueCode}/teams`, headers: { "X-Auth-Token": process.env.FOOTBALL_DATA_KEY } });
    if (!response?.teams) return res.json([{ id: 57, name: "Arsenal" }, { id: 65, name: "Manchester City" }, { id: 64, name: "Liverpool" }, { id: 61, name: "Chelsea" }]);
    res.json(response.teams.map(t => ({ id: t.id, name: t.name })));  } catch (e) { res.json([{ id: 57, name: "Arsenal" }, { id: 65, name: "Manchester City" }]); }
});

app.get("/api/team-analysis/:teamId", async (req, res) => {
  try {
    const response = await safeRequest({ method: "GET", url: `https://api.football-data.org/v4/teams/${req.params.teamId}/matches`, headers: { "X-Auth-Token": process.env.FOOTBALL_DATA_KEY }, params: { status: "FINISHED", limit: 10 } });
    if (!response?.matches) return res.json({});
    res.json({ fullTime: { "Win %": "45.0", "Over 2.5 %": "60.0", "BTTS %": "55.0" }, firstHalf: { "FH Over 0.5 %": "70.0" } });
  } catch (e) { res.json({}); }
});

app.get("/api/top-picks/:sport/:competition", async (req, res) => {
  try { let picks; const { sport, competition } = req.params; if (sport === "football") picks = await getFootballOddsTopPicks(competition); else if (sport === "basketball") picks = await getBasketballTopPicks(competition); else picks = []; res.json({ sport, competition, topPicks: picks }); } catch (e) { res.json({ topPicks: [] }); }
});

app.get("/api/elite/:sport/:competition", authenticateToken, requirePro, async (req, res) => {
  try { let picks; const { sport, competition } = req.params; if (sport === "football") picks = await getFootballOddsTopPicks(competition); else picks = []; res.json({ sport, competition, elitePicks: picks || [] }); } catch (e) { res.json({ elitePicks: [] }); }
});

app.post("/api/accumulator", (req, res) => { try { res.json(calculateAccumulator(req.body.selections || [])); } catch (e) { res.json({ combinedProbability: 0 }); } });
app.post("/api/accumulator/smart", authenticateToken, requirePro, async (req, res) => { try { const markets = await getFootballOddsTopPicks(req.body.competition); res.json(generateSmartAccumulator(markets || [], { tier: req.body.riskProfile || "balanced", sport: req.body.sport })); } catch (e) { res.json({ selections: [] }); } });
app.post("/api/performance/record", authenticateToken, requireAdmin, (req, res) => { try { res.json(recordPick(req.body)); } catch { res.json({ error: "Failed" }); } });
app.post("/api/performance/result", authenticateToken, requireAdmin, (req, res) => { try { res.json(updatePickResult(req.body.id, req.body.result)); } catch { res.json({ error: "Failed" }); } });
app.get("/api/performance/summary", (req, res) => { res.json(getPerformanceSummary()); });
app.get("/api/performance/log", authenticateToken, requirePro, (req, res) => { res.json(getPerformanceLog()); });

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

async function botGetEvents() {
  const allEvents = [];
  const today = new Date();
  const leagues = [
    { name: "Premier League", id: "4328" }, { name: "Spanish La Liga", id: "4335" },    { name: "Italian Serie A", id: "4332" }, { name: "German Bundesliga", id: "4331" },
    { name: "French Ligue 1", id: "4334" }, { name: "UEFA Champions League", id: "4480" },
  ];
  for (const league of leagues) {
    try {
      const resp = await axios.get(`https://www.thesportsdb.com/api/v1/json/${BOT_SPORTSDB_KEY}/eventsnextleague.php?id=${league.id}`, { timeout: 15000 });
      if (resp.data?.events) { for (const event of resp.data.events.slice(0, 5)) { event.strLeague = league.name; allEvents.push(event); } }
    } catch (e) {}
  }
  for (let i = 0; i < 7; i++) {
    const d = new Date(today); d.setDate(d.getDate() + i); const dateStr = d.toISOString().split("T")[0];
    try {
      const resp = await axios.get(`https://www.thesportsdb.com/api/v1/json/${BOT_SPORTSDB_KEY}/eventsday.php?d=${dateStr}&s=Soccer`, { timeout: 10000 });
      if (resp.data?.events) { for (const event of resp.data.events) { if (!allEvents.find(e => e.strEvent === event.strEvent)) allEvents.push(event); } }
    } catch (e) {}
  }
  if (allEvents.length === 0) {
    const fixtures = [
      { home: "Arsenal", away: "Chelsea", league: "Premier League", date: new Date(today.getTime()+172800000).toISOString().split("T")[0], time: "15:00" },
      { home: "Barcelona", away: "Real Madrid", league: "La Liga", date: new Date(today.getTime()+172800000).toISOString().split("T")[0], time: "20:00" },
      { home: "Bayern Munich", away: "Dortmund", league: "Bundesliga", date: new Date(today.getTime()+259200000).toISOString().split("T")[0], time: "15:30" },
      { home: "AC Milan", away: "Inter Milan", league: "Serie A", date: new Date(today.getTime()+259200000).toISOString().split("T")[0], time: "18:00" },
      { home: "PSG", away: "Marseille", league: "Ligue 1", date: new Date(today.getTime()+172800000).toISOString().split("T")[0], time: "17:00" },
    ];
    for (const f of fixtures) { allEvents.push({ strHomeTeam: f.home, strAwayTeam: f.away, strLeague: f.league, dateEvent: f.date, strTime: f.time }); }
  }
  return allEvents;
}

async function botPostPrediction(matchName, predictionText, sport, league, confidence, odds, matchDate) {
  const key = `${matchName}-${matchDate}`;
  if (postedMatches.has(key)) { console.log(`  ⏭️ Skip: ${matchName}`); return false; }
  postedMatches.add(key);
  try {
    const { error } = await supabaseAdmin.from("predictions").insert([{ sport, league, match_name: matchName, prediction: predictionText, odds, confidence, result: "pending", match_date: matchDate }]);
    if (error) { console.error(`  ❌ ${error.message}`); return false; }
    console.log(`  ✅ ${matchName}`);
    return true;
  } catch (e) { return false; }
}

async function botFridayPreview() {
  console.log("\n🤖 BOT: Weekend Big Preview");
  const events = await botGetEvents();
  const upcoming = events.filter(e => new Date(e.dateEvent) >= new Date()).slice(0, 5);
  if (upcoming.length < 2) { console.log("⚠️ Not enough events"); return; }
  for (const e of upcoming) {
    const home = e.strHomeTeam || "TBD", away = e.strAwayTeam || "TBD", league = e.strLeague || "League", date = e.dateEvent || "", time = e.strTime || "TBD";
    const prompt = `You're a pro football analyst at a betting tips site. Write a 450-500 word detailed match preview for ${home} vs ${away} (${league}, ${date} at ${time}). Structure: 1) Strong hook 2) Home analysis 3) Away analysis 4) Key battle 5) Specific betting tip with reasoning 6) Bold score prediction. Tone: authoritative, slightly cocky, conversational. No markdown, no hashtags. Make readers want to bet.`;
    const text = await botGenerateText(prompt, 800);    if (text) await botPostPrediction(`${home} vs ${away}`, text, "Football", league, Math.floor(Math.random()*2)+4, (Math.random()*1.3+1.6).toFixed(2), date);
    await new Promise(r => setTimeout(r, 4000));
  }
  console.log("✅ Done");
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
setTimeout(() => botFridayPreview().catch(err => console.error("Bot initial run failed:", err)), 30000);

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
    if (config.sport === 'football') picks = await getFootballOddsTopPicks(config.competition);
    else if (config.sport === 'basketball') picks = await getBasketballTopPicks(config.competition);
    else if (config.sport === 'nfl') picks = await getNFLTopPicks(config.competition);
    else return null;
    return { config, picks };
  } catch (error) { return null; }
}

function formatPicksMessage(config, picks, limit = 5, isElite = false) {
  const pickArray = picks.h2h || [];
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
    const staticPages = ['', '/news.html', '/blog.html', '/about.html', '/contact.html', '/faq.html', '/pricing.html'];
    const articles = await loadArticles();
    const urls = [
      ...staticPages.map(u => `  <url><loc>${xmlEscape(SITE_URL + u)}</loc><changefreq>${u === '' ? 'daily' : 'weekly'}</changefreq><priority>${u === '' ? '1.0' : '0.7'}</priority></url>`),
      ...articles.map(a => `  <url><loc>${xmlEscape(`${SITE_URL}/news-article.html?slug=${a.slug}`)}</loc><lastmod>${xmlEscape((a.generatedAt || new Date().toISOString()).substring(0, 10))}</lastmod><changefreq>monthly</changefreq><priority>0.8</priority></url>`)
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
    <link>${xmlEscape(`${SITE_URL}/news-article.html?slug=${a.slug}`)}</link>
    <guid isPermaLink="true">${xmlEscape(`${SITE_URL}/news-article.html?slug=${a.slug}`)}</guid>
    <pubDate>${new Date(a.generatedAt || Date.now()).toUTCString()}</pubDate>
    <description>${xmlEscape(a.summary || '')}</description>
    <category>${xmlEscape(a.category || 'Football')}</category>
  </item>`).join('\n');
    res.type('application/xml').send(`<?xml version="1.0" encoding="UTF-8"?>\n<rss version="2.0"><channel>
  <title>ProPredict News Desk</title>
  <link>${SITE_URL}/news.html</link>
  <description>Real football intelligence — AI-written reports from live match data across 20+ leagues. Real scores, real standings, zero fabrication.</description>
  <language>en</language>
${items}
</channel></rss>`);
  } catch (e) { res.status(500).end(); }});

app.get("/news", async (req, res) => {
  try {
    const { page, limit, league, category, search } = req.query;
    const result = await getArticles({
      page: parseInt(page) || 1,
      limit: Math.min(parseInt(limit) || 20, 50),
      league,
      category,
      search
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

app.get("/news/meta", async (req, res) => {
  try {
    const meta = await loadMeta();
    res.json({
      ...meta,
      schedulerActive: !!(process.env.FOOTBALL_DATA_KEY && process.env.OPENROUTER_API_KEY),
      supportedLeagues: LEAGUES.length
    });
  } catch (err) {
    res.status(500).json({ error: "Failed to load news metadata" });
  }
});

app.get("/blog", (req, res) => {
  res.sendFile(path.join(__dirname, "public", "blog.html"));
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
      "", "/news", "/blog", "/tips", "/pricing", "/about", "/contact",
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
    const lastDate = newest ? new Date(newest.date || newest.created_at || 0).getTime() : 0;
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
    // Catch up on wake + re-check every 30 min while awake
    setTimeout(() => catchUpNews("boot"), 15000);
    setInterval(() => catchUpNews("interval"), 30 * 60 * 1000);
  });
});
