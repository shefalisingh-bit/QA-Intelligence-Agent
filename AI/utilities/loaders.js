const path = require("path");
const { readTable, rowsToObjects } = require("./csvUtil");
const { readWorkbook } = require("./xlsxReader");

// Accepted column names per field (client exports differ). The first non-empty match wins.
const ALIASES = {
  requirements: {
    req_id: ["req_id", "requirement_id", "id", "key"],
    module: ["module", "feature", "component", "area"],
    description: ["description", "summary", "requirement", "title"],
    priority: ["priority", "severity"],
    platform: ["platform", "platforms", "device", "devices"],
    acceptance_criteria: ["acceptance_criteria", "acceptance_criterion", "ac", "criteria"],
  },
  testCases: {
    tc_id: ["tc_id", "test_case_id", "testcase_id", "id", "key"],
    title: ["title", "name", "summary", "test_case", "test_case_title"],
    pre_condition: ["pre_condition", "precondition", "preconditions", "pre_conditions"],
    steps: ["steps", "test_steps", "procedure"],
    expected_result: ["expected_result", "expected", "expected_results", "expected_outcome"],
    module: ["module", "feature", "component", "area"],
    priority: ["priority", "severity"],
    linked_req: ["linked_req", "linked_requirement", "requirement_id", "req_id", "requirement"],
    last_status: ["last_status", "status", "result"],
  },
  executions: {
    tc_id: ["tc_id", "test_case_id", "testcase_id", "id"],
    cycle: ["cycle", "run", "build", "release"],
    status: ["status", "result"],
    defect_id: ["defect_id", "bug_id", "defect"],
    executed_on: ["executed_on", "date", "executed_date"],
    duration_min: ["duration_min", "duration", "duration_minutes"],
  },
  defects: {
    defect_id: ["defect_id", "bug_id", "id", "key"],
    module: ["module", "feature", "component", "area"],
    severity: ["severity", "priority"],
    summary: ["summary", "title", "description"],
    root_cause: ["root_cause", "cause"],
    release: ["release", "found_in_release", "version"],
  },
};

// Workbooks usually hold several sheets. Choose the one whose name fits the table; otherwise the first sheet.
const SHEET_HINTS = {
  requirements: /^(?!.*test).*(requirement|\breq)/i,
  testCases: /test\s*cases?|\btc\b/i,
  executions: /execution|result|\brun/i,
  defects: /defect|bug/i,
};

function chooseSheet(sheets, table) {
  const hint = SHEET_HINTS[table];
  return (hint && sheets.find((s) => hint.test(s.name))) || sheets[0];
}

// Read a table from a CSV, or from an .xlsx workbook (named sheet, else the best-fitting sheet).
function readTableFor(table, filePath, sheetName) {
  if (!sheetName && path.extname(filePath).toLowerCase() === ".xlsx") {
    const sheet = chooseSheet(readWorkbook(filePath), table);
    if (!sheet) throw new Error(`No sheets found in ${filePath}.`);
    return rowsToObjects(sheet.rows);
  }
  return readTable(filePath, sheetName);
}

// Pick the first non-empty value among possible column names.
function pick(row, aliases, fallback = "") {
  for (const alias of aliases) {
    if (row[alias] !== undefined && String(row[alias]).trim() !== "") return String(row[alias]).trim();
  }
  return fallback;
}

// 1 = highest priority ... 4 = lowest
function parsePriority(value) {
  const v = String(value || "").toLowerCase().trim();
  if (["1", "p1", "p0", "critical", "blocker", "highest", "urgent"].includes(v)) return 1;
  if (["2", "p2", "high", "major"].includes(v)) return 2;
  if (["3", "p3", "medium", "normal", "moderate"].includes(v)) return 3;
  if (["4", "p4", "low", "minor", "lowest", "trivial"].includes(v)) return 4;
  return 3;
}

function parseStatus(value) {
  const v = String(value || "").toLowerCase().trim();
  if (["pass", "passed", "p"].includes(v)) return "Pass";
  if (["fail", "failed", "f"].includes(v)) return "Fail";
  if (["blocked", "block"].includes(v)) return "Blocked";
  return "Not Run";
}

function parseSeverity(value) {
  const v = String(value || "").toLowerCase().trim();
  if (["critical", "blocker", "s1", "1"].includes(v)) return 4;
  if (["high", "major", "s2", "2"].includes(v)) return 3;
  if (["medium", "moderate", "s3", "3"].includes(v)) return 2;
  return 1;
}

const SEVERITY_LABEL = { 4: "Critical", 3: "High", 2: "Medium", 1: "Low" };

function splitList(value) {
  return String(value || "")
    .split(/[,;|]/)
    .map((s) => s.trim())
    .filter(Boolean);
}

// Many teams keep one status column per test cycle ("Status Cycle 1", "Status Cycle 2", ...).
// Recognise those columns so they become execution history instead of being ignored.
const CYCLE_COLUMN = /^(?:status_)?cycle_?(\d+)(?:_status)?$/;

function cycleColumns(row) {
  return Object.keys(row)
    .map((key) => ({ key, match: key.match(CYCLE_COLUMN) }))
    .filter((c) => c.match)
    .map((c) => ({ key: c.key, cycle: Number(c.match[1]) }))
    .sort((a, b) => a.cycle - b.cycle);
}

// Status of the highest-numbered cycle that has a value, or null when the row has no cycle columns.
function latestCycleStatus(row) {
  const filled = cycleColumns(row).filter((c) => String(row[c.key] || "").trim() !== "");
  return filled.length ? parseStatus(row[filled[filled.length - 1].key]) : null;
}

// Turn per-cycle status columns of raw test case rows into canonical execution rows.
function deriveExecutions(rawRows) {
  const out = [];
  rawRows.forEach((row) => {
    const tcId = pick(row, ALIASES.testCases.tc_id);
    if (!tcId) return;
    cycleColumns(row).forEach((c) => {
      if (String(row[c.key] || "").trim() === "") return;
      out.push({ tc_id: tcId, cycle: `Cycle ${c.cycle}`, status: parseStatus(row[c.key]), defect_id: "", executed_on: "", duration_min: "" });
    });
  });
  return out;
}

function loadRequirements(filePath, sheetName) {
  const a = ALIASES.requirements;
  return readTableFor("requirements", filePath, sheetName).map((r, i) => ({
    reqId: pick(r, a.req_id, `REQ-${i + 1}`),
    module: pick(r, a.module, "General"),
    description: pick(r, a.description),
    priority: parsePriority(pick(r, a.priority)),
    platform: pick(r, a.platform),
    acceptanceCriteria: pick(r, a.acceptance_criteria),
  }));
}

function loadTestCases(filePath, sheetName) {
  const a = ALIASES.testCases;
  return readTableFor("testCases", filePath, sheetName).map((r, i) => ({
    tcId: pick(r, a.tc_id, `TC-${i + 1}`),
    title: pick(r, a.title),
    preCondition: pick(r, a.pre_condition),
    steps: pick(r, a.steps),
    expectedResult: pick(r, a.expected_result),
    module: pick(r, a.module, "General"),
    priority: parsePriority(pick(r, a.priority)),
    linkedReqs: splitList(pick(r, a.linked_req)),
    lastStatus: latestCycleStatus(r) || parseStatus(pick(r, a.last_status)),
  }));
}

// Execution history taken from per-cycle status columns of the test case sheet (see deriveExecutions).
function loadCycleExecutions(filePath, sheetName) {
  return deriveExecutions(readTableFor("testCases", filePath, sheetName)).map((r) => ({
    tcId: r.tc_id,
    cycle: r.cycle,
    status: r.status,
    defectId: "",
    executedOn: "",
    durationMin: 0,
  }));
}

function loadExecutions(filePath, sheetName) {
  if (!filePath) return [];
  const a = ALIASES.executions;
  return readTableFor("executions", filePath, sheetName).map((r) => ({
    tcId: pick(r, a.tc_id),
    cycle: pick(r, a.cycle),
    status: parseStatus(pick(r, a.status)),
    defectId: pick(r, a.defect_id),
    executedOn: pick(r, a.executed_on),
    durationMin: Number(pick(r, a.duration_min, "0")) || 0,
  }));
}

function loadDefects(filePath, sheetName) {
  if (!filePath) return [];
  const a = ALIASES.defects;
  return readTableFor("defects", filePath, sheetName).map((r, i) => ({
    defectId: pick(r, a.defect_id, `DEF-${i + 1}`),
    module: pick(r, a.module, "General"),
    severity: parseSeverity(pick(r, a.severity)),
    summary: pick(r, a.summary),
    rootCause: pick(r, a.root_cause),
    release: pick(r, a.release),
  }));
}

// Map rows with arbitrary client column names onto the canonical columns used by the UI and CSV files,
// normalising priority, status and severity to their canonical labels.
function canonicalizeRows(table, rows) {
  const aliases = ALIASES[table];
  if (!aliases) throw new Error(`Unknown table "${table}".`);
  return rows.map((row) => {
    const out = {};
    Object.keys(aliases).forEach((column) => {
      out[column] = pick(row, aliases[column]);
    });
    if (out.priority !== undefined) out.priority = `P${parsePriority(out.priority)}`;
    if (table === "testCases") out.last_status = latestCycleStatus(row) || parseStatus(out.last_status);
    if (table === "executions") out.status = parseStatus(out.status);
    if (table === "defects") out.severity = SEVERITY_LABEL[parseSeverity(out.severity)];
    return out;
  });
}

module.exports = {
  ALIASES,
  loadRequirements,
  loadTestCases,
  loadExecutions,
  loadCycleExecutions,
  loadDefects,
  chooseSheet,
  canonicalizeRows,
  deriveExecutions,
  parsePriority,
  parseStatus,
  parseSeverity,
};
