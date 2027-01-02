const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const root = path.join(__dirname, "..");
const read = p => fs.readFileSync(path.join(root, p), "utf8");
const {
  isPreviewMatch, isResultMatch, isResultReady, resultTiming, buildRoundupHeadline, buildDigestHeadline
} = require("../services/newsContentGenerator");
const { listArticle, decorateArticle, normalizeLeague } = require("../services/newsStorage");
const { LEAGUES } = require("../services/newsDataService");

const future = new Date(Date.now() + 86400000).toISOString();
const past = new Date(Date.now() - 86400000).toISOString();
const previewMatch = {
  status: "NS", date: future,
  homeTeam: { name: "Arsenal FC" }, awayTeam: { name: "Ipswich Town FC" },
  goals: { home: null, away: null }
};
const resultMatch = {
  status: "FT", date: past,
  homeTeam: { name: "Arsenal FC" }, awayTeam: { name: "Ipswich Town FC" },
  goals: { home: 3, away: 1 }
};

test("newsroom: preview path is before kickoff only, result path is full-time only", () => {
  assert.equal(isPreviewMatch(previewMatch), true);
  assert.equal(isPreviewMatch({ ...previewMatch, date: past }), false, "past scheduled match is not a preview");
  assert.equal(isPreviewMatch({ ...previewMatch, status: "LIVE" }), false, "live match is not a preview");
  assert.equal(isResultMatch(resultMatch), true);
  assert.equal(isResultMatch(previewMatch), false);
  assert.equal(isResultMatch({ ...resultMatch, goals: { home: null, away: 1 } }), false, "no score, no result claim");

  const scheduler = read("services/newsScheduler.js");
  assert.ok(scheduler.includes("isPreviewMatch(m)"), "scheduler gates previews");
  assert.ok(scheduler.includes("category: 'Match Preview'") && scheduler.includes("type: 'preview'"));
  const updater = read("services/newsUpdater.js");
  assert.ok(updater.includes("isResultReady(m)"), "updater gates result timing");
  assert.ok(updater.includes("category: 'Match Report'") && updater.includes("type: 'report'"));
  assert.ok(updater.includes("Full-Time Report"), "result title is explicit");
  // Regression: helpers live in newsContentGenerator, not newsStorage.
  assert.ok(updater.includes("isResultReady, resultTiming } = require('./newsContentGenerator')"));
  assert.ok(!updater.includes("generateSlug, generateSummary, estimateReadTime, loadCoveredMatchIds"));
  // A failed report generation must retry, not be marked covered.
  assert.ok(updater.indexOf("covered.add(String(match.id)); // only after a report exists") > updater.indexOf("await addArticle({"));
});

test("newsroom: seeded preview/result cards carry label, generatedAt, source, AI disclosure", () => {
  const base = {
    date: "January 2, 2027", generatedAt: "2027-01-02T12:30:00.000Z",
    readTime: "6 min read", summary: "Seeded card for payload shape only.",
    league: { name: "La Liga", country: "Spain", flag: "broken" }, views: 0
  };
  const preview = listArticle({ ...base, slug: "p", title: "Preview", category: "Match Preview", type: "preview" });
  const result = listArticle({ ...base, slug: "r", title: "Result", category: "Match Report", type: "report" });
  assert.equal(preview.label, "Preview");
  assert.equal(result.label, "Result");
  for (const card of [preview, result]) {
    assert.equal(card.generatedAt, base.generatedAt);
    assert.equal(card.source, "football-data.org");
    assert.equal(card.aiWritten, true);
    assert.equal(card.readTime, "6 min read");
    assert.equal(card.league.flag, "\u{1F1EA}\u{1F1F8}", "Spain flag repaired");
  }
  assert.equal(normalizeLeague({ name: "Premier League", country: "England", flag: "x" }).flag,
    "\u{1F3F4}\u{E0067}\u{E0062}\u{E0065}\u{E006E}\u{E0067}\u{E007F}", "England flag has cancel tag");
  assert.equal(decorateArticle({ category: "League Roundup", tags: ["result", "preview"] }).label, "Results & Preview");
});

test("newsroom: honest ten football competitions, no zero-fabrication claim, specific headlines", () => {
  assert.equal(LEAGUES.length, 10);
  assert.deepEqual(LEAGUES.map(l => l.code),
    ["PL", "PD", "SA", "BL1", "FL1", "CL", "ELC", "DED", "PPL", "BSA"]);
  const surfaces = ["public/index.html", "public/news.html", "public/blog.html", "server.js", "services/newsSocial.js"]
    .map(read).join("\n");
  assert.ok(!/20\+ leagues|20 leagues covered/i.test(surfaces));
  assert.ok(!/zero fabrication/i.test(surfaces));
  assert.equal(
    buildRoundupHeadline({ name: "Premier League" }, [resultMatch], []),
    "Premier League Results: Arsenal FC 3-1 Ipswich Town FC Headlines the Roundup");
  assert.ok(buildRoundupHeadline({ name: "Premier League" }, [previewMatch], []).includes("Arsenal FC vs Ipswich Town FC"));
  assert.ok(buildDigestHeadline([{ fixtures: [resultMatch] }]).includes("Arsenal FC 3-1 Ipswich Town FC"));
});

test("newsroom: slug routing, meta ordering, one surface, cards hide zero reads", () => {
  const server = read("server.js");
  assert.ok(server.indexOf('app.get("/news/meta"') < server.indexOf('app.get("/news/:slug"'), "meta before slug");
  assert.ok(server.includes('app.get(["/blog", "/blog.html"]'), "blog redirects to news desk");
  assert.ok(server.includes('app.get("/blog-post.html"'), "old article surface redirects");
  assert.ok(server.includes("/article/${encodeURIComponent(a.slug)}"), "canonical article URLs");

  const article = read("public/news-article.html");
  assert.ok(article.includes("window.location.pathname.startsWith('/article/')"), "article page reads path slug");
  assert.ok(article.includes("AI-written · Source:"));
  assert.ok(article.includes("(a.views || 0) > 0"), "article hides zero reads");

  for (const page of ["public/index.html", "public/news.html"]) {
    const html = read(page);
    assert.ok(html.includes("a.generatedAt"), `${page} shows publish time`);
    assert.ok(html.includes("AI-written"), `${page} discloses AI`);
    assert.ok(html.includes("a.source || 'football-data.org'"), `${page} names source`);
    assert.ok(html.includes("(a.views || 0) > 0") || html.includes("(a.views||0)>0"), `${page} hides zero reads`);
    assert.ok(html.includes("encodeURIComponent(a.slug)"), `${page} encodes slug`);
  }
  assert.ok(read("public/index.html").includes('href="/news.html"'), "view-all goes to news desk");
  assert.ok(read("public/news.html").includes('data-category="result"'), "result filter exists");
  assert.ok(read("public/news.html").includes('data-category="preview"'), "preview filter exists");
  // Regression: skeleton reset string must be a template literal (multiline
  // single-quoted string was a SyntaxError that killed the whole desk script).
  assert.ok(read("public/news.html").includes("container.innerHTML = `<div"));
  assert.ok(!read("public/news.html").includes("dateStyle:'medium', timeStyle"), "invalid Intl option combo");
});

test("newsroom expansion: result 30-50 min after estimated FT, stats checked", () => {
  const kick = Date.parse("2027-01-02T15:00:00Z");
  const m = { ...resultMatch, date: new Date(kick).toISOString() };
  assert.equal(isResultReady(m, kick + 139 * 60000), false, "before FT+30 waits");
  assert.equal(isResultReady(m, kick + 140 * 60000), true);
  assert.equal(resultTiming(m, kick + 150 * 60000).inTargetWindow, true);
  assert.equal(isResultReady(m, kick + 300 * 60000), true, "missed window still publishes");
  const updater = read("services/newsUpdater.js");
  assert.ok(updater.includes("getMatchStatistics(match.id)"), "final stats checked");
  assert.ok(updater.includes("15 * 60 * 1000"), "15-min poll hits window");
  assert.ok(read("services/newsDataService.js").includes("Detailed final statistics unavailable"), "unavailable labelled");
  assert.ok(read("services/newsContentGenerator.js").includes("Do NOT invent possession, shots, xG"), "no invented stats");
});

test("newsroom expansion: Result filter matches reports and result roundups; sport filter", async () => {
  const { getArticles } = require("../services/newsStorage");
  // File-mode in tests: filter logic exercised via seeded articles if present;
  // unit-check alias behaviour through decorate + source contract instead.
  const storage = read("services/newsStorage.js");
  assert.ok(storage.includes("'match report': ['report', 'result']"));
  assert.ok(storage.includes("aliases.some(x => tags.includes(x))"), "result-tagged roundups match");
  assert.ok(storage.includes("a.sport"), "sport filter");
  assert.equal(typeof getArticles, "function");
});

test("newsroom expansion: other sports cache-only, no invented articles", async () => {
  const { buildOtherSportArticles, collectOtherSportArticles, SPORTS } = require("../services/newsOtherSports");
  const nba = SPORTS.find(x => x.sport === "basketball");
  const built = buildOtherSportArticles(nba, {
    results: [{ home: "Lakers", away: "Celtics", homeScore: 110, awayScore: 104, playedOn: "2027-01-01T00:00:00Z" }],
    fixtures: [{ home: "Knicks", away: "Heat", date: new Date(Date.now() + 86400000).toISOString() }]
  });
  assert.deepEqual(built.map(a => a.type).sort(), ["preview", "report"]);
  assert.ok(built.every(a => a.aiWritten === false && a.source.includes("engine cache")));
  assert.deepEqual(buildOtherSportArticles(nba, null), []);
  const empty = await collectOtherSportArticles({ cache: { get: async () => null } });
  assert.deepEqual(empty.articles, [], "empty cache = unavailable, nothing invented");
  assert.ok(empty.unavailable.includes("basketball"));
  const capped = await collectOtherSportArticles({ cap: 2, cache: { get: async () => ({ data: {
    results: [{ home: "A", away: "B", homeScore: 1, awayScore: 0, playedOn: "2027-01-01T00:00:00Z" }], fixtures: [] } }) } });
  assert.equal(capped.articles.length, 2, "per-run cap");
});
