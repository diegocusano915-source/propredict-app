"use strict";
/* Free tools: real football-data.org via server cache. No samples. */
(function(){
var leagueEl=document.getElementById("ftLeague"),teamEl=document.getElementById("ftTeam"),
oppEl=document.getElementById("ftOpponent"),oppWrap=document.getElementById("ftOpponentWrap"),
titleEl=document.getElementById("ftPanelTitle"),bodyEl=document.getElementById("ftPanelBody"),tool="form";
var titles={form:"📈 Team form",injuries:"🩹 Injuries",h2h:"⚔️ Head-to-head",scores:"⚽ Scores & fixtures",table:"🏆 League table",scorers:"👟 Top scorers"};
function esc(s){return String(s==null?"":s).replace(/[&<>"']/g,function(c){return{"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]})}
function unavailable(m){bodyEl.innerHTML='<div class="ft-unavailable">'+esc(m)+"</div>"}
function when(d){return d?new Date(d).toLocaleString("en-GB",{day:"numeric",month:"short",hour:"2-digit",minute:"2-digit"}):""}
function matchRows(rows){return '<div class="ft-rows">'+rows.map(function(r){
 var score=r.homeGoals==null?"vs":r.homeGoals+" – "+r.awayGoals;
 return '<div class="ft-row"><div><b>'+esc(r.homeTeam)+" vs "+esc(r.awayTeam)+"</b><small>"+esc(when(r.date))+(r.competition?" · "+esc(r.competition):"")+(r.status?" · "+esc(r.status):"")+'</small></div><div class="ft-score">'+score+"</div></div>"}).join("")+"</div>"}
function source(d){return '<p class="ft-muted">Source: '+esc(d.source)+".</p>"}
function renderForm(d){var pills=d.last5.sequence.map(function(r){return '<span class="ft-f ft-'+r+'">'+r+"</span>"}).join("");
 var rows=d.results.map(function(r){return{date:r.date,competition:r.competition,homeTeam:r.venue==="H"?"Team":r.opponent,awayTeam:r.venue==="H"?r.opponent:"Team",homeGoals:r.venue==="H"?r.goalsFor:r.goalsAgainst,awayGoals:r.venue==="H"?r.goalsAgainst:r.goalsFor}});
 bodyEl.innerHTML='<p class="ft-muted">Last five: '+d.last5.wins+"W · "+d.last5.draws+"D · "+d.last5.losses+"L — scored "+d.last5.goalsFor+", conceded "+d.last5.goalsAgainst+".</p>"+'<div class="ft-form">'+pills+"</div>"+matchRows(rows)+source(d)}
function renderH2H(d){bodyEl.innerHTML='<p class="ft-muted">Last '+d.sampleSize+" meetings: "+d.teamWins+" wins · "+d.draws+" draws · "+d.opponentWins+" losses. Goals "+d.teamGoals+"–"+d.opponentGoals+".</p>"+matchRows(d.results)+source(d)}
function renderScores(d){bodyEl.innerHTML='<p class="ft-muted">'+d.sampleSize+" matches, last 3 days to next 7 days.</p>"+matchRows(d.results)+source(d)}
function renderTable(d){bodyEl.innerHTML='<div class="ft-tablewrap"><table class="ft-table"><thead><tr><th>#</th><th>Team</th><th>P</th><th>W</th><th>D</th><th>L</th><th>GD</th><th>Pts</th></tr></thead><tbody>'+
 d.rows.map(function(r){return"<tr><td>"+r.position+"</td><td><b>"+esc(r.team)+"</b></td><td>"+r.played+"</td><td>"+r.won+"</td><td>"+r.draw+"</td><td>"+r.lost+"</td><td>"+r.goalDifference+"</td><td><b>"+r.points+"</b></td></tr>"}).join("")+"</tbody></table></div>"+source(d)}
function renderScorers(d){bodyEl.innerHTML='<div class="ft-tablewrap"><table class="ft-table"><thead><tr><th>#</th><th>Player</th><th>Team</th><th>Goals</th><th>Assists</th><th>Pens</th></tr></thead><tbody>'+
 d.rows.map(function(r){return"<tr><td>"+r.rank+"</td><td><b>"+esc(r.player)+"</b></td><td>"+esc(r.team)+"</td><td><b>"+(r.goals==null?"—":r.goals)+"</b></td><td>"+(r.assists==null?"—":r.assists)+"</td><td>"+(r.penalties==null?"—":r.penalties)+"</td></tr>"}).join("")+"</tbody></table></div>"+source(d)}
var render={form:renderForm,h2h:renderH2H,scores:renderScores,table:renderTable,scorers:renderScorers};
function loadTeams(){teamEl.innerHTML='<option value="">Loading teams…</option>';oppEl.innerHTML=teamEl.innerHTML;
 fetch("/api/league-teams/"+encodeURIComponent(leagueEl.value)).then(function(r){return r.json()}).then(function(teams){
  if(!Array.isArray(teams)||!teams.length){teamEl.innerHTML='<option value="">Teams unavailable</option>';oppEl.innerHTML=teamEl.innerHTML;if(tool==="form"||tool==="h2h"||tool==="injuries")unavailable("Team list unavailable — nothing invented.");else loadTool();return}
  var opts=teams.map(function(t){return '<option value="'+esc(t.id)+'">'+esc(t.name)+"</option>"}).join("");
  teamEl.innerHTML=opts;oppEl.innerHTML=opts;if(teams[1])oppEl.selectedIndex=1;loadTool();
 }).catch(function(){unavailable("Team list unavailable — nothing invented.")})}
function loadTool(){titleEl.textContent=titles[tool];oppWrap.hidden=tool!=="h2h";
 var url;
 if(tool==="scores"||tool==="table"||tool==="scorers")url="/api/free-tools/"+tool+"/"+encodeURIComponent(leagueEl.value);
 else{if(!teamEl.value){bodyEl.innerHTML='<p class="ft-muted">Pick a team first.</p>';return}
  url="/api/free-tools/"+tool+"/"+encodeURIComponent(teamEl.value)+(tool==="h2h"?"/"+encodeURIComponent(oppEl.value):"")}
 bodyEl.innerHTML='<p class="ft-muted">Loading real data…</p>';
 fetch(url).then(function(r){return r.json().then(function(d){return{ok:r.ok,d:d}})}).then(function(x){
  if(tool==="injuries"){unavailable(x.d.reason||"Injuries unavailable.");return}
  if(!x.ok||!x.d.available){unavailable(x.d.error||x.d.reason||"Unavailable right now.");return}
  render[tool](x.d);
 }).catch(function(){unavailable("Could not load real data — nothing invented in its place.")})}
document.querySelectorAll(".ft-tab").forEach(function(el){el.addEventListener("click",function(){tool=el.dataset.tool;
 document.querySelectorAll(".ft-tab").forEach(function(t){t.classList.toggle("on",t===el)});loadTool()})});
leagueEl.addEventListener("change",loadTeams);teamEl.addEventListener("change",loadTool);oppEl.addEventListener("change",loadTool);
loadTeams();
})();
