// Turns failing test cases into defect drafts a tester can paste into the project's defect tracker or Excel sheet.
// Only facts from the inputs are used. What the tester actually saw is left for the tester to write.

const { splitLines, fixTypos } = require("./testCaseStyle");

// Priorities are 1 (highest, P0 or P1) to 4. The severity is only a suggestion; the tester decides.
const SEVERITY_BY_PRIORITY = { 1: "High", 2: "Medium", 3: "Low", 4: "Low" };
const MAX_SUMMARY = 140;
const ACTUAL_PLACEHOLDER = "To be filled in by the tester: what was observed instead.";

const clean = (text) => String(text || "").toLowerCase().replace(/\s*\d+\s*[.)]\s*/g, " ").replace(/[^a-z0-9]+/g, " ").trim();
const bodyKey = (tc) => `${clean(tc.steps)}##${clean(tc.expectedResult)}`;
const stripVerify = (title) => String(title || "").replace(/^\s*to verify\s*(that\s*)?/i, "").replace(/\s+/g, " ").replace(/[.;:,\s]+$/, "").trim();
const tidyLines = (cell) => splitLines(fixTypos(cell)).map((line, n) => `${n + 1}. ${line}`).join("\n");
const shorten = (s) => (s.length <= MAX_SUMMARY ? s : `${s.slice(0, MAX_SUMMARY - 3).replace(/\s+\S*$/, "")}...`);

function draftDefects(ctx) {
  const { execSummary } = ctx.state;
  const byId = new Map(ctx.data.testCases.map((tc) => [tc.tcId, tc]));
  const failing = execSummary.failing.map((id) => byId.get(id)).filter(Boolean);
  const specs = ctx.state.specs || [];

  return failing.map((tc, i) => {
    const runs = ctx.data.executions.filter((e) => e.tcId === tc.tcId && e.status === "Fail");
    const cycles = [...new Set(runs.map((r) => r.cycle).filter(Boolean))];
    const sameBody = failing.filter((other) => other.tcId !== tc.tcId && bodyKey(other) === bodyKey(tc)).map((other) => other.tcId);
    // Test cases without an explicit link fall back to the requirement the agent matched them to.
    const matched = ctx.state.mappings.find((m) => m.tcId === tc.tcId && m.method !== "borderline");
    const spec = specs.find((s) => tc.linkedReqs.includes(s.reqId) || (s.parentId && tc.linkedReqs.includes(s.parentId))) || (matched && specs.find((s) => s.reqId === matched.reqId));
    const stats = execSummary.tcStats[tc.tcId] || {};
    const subject = stripVerify(tc.title);
    const notes = [];
    if (stats.lastDefectId) notes.push(`A defect ${stats.lastDefectId} is already recorded against this test case; check it before raising a new one.`);
    if (sameBody.length) notes.push(`${sameBody.join(", ")} also fail with identical steps and expected result, so one defect probably covers them.`);
    return {
      id: `DEF-${String(i + 1).padStart(3, "0")}`,
      tcId: tc.tcId,
      summary: shorten(`${tc.module ? `${tc.module}: ` : ""}${subject.charAt(0).toLowerCase()}${subject.slice(1)} - test ${tc.tcId} failed`),
      module: tc.module,
      requirement: tc.linkedReqs.join(", ") || (spec ? spec.parentId || spec.reqId : ""),
      severity: SEVERITY_BY_PRIORITY[tc.priority] || "Medium",
      priority: `P${tc.priority}`,
      failedIn: cycles.join(", ") || "Latest run",
      preCondition: fixTypos(tc.preCondition),
      steps: tidyLines(tc.steps),
      expectedResult: tidyLines(tc.expectedResult),
      actualResult: ACTUAL_PLACEHOLDER,
      existingDefect: stats.lastDefectId || "",
      notes: notes.join(" "),
    };
  });
}

module.exports = { draftDefects, ACTUAL_PLACEHOLDER };
