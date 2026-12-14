// Requirement traceability matrix (RTM) built from a finished pipeline run. Pure function, no I/O.
// Forward: story -> acceptance criterion -> test cases -> latest result -> defects.
// Backward: test cases that trace to no criterion at all.

const NO_CRITERIA = "(no acceptance criteria)";

const storyOf = (spec) => spec.parentId || spec.reqId;

function buildTraceability(ctx) {
  const { specs, criterionRows, risks, execSummary, mappings } = ctx.state;
  const { testCases, executions } = ctx.data;
  const specByReq = new Map(specs.map((s) => [s.reqId, s]));
  const riskByReq = new Map(risks.map((r) => [r.reqId, r]));
  const tcById = new Map(testCases.map((tc) => [tc.tcId, tc]));

  const defectsByTc = new Map();
  executions.forEach((e) => {
    if (!e.tcId || !e.defectId) return;
    if (!defectsByTc.has(e.tcId)) defectsByTc.set(e.tcId, new Set());
    defectsByTc.get(e.tcId).add(e.defectId);
  });
  const testInfo = (tcId) => ({
    tcId,
    title: tcById.get(tcId).title,
    status: execSummary.tcStats[tcId].latestStatus,
    defects: [...(defectsByTc.get(tcId) || [])],
  });

  // Tests that only borderline-match a criterion: shown as "possible", never counted as coverage.
  const possibleByCriterion = new Map();
  mappings
    .filter((m) => m.method === "borderline")
    .forEach((m) => {
      if (!possibleByCriterion.has(m.criterionId)) possibleByCriterion.set(m.criterionId, []);
      possibleByCriterion.get(m.criterionId).push(m.tcId);
    });

  const rows = criterionRows.map((c) => {
    const spec = specByReq.get(c.reqId) || {};
    const risk = riskByReq.get(c.reqId) || {};
    const tests = c.tcIds.filter((id) => tcById.has(id)).map(testInfo);
    return {
      requirementId: storyOf(spec) || c.reqId,
      specId: c.reqId,
      area: c.area || "",
      module: c.module,
      priority: `P${spec.priority || ""}`,
      criterionId: c.criterionId,
      criterion: c.criterion,
      coverage: c.status,
      tests,
      possible: (possibleByCriterion.get(c.criterionId) || []).filter((id) => tcById.has(id)).map((tcId) => ({ tcId, title: tcById.get(tcId).title })),
      defects: [...new Set(tests.flatMap((t) => t.defects))],
      riskScore: risk.score === undefined ? 0 : risk.score,
      riskBand: risk.band || "",
    };
  });
  specs
    .filter((s) => !s.criteria.length)
    .forEach((s) => {
      const risk = riskByReq.get(s.reqId) || {};
      rows.push({ requirementId: storyOf(s), specId: s.reqId, area: s.area || "", module: s.module, priority: `P${s.priority}`, criterionId: "", criterion: NO_CRITERIA, coverage: "Uncovered", tests: [], possible: [], defects: [], riskScore: risk.score || 0, riskBand: risk.band || "" });
    });

  // One line per story (a requirement split into areas counts as one story).
  const stories = new Map();
  rows.forEach((r) => {
    if (!stories.has(r.requirementId)) stories.set(r.requirementId, []);
    stories.get(r.requirementId).push(r);
  });
  const requirements = [...stories.entries()]
    .map(([id, list]) => {
      const tcIds = [...new Set(list.flatMap((r) => r.tests.map((t) => t.tcId)))];
      const covered = list.filter((r) => r.coverage === "Covered").length;
      const partial = list.filter((r) => r.coverage === "Partial").length;
      const uncovered = list.length - covered - partial;
      return {
        requirementId: id,
        module: list[0].module,
        priority: list[0].priority,
        criteria: list.length,
        covered,
        partial,
        uncovered,
        coveragePct: Math.round((covered / list.length) * 100),
        status: covered === list.length ? "Covered" : covered + partial === 0 ? "Uncovered" : "Partial",
        tests: tcIds.length,
        failing: tcIds.filter((t) => execSummary.tcStats[t].latestStatus === "Fail").length,
        defects: [...new Set(list.flatMap((r) => r.defects))],
        riskScore: Math.max(...list.map((r) => r.riskScore)),
        riskBand: list.slice().sort((a, b) => b.riskScore - a.riskScore)[0].riskBand,
      };
    })
    .sort((a, b) => b.riskScore - a.riskScore);

  const linked = new Set(rows.flatMap((r) => r.tests.map((t) => t.tcId)));
  const possibleCriterionByTc = new Map();
  mappings
    .filter((m) => m.method === "borderline")
    .forEach((m) => {
      if (!possibleCriterionByTc.has(m.tcId)) possibleCriterionByTc.set(m.tcId, []);
      possibleCriterionByTc.get(m.tcId).push(m.criterionId);
    });
  const orphans = testCases
    .filter((tc) => !linked.has(tc.tcId))
    .map((tc) => ({ tcId: tc.tcId, title: tc.title, module: tc.module, status: execSummary.tcStats[tc.tcId].latestStatus, possible: (possibleCriterionByTc.get(tc.tcId) || []).slice(0, 3) }));

  const count = (status) => rows.filter((r) => r.coverage === status).length;
  return {
    summary: {
      requirements: requirements.length,
      criteria: rows.length,
      covered: count("Covered"),
      partial: count("Partial"),
      uncovered: count("Uncovered"),
      coveragePct: rows.length ? Math.round((count("Covered") / rows.length) * 100) : 0,
      tests: testCases.length,
      linkedTests: linked.size,
      orphanTests: orphans.length,
      failingTests: [...linked].filter((t) => execSummary.tcStats[t].latestStatus === "Fail").length,
    },
    requirements,
    rows,
    orphans,
  };
}

module.exports = { buildTraceability, NO_CRITERIA };
