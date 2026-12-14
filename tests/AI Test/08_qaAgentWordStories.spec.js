import { test, expect } from "@playwright/test";
const fs = require("fs");
const os = require("os");
const path = require("path");
const { zipStored } = require("../../AI/utilities/xlsxWriter");
const { readDocxBuffer } = require("../../AI/utilities/docxReader");
const { readDocBuffer } = require("../../AI/utilities/docReader");
const { storiesFromDocx } = require("../../AI/utilities/storyDocs");
const { createServer } = require("../../AI/server");

// Word fixtures are built here from generic, invented stories (no client documents are needed or stored).
const esc = (t) => String(t).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const para = (text, { style, list } = {}) =>
  `<w:p><w:pPr>${style ? `<w:pStyle w:val="${style}"/>` : ""}${list ? '<w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr>' : ""}</w:pPr><w:r><w:t xml:space="preserve">${esc(text)}</w:t></w:r></w:p>`;
const table = (rows) => `<w:tbl>${rows.map((r) => `<w:tr>${r.map((c) => `<w:tc>${para(c)}</w:tc>`).join("")}</w:tr>`).join("")}</w:tbl>`;
const docx = (body) =>
  zipStored([
    { name: "[Content_Types].xml", data: Buffer.from('<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/></Types>') },
    { name: "word/document.xml", data: Buffer.from(`<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${body}</w:body></w:document>`) },
  ]);

const LABELLED_LINES = [
  "User Story: Offline Downloads",
  "User Story ID: DEMO-DL-001",
  "Title: Download titles for offline viewing",
  "Priority: P2",
  "Platform: Android, iOS",
  "User Story:",
  "As a premium viewer, I want to download a title, so that I can watch it offline.",
  "Acceptance Criteria",
  "AC-01: Start download",
  "Tapping Download starts the download; a progress bar is shown.",
  "AC-02: Expiry",
  "A downloaded title cannot be played 30 days after download.",
  "Note: Product Owner to confirm storage limits.",
];
const labelled = () => docx(LABELLED_LINES.map((line) => para(line)).join(""));

// A legacy Word 97-2003 (.doc) file: an OLE compound file with a WordDocument stream (the text, in pieces) and a
// 1Table stream (the piece table). `parts` are text pieces; unicode ones are stored as UTF-16, the rest as 8-bit.
const END = 0xfffffffe;
const buildDoc = (parts, { flags = 0x0200, nFib = 0xc1 } = {}) => {
  const word = Buffer.alloc(4096);
  word.writeUInt16LE(0xa5ec, 0);
  word.writeUInt16LE(nFib, 2);
  word.writeUInt16LE(flags, 0x0a);
  const cps = [0];
  const fcs = [];
  let pos = 0x800;
  let cp = 0;
  parts.forEach(({ text, unicode }) => {
    const bytes = Buffer.from(text, unicode ? "utf16le" : "latin1");
    bytes.copy(word, pos);
    fcs.push(unicode ? pos : pos * 2 + 0x40000000);
    cp += text.length;
    cps.push(cp);
    pos += bytes.length;
  });
  word.writeInt32LE(cp, 0x4c);
  const plc = Buffer.alloc(cps.length * 4 + fcs.length * 8);
  cps.forEach((v, i) => plc.writeUInt32LE(v, i * 4));
  fcs.forEach((v, i) => plc.writeUInt32LE(v, cps.length * 4 + i * 8 + 2));
  const lcb = Buffer.alloc(4);
  lcb.writeUInt32LE(plc.length);
  const clx = Buffer.concat([Buffer.from([2]), lcb, plc]);
  const tableStream = Buffer.alloc(4096);
  clx.copy(tableStream, 0);
  word.writeUInt32LE(0, 0x1a2);
  word.writeUInt32LE(clx.length, 0x1a6);

  const header = Buffer.alloc(512);
  Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]).copy(header);
  header.writeUInt16LE(0x3e, 0x18);
  header.writeUInt16LE(3, 0x1a);
  header.writeUInt16LE(0xfffe, 0x1c);
  header.writeUInt16LE(9, 0x1e);
  header.writeUInt16LE(6, 0x20);
  header.writeUInt32LE(1, 0x2c); // one FAT sector
  header.writeUInt32LE(1, 0x30); // directory starts at sector 1
  header.writeUInt32LE(4096, 0x38);
  header.writeUInt32LE(END, 0x3c);
  header.writeUInt32LE(END, 0x44);
  for (let i = 0; i < 109; i++) header.writeUInt32LE(i === 0 ? 0 : 0xffffffff, 0x4c + i * 4);
  const fat = Buffer.alloc(512, 0xff);
  fat.writeUInt32LE(0xfffffffd, 0);
  fat.writeUInt32LE(END, 4);
  for (let i = 2; i < 18; i++) fat.writeUInt32LE(i === 9 || i === 17 ? END : i + 1, i * 4); // WordDocument 2-9, 1Table 10-17
  const dir = Buffer.alloc(512);
  [["Root Entry", 5, END, 0], ["WordDocument", 2, 2, 4096], ["1Table", 2, 10, 4096]].forEach(([name, type, start, size], i) => {
    const off = i * 128;
    dir.write(name, off, "utf16le");
    dir.writeUInt16LE((name.length + 1) * 2, off + 64);
    dir[off + 66] = type;
    dir.writeUInt32LE(0xffffffff, off + 68);
    dir.writeUInt32LE(0xffffffff, off + 72);
    dir.writeUInt32LE(0xffffffff, off + 76);
    dir.writeUInt32LE(start, off + 116);
    dir.writeUInt32LE(size, off + 120);
  });
  return Buffer.concat([header, fat, dir, word, tableStream]);
};
const plainDoc = (lines) => buildDoc([{ text: lines.join("\r") + "\r" }]);
const unlabelled = () =>
  docx(
    [
      para("Profile Switching", { style: "Heading1" }),
      para("As a household member."),
      para("I want to switch between profiles without signing out."),
      para("So that everyone keeps their own watch history."),
      para("Acceptance Criteria:"),
      para("The profile picker lists up to 5 profiles:"),
      para("Switching keeps the user signed in.", { list: true }),
      para("Each profile keeps a separate Continue Watching row.", { list: true }),
    ].join("")
  );
const tabular = () =>
  docx(
    [
      table([["Story ID", "DEMO-TB-002"], ["Priority", "P1"], ["Module", "Search"]]),
      para("As a viewer, I want to search by title, so that I find it fast."),
      para("Acceptance Criteria"),
      table([["AC-01", "Results appear while typing."], ["AC-02", "A typo still finds the title."]]),
    ].join("")
  );
const twoStories = () =>
  docx(
    [
      para("Playlists", { style: "Heading1" }),
      para("As a viewer, I want to create a playlist, so that I can group titles."),
      para("Acceptance Criteria"),
      para("AC-01: Create"),
      para("A viewer can name and save a playlist."),
      para("Sharing", { style: "Heading1" }),
      para("As a viewer, I want to share a playlist, so that friends can see it."),
      para("Acceptance Criteria"),
      para("AC-01: Share"),
      para("A share link opens the playlist."),
    ].join("")
  );

let server;
let base;
let workspaceServer;
let workspaceBase;
let workspaceDir;

test.beforeAll(async () => {
  process.env.LLM_PROVIDER = "none";
  server = createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${server.address().port}`;
  // The saved workspace of a second server goes to a temporary folder, never to the user's AI/data/saved.
  workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), "qa-workspace-test-"));
  workspaceServer = createServer({ savedDir: workspaceDir });
  await new Promise((resolve) => workspaceServer.listen(0, "127.0.0.1", resolve));
  workspaceBase = `http://127.0.0.1:${workspaceServer.address().port}`;
});

test.afterAll(async () => {
  await new Promise((resolve) => server.close(resolve));
  await new Promise((resolve) => workspaceServer.close(resolve));
  fs.rmSync(workspaceDir, { recursive: true, force: true });
});

const post = (url, payload, root = base) => fetch(`${root}${url}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload) });
const file = (name, buffer) => ({ name, fileBase64: buffer.toString("base64") });

test("test 1 : the Word reader returns headings, paragraphs, lists and tables and skips tracked deletions", () => {
  const body = [
    para("Title line", { style: "Heading1" }),
    '<w:p><w:r><w:t xml:space="preserve">Keep </w:t></w:r><w:del><w:r><w:delText>gone</w:delText></w:r></w:del><w:r><w:t>this &amp; that</w:t><w:tab/><w:t>b</w:t><w:br/><w:t>c</w:t></w:r></w:p>',
    para("A bullet", { list: true }),
    table([["a", "b"], ["c", "d"]]),
  ].join("");
  const blocks = readDocxBuffer(docx(body));
  expect(blocks[0]).toEqual({ type: "heading", level: 1, text: "Title line" });
  expect(blocks[1]).toEqual({ type: "paragraph", text: "Keep this & that b\nc", list: false });
  expect(blocks[2]).toEqual({ type: "paragraph", text: "A bullet", list: true });
  expect(blocks[3]).toEqual({ type: "table", rows: [["a", "b"], ["c", "d"]] });
  expect(() => readDocxBuffer(Buffer.from("not a zip file at all, just text"))).toThrow(/not a Word/);
  expect(() => readDocxBuffer(zipStored([{ name: "other.txt", data: Buffer.from("x") }]))).toThrow(/does not look like a Word document/);
});

test("test 2 : a labelled story document becomes one story with its id, module, priority, platform and criteria", () => {
  const [story, ...rest] = storiesFromDocx(labelled(), "Offline Downloads.docx");
  expect(rest).toEqual([]);
  expect(story).toEqual({
    req_id: "DEMO-DL-001",
    module: "Offline Downloads",
    description: "Download titles for offline viewing\nAs a premium viewer, I want to download a title, so that I can watch it offline.",
    priority: "P2",
    platform: "Android, iOS",
    // One criterion per line; the ";" inside a sentence would split it, so it is written as ",". The Note is not a criterion.
    acceptance_criteria: "Tapping Download starts the download, a progress bar is shown.\nA downloaded title cannot be played 30 days after download.",
  });
});

test("test 3 : unlabelled paragraphs, bullets and tables are understood, and the file name or heading names the module", () => {
  const [plain] = storiesFromDocx(unlabelled(), "ignored.docx");
  expect(plain.req_id).toBe("");
  expect(plain.module).toBe("Profile Switching");
  // The heading above the story stays as the first line of the description.
  expect(plain.description).toBe("Profile Switching\nAs a household member. I want to switch between profiles without signing out. So that everyone keeps their own watch history.");
  expect(plain.acceptance_criteria).toBe("Switching keeps the user signed in.\nEach profile keeps a separate Continue Watching row.");

  const [grid] = storiesFromDocx(tabular(), "Search_page.docx");
  expect(grid).toMatchObject({ req_id: "DEMO-TB-002", module: "Search", priority: "P1", description: "As a viewer, I want to search by title, so that I find it fast." });
  expect(grid.acceptance_criteria).toBe("Results appear while typing.\nA typo still finds the title.");

  // No label and no heading: the file name is the module.
  const [named] = storiesFromDocx(docx(para("As a viewer, I want to rate a title, so that I remember it.")), "Title_Rating.docx");
  expect(named.module).toBe("Title Rating");
});

test("test 4 : a document with several stories is split, and an empty one is refused", () => {
  const rows = storiesFromDocx(twoStories(), "Playlists.docx");
  expect(rows.map((r) => r.module)).toEqual(["Playlists", "Sharing"]);
  expect(rows.map((r) => r.acceptance_criteria)).toEqual(["A viewer can name and save a playlist.", "A share link opens the playlist."]);
  expect(() => storiesFromDocx(docx(""), "empty.docx")).toThrow(/no text/);
});

test("test 5 : the import endpoint reads several Word files at once and reports the ones it cannot read", async () => {
  const res = await post("/api/import-docx", {
    files: [file("Offline Downloads.docx", labelled()), file("Profile Switching.docx", unlabelled()), file("notes.txt", Buffer.from("hello")), file("broken.docx", Buffer.from("not a zip"))],
  });
  expect(res.status).toBe(200);
  const { stories, skipped } = await res.json();
  expect(stories.map((s) => s.file)).toEqual(["Offline Downloads.docx", "Profile Switching.docx"]);
  expect(stories[0].rows[0]).toMatchObject({ req_id: "DEMO-DL-001", priority: "P2", module: "Offline Downloads" });
  expect(stories[1].rows[0]).toMatchObject({ req_id: "", priority: "P3" }); // no priority in the document: the usual default
  expect(skipped.map((s) => s.file)).toEqual(["notes.txt", "broken.docx"]);
  expect(skipped[0].reason).toMatch(/\.docx/);
  expect(skipped[1].reason).toMatch(/not a Word/);

  expect((await post("/api/import-docx", { files: [] })).status).toBe(400);
  expect((await post("/api/import-docx", {})).status).toBe(400);
  expect((await post("/api/import-docx", { files: Array.from({ length: 21 }, (_, i) => file(`s${i}.docx`, labelled())) })).status).toBe(400);
  const badBase64 = await (await post("/api/import-docx", { files: [{ name: "x.docx", fileBase64: "***" }] })).json();
  expect(badBase64.skipped[0].reason).toMatch(/base64/);
});

test("test 6 : test cases drafted for an uploaded story are linked to that story's own id", async () => {
  const imported = await (await post("/api/import-docx", { files: [file("Offline Downloads.docx", labelled())] })).json();
  const row = imported.stories[0].rows[0];
  const res = await post("/api/story", { story: row.description, acceptanceCriteria: row.acceptance_criteria, module: row.module, platform: row.platform, priority: row.priority, reqId: row.req_id });
  expect(res.status).toBe(200);
  const result = await res.json();
  expect(result.requirement.req_id).toBe("DEMO-DL-001");
  expect(result.suggestions.length).toBeGreaterThanOrEqual(4);
  // The Test Cases tab groups by this value, so every draft must point at the story.
  expect([...new Set(result.suggestions.map((s) => s.linkedReq))]).toEqual(["DEMO-DL-001"]);
  expect(result.suggestions.every((s) => s.module === "Offline Downloads")).toBe(true);
});

test("test 7 : the saved workspace keeps stories and test cases, ignores an empty save, and clears only on purpose", async () => {
  const empty = await (await fetch(`${workspaceBase}/api/workspace`)).json();
  expect(empty.data).toBeNull();

  const body = {
    requirements: [{ req_id: "DEMO-1", module: "M", description: "Story one" }, { req_id: "DEMO-1", module: "M", description: "Same id, kept as typed" }],
    testCases: [{ tc_id: "TC-1", title: "Case", linked_req: "DEMO-1" }],
    executions: [],
  };
  const saved = await (await post("/api/workspace", body, workspaceBase)).json();
  expect(saved.saved).toBe(true);
  expect(saved.counts).toEqual({ requirements: 2, testCases: 1, executions: 0 });
  expect(fs.existsSync(path.join(workspaceDir, "workspace.json"))).toBe(true);

  const loaded = await (await fetch(`${workspaceBase}/api/workspace`)).json();
  expect(loaded.data.requirements.map((r) => r.req_id)).toEqual(["DEMO-1", "DEMO-1"]);
  expect(loaded.data.testCases[0]).toMatchObject({ tc_id: "TC-1", linked_req: "DEMO-1" });
  expect(typeof loaded.savedAt).toBe("string");

  // An empty save (for example a page that has not finished loading) must not wipe what is saved.
  expect((await (await post("/api/workspace", { requirements: [], testCases: [], executions: [] }, workspaceBase)).json()).saved).toBe(false);
  expect((await (await fetch(`${workspaceBase}/api/workspace`)).json()).data.requirements).toHaveLength(2);

  expect((await post("/api/workspace", { requirements: "nope" }, workspaceBase)).status).toBe(400);

  await post("/api/workspace", { requirements: [], testCases: [], executions: [], clear: true }, workspaceBase);
  expect((await (await fetch(`${workspaceBase}/api/workspace`)).json()).data).toBeNull();
});

test("test 8 : the legacy .doc reader reads text pieces, tables, line breaks and field results, and refuses damaged or protected files", () => {
  const text = "Heading line\rFirst\x0bsecond line\rSee \x13 HYPERLINK \"x\" \x14the link\x15 now\rStory ID\x07DEMO-9\x07\x07Priority\x07P1\x07\x07After the table\r";
  // The last piece is stored as UTF-16: an 8-bit piece and a Unicode piece in one document.
  const blocks = readDocBuffer(buildDoc([{ text }, { text: "Caf\u00e9 \u2013 \u2603\r", unicode: true }]));
  expect(blocks).toEqual([
    { type: "paragraph", text: "Heading line", list: false },
    { type: "paragraph", text: "First\nsecond line", list: false },
    { type: "paragraph", text: "See the link now", list: false },
    { type: "table", rows: [["Story ID", "DEMO-9"], ["Priority", "P1"]] },
    { type: "paragraph", text: "After the table", list: false },
    { type: "paragraph", text: "Caf\u00e9 \u2013 \u2603", list: false },
  ]);
  expect(() => readDocBuffer(Buffer.from("plainly not an OLE file"))).toThrow(/not a Word/);
  expect(() => readDocBuffer(buildDoc([{ text: "x\r" }], { flags: 0x0300 }))).toThrow(/password/);
  expect(() => readDocBuffer(buildDoc([{ text: "x\r" }], { nFib: 0x65 }))).toThrow(/older than Word 97/);
  const truncated = buildDoc([{ text: "x\r" }]).subarray(0, 3000);
  expect(() => readDocBuffer(truncated)).toThrow(/damaged/);
});

test("test 9 : a .doc gives the same story as the same text saved as .docx, and the type is judged by content, not by name", () => {
  const fromDocx = storiesFromDocx(labelled(), "Offline Downloads.docx");
  expect(storiesFromDocx(plainDoc(LABELLED_LINES), "Offline Downloads.doc")).toEqual(fromDocx);
  expect(storiesFromDocx(labelled(), "Offline Downloads.doc")).toEqual(fromDocx); // a .docx saved with a .doc name still reads
});

test("test 10 : the import endpoint takes .doc and .docx files together and explains a .doc it cannot read", async () => {
  const res = await post("/api/import-docx", {
    files: [file("Offline Downloads.doc", plainDoc(LABELLED_LINES)), file("Profile Switching.docx", unlabelled()), file("Protected.doc", buildDoc([{ text: "x\r" }], { flags: 0x0300 }))],
  });
  expect(res.status).toBe(200);
  const { stories, skipped } = await res.json();
  expect(stories.map((s) => s.file)).toEqual(["Offline Downloads.doc", "Profile Switching.docx"]);
  expect(stories[0].rows[0]).toMatchObject({ req_id: "DEMO-DL-001", priority: "P2", platform: "Android, iOS", module: "Offline Downloads" });
  expect(skipped).toEqual([{ file: "Protected.doc", reason: expect.stringMatching(/password/) }]);
});
