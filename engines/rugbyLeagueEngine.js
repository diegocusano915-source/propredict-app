"use strict";
/* Rugby league (NRL) entry point — real points/Elo engine lives
   in rugbyEngine.js (the old market-echo engine is gone). */
const { getRugbyLeagueTopPicks } = require("./rugbyEngine");
module.exports = { getRugbyLeagueTopPicks };
