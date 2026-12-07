const NAME = "Release Planner";

const PRIORITY_VALUE = { 1: 1, 2: 0.8, 3: 0.6, 4: 0.4 };
const STATUS_BONUS = { Fail: 1.5, Blocked: 1.3, "Not Run": 1.2, Pass: 1 };
const NEW_CASE_BONUS = 1.3;
const ORPHAN_BASELINE_RISK = 10;

async function run(ctx) {
  const { testCases } = ctx.data;
  const { risks, execSummary, suggestions } = ctx.state;
  const { testers, days, minutesPerDay, defaultTcMinutes, authoringMinutes } = ctx.options;
  const capacity = testers * days * minutesPerDay;
  const riskByReq = new Map(risks.map((r) => [r.reqId, r]));
  const reqsByTc = new Map();
  risks.forEach((r) => r.mappedTcIds.forEach((id) => reqsByTc.set(id, [...(reqsByTc.get(id) || []), r.reqId])));

  const items = [];
  testCases.forEach((tc) => {
    const stats = execSummary.tcStats[tc.tcId];
    const reqIds = reqsByTc.get(tc.tcId) || [];
    const reqRisks = reqIds.map((id) => riskByReq.get(id));
    const maxRisk = reqRisks.length ? Math.max(...reqRisks.map((r) => r.score)) : ORPHAN_BASELINE_RISK;
    const hot = reqRisks.some((r) => r.band === "Critical" || r.band === "High");
    const bonus = (STATUS_BONUS[stats.latestStatus] || 1) * (stats.flaky ? 1.1 : 1);
    const cost = stats.avgDurationMin || defaultTcMinutes;
    const reasons = [];
    if (stats.latestStatus === "Fail" || stats.latestStatus === "Blocked") reasons.push(`${stats.latestStatus === "Fail" ? "Failed" : "Blocked"} in latest run`);
    if (stats.latestStatus === "Not Run") reasons.push("Not yet executed");
    if (stats.flaky) reasons.push("Flaky history");
    if (reqRisks.length) reasons.push(`Covers ${reqIds.join(", ")} (max risk ${maxRisk})`);
    else reasons.push("Not linked to any requirement");
    items.push({
      itemType: "Existing",
      id: tc.tcId,
      title: tc.title,
      module: tc.module,
      reqIds,
      riskScore: maxRisk,
      cost,
      value: (maxRisk / 100) * PRIORITY_VALUE[tc.priority] * bonus,
      mustRun: hot && (stats.latestStatus === "Fail" || stats.latestStatus === "Blocked"),
      decisionIfSelected: "Run",
      reason: reasons.join("; "),
      blocked: "",
    });
  });
  suggestions
    .filter((s) => s.type === "New")
    .forEach((s) => {
      const risk = riskByReq.get(s.reqId);
      const priority = Number(String(s.priority).replace("P", "")) || 3;
      items.push({
        itemType: "New",
        id: s.suggestionId,
        title: s.title,
        module: s.module,
        reqIds: [s.reqId],
        riskScore: risk ? risk.score : 0,
        cost: s.estMinutes + authoringMinutes,
        value: ((risk ? risk.score : 0) / 100) * PRIORITY_VALUE[priority] * NEW_CASE_BONUS,
        mustRun: false,
        decisionIfSelected: "Write & run",
        reason: `Closes an uncovered ${s.scenarioType} gap on ${s.reqId} (risk ${risk ? risk.score : 0})`,
        blocked: s.needsClarification ? "Needs requirement clarification before it can be executed" : "",
      });
    });

  const candidates = items.filter((i) => !i.blocked);
  candidates.sort((a, b) => Number(b.mustRun) - Number(a.mustRun) || b.value / b.cost - a.value / a.cost);

  let used = 0;
  const selected = new Set();
  candidates.forEach((item) => {
    if (used + item.cost <= capacity) {
      selected.add(item.id);
      used += item.cost;
    }
  });

  let cumulative = 0;
  let rank = 0;
  const plan = [];
  candidates.forEach((item) => {
    if (!selected.has(item.id)) return;
    cumulative += item.cost;
    rank++;
    plan.push({
      rank,
      decision: item.decisionIfSelected,
      itemType: item.itemType,
      id: item.id,
      title: item.title,
      module: item.module,
      reqIds: item.reqIds,
      riskScore: item.riskScore,
      costMin: Math.round(item.cost),
      cumulativeMin: Math.round(cumulative),
      reason: item.reason,
    });
  });
  items
    .filter((i) => !selected.has(i.id))
    .sort((a, b) => b.value - a.value)
    .forEach((item) => {
      plan.push({
        rank: "",
        decision: "Deferred",
        itemType: item.itemType,
        id: item.id,
        title: item.title,
        module: item.module,
        reqIds: item.reqIds,
        riskScore: item.riskScore,
        costMin: Math.round(item.cost),
        cumulativeMin: "",
        reason: item.blocked || `Did not fit the ${capacity}-minute budget; lower risk-per-minute. ${item.reason}`,
      });
    });

  const selectedItems = items.filter((i) => selected.has(i.id));
  const touched = new Set(selectedItems.flatMap((i) => i.reqIds));
  const totalRisk = risks.reduce((sum, r) => sum + r.score, 0) || 1;
  const coveredRisk = risks.filter((r) => touched.has(r.reqId)).reduce((sum, r) => sum + r.score, 0);
  const existing = items.filter((i) => i.itemType === "Existing");
  const fullPackMin = existing.reduce((sum, i) => sum + i.cost, 0);
  const selectedExistingMin = selectedItems.filter((i) => i.itemType === "Existing").reduce((sum, i) => sum + i.cost, 0);

  ctx.state.plan = plan;
  ctx.state.planSummary = {
    testers,
    days,
    minutesPerDay,
    capacityMin: capacity,
    usedMin: Math.round(used),
    selectedCount: selectedItems.length,
    selectedExisting: selectedItems.filter((i) => i.itemType === "Existing").length,
    selectedNew: selectedItems.filter((i) => i.itemType === "New").length,
    deferredCount: plan.filter((p) => p.decision === "Deferred").length,
    riskCoveragePct: Math.round((coveredRisk / totalRisk) * 100),
    fullPackMin: Math.round(fullPackMin),
    selectedExistingMin: Math.round(selectedExistingMin),
    timeSavedPct: fullPackMin ? Math.round((1 - selectedExistingMin / fullPackMin) * 100) : 0,
    unaddressedHighRisk: risks.filter((r) => (r.band === "Critical" || r.band === "High") && !touched.has(r.reqId)).map((r) => r.reqId),
  };

  const s = ctx.state.planSummary;
  return {
    summary:
      `Planned ${s.selectedCount} items in ${s.usedMin}/${s.capacityMin} min covering ${s.riskCoveragePct}% of total risk; ` +
      `${s.deferredCount} deferred.`,
    llmCalls: 0,
  };
}

module.exports = { name: NAME, run };
