// ==========================================================
// ProPredict — Football + Basketball (NBA/NCAA) + Tennis
// (ATP/WTA) picks, real
// engine data only. Every game shows its real date + UK / US /
// Nigeria times. Click a game to expand market sections.
// Football: 1X2, Double Chance, Over/Under, BTTS, Team Totals,
// Half Time (corners/goal kicks unavailable, labelled).
// Basketball: Winner, Spread, Game/Team Totals, 1st Half,
// Quarters (player props unavailable, labelled, never invented).
// Tennis: Winner, Set/Game Handicap, Total Games, Sets, 1st Set
// (aces unavailable, labelled, never invented).
// Darts: Winner, Leg Handicap, Total Legs (180s + 1st-leg
// checkout unavailable — no free data, labelled, never invented).
// NFL: Winner, Spread, Game/Team Totals, 1st Half, Quarters
// (player props unavailable, labelled, never invented).
// MMA: Winner, Method, Rounds Over/Under, Goes Distance
// (method unavailable where the free feed lacks it, labelled).
// Golf: Winner, Top 5/10/20, Make Cut, Head-to-Head
// (make-cut unavailable in limited-field no-cut events, labelled).
// Rugby union/league: Winner (3-way), Handicap, Game/Team
// Totals, Half Time derived (try-scorer unavailable, labelled).
// Table tennis (WTT MS/WS): Winner, Set Handicap, Total Sets,
// Total Points (player props unavailable, labelled, never invented).
// Odds labelled bookmaker vs model-fair. No fake $ anywhere.
// ==========================================================

const FREE_PICKS_LIMIT = 3;
const FREE_PICKS_STORAGE_KEY = 'propredict_free_picks_used';

function getTodayDate() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function ppEsc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, c =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

/* Real kickoff date + times. matchDate is the fixture's UTC ISO
   string from football-data.org — never a made-up date. */
window.ppFormatKickoff = function ppFormatKickoff(iso) {
  if (!iso) return { date: 'Date TBC', times: '' };
  const d = new Date(iso);
  if (isNaN(d)) return { date: 'Date TBC', times: '' };
  const fmt = (tz) => new Intl.DateTimeFormat('en-GB',
    { hour: '2-digit', minute: '2-digit', hour12: false, timeZone: tz }).format(d);
  const date = new Intl.DateTimeFormat('en-GB',
    { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric', timeZone: 'Europe/London' }).format(d);
  return {
    date,
    times: `🇬🇧 UK ${fmt('Europe/London')} · 🇺🇸 US (ET) ${fmt('America/New_York')} · 🇳🇬 Nigeria ${fmt('Africa/Lagos')}`,
  };
};

function oddsLabel(pick) {
  return pick.oddsSource === 'bookmaker' ? 'Bookmaker' : 'Model fair';
}

// ==========================================================
// NORMALIZE PICKS — keep every market group + real date
// ==========================================================
window.normalizePicks = function normalizePicks(raw) {
  if (!raw) return [];
  const groups = ['h2h', 'double_chance', 'totals', 'btts', 'team_totals', 'half_time',
    'winner', 'spread', 'first_half', 'quarters',
    'set_handicap', 'total_games', 'sets', 'first_set', 'leg_handicap', 'total_legs',
    'method', 'rounds', 'distance', 'puck_line', 'periods', 'run_line', 'first_five',
    'top_finish', 'make_cut', 'head_to_head', 'handicap',
    'total_sets', 'total_points'];
  const out = [];
  const push = (pick, group) => {
    const probPct = parseFloat(pick.adjustedProbability != null
      ? pick.adjustedProbability : pick.probability);
    if (!pick.homeTeam || !pick.awayTeam || !(probPct > 0 && probPct < 100)) return;
    const odds = parseFloat(pick.odds);
    out.push({
      matchId: pick.matchId || `${pick.homeTeam}|${pick.awayTeam}|${pick.matchDate || ''}`,
      homeTeam: pick.homeTeam, awayTeam: pick.awayTeam,
      matchDate: pick.matchDate || '',
      competition: pick.competition || '',
      group: group || pick.group || (String(pick.marketKey||'').startsWith('tn_set_hcap') || String(pick.marketKey||'').startsWith('tn_game_hcap') ? 'set_handicap'
        : String(pick.marketKey||'').startsWith('tn_total_games') ? 'total_games'
        : String(pick.marketKey||'').startsWith('tn_sets') ? 'sets'
        : String(pick.marketKey||'').startsWith('tn_first_set') ? 'first_set'
        : String(pick.marketKey||'').startsWith('tn_winner') ? 'winner'
        : String(pick.marketKey||'').startsWith('dt_leg_hcap') ? 'leg_handicap'
        : String(pick.marketKey||'').startsWith('dt_total_legs') ? 'total_legs'
        : String(pick.marketKey||'').startsWith('tt_set_hcap') ? 'set_handicap'
        : String(pick.marketKey||'').startsWith('tt_total_sets') ? 'total_sets'
        : String(pick.marketKey||'').startsWith('tt_total_points') ? 'total_points'
        : String(pick.marketKey||'').startsWith('tt_winner') ? 'winner'
        : String(pick.marketKey||'').startsWith('dt_winner') ? 'winner'
        : String(pick.marketKey||'').startsWith('mm_method') ? 'method'
        : String(pick.marketKey||'').startsWith('mm_rounds') ? 'rounds'
        : String(pick.marketKey||'').startsWith('mm_distance') ? 'distance'
        : String(pick.marketKey||'').startsWith('mm_winner') ? 'winner'
        : String(pick.marketKey||'').startsWith('nf_q') ? 'quarters'
        : String(pick.marketKey||'').startsWith('nf_h1') ? 'first_half'
        : String(pick.marketKey||'').startsWith('nf_spread') ? 'spread'
        : String(pick.marketKey||'').startsWith('nf_winner') ? 'winner'
        : String(pick.marketKey||'').startsWith('nf_team_total') ? 'team_totals'
        : String(pick.marketKey||'').startsWith('nf_total') ? 'totals'
        : String(pick.marketKey||'').startsWith('bb_q') ? 'quarters'
        : String(pick.marketKey||'').startsWith('bb_h1') ? 'first_half'
        : String(pick.marketKey||'').startsWith('bb_spread') ? 'spread'
        : String(pick.marketKey||'').startsWith('bb_winner') ? 'winner'
        : String(pick.marketKey||'').startsWith('bb_team_total') ? 'team_totals'
        : String(pick.marketKey||'').startsWith('bb_total') ? 'totals'
        : /^r[ul]_ht_/.test(pick.marketKey||'') ? 'half_time'
        : /^r[ul]_handicap/.test(pick.marketKey||'') ? 'handicap'
        : /^r[ul]_winner/.test(pick.marketKey||'') ? 'winner'
        : /^r[ul]_team_total/.test(pick.marketKey||'') ? 'team_totals'
        : /^r[ul]_total/.test(pick.marketKey||'') ? 'totals'
        : String(pick.marketKey||'').startsWith('ht_') ? 'half_time'
        : String(pick.marketKey||'').includes('_or_') ? 'double_chance'
        : String(pick.marketKey||'').startsWith('btts') ? 'btts'
        : /^(home|away)_(over|under)/.test(pick.marketKey||'') ? 'team_totals'
        : /^(over|under)_/.test(pick.marketKey||'') ? 'totals' : 'h2h'),
      market: pick.market || '1X2',
      marketKey: pick.marketKey || '',
      probability: probPct / 100,
      confidence: pick.confidence || 'Low',
      confidenceScore: pick.confidenceScore || null,
      odds: odds > 1 ? odds : null, // null, never an invented fallback price
      oddsSource: pick.oddsSource || (pick.fairOdds ? 'model-fair' : 'model-fair'),
      fairOdds: pick.fairOdds || null,
      bookOdds: pick.oddsSource === 'bookmaker' && odds > 1 ? odds : null,
      value: pick.value != null ? pick.value : null,
      sampleSize: pick.sampleSize != null ? pick.sampleSize : null,
      expectedHomeGoals: pick.expectedHomeGoals,
      expectedHomeRuns: pick.expectedHomeRuns, expectedAwayRuns: pick.expectedAwayRuns,
      expectedAwayGoals: pick.expectedAwayGoals,
      expectedHomePoints: pick.expectedHomePoints,
      expectedGames: pick.expectedGames, expectedLegs: pick.expectedLegs, tournament: pick.tournament, stage: pick.stage,
      expectedSets: pick.expectedSets, expectedPoints: pick.expectedPoints, bestOf: pick.bestOf,
      scheduledRounds: pick.scheduledRounds, fieldSize: pick.fieldSize, rating: pick.rating,
      expectedAwayPoints: pick.expectedAwayPoints,
      homeForm: pick.homeForm, awayForm: pick.awayForm,
    });
  };
  if (Array.isArray(raw)) { raw.forEach(p => push(p)); return out; }
  for (const g of groups) if (Array.isArray(raw[g])) raw[g].forEach(p => push(p, g));
  return out;
};

function groupByMatch(picks) {
  const map = new Map();
  for (const p of picks) {
    if (!map.has(p.matchId)) map.set(p.matchId, []);
    map.get(p.matchId).push(p);
  }
  return [...map.values()]
    .map(list => list.sort((a, b) => b.probability - a.probability))
    .sort((a, b) => String(a[0].matchDate).localeCompare(String(b[0].matchDate)));
}
window.ppGroupByMatch = groupByMatch;

// ==========================================================
// LOAD TOP PICKS
// ==========================================================
window.loadTopPicks = async function loadTopPicks() {
  if (!window.ppCanAccessProtectedApp()) {
    window.ppRenderLockedContent();
    return;
  }
  const tableBody = document.getElementById('predictionsTableBody');
  if (tableBody) {
    tableBody.innerHTML = `<tr><td colspan="6" style="text-align:center;padding:30px;color:#8a9bb5;">Loading real fixtures…</td></tr>`;
  }
  try {
    const route = (window.DOM.eliteToggle && window.DOM.eliteToggle.checked)
      ? `/api/elite/${window.currentSport}/${window.currentCompetition}`
      : `/api/top-picks/${window.currentSport}/${window.currentCompetition}`;
    const res = await fetch(route);
    if (!res.ok) throw new Error('Network error');
    const data = await res.json();
    const rawPicks = (window.DOM.eliteToggle && window.DOM.eliteToggle.checked)
      ? data.elitePicks : data.topPicks;
    window.topPicksData = window.normalizePicks(rawPicks);
    window.ppUnavailableMarkets = (rawPicks && rawPicks.unavailableMarkets) || null;
    window.ppCacheMeta = (rawPicks && rawPicks.cache) || null;
    localStorage.setItem(FREE_PICKS_STORAGE_KEY,
      JSON.stringify({ date: getTodayDate(), count: 0 }));
    populateDashboardWithRealData();
    window.renderTopPicks();
  } catch (err) {
    console.error('Load Error:', err);
    if (tableBody) {
      tableBody.innerHTML = `<tr><td colspan="6" style="text-align:center;padding:30px;color:#ff6b6b;">Failed to load real fixtures. Try again.</td></tr>`;
    }
  }
};

// ==========================================================
// DASHBOARD: featured match (with real date) + table
// ==========================================================
function populateDashboardWithRealData() {
  const matches = groupByMatch(window.topPicksData || []);
  if (!matches.length) {
    const tb = document.getElementById('predictionsTableBody');
    if (tb) tb.innerHTML = `<tr><td colspan="6" style="text-align:center;padding:30px;color:#8a9bb5;">No real fixtures with enough data for this competition right now. Nothing invented.</td></tr>`;
    renderSlip();
    return;
  }
  const bestPerMatch = matches.map(list => list[0])
    .sort((a, b) => b.probability - a.probability);

  const featured = bestPerMatch[0];
  if (featured) {
    const set = (id, txt) => { const el = document.getElementById(id); if (el) el.textContent = txt; };
    const ko = window.ppFormatKickoff(featured.matchDate);
    set('featuredHomeTeam', featured.homeTeam);
    set('featuredAwayTeam', featured.awayTeam);
    set('featuredPick', featured.market);
    set('featuredConfidence', Math.round(featured.probability * 100) + '% model');
    set('featuredOdds', featured.odds
      ? `${oddsLabel(featured)} odds: ${featured.odds.toFixed(2)}` : 'Odds: —');
    set('featuredTime', `📅 ${ko.date} · ${ko.times}`);
    const compNames = { PL: '🏟 Premier League', PD: '🏟 La Liga', SA: '🏟 Serie A', BL1: '🏟 Bundesliga', FL1: '🏟 Ligue 1', UCL: '🏟 Champions League', NBA: '🏀 NBA', NCAAB: '🏀 NCAA', ATP: '🎾 ATP Tennis', WTA: '🎾 WTA Tennis', PDC: '🎯 PDC Darts', NFL: '🏈 NFL', UFC: '🥊 UFC', PFL: '🥊 PFL', PGA: '⛳ PGA Tour', EUR: '⛳ DP World Tour', LPGA: '⛳ LPGA', TOP14: '🏉 Top 14', PREMIERSHIP: '🏉 Premiership', URC: '🏉 United Rugby Championship', CHAMPIONS: '🏉 Champions Cup', SIXNATIONS: '🏉 Six Nations', SUPERRUGBY: '🏉 Super Rugby Pacific', NRL: '🏉 NRL', MS: "🏓 WTT Men's Singles", WS: "🏓 WTT Women's Singles" };
    set('featuredVenue', compNames[window.currentCompetition] || '🏟 ' + window.currentCompetition);
  }

  const tableBody = document.getElementById('predictionsTableBody');
  if (tableBody) {
    const isPro = (typeof window.ppIsPro === 'function' && window.ppIsPro());
    const byDate = [...bestPerMatch]
      .sort((a, b) => String(a.matchDate).localeCompare(String(b.matchDate)));
    const display = byDate.slice(0, isPro ? 12 : FREE_PICKS_LIMIT);
    tableBody.innerHTML = display.map(pick => {
      const ko = window.ppFormatKickoff(pick.matchDate);
      const prob = Math.round(pick.probability * 100);
      const cls = prob >= 70 ? 'high' : prob >= 50 ? 'medium' : 'low';
      return `<tr>
        <td>${ppEsc(ko.date)}<br><span style="font-size:11px;color:#8a9bb5;">${ppEsc(ko.times)}</span></td>
        <td>${ppEsc(pick.homeTeam)} vs ${ppEsc(pick.awayTeam)}</td>
        <td>${ppEsc(pick.market)}</td>
        <td><span class="confidence-pill ${cls}">${prob}%</span></td>
        <td style="font-weight:600;">${pick.odds ? pick.odds.toFixed(2) : '—'}
          <br><span style="font-size:10px;color:#8a9bb5;">${oddsLabel(pick)}</span></td>
      </tr>`;
    }).join('');
    if (!isPro && byDate.length > FREE_PICKS_LIMIT) {
      tableBody.innerHTML += `<tr><td colspan="5" style="text-align:center;padding:14px;color:#a0b3d9;font-size:13px;">
        🔒 ${byDate.length - FREE_PICKS_LIMIT} more matches. <a href="#" onclick="document.getElementById('upgradeBtn')?.click(); return false;" style="color:#00f5ff;font-weight:600;">Upgrade to Pro</a></td></tr>`;
    }
  }
  renderSlip();
}

// ==========================================================
// SLIP (accumulator) — user picks / 2-odds generator only.
// Combined odds + honest combined probability. No $ stake,
// no potential return, no auto-filled unsafe legs.
// ==========================================================
window.ppSlip = window.ppSlip || [];
function renderSlip() {
  const box = document.getElementById('accumulatorSelectionsPremium');
  if (!box) return;
  const slip = window.ppSlip;
  if (!slip.length) {
    box.innerHTML = `<div class="acca-selection"><span class="selection-name">No selections yet — tap “Add” on a market, or generate the 2-odds slip.</span></div>`;
  } else {
    box.innerHTML = slip.map((p, i) => {
      const ko = window.ppFormatKickoff(p.matchDate);
      return `<div class="acca-selection">
        <span class="selection-name">${ppEsc(p.homeTeam)} vs ${ppEsc(p.awayTeam)}<br>
          <b>${ppEsc(p.market)}</b> · ${Math.round(p.probability * 100)}% model<br>
          <span style="font-size:11px;color:#8a9bb5;">${ppEsc(ko.date)} · ${oddsLabel(p)} odds</span></span>
        <span class="selection-odds">${p.odds ? p.odds.toFixed(2) : '—'}
          <button class="pp-slip-remove" data-i="${i}" aria-label="Remove">✕</button></span>
      </div>`;
    }).join('');
    box.querySelectorAll('.pp-slip-remove').forEach(btn =>
      btn.addEventListener('click', () => { slip.splice(+btn.dataset.i, 1); renderSlip(); }));
  }
  const totalOdds = slip.reduce((a, p) => a * (p.odds || 1), 1);
  const combinedProb = slip.reduce((a, p) => a * p.probability, 1);
  const totalEl = document.querySelector('.accumulator-premium-card .total-odds');
  if (totalEl) totalEl.textContent = slip.length ? totalOdds.toFixed(2) : '—';
  const probEl = document.getElementById('accaCombinedProb');
  if (probEl) probEl.textContent = slip.length
    ? `Combined model probability: ${(combinedProb * 100).toFixed(1)}% — honest maths, not a guarantee.`
    : 'Combined probability appears here. No sure wins, ever.';
}
window.ppRenderSlip = renderSlip;

window.ppAddToSlip = function ppAddToSlip(pick) {
  if (window.ppSlip.some(p => p.matchId === pick.matchId)) {
    if (typeof showToast === 'function') showToast('One selection per match on the slip.', 'info');
    return;
  }
  window.ppSlip.push(pick);
  renderSlip();
  const card = document.getElementById('accumulatorPremiumCard');
  if (card) card.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
};

// 2-odds generator button
window.ppGenerateTwoOdds = async function ppGenerateTwoOdds() {
  const btn = document.getElementById('twoOddsBtn');
  const note = document.getElementById('twoOddsNote');
  if (btn) { btn.disabled = true; btn.textContent = 'Checking safe legs…'; }
  try {
    const token = localStorage.getItem('propredict_token') || localStorage.getItem('token');
    const res = await fetch('/api/accumulator/two-odds', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify({ sport: window.currentSport || 'football', competition: window.currentCompetition || 'PL' }),
    });
    const data = await res.json();
    if (!data.selections || !data.selections.length) {
      if (note) note.textContent = data.reason || 'No safe ~2-odds combination today. Nothing forced.';
      return;
    }
    window.ppSlip = window.normalizePicks(data.selections);
    renderSlip();
    if (note) note.textContent =
      `${data.exact === false ? 'Closest safe slip' : '~2 odds slip'}: combined ${Number(data.combinedOdds).toFixed(2)} actual odds · model probability ${data.combinedProbability}% · odds: ${data.oddsSource}. ${data.note || ''}`;
  } catch (e) {
    if (note) note.textContent = 'Could not generate right now. Try again.';
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = '🎯 Generate 2 Odds (safe legs)'; }
  }
};

// ==========================================================
// MATCH CARDS — click a match, market sections expand
// ==========================================================
const MARKET_SECTIONS = [
  ['h2h', '1X2 — Match Result'],
  ['double_chance', 'Double Chance'],
  ['totals', 'Over / Under'],
  ['btts', 'Both Teams To Score'],
  ['team_totals', 'Team Totals'],
  ['half_time', 'Half Time (derived)'],
  ['winner', 'Winner'],
  ['set_handicap', 'Set / Game Handicap'],
  ['total_games', 'Total Games Over / Under'],
  ['sets', 'Sets Over / Under'],
  ['first_set', '1st Set Winner'],
  ['leg_handicap', 'Leg Handicap'],
  ['total_legs', 'Total Legs Over / Under'],
  ['method', 'Method of Victory'],
  ['rounds', 'Rounds Over / Under'],
  ['distance', 'Goes the Distance'],
  ['puck_line', 'Puck Line'],
  ['handicap', 'Handicap'],
  ['total_sets', 'Total Sets Over / Under'],
  ['total_points', 'Total Points Over / Under'],
  ['run_line', 'Run Line'],
  ['first_five', 'First 5 Innings (derived)'],
  ['periods', 'Periods (derived)'],
  ['top_finish', 'Top Finish (incl. ties)'],
  ['make_cut', 'Make Cut'],
  ['head_to_head', 'Head-to-Head'],
  ['spread', 'Spread Handicap'],
  ['first_half', '1st Half (derived)'],
  ['quarters', 'Quarters (derived)'],
];

window.renderTopPicks = function renderTopPicks() {
  const container = document.getElementById('topPicksContainer');
  if (!container) return;
  container.innerHTML = '';
  const matches = groupByMatch(window.topPicksData || []);
  if (!matches.length) {
    container.innerHTML = '<p class="placeholder">No real fixtures with enough data right now. Nothing invented.</p>';
    window.renderValueBets();
    return;
  }
  const isPro = (typeof window.ppIsPro === 'function' && window.ppIsPro());
  const shown = matches.slice(0, isPro ? 12 : FREE_PICKS_LIMIT);
  if (window.ppCacheMeta && window.ppCacheMeta.stale) {
    const hrs = Math.max(1, Math.round((window.ppCacheMeta.ageSeconds || 0) / 3600));
    const note = document.createElement('p');
    note.className = 'placeholder pp-stale-note';
    note.textContent = `Showing cached picks from ~${hrs}h ago while fresh data refreshes in the background.`;
    container.appendChild(note);
  }

  shown.forEach((list, idx) => {
    const head = list[0];
    const ko = window.ppFormatKickoff(head.matchDate);
    const card = document.createElement('div');
    card.className = 'match-card pp-match-card';
    const sectionOrder = window.currentSport === 'basketball' || window.currentSport === 'nfl'
      ? ['winner', 'spread', 'totals', 'team_totals', 'first_half', 'quarters']
      : window.currentSport === 'tennis'
        ? ['winner', 'set_handicap', 'total_games', 'sets', 'first_set']
      : window.currentSport === 'darts'
        ? ['winner', 'leg_handicap', 'total_legs']
      : window.currentSport === 'mma'
        ? ['winner', 'method', 'rounds', 'distance']
      : window.currentSport === 'nhl'
        ? ['winner', 'puck_line', 'totals', 'team_totals', 'periods']
      : window.currentSport === 'mlb'
        ? ['winner', 'run_line', 'totals', 'team_totals', 'first_five']
      : window.currentSport === 'golf'
        ? ['winner', 'top_finish', 'make_cut', 'head_to_head']
      : window.currentSport === 'rugbyunion' || window.currentSport === 'rugbyleague'
        ? ['winner', 'handicap', 'totals', 'team_totals', 'half_time']
      : window.currentSport === 'tabletennis'
        ? ['winner', 'set_handicap', 'total_sets', 'total_points']
        : ['h2h', 'double_chance', 'totals', 'btts', 'team_totals', 'half_time'];
    const sections = MARKET_SECTIONS.filter(([g]) => sectionOrder.includes(g))
      .sort((a, b) => sectionOrder.indexOf(a[0]) - sectionOrder.indexOf(b[0]))
      .map(([group, title]) => {
      const rows = list.filter(p => p.group === group);
      if (!rows.length) return '';
      return `<div class="pp-market-section"><h4>${title}</h4>` + rows.map(p => {
        const prob = Math.round(p.probability * 100);
        return `<div class="pp-market-row">
          <span class="pp-market-name">${ppEsc(p.market)}</span>
          <span class="pp-market-prob">${prob}%</span>
          <span class="pp-market-odds">${p.odds ? p.odds.toFixed(2) : '—'}
            <small>${oddsLabel(p)}</small></span>
          <button class="pp-add-btn" data-match="${ppEsc(String(p.matchId))}" data-key="${ppEsc(p.marketKey)}">Add</button>
        </div>`;
      }).join('') + `</div>`;
    }).join('');
    const unavail = window.ppUnavailableMarkets || (window.currentSport === 'basketball' || window.currentSport === 'nfl' || window.currentSport === 'nhl' || window.currentSport === 'mlb'
      ? { player_props: 'Unavailable — no real player-prop data on the free plan. Never invented.' }
      : window.currentSport === 'tennis'
        ? { aces: 'Unavailable — no real ace/double-fault data on the free plan. Never invented.' }
      : window.currentSport === 'darts'
        ? { total_180s: 'Unavailable — no real 180s data on the free plan. Never invented.',
            first_leg_checkout: 'Unavailable — no real 1st-leg checkout data on the free plan. Never invented.' }
      : window.currentSport === 'golf'
        ? { make_cut: 'Unavailable — limited-field event, no cut assumed on the free plan. Never invented.',
            hole_props: 'Unavailable — no real hole/birdie prop data on the free plan. Never invented.' }
      : window.currentSport === 'rugbyunion' || window.currentSport === 'rugbyleague'
        ? { try_scorer: 'Unavailable — no real try-scorer / player-prop data on the free plan. Never invented.' }
      : window.currentSport === 'tabletennis'
        ? { player_props: 'Unavailable — no real player-prop data on the free plan. Never invented.' }
      : window.currentSport === 'mma'
        ? { method_of_victory: 'Unavailable — this promotion\'s free feed carries no method-of-victory data. Never invented.' }
        : {
          corners: 'Unavailable — no real corner data on the free plan. Never invented.',
          goal_kicks: 'Unavailable — no real goal-kick data on the free plan. Never invented.',
        });
    const unavailTitle = window.currentSport === 'basketball' || window.currentSport === 'nfl' || window.currentSport === 'nhl' || window.currentSport === 'mlb' ? 'Player Props'
      : window.currentSport === 'tennis' ? 'Aces · Double Faults'
      : window.currentSport === 'darts' ? '180s · 1st Leg Checkout Under 40.5'
      : window.currentSport === 'mma' ? 'Method Detail'
      : window.currentSport === 'golf' ? 'Make Cut · Hole Props'
      : window.currentSport === 'rugbyunion' || window.currentSport === 'rugbyleague' ? 'Try Scorer · Player Props'
      : window.currentSport === 'tabletennis' ? 'Player Props' : 'Corners · Goal Kicks';
    const unavailHtml = Object.values(unavail).map(t => `<p>${ppEsc(t)}</p>`).join('');
    card.innerHTML = `
      <button class="match-header pp-match-head" aria-expanded="${idx === 0}">
        <span><strong>${ppEsc(head.homeTeam)} vs ${ppEsc(head.awayTeam)}</strong><br>
        <span class="pp-kickoff">📅 ${ppEsc(ko.date)} · ${ppEsc(ko.times)}</span><br>
        <span class="pp-best">Best model pick: ${ppEsc(head.market)} · ${Math.round(head.probability * 100)}%</span></span>
        <span class="match-expand-icon">${idx === 0 ? '▲' : '▼'}</span>
      </button>
      <div class="match-body pp-match-body" style="display:${idx === 0 ? 'block' : 'none'};">
        ${sections}
        <div class="pp-market-section pp-unavailable"><h4>${unavailTitle}</h4>
          ${unavailHtml}</div>
        <p class="pp-sample">Sample: ${head.sampleSize != null ? head.sampleSize + ' results sample' : '—'}
          ${head.expectedHomeGoals != null ? `· xG ${head.expectedHomeGoals} – ${head.expectedAwayGoals}` : ''}
          ${head.expectedHomePoints != null ? `· Expected points ${head.expectedHomePoints} – ${head.expectedAwayPoints}` : ''}
          ${head.expectedGames != null ? `· Expected games ${head.expectedGames}` : ''}
          ${head.expectedHomeRuns != null ? `· Expected runs ${head.expectedHomeRuns} – ${head.expectedAwayRuns}` : ''}
          ${head.expectedLegs != null ? `· Expected legs ${head.expectedLegs}` : ''}
          ${head.expectedSets != null ? `· Expected sets ${head.expectedSets} · Expected points ${head.expectedPoints} · Best of ${head.bestOf}` : ''}
          ${head.scheduledRounds != null ? `· ${head.scheduledRounds} rounds` : ''}
          ${head.fieldSize != null ? `· Field ${head.fieldSize}` : ''}
          ${head.stage ? `· ${ppEsc(head.stage)}` : ''}
          ${head.tournament ? `· ${ppEsc(head.tournament)}` : ''}
          · Odds labelled Bookmaker (real price) or Model fair (1 ÷ probability).</p>
      </div>`;
    card.querySelector('.pp-match-head').addEventListener('click', function () {
      const body = card.querySelector('.pp-match-body');
      const open = body.style.display === 'none';
      body.style.display = open ? 'block' : 'none';
      this.setAttribute('aria-expanded', String(open));
      card.querySelector('.match-expand-icon').textContent = open ? '▲' : '▼';
    });
    card.querySelectorAll('.pp-add-btn').forEach(btn =>
      btn.addEventListener('click', () => {
        const pick = list.find(p => String(p.matchId) === btn.dataset.match && p.marketKey === btn.dataset.key);
        if (pick) window.ppAddToSlip(pick);
      }));
    container.appendChild(card);
  });
  if (!isPro && matches.length > FREE_PICKS_LIMIT) {
    const lock = document.createElement('p');
    lock.className = 'placeholder';
    lock.innerHTML = `🔒 ${matches.length - FREE_PICKS_LIMIT} more matches with Pro.`;
    container.appendChild(lock);
  }
  window.renderValueBets();
};

// ==========================================================
// VALUE BETS — real bookmaker odds vs model only
// ==========================================================
window.renderValueBets = function renderValueBets() {
  const container = document.getElementById('valueBetsContainer');
  if (!container) return;
  const picks = window.topPicksData || [];
  const priced = picks.filter(p => p.bookOdds && p.probability > 0 && p.probability < 1);
  if (!priced.length) {
    container.innerHTML = '<div style="font-size:12px;color:#8a9bb5;line-height:1.5;">No live bookmaker prices right now — value bets appear only with real odds. Model-fair odds are never passed off as bookmaker prices.</div>';
    return;
  }
  // Shrunk toward market implied probability; unrealistic raw edges hidden.
  const valued = window.ppValueBets ? window.ppValueBets(priced, 3) : [];
  if (!valued.length) {
    container.innerHTML = '<div style="font-size:12px;color:#8a9bb5;line-height:1.5;">No value bets: no priced play clears fair value after shrinking the model toward the market. Unrealistic edges are hidden, not advertised.</div>';
    return;
  }
  container.innerHTML = valued.map(v => {
    const ko = window.ppFormatKickoff(v.matchDate);
    return `<div style="display:flex;justify-content:space-between;gap:8px;font-size:12px;color:#c5d1eb;">
      <span>${ppEsc(v.homeTeam)} v ${ppEsc(v.awayTeam)} — ${ppEsc(v.market)} @ ${v.bookOdds.toFixed(2)}<br>
      <span style="color:#8a9bb5;">${ppEsc(ko.date)}</span></span>
      <span style="color:#22c55e;font-weight:700;">+${(v.displayEdge * 100).toFixed(1)}%</span></div>`;
  }).join('');
};

document.addEventListener('DOMContentLoaded', () => {
  const btn = document.getElementById('twoOddsBtn');
  if (btn) btn.addEventListener('click', window.ppGenerateTwoOdds);
  const clear = document.getElementById('clearSlipBtn');
  if (clear) clear.addEventListener('click', () => { window.ppSlip = []; renderSlip(); });
  renderSlip();
});
