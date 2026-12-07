const { isVagueExpected } = require("../utilities/domain");

const NAME = "Critic";

// Groundedness gate: nothing reaches the report unless it traces back to a real requirement,
// criterion or test case. Ungrounded items are removed (repaired) and reported.
async function run(ctx) {
  const { specs } = ctx.state;
  const issues = [];
  const repaired = { scenarios: 0, mappings: 0, suggestions: 0 };
  const add = (check, detail) => issues.push({ check, detail });

  const criteriaByReq = new Map(specs.map((s) => [s.reqId, new Set(s.criteria.map((c) => c.id))]));
  const tcIds = new Set(ctx.data.testCases.map((tc) => tc.tcId));

  const validScenario = (s) => {
    let failure = null;
    if (!criteriaByReq.has(s.reqId)) {
      failure = ["SCENARIO_UNKNOWN_REQUIREMENT", `${s.id} cites unknown requirement ${s.reqId}.`];
    } else if (s.criterionId && !criteriaByReq.get(s.reqId).has(s.criterionId)) {
      failure = ["SCENARIO_UNKNOWN_CRITERION", `${s.id} cites unknown criterion ${s.criterionId}.`];
    } else if (!s.criterionId && !s.source) {
      failure = ["SCENARIO_UNGROUNDED", `${s.id} has neither a criterion nor a knowledge-pack source.`];
    } else if (!s.steps || !s.steps.length || !s.expected) {
      failure = ["SCENARIO_INCOMPLETE", `${s.id} has no steps or expected result.`];
    }
    if (failure) add(failure[0], failure[1]);
    return !failure;
  };
  const before = ctx.state.scenarios.length;
  ctx.state.scenarios = ctx.state.scenarios.filter(validScenario);
  repaired.scenarios = before - ctx.state.scenarios.length;

  const beforeMappings = ctx.state.mappings.length;
  ctx.state.mappings = ctx.state.mappings.filter((m) => {
    const ok = criteriaByReq.has(m.reqId) && criteriaByReq.get(m.reqId).has(m.criterionId) && tcIds.has(m.tcId);
    if (!ok) add("MAPPING_UNGROUNDED", `Mapping ${m.criterionId} -> ${m.tcId} references a missing criterion or test case.`);
    return ok;
  });
  repaired.mappings = beforeMappings - ctx.state.mappings.length;

  const removedIds = new Set();
  const beforeSuggestions = ctx.state.suggestions.length;
  ctx.state.suggestions = ctx.state.suggestions.filter((s) => {
    let reason = "";
    if (!criteriaByReq.has(s.reqId)) reason = `unknown requirement ${s.reqId}`;
    else if (s.type !== "New" && !tcIds.has(s.tcId)) reason = `unknown test case ${s.tcId}`;
    else if (!s.steps) reason = "no steps";
    else if (isVagueExpected(s.expectedResult) && !s.needsClarification) reason = "vague expected result";
    if (reason) {
      add("SUGGESTION_REJECTED", `${s.suggestionId} rejected: ${reason}.`);
      removedIds.add(s.suggestionId);
    }
    return !reason;
  });
  repaired.suggestions = beforeSuggestions - ctx.state.suggestions.length;
  if (removedIds.size) {
    ctx.state.updatedTestCases = ctx.state.updatedTestCases.filter((r) => !removedIds.has(r.tc_id));
  }

  ctx.state.risks.forEach((r) => {
    if (r.score < 0 || r.score > 100) add("RISK_OUT_OF_RANGE", `${r.reqId} has risk score ${r.score}.`);
  });
  const plan = ctx.state.planSummary;
  if (plan && plan.usedMin > plan.capacityMin) add("PLAN_OVER_BUDGET", `Plan uses ${plan.usedMin} of ${plan.capacityMin} minutes.`);
  const planIds = ctx.state.plan.map((p) => p.id);
  if (new Set(planIds).size !== planIds.length) add("PLAN_DUPLICATE_ITEM", "A test case appears twice in the release plan.");

  ctx.state.criticIssues = issues;
  ctx.state.criticRepaired = repaired;
  return {
    summary: issues.length
      ? `Rejected ${repaired.scenarios} scenarios, ${repaired.mappings} mappings and ${repaired.suggestions} drafts; ${issues.length} issue(s) logged.`
      : "All scenarios, mappings, drafts and the plan are grounded in the inputs.",
    llmCalls: 0,
  };
}

module.exports = { name: NAME, run };
