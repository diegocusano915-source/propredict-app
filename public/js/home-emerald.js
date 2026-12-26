/* ProPredict Emerald home: rotating banner + shared 400-day launch countdown.
   Countdown target comes from the server (/api/launch-countdown) so every
   visitor counts to the same fixed day (2028-01-30). No localStorage reset. */
(function () {
  // Kill any stale service worker / cache so deploys never show old features.
  try {
    if ("serviceWorker" in navigator) {
      navigator.serviceWorker.getRegistrations().then(function (regs) {
        regs.forEach(function (r) { r.unregister(); });
      }).catch(function () {});
    }
    if (window.caches && caches.keys) {
      caches.keys().then(function (keys) {
        keys.forEach(function (k) { caches.delete(k); });
      }).catch(function () {});
    }
  } catch (e) {}

  // Rotating top banner — honest messages, cycle every 3.2s.
  var msgs = [
    "⚽ Real model. No fake odds.",
    "📊 Every pick graded in public — wins and losses.",
    "🧠 Form · Head-to-head · Elo · Expected goals.",
    "🚀 Full launch countdown: 400 days and ticking.",
    "💎 Value check: fair odds vs bookmaker price."
  ];
  var msgEl = document.getElementById("rotmsg");
  var dotsEl = document.getElementById("rotdots");
  if (msgEl && dotsEl) {
    msgs.forEach(function (_, i) {
      var d = document.createElement("i");
      if (i === 0) d.className = "on";
      dotsEl.appendChild(d);
    });
    var mi = 0;
    setInterval(function () {
      msgEl.classList.add("out");
      setTimeout(function () {
        mi = (mi + 1) % msgs.length;
        msgEl.textContent = msgs[mi];
        Array.prototype.forEach.call(dotsEl.children, function (d, i) {
          d.className = i === mi ? "on" : "";
        });
        msgEl.classList.remove("out");
      }, 450);
    }, 3200);
  }

  // Launch countdown, fixed shared target from server.
  var FALLBACK_TARGET = Date.parse("2028-01-30T00:00:00.000Z");
  var target = FALLBACK_TARGET;
  var skew = 0; // serverNow - clientNow, so the tick matches server time
  var pad = function (n) { return String(n).padStart(2, "0"); };
  function setText(id, v) { var el = document.getElementById(id); if (el) el.textContent = v; }
  function tick() {
    var diff = Math.max(0, target - (Date.now() + skew));
    setText("cdDays", Math.min(400, Math.ceil(diff / 86400000)));
    setText("cdHours", pad(Math.floor(diff / 3600000) % 24));
    setText("cdMins", pad(Math.floor(diff / 60000) % 60));
    setText("cdSecs", pad(Math.floor(diff / 1000) % 60));
    var daysEl = document.getElementById("daysRemaining");
    if (daysEl) daysEl.textContent = Math.min(400, Math.ceil(diff / 86400000));
  }
  function showTarget() {
    setText("cdTarget", new Date(target).toLocaleDateString(undefined, {
      day: "numeric", month: "long", year: "numeric", timeZone: "UTC"
    }));
  }
  showTarget(); tick(); setInterval(tick, 1000);
  fetch("/api/launch-countdown", { cache: "no-store" })
    .then(function (r) { return r.json(); })
    .then(function (d) {
      if (d && d.target) {
        target = Date.parse(d.target);
        if (d.serverNow) skew = Date.parse(d.serverNow) - Date.now();
        showTarget(); tick();
      }
    })
    .catch(function () { /* fixed fallback target already ticking */ });
})();
