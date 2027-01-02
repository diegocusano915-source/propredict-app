"use strict";
/* Copy-slip v1 — real model picks -> copyable slip text.
   NO booking code is generated: no bookmaker here offers an
   official public code API, so a code would be fake. The user
   builds the slip themselves on the bookmaker. Exact maths,
   odds source labelled (bookmaker vs model-fair), never invented.
   UMD: pure logic runs in browser + tests. */
(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.ProPredictSlip = api;
})(typeof self !== "undefined" ? self : this, function () {
  const BOOKMAKERS = [
    { id: "sportybet", name: "SportyBet", note: "Build these legs on SportyBet, then use Book Bet there to get your own code. Codes are country-specific.", minStake: null, maxTotalOdds: null },
    { id: "1xbet", name: "1xBet", note: "Build these legs on 1xBet yourself — market names may differ; check each leg before staking.", minStake: null, maxTotalOdds: null },
    { id: "footballcom", name: "Football.com", note: "Build these legs on Football.com yourself — check each market exists before staking.", minStake: null, maxTotalOdds: null },
    { id: "bet9ja", name: "Bet9ja", note: "Build these legs on Bet9ja yourself — check each market exists before staking.", minStake: null, maxTotalOdds: null },
    { id: "goka", name: "Goka", note: "Build these legs on Goka yourself. Known limits: 1000 total-odds cap, ₦100 straight minimum, no Flexi.", minStake: 100, maxTotalOdds: 1000 },
  ];

  /* Best model pick per match from a top-picks payload (grouped
     object or flat array). Only real fields; a pick without a
     real price keeps odds:null — never an invented fallback. */
  function bestPicks(raw, limit) {
    const flat = [];
    const push = (p) => {
      if (!p || !p.homeTeam || !p.awayTeam) return;
      const prob = Number(p.adjustedProbability != null ? p.adjustedProbability : p.probability);
      if (!(prob > 0 && prob < 100)) return;
      const odds = Number(p.odds);
      flat.push({
        matchId: p.matchId || `${p.homeTeam}|${p.awayTeam}|${p.matchDate || ""}`,
        homeTeam: p.homeTeam, awayTeam: p.awayTeam,
        matchDate: p.matchDate || "", competition: p.competition || "",
        market: p.market || "1X2", marketKey: p.marketKey || "",
        probability: prob / 100,
        odds: odds > 1 ? odds : null,
        oddsSource: p.oddsSource === "bookmaker" ? "bookmaker" : "model-fair",
      });
    };
    if (Array.isArray(raw)) raw.forEach(push);
    else if (raw && typeof raw === "object")
      for (const k of Object.keys(raw)) if (Array.isArray(raw[k])) raw[k].forEach(push);
    const byMatch = new Map();
    for (const p of flat) {
      const cur = byMatch.get(p.matchId);
      if (!cur || p.probability > cur.probability) byMatch.set(p.matchId, p);
    }
    return [...byMatch.values()]
      .sort((a, b) => b.probability - a.probability)
      .slice(0, limit || 8);
  }

  /* Exact slip maths. Null on empty/invalid legs or stake.
     Legs without a real price block totals (labelled, not faked). */
  function slipMaths(legs, stake) {
    const s = Number(stake);
    if (!Array.isArray(legs) || !legs.length || !Number.isFinite(s) || s <= 0) return null;
    if (legs.some((l) => !(Number(l.odds) > 1) || !(l.probability > 0 && l.probability < 1))) return null;
    const totalOdds = legs.reduce((a, l) => a * Number(l.odds), 1);
    const combinedProbability = legs.reduce((a, l) => a * l.probability, 1);
    const r2 = (n) => Math.round(n * 100) / 100;
    return {
      legs: legs.length, totalOdds: r2(totalOdds), stake: r2(s),
      payout: r2(s * totalOdds), profit: r2(s * totalOdds - s),
      combinedProbability: Math.round(combinedProbability * 1000) / 10,
      impliedProbability: Math.round((100 / totalOdds) * 10) / 10,
    };
  }

  function warnings(bookmaker, maths, stake) {
    const out = [];
    if (!bookmaker) return out;
    if (bookmaker.minStake && Number(stake) < bookmaker.minStake)
      out.push(`${bookmaker.name} straight minimum is ₦${bookmaker.minStake} — raise the stake.`);
    if (bookmaker.maxTotalOdds && maths && maths.totalOdds > bookmaker.maxTotalOdds)
      out.push(`Total odds ${maths.totalOdds} exceed the ${bookmaker.name} ${bookmaker.maxTotalOdds} cap — remove legs.`);
    return out;
  }

  /* The copyable slip. Explicitly NOT a booking code. */
  function slipText(bookmaker, legs, stake) {
    const m = slipMaths(legs, stake);
    if (!bookmaker || !m) return null;
    const lines = [
      `ProPredict model slip for ${bookmaker.name} (not a booking code — build these legs on ${bookmaker.name} yourself):`,
      ...legs.map((l, i) =>
        `${i + 1}. ${l.homeTeam} vs ${l.awayTeam} — ${l.market} · model ${Math.round(l.probability * 100)}% · odds ${Number(l.odds).toFixed(2)} (${l.oddsSource === "bookmaker" ? "bookmaker" : "model fair"})`),
      `Total odds ${m.totalOdds.toFixed(2)} · combined model probability ${m.combinedProbability}%`,
      `Stake ₦${m.stake} → potential payout ₦${m.payout} (profit ₦${m.profit}) at these prices.`,
      "Odds move — recheck every leg on the bookmaker before staking. No sure wins. 18+ play responsibly.",
    ];
    return lines.join("\n");
  }

  return { BOOKMAKERS, bestPicks, slipMaths, slipText, warnings };
});

/* Browser wiring (skipped under Node/tests). */
if (typeof document !== "undefined" && typeof window !== "undefined" && window.ProPredictSlip) {
  (function () {
    const S = window.ProPredictSlip;
    const esc = (s) => String(s == null ? "" : s).replace(/[&<>"]/g, (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
    let bookmaker = S.BOOKMAKERS[0];
    let picks = [];
    const $ = (id) => document.getElementById(id);
    if (!$("ftSlipBody")) return;

    function selected() {
      return picks.filter((_, i) => {
        const box = document.querySelector(`[data-slip-leg="${i}"]`);
        return box && box.checked;
      });
    }
    function render() {
      const legs = selected();
      const stake = $("ftSlipStake").value;
      const m = S.slipMaths(legs, stake);
      const warn = S.warnings(bookmaker, m, stake);
      $("ftSlipNote").textContent = bookmaker.note;
      $("ftSlipOut").innerHTML = !legs.length
        ? "Tick at least one leg."
        : !m
          ? "A ticked leg has no real price right now, so totals stay unavailable — nothing invented. Untick it or pick another leg."
          : `<b>${m.legs} legs</b> · total odds <b>${m.totalOdds.toFixed(2)}</b> · combined model probability <b>${m.combinedProbability}%</b><br>` +
            `Stake ₦${m.stake} → payout <b>₦${m.payout}</b> (profit ₦${m.profit}) at these prices.` +
            (warn.length ? `<br><span class="ft-slip-warn">⚠️ ${esc(warn.join(" "))}</span>` : "");
      $("ftSlipCopy").disabled = !m;
    }
    function renderPicks() {
      $("ftSlipBody").innerHTML = picks.length
        ? picks.map((p, i) => `
          <label class="ft-slip-leg">
            <input type="checkbox" data-slip-leg="${i}" ${i < 3 && p.odds ? "checked" : ""} ${p.odds ? "" : "disabled"}>
            <span><b>${esc(p.homeTeam)} vs ${esc(p.awayTeam)}</b>
            <small>${esc(p.market)} · model ${Math.round(p.probability * 100)}% · ${p.odds ? `odds ${p.odds.toFixed(2)} (${p.oddsSource === "bookmaker" ? "bookmaker" : "model fair"})` : "odds unavailable"}</small></span>
          </label>`).join("")
        : `<p class="ft-muted">No real model picks for this league right now. Nothing invented — try another league.</p>`;
      document.querySelectorAll("[data-slip-leg]").forEach((b) => b.addEventListener("change", render));
      render();
    }
    async function load() {
      $("ftSlipBody").innerHTML = `<p class="ft-muted">Loading real model picks…</p>`;
      try {
        const res = await fetch(`/api/top-picks/football/${$("ftSlipLeague").value}`);
        const data = await res.json();
        picks = S.bestPicks(data.topPicks || data, 8);
      } catch { picks = []; }
      renderPicks();
    }
    document.querySelectorAll("[data-slip-book]").forEach((btn) =>
      btn.addEventListener("click", () => {
        bookmaker = S.BOOKMAKERS.find((b) => b.id === btn.dataset.slipBook) || bookmaker;
        document.querySelectorAll("[data-slip-book]").forEach((b) =>
          b.classList.toggle("on", b === btn));
        render();
      }));
    $("ftSlipLeague").addEventListener("change", load);
    $("ftSlipStake").addEventListener("input", render);
    $("ftSlipCopy").addEventListener("click", async () => {
      const text = S.slipText(bookmaker, selected(), $("ftSlipStake").value);
      if (!text) return;
      try { await navigator.clipboard.writeText(text); $("ftSlipCopy").textContent = "✅ Copied — paste it anywhere"; }
      catch {
        const ta = document.createElement("textarea");
        ta.value = text; document.body.appendChild(ta); ta.select();
        document.execCommand("copy"); ta.remove();
        $("ftSlipCopy").textContent = "✅ Copied — paste it anywhere";
      }
      setTimeout(() => { $("ftSlipCopy").textContent = "📋 Copy slip"; }, 3000);
    });
    /* Generate-code flow (SportyBet proof): select picks -> Generate
       -> choose bookmaker -> loading -> copy code. A code is shown
       ONLY if the server returns a load-back-verified one; gated or
       failed = honest message + copy-slip fallback. Never fake. */
    const genBtn = $("ftSlipGenerate"), genBox = $("ftGenBox");
    if (genBtn && genBox) {
      genBtn.addEventListener("click", () => {
        const legs = selected();
        if (!legs.length) { genBox.innerHTML = `<p class="ft-muted">Tick at least one leg first.</p>`; return; }
        genBox.innerHTML = `<p class="ft-muted"><b>Generate code for:</b></p><div class="ft-tabs">` +
          S.BOOKMAKERS.map((b) => b.id === "sportybet"
            ? `<button class="ft-tab" data-gen-book="${b.id}">🎟️ ${b.name}</button>`
            : `<button class="ft-tab" disabled title="Not in proof yet">${b.name} — soon</button>`).join("") +
          `</div><p class="ft-muted">SportyBet is the proof bookmaker. A code appears only if every leg verifies there — otherwise you copy the slip instead. No fake codes.</p>`;
        genBox.querySelector("[data-gen-book]").addEventListener("click", async () => {
          genBox.innerHTML = `<p class="ft-muted" aria-live="polite">⏳ Generating your SportyBet code — verifying every leg…</p>`;
          let data = null;
          try {
            const res = await fetch("/api/slip-builder/generate-code", {
              method: "POST", headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ bookmaker: "sportybet", legs: selected() }),
            });
            data = await res.json();
          } catch { /* handled below */ }
          if (data && data.available && data.code) {
            genBox.innerHTML =
              `<p class="ft-muted">✅ Verified on SportyBet — ${esc(data.legs)} legs${data.totalOdds ? ` · total odds ${esc(data.totalOdds)}` : ""}. Paste this code on SportyBet (NG) to load your games:</p>` +
              `<div class="ft-calc-out" style="font-size:28px;letter-spacing:3px;text-align:center"><b>${esc(data.code)}</b></div>` +
              `<div class="ft-cta ft-left"><button id="ftGenCopy" class="ft-btn ft-primary" style="border:0;cursor:pointer">📋 Copy code</button>` +
              `<a class="ft-btn ft-ghost" href="${esc(data.shareUrl)}" target="_blank" rel="noopener">Open on SportyBet</a></div>` +
              `<p class="ft-muted">Odds reload live on SportyBet — recheck every leg before staking. You place the bet yourself. 18+</p>`;
            $("ftGenCopy").addEventListener("click", async () => {
              try { await navigator.clipboard.writeText(data.code); }
              catch {
                const ta = document.createElement("textarea");
                ta.value = data.code; document.body.appendChild(ta); ta.select();
                document.execCommand("copy"); ta.remove();
              }
              $("ftGenCopy").textContent = "✅ Code copied";
            });
          } else {
            const fails = data && Array.isArray(data.failures) && data.failures.length
              ? `<br>${data.failures.map(esc).join("<br>")}` : "";
            genBox.innerHTML = `<p class="ft-muted">⚠️ ${esc((data && data.error) || "Code generation unavailable right now.")}${fails}<br>Use <b>Copy slip</b> above and build these legs on SportyBet — Book Bet there gives your code.</p>`;
          }
        });
      });
    }
    load();
  })();
}
