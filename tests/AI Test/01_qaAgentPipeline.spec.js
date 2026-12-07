import { test, expect } from "@playwright/test";
const fs = require("fs");
const os = require("os");
const path = require("path");
const { parseCsv, toCsv } = require("../../AI/utilities/csvUtil");
const { createLlmClient, parseJsonLoose } = require("../../AI/utilities/llmClient");
const { Bm25Index } = require("../../AI/rag/retriever");
const { runPipeline } = require("../../AI/orchestrator");
const critic = require("../../AI/agents/critic");

const SAMPLE = path.join(__dirname, "..", "..", "AI", "data", "sample");
const sampleOptions = (outDir, extra = {}) => ({
  requirementsFile: path.join(SAMPLE, "requirements.csv"),
  testCasesFile: path.join(SAMPLE, "test_cases.csv"),
  executionsFile: path.join(SAMPLE, "execution_results.csv"),
  defectsFile: path.join(SAMPLE, "defect_history.csv"),
  outDir,
  ...extra,
});
const tempDir = () => fs.mkdtempSync(path.join(os.tmpdir(), "qa-agent-"));

test.beforeAll(() => {
  // Tests must be deterministic and must never call an external LLM.
  process.env.LLM_PROVIDER = "none";
});

test("test 1 : CSV parser handles quotes, escaped quotes, commas and CRLF", async () => {
  const rows = parseCsv('a,b,c\r\n1,"x, y","say ""hi"""\r\n');
  expect(rows).toEqual([
    ["a", "b", "c"],
    ["1", "x, y", 'say "hi"'],
  ]);
});

test("test 2 : CSV writer neutralises spreadsheet formula injection", async () => {
  const csv = toCsv([{ title: '=HYPERLINK("http://x")', note: "plain" }]);
  expect(csv).toContain("'=HYPERLINK");
  expect(csv.split("\n")[1].startsWith("=")).toBe(false);
});

test("test 3 : LLM client is disabled by default and refuses insecure endpoints", async () => {
  expect(createLlmClient({}).enabled).toBe(false);
  const insecure = createLlmClient({
    LLM_PROVIDER: "openai-compatible",
    LLM_BASE_URL: "http://example.com/v1",
    LLM_API_KEY: "test-key",
    LLM_MODEL: "m",
  });
  expect(insecure.enabled).toBe(false);
  const secure = createLlmClient({
    LLM_PROVIDER: "openai-compatible",
    LLM_BASE_URL: "https://llm.example.com/v1",
    LLM_API_KEY: "test-key",
    LLM_MODEL: "m",
  });
  expect(secure.enabled).toBe(true);
  expect(parseJsonLoose('```json\n{"covers": true}\n```')).toEqual({ covers: true });
  expect(parseJsonLoose("not json")).toBeNull();
});

test("test 4 : BM25 retriever ranks the relevant document first", async () => {
  const index = new Bm25Index([
    { id: "a", text: "Premium plan payment retry after failed card payment" },
    { id: "b", text: "Subtitle language selection during playback" },
  ]);
  const hits = index.search("failed payment retry", 2);
  expect(hits[0].doc.id).toBe("a");
});

test.describe("QA agent pipeline on the sample data", () => {
  let ctx;
  let outDir;

  test.beforeAll(async () => {
    outDir = tempDir();
    ctx = await runPipeline(sampleOptions(outDir));
  });

  test("test 5 : writes the report and all CSV outputs", async () => {
    [
      "QA_Report.html",
      "QA_Report.md",
      "agent_trace.json",
      "traceability_matrix.csv",
      "coverage_gaps.csv",
      "risk_register.csv",
      "requirement_smells.csv",
      "test_suite_health.csv",
      "execution_summary.csv",
      "suggested_test_cases.csv",
      "test_cases_updated.csv",
      "release_test_plan.csv",
    ].forEach((file) => expect(fs.existsSync(path.join(outDir, file)), file).toBe(true));
  });

  test("test 6 : pass/fail summary matches the latest execution results", async () => {
    const totals = ctx.state.execSummary.totals;
    expect(totals.total).toBe(22);
    expect(totals.fail).toBe(3);
    expect(totals.notRun).toBe(3);
    expect(ctx.state.execSummary.failing.sort()).toEqual(["TC-003", "TC-010", "TC-012"]);
    expect(ctx.state.execSummary.flaky).toContain("TC-010");
  });

  test("test 7 : requirement lint, suite health and gap detection find the seeded problems", async () => {
    const smells = ctx.state.specs.flatMap((s) => s.smells);
    expect(smells.some((s) => s.reqId === "REQ-008" && s.type === "NO_ACCEPTANCE_CRITERIA")).toBe(true);
    expect(smells.some((s) => s.reqId === "REQ-006" && s.type === "NO_MEASURABLE_TARGET")).toBe(true);

    const issuesOf = (id) => ctx.state.tcHealth.find((t) => t.tcId === id).issues;
    expect(issuesOf("TC-009")).toContain("DUPLICATE");
    expect(issuesOf("TC-021")).toContain("ORPHAN");
    expect(issuesOf("TC-022")).toContain("INVALID_LINK");
    expect(issuesOf("TC-014")).toContain("VAGUE_EXPECTED");
    expect(issuesOf("TC-016")).toContain("MISSING_EXPECTED");

    const status = (id) => ctx.state.criterionRows.find((c) => c.criterionId === id).status;
    expect(status("REQ-004-C3")).toBe("Uncovered");
    expect(status("REQ-009-C1")).toBe("Uncovered");
    expect(status("REQ-001-C1")).toBe("Covered");
  });

  test("test 8 : every scenario, mapping and suggestion is grounded in the inputs", async () => {
    const reqIds = new Set(ctx.data.requirements.map((r) => r.reqId));
    const tcIds = new Set(ctx.data.testCases.map((t) => t.tcId));
    ctx.state.scenarios.forEach((s) => expect(reqIds.has(s.reqId), s.id).toBe(true));
    ctx.state.mappings.forEach((m) => expect(tcIds.has(m.tcId), m.tcId).toBe(true));
    ctx.state.suggestions.forEach((s) => expect(reqIds.has(s.reqId), s.suggestionId).toBe(true));
    expect(ctx.state.criticIssues).toEqual([]);
  });

  test("test 9 : risk scores are bounded, ranked, and use defect history as evidence", async () => {
    const scores = ctx.state.risks.map((r) => r.score);
    scores.forEach((s) => {
      expect(s).toBeGreaterThanOrEqual(0);
      expect(s).toBeLessThanOrEqual(100);
    });
    expect(scores).toEqual([...scores].sort((a, b) => b - a));
    expect(ctx.state.risks[0].reqId).toBe("REQ-004");
    const auth = ctx.state.risks.find((r) => r.reqId === "REQ-003");
    expect(auth.evidence.join(" ")).toContain("DEF-105");
  });

  test("test 10 : weak test cases are only rewritten when the criterion is unambiguous", async () => {
    const byTc = (id) => ctx.state.suggestions.find((s) => s.tcId === id);
    expect(byTc("TC-014").type).toBe("Update");
    expect(byTc("TC-014").criterionId).toBe("REQ-005-C3");
    // Regression: TC-008 must not be rewritten against the "valid sign-in" criterion.
    expect(byTc("TC-008").type).toBe("Review");
    expect(byTc("TC-016").type).toBe("Review");
    const updated = ctx.state.updatedTestCases.find((r) => r.tc_id === "TC-008");
    expect(updated.change_status).toBe("Needs Review");
    expect(updated.expected_result).toBe("Error shown as expected");
  });

  test("test 11 : critic removes ungrounded scenarios", async () => {
    ctx.state.scenarios.push({
      id: "SC-BAD",
      reqId: "REQ-999",
      criterionId: "",
      module: "X",
      type: "positive",
      title: "Invented scenario",
      steps: ["do something"],
      expected: "something happens",
    });
    await critic.run(ctx);
    expect(ctx.state.criticRepaired.scenarios).toBe(1);
    expect(ctx.state.scenarios.some((s) => s.id === "SC-BAD")).toBe(false);
    expect(ctx.state.criticIssues[0].check).toBe("SCENARIO_UNKNOWN_REQUIREMENT");
  });
});

test("test 12 : release plan never exceeds the time budget and defers the rest", async () => {
  const small = await runPipeline(sampleOptions(tempDir(), { testers: 1, days: 0.1, minutesPerDay: 300 }));
  expect(small.state.planSummary.capacityMin).toBe(30);
  expect(small.state.planSummary.usedMin).toBeLessThanOrEqual(30);
  expect(small.state.plan.some((p) => p.decision === "Deferred")).toBe(true);
  // Failed cases under high-risk requirements are scheduled first.
  const first = small.state.plan.find((p) => p.rank === 1);
  expect(["TC-012", "TC-010"]).toContain(first.id);
});

test("test 13 : report HTML escapes untrusted input", async () => {
  const dir = tempDir();
  const requirements = path.join(dir, "requirements.csv");
  const testCases = path.join(dir, "test_cases.csv");
  fs.writeFileSync(
    requirements,
    'req_id,module,description,priority,platform,acceptance_criteria\nREQ-1,Playback,"<script>alert(1)</script> Start playback",P1,Web,"Playback starts within 3 seconds"\n'
  );
  fs.writeFileSync(
    testCases,
    'tc_id,title,steps,expected_result,module,priority,linked_req,last_status\nTC-1,"<img src=x onerror=alert(1)>","1. Open","Playback starts within 3 seconds",Playback,P1,REQ-1,Pass\n'
  );
  const outDir = path.join(dir, "out");
  await runPipeline({ requirementsFile: requirements, testCasesFile: testCases, outDir });
  const html = fs.readFileSync(path.join(outDir, "QA_Report.html"), "utf8");
  expect(html).not.toContain("<script>alert(1)</script>");
  expect(html).not.toContain("<img src=x");
});
