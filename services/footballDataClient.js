"use strict";
/* Single shared football-data.org client for the whole app.
   Free tier allows ~10 requests/minute. Before this, the picks
   engine, news scan, bot and team endpoints each called the API
   independently with no shared pacing, so they rate-limited each
   other and users saw "API limits" errors.
   Now: one serialized queue, >=6.5s between calls (~9/min),
   in-flight de-duplication, and a 429 cooldown that fails fast
   (typed error) so callers can serve stale cache instead of
   hanging or erroring. The API key never leaves this module. */

class FootballDataError extends Error {
  constructor(message, { status = null, rateLimited = false, retryAfterMs = null } = {}) {
    super(message);
    this.name = "FootballDataError";
    this.status = status;
    this.rateLimited = rateLimited;
    this.retryAfterMs = retryAfterMs;
  }
}

function createFootballDataClient(opts = {}) {
  const apiKey = opts.apiKey !== undefined ? opts.apiKey : (process.env.FOOTBALL_DATA_KEY || "");
  const minIntervalMs = opts.minIntervalMs != null
    ? opts.minIntervalMs
    : Number(process.env.FOOTBALL_DATA_MIN_INTERVAL_MS || 6500);
  const now = opts.now || (() => Date.now());
  const sleep = opts.sleep || ((ms) => new Promise(r => setTimeout(r, ms)));
  const httpGet = opts.httpGet || (async (url, config) => require("axios").get(url, config));

  let chain = Promise.resolve();
  let nextAllowedAt = 0;
  let cooldownUntil = 0;
  const inFlight = new Map();
  const stats = {
    totalRequests: 0, deduped: 0, rateLimited: 0,
    lastStatus: null, lastRequestAt: null, requestsAvailableMinute: null,
  };

  async function execute(pathname, params) {
    if (!apiKey) throw new FootballDataError("FOOTBALL_DATA_KEY not configured");
    if (now() < cooldownUntil) {
      throw new FootballDataError("football-data.org cooldown after 429", {
        status: 429, rateLimited: true, retryAfterMs: cooldownUntil - now(),
      });
    }
    const wait = nextAllowedAt - now();
    if (wait > 0) await sleep(wait);
    nextAllowedAt = now() + minIntervalMs;
    stats.totalRequests++;
    stats.lastRequestAt = new Date(now()).toISOString();
    try {
      const resp = await httpGet(`https://api.football-data.org/v4${pathname}`, {
        headers: { "X-Auth-Token": apiKey }, params, timeout: 20000,
      });
      stats.lastStatus = resp.status || 200;
      const avail = resp.headers && (resp.headers["x-requests-available-minute"] ??
        resp.headers["X-Requests-Available-Minute"]);
      if (avail != null) stats.requestsAvailableMinute = Number(avail);
      return resp.data;
    } catch (e) {
      const status = e.response?.status || null;
      stats.lastStatus = status;
      if (status === 429) {
        stats.rateLimited++;
        const retryAfter = Number(e.response?.headers?.["retry-after"]);
        const cooldown = Number.isFinite(retryAfter) && retryAfter > 0
          ? retryAfter * 1000 : 60000;
        cooldownUntil = now() + cooldown;
        throw new FootballDataError("football-data.org rate limited (429)", {
          status, rateLimited: true, retryAfterMs: cooldown,
        });
      }
      throw new FootballDataError(`football-data.org request failed (${status || e.message})`, { status });
    }
  }

  /* Serialized + de-duplicated GET. Identical concurrent calls share
     one upstream request. */
  function get(pathname, params = {}) {
    const dedupeKey = pathname + "?" + JSON.stringify(params);
    if (inFlight.has(dedupeKey)) { stats.deduped++; return inFlight.get(dedupeKey); }
    const task = chain.then(() => execute(pathname, params));
    // Keep the queue alive after failures.
    chain = task.then(() => {}, () => {});
    inFlight.set(dedupeKey, task);
    task.then(() => inFlight.delete(dedupeKey), () => inFlight.delete(dedupeKey));
    return task;
  }

  function diagnostics() {
    return {
      configured: !!apiKey, // boolean only — never the key
      minIntervalMs,
      queueInFlight: inFlight.size,
      totalRequests: stats.totalRequests,
      dedupedRequests: stats.deduped,
      rateLimitedCount: stats.rateLimited,
      lastStatus: stats.lastStatus,
      lastRequestAt: stats.lastRequestAt,
      requestsAvailableMinute: stats.requestsAvailableMinute,
      cooldownUntil: cooldownUntil > now() ? new Date(cooldownUntil).toISOString() : null,
    };
  }

  return { get, diagnostics };
}

const shared = createFootballDataClient();
module.exports = { createFootballDataClient, FootballDataError, footballData: shared };
