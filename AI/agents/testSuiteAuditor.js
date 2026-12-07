const { Bm25Index } = require("../rag/retriever");
const { isVagueExpected, hasNegativeIntent, linksTo, moduleCompatible } = require("../utilities/domain");
const { tokenize, jaccard } = require("../utilities/textUtil");

const NAME = "Test Suite Auditor";
const LINKED_MIN_COVERAGE = 0.45;
const SEMANTIC_MIN_COVERAGE = 0.45;
const SEMANTIC_ANY_MODULE_COVERAGE = 0.7;
const BORDERLINE_MIN_COVERAGE = 0.3;
const NEGATIVE_MISMATCH_PENALTY = 0.6;
const DUPLICATE_THRESHOLD = 0.8;
const MAX_MAPPINGS_PER_CRITERION = 3;
const SCENARIO_MIN_COVERAGE = 0.5;

const tcText = (tc) => `${tc.title} ${tc.preCondition} ${tc.steps} ${tc.expectedResult} ${tc.module}`;

const MISMATCH_MAX_OVERLAP = 0.25; // share of title words found in the steps and expected result
const MISMATCH_MIN_TITLE_WORDS = 8; // short titles are too thin to judge
const MISMATCH_SKIP_WORDS = new Set(["verify", "user", "users", "should", "shall", "will", "case", "able"]);
const MAX_MISSING_WORDS_SHOWN = 6;

// Steps and expected result reduced to letters and digits, so copy-pasted cases compare equal despite spacing or numbering.
const bodyKey = (tc) => {
  const clean = (text) => String(text || "").toLowerCase().replace(/\s*\d+\s*[.)]\s*/g, " ").replace(/[^a-z0-9]+/g, " ").trim();
  const steps = clean(tc.steps);
  const expected = clean(tc.expectedResult);
  return steps && expected ? `${steps}##${expected}` : "";
};

// A long title whose words hardly appear in the steps or expected result: the title promises something the case does not check.
function titleMismatch(tc) {
  const words = [...new Set((String(tc.title).toLowerCase().match(/[a-z0-9]+/g) || []).filter((w) => w.length > 2))];
  const checked = words.filter((w) => {
    const t = tokenize(w)[0];
    return t && !MISMATCH_SKIP_WORDS.has(w);
  });
  if (checked.length < MISMATCH_MIN_TITLE_WORDS) return null;
  const body = new Set(tokenize(`${tc.steps} ${tc.expectedResult}`));
  const missing = checked.filter((w) => !body.has(tokenize(w)[0]));
  const overlap = 1 - missing.length / checked.length;
  return overlap < MISMATCH_MAX_OVERLAP ? { overlap, missing: missing.slice(0, MAX_MISSING_WORDS_SHOWN) } : null;
}

// Two-way match score: how much of the criterion the test text covers (BM25 coverage) and how much of the
// test title is about the criterion. The harmonic mean needs both, which cuts false matches that share only
// generic words such as "playback" or "start".
function matchScore(forwardCoverage, tcTitle, criterionText) {
  const criterionTokens = new Set(tokenize(criterionText));
  const titleTokens = [...new Set(tokenize(tcTitle))];
  if (!titleTokens.length || !forwardCoverage) return 0;
  const reverse = titleTokens.filter((t) => criterionTokens.has(t)).length / titleTokens.length;
  if (!reverse) return 0;
  const harmonic = (2 * forwardCoverage * reverse) / (forwardCoverage + reverse);
  // A failure-path test ("invalid password") should not match a happy-path criterion, or vice versa.
  return hasNegativeIntent(tcTitle) === hasNegativeIntent(criterionText) ? harmonic : harmonic * NEGATIVE_MISMATCH_PENALTY;
}

function summarizeExecutions(testCases, executions) {
  const byTc = {};
  executions.forEach((e, order) => {
    if (!e.tcId) return;
    (byTc[e.tcId] = byTc[e.tcId] || []).push({ ...e, order });
  });

  const tcStats = {};
  testCases.forEach((tc) => {
    const runs = (byTc[tc.tcId] || []).slice().sort((a, b) => {
      const da = Date.parse(a.executedOn);
      const db = Date.parse(b.executedOn);
      if (!Number.isNaN(da) && !Number.isNaN(db) && da !== db) return da - db;
      return a.order - b.order;
    });
    const executed = runs.filter((r) => r.status === "Pass" || r.status === "Fail");
    const fails = executed.filter((r) => r.status === "Fail").length;
    let flips = 0;
    for (let i = 1; i < executed.length; i++) if (executed[i].status !== executed[i - 1].status) flips++;
    const durations = runs.map((r) => r.durationMin).filter((d) => d > 0);
    tcStats[tc.tcId] = {
      latestStatus: runs.length ? runs[runs.length - 1].status : tc.lastStatus,
      runs: runs.length,
      fails,
      failRate: executed.length ? fails / executed.length : 0,
      flaky: flips >= 2,
      avgDurationMin: durations.length ? durations.reduce((a, b) => a + b, 0) / durations.length : 0,
      lastDefectId: [...runs].reverse().map((r) => r.defectId).find(Boolean) || "",
    };
  });

  const count = (list) => ({
    total: list.length,
    pass: list.filter((tc) => tcStats[tc.tcId].latestStatus === "Pass").length,
    fail: list.filter((tc) => tcStats[tc.tcId].latestStatus === "Fail").length,
    blocked: list.filter((tc) => tcStats[tc.tcId].latestStatus === "Blocked").length,
    notRun: list.filter((tc) => tcStats[tc.tcId].latestStatus === "Not Run").length,
  });
  const withRate = (c) => ({ ...c, passRate: c.total - c.notRun ? c.pass / (c.total - c.notRun) : 0 });

  const modules = [...new Set(testCases.map((tc) => tc.module))].sort();
  return {
    tcStats,
    totals: withRate(count(testCases)),
    byModule: modules.map((module) => ({ module, ...withRate(count(testCases.filter((tc) => tc.module === module))) })),
    failing: testCases.filter((tc) => tcStats[tc.tcId].latestStatus === "Fail").map((tc) => tc.tcId),
    flaky: testCases.filter((tc) => tcStats[tc.tcId].flaky).map((tc) => tc.tcId),
    neverRun: testCases.filter((tc) => tcStats[tc.tcId].latestStatus === "Not Run").map((tc) => tc.tcId),
  };
}

async function verifyBorderline(llm, criterion, tc) {
  const result = await llm.completeJson(
    "You are a QA reviewer. Reply with JSON only.",
    `Acceptance criterion: ${criterion.text}\nTest case title: ${tc.title}\nSteps: ${tc.steps}\n` +
      `Expected result: ${tc.expectedResult}\n\nDoes this test case verify the acceptance criterion? ` +
      'Reply {"covers": true|false}.'
  );
  return result && typeof result.covers === "boolean" ? result.covers : null;
}

async function run(ctx) {
  const { testCases, executions } = ctx.data;
  const { specs, scenarios } = ctx.state;
  const reqIds = new Set(specs.flatMap((s) => [s.reqId, s.parentId]).filter(Boolean));
  const knownModules = [...new Set(specs.map((s) => s.module))];
  const index = new Bm25Index(testCases.map((tc) => ({ id: tc.tcId, text: tcText(tc), meta: tc })));
  let llmCalls = 0;

  const mappings = [];
  const criterionRows = [];
  const criterionHits = {};

  for (const spec of specs) {
    for (const criterion of spec.criteria) {
      const hits = index
        .search(criterion.text, testCases.length || 1)
        .map((h) => ({ ...h, coverage: matchScore(h.coverage, h.doc.meta.title, criterion.text) }))
        .filter((h) => h.coverage > 0)
        .sort((a, b) => b.coverage - a.coverage);
      criterionHits[criterion.id] = hits.map((h) => ({ tc: h.doc.meta, coverage: h.coverage }));
      const covering = [];
      const borderline = [];
      for (const hit of hits) {
        const tc = hit.doc.meta;
        const linked = linksTo(tc, spec);
        const sameModule = moduleCompatible(tc.module, spec.module, knownModules);
        if (linked && (hit.coverage >= LINKED_MIN_COVERAGE || spec.criteria.length === 1)) {
          covering.push({ tc, method: "linked", confidence: Math.max(hit.coverage, 0.7) });
        } else if (
          hit.coverage >= SEMANTIC_MIN_COVERAGE &&
          (sameModule || hit.coverage >= SEMANTIC_ANY_MODULE_COVERAGE)
        ) {
          covering.push({ tc, method: "semantic", confidence: hit.coverage });
        } else if (hit.coverage >= BORDERLINE_MIN_COVERAGE && sameModule) {
          borderline.push({ tc, method: "borderline", confidence: hit.coverage });
        }
      }
      if (ctx.llm.enabled) {
        for (const candidate of borderline.slice(0, 2)) {
          const verdict = await verifyBorderline(ctx.llm, criterion, candidate.tc);
          if (verdict !== null) llmCalls++;
          if (verdict === true) covering.push({ ...candidate, method: "semantic+llm" });
        }
      }
      const chosen = covering.sort((a, b) => b.confidence - a.confidence).slice(0, MAX_MAPPINGS_PER_CRITERION);
      const usableBorderline = borderline.filter((b) => !chosen.some((c) => c.tc.tcId === b.tc.tcId));
      [...chosen, ...usableBorderline.slice(0, 1)].forEach((m) =>
        mappings.push({
          reqId: spec.reqId,
          criterionId: criterion.id,
          tcId: m.tc.tcId,
          method: m.method,
          confidence: Number(m.confidence.toFixed(2)),
        })
      );
      const status = chosen.length ? "Covered" : borderline.length ? "Partial" : "Uncovered";
      criterionRows.push({
        reqId: spec.reqId,
        area: spec.area,
        criterionId: criterion.id,
        module: spec.module,
        criterion: criterion.text,
        status,
        tcIds: chosen.map((c) => c.tc.tcId),
      });
    }
  }

  // Scenario-level coverage.
  const specByReq = new Map(specs.map((s) => [s.reqId, s]));
  scenarios.forEach((scenario) => {
    const spec = specByReq.get(scenario.reqId);
    const criterionRow = criterionRows.find((c) => c.criterionId === scenario.criterionId);
    const related = (criterionHits[scenario.criterionId] || []).filter(
      (h) =>
        h.coverage >= LINKED_MIN_COVERAGE &&
        (!spec || moduleCompatible(h.tc.module, spec.module, knownModules) || linksTo(h.tc, spec))
    );
    let coveredBy = [];
    if (scenario.type === "positive") {
      coveredBy = criterionRow && criterionRow.status === "Covered" ? criterionRow.tcIds : [];
    } else if (scenario.type === "negative") {
      coveredBy = related.filter((h) => hasNegativeIntent(tcText(h.tc))).map((h) => h.tc.tcId);
    } else if (scenario.type === "dimension") {
      const valueTokens = tokenize(scenario.dimensionValue);
      coveredBy = related
        .filter((h) => {
          const tokens = new Set(tokenize(tcText(h.tc)));
          const hit = valueTokens.filter((t) => tokens.has(t)).length;
          return valueTokens.length && hit / valueTokens.length >= 0.5;
        })
        .map((h) => h.tc.tcId);
    } else {
      coveredBy = index
        .search(scenario.title, 3)
        .filter((h) => h.coverage >= SCENARIO_MIN_COVERAGE)
        .map((h) => h.doc.id);
    }
    scenario.status = coveredBy.length ? "Covered" : "Uncovered";
    scenario.coveredBy = coveredBy.slice(0, 3);
  });

  // Test case health.
  // A borderline match still shows the test case relates to the requirements, so it is not an orphan.
  const mappedTcIds = new Set(mappings.map((m) => m.tcId));
  const titleStepTokens = testCases.map((tc) => tokenize(`${tc.title} ${tc.steps}`));
  const tcHealth = testCases.map((tc, i) => {
    const issues = [];
    const details = [];
    if (!tc.steps) issues.push("MISSING_STEPS");
    if (!tc.expectedResult) issues.push("MISSING_EXPECTED");
    else if (isVagueExpected(tc.expectedResult)) {
      issues.push("VAGUE_EXPECTED");
      details.push(`Expected result "${tc.expectedResult}" is not verifiable.`);
    }
    let duplicateOf = -1;
    for (let j = 0; j < i; j++) {
      if (jaccard(titleStepTokens[i], titleStepTokens[j]) >= DUPLICATE_THRESHOLD) {
        issues.push("DUPLICATE");
        details.push(`Near-duplicate of ${testCases[j].tcId}.`);
        duplicateOf = j;
        break;
      }
    }
    // Different title, identical steps and expected result: usually a copy-paste where the new case was never rewritten.
    const key = bodyKey(tc);
    if (key && duplicateOf < 0) {
      const original = testCases.findIndex((other, j) => j < i && bodyKey(other) === key);
      if (original >= 0) {
        issues.push("SAME_STEPS");
        details.push(`Steps and expected result are identical to ${testCases[original].tcId}, but the title is different, so this case does not check what its title says.`);
      }
    }
    const mismatch = titleMismatch(tc);
    if (mismatch && !issues.includes("SAME_STEPS")) {
      issues.push("TITLE_MISMATCH");
      details.push(`Only ${Math.round(mismatch.overlap * 100)}% of the words in the title appear in the steps or expected result (missing: ${mismatch.missing.join(", ")}).`);
    }
    const badLinks = tc.linkedReqs.filter((r) => !reqIds.has(r));
    if (badLinks.length) {
      issues.push("INVALID_LINK");
      details.push(`Links to unknown requirement(s): ${badLinks.join(", ")}.`);
    }
    const validLinks = tc.linkedReqs.filter((r) => reqIds.has(r));
    if (!mappedTcIds.has(tc.tcId) && !validLinks.length) {
      issues.push("ORPHAN");
      details.push("Not linked to, and not semantically matched with, any acceptance criterion.");
    }
    return { tcId: tc.tcId, module: tc.module, title: tc.title, issues, details };
  });

  ctx.state.mappings = mappings;
  ctx.state.criterionRows = criterionRows;
  ctx.state.criterionHits = criterionHits;
  ctx.state.tcHealth = tcHealth;
  ctx.state.execSummary = summarizeExecutions(testCases, executions);

  const covered = criterionRows.filter((c) => c.status === "Covered").length;
  const uncovered = criterionRows.filter((c) => c.status === "Uncovered").length;
  const unhealthy = tcHealth.filter((t) => t.issues.length).length;
  return {
    summary:
      `Mapped ${testCases.length} test cases to ${criterionRows.length} criteria: ${covered} covered, ` +
      `${uncovered} uncovered; ${unhealthy} test cases have quality issues; ` +
      `${ctx.state.execSummary.totals.fail} failing in the latest run.`,
    llmCalls,
  };
}

module.exports = { name: NAME, run, summarizeExecutions };
