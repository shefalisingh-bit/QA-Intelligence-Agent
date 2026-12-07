import { test, expect } from "@playwright/test";
const { diffCriteria, similarity } = require("../../AI/utilities/requirementDiff");
const { createServer } = require("../../AI/server");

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

const requirement = {
  req_id: "REQ-1",
  module: "Resume",
  description: "Resume prompt",
  priority: "P2",
  platform: "Web",
  acceptance_criteria: "The resume prompt shows the title name.\nPlayback restarts within 3 seconds when the user chooses Resume.\nThe prompt can be dismissed with the close button.",
};
const tc = (id, title, expected, extra = {}) => ({
  tc_id: id,
  module: "Resume",
  priority: "P2",
  title,
  pre_condition: "A partly watched title exists",
  steps: "1. Launch the app\n2. Open a partly watched title",
  expected_result: `1. App should launch successfully\n2. ${expected}`,
  linked_req: "REQ-1",
  last_status: "Not Run",
  ...extra,
});
const suite = [
  tc("T1", "To verify the resume prompt shows the title name", "The resume prompt should show the title name"),
  tc("T2", "To verify playback restarts within 3 seconds when the user chooses Resume", "Playback should restart within 3 seconds"),
  tc("T3", "To verify the prompt can be dismissed with the close button", "The prompt should close"),
];

test("test 1 : criteria versions are compared into unchanged, reworded, added and removed", async () => {
  const oldList = [
    { id: "a", text: "The resume prompt shows the title name.", area: "" },
    { id: "b", text: "Playback restarts within 3 seconds when the user chooses Resume.", area: "" },
    { id: "c", text: "The prompt can be dismissed with the close button.", area: "" },
  ];
  const newList = [
    { id: "a2", text: "the resume prompt  shows the TITLE name", area: "" },
    { id: "b2", text: "Playback restarts within 5 seconds when the user chooses Resume.", area: "" },
    { id: "d2", text: "Finished titles never show a prompt.", area: "" },
  ];
  const changes = diffCriteria(oldList, newList);
  expect(changes.map((c) => c.kind)).toEqual(["unchanged", "modified", "added", "removed"]);
  expect(changes[1]).toMatchObject({ removedWords: ["3"], addedWords: ["5"] });
  expect(changes[3].old.id).toBe("c");
  expect(similarity("a b c", "a b c")).toBe(1);
  expect(diffCriteria(oldList, oldList).every((c) => c.kind === "unchanged")).toBe(true);
});

test("test 2 : impact analysis lists test cases to update or review, plus new cases for added criteria", async () => {
  const edited = [
    "The resume prompt shows the title name.",
    "Playback restarts within 5 seconds when the user chooses Resume.",
    "The prompt is not shown for titles that were finished.",
  ].join("\n");
  const { status, body } = await post("/api/impact", { reqId: "REQ-1", acceptanceCriteria: edited, requirements: [requirement], testCases: suite });
  expect(status).toBe(200);
  expect(body.summary).toMatchObject({ added: 1, modified: 1, removed: 1, unchanged: 1 });
  expect(body.changes.filter((c) => c.kind === "modified")[0]).toMatchObject({ removedWords: ["3"], addedWords: ["5"] });

  const update = body.suggestions.find((s) => s.type === "Update");
  expect(update.tcId).toBe("T2");
  // Only the last expected line (the actual check) changes; the set-up line stays.
  expect(update.expectedResult.split("\n")[0]).toBe("1. App should launch successfully");
  expect(update.expectedResult).toContain("5 seconds");
  expect(update.expectedResult).not.toContain("3 seconds");
  expect(update.currentExpected).toContain("3 seconds");

  const review = body.suggestions.find((s) => s.type === "Review");
  expect(review.tcId).toBe("T3");
  expect(review.rationale).toContain("removed");
  expect(body.suggestions.some((s) => s.tcId === "T1")).toBe(false); // untouched criterion, untouched test case

  const drafts = body.suggestions.filter((s) => s.type === "New");
  expect(drafts.length).toBeGreaterThanOrEqual(1);
  expect(drafts.every((s) => s.criterionId && s.linkedReq === "REQ-1")).toBe(true);
  expect(drafts.some((s) => /finished/i.test(s.title))).toBe(true);
  expect(body.requirement.acceptance_criteria).toBe(edited);
});

test("test 3 : an unchanged requirement affects nothing, and bad input is rejected", async () => {
  const same = await post("/api/impact", { reqId: "REQ-1", acceptanceCriteria: requirement.acceptance_criteria, requirements: [requirement], testCases: suite });
  expect(same.body.summary).toMatchObject({ added: 0, modified: 0, removed: 0, unchanged: 3, toUpdate: 0, toReview: 0, newDrafts: 0 });
  expect((await post("/api/impact", { reqId: "NOPE", acceptanceCriteria: "x", requirements: [requirement], testCases: suite })).status).toBe(400);
  expect((await post("/api/impact", { reqId: "REQ-1", acceptanceCriteria: "  ", requirements: [requirement], testCases: suite })).status).toBe(400);
  expect((await post("/api/impact", { reqId: "REQ-1", acceptanceCriteria: "x", requirements: "bad", testCases: suite })).status).toBe(400);
});

test("test 4 : copied steps and titles that do not match their test are flagged", async () => {
  const body = "1. Launch the app\n2. Open a partly watched title\n3. Press play";
  const expected = "1. App should launch successfully\n2. The title should open\n3. Playback should start";
  const rows = [
    tc("A1", "To verify playback starts from the saved position", "x", { steps: body, expected_result: expected }),
    // identical steps and expected result, different title: a copy-paste
    tc("A2", "To verify the prompt can be dismissed with the close button", "x", { steps: body, expected_result: expected }),
    // a long title that is about something the steps never do
    tc("A3", "To verify subtitle language, audio track, playback speed and resolution settings are kept after the next episode starts automatically", "The prompt should close"),
    // a short, ordinary title is never judged
    tc("A4", "To verify the prompt closes", "The prompt should disappear", { steps: "1. Launch the app\n2. Press the close button" }),
  ];
  const { body: run } = await post("/api/run", { requirements: [requirement], testCases: rows });
  const flagged = Object.fromEntries(run.quality.map((q) => [q.tcId, q.kind]));
  expect(flagged).toEqual({ A2: "SAME_STEPS", A3: "TITLE_MISMATCH" });
  const a2 = run.quality.find((q) => q.tcId === "A2");
  expect(a2.detail).toContain("identical to A1");
  expect(a2.action.length).toBeGreaterThan(10);
  expect(run.recommendations.some((r) => r.action === "quality")).toBe(true);
});

test("test 5 : failed test cases become defect drafts with only facts from the inputs", async () => {
  const rows = [
    tc("F1", "To verify playback restarts within 3 seconds", "Playback should restart", { priority: "P1", pre_condition: "Title must be confgured", steps: "1. Launch the app\r\n  2. Open a partly watched title", last_status: "Fail" }),
    tc("F2", "To verify the prompt can be dismissed", "The prompt should close", { priority: "P3", last_status: "Pass" }),
  ];
  const executions = [
    { tc_id: "F1", cycle: "Cycle 1", status: "Fail", defect_id: "BUG-7", executed_on: "", duration_min: "" },
    { tc_id: "F2", cycle: "Cycle 1", status: "Pass", defect_id: "", executed_on: "", duration_min: "" },
  ];
  const { body: run } = await post("/api/run", { requirements: [requirement], testCases: rows, executions });
  expect(run.defects.length).toBe(1);
  const d = run.defects[0];
  expect(d).toMatchObject({ tcId: "F1", module: "Resume", severity: "High", failedIn: "Cycle 1", existingDefect: "BUG-7" });
  expect(d.summary).toBe("Resume: playback restarts within 3 seconds - test F1 failed");
  expect(d.preCondition).toBe("Title must be configured"); // typo fixed
  expect(d.steps).toBe("1. Launch the app\n2. Open a partly watched title");
  expect(d.actualResult).toContain("To be filled in by the tester"); // never invented
  expect(d.notes).toContain("BUG-7");
  expect(run.recommendations.some((r) => r.action === "defects")).toBe(true);
  // No failures, no drafts.
  const clean = await post("/api/run", { requirements: [requirement], testCases: [rows[1]] });
  expect(clean.body.defects).toEqual([]);
});

test("test 6 : rejected drafts are not offered again and the next best draft takes the place", async () => {
  const story = { story: "As a viewer, I want to resume a title from where I stopped, so that I do not lose my place.", module: "Playback", platform: "Web, Android" };
  const first = (await post("/api/story", story)).body.suggestions;
  const rejected = first.find((s) => s.scenarioType === "negative").title;
  const second = (await post("/api/story", { ...story, rejectedTitles: [rejected, 7, ""] })).body.suggestions;
  expect(second.some((s) => s.title === rejected)).toBe(false);
  expect(second.length).toBe(first.length - 1);

  // The same happens on a full run, where the draft limit would otherwise be full.
  const rows = [tc("R1", "To verify the prompt closes", "The prompt should close")];
  const run1 = (await post("/api/run", { requirements: [requirement], testCases: rows })).body.suggestions.filter((s) => s.type === "New");
  const run2 = (await post("/api/run", { requirements: [requirement], testCases: rows, rejectedTitles: [run1[0].title] })).body.suggestions.filter((s) => s.type === "New");
  expect(run2.some((s) => s.title === run1[0].title)).toBe(false);
});
