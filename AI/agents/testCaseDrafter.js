const { isVagueExpected, linksTo } = require("../utilities/domain");
const { Bm25Index } = require("../rag/retriever");
const { learnStyle, styleFor, writeTestCase, splitLines, numbered, isBehaviour, DEFAULT_PRECONDITION } = require("../utilities/testCaseStyle");

const NAME = "Test Case Drafter";
const UNAMBIGUOUS_MIN_SCORE = 0.45;
const UNAMBIGUOUS_MIN_MARGIN = 0.15;
const SIMILAR_MIN_COVERAGE = 0.3; // an existing test case this close to a new criterion lends its own steps
const EXAMPLES_IN_PROMPT = 3;
const TYPE_RANK = { positive: 0, negative: 1, blindspot: 2, dimension: 3 };

const numberSteps = (steps) => numbered(steps);
const titleKey = (title) => String(title || "").toLowerCase().replace(/\s+/g, " ").trim();

// The LLM sees the project's own test cases as examples, so it copies their wording and structure.
function exampleBlock(examples) {
  return examples
    .map((tc, i) => `Example ${i + 1}\nTitle: ${tc.title}\nPre condition: ${tc.preCondition}\nSteps: ${splitLines(tc.steps).join(" | ")}\nExpected: ${splitLines(tc.expectedResult).join(" | ")}`)
    .join("\n\n");
}

async function draftWithLlm(llm, scenario, criterionText, draft, examples) {
  const result = await llm.completeJson(
    "You are a senior OTT QA engineer writing manual test cases exactly as a human tester on this project would. Reply with JSON only.",
    (examples.length ? `Test cases already written by this team (copy their wording, structure and level of detail):\n\n${exampleBlock(examples)}\n\n` : "") +
      `Module: ${scenario.module}\nScenario: ${scenario.title}\nAcceptance criterion: ${criterionText || "(OTT blind-spot scenario)"}\n` +
      `Draft title: ${draft.title}\nDraft steps: ${draft.steps.join(" | ")}\nDraft expected results: ${draft.expectedLines.join(" | ")}\n\n` +
      'Return {"title":"...","steps":["..."],"expected":["..."]}. The title starts like the examples ("To verify ..."). ' +
      "Write short imperative steps, and one expected result per step in the same order, phrased with \"should\". " +
      "The last expected result must be specific and verifiable. Do not add behaviour that is not implied by the scenario."
  );
  const expected = result && (Array.isArray(result.expected) ? result.expected : typeof result.expected === "string" ? splitLines(result.expected) : null);
  if (
    result &&
    typeof result.title === "string" &&
    Array.isArray(result.steps) &&
    result.steps.length &&
    result.steps.length <= 12 &&
    result.steps.every((s) => typeof s === "string" && s.trim()) &&
    expected &&
    expected.length &&
    expected.every((e) => typeof e === "string" && e.trim()) &&
    !isVagueExpected(expected[expected.length - 1])
  ) {
    return {
      title: result.title.trim(),
      steps: result.steps.map((s) => s.trim()),
      expectedLines: expected.map((e) => e.trim()),
      finalExpected: expected[expected.length - 1].trim(),
    };
  }
  return null;
}

// Ask the LLM which candidate criterion a weak test case verifies and for a verifiable expected result.
async function resolveWeakExpectedWithLlm(llm, tc, candidates) {
  const result = await llm.completeJson(
    "You are a QA reviewer. Reply with JSON only.",
    `Test case: ${tc.title}\nSteps: ${tc.steps}\nCurrent expected result: ${tc.expectedResult || "(empty)"}\n` +
      `Candidate acceptance criteria:\n${candidates.map((c) => `${c.id}: ${c.text}`).join("\n")}\n\n` +
      'Return {"criterionId":"<one id from the list>","expected":"<specific verifiable expected result>"}. ' +
      "Use only behaviour stated in the chosen criterion."
  );
  if (
    result &&
    typeof result.criterionId === "string" &&
    typeof result.expected === "string" &&
    candidates.some((c) => c.id === result.criterionId) &&
    !isVagueExpected(result.expected)
  ) {
    return { criterion: candidates.find((c) => c.id === result.criterionId), expected: result.expected.trim() };
  }
  return null;
}

async function run(ctx) {
  const { specs, scenarios, risks, tcHealth, mappings } = ctx.state;
  const riskByReq = new Map(risks.map((r) => [r.reqId, r]));
  const criterionById = new Map();
  specs.forEach((s) => s.criteria.forEach((c) => criterionById.set(c.id, { ...c, reqId: s.reqId })));
  const specByReq = new Map(specs.map((s) => [s.reqId, s]));
  const tcById = new Map(ctx.data.testCases.map((tc) => [tc.tcId, tc]));
  let llmCalls = 0;
  const suggestions = [];
  let counter = 0;

  // 1) New test cases for scenarios that no existing test case covers: highest risk first, then
  //    positive before negative before blind-spot before dimension scenarios.
  const gaps = scenarios
    .filter((s) => s.status === "Uncovered")
    // A note such as "Ad Tags: to be provided via GAM" has no behaviour to break, so a generic failure test would be noise.
    .filter((s) => s.type !== "negative" || !criterionById.has(s.criterionId) || isBehaviour(criterionById.get(s.criterionId)))
    .sort(
      (a, b) =>
        (riskByReq.get(b.reqId)?.score || 0) - (riskByReq.get(a.reqId)?.score || 0) ||
        TYPE_RANK[a.type] - TYPE_RANK[b.type]
    );

  // House style and similar existing test cases come from the project's own suite.
  const styleSource = ctx.data.styleTestCases && ctx.data.styleTestCases.length ? ctx.data.styleTestCases : ctx.data.testCases;
  const profile = learnStyle(styleSource);
  const suiteIndex = new Bm25Index(
    styleSource.map((tc) => ({ id: tc.tcId, text: `${tc.title} ${splitLines(tc.steps).join(" ")}`, meta: tc }))
  );

  // Drafts the user rejected before are not offered again; the next best draft takes the free place.
  const rejected = new Set((ctx.options.rejectedTitles || []).map(titleKey));

  for (const scenario of gaps) {
    if (suggestions.length >= ctx.options.maxSuggestions) break;
    const criterion = criterionById.get(scenario.criterionId);
    const spec = specByReq.get(scenario.reqId);
    const style = styleFor(profile, scenario.module);
    const sameModule = (doc) => !doc.meta.module || doc.meta.module.trim().toLowerCase() === String(scenario.module).trim().toLowerCase();
    const near = criterion && scenario.type !== "blindspot" ? suiteIndex.search(criterion.text, 1, sameModule)[0] : null;
    const similar = near && near.coverage >= SIMILAR_MIN_COVERAGE ? near.doc.meta : null;

    const draft = writeTestCase({
      type: scenario.type,
      criterion,
      module: scenario.module,
      style,
      dimensionName: scenario.dimensionName,
      dimensionValue: scenario.dimensionValue,
      blindSpot: scenario.type === "blindspot" ? { title: scenario.title, steps: scenario.steps, expected: scenario.expected } : null,
      similar,
    });
    if (rejected.has(titleKey(draft.title))) continue;
    let { title, steps, expectedLines, finalExpected } = draft;
    let source = "heuristic";
    let needsClarification = false;

    if (ctx.llm.enabled && llmCalls < ctx.options.llmDraftLimit) {
      const examples = styleSource.filter((tc) => !isVagueExpected(tc.expectedResult)).slice(0, EXAMPLES_IN_PROMPT);
      const drafted = await draftWithLlm(ctx.llm, scenario, criterion && criterion.text, draft, examples);
      if (drafted) {
        ({ title, steps, expectedLines, finalExpected } = drafted);
        source = "llm";
        llmCalls++;
      }
    }
    if (rejected.has(titleKey(title))) continue;
    let expected = numbered(expectedLines);
    if (isVagueExpected(finalExpected)) {
      needsClarification = true;
      expected = `CLARIFY: the source criterion is not measurable ("${criterion ? criterion.text : scenario.title}"). Agree a verifiable expected result with the product owner before execution.`;
    }

    const preCondition = (criterion && criterion.given) || style.preCondition || DEFAULT_PRECONDITION(scenario.module);
    const platform = scenario.type === "dimension" && scenario.dimensionName === "device" ? scenario.dimensionValue : (spec && spec.platform) || "All";

    counter++;
    suggestions.push({
      suggestionId: `NEW-${String(counter).padStart(3, "0")}`,
      type: "New",
      reqId: scenario.reqId,
      criterionId: scenario.criterionId,
      tcId: "",
      module: scenario.module,
      title,
      preCondition,
      platform,
      steps: numberSteps(steps),
      expectedResult: expected,
      priority: `P${spec ? spec.priority : 3}`,
      scenarioId: scenario.id,
      scenarioType: scenario.type,
      rationale: `Uncovered ${scenario.type} scenario${scenario.source ? ` (OTT blind spot ${scenario.source})` : ""} for ${scenario.reqId}.${similar ? ` Steps follow the existing test case ${similar.tcId}.` : ""}`,
      estMinutes: ctx.options.defaultTcMinutes,
      source,
      needsClarification,
    });
  }

  // 2) Existing test cases with a vague or missing expected result. A rewrite is proposed only when the
  //    matching criterion is unambiguous (or the LLM picks one from the candidates); otherwise the case is
  //    flagged for human review with the candidate criteria, so we never rewrite against the wrong criterion.
  for (const health of tcHealth.filter((h) => h.issues.some((i) => ["VAGUE_EXPECTED", "MISSING_EXPECTED"].includes(i)))) {
    const tc = tcById.get(health.tcId);
    const mapped = mappings
      .filter((m) => m.tcId === tc.tcId && m.method !== "borderline")
      .sort((a, b) => b.confidence - a.confidence);
    const candidateIds = [
      ...new Set([
        ...mapped.map((m) => m.criterionId),
        ...specs.filter((s) => linksTo(tc, s)).flatMap((s) => s.criteria.map((c) => c.id)),
      ]),
    ];
    const candidates = candidateIds.map((id) => criterionById.get(id)).filter(Boolean);
    if (!candidates.length) continue;

    // Score every candidate criterion for this test case; rewrite only if one clearly wins.
    const scored = candidates
      .map((c) => {
        const hit = (ctx.state.criterionHits[c.id] || []).find((h) => h.tc.tcId === tc.tcId);
        return { criterion: c, score: hit ? hit.coverage : 0 };
      })
      .sort((a, b) => b.score - a.score);
    let chosen = null;
    let proposed = "";
    let source = "heuristic";
    if (
      candidates.length === 1 ||
      (scored[0].score >= UNAMBIGUOUS_MIN_SCORE && scored[0].score - (scored[1] ? scored[1].score : 0) >= UNAMBIGUOUS_MIN_MARGIN)
    ) {
      chosen = scored[0].criterion;
    }
    if (chosen) proposed = chosen.then || chosen.text;

    if ((!chosen || isVagueExpected(proposed)) && ctx.llm.enabled) {
      const resolved = await resolveWeakExpectedWithLlm(ctx.llm, tc, candidates);
      if (resolved) {
        llmCalls++;
        chosen = resolved.criterion;
        proposed = resolved.expected;
        source = "llm";
      }
    }
    counter++;
    if (chosen && !isVagueExpected(proposed)) {
      suggestions.push({
        suggestionId: `UPD-${String(counter).padStart(3, "0")}`,
        type: "Update",
        reqId: chosen.reqId,
        criterionId: chosen.id,
        tcId: tc.tcId,
        module: tc.module,
        title: tc.title,
        steps: tc.steps,
        expectedResult: proposed,
        priority: `P${tc.priority}`,
        scenarioId: "",
        scenarioType: "",
        rationale: `Expected result "${tc.expectedResult || "(empty)"}" is not verifiable; aligned to criterion ${chosen.id}.`,
        estMinutes: 0,
        source,
        needsClarification: false,
      });
    } else {
      suggestions.push({
        suggestionId: `REV-${String(counter).padStart(3, "0")}`,
        type: "Review",
        reqId: candidates[0].reqId,
        criterionId: "",
        tcId: tc.tcId,
        module: tc.module,
        title: tc.title,
        steps: tc.steps,
        expectedResult: tc.expectedResult,
        priority: `P${tc.priority}`,
        scenarioId: "",
        scenarioType: "",
        rationale: `Expected result "${tc.expectedResult || "(empty)"}" is not verifiable and the matching criterion is ambiguous. Candidates: ${candidates.map((c) => `${c.id} (${c.text})`).join("; ")}`,
        estMinutes: 0,
        source: "heuristic",
        needsClarification: true,
      });
    }
  }

  // Merged view: original suite + updates + new cases, each flagged for review.
  const changeByTc = new Map(suggestions.filter((s) => s.type !== "New").map((s) => [s.tcId, s]));
  const updated = ctx.data.testCases.map((tc) => {
    const change = changeByTc.get(tc.tcId);
    const isUpdate = change && change.type === "Update";
    return {
      tc_id: tc.tcId,
      title: tc.title,
      pre_condition: tc.preCondition,
      steps: tc.steps,
      expected_result: isUpdate ? change.expectedResult : tc.expectedResult,
      module: tc.module,
      priority: `P${tc.priority}`,
      linked_req: isUpdate && !tc.linkedReqs.length ? change.reqId : tc.linkedReqs.join(", "),
      last_status: tc.lastStatus,
      change_status: change ? (isUpdate ? "Updated" : "Needs Review") : "Unchanged",
      change_note: change ? change.rationale : "",
    };
  });
  suggestions
    .filter((s) => s.type === "New")
    .forEach((s) =>
      updated.push({
        tc_id: s.suggestionId,
        title: s.title,
        pre_condition: s.preCondition,
        steps: s.steps,
        expected_result: s.expectedResult,
        module: s.module,
        priority: s.priority,
        linked_req: s.reqId,
        last_status: "Not Run",
        change_status: "New",
        change_note: s.rationale,
      })
    );

  ctx.state.suggestions = suggestions;
  ctx.state.updatedTestCases = updated;
  const count = (type) => suggestions.filter((s) => s.type === type).length;
  return {
    summary: `Drafted ${count("New")} new test cases, ${count("Update")} updates and ${count("Review")} review flags for human approval.`,
    llmCalls,
  };
}

module.exports = { name: NAME, run };
