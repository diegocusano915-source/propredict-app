// Fixed, shared launch target: every visitor counts down to the same day.
// Peter set a 400-day countdown on 2026-12-26 -> launch 30 Jan 2028 (UTC).
const LAUNCH_TARGET_ISO = process.env.LAUNCH_DATE || "2028-01-30T00:00:00.000Z";

function launchCountdown(now = Date.now()) {
  const target = Date.parse(LAUNCH_TARGET_ISO);
  const diff = Math.max(0, target - now);
  return {
    target: new Date(target).toISOString(),
    serverNow: new Date(now).toISOString(),
    remainingMs: diff,
    days: Math.min(400, Math.ceil(diff / 86400000)), // starts at 400, ticks down
    hours: Math.floor(diff / 3600000) % 24,
    minutes: Math.floor(diff / 60000) % 60,
    seconds: Math.floor(diff / 1000) % 60,
    launched: diff === 0,
  };
}
module.exports = { LAUNCH_TARGET_ISO, launchCountdown };
