// Local web UI for the QA intelligence agent.
//   node AI/server.js [--port 3030]      then open http://127.0.0.1:3030
//
// Security model: the server listens on 127.0.0.1 only, rejects unexpected Host/Origin headers (DNS rebinding
// and cross-site requests), requires JSON for POSTs, caps request size and serves only whitelisted files.
const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const os = require("os");
try {
  require("dotenv").config();
} catch (error) {
  // dotenv is optional here; environment variables can also be set in the shell.
}
const { log } = require("../API/utilities/logger");
const { runPipeline } = require("./orchestrator");
const { writeCsv, csvTextToObjects, rowsToObjects, readTable } = require("./utilities/csvUtil");
const { readWorkbookBuffer } = require("./utilities/xlsxReader");
const { buildWorkbook, MAX_COLUMNS } = require("./utilities/xlsxWriter");
const { canonicalizeRows, deriveExecutions, chooseSheet } = require("./utilities/loaders");
const { createLlmClient } = require("./utilities/llmClient");
const { draftDefects } = require("./utilities/defectDrafts");
const { diffCriteria } = require("./utilities/requirementDiff");
const { buildTraceability } = require("./utilities/traceability");
const { storiesFromDocx } = require("./utilities/storyDocs");
const { assessNewStory, portfolioOverview, coverageGaps, failingTests, storyDetail } = require("./utilities/storyRisk");
const { Bm25Index } = require("./rag/retriever");
const { splitLines, numbered, shape, statement, splitTrigger } = require("./utilities/testCaseStyle");

const HOST = "127.0.0.1";
const DEFAULT_PORT = 3030;
const UI_DIR = path.join(__dirname, "ui");
const SAMPLE_DIR = path.join(__dirname, "data", "sample");
const RUNS_DIR = path.join(__dirname, "reports", "runs");
const SAVED_DIR = path.join(__dirname, "data", "saved"); // the user's own stories and test cases; gitignored
const MAX_BODY_BYTES = 5 * 1024 * 1024;
const MAX_DOCX_BODY_BYTES = 25 * 1024 * 1024; // Word files travel as base64 (about 4/3 larger)
const MAX_DOCX_FILES = 20;
const MAX_ROWS = 5000;
const MAX_CELL_LENGTH = 32767; // Excel's own per-cell limit; long requirement write-ups must not be cut off

// Single source of truth for the columns of each input table. To add a field, add it here, to ALIASES in
// utilities/loaders.js, and to SCHEMA in ui/app.js.
const TABLES = {
  requirements: {
    file: "requirements.csv",
    columns: ["req_id", "module", "description", "priority", "platform", "acceptance_criteria"],
    required: ["req_id", "module", "description"],
    idColumn: "req_id",
  },
  testCases: {
    file: "test_cases.csv",
    columns: ["tc_id", "title", "pre_condition", "steps", "expected_result", "module", "priority", "linked_req", "last_status"],
    required: ["tc_id", "title"],
    idColumn: "tc_id",
  },
  executions: {
    file: "execution_results.csv",
    columns: ["tc_id", "cycle", "status", "defect_id", "executed_on", "duration_min"],
    required: ["tc_id"],
    idColumn: null,
  },
  defects: {
    file: "defect_history.csv",
    columns: ["defect_id", "module", "severity", "summary", "root_cause", "release"],
    required: ["defect_id"],
    idColumn: "defect_id",
  },
};
const SAMPLE_FILES = {
  requirements: "requirements.csv",
  testCases: "test_cases.csv",
  executions: "execution_results.csv",
  defects: "defect_history.csv",
};

const STATIC_FILES = {
  "/": { file: "index.html", type: "text/html; charset=utf-8" },
  "/app.js": { file: "app.js", type: "text/javascript; charset=utf-8" },
  "/styles.css": { file: "styles.css", type: "text/css; charset=utf-8" },
};
const REPORT_TYPES = { ".html": "text/html; charset=utf-8", ".md": "text/markdown; charset=utf-8", ".csv": "text/csv; charset=utf-8", ".json": "application/json; charset=utf-8" };

const XLSX_TYPE = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

// Files offered in the UI; every other output stays in the run folder and is still served by name.
const DOWNLOADS = ["QA_Report.html", "suggested_test_cases.csv", "test_cases_updated.csv", "traceability_matrix.csv"];

const UI_CSP = "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; frame-src 'self'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
const REPORT_CSP = "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'self'";

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function baseHeaders(extra = {}) {
  return { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer", ...extra };
}

function sendJson(res, status, body) {
  res.writeHead(status, baseHeaders({ "Content-Type": "application/json; charset=utf-8" }));
  res.end(JSON.stringify(body));
}

function readJsonBody(req, maxBytes = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    if (!/^application\/json(\s*;|$)/i.test(req.headers["content-type"] || "")) {
      reject(new HttpError(415, "Content-Type must be application/json."));
      return;
    }
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(new HttpError(413, "Request body too large."));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"));
      } catch (error) {
        reject(new HttpError(400, "Request body is not valid JSON."));
      }
    });
    req.on("error", () => reject(new HttpError(400, "Could not read the request body.")));
  });
}

// Keep only known columns, coerce to trimmed strings, drop fully empty rows, and validate required fields
// and duplicate ids so one bad row cannot silently corrupt the run.
// strict = false is used for the saved workspace: it cleans the rows but keeps work in progress (blank or duplicate ids).
function sanitizeTable(name, rows, strict = true) {
  const spec = TABLES[name];
  if (rows === undefined || rows === null) return [];
  if (!Array.isArray(rows)) throw new HttpError(400, `"${name}" must be an array of rows.`);
  if (rows.length > MAX_ROWS) throw new HttpError(400, `"${name}" has more than ${MAX_ROWS} rows.`);
  const clean = rows
    .filter((row) => row && typeof row === "object")
    .map((row) => {
      const out = {};
      spec.columns.forEach((c) => {
        out[c] = row[c] === undefined || row[c] === null ? "" : String(row[c]).trim().slice(0, MAX_CELL_LENGTH);
      });
      return out;
    })
    .filter((row) => Object.values(row).some((v) => v !== ""));
  if (!strict) return clean;

  clean.forEach((row, i) => {
    const missing = spec.required.filter((c) => !row[c]);
    if (missing.length) throw new HttpError(400, `${name} row ${i + 1}: missing ${missing.join(", ")}.`);
  });
  if (spec.idColumn) {
    const seen = new Set();
    clean.forEach((row) => {
      const id = row[spec.idColumn];
      if (seen.has(id)) throw new HttpError(400, `${name}: duplicate ${spec.idColumn} "${id}".`);
      seen.add(id);
    });
  }
  return clean;
}

function toNumber(value, fallback, min, max, label) {
  if (value === undefined || value === "" || value === null) return fallback;
  const n = Number(value);
  if (!Number.isFinite(n) || n < min || n > max) throw new HttpError(400, `${label} must be a number between ${min} and ${max}.`);
  return n;
}

// Draft and improved test cases the UI can add to the Test Cases tab with one click.
function shapeSuggestions(ctx) {
  const specById = new Map(ctx.state.specs.map((s) => [s.reqId, s]));
  const tcById = new Map(ctx.data.testCases.map((tc) => [tc.tcId, tc]));
  return ctx.state.suggestions.map((s) => {
    const spec = specById.get(s.reqId);
    return {
      id: s.suggestionId,
      type: s.type,
      reqId: s.reqId,
      criterionId: s.criterionId,
      scenarioType: s.scenarioType,
      linkedReq: spec ? spec.parentId || spec.reqId : s.reqId,
      area: spec ? spec.area : "",
      tcId: s.tcId,
      module: s.module,
      platform: s.platform || "",
      title: s.title,
      preCondition: s.preCondition || "",
      steps: s.steps,
      expectedResult: s.expectedResult,
      currentExpected: s.tcId && tcById.has(s.tcId) ? tcById.get(s.tcId).expectedResult : "",
      priority: s.priority,
      rationale: s.rationale,
      needsClarification: s.needsClarification,
    };
  });
}

// ---------- user story -> test cases ----------
const MAX_STORY_LENGTH = 10000;
const STORY_PATTERN = /^as\s+an?\s+(.+?)[,\s]+i\s+(?:want|need|would like|wish)(?:\s+to)?\s+(.+?)(?:[,\s]+so\s+that\s+(.+?))?\.?$/is;
const MODAL = /\b(must|should|shall|will|can|able|cannot|not)\b/i;

// "As a viewer, I want to resume where I stopped" -> "A viewer can resume where the user stopped." Without
// that shape, each sentence that states behaviour becomes a criterion, else the whole text is one criterion.
function deriveCriteria(story) {
  const text = story.replace(/[ \t]+/g, " ").trim();
  const single = text.replace(/\s*\n\s*/g, " ");
  const m = single.match(STORY_PATTERN);
  if (m) {
    const actor = m[1].trim().replace(/^(the|a|an)\s+/i, "");
    const want = m[2].trim().replace(/\bmy\b/gi, "their").replace(/\bme\b/gi, "them").replace(/\bI\b/g, "the user");
    return [`The ${actor} can ${want}.`];
  }
  const sentences = text.split(/(?<=[.!?])\s+|\n+/).map((s) => s.replace(/^[-*\u2022]\s*/, "").trim()).filter(Boolean);
  const behaviour = sentences.filter((s) => MODAL.test(s));
  return behaviour.length ? behaviour : [single];
}

function clip(value, max) {
  return String(value === undefined || value === null ? "" : value).trim().slice(0, max);
}

// Turns the story box (and optional criteria box) into a requirement row. Shared by the story and bot endpoints.
function prepareStory(body, reqId) {
  let story = clip(body.story, MAX_STORY_LENGTH);
  if (!story) throw new HttpError(400, "Enter a user story first.");
  let criteriaText = clip(body.acceptanceCriteria, MAX_STORY_LENGTH);
  // Pasting "story ... Acceptance Criteria: ..." in one box is fine: the second part becomes the criteria.
  const embedded = story.split(/\n\s*acceptance criteria\s*:?\s*\n/i);
  if (embedded.length > 1) {
    story = embedded[0].trim();
    if (!criteriaText) criteriaText = embedded.slice(1).join("\n").trim();
  }
  const derived = !criteriaText;
  if (derived) criteriaText = deriveCriteria(story).join("\n");

  const priority = /^P[1-4]$/.test(String(body.priority || "")) ? body.priority : "P3";
  const requirement = {
    req_id: reqId,
    module: clip(body.module, 100) || "General",
    description: story,
    priority,
    platform: clip(body.platform, 100),
    acceptance_criteria: criteriaText,
  };
  return { requirement, derived };
}

async function handleStory(body) {
  const reqId = /^[A-Za-z0-9_.-]{1,40}$/.test(String(body.reqId || "")) ? body.reqId : "US-001";
  const { requirement, derived } = prepareStory(body, reqId);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "qa-story-"));
  try {
    const requirementsFile = path.join(dir, "requirements.csv");
    const testCasesFile = path.join(dir, "test_cases.csv");
    writeCsv(requirementsFile, [requirement], TABLES.requirements.columns);
    writeCsv(testCasesFile, [], TABLES.testCases.columns);
    // The team's own test cases (if the UI sends them) only teach the writing style; they never count as coverage.
    let styleRows = [];
    try {
      styleRows = sanitizeTable("testCases", body.testCases);
    } catch (error) {
      styleRows = []; // style examples are optional, so a bad row just means no examples
    }
    const styleFile = path.join(dir, "style_test_cases.csv");
    if (styleRows.length) writeCsv(styleFile, styleRows, TABLES.testCases.columns);
    let ctx;
    try {
      // A story starts with no test cases, so be more generous: every named platform and more OTT blind spots.
      ctx = await runPipeline({
        requirementsFile,
        testCasesFile,
        styleTestCasesFile: styleRows.length ? styleFile : undefined,
        allowEmptyTestCases: true,
        rejectedTitles: cleanTitles(body.rejectedTitles),
        expandPlatforms: true,
        blindSpotMinCoverage: 0.1,
        blindSpotLimit: 3,
        maxDimensionScenarios: 3,
        outDir: path.join(dir, "out"),
      });
    } catch (error) {
      throw new HttpError(400, `The agent could not process this story: ${error.message}`);
    }
    return {
      requirement,
      derived,
      criteria: ctx.state.specs.flatMap((s) => s.criteria.map((c) => c.text)),
      suggestions: shapeSuggestions(ctx).filter((s) => s.type === "New"),
      mode: ctx.llm.mode,
    };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true }); // temporary working files only
  }
}

// ---------- risk bot: answers about the tracked stories and scores a new story against them ----------
const BOT_STORY_SHAPE = /\bas an?\b[\s\S]{3,}\bi\s+(?:want|need|would like|wish)\b/i;
const BOT_LONG_MESSAGE_WORDS = 25;
const BOT_MIN_STORY_WORDS = 5;
const BOT_MODULE_MIN_COVERAGE = 0.35; // how alike a tracked story must be for the bot to borrow its module
const BOT_MAX_ROWS = 10;
const BOT_HELP =
  "I keep track of the stories and test cases in your Requirements and Test Cases tabs. Paste a new user story and I will tell you how risky it is, " +
  "which tracked stories it touches, where its wording conflicts with them and which existing tests to re-run. " +
  "You can also ask: which stories are riskiest, what is untested, what is failing, or about a story by its id (for example US-003).";

const escapeRegExp = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function detectBotIntent(message, requirements) {
  const words = message.split(/\s+/).filter(Boolean).length;
  if (BOT_STORY_SHAPE.test(message) || /acceptance criteria\s*:/i.test(message) || words >= BOT_LONG_MESSAGE_WORDS) return { name: "assess" };
  const mentioned = requirements
    .map((r) => r.req_id)
    .filter((id) => new RegExp(`(^|[^A-Za-z0-9])${escapeRegExp(id)}([^A-Za-z0-9]|$)`, "i").test(message))
    .sort((a, b) => b.length - a.length);
  if (mentioned.length) return { name: "story", reqId: mentioned[0] };
  if (words <= 6 && /\b(help|hello|hi|hey|what can you do)\b/i.test(message)) return { name: "help" };
  if (/\b(riskiest|highest risk|top risk|risky|risk|portfolio|overall|summary|status|overview)\b/i.test(message)) return { name: "portfolio" };
  if (/\b(untested|not covered|uncovered|gaps?|missing tests?|no tests?)\b/i.test(message)) return { name: "gaps" };
  if (/\b(fail(?:ed|ing|s)?|broken)\b/i.test(message)) return { name: "failing" };
  if (words >= BOT_MIN_STORY_WORDS) return { name: "assess" };
  return { name: "help" };
}

// Runs the whole pipeline on the tracked stories (plus the new one, when given) in a temporary folder.
async function analysePortfolio(data, extraRequirement) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "qa-bot-"));
  try {
    const files = {};
    const tables = { ...data, requirements: extraRequirement ? [...data.requirements, extraRequirement] : data.requirements };
    Object.keys(TABLES).forEach((name) => {
      if (!tables[name].length && name !== "testCases") return;
      files[name] = path.join(dir, TABLES[name].file);
      writeCsv(files[name], tables[name], TABLES[name].columns);
    });
    try {
      return await runPipeline({
        requirementsFile: files.requirements,
        testCasesFile: files.testCases,
        executionsFile: files.executions,
        defectsFile: files.defects,
        allowEmptyTestCases: true,
        outDir: path.join(dir, "out"),
      });
    } catch (error) {
      throw new HttpError(400, `The agent could not process this data: ${error.message}`);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true }); // temporary working files only
  }
}

// A story without a module borrows the module of the tracked story it most resembles.
function inferModule(requirements, text) {
  if (!requirements.length) return { module: "", from: "" };
  const index = new Bm25Index(requirements.map((r) => ({ id: r.req_id, text: `${r.module} ${r.description} ${r.acceptance_criteria}`, meta: r })));
  const best = index.search(text, 1)[0];
  return best && best.coverage >= BOT_MODULE_MIN_COVERAGE ? { module: best.doc.meta.module, from: best.doc.meta.req_id } : { module: "", from: "" };
}

const tableCard = (title, columns, rows, note = "") => ({ type: "table", title, columns, rows, note });

async function handleBot(body) {
  const message = clip(body.message, MAX_STORY_LENGTH);
  if (!message) throw new HttpError(400, "Type a message first.");
  const data = {};
  Object.keys(TABLES).forEach((name) => {
    data[name] = sanitizeTable(name, body[name]);
  });
  const intent = detectBotIntent(message, data.requirements);
  const known = `${data.requirements.length} stor${data.requirements.length === 1 ? "y" : "ies"} and ${data.testCases.length} test case(s)`;

  if (intent.name === "help") return { intent: "help", text: BOT_HELP, known };

  if (intent.name === "assess") {
    let newId = "NEW-STORY";
    for (let n = 2; data.requirements.some((r) => r.req_id === newId); n++) newId = `NEW-STORY-${n}`;
    let module = clip(body.module, 100);
    let borrowed = { module: "", from: "" };
    if (!module) {
      borrowed = inferModule(data.requirements, message);
      module = borrowed.module;
    }
    const { requirement, derived } = prepareStory({ ...body, story: message, module }, newId);
    const ctx = await analysePortfolio(data, requirement);
    const assessment = assessNewStory(ctx, newId, { derived });
    const tracked = data.requirements.length;
    const { score, band } = assessment.risk;
    const lead = assessment.risk.factors.filter((f) => f.points > 0).sort((a, b) => b.points - a.points).slice(0, 2).map((f) => f.label.toLowerCase());
    return {
      intent: "assess",
      known,
      text:
        `I compared this story with ${tracked} tracked stor${tracked === 1 ? "y" : "ies"}. Risk: ${score} of 100 (${band})` +
        `${lead.length ? `, mainly from ${lead.join(" and ")}` : ""}.` +
        `${assessment.related.length ? ` It touches ${assessment.related.map((r) => r.reqId).slice(0, 3).join(", ")}.` : ""}`,
      requirement: { module: requirement.module, description: requirement.description, priority: requirement.priority, platform: requirement.platform, acceptance_criteria: requirement.acceptance_criteria },
      card: { type: "assessment", derived, moduleFrom: borrowed.from && !clip(body.module, 100) ? borrowed.from : "", ...assessment },
    };
  }

  if (!data.requirements.length) {
    return { intent: intent.name, known, text: "I do not track any stories yet. Import or add your stories in the Requirements tab and their test cases in the Test Cases tab, then ask me again." };
  }
  const ctx = await analysePortfolio(data);

  if (intent.name === "portfolio") {
    const overview = portfolioOverview(ctx);
    const top = overview.stories.slice(0, 3).map((s) => `${s.reqId} (${s.score}, ${s.band})`).join(", ");
    return {
      intent: "portfolio",
      known,
      text: `${overview.stories.length} tracked stories, ${overview.tests} test cases. ${overview.highRisk} ${overview.highRisk === 1 ? "is" : "are"} High or Critical risk and ${overview.failing} test case(s) failed in the latest run. Riskiest: ${top}.`,
      card: tableCard("Stories by risk", ["Story", "Module", "Risk", "Coverage", "Tests", "Failing"], overview.stories.slice(0, BOT_MAX_ROWS).map((s) => [s.reqId, s.module, `${s.score} ${s.band}`, `${s.coveragePct}%`, s.tests, s.failing])),
    };
  }
  if (intent.name === "gaps") {
    const gaps = coverageGaps(ctx, BOT_MAX_ROWS);
    return {
      intent: "gaps",
      known,
      text: gaps.total ? `${gaps.total} acceptance criteria have no complete test coverage. The riskiest stories come first.` : "Every acceptance criterion has at least one test case.",
      card: gaps.total ? tableCard("Criteria without full coverage", ["Story", "Criterion", "Coverage"], gaps.items.map((g) => [g.reqId, g.criterion, g.status]), gaps.total > gaps.items.length ? `Showing ${gaps.items.length} of ${gaps.total}. The Traceability tab in Results lists all of them.` : "") : undefined,
    };
  }
  if (intent.name === "failing") {
    const failing = failingTests(ctx);
    return {
      intent: "failing",
      known,
      text: failing.length ? `${failing.length} test case(s) failed in the latest run.` : "No test case failed in the latest run.",
      card: failing.length ? tableCard("Failing test cases", ["Test case", "Title", "Story", "Defect"], failing.slice(0, BOT_MAX_ROWS).map((f) => [f.tcId, f.title, f.reqIds.join(", ") || "-", f.defect || "-"])) : undefined,
    };
  }
  // intent.name === "story"
  const detail = storyDetail(ctx, intent.reqId);
  if (!detail) return { intent: "story", known, text: `I could not find ${intent.reqId} in the tracked stories.` };
  return {
    intent: "story",
    known,
    text: `${detail.reqId} (${detail.module}, ${detail.priority}): risk ${detail.score} (${detail.band}), ${detail.failing} failing test case(s).${detail.evidence[0] ? ` ${detail.evidence[0]}` : ""}`,
    card: tableCard(`${detail.reqId} acceptance criteria`, ["Criterion", "Coverage", "Test cases"], detail.criteria.slice(0, BOT_MAX_ROWS * 2).map((c) => [c.criterion, c.status, c.tests.join(", ") || "-"])),
  };
}

// ---------- Excel export ----------
function handleExport(body) {
  const { columns, rows } = body;
  if (!Array.isArray(columns) || !columns.length || columns.length > MAX_COLUMNS || columns.some((c) => typeof c !== "string")) {
    throw new HttpError(400, "Invalid columns.");
  }
  if (!Array.isArray(rows) || rows.length > MAX_ROWS) throw new HttpError(400, `Provide between 0 and ${MAX_ROWS} rows.`);
  const cleanRows = rows.map((row) => (Array.isArray(row) ? row.slice(0, columns.length).map((v) => clip(v, MAX_CELL_LENGTH)) : []));
  const fileName = /^[A-Za-z0-9_.-]{1,60}\.xlsx$/.test(String(body.fileName || "")) ? body.fileName : "export.xlsx";
  return { fileName, buffer: buildWorkbook({ columns: columns.map((c) => clip(c, 100)), rows: cleanRows, name: clip(body.sheetName, 31) }) };
}

// ---------- review feedback: drafts the user rejected are not offered again ----------
const MAX_REJECTED_TITLES = 500;
const MAX_TITLE_LENGTH = 300;
function cleanTitles(value) {
  if (!Array.isArray(value)) return [];
  return value.filter((t) => typeof t === "string" && t.trim()).slice(0, MAX_REJECTED_TITLES).map((t) => clip(t, MAX_TITLE_LENGTH));
}

// ---------- suite quality findings ----------
const QUALITY_KINDS = {
  SAME_STEPS: { label: "Copy of another test case", pattern: /^Steps and expected result are identical/, action: "Write steps and an expected result that check what the title says, or retire the case." },
  TITLE_MISMATCH: { label: "Title does not match the test", pattern: /^Only \d+%/, action: "Make the title and the steps/expected result describe the same behaviour." },
  DUPLICATE: { label: "Near-duplicate", pattern: /^Near-duplicate/, action: "Keep one of the two and retire the other." },
};

function shapeQuality(ctx) {
  return ctx.state.tcHealth.flatMap((t) =>
    t.issues
      .filter((issue) => QUALITY_KINDS[issue])
      .map((issue) => ({
        tcId: t.tcId,
        title: t.title,
        module: t.module,
        kind: issue,
        label: QUALITY_KINDS[issue].label,
        detail: t.details.find((d) => QUALITY_KINDS[issue].pattern.test(d)) || "",
        action: QUALITY_KINDS[issue].action,
      }))
  );
}

// ---------- requirement change impact ----------
const MAX_WORDS_SHOWN = 8;
const flatCriteria = (ctx) => ctx.state.specs.flatMap((s) => s.criteria.map((c) => ({ ...c, area: s.area })));

function linksByCriterion(ctx) {
  const map = new Map();
  ctx.state.mappings
    .filter((m) => m.method !== "borderline")
    .forEach((m) => {
      if (!map.has(m.criterionId)) map.set(m.criterionId, []);
      if (!map.get(m.criterionId).includes(m.tcId)) map.get(m.criterionId).push(m.tcId);
    });
  return map;
}

// Replace the last expected line (the actual check) and keep the set-up lines and their numbering.
function withFinalExpected(expected, line) {
  const lines = splitLines(expected);
  if (lines.length <= 1) return line;
  lines[lines.length - 1] = line;
  return numbered(lines);
}

function describeChange(change) {
  const list = (words) => words.slice(0, MAX_WORDS_SHOWN).join(" ");
  const parts = [];
  if (change.removedWords.length) parts.push(`removed: ${list(change.removedWords)}`);
  if (change.addedWords.length) parts.push(`added: ${list(change.addedWords)}`);
  return parts.length ? `Criterion changed (${parts.join("; ")}).` : "Criterion reworded.";
}

async function handleImpact(body) {
  const requirements = sanitizeTable("requirements", body.requirements);
  const testCases = sanitizeTable("testCases", body.testCases);
  const current = requirements.find((r) => r.req_id === clip(body.reqId, 80));
  if (!current) throw new HttpError(400, "Pick a requirement from the Requirements tab.");
  const criteriaText = clip(body.acceptanceCriteria, MAX_STORY_LENGTH);
  if (!criteriaText) throw new HttpError(400, "Enter the new acceptance criteria.");
  const updated = { ...current, description: clip(body.description, MAX_STORY_LENGTH) || current.description, acceptance_criteria: criteriaText };
  const rejectedTitles = cleanTitles(body.rejectedTitles);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "qa-impact-"));
  try {
    const testCasesFile = path.join(dir, "test_cases.csv");
    writeCsv(testCasesFile, testCases, TABLES.testCases.columns);
    const analyse = async (name, row) => {
      const requirementsFile = path.join(dir, `${name}_requirements.csv`);
      writeCsv(requirementsFile, [row], TABLES.requirements.columns);
      try {
        return await runPipeline({ requirementsFile, testCasesFile, allowEmptyTestCases: true, rejectedTitles, outDir: path.join(dir, `out-${name}`) });
      } catch (error) {
        throw new HttpError(400, `The agent could not process this requirement: ${error.message}`);
      }
    };
    const before = await analyse("old", current);
    const after = await analyse("new", updated);

    const changes = diffCriteria(flatCriteria(before), flatCriteria(after));
    const oldLinks = linksByCriterion(before);
    const stillMapped = new Set([...linksByCriterion(after).values()].flat());
    const survivors = new Set(changes.filter((c) => c.kind === "unchanged" || c.kind === "modified").flatMap((c) => oldLinks.get(c.old.id) || []));
    const tcById = new Map(before.data.testCases.map((tc) => [tc.tcId, tc]));

    const impacts = new Map();
    const note = (change, text) => `${change.area ? `${change.area}: ` : ""}${text}`;
    changes
      .filter((c) => c.kind === "modified")
      .forEach((c) => {
        const observe = splitTrigger(c.new).observe;
        const proposed = shape(observe) || statement(observe);
        (oldLinks.get(c.old.id) || []).forEach((tcId) => {
          const tc = tcById.get(tcId);
          const reason = note(c, `${describeChange(c)} New wording: "${c.new.text}"`);
          if (impacts.has(tcId) && impacts.get(tcId).type === "Update") {
            impacts.get(tcId).rationale += ` ${reason}`;
            return;
          }
          impacts.set(tcId, { type: "Update", tcId, title: tc.title, module: tc.module, priority: `P${tc.priority}`, currentExpected: tc.expectedResult, expectedResult: withFinalExpected(tc.expectedResult, proposed), rationale: reason });
        });
      });
    changes
      .filter((c) => c.kind === "removed")
      .forEach((c) => {
        (oldLinks.get(c.old.id) || []).forEach((tcId) => {
          if (survivors.has(tcId) || stillMapped.has(tcId) || impacts.has(tcId)) return;
          const tc = tcById.get(tcId);
          impacts.set(tcId, { type: "Review", tcId, title: tc.title, module: tc.module, priority: `P${tc.priority}`, currentExpected: tc.expectedResult, expectedResult: tc.expectedResult, rationale: note(c, `This criterion was removed: "${c.old.text}". The test case no longer maps to any criterion; retire it or confirm it is still needed.`) });
        });
      });

    const impactList = [...impacts.values()].map((impact, i) => ({ id: `IMP-${String(i + 1).padStart(3, "0")}`, reqId: current.req_id, needsClarification: impact.type === "Review", source: "heuristic", ...impact }));

    // New test cases only for criteria with nothing to update: added ones, and reworded ones no test case was checking.
    const needDrafts = new Set(changes.filter((c) => c.kind === "added" || (c.kind === "modified" && !(oldLinks.get(c.old.id) || []).length)).map((c) => c.new.id));
    const drafts = shapeSuggestions(after).filter((s) => s.type === "New" && needDrafts.has(s.criterionId));

    const count = (kind) => changes.filter((c) => c.kind === kind).length;
    return {
      requirement: { req_id: current.req_id, description: updated.description, acceptance_criteria: updated.acceptance_criteria },
      summary: { added: count("added"), modified: count("modified"), removed: count("removed"), unchanged: count("unchanged"), toUpdate: impactList.filter((i) => i.type === "Update").length, toReview: impactList.filter((i) => i.type === "Review").length, newDrafts: drafts.length },
      changes: changes.map((c) => ({ kind: c.kind, area: c.area, oldText: c.old ? c.old.text : "", newText: c.new ? c.new.text : "", removedWords: c.removedWords, addedWords: c.addedWords, similarity: c.similarity })),
      suggestions: [...impactList, ...drafts],
      mode: after.llm.mode,
    };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true }); // temporary working files only
  }
}

async function handleRun(body) {
  const data = {};
  Object.keys(TABLES).forEach((name) => {
    data[name] = sanitizeTable(name, body[name]);
  });
  if (!data.requirements.length) throw new HttpError(400, "Add at least one requirement.");
  if (!data.testCases.length) throw new HttpError(400, "Add at least one test case.");
  const opts = body.options || {};
  const options = {
    testers: toNumber(opts.testers, 2, 0.1, 100, "Testers"),
    days: toNumber(opts.days, 2, 0.1, 365, "Days"),
    minutesPerDay: toNumber(opts.minutesPerDay, 300, 30, 1440, "Minutes per day"),
  };

  const runId = `${Date.now().toString(36)}-${crypto.randomBytes(4).toString("hex")}`;
  const runDir = path.join(RUNS_DIR, runId);
  fs.mkdirSync(runDir, { recursive: true });
  const files = {};
  Object.keys(TABLES).forEach((name) => {
    if (!data[name].length) return;
    files[name] = path.join(runDir, `input_${TABLES[name].file}`);
    writeCsv(files[name], data[name], TABLES[name].columns);
  });

  let ctx;
  try {
    ctx = await runPipeline({
      ...options,
      requirementsFile: files.requirements,
      testCasesFile: files.testCases,
      executionsFile: files.executions,
      defectsFile: files.defects,
      rejectedTitles: cleanTitles(body.rejectedTitles),
      outDir: runDir,
    });
  } catch (error) {
    log(`Run ${runId} failed: ${error.message}`);
    throw new HttpError(400, `The agent could not process this data: ${error.message}`);
  }

  const outputs = fs.readdirSync(runDir).filter((f) => REPORT_TYPES[path.extname(f).toLowerCase()]).sort();
  const url = (f) => `/reports/${runId}/${encodeURIComponent(f)}`;

  const suggestions = shapeSuggestions(ctx);

  return {
    runId,
    mode: ctx.llm.mode,
    llmEnabled: ctx.llm.enabled,
    reportUrl: url("QA_Report.html"),
    files: outputs.filter((f) => DOWNLOADS.includes(f)).map((f) => ({ name: f, url: url(f) })),
    metrics: ctx.state.metrics,
    recommendations: ctx.state.recommendationItems,
    suggestions,
    quality: shapeQuality(ctx),
    defects: draftDefects(ctx),
    traceability: buildTraceability(ctx),
    risks: ctx.state.risks.slice(0, 10).map((r) => ({ reqId: r.reqId, area: r.area, module: r.module, score: r.score, band: r.band, evidence: r.evidence })),
    criticIssues: ctx.state.criticIssues,
  };
}

function loadSample() {
  const out = {};
  Object.keys(SAMPLE_FILES).forEach((name) => {
    out[name] = canonicalizeRows(name, readTable(path.join(SAMPLE_DIR, SAMPLE_FILES[name])));
  });
  return out;
}

// Import a CSV (body.text) or an .xlsx workbook (body.fileBase64) into canonical rows. For workbooks the sheet
// that fits the table is chosen by name (see chooseSheet) and its name is returned so the UI can show it.
// Test case sheets with per-cycle status columns also return the execution history derived from them.
function handleImport(body) {
  if (!TABLES[body.table]) throw new HttpError(400, "Unknown table.");
  let raw;
  let sheet = "";
  if (typeof body.fileBase64 === "string") {
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(body.fileBase64)) throw new HttpError(400, "The workbook is not valid base64.");
    let sheets;
    try {
      sheets = readWorkbookBuffer(Buffer.from(body.fileBase64, "base64"));
    } catch (error) {
      throw new HttpError(400, `Could not read the workbook: ${error.message}`);
    }
    const chosen = chooseSheet(sheets, body.table);
    if (!chosen) throw new HttpError(400, "The workbook has no sheets.");
    sheet = chosen.name.trim();
    raw = rowsToObjects(chosen.rows);
  } else if (typeof body.text === "string" && body.text.trim()) {
    raw = csvTextToObjects(body.text);
  } else {
    throw new HttpError(400, "The file is empty.");
  }
  if (raw.length > MAX_ROWS) throw new HttpError(400, `The file has more than ${MAX_ROWS} rows.`);
  const result = { rows: canonicalizeRows(body.table, raw), sheet };
  if (body.table === "testCases") result.executions = deriveExecutions(raw);
  return result;
}

// Word documents (.docx, or legacy .doc read directly from its bytes) holding user stories: one document is one story, or several when it contains several.
// body.files = [{ name, fileBase64 }]. A file that cannot be read is reported in "skipped" and does not stop the others.
function handleImportDocx(body) {
  const files = Array.isArray(body.files) ? body.files : [];
  if (!files.length) throw new HttpError(400, "Choose at least one Word (.docx or .doc) file.");
  if (files.length > MAX_DOCX_FILES) throw new HttpError(400, `Upload at most ${MAX_DOCX_FILES} Word files at a time.`);
  const stories = [];
  const skipped = [];
  files.forEach((file) => {
    const name = clip(file && file.name, 200) || "document.doc";
    try {
      if (!/\.docx?$/i.test(name)) throw new Error("Only Word .docx or .doc files can be imported.");
      if (!file || typeof file.fileBase64 !== "string" || !/^[A-Za-z0-9+/]+={0,2}$/.test(file.fileBase64)) throw new Error("The file is not valid base64.");
      const rows = canonicalizeRows("requirements", storiesFromDocx(Buffer.from(file.fileBase64, "base64"), name));
      stories.push({ file: name, rows });
    } catch (error) {
      skipped.push({ file: name, reason: error.message });
    }
  });
  return { stories, skipped };
}

// The saved workspace: the stories and test cases the user keeps, so they survive a cleared browser or a new one.
function handleSaveWorkspace(dir, body) {
  const data = {};
  ["requirements", "testCases", "executions"].forEach((name) => {
    data[name] = sanitizeTable(name, body[name], false);
  });
  const file = path.join(dir, "workspace.json");
  if (Object.values(data).every((rows) => !rows.length)) {
    // An empty workspace only replaces the saved one when the user clears everything on purpose.
    if (body.clear === true) fs.rmSync(file, { force: true });
    return { saved: false };
  }
  const savedAt = new Date().toISOString();
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(`${file}.tmp`, JSON.stringify({ savedAt, ...data }, null, 2));
  fs.renameSync(`${file}.tmp`, file);
  return { saved: true, savedAt, counts: { requirements: data.requirements.length, testCases: data.testCases.length, executions: data.executions.length } };
}

function handleLoadWorkspace(dir) {
  const file = path.join(dir, "workspace.json");
  if (!fs.existsSync(file)) return { data: null };
  try {
    const saved = JSON.parse(fs.readFileSync(file, "utf8"));
    const data = {};
    ["requirements", "testCases", "executions"].forEach((name) => {
      data[name] = sanitizeTable(name, saved[name], false);
    });
    return { data, savedAt: typeof saved.savedAt === "string" ? saved.savedAt : "" };
  } catch (error) {
    log(`The saved workspace could not be read: ${error.message}`);
    return { data: null };
  }
}

function serveStatic(res, route) {
  const entry = STATIC_FILES[route];
  const content = fs.readFileSync(path.join(UI_DIR, entry.file));
  res.writeHead(200, baseHeaders({ "Content-Type": entry.type, "Content-Security-Policy": UI_CSP }));
  res.end(content);
}

function serveReport(res, runId, file) {
  const runDir = path.resolve(RUNS_DIR, runId);
  const target = path.resolve(runDir, file);
  const type = REPORT_TYPES[path.extname(file).toLowerCase()];
  if (!type || path.dirname(target) !== runDir || !fs.existsSync(target) || !fs.statSync(target).isFile()) {
    throw new HttpError(404, "Not found.");
  }
  const headers = baseHeaders({ "Content-Type": type, "Content-Security-Policy": REPORT_CSP, "X-Frame-Options": "SAMEORIGIN" });
  if (!file.endsWith(".html")) headers["Content-Disposition"] = `attachment; filename="${file}"`;
  res.writeHead(200, headers);
  res.end(fs.readFileSync(target));
}

function createServer(options = {}) {
  const savedDir = options.savedDir || SAVED_DIR;
  const server = http.createServer(async (req, res) => {
    try {
      const port = server.address().port;
      const allowedHosts = [`127.0.0.1:${port}`, `localhost:${port}`];
      if (!allowedHosts.includes(String(req.headers.host || "").toLowerCase())) throw new HttpError(403, "Forbidden host.");
      const url = new URL(req.url, `http://${req.headers.host}`);
      const route = url.pathname;

      if (req.method === "POST" && req.headers.origin && req.headers.origin !== `http://${req.headers.host}`) {
        throw new HttpError(403, "Cross-origin requests are not allowed.");
      }

      if (req.method === "GET" && STATIC_FILES[route]) return serveStatic(res, route);
      if (req.method === "GET" && route === "/api/status") {
        const llm = createLlmClient();
        return sendJson(res, 200, { mode: llm.mode, llmEnabled: llm.enabled });
      }
      if (req.method === "GET" && route === "/api/sample") return sendJson(res, 200, loadSample());
      if (req.method === "POST" && route === "/api/import") return sendJson(res, 200, handleImport(await readJsonBody(req)));
      if (req.method === "POST" && route === "/api/import-docx") return sendJson(res, 200, handleImportDocx(await readJsonBody(req, MAX_DOCX_BODY_BYTES)));
      if (req.method === "GET" && route === "/api/workspace") return sendJson(res, 200, handleLoadWorkspace(savedDir));
      if (req.method === "POST" && route === "/api/workspace") return sendJson(res, 200, handleSaveWorkspace(savedDir, await readJsonBody(req, MAX_DOCX_BODY_BYTES)));
      if (req.method === "POST" && route === "/api/run") return sendJson(res, 200, await handleRun(await readJsonBody(req)));
      if (req.method === "POST" && route === "/api/story") return sendJson(res, 200, await handleStory(await readJsonBody(req)));
      if (req.method === "POST" && route === "/api/impact") return sendJson(res, 200, await handleImpact(await readJsonBody(req)));
      if (req.method === "POST" && route === "/api/bot") return sendJson(res, 200, await handleBot(await readJsonBody(req)));
      if (req.method === "POST" && route === "/api/export") {
        const { fileName, buffer } = handleExport(await readJsonBody(req));
        res.writeHead(200, baseHeaders({ "Content-Type": XLSX_TYPE, "Content-Disposition": `attachment; filename="${fileName}"` }));
        return res.end(buffer);
      }
      const report = req.method === "GET" && route.match(/^\/reports\/([a-z0-9-]{8,40})\/([A-Za-z0-9_.-]+)$/);
      if (report) return serveReport(res, report[1], report[2]);
      throw new HttpError(404, "Not found.");
    } catch (error) {
      if (error instanceof HttpError) return sendJson(res, error.status, { error: error.message });
      log(`Unexpected server error: ${error.message}`);
      return sendJson(res, 500, { error: "Unexpected server error. See the server console." });
    }
  });
  return server;
}

function parsePort(argv) {
  const i = argv.indexOf("--port");
  const raw = i >= 0 ? argv[i + 1] : process.env.QA_AGENT_PORT;
  const port = raw === undefined ? DEFAULT_PORT : Number(raw);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error(`Invalid port "${raw}".`);
  return port;
}

if (require.main === module) {
  try {
    const server = createServer();
    server.on("error", (error) => {
      console.error(error.code === "EADDRINUSE" ? "That port is already in use. Try: node AI/server.js --port 3031" : `Server error: ${error.message}`);
      process.exitCode = 1;
    });
    server.listen(parsePort(process.argv.slice(2)), HOST, () => {
      const llm = createLlmClient();
      console.log(`QA Intelligence Agent UI running at http://${HOST}:${server.address().port} (mode: ${llm.mode}). Press Ctrl+C to stop.`);
    });
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}

module.exports = { createServer, HOST, TABLES };
