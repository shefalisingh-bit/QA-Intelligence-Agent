import { test, expect } from "@playwright/test";
const fs = require("fs");
const os = require("os");
const path = require("path");
const { readWorkbook, readWorkbookBuffer } = require("../../AI/utilities/xlsxReader");
const { readTable } = require("../../AI/utilities/csvUtil");
const { loadTestCases, loadCycleExecutions } = require("../../AI/utilities/loaders");
const { hasNegativeIntent } = require("../../AI/utilities/domain");
const { splitCriteria, splitAreas } = require("../../AI/agents/requirementAnalyst");
const { runPipeline } = require("../../AI/orchestrator");
const { createServer } = require("../../AI/server");

// Fictional workbook: a "Notes" sheet first, then test cases (with per-cycle status columns) and one requirement
// written as prose with numbered section headings.
const WORKBOOK = path.join(__dirname, "..", "..", "AI", "data", "sample", "sample_workbook.xlsx");
const tempDir = () => fs.mkdtempSync(path.join(os.tmpdir(), "qa-agent-wb-"));

test.beforeAll(() => {
  process.env.LLM_PROVIDER = "none";
});

test("test 1 : reads every sheet of an .xlsx file without extra packages", async () => {
  const sheets = readWorkbook(WORKBOOK);
  expect(sheets.map((s) => s.name)).toEqual(["Notes", "Test Cases Resume", "Requirement Resume"]);
  const testCases = sheets[1].rows;
  expect(testCases[0][0]).toBe("TC_ID");
  expect(testCases.length).toBe(6);
  expect(testCases[1][6]).toContain("\n"); // multi-line cell text is preserved
  expect(() => readWorkbookBuffer(Buffer.from("not a zip file"))).toThrow();
});

test("test 2 : picks the sheet by name and keeps the first sheet for unknown names", async () => {
  expect(readTable(WORKBOOK, "Requirement Resume")[0].req_id).toBe("SN-100");
  expect(() => readTable(WORKBOOK, "Missing")).toThrow(/not found/);
  expect(loadTestCases(WORKBOOK).length).toBe(5); // sheet chosen from its name, not "Notes"
});

test("test 3 : per-cycle status columns become execution history and the latest status", async () => {
  const testCases = loadTestCases(WORKBOOK);
  const status = Object.fromEntries(testCases.map((t) => [t.tcId, t.lastStatus]));
  // Cycle 2 wins when filled; RP3 has no cycle 2 result so cycle 1 stands.
  expect(status).toEqual({ RP1: "Pass", RP2: "Fail", RP3: "Pass", RP4: "Pass", RP5: "Pass" });
  expect(testCases[0].preCondition).toContain("signed in");
  const executions = loadCycleExecutions(WORKBOOK);
  expect(executions.length).toBe(9);
  expect(executions.filter((e) => e.tcId === "RP2").map((e) => `${e.cycle}:${e.status}`)).toEqual(["Cycle 1:Pass", "Cycle 2:Fail"]);
});

test("test 4 : prose acceptance criteria are split into headed areas with lead-in context", async () => {
  const text = "Intro line.\n1. Eligibility Rules\nShown only for signed-in users.\n2. Prompt Behaviour\nChoosing Resume:\nPlayback restarts at the saved position.\nWeb only";
  const areas = splitAreas(text);
  expect(areas.map((a) => a.title)).toEqual(["Overview", "Eligibility Rules", "Prompt Behaviour"]);
  // Short labels are headings, not criteria; a lead-in line gives context to the short line after it.
  expect(splitCriteria(areas[2].text)).toEqual(["Choosing Resume: Playback restarts at the saved position."]);
  // One numbered heading is just a list item, and one-line text keeps using ";" as a separator.
  expect(splitAreas("1. Plays within 3 seconds").length).toBe(1);
  expect(splitCriteria("Plays within 3 seconds; shows an error when offline")).toEqual(["Plays within 3 seconds", "shows an error when offline"]);
});

test("test 5 : negation words such as no and won't count as failure-path wording", async () => {
  expect(hasNegativeIntent("No ad banner will be served")).toBe(true);
  expect(hasNegativeIntent("Banner won't stack")).toBe(true);
  expect(hasNegativeIntent("Playback starts within 3 seconds")).toBe(false);
});

test("test 6 : the pipeline scores each area of a sectioned requirement and links by parent id", async () => {
  const outDir = tempDir();
  const ctx = await runPipeline({ requirementsFile: WORKBOOK, testCasesFile: WORKBOOK, outDir });
  const specs = ctx.state.specs;
  expect(specs.map((s) => s.reqId)).toEqual(["SN-100.0", "SN-100.1", "SN-100.2", "SN-100.3"]);
  expect(specs.every((s) => s.parentId === "SN-100")).toBe(true);
  expect(ctx.state.metrics.requirements).toBe(1);
  expect(ctx.state.metrics.requirementAreas).toBe(4);

  const row = (id) => ctx.state.criterionRows.find((c) => c.criterionId === id);
  expect(row("SN-100.1-C1").tcIds).toContain("RP1");
  expect(row("SN-100.2-C1").tcIds).toContain("RP2");
  expect(row("SN-100.3-C1").status).toBe("Uncovered"); // nothing tests the analytics event

  expect(ctx.state.execSummary.totals).toMatchObject({ total: 5, pass: 4, fail: 1 });
  expect(ctx.state.risks.every((r) => r.parentId === "SN-100" && typeof r.area === "string")).toBe(true);
  expect(fs.readFileSync(path.join(outDir, "traceability_matrix.csv"), "utf8")).toContain("area");
  // A test case that names the parent requirement counts as linked to every area.
  const linked = ctx.data.testCases.map((t) => ({ ...t, linkedReqs: ["SN-100"] }));
  const { linksTo } = require("../../AI/utilities/domain");
  expect(specs.every((s) => linksTo(linked[0], s))).toBe(true);
});

test.describe("workbook import through the local server", () => {
  let server;
  let base;

  test.beforeAll(async () => {
    server = createServer();
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${server.address().port}`;
  });

  test.afterAll(async () => {
    await new Promise((resolve) => server.close(resolve));
  });

  const post = (payload) =>
    fetch(`${base}/api/import`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload) });
  const fileBase64 = () => fs.readFileSync(WORKBOOK).toString("base64");

  test("test 7 : imports the matching sheet and derives executions from cycle columns", async () => {
    const tc = await (await post({ table: "testCases", fileBase64: fileBase64() })).json();
    expect(tc.sheet).toBe("Test Cases Resume");
    expect(tc.rows.length).toBe(5);
    expect(tc.rows[1]).toMatchObject({ tc_id: "RP2", last_status: "Fail", priority: "P1" });
    expect(tc.rows[0].pre_condition).toContain("signed in");
    expect(tc.executions.length).toBe(9);

    const req = await (await post({ table: "requirements", fileBase64: fileBase64() })).json();
    expect(req.sheet).toBe("Requirement Resume");
    expect(req.rows[0].req_id).toBe("SN-100");
    expect(req.rows[0].acceptance_criteria).toContain("Eligibility Rules");
  });

  test("test 8 : rejects invalid workbook uploads", async () => {
    expect((await post({ table: "testCases", fileBase64: "***" })).status).toBe(400);
    const notZip = await post({ table: "testCases", fileBase64: Buffer.from("plain text, not a workbook").toString("base64") });
    expect(notZip.status).toBe(400);
    expect((await notZip.json()).error).toContain("Could not read the workbook");
  });
});
