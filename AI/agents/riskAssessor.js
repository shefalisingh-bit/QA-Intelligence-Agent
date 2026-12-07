const { Bm25Index } = require("../rag/retriever");
const { moduleCriticality, linksTo } = require("../utilities/domain");
const { clamp, tokenize } = require("../utilities/textUtil");

const NAME = "Risk Assessor";

// Documented in the report so reviewers can challenge or tune the numbers.
const RISK_WEIGHTS = {
  coverageGap: 0.4,
  failureRate: 0.25,
  defectHistory: 0.2,
  notRunRatio: 0.1,
  requirementSmells: 0.05,
};
const PRIORITY_WEIGHT = { 1: 5, 2: 4, 3: 3, 4: 2 };
const SIMILAR_DEFECT_MIN_COVERAGE = 0.4;

function band(score) {
  if (score >= 70) return "Critical";
  if (score >= 50) return "High";
  if (score >= 30) return "Medium";
  return "Low";
}

async function run(ctx) {
  const { defects } = ctx.data;
  const { specs, criterionRows, scenarios, mappings, execSummary } = ctx.state;
  const tcById = new Map(ctx.data.testCases.map((tc) => [tc.tcId, tc]));

  const defectIndex = new Bm25Index(
    defects.map((d) => ({ id: d.defectId, text: `${d.module} ${d.summary} ${d.rootCause}`, meta: d }))
  );
  const moduleDefectWeight = {};
  defects.forEach((d) => {
    const key = d.module.toLowerCase();
    moduleDefectWeight[key] = (moduleDefectWeight[key] || 0) + d.severity;
  });
  const maxModuleWeight = Math.max(1, ...Object.values(moduleDefectWeight));

  const risks = specs.map((spec) => {
    const rows = criterionRows.filter((c) => c.reqId === spec.reqId);
    const critCoverage = rows.length
      ? rows.reduce((sum, r) => sum + (r.status === "Covered" ? 1 : r.status === "Partial" ? 0.5 : 0), 0) / rows.length
      : 0;
    const reqScenarios = scenarios.filter((s) => s.reqId === spec.reqId);
    const scenCoverage = reqScenarios.length
      ? reqScenarios.filter((s) => s.status === "Covered").length / reqScenarios.length
      : critCoverage;
    const gap = 1 - (0.6 * critCoverage + 0.4 * scenCoverage);

    const mappedTcIds = [
      ...new Set(
        mappings
          .filter((m) => m.reqId === spec.reqId && m.method !== "borderline")
          .map((m) => m.tcId)
          .concat(ctx.data.testCases.filter((tc) => linksTo(tc, spec)).map((tc) => tc.tcId))
      ),
    ].filter((id) => tcById.has(id));
    const statuses = mappedTcIds.map((id) => execSummary.tcStats[id].latestStatus);
    const executed = statuses.filter((s) => s === "Pass" || s === "Fail");
    const failRate = executed.length ? executed.filter((s) => s === "Fail").length / executed.length : 0;
    const notRunRatio = statuses.length ? statuses.filter((s) => s === "Not Run").length / statuses.length : 1;

    const moduleWeight = (moduleDefectWeight[spec.module.toLowerCase()] || 0) / maxModuleWeight;
    // RAG: past defects similar to this requirement or to any one of its acceptance criteria.
    const similarById = new Map();
    const uncoveredEscapes = new Map();
    [{ text: `${spec.module} ${spec.description}`, status: "Covered" }]
      .concat(rows.map((r) => ({ text: r.criterion, status: r.status })))
      .forEach((query) => {
        const queryTokens = new Set(tokenize(query.text));
        defectIndex
          .search(query.text, defects.length || 1)
          .map((h) => {
            // Two-way match: the query found in the defect, or the defect summary found in the query.
            const summaryTokens = [...new Set(tokenize(h.doc.meta.summary))];
            const reverse = summaryTokens.length
              ? summaryTokens.filter((t) => queryTokens.has(t)).length / summaryTokens.length
              : 0;
            return { ...h, coverage: Math.max(h.coverage, reverse) };
          })
          .filter((h) => h.coverage >= SIMILAR_DEFECT_MIN_COVERAGE)
          .sort((a, b) => b.coverage - a.coverage)
          .slice(0, 3)
          .forEach((h) => {
            similarById.set(h.doc.id, h.doc.meta);
            if (query.status !== "Covered") uncoveredEscapes.set(h.doc.id, h.doc.meta);
          });
      });
    const similar = [...similarById.values()];
    const similarFactor = Math.min(1, similar.reduce((sum, d) => sum + d.severity, 0) / 6);
    const defectSignal = clamp(0.5 * moduleWeight + 0.3 * similarFactor + 0.2 * (uncoveredEscapes.size ? 1 : 0), 0, 1);

    const smellScore = spec.smells.reduce((sum, s) => sum + (s.severity === "High" ? 2 : 1), 0);
    const smellFactor = Math.min(1, smellScore / 4);

    const likelihood = clamp(
      RISK_WEIGHTS.coverageGap * gap +
        RISK_WEIGHTS.failureRate * failRate +
        RISK_WEIGHTS.defectHistory * defectSignal +
        RISK_WEIGHTS.notRunRatio * notRunRatio +
        RISK_WEIGHTS.requirementSmells * smellFactor,
      0,
      1
    );
    const crit = moduleCriticality(ctx.knowledge, spec.module, spec.description);
    const impact = (PRIORITY_WEIGHT[spec.priority] + crit) / 2 / 5;
    const score = Math.round(clamp(100 * impact * (0.15 + 0.85 * likelihood), 0, 100));

    const evidence = [];
    const uncovered = rows.filter((r) => r.status === "Uncovered").length;
    if (!rows.length) evidence.push("No acceptance criteria to test against.");
    if (uncovered) evidence.push(`${uncovered} of ${rows.length} acceptance criteria have no test case.`);
    if (failRate > 0) evidence.push(`${Math.round(failRate * 100)}% of executed linked test cases failed in the latest run.`);
    if (statuses.length && notRunRatio > 0) evidence.push(`${Math.round(notRunRatio * 100)}% of mapped test cases were not run.`);
    if (moduleWeight > 0) evidence.push(`Module "${spec.module}" has defect history (weighted score ${moduleDefectWeight[spec.module.toLowerCase()]}).`);
    uncoveredEscapes.forEach((d) =>
      evidence.push(`Untested behaviour previously failed: ${d.defectId} "${d.summary}" (${d.release ? `release ${d.release}` : "past release"}).`)
    );
    similar
      .filter((d) => !uncoveredEscapes.has(d.defectId))
      .forEach((d) => evidence.push(`Similar past defect ${d.defectId}: ${d.summary}`));
    if (spec.smells.length) evidence.push(`${spec.smells.length} requirement smell(s) found.`);

    return {
      reqId: spec.reqId,
      parentId: spec.parentId,
      area: spec.area,
      module: spec.module,
      priority: spec.priority,
      score,
      band: band(score),
      impact: Number(impact.toFixed(2)),
      likelihood: Number(likelihood.toFixed(2)),
      factors: {
        coverageGap: Number(gap.toFixed(2)),
        failureRate: Number(failRate.toFixed(2)),
        defectHistory: Number(defectSignal.toFixed(2)),
        notRunRatio: Number(notRunRatio.toFixed(2)),
        requirementSmells: Number(smellFactor.toFixed(2)),
      },
      mappedTcIds,
      evidence,
    };
  });

  const moduleNames = [...new Set(risks.map((r) => r.module))].sort();
  ctx.state.risks = risks.sort((a, b) => b.score - a.score);
  ctx.state.moduleRisks = moduleNames
    .map((module) => {
      const list = risks.filter((r) => r.module === module);
      const max = Math.max(...list.map((r) => r.score));
      return {
        module,
        requirements: list.length,
        avgScore: Math.round(list.reduce((s, r) => s + r.score, 0) / list.length),
        maxScore: max,
        band: band(max),
      };
    })
    .sort((a, b) => b.maxScore - a.maxScore);

  const critical = risks.filter((r) => r.band === "Critical" || r.band === "High").length;
  return {
    summary: `Scored ${risks.length} requirements; ${critical} are High or Critical risk.`,
    llmCalls: 0,
  };
}

module.exports = { name: NAME, run, RISK_WEIGHTS, band };
