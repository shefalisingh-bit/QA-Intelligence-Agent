import { test, expect } from "@playwright/test";
const { createServer } = require("../../AI/server");
const { findConflicts } = require("../../AI/utilities/storyRisk");

let server;
let base;
test.beforeAll(async () => {
  process.env.LLM_PROVIDER = "none";
  server = createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});
test.afterAll(async () => {
  await new Promise((resolve) => server.close(resolve));
});
const post = async (path, payload) => {
  const res = await fetch(`${base}${path}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload) });
  return { status: res.status, body: await res.json() };
};

// Three tracked stories with their test cases; T1 is failing and T6 belongs to no story.
const requirements = [
  { req_id: "US-001", module: "Playback", description: "As a viewer, I want to resume a title from where I stopped, so that I do not lose my place.", priority: "P2", platform: "Web, Android", acceptance_criteria: "Playback restarts within 3 seconds when the user chooses Resume.\nThe resume prompt shows the title name." },
  { req_id: "US-002", module: "Downloads", description: "As a subscriber, I want to download episodes, so that I can watch offline.", priority: "P3", platform: "Android", acceptance_criteria: "Downloaded episodes play without a network connection.\nA download can be paused and resumed." },
  { req_id: "US-003", module: "Billing", description: "As a subscriber, I want to see my invoices, so that I can track payments.", priority: "P3", platform: "Web", acceptance_criteria: "Invoices are listed by month." },
];
const tc = (id, title, linked, status, module) => ({ tc_id: id, title, pre_condition: "", steps: "1. Launch the app\n2. Open the screen", expected_result: `1. App should launch\n2. ${title.replace(/^To verify /, "")}`, module, priority: "P2", linked_req: linked, last_status: status });
const testCases = [
  tc("T1", "To verify playback restarts within 3 seconds when the user chooses Resume", "US-001", "Fail", "Playback"),
  tc("T2", "To verify the resume prompt shows the title name", "US-001", "Pass", "Playback"),
  tc("T3", "To verify downloaded episodes play without a network connection", "US-002", "Pass", "Downloads"),
  tc("T4", "To verify a download can be paused and resumed", "US-002", "Not Run", "Downloads"),
  tc("T5", "To verify invoices are listed by month", "US-003", "Pass", "Billing"),
  tc("T6", "To verify the app icon is shown on the home screen", "", "Pass", "Launcher"),
];
const portfolio = { requirements, testCases };

test("test 1 : the traceability matrix links every criterion to its test cases and results", async () => {
  const { status, body } = await post("/api/run", portfolio);
  expect(status).toBe(200);
  const rtm = body.traceability;
  expect(rtm.summary).toMatchObject({ requirements: 3, criteria: 5, tests: 6 });
  expect(rtm.summary.covered + rtm.summary.partial + rtm.summary.uncovered).toBe(5);

  const resume = rtm.rows.find((r) => /restarts within 3 seconds/.test(r.criterion));
  expect(resume.requirementId).toBe("US-001");
  expect(resume.coverage).toBe("Covered");
  expect(resume.tests.map((t) => t.tcId)).toContain("T1");
  expect(resume.tests.find((t) => t.tcId === "T1")).toMatchObject({ status: "Fail" });

  const story = rtm.requirements.find((r) => r.requirementId === "US-001");
  expect(story).toMatchObject({ criteria: 2, tests: 2, failing: 1 });
  expect(story.coveragePct).toBe(100);
  expect(rtm.summary.failingTests).toBeGreaterThanOrEqual(1);

  // A test case that traces to no criterion is listed the other way round.
  expect(rtm.orphans.map((o) => o.tcId)).toEqual(["T6"]);
  expect(rtm.summary.orphanTests).toBe(1);
  expect(rtm.summary.linkedTests).toBe(5);
});

test("test 2 : a requirement without acceptance criteria shows up as uncovered", async () => {
  const bare = { req_id: "US-009", module: "Search", description: "Search the catalogue", priority: "P3", platform: "", acceptance_criteria: "" };
  const { body } = await post("/api/run", { requirements: [bare], testCases: [testCases[0]] });
  const row = body.traceability.rows.find((r) => r.requirementId === "US-009");
  expect(row).toMatchObject({ criterion: "(no acceptance criteria)", coverage: "Uncovered" });
  expect(body.traceability.requirements[0].status).toBe("Uncovered");
});

test("test 3 : criteria that differ only by a number are reported as a conflict, near copies as duplicates", async () => {
  const story = (id, texts) => ({ id, criteria: texts.map((text, i) => ({ id: `${id}-C${i}`, text })) });
  const found = findConflicts(story("NEW", ["Playback restarts within 5 seconds when the user chooses Resume.", "Subtitles are never shown for kids profiles.", "Searching shows recent queries first."]), [
    story("US-001", ["Playback restarts within 3 seconds when the user chooses Resume.", "Subtitles are shown for kids profiles."]),
    story("US-004", ["Searching shows the recent queries first."]),
  ]);
  const byKind = Object.fromEntries(found.map((c) => [c.kind, c]));
  expect(byKind.conflict).toMatchObject({ storyId: "US-001", removedWords: ["3"], addedWords: ["5"] });
  expect(found.filter((c) => c.kind === "conflict").length).toBe(2); // the number and the "never"
  expect(found.some((c) => c.kind === "duplicate" && c.storyId === "US-004")).toBe(true);
  expect(found[0].kind).toBe("conflict"); // conflicts are listed first
});

test("test 4 : a new story is scored against the tracked stories with reasons", async () => {
  const message = "As a viewer, I want playback to restart quickly when I choose Resume, so that I do not wait.\nAcceptance Criteria:\nPlayback restarts within 5 seconds when the user chooses Resume.\nThe resume prompt shows the title name and the time left.";
  const { status, body } = await post("/api/bot", { ...portfolio, message });
  expect(status).toBe(200);
  expect(body.intent).toBe("assess");
  const card = body.card;
  expect(card.type).toBe("assessment");

  // The score is the sum of its factors, each within its stated maximum, and the maxima add up to 100.
  expect(card.risk.factors.length).toBe(6);
  expect(card.risk.factors.reduce((sum, f) => sum + f.points, 0)).toBe(card.risk.score);
  expect(card.risk.factors.every((f) => f.points >= 0 && f.points <= f.max)).toBe(true);
  expect(card.risk.factors.reduce((sum, f) => sum + f.max, 0)).toBe(100);
  expect(["Low", "Medium", "High", "Critical"]).toContain(card.risk.band);

  // It finds the tracked story it touches, the conflicting wording, and the failing test to re-run first.
  expect(card.related[0]).toMatchObject({ reqId: "US-001", sameModule: true });
  expect(card.related.find((r) => r.reqId === "US-001").failing).toBe(1);
  expect(card.conflicts[0]).toMatchObject({ kind: "conflict", storyId: "US-001", removedWords: ["3"], addedWords: ["5"] });
  expect(card.regression[0]).toMatchObject({ tcId: "T1", status: "Fail" });
  expect(card.questions.some((q) => q.includes("US-001"))).toBe(true);
  expect(card.actions.join(" ")).toMatch(/Triage the failing related test case/);
  expect(card.actions.join(" ")).toMatch(/conflict/);

  // The story can be tracked: the reply carries a ready requirement row, with the module taken from US-001.
  expect(body.requirement.module).toBe("Playback");
  expect(body.requirement.acceptance_criteria).toContain("within 5 seconds");
  expect(card.moduleFrom).toBe("US-001");
});

test("test 5 : an unrelated story is lower risk than one that touches a failing area", async () => {
  const related = await post("/api/bot", { ...portfolio, message: "As a viewer, I want playback to restart within 5 seconds when I choose Resume, so that I do not wait.\nAcceptance Criteria:\nPlayback restarts within 5 seconds when the user chooses Resume.", module: "Playback" });
  const unrelated = await post("/api/bot", { ...portfolio, message: "As a parent, I want to lock the kids profile with a pin, so that children cannot change settings.\nAcceptance Criteria:\nThe kids profile asks for a pin before settings open.", module: "Profiles" });
  const neighbours = (r) => r.body.card.risk.factors.find((f) => f.key === "neighbourhood").points;
  expect(neighbours(related)).toBeGreaterThan(neighbours(unrelated));
  expect(unrelated.body.card.related.some((r) => r.reqId === "US-001")).toBe(false);
  expect(unrelated.body.card.conflicts).toEqual([]);
});

test("test 6 : the bot works with no tracked stories and says criteria were derived", async () => {
  const { status, body } = await post("/api/bot", { requirements: [], testCases: [], message: "As a viewer, I want to save a title to my list, so that I can watch it later." });
  expect(status).toBe(200);
  expect(body.card.related).toEqual([]);
  expect(body.card.derived).toBe(true);
  expect(body.card.actions.join(" ")).toMatch(/derived from the story/);
  // Portfolio questions with nothing tracked get a clear answer instead of an error.
  const none = await post("/api/bot", { requirements: [], testCases: [], message: "which stories are riskiest?" });
  expect(none.body.text).toMatch(/do not track any stories/);
});

test("test 7 : the bot answers questions about the tracked stories", async () => {
  const ask = async (message) => (await post("/api/bot", { ...portfolio, message })).body;

  const risk = await ask("Which stories are riskiest?");
  expect(risk.intent).toBe("portfolio");
  expect(risk.card.rows.length).toBe(3);
  expect(risk.card.rows.map((r) => r[0]).sort()).toEqual(["US-001", "US-002", "US-003"]);

  const failing = await ask("what is failing?");
  expect(failing.intent).toBe("failing");
  expect(failing.card.rows).toEqual([["T1", "To verify playback restarts within 3 seconds when the user chooses Resume", "US-001", "-"]]);

  const gaps = await ask("what is untested?");
  expect(gaps.intent).toBe("gaps");

  const detail = await ask("tell me about us-002");
  expect(detail.intent).toBe("story");
  expect(detail.card.title).toBe("US-002 acceptance criteria");
  expect(detail.card.rows.length).toBe(2);

  const help = await ask("hi");
  expect(help.intent).toBe("help");
  expect(help.known).toBe("3 stories and 6 test case(s)");
});

test("test 8 : the bot rejects empty or oversized input", async () => {
  expect((await post("/api/bot", { ...portfolio, message: "   " })).status).toBe(400);
  expect((await post("/api/bot", { requirements: "bad", testCases: [], message: "hello there" })).status).toBe(400);
  expect((await post("/api/bot", { requirements: [{ req_id: "X-1", module: "", description: "" }], testCases: [], message: "hello there" })).status).toBe(400);
});
