import { test, expect } from "@playwright/test";
const { buildWorkbook } = require("../../AI/utilities/xlsxWriter");
const { readWorkbookBuffer } = require("../../AI/utilities/xlsxReader");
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

const post = (path, payload) =>
  fetch(`${base}${path}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload) });

test("test 1 : Excel writer output reads back unchanged, with text kept as text", async () => {
  const rows = [
    ["TC1", "=1+1", "1. Open\n2. Tap <Play> & wait"],
    ["TC2", "caf\u00e9 \u2013 \u0928\u092e\u0938\u094d\u0924\u0947", "bad\u0001char"],
  ];
  const buffer = buildWorkbook({ columns: ["TC_ID", "Title", "Steps"], rows, name: "Test Cases" });
  expect(buffer.subarray(0, 2).toString()).toBe("PK");
  const [sheet] = readWorkbookBuffer(buffer);
  expect(sheet.name).toBe("Test Cases");
  expect(sheet.rows[0]).toEqual(["TC_ID", "Title", "Steps"]);
  expect(sheet.rows[1]).toEqual(["TC1", "=1+1", "1. Open\n2. Tap <Play> & wait"]); // never turned into a formula
  expect(sheet.rows[2][1]).toBe("caf\u00e9 \u2013 \u0928\u092e\u0938\u094d\u0924\u0947");
  expect(sheet.rows[2][2]).toBe("badchar"); // control characters would corrupt the XML, so they are dropped
  expect(() => buildWorkbook({ columns: [], rows: [], name: "x" })).toThrow();
  // Sheet names may not contain \ / ? * [ ] :
  expect(readWorkbookBuffer(buildWorkbook({ columns: ["A"], rows: [], name: "a/b:c" }))[0].name).toBe("a b c");
});

test("test 2 : export endpoint returns an .xlsx attachment and validates input", async () => {
  const res = await post("/api/export", { columns: ["TC_ID", "Title"], rows: [["TC1", "Hello"]], fileName: "new_test_cases.xlsx", sheetName: "Test Cases" });
  expect(res.status).toBe(200);
  expect(res.headers.get("content-type")).toContain("spreadsheetml.sheet");
  expect(res.headers.get("content-disposition")).toBe('attachment; filename="new_test_cases.xlsx"');
  expect(readWorkbookBuffer(Buffer.from(await res.arrayBuffer()))[0].rows).toEqual([["TC_ID", "Title"], ["TC1", "Hello"]]);

  // A file name that could break out of the header is replaced.
  const sneaky = await post("/api/export", { columns: ["A"], rows: [], fileName: 'x"\r\nSet-Cookie: a=b.xlsx' });
  expect(sneaky.headers.get("content-disposition")).toBe('attachment; filename="export.xlsx"');
  expect((await post("/api/export", { columns: "A", rows: [] })).status).toBe(400);
  expect((await post("/api/export", { columns: ["A"], rows: "x" })).status).toBe(400);
});

test("test 3 : a user story with no acceptance criteria gets derived criteria and drafted test cases", async () => {
  const res = await post("/api/story", {
    story: "As a viewer, I want to resume a title from where I stopped, so that I do not lose my place.",
    module: "Playback",
    platform: "Web, Android",
    priority: "P2",
    reqId: "US-007",
  });
  expect(res.status).toBe(200);
  const result = await res.json();
  expect(result.derived).toBe(true);
  expect(result.criteria).toEqual(["The viewer can resume a title from where the user stopped."]);
  expect(result.requirement).toMatchObject({ req_id: "US-007", module: "Playback", priority: "P2" });

  const drafts = result.suggestions;
  expect(drafts.length).toBeGreaterThanOrEqual(4);
  expect(drafts.every((s) => s.type === "New" && s.linkedReq === "US-007" && s.priority === "P2")).toBe(true);
  expect(drafts.some((s) => s.title === "To verify the viewer can resume a title from where the user stopped")).toBe(true); // positive
  expect(drafts.some((s) => s.title.includes("failure or invalid-input"))).toBe(true); // negative
  // Each named platform gets its own test case.
  expect(drafts.filter((s) => /^To verify .* on (Web|Android)$/.test(s.title)).length).toBe(2);
  expect(drafts.filter((s) => /^(Web|Android)$/.test(s.platform)).length).toBe(2);
  // Relevant OTT blind spots are suggested too.
  expect(drafts.some((s) => s.title === "To verify resume position across devices")).toBe(true);
  // Every draft reads like a person wrote it: pre condition, numbered steps, one numbered expected result per step.
  drafts.forEach((s) => {
    expect(s.preCondition.length).toBeGreaterThan(10);
    expect(s.steps.split("\n").length).toBe(s.expectedResult.split("\n").length);
    expect(s.steps.startsWith("1. Launch the app")).toBe(true);
    expect(s.expectedResult.startsWith("1. App should launch successfully")).toBe(true);
  });
});

test("test 4 : pasted or typed acceptance criteria are used as written", async () => {
  const embedded = await (
    await post("/api/story", {
      story: "Resume prompt\nAcceptance Criteria:\nIf the user finished the title, no prompt is shown.\nPlayback restarts within 3 seconds when the user chooses Resume.",
      module: "Resume",
    })
  ).json();
  expect(embedded.derived).toBe(false);
  expect(embedded.criteria).toEqual(["If the user finished the title, no prompt is shown.", "Playback restarts within 3 seconds when the user chooses Resume."]);
  // "If X, Y" is split into a trigger and a result, so the expected result is Y.
  const positive = embedded.suggestions.find((s) => s.title === "To verify if the user finished the title, no prompt is shown");
  expect(positive.steps.split("\n").slice(-2)).toEqual(["3. Finish the title", "4. Observe that no prompt is shown"]);
  expect(positive.expectedResult.split("\n").slice(-2)).toEqual(["3. User should be able to finish the title", "4. No prompt should be shown"]);

  const typed = await (await post("/api/story", { story: "Resume prompt", acceptanceCriteria: "Prompt shows the title.\nPrompt can be dismissed." })).json();
  expect(typed.derived).toBe(false);
  expect(typed.criteria.length).toBe(2);
});

test("test 5 : story input is validated and odd values fall back to safe defaults", async () => {
  expect((await post("/api/story", { story: "   " })).status).toBe(400);
  expect((await post("/api/story", {})).status).toBe(400);
  const result = await (await post("/api/story", { story: "The app must show a banner.", reqId: "bad id!", priority: "urgent" })).json();
  expect(result.requirement.req_id).toBe("US-001");
  expect(result.requirement.priority).toBe("P3");
  expect(result.requirement.module).toBe("General");
  // Sentences that state behaviour become criteria when the story is not in the "As a ..." shape.
  expect(result.criteria).toEqual(["The app must show a banner."]);
});
