# PlayWright Prism Framework

## Framework Structure

1. **API** - All the API related Functions.
2. **UI** - All Web Related Functions
3. **test-results** - HTML Report
4. **allure-results** - Allure report (npx allure generate --clean allure-results && npx allure open)
5. **node_modules** : Dependencies and libraries (Playwright & External)
6. **tests** - API & UI tests and execution Steps.
7. **.env File** - URLs and credentials like Base_URL and user data.
8. **playwright.config.ts** - Project , directories, browsers and timeout setup.

## API :

1. pageobjects - Page objects , EndPoints , Headers and Body data.
2. testdata -

   1. Common API Responses (i.e. Get Request - 200 for success)) .
   2. api_request.log : File created by requestToCurlLogger Utility, having API Curls.
   3. login.json :
3. utilities

   1. apiHelper class , All the common functions for calling and API i.e. Get, Post, Put,Patch, Delete.
   2. createDynamicData - Getters and Setters to store and reuse API responses.
   3. excelReader: Utility to convert excel to JSON and read JSON data
   4. excelWriter: Write JSON data into Excel files.
   5. logger: Log data into debug console.
   6. requestToCurlLogger: By using this utility, We can create a CURL request to the APIs, which can be further utilized in Postman to debug the issue.
   7. storeFullAPIResponse: By using this utility, We can create JSON file for response , which can be further utilized for test data in various APIs.

## UI :

1. pageobjects - Page objects ,Locators & Page related Functions .
2. resources -
   1. testdata
   2. images
   3. pdfs
3. utilities
   1. commonutils - common methods of execution
   2. databaseManager - DB connector

## Tests:

1. API tests - test cases and assertions.
2. UI Tests - Web test cases



<!-- Prerequisites -->
1. Install Node from https://nodejs.org/en
2. Install NPM
3. Install VS code.
4. Install VS code playwright Plugin by microsoft

<!-- Installation Process -->
1. Clone the Project Repo.
2. Go to the cloned folder and open terminal there.
3. Within terminal- Run command npm install

<!-- Playwright CLI commands -->
1. All playwright Tests - npx playwright test
2. UI Mode - npx playwright test --ui
3. Single Test File - npx playwright test landing-page.spec.js
4. Single Test Only - npx playwright test -g "add a todo item"
5. Headed Browser - npx playwright test --headed
6. Browser Specific - npx playwright test --project webkit --project firefox
7. Codegen - npx playwright codegen <WEB_URL>

## AI QA Intelligence Agent (AI folder)

Multi-agent assistant for manual-testing OTT projects. It reads requirements, manual test cases, execution results
and defect history (CSV or XLSX; Excel files are read by a built-in reader, no extra package), then produces a QA report, coverage
gaps, risk scores, drafted/updated test cases and a risk-based release test plan. No JIRA access is needed.

Agents (run in order): Requirement Analyst -> Scenario Designer -> Test Suite Auditor -> Risk Assessor ->
Test Case Drafter -> Release Planner -> Critic (removes ungrounded output, one repair pass) -> Report Writer.

1. Run on the bundled sample data - npm run qa:agent
2. Run on your own files - node AI/run.js --requirements req.csv --testcases tc.csv --executions exec.csv --defects defects.csv --testers 2 --days 2
3. Open AI/reports/QA_Report.html (CSV outputs are written next to it; AI/reports is git-ignored).
4. Tests - npm run test:qa-agent

Local web UI (enter data by hand, import/export CSV, run the agent, view results):
1. Start - npm run qa:ui (then open http://127.0.0.1:3030; use --port 3031 if the port is taken)
2. Requirements tab: "Import Word" takes one or more .docx or legacy .doc files, one user story per document (a document with several
   stories is split). User Story tab: pick a saved story (or all of them), review the drafted test cases and press
   "Save selected to Test Cases"; they are filed under their story in the Test Cases dropdown. Test Cases and Execution
   Results can also be entered or imported from CSV / Excel. Your stories and test cases are kept in the browser and in
   a saved copy on this computer (AI/data/saved, not committed); the Save button saves them at once.
3. Press "Run QA Agent". Under Results, each recommended action has a button: missing test cases are drafted
   straight away and can be added to the Test Cases tab (or downloaded as Excel with the columns S.No, Requirement ID,
   Section, Priority, Platform, Title, Pre condition, Steps, Expected Result), and weak
   expected results can be improved in one click. The short report (one page) and the key CSVs are linked at the top.
   User Story tab: paste a user story (optionally with acceptance criteria; without them the agent derives criteria and
   shows them for review). It drafts positive, negative, per-platform and OTT-specific test cases (API: POST /api/story),
   which can be added to the Test Cases tab (the story is added as a US-### requirement) or downloaded as Excel
   (API: POST /api/export, built-in writer, no extra package).
   Drafts are written like your own test cases ("To verify ..." title, pre condition, numbered steps, one numbered expected
   result per step). The agent learns the usual set-up steps, pre condition and wording from the Test Cases tab, corrects
   common typos, and reuses the steps of the most similar existing test case (AI/utilities/testCaseStyle.js). This is
   learning from examples, not model training. With an LLM configured, your test cases are also sent as examples in the prompt.
   Requirement Change tab (API: POST /api/impact): edit the acceptance criteria of a requirement and the agent compares the
   old and new version (AI/utilities/requirementDiff.js). It lists criteria added, reworded and removed, the test cases to
   update (the proposed expected result changes only the line that checks the reworded criterion) or review/retire, and
   drafts new test cases for added criteria. The impact list can be downloaded as Excel.
   Review feedback: every draft can be edited or rejected. Rejected drafts are not offered again (rejectedTitles is sent
   with the next run), edited drafts join the Test Cases tab so the style learner copies the wording, and a note shows
   the acceptance rate. Counts are kept in the browser's local storage; "Reset" clears them.
   Results also show "Test case quality findings" (identical steps under a different title, or a long title whose words
   are missing from the steps and expected result; AI/agents/testSuiteAuditor.js) and "Defect drafts" for failed test cases
   (AI/utilities/defectDrafts.js). Defect drafts use only facts from the inputs: the actual result is left for the tester,
   and an existing defect id from the execution results is only referenced. Both can be downloaded as Excel.
   Results > Traceability is the requirements traceability matrix (AI/utilities/traceability.js): one row per acceptance
   criterion with its coverage, the test cases that check it, their latest status and defect ids, a per-story roll-up with
   risk, and the test cases that trace to no criterion. It is built from the Requirements, Test Cases and Execution Results
   tabs (it is not the same as Execution Results, which only lists runs) and downloads as Excel.
   Risk Bot tab (API: POST /api/bot; AI/utilities/storyRisk.js): import your tracked stories (Requirements tab) and their
   test cases and results, then paste a new story. The bot scores it 0-100 from six weighted factors (business impact 25,
   risky neighbours 25, requirement quality 20, size and reach 12, test effort 8, wording conflicts 10) and shows the evidence,
   related tracked stories, wording conflicts or duplicates (for example 3 seconds vs 5 seconds), existing test cases to
   re-run, questions for the product owner and next actions. It also answers "which stories are riskiest", "what is
   failing" and "which criteria have no tests", and a story can be tracked or turned into test cases from the answer.
   The bot's memory is the data in your tabs, sent with every question; nothing is stored on the server and no model is
   trained. The weights are in WEIGHTS in AI/utilities/storyRisk.js.
   Defect history and the release budget are optional and CLI-only (--defects, --testers, --days, --minutes-per-day);
   the UI uses the defaults.
4. Each run is saved under AI/reports/runs/<run id>/ (inputs, report and CSVs). The server listens on 127.0.0.1 only.
5. To add an input field, add the column to SCHEMA (AI/ui/app.js), TABLES (AI/server.js) and ALIASES (AI/utilities/loaders.js).

Input columns (header names are matched case-insensitively; see AI/data/sample for examples):
- requirements: req_id, module, description, priority, platform, acceptance_criteria (separate criteria with ; or new lines;
  long prose with numbered section headings such as "1. Banner Specifications" is split into areas scored separately)
- test cases: tc_id, title, pre_condition, steps, expected_result, module, priority, linked_req, last_status
  (linked_req is optional: unlinked cases are matched to criteria by meaning; columns such as "Status Cycle 1",
  "Status Cycle 2" become the execution history and the latest filled cycle becomes last_status)
- Excel: one workbook can hold all sheets. The sheet is chosen by name ("Requirement...", "Test Cases...", "Defect...",
  "Execution...") else the first sheet. CLI: --requirements book.xlsx --testcases book.xlsx [--testcases-sheet "Name"].
  In the UI use "Import CSV / Excel" on each tab (workbooks up to 3.5 MB).
- executions (optional): tc_id, cycle, status, defect_id, executed_on, duration_min
- defects (optional): defect_id, module, severity, summary, root_cause, release

LLM (optional): by default everything runs offline with deterministic heuristics. To let an LLM refine specs, verify
borderline test case matches and draft better test cases, set these in .env (never commit it) using a client-approved
OpenAI-compatible endpoint, and only with anonymised data:
LLM_PROVIDER=openai-compatible, LLM_BASE_URL=https://<endpoint>/v1, LLM_API_KEY=<key>, LLM_MODEL=<model>.
LLM output is validated; invalid output falls back to the heuristic result for that step.
