import { test, expect } from "@playwright/test";
const http = require("http");
const { createServer } = require("../../AI/server");

let server;
let base;
let port;

// Raw request so tests can control the Host header, which fetch does not allow.
function rawRequest({ method = "GET", path = "/", headers = {}, body }) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, method, path, headers }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString("utf8") }));
    });
    req.on("error", reject);
    if (body) req.write(body);
    req.end();
  });
}

const postJson = (path, payload, headers = {}) =>
  fetch(`${base}${path}`, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(payload) });

test.beforeAll(async () => {
  process.env.LLM_PROVIDER = "none";
  server = createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  port = server.address().port;
  base = `http://127.0.0.1:${port}`;
});

test.afterAll(async () => {
  await new Promise((resolve) => server.close(resolve));
});

test("test 1 : serves the UI with security headers", async () => {
  const res = await fetch(`${base}/`);
  expect(res.status).toBe(200);
  expect(await res.text()).toContain("QA Intelligence Agent");
  expect(res.headers.get("content-security-policy")).toContain("default-src 'self'");
  expect(res.headers.get("x-content-type-options")).toBe("nosniff");
  expect((await fetch(`${base}/app.js`)).status).toBe(200);
  expect((await fetch(`${base}/styles.css`)).status).toBe(200);
});

test("test 2 : status and sample endpoints work", async () => {
  const status = await (await fetch(`${base}/api/status`)).json();
  expect(status.llmEnabled).toBe(false);
  const sample = await (await fetch(`${base}/api/sample`)).json();
  expect(sample.requirements.length).toBe(11);
  expect(sample.testCases.length).toBe(22);
  expect(sample.requirements[0]).toHaveProperty("acceptance_criteria");
  expect(sample.defects[0].severity).toBe("Critical");
});

test("test 3 : rejects unexpected Host headers (DNS rebinding) and cross-origin posts", async () => {
  const badHost = await rawRequest({ path: "/api/status", headers: { Host: "evil.example.com" } });
  expect(badHost.status).toBe(403);
  const crossOrigin = await postJson("/api/import", { table: "requirements", text: "a\n1" }, { Origin: "http://evil.example.com" });
  expect(crossOrigin.status).toBe(403);
});

test("test 4 : POST endpoints require JSON", async () => {
  const res = await fetch(`${base}/api/run`, { method: "POST", headers: { "Content-Type": "text/plain" }, body: "{}" });
  expect(res.status).toBe(415);
});

test("test 5 : import maps client column names to the canonical columns", async () => {
  const text = 'Requirement ID,Feature,Summary,Priority,Criteria\nR-1,Playback,Start playback,High,"Plays within 3 seconds"\n';
  const { rows } = await (await postJson("/api/import", { table: "requirements", text })).json();
  expect(rows).toEqual([
    { req_id: "R-1", module: "Playback", description: "Start playback", priority: "P2", platform: "", acceptance_criteria: "Plays within 3 seconds" },
  ]);
  expect((await postJson("/api/import", { table: "nope", text })).status).toBe(400);
});

test("test 6 : run validates input", async () => {
  expect((await postJson("/api/run", { requirements: [], testCases: [] })).status).toBe(400);
  const dup = await postJson("/api/run", {
    requirements: [
      { req_id: "R-1", module: "A", description: "x" },
      { req_id: "R-1", module: "A", description: "y" },
    ],
    testCases: [{ tc_id: "T-1", title: "t" }],
  });
  expect(dup.status).toBe(400);
  expect((await dup.json()).error).toContain("duplicate");
  const badBudget = await postJson("/api/run", {
    requirements: [{ req_id: "R-1", module: "A", description: "x" }],
    testCases: [{ tc_id: "T-1", title: "t" }],
    options: { testers: -1 },
  });
  expect(badBudget.status).toBe(400);
});

test("test 7 : run on the sample data returns results and a retrievable report", async () => {
  const sample = await (await fetch(`${base}/api/sample`)).json();
  const res = await postJson("/api/run", { ...sample, options: { testers: 2, days: 2, minutesPerDay: 300 } });
  expect(res.status).toBe(200);
  const result = await res.json();
  expect(result.metrics.requirements).toBe(11);
  expect(result.risks[0].reqId).toBe("REQ-004");
  expect(result.metrics.plan.capacityMin).toBe(1200);
  expect(result.criticIssues).toEqual([]);

  const report = await fetch(`${base}${result.reportUrl}`);
  expect(report.status).toBe(200);
  expect(report.headers.get("content-security-policy")).toContain("default-src 'none'");
  expect(await report.text()).toContain("AI QA Intelligence Report");

  // Only the useful files are offered for download.
  expect(result.files.map((f) => f.name).sort()).toEqual(["QA_Report.html", "suggested_test_cases.csv", "test_cases_updated.csv", "traceability_matrix.csv"]);
  const csv = result.files.find((f) => f.name === "suggested_test_cases.csv");
  const download = await fetch(`${base}${csv.url}`);
  expect(download.headers.get("content-disposition")).toContain("attachment");
});

test("test 9 : run without defect history or budget returns actionable recommendations and drafts", async () => {
  const sample = await (await fetch(`${base}/api/sample`)).json();
  const res = await postJson("/api/run", { requirements: sample.requirements, testCases: sample.testCases, executions: sample.executions });
  expect(res.status).toBe(200);
  const result = await res.json();
  // Recommendations carry an action so the UI can offer a button next to them.
  const generate = result.recommendations.find((r) => r.action === "generate");
  expect(generate.text).toContain("draft test cases are ready");
  expect(result.recommendations.length).toBeLessThanOrEqual(5);
  // Each draft can be added to the Test Cases tab as it is.
  const drafts = result.suggestions.filter((s) => s.type === "New");
  expect(drafts.length).toBeGreaterThan(0);
  expect(drafts[0]).toMatchObject({ id: expect.stringMatching(/^NEW-/), linkedReq: expect.any(String), title: expect.any(String) });
  expect(drafts[0].steps).toContain("1.");
  // Improved wording is offered for weak existing test cases.
  const update = result.suggestions.find((s) => s.type === "Update");
  expect(update.currentExpected).not.toBe("");
  expect(update.expectedResult).not.toBe(update.currentExpected);
});

test("test 10 : the report is short", async () => {
  const sample = await (await fetch(`${base}/api/sample`)).json();
  const result = await (await postJson("/api/run", { requirements: sample.requirements, testCases: sample.testCases, executions: sample.executions })).json();
  const html = await (await fetch(`${base}${result.reportUrl}`)).text();
  const headings = [...html.matchAll(/<h2>(.*?)<\/h2>/g)].map((m) => m[1]);
  expect(headings.length).toBeLessThanOrEqual(5);
  expect(headings[0]).toBe("Summary");
  expect(html.length).toBeLessThan(12000);
});

test("test 8 : report route blocks path traversal and unknown runs", async () => {
  const traversal = await rawRequest({ path: "/reports/..%2f..%2fpackage.json/x", headers: { Host: `127.0.0.1:${port}` } });
  expect(traversal.status).toBe(404);
  const dots = await rawRequest({ path: "/reports/abcdefgh-1234/..%2fserver.js", headers: { Host: `127.0.0.1:${port}` } });
  expect(dots.status).toBe(404);
  expect((await fetch(`${base}/reports/abcdefgh-12345678/QA_Report.html`)).status).toBe(404);
  expect((await fetch(`${base}/ui/app.js`)).status).toBe(404);
});
