"use strict";
/* Free tools (football injuries + form) — real data only.
   Form is computed from real finished matches (football-data.org,
   shared queue + persistent cache in server.js).
   Injuries: the current free football-data.org plan has no injuries
   endpoint, so injuries are reported unavailable — never invented,
   never scraped. Unlocks only with a real injuries data source. */

const FREE_TOOL_COMPETITIONS = {
  PL: "Premier League",
  PD: "La Liga",
  SA: "Serie A",
  BL1: "Bundesliga",
  FL1: "Ligue 1",
  ELC: "Championship",
};

function injuriesUnavailable(teamId) {
  return {
    available: false,
    tool: "injuries",
    teamId: Number(teamId) || null,
    reason:
      "Injuries unavailable on the current free data plan. " +
      "ProPredict does not invent team news — this unlocks with a real injuries source.",
    players: [],
  };
}

/* matches: football-data.org match objects (any order).
   Returns null when there is no usable finished-match data. */
function computeForm(matches, teamId, limit = 10) {
  const id = Number(teamId);
  if (!Number.isInteger(id) || id <= 0 || !Array.isArray(matches)) return null;
  const finished = matches
    .filter(
      (m) =>
        m &&
        m.score &&
        m.score.fullTime &&
        m.score.fullTime.home != null &&
        m.score.fullTime.away != null &&
        (m.homeTeam?.id === id || m.awayTeam?.id === id)
    )
    .sort((a, b) => String(b.utcDate || "").localeCompare(String(a.utcDate || "")))
    .slice(0, limit);
  if (!finished.length) return null;

  const results = finished.map((m) => {
    const isHome = m.homeTeam.id === id;
    const goalsFor = isHome ? m.score.fullTime.home : m.score.fullTime.away;
    const goalsAgainst = isHome ? m.score.fullTime.away : m.score.fullTime.home;
    return {
      date: m.utcDate || null,
      competition: m.competition?.name || null,
      opponent: (isHome ? m.awayTeam?.name : m.homeTeam?.name) || "Unknown",
      venue: isHome ? "H" : "A",
      goalsFor,
      goalsAgainst,
      result: goalsFor > goalsAgainst ? "W" : goalsFor === goalsAgainst ? "D" : "L",
    };
  });

  const sum = (rows, key) => rows.reduce((n, r) => n + r[key], 0);
  const last5 = results.slice(0, 5);
  return {
    available: true,
    tool: "form",
    teamId: id,
    sampleSize: results.length,
    sequence: results.map((r) => r.result), // most recent first
    last5: {
      sequence: last5.map((r) => r.result),
      wins: last5.filter((r) => r.result === "W").length,
      draws: last5.filter((r) => r.result === "D").length,
      losses: last5.filter((r) => r.result === "L").length,
      goalsFor: sum(last5, "goalsFor"),
      goalsAgainst: sum(last5, "goalsAgainst"),
    },
    goalsFor: sum(results, "goalsFor"),
    goalsAgainst: sum(results, "goalsAgainst"),
    results,
    source: "football-data.org finished matches (cached)",
  };
}

function finishedMatch(m){return m&&m.score?.fullTime?.home!=null&&m.score?.fullTime?.away!=null}
function matchRow(m){return{date:m.utcDate||null,competition:m.competition?.name||null,status:m.status||null,homeTeam:m.homeTeam?.name||"Unknown",awayTeam:m.awayTeam?.name||"Unknown",homeGoals:m.score?.fullTime?.home??null,awayGoals:m.score?.fullTime?.away??null}}
function computeH2H(matches,teamId,opponentId,limit=10){
 const a=Number(teamId),b=Number(opponentId);
 if(!Number.isInteger(a)||!Number.isInteger(b)||a<=0||b<=0||a===b||!Array.isArray(matches))return null;
 const rows=matches.filter(m=>finishedMatch(m)&&((m.homeTeam?.id===a&&m.awayTeam?.id===b)||(m.homeTeam?.id===b&&m.awayTeam?.id===a)))
  .sort((x,y)=>String(y.utcDate||"").localeCompare(String(x.utcDate||""))).slice(0,limit);
 if(!rows.length)return null;
 let teamWins=0,opponentWins=0,draws=0,teamGoals=0,opponentGoals=0;
 for(const m of rows){const home=m.homeTeam.id===a;const gf=home?m.score.fullTime.home:m.score.fullTime.away;const ga=home?m.score.fullTime.away:m.score.fullTime.home;teamGoals+=gf;opponentGoals+=ga;if(gf>ga)teamWins++;else if(gf<ga)opponentWins++;else draws++}
 return{available:true,tool:"h2h",teamId:a,opponentId:b,sampleSize:rows.length,teamWins,opponentWins,draws,teamGoals,opponentGoals,results:rows.map(matchRow),source:"football-data.org finished matches (cached)"};
}
function normalizeScores(matches){
 if(!Array.isArray(matches))return null;
 const rows=matches.filter(m=>m&&m.homeTeam&&m.awayTeam).sort((a,b)=>String(a.utcDate||"").localeCompare(String(b.utcDate||""))).map(matchRow);
 return rows.length?{available:true,tool:"scores",sampleSize:rows.length,results:rows,source:"football-data.org matches (cached)"}:null;
}
function normalizeStandings(payload){
 const table=payload?.standings?.find(x=>x.type==="TOTAL")?.table||payload?.standings?.[0]?.table;
 if(!Array.isArray(table)||!table.length)return null;
 return{available:true,tool:"table",competition:payload.competition?.name||null,season:payload.season?.startDate?String(payload.season.startDate).slice(0,4):null,rows:table.map(r=>({position:r.position,team:r.team?.name||"Unknown",played:r.playedGames,won:r.won,draw:r.draw,lost:r.lost,goalsFor:r.goalsFor,goalsAgainst:r.goalsAgainst,goalDifference:r.goalDifference,points:r.points})),source:"football-data.org standings (cached)"};
}
function normalizeScorers(payload){
 const scorers=payload?.scorers;
 if(!Array.isArray(scorers)||!scorers.length)return null;
 return{available:true,tool:"scorers",competition:payload.competition?.name||null,rows:scorers.map((r,i)=>({rank:i+1,player:r.player?.name||"Unknown",team:r.team?.name||"Unknown",goals:r.goals??null,assists:r.assists??null,penalties:r.penalties??null,played:r.playedMatches??null})),source:"football-data.org scorers (cached)"};
}
module.exports = { FREE_TOOL_COMPETITIONS, injuriesUnavailable, computeForm, computeH2H, normalizeScores, normalizeStandings, normalizeScorers };
