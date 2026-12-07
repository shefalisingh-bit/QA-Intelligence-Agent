import { test, expect } from "@playwright/test";
const { learnStyle, styleFor, writeTestCase, toShould, triggerStep, splitTrigger, fixTypos, splitLines } = require("../../AI/utilities/testCaseStyle");
const { createServer } = require("../../AI/server");

// A small suite written the way the real project writes: same set-up steps, a typo or two, "To verify" titles.
const suite = [1, 2, 3, 4].map((n) => ({
  tcId: `TC${n}`,
  module: "Pause Banner",
  title: `To verify behaviour ${n}`,
  preCondition: "Banner Ad must be confgured in CMS",
  steps: `1. Launch the app\r\n  2. Observe and click to any vod/linear/Reel conten content \r\n  3. Click to pause the playback \r\n  4. Observe close icon`,
  expectedResult: `1. App should launch sucessfully\r\n  2. User should be able to playback any content.\r\n  3. Observe Ad banner appears\r\n  4. User should see close icon`,
}));

test("test 1 : the house style is learned from existing test cases, with typos corrected", async () => {
  const style = styleFor(learnStyle(suite), "Pause Banner");
  expect(style.titleLead).toBe("To verify");
  expect(style.preCondition).toBe("Banner Ad must be configured in CMS");
  // Only the steps nearly every case starts with are "usual"; the specific click and the check are not.
  expect(style.prefix).toEqual([
    { step: "Launch the app", expected: "App should launch successfully" },
    { step: "Observe and click to any vod/linear/Reel content", expected: "User should be able to playback any content." },
    { step: "Click to pause the playback", expected: "Observe Ad banner appears" },
  ]);
  // A similar module name reuses the pre condition; an unrelated module only shares the usual set-up steps.
  expect(styleFor(learnStyle(suite), "Pause Banner Phase 1").preCondition).toBe("Banner Ad must be configured in CMS");
  const playback = styleFor(learnStyle(suite), "Playback");
  expect(playback.preCondition).toBe("");
  expect(playback.prefix.length).toBe(3);
  expect(splitLines("1. A\r\n  2. B \r\n\r\n3) C")).toEqual(["A", "B", "C"]);
  expect(fixTypos("sucessfully confgured remians")).toBe("successfully configured remains");
  // Too few examples to learn from: fall back to sensible defaults instead of inventing a pattern.
  expect(learnStyle(suite.slice(0, 2)).global.prefix).toEqual([]);
});

test("test 2 : requirement wording is turned into sentences a tester would write", async () => {
  expect(toShould("A static banner ad is displayed when video playback is paused by user.")).toBe("A static banner ad should be displayed when video playback is paused by user");
  expect(toShould("Portrait playback does not show pause ads")).toBe("Portrait playback should not show pause ads");
  expect(toShould("The ad will be center-aligned on screen.")).toBe("The ad should be center-aligned on screen");
  expect(toShould("The viewer can resume a title.")).toBe("The viewer should be able to resume a title");
  expect(toShould("Ads won\u2019t stack")).toBe("Ads should not stack");
  expect(toShould("Ad Tags/Unit: To be provided via GAM configuration.")).toBe("Ad Tags/Unit should be provided via GAM configuration");
  expect(toShould("Size: 300x250 (MREC)")).toBe("The size should be 300x250 (MREC)");
  expect(toShould("no audio or video")).toBe("There should be no audio or video");
  expect(toShould("no prompt is shown.")).toBe("No prompt should be shown");
  expect(toShould("Supported only in landscape playback")).toBe("The feature should be supported only in landscape playback");
  expect(toShould("Removes the ad immediately")).toBe("The app should remove the ad immediately");
  // Nothing sensible to reshape: say so plainly instead of pretending.
  expect(toShould("One banner per pause event")).toBe("System behaviour should match the requirement: One banner per pause event");
});

test("test 3 : trigger clauses become tester steps", async () => {
  expect(triggerStep("the user pauses a video")).toEqual({ step: "Pause a video", action: true });
  expect(triggerStep("video playback is paused by user")).toEqual({ step: "Pause the video playback", action: true });
  expect(triggerStep("the user finished the title")).toEqual({ step: "Finish the title", action: true });
  expect(triggerStep("Closing the banner")).toEqual({ step: "Close the banner", action: true });
  expect(triggerStep("no ad is available")).toEqual({ step: "Make sure no ad is available", action: false });
  expect(splitTrigger({ text: "A banner is shown when playback is paused.", when: null })).toMatchObject({ trigger: "playback is paused", observe: "A banner is shown when playback is paused" });
  expect(splitTrigger({ text: "During scrubbing, if the player pauses briefly, no ad banner will be shown", when: null })).toMatchObject({ trigger: "the player pauses briefly", observe: "no ad banner will be shown" });
  expect(splitTrigger({ text: "Closing the banner: Removes the ad immediately", when: null }).subject).toBe("on closing the banner, the app removes the ad immediately");
});

test("test 4 : a written test case has a title, usual set-up steps and one expected result per step", async () => {
  const style = styleFor(learnStyle(suite), "Pause Banner");
  const criterion = { text: "A static banner ad is displayed when video playback is paused by user.", when: null, then: null };
  const tc = writeTestCase({ type: "positive", criterion, module: "Pause Banner", style });
  expect(tc.title).toBe("To verify a static banner ad is displayed when video playback is paused by user");
  expect(tc.steps).toEqual([
    "Launch the app",
    "Observe and click to any vod/linear/Reel content",
    "Click to pause the playback",
    "Pause the video playback",
    "Observe that a static banner ad is displayed when video playback is paused by user",
  ]);
  expect(tc.expectedLines.length).toBe(tc.steps.length);
  expect(tc.finalExpected).toBe("A static banner ad should be displayed when video playback is paused by user");

  const onWeb = writeTestCase({ type: "dimension", dimensionName: "device", dimensionValue: "Web", criterion, module: "Pause Banner", style });
  expect(onWeb.steps[0]).toBe("Launch the app on Web");
  expect(onWeb.expectedLines[0]).toBe("App should launch successfully on Web");
  expect(onWeb.title.endsWith(" on Web")).toBe(true);

  const plan = writeTestCase({ type: "dimension", dimensionName: "plan", dimensionValue: "Free tier", criterion, module: "Pause Banner", style });
  expect(plan.steps).toContain("Log in as a user with the plan: Free tier");

  const negative = writeTestCase({ type: "negative", criterion, module: "Pause Banner", style });
  expect(negative.title).toContain("failure or invalid-input handling");
  expect(negative.steps[negative.steps.length - 1]).toBe("Observe the app behaviour and the message shown");
  expect(negative.expectedLines.length).toBe(negative.steps.length);

  // Steps from the most similar existing test case are reused (they stop before its own "Observe ..." check).
  const similar = writeTestCase({ type: "positive", criterion, module: "Pause Banner", style: { ...style, prefix: style.prefix.slice(0, 2) }, similar: suite[0] });
  expect(similar.steps.slice(0, 4)).toEqual(["Launch the app", "Observe and click to any vod/linear/Reel content", "Click to pause the playback", "Observe that a static banner ad is displayed when video playback is paused by user"]);

  // Without any examples a sensible default opening is used.
  const bare = writeTestCase({ type: "positive", criterion, module: "Playback", style: styleFor(learnStyle([]), "Playback") });
  expect(bare.steps.slice(0, 2)).toEqual(["Launch the app", "Navigate to Playback"]);
  expect(bare.expectedLines[1]).toBe("Playback screen should be displayed");
});

let server;
test.beforeAll(async () => {
  process.env.LLM_PROVIDER = "none";
  server = createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
});
test.afterAll(async () => {
  await new Promise((resolve) => server.close(resolve));
});

test("test 5 : story drafts follow the style of the team's own test cases", async () => {
  const base = `http://127.0.0.1:${server.address().port}`;
  const testCases = suite.map((tc) => ({ tc_id: tc.tcId, module: tc.module, priority: "P1", title: tc.title, pre_condition: tc.preCondition, steps: tc.steps, expected_result: tc.expectedResult }));
  const res = await fetch(`${base}/api/story`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ story: "As a viewer, I want to close the pause banner, so that I can see the paused frame.", module: "Pause Banner", testCases }),
  });
  const result = await res.json();
  const first = result.suggestions[0];
  expect(first.preCondition).toBe("Banner Ad must be configured in CMS");
  expect(first.steps.split("\n").slice(0, 3)).toEqual(["1. Launch the app", "2. Observe and click to any vod/linear/Reel content", "3. Click to pause the playback"]);
  expect(first.expectedResult.split("\n")[0]).toBe("1. App should launch successfully");
  // The style examples never count as coverage, so the story is still fully drafted.
  expect(result.suggestions.length).toBeGreaterThanOrEqual(2);
});
