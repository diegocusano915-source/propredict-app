"use strict";
/* Rugby union entry point — real points/Elo engine lives in
   rugbyEngine.js (the old market-echo engine is gone). */
const { getRugbyUnionTopPicks } = require("./rugbyEngine");
module.exports = { getRugbyUnionTopPicks };
