const fs = require("fs");
const path = require("path");
const { writeCsv } = require("../utilities/csvUtil");
const { truncate } = require("../utilities/textUtil");

const NAME = "Report Writer";
const pct = (n, d) => (d ? Math.round((n / d) * 100) : 0);

function computeMetrics(ctx) {
  const { specs, criterionRows, scenarios, execSummary, tcHealth, risks, planSummary } = ctx.state;
  const criteriaTotal = criterionRows.length;
  const covered = criterionRows.filter((c) => c.status === "Covered").length;
  const partial = criterionRows.filter((c) => c.status === "Partial").length;
  const smells = specs.flatMap((s) => s.smells);
  return {
    requirements: new Set(specs.map((s) => s.parentId || s.reqId)).size,
    requirementAreas: specs.length,
    criteria: criteriaTotal,
    criteriaCovered: covered,
    criteriaPartial: partial,
    criteriaUncovered: criteriaTotal - covered - partial,
    criteriaCoveragePct: pct(covered, criteriaTotal),
    scenarios: scenarios.length,
    scenariosCovered: scenarios.filter((s) => s.status === "Covered").length,
    scenarioCoveragePct: pct(scenarios.filter((s) => s.status === "Covered").length, scenarios.length),
    testCases: ctx.data.testCases.length,
    execution: execSummary.totals,
    testCasesWithIssues: tcHealth.filter((t) => t.issues.length).length,
    smells: smells.length,
    highSmells: smells.filter((s) => s.severity === "High").length,
    riskBands: ["Critical", "High", "Medium", "Low"].reduce(
      (acc, b) => ({ ...acc, [b]: risks.filter((r) => r.band === b).length }),
      {}
    ),
    plan: planSummary,
  };
}

// Each recommendation has a text and, when the UI can act on it, an action ("generate", "fixWeak", "quality" or "defects").
const MAX_RECOMMENDATIONS = 5;
const MAX_LISTED_IDS = 6;

function recommendations(ctx, m) {
  const out = [];
  const { risks, execSummary, tcHealth, specs, suggestions } = ctx.state;
  const add = (text, action = null) => out.push({ text, action });
  const hotFailing = risks
    .filter((r) => (r.band === "Critical" || r.band === "High") && r.factors.failureRate > 0)
    .map((r) => r.reqId);
  if (hotFailing.length) {
    add(`Fix and retest failing cases first: ${execSummary.failing.join(", ")} (they sit under high-risk requirements ${hotFailing.join(", ")}). Defect drafts are ready.`, "defects");
  } else if (execSummary.failing.length) {
    add(`Triage the ${execSummary.failing.length} failing test case(s): ${execSummary.failing.join(", ")}. Defect drafts are ready.`, "defects");
  }
  const drafts = suggestions.filter((s) => s.type === "New").length;
  if (m.criteriaUncovered || drafts) {
    const top = risks.filter((r) => r.factors.coverageGap > 0.5).slice(0, 3).map((r) => r.reqId);
    add(
      `${m.criteriaUncovered} acceptance criteria have no test case${top.length ? ` (worst: ${top.join(", ")})` : ""}. ${drafts} draft test cases are ready to add.`,
      drafts ? "generate" : null
    );
  }
  const weak = tcHealth.filter((t) => t.issues.includes("VAGUE_EXPECTED") || t.issues.includes("MISSING_EXPECTED")).length;
  if (weak) add(`${weak} test case(s) have a vague or missing expected result. Improved wording is ready to apply.`, "fixWeak");
  const noAc = specs.filter((s) => !s.criteria.length).map((s) => s.reqId);
  if (noAc.length) add(`Ask the product owner for acceptance criteria on: ${noAc.join(", ")}.`);
  if (m.highSmells) add(`Clarify ${m.highSmells} high-severity requirement smell(s) with the product owner (see requirement_smells.csv).`);
  const quality = tcHealth.filter((t) => t.issues.includes("SAME_STEPS") || t.issues.includes("TITLE_MISMATCH")).map((t) => t.tcId);
  if (quality.length) {
    const shown = quality.slice(0, MAX_LISTED_IDS).join(", ");
    add(`${quality.length} test case(s) repeat another case's steps or do not check what their title says: ${shown}${quality.length > MAX_LISTED_IDS ? ", ..." : ""}. Rewrite or retire them.`, "quality");
  }
  const dupes = tcHealth.filter((t) => t.issues.includes("DUPLICATE")).map((t) => t.tcId);
  if (dupes.length) add(`Review near-duplicate test cases for retirement: ${dupes.join(", ")}.`);
  return out.slice(0, MAX_RECOMMENDATIONS);
}

async function buildSummary(ctx, m, recs) {
  const top = ctx.state.risks.slice(0, 3).map((r) => `${r.reqId}${r.area ? ` ${r.area}` : ""} (risk ${r.score})`).join("; ");
  const fallback =
    `${m.criteriaCoveragePct}% of ${m.criteria} acceptance criteria are fully covered by ${m.testCases} test cases ` +
    `(${m.criteriaUncovered} have no test at all). ` +
    `Latest run: ${m.execution.pass} pass, ${m.execution.fail} fail, ${m.execution.blocked} blocked, ${m.execution.notRun} not run. ` +
    `${m.riskBands.Critical + m.riskBands.High} area(s) are High or Critical risk; highest: ${top || "none"}.`;
  if (!ctx.llm.enabled) return { text: fallback, llm: false };
  // Only aggregate numbers are sent, never raw requirements or test cases.
  const result = await ctx.llm.completeJson(
    "You are a QA lead writing an executive summary. Reply with JSON only.",
    `Metrics: ${JSON.stringify({ ...m, topRisks: top })}\nRecommendations: ${JSON.stringify(recs.map((r) => r.text))}\n` +
      'Write a factual 2-3 sentence summary using only these numbers. Return {"summary":"..."}.'
  );
  if (result && typeof result.summary === "string" && result.summary.trim()) return { text: result.summary.trim(), llm: true };
  return { text: fallback, llm: false };
}

const esc = (value) =>
  String(value === undefined || value === null ? "" : value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");

const mdCell = (v) => String(v === undefined || v === null ? "" : Array.isArray(v) ? v.join(", ") : v).replace(/\|/g, "\\|").replace(/\r?\n/g, " ");

function renderMarkdown(title, meta, sections) {
  const lines = [`# ${title}`, "", meta, ""];
  sections.forEach((s) => {
    lines.push(`## ${s.title}`, "");
    (s.paragraphs || []).forEach((p) => lines.push(p, ""));
    (s.bullets || []).forEach((b) => lines.push(`- ${b}`));
    if (s.bullets && s.bullets.length) lines.push("");
    (s.tables || []).forEach((t) => {
      if (!t.rows.length) {
        lines.push("_None._", "");
        return;
      }
      lines.push(`| ${t.columns.map((c) => c.label).join(" | ")} |`, `| ${t.columns.map(() => "---").join(" | ")} |`);
      t.rows.forEach((r) => lines.push(`| ${t.columns.map((c) => mdCell(r[c.key])).join(" | ")} |`));
      lines.push("");
    });
  });
  return lines.join("\n");
}

function renderHtml(title, meta, sections) {
  const body = sections
    .map((s) => {
      const parts = [`<h2>${esc(s.title)}</h2>`];
      (s.paragraphs || []).forEach((p) => parts.push(`<p>${esc(p)}</p>`));
      if (s.bullets && s.bullets.length) parts.push(`<ul>${s.bullets.map((b) => `<li>${esc(b)}</li>`).join("")}</ul>`);
      (s.tables || []).forEach((t) => {
        if (!t.rows.length) {
          parts.push("<p><em>None.</em></p>");
          return;
        }
        parts.push(
          `<table><thead><tr>${t.columns.map((c) => `<th>${esc(c.label)}</th>`).join("")}</tr></thead><tbody>` +
            t.rows
              .map((r) => `<tr>${t.columns.map((c) => `<td class="${esc(String(r[c.key]).toLowerCase().replace(/\s+/g, "-"))}">${esc(Array.isArray(r[c.key]) ? r[c.key].join(", ") : r[c.key])}</td>`).join("")}</tr>`)
              .join("") +
            "</tbody></table>"
        );
      });
      return parts.join("\n");
    })
    .join("\n");
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>${esc(title)}</title>
<style>
body{font-family:Segoe UI,Arial,sans-serif;margin:24px;color:#1f2933;max-width:1200px}
h1{margin-bottom:4px}h2{margin-top:32px;border-bottom:2px solid #d9e2ec;padding-bottom:4px}
table{border-collapse:collapse;width:100%;margin:12px 0;font-size:13px}
th,td{border:1px solid #d9e2ec;padding:6px 8px;text-align:left;vertical-align:top}
th{background:#f0f4f8}.critical{background:#fde8e8}.high{background:#fff0e0}.medium{background:#fffbe0}.low{background:#e8f7ec}
.fail,.uncovered{background:#fde8e8}.covered,.pass{background:#e8f7ec}.partial,.blocked{background:#fffbe0}
</style></head><body><h1>${esc(title)}</h1><p>${esc(meta)}</p>${body}</body></html>`;
}

async function run(ctx) {
  const outDir = ctx.options.outDir;
  fs.mkdirSync(outDir, { recursive: true });
  const { specs, criterionRows, scenarios, execSummary, tcHealth, risks, plan, suggestions, updatedTestCases, criticIssues } = ctx.state;
  const riskByReq = new Map(risks.map((r) => [r.reqId, r]));
  const metrics = computeMetrics(ctx);
  const recs = recommendations(ctx, metrics);
  const summary = await buildSummary(ctx, metrics, recs);

  const traceRows = criterionRows.map((c) => ({
    req_id: c.reqId,
    area: c.area,
    module: c.module,
    priority: `P${(specs.find((s) => s.reqId === c.reqId) || {}).priority || ""}`,
    criterion_id: c.criterionId,
    criterion: c.criterion,
    coverage_status: c.status,
    mapped_tc_ids: c.tcIds.join(", "),
    mapped_tc_latest_status: c.tcIds.map((id) => `${id}:${execSummary.tcStats[id].latestStatus}`).join(", "),
    risk_score: riskByReq.get(c.reqId).score,
    risk_band: riskByReq.get(c.reqId).band,
  }));
  specs.filter((s) => !s.criteria.length).forEach((s) =>
    traceRows.push({ req_id: s.reqId, area: s.area, module: s.module, priority: `P${s.priority}`, criterion_id: "", criterion: "(no acceptance criteria)", coverage_status: "Uncovered", mapped_tc_ids: "", mapped_tc_latest_status: "", risk_score: riskByReq.get(s.reqId).score, risk_band: riskByReq.get(s.reqId).band })
  );

  const gapRows = [
    ...criterionRows
      .filter((c) => c.status !== "Covered")
      .map((c) => ({ kind: "Criterion", status: c.status, req_id: c.reqId, area: c.area, module: c.module, criterion_id: c.criterionId, scenario_id: "", scenario_type: "", description: c.criterion, risk_score: riskByReq.get(c.reqId).score })),
    ...scenarios
      .filter((s) => s.status === "Uncovered")
      .map((s) => ({ kind: "Scenario", status: "Uncovered", req_id: s.reqId, area: (riskByReq.get(s.reqId) || {}).area || "", module: s.module, criterion_id: s.criterionId, scenario_id: s.id, scenario_type: s.type, description: s.title, risk_score: (riskByReq.get(s.reqId) || {}).score || 0 })),
  ].sort((a, b) => b.risk_score - a.risk_score);

  const riskRows = risks.map((r) => ({
    req_id: r.reqId, area: r.area, module: r.module, priority: `P${r.priority}`, risk_score: r.score, risk_band: r.band, impact: r.impact, likelihood: r.likelihood,
    coverage_gap: r.factors.coverageGap, failure_rate: r.factors.failureRate, defect_history: r.factors.defectHistory, not_run_ratio: r.factors.notRunRatio, requirement_smells: r.factors.requirementSmells,
    evidence: r.evidence.join(" | "),
  }));
  const smellRows = specs.flatMap((s) => s.smells).map((s) => ({ req_id: s.reqId, criterion_id: s.criterionId, type: s.type, severity: s.severity, detail: s.detail }));
  const healthRows = tcHealth.filter((t) => t.issues.length).map((t) => ({ tc_id: t.tcId, module: t.module, title: t.title, issues: t.issues.join(", "), details: t.details.join(" ") }));
  const execRows = execSummary.byModule.map((m) => ({ module: m.module, total: m.total, pass: m.pass, fail: m.fail, blocked: m.blocked, not_run: m.notRun, pass_rate_pct: Math.round(m.passRate * 100) }));
  const suggestionRows = suggestions.map((s) => ({
    suggestion_id: s.suggestionId, type: s.type, req_id: s.reqId, criterion_id: s.criterionId, tc_id: s.tcId, module: s.module, platform: s.platform || "", title: s.title, pre_condition: s.preCondition || "", steps: s.steps,
    expected_result: s.expectedResult, priority: s.priority, scenario_type: s.scenarioType, rationale: s.rationale, source: s.source, needs_clarification: s.needsClarification ? "Yes" : "No",
  }));
  const planRows = plan.map((p) => ({ rank: p.rank, decision: p.decision, item_type: p.itemType, id: p.id, title: p.title, module: p.module, req_ids: p.reqIds.join(", "), risk_score: p.riskScore, cost_min: p.costMin, cumulative_min: p.cumulativeMin, reason: p.reason }));

  writeCsv(path.join(outDir, "traceability_matrix.csv"), traceRows);
  writeCsv(path.join(outDir, "coverage_gaps.csv"), gapRows, ["kind", "status", "req_id", "area", "module", "criterion_id", "scenario_id", "scenario_type", "description", "risk_score"]);
  writeCsv(path.join(outDir, "risk_register.csv"), riskRows);
  writeCsv(path.join(outDir, "requirement_smells.csv"), smellRows, ["req_id", "criterion_id", "type", "severity", "detail"]);
  writeCsv(path.join(outDir, "test_suite_health.csv"), healthRows, ["tc_id", "module", "title", "issues", "details"]);
  writeCsv(path.join(outDir, "execution_summary.csv"), execRows, ["module", "total", "pass", "fail", "blocked", "not_run", "pass_rate_pct"]);
  writeCsv(path.join(outDir, "suggested_test_cases.csv"), suggestionRows, ["suggestion_id", "type", "req_id", "criterion_id", "tc_id", "module", "platform", "title", "pre_condition", "steps", "expected_result", "priority", "scenario_type", "rationale", "source", "needs_clarification"]);
  writeCsv(path.join(outDir, "test_cases_updated.csv"), updatedTestCases, ["tc_id", "title", "pre_condition", "steps", "expected_result", "module", "priority", "linked_req", "last_status", "change_status", "change_note"]);
  writeCsv(path.join(outDir, "release_test_plan.csv"), planRows, ["rank", "decision", "item_type", "id", "title", "module", "req_ids", "risk_score", "cost_min", "cumulative_min", "reason"]);

  // Short, one-page report. Everything else stays in the CSV files, which the last section lists.
  const where = (r) => `${r.req_id}${r.area ? ` - ${r.area}` : ""}`;
  const topRisks = riskRows.slice(0, 5).map((r) => ({
    where: where(r),
    risk_score: r.risk_score,
    risk_band: r.risk_band,
    why: truncate(r.evidence.split(" | ").slice(0, 2).join("; "), 220),
  }));
  const topGaps = gapRows
    .filter((g) => g.kind === "Criterion")
    .slice(0, 10)
    .map((g) => ({ where: where(g), status: g.status, description: truncate(g.description, 150) }));
  const sections = [
    { title: "Summary", paragraphs: [summary.text] },
    { title: "Do this next", bullets: recs.length ? recs.map((r) => r.text) : ["No blocking issues found."] },
    {
      title: "Top 5 risks",
      tables: [{ columns: [{ key: "where", label: "Requirement / area" }, { key: "risk_score", label: "Score" }, { key: "risk_band", label: "Band" }, { key: "why", label: "Why" }], rows: topRisks }],
    },
    {
      title: `Biggest coverage gaps (top ${topGaps.length} of ${metrics.criteriaUncovered + metrics.criteriaPartial})`,
      tables: [{ columns: [{ key: "where", label: "Requirement / area" }, { key: "status", label: "Status" }, { key: "description", label: "Acceptance criterion" }], rows: topGaps }],
    },
    {
      title: "More detail",
      paragraphs: [
        `Full lists are in the CSV files next to this report: suggested_test_cases, test_cases_updated, traceability_matrix, coverage_gaps, risk_register, requirement_smells, test_suite_health, execution_summary. ` +
          `Risk score (0-100) combines business impact with coverage gaps, failures, not-run tests and unclear requirements. Mode: ${ctx.llm.mode}${ctx.llm.enabled ? " (LLM output is validated before use)" : " (offline, no data left this computer)"}.`,
      ],
    },
  ];

  const title = "AI QA Intelligence Report - OTT Application";
  const meta = `Generated ${new Date().toLocaleString()} | Inputs: ${ctx.inputs.join(", ")}`;
  fs.writeFileSync(path.join(outDir, "QA_Report.md"), renderMarkdown(title, meta, sections), "utf8");
  fs.writeFileSync(path.join(outDir, "QA_Report.html"), renderHtml(title, meta, sections), "utf8");
  fs.writeFileSync(path.join(outDir, "agent_trace.json"), JSON.stringify({ mode: ctx.llm.mode, trace: ctx.trace, criticIssues, metrics }, null, 2), "utf8");

  ctx.state.metrics = metrics;
  ctx.state.recommendationItems = recs;
  ctx.state.recommendations = recs.map((r) => r.text);
  return { summary: `Wrote the HTML and Markdown report plus 9 CSV files to ${outDir}.`, llmCalls: summary.llm ? 1 : 0 };
}

module.exports = { name: NAME, run, computeMetrics };
