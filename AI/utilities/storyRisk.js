// Portfolio-aware risk for a NEW user story, plus short answers about the stories the team already tracks.
// Works on a finished pipeline context in which the new story was analysed together with the tracked stories and
// their test cases, so every number comes from the user's own data. Pure functions, no I/O.

const { Bm25Index } = require("../rag/retriever");
const { band } = require("../agents/riskAssessor");
const { moduleCriticality, splitPlatforms } = require("./domain");
const { similarity, changedWords } = require("./requirementDiff");
const { tokenize, clamp, truncate } = require("./textUtil");

// Maximum points per factor; they add up to 100. Shown with the score so reviewers can challenge or tune them.
const WEIGHTS = { impact: 25, neighbourhood: 25, quality: 20, complexity: 12, effort: 8, conflicts: 10 };
const RELATED_MIN = 0.3; // relatedness (0..1, plus a bonus for the same module) needed to call a story related
const SAME_MODULE_BONUS = 0.2;
const MAX_RELATED = 5;
const MAX_REGRESSION = 12;
const MAX_CONFLICTS = 4;
const OVERLAP_MIN = 0.5; // two criteria this alike are compared word by word
const DUPLICATE_MIN = 0.8;
const NEGATIONS = new Set(["not", "no", "never", "without", "cannot", "cant", "wont", "dont", "doesnt", "isnt", "arent"]);
const KIND_RANK = { conflict: 0, duplicate: 1, overlap: 2 };

const storyOf = (spec) => spec.parentId || spec.reqId;
const sameModule = (a, b) => {
  const left = new Set(tokenize(a));
  return tokenize(b).some((t) => left.has(t));
};

// Every story in the run with the numbers the rest of this file needs.
function groupStories(ctx) {
  const { specs, risks, criterionRows, execSummary } = ctx.state;
  const riskByReq = new Map(risks.map((r) => [r.reqId, r]));
  const stories = new Map();
  specs.forEach((spec) => {
    const id = storyOf(spec);
    if (!stories.has(id)) stories.set(id, { id, module: spec.module, platform: spec.platform, priority: spec.priority, description: spec.description, specs: [], criteria: [] });
    const story = stories.get(id);
    story.specs.push(spec);
    spec.criteria.forEach((c) => story.criteria.push({ id: c.id, text: c.text, specId: spec.reqId }));
  });
  stories.forEach((story) => {
    const specIds = new Set(story.specs.map((s) => s.reqId));
    const rows = criterionRows.filter((c) => specIds.has(c.reqId));
    const tcIds = new Set(rows.flatMap((c) => c.tcIds));
    ctx.data.testCases.filter((tc) => tc.linkedReqs.some((id) => id === story.id || specIds.has(id))).forEach((tc) => tcIds.add(tc.tcId));
    story.rows = rows;
    story.tcIds = [...tcIds].filter((id) => execSummary.tcStats[id]);
    story.failingIds = story.tcIds.filter((id) => execSummary.tcStats[id].latestStatus === "Fail");
    const storyRisks = story.specs.map((s) => riskByReq.get(s.reqId)).filter(Boolean);
    const top = storyRisks.slice().sort((a, b) => b.score - a.score)[0];
    story.score = top ? top.score : 0;
    story.band = top ? top.band : "Low";
    story.impact = top ? top.impact : 0;
    story.evidence = top ? top.evidence : [];
    story.covered = rows.filter((c) => c.status === "Covered").length;
    story.text = [story.module, story.description, ...story.criteria.map((c) => c.text)].join(" ");
  });
  return stories;
}

// How a new criterion differs from the closest wording already used by another story.
function findConflicts(mine, others) {
  const found = [];
  mine.criteria.forEach((n) => {
    let best = null;
    others.forEach((o) =>
      o.criteria.forEach((e) => {
        const sim = similarity(n.text, e.text);
        if (sim >= OVERLAP_MIN && (!best || sim > best.sim)) best = { sim, story: o, e };
      })
    );
    if (!best) return;
    const { removedWords, addedWords } = changedWords(best.e.text, n.text);
    const changed = [...removedWords, ...addedWords];
    const numberDiff = changed.some((w) => /\d/.test(w));
    const negationDiff = changed.some((w) => NEGATIONS.has(w.replace(/['\u2019]/g, "")));
    const kind = numberDiff || negationDiff ? "conflict" : best.sim >= DUPLICATE_MIN ? "duplicate" : "overlap";
    found.push({ kind, similarity: Math.round(best.sim * 100), newCriterion: n.text, storyId: best.story.id, existingCriterion: best.e.text, removedWords, addedWords });
  });
  return found.sort((a, b) => KIND_RANK[a.kind] - KIND_RANK[b.kind] || b.similarity - a.similarity).slice(0, MAX_CONFLICTS);
}

function describeConflict(c) {
  const parts = [];
  if (c.removedWords.length) parts.push(`${c.storyId} says: ${c.removedWords.slice(0, 5).join(" ")}`);
  if (c.addedWords.length) parts.push(`the new story says: ${c.addedWords.slice(0, 5).join(" ")}`);
  return parts.join("; ");
}

function assessNewStory(ctx, newId, { derived = false } = {}) {
  const stories = groupStories(ctx);
  const mine = stories.get(newId);
  if (!mine) throw new Error(`Story ${newId} was not analysed.`);
  const others = [...stories.values()].filter((s) => s.id !== newId);
  const { execSummary, scenarios, suggestions } = ctx.state;
  const tcById = new Map(ctx.data.testCases.map((tc) => [tc.tcId, tc]));

  // 1) Related stories: shared wording (BM25 over each story's text, and the closest pair of criteria) and shared module.
  const index = new Bm25Index(others.map((s) => ({ id: s.id, text: s.text, meta: s })));
  const textCoverage = new Map(index.search(mine.text, others.length || 1).map((h) => [h.doc.id, h.coverage]));
  const myTokens = new Set(tokenize(mine.text));
  const related = others
    .map((o) => {
      let best = 0;
      mine.criteria.forEach((n) => o.criteria.forEach((e) => (best = Math.max(best, similarity(n.text, e.text)))));
      const relatedness = Math.max(textCoverage.get(o.id) || 0, best);
      const sameMod = sameModule(o.module, mine.module);
      return {
        story: o,
        relatedness,
        sameModule: sameMod,
        rank: relatedness + (sameMod ? SAME_MODULE_BONUS : 0),
        shared: [...new Set(tokenize(o.text).filter((t) => myTokens.has(t)))].sort((a, b) => b.length - a.length).slice(0, 5),
      };
    })
    .filter((r) => r.rank >= RELATED_MIN)
    .sort((a, b) => b.rank - a.rank)
    .slice(0, MAX_RELATED);

  // 2) Wording conflicts and duplicates against every other story.
  const conflicts = findConflicts(mine, others);

  // 3) Factors.
  const myRisk = mine.specs.map((s) => ctx.state.risks.find((r) => r.reqId === s.reqId)).filter(Boolean);
  const myRows = mine.rows;
  const smells = mine.specs.flatMap((s) => s.smells);
  const criticality = moduleCriticality(ctx.knowledge, mine.module, mine.description);
  const relatedFailing = [...new Set(related.flatMap((r) => r.story.failingIds))];
  const top = related
    .map((r) => ({ r, s: (r.story.score / 100) * Math.min(1, 0.5 + r.relatedness) }))
    .sort((a, b) => b.s - a.s)[0];
  const smellScore = smells.reduce((sum, s) => sum + (s.severity === "High" ? 2 : 1), 0) + (derived ? 2 : 0);
  const platforms = splitPlatforms(mine.platform);
  const blindSpots = scenarios.filter((s) => s.type === "blindspot" && mine.specs.some((sp) => sp.reqId === s.reqId));
  const dimensions = new Set(mine.specs.flatMap((s) => s.dimensions.map((d) => d.name)));
  const uncovered = myRows.filter((c) => c.status === "Uncovered").length;
  const partial = myRows.filter((c) => c.status === "Partial").length;
  const hardConflicts = conflicts.filter((c) => c.kind !== "overlap").length;
  const portion = (n, full) => clamp(n / full, 0, 1);

  const factor = (key, label, fraction, detail) => ({ key, label, points: Math.round(WEIGHTS[key] * clamp(fraction, 0, 1)), max: WEIGHTS[key], detail });
  const factors = [
    factor("impact", "Business impact", myRisk.length ? Math.max(...myRisk.map((r) => r.impact)) : 0, `Priority P${mine.priority}, module "${mine.module}" (criticality ${criticality} of 5).`),
    factor(
      "neighbourhood",
      "Risky neighbours",
      (top ? top.s : 0) + Math.min(0.3, 0.1 * relatedFailing.length),
      related.length
        ? `${related.length} related stor${related.length === 1 ? "y" : "ies"}; ${top.r.story.id} is ${top.r.story.band} risk (${top.r.story.score}).${relatedFailing.length ? ` ${relatedFailing.length} related test case(s) failing: ${relatedFailing.slice(0, 4).join(", ")}.` : ""}`
        : "No related story found in your tracked stories."
    ),
    factor(
      "quality",
      "Requirement quality",
      portion(smellScore, 4),
      smells.length || derived
        ? [derived ? "No acceptance criteria were given, so they were derived from the story." : "", smells.length ? `${smells.length} unclear point(s) found.` : ""].filter(Boolean).join(" ")
        : "Acceptance criteria are specific."
    ),
    factor(
      "complexity",
      "Size and reach",
      (portion(mine.criteria.length, 6) + portion(platforms.length, 3) + portion(blindSpots.length, 3) + portion(dimensions.size, 3)) / 4,
      `${mine.criteria.length} criteria, ${platforms.length || "no"} named platform(s), ${blindSpots.length} OTT blind spot(s)${blindSpots.length ? `: ${blindSpots.slice(0, 3).map((b) => truncate(b.title, 60)).join("; ")}` : ""}.`
    ),
    factor("effort", "Test effort", myRows.length ? (uncovered + partial * 0.5) / myRows.length : 1, `${uncovered} of ${myRows.length} criteria have no existing test case${partial ? `, ${partial} only partly` : ""}.`),
    factor("conflicts", "Wording conflicts", portion(hardConflicts, 2), hardConflicts ? `${hardConflicts} criterion(s) conflict with or duplicate another story.` : "No conflicts with tracked stories."),
  ];
  const score = factors.reduce((sum, f) => sum + f.points, 0);

  // 4) Existing test cases worth re-running: those that already touch this story's behaviour, then related stories' tests.
  const regression = new Map();
  const addTest = (tcId, reason, story) => {
    if (!tcById.has(tcId) || regression.has(tcId)) return;
    regression.set(tcId, { tcId, title: tcById.get(tcId).title, status: execSummary.tcStats[tcId].latestStatus, story, reason });
  };
  myRows.filter((c) => c.status === "Covered").forEach((c) => c.tcIds.forEach((id) => addTest(id, `Already checks: "${truncate(c.criterion, 70)}"`, newId)));
  related.forEach((r) => r.story.tcIds.forEach((id) => addTest(id, `Covers related story ${r.story.id}`, r.story.id)));
  const regressionList = [...regression.values()].sort((a, b) => (b.status === "Fail") - (a.status === "Fail"));

  // 5) What to do next, most urgent first.
  const myIds = new Set(mine.specs.map((s) => s.reqId));
  const newTests = suggestions.filter((s) => s.type === "New" && myIds.has(s.reqId)).length;
  const questions = [
    ...conflicts.filter((c) => c.kind !== "overlap").map((c) => `${c.kind === "duplicate" ? "Possible duplicate of" : "Conflicts with"} ${c.storyId}: "${truncate(c.newCriterion, 80)}" (${describeConflict(c) || "same wording"}). Which one is right?`),
    ...smells.slice(0, 3).map((s) => s.detail),
  ];
  const actions = [];
  if (relatedFailing.length) actions.push(`Triage the failing related test case(s) first: ${relatedFailing.slice(0, 5).join(", ")}.`);
  if (hardConflicts) actions.push(`Settle ${hardConflicts} wording conflict(s) or duplicate(s) with the product owner before development starts.`);
  if (smells.length || derived) actions.push(derived ? "Ask for written acceptance criteria; the ones shown were derived from the story." : `Clarify ${smells.length} unclear point(s) with the product owner.`);
  if (regressionList.length) actions.push(`Plan regression: re-run ${regressionList.length} existing test case(s) that touch the same behaviour${regressionList.some((t) => t.status === "Fail") ? " (some are failing now)" : ""}.`);
  if (newTests) actions.push(`Draft ${newTests} new test case(s) for this story.`);
  if (!actions.length) actions.push("No blocking concern found. Track the story and draft its test cases.");

  return {
    risk: { score, band: band(score), factors },
    related: related.map((r) => ({
      reqId: r.story.id,
      module: r.story.module,
      relatedness: Math.round(r.relatedness * 100),
      sameModule: r.sameModule,
      score: r.story.score,
      band: r.story.band,
      tests: r.story.tcIds.length,
      failing: r.story.failingIds.length,
      shared: r.shared,
    })),
    conflicts: conflicts.map((c) => ({ ...c, detail: describeConflict(c) })),
    regression: regressionList.slice(0, MAX_REGRESSION),
    regressionTotal: regressionList.length,
    questions,
    actions,
    newTestCases: newTests,
    criteria: mine.criteria.map((c) => c.text),
  };
}

// ---------- short answers about the tracked stories ----------
function portfolioOverview(ctx) {
  const stories = [...groupStories(ctx).values()].sort((a, b) => b.score - a.score);
  const rows = stories.map((s) => ({
    reqId: s.id,
    module: s.module,
    priority: `P${s.priority}`,
    score: s.score,
    band: s.band,
    criteria: s.criteria.length,
    coveragePct: s.rows.length ? Math.round((s.covered / s.rows.length) * 100) : 0,
    tests: s.tcIds.length,
    failing: s.failingIds.length,
    why: s.evidence[0] || "",
  }));
  return {
    stories: rows,
    tests: ctx.data.testCases.length,
    highRisk: rows.filter((r) => r.band === "Critical" || r.band === "High").length,
    failing: ctx.state.execSummary.failing.length,
  };
}

function coverageGaps(ctx, limit = 10) {
  const stories = groupStories(ctx);
  const storyBySpec = new Map();
  stories.forEach((s) => s.specs.forEach((sp) => storyBySpec.set(sp.reqId, s)));
  const all = ctx.state.criterionRows
    .filter((c) => c.status !== "Covered")
    .map((c) => {
      const s = storyBySpec.get(c.reqId);
      return { reqId: s ? s.id : c.reqId, criterion: c.criterion, status: c.status, score: s ? s.score : 0 };
    })
    .sort((a, b) => b.score - a.score);
  return { total: all.length, items: all.slice(0, limit) };
}

function failingTests(ctx) {
  const stories = [...groupStories(ctx).values()];
  const tcById = new Map(ctx.data.testCases.map((tc) => [tc.tcId, tc]));
  return ctx.state.execSummary.failing.map((tcId) => ({
    tcId,
    title: tcById.get(tcId).title,
    reqIds: stories.filter((s) => s.tcIds.includes(tcId)).map((s) => s.id),
    defect: ctx.state.execSummary.tcStats[tcId].lastDefectId,
  }));
}

function storyDetail(ctx, reqId) {
  const story = groupStories(ctx).get(reqId);
  if (!story) return null;
  const tcById = new Map(ctx.data.testCases.map((tc) => [tc.tcId, tc]));
  return {
    reqId: story.id,
    module: story.module,
    priority: `P${story.priority}`,
    score: story.score,
    band: story.band,
    evidence: story.evidence,
    failing: story.failingIds.length,
    criteria: story.rows.map((c) => ({
      criterion: c.criterion,
      status: c.status,
      tests: c.tcIds.filter((id) => tcById.has(id)).map((id) => `${id}: ${ctx.state.execSummary.tcStats[id].latestStatus}`),
    })),
  };
}

module.exports = { assessNewStory, portfolioOverview, coverageGaps, failingTests, storyDetail, groupStories, findConflicts, WEIGHTS };
