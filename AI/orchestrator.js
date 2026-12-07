const path = require("path");
const { log } = require("../API/utilities/logger");
const { createLlmClient } = require("./utilities/llmClient");
const { loadRequirements, loadTestCases, loadExecutions, loadCycleExecutions, loadDefects } = require("./utilities/loaders");
const knowledge = require("./rag/knowledgePack.json");

const requirementAnalyst = require("./agents/requirementAnalyst");
const scenarioDesigner = require("./agents/scenarioDesigner");
const testSuiteAuditor = require("./agents/testSuiteAuditor");
const riskAssessor = require("./agents/riskAssessor");
const testCaseDrafter = require("./agents/testCaseDrafter");
const releasePlanner = require("./agents/releasePlanner");
const critic = require("./agents/critic");
const reportWriter = require("./agents/reportWriter");

const DEFAULT_OPTIONS = {
  testers: 2,
  days: 2,
  minutesPerDay: 300,
  defaultTcMinutes: 10,
  authoringMinutes: 10,
  maxDimensionScenarios: 2,
  maxSuggestions: 40,
  llmDraftLimit: 20,
  outDir: path.join(__dirname, "reports"),
};

const PIPELINE = [requirementAnalyst, scenarioDesigner, testSuiteAuditor, riskAssessor, testCaseDrafter, releasePlanner];

function validateOptions(options) {
  ["testers", "days", "minutesPerDay", "defaultTcMinutes", "authoringMinutes"].forEach((key) => {
    if (!Number.isFinite(options[key]) || options[key] <= 0) {
      throw new Error(`Option "${key}" must be a positive number.`);
    }
  });
}

async function runPipeline(userOptions = {}) {
  const options = { ...DEFAULT_OPTIONS, ...userOptions };
  validateOptions(options);
  if (!options.requirementsFile || !options.testCasesFile) {
    throw new Error("requirementsFile and testCasesFile are required.");
  }

  const ctx = {
    options,
    llm: createLlmClient(),
    knowledge,
    data: {
      requirements: loadRequirements(options.requirementsFile, options.requirementsSheet),
      testCases: loadTestCases(options.testCasesFile, options.testCasesSheet),
      // Test cases used only to learn the house style (a new user story has no suite of its own to learn from).
      styleTestCases: options.styleTestCasesFile ? loadTestCases(options.styleTestCasesFile) : null,
      // Without a separate results file, per-cycle status columns of the test case sheet give the history.
      executions: options.executionsFile
        ? loadExecutions(options.executionsFile)
        : loadCycleExecutions(options.testCasesFile, options.testCasesSheet),
      defects: loadDefects(options.defectsFile),
    },
    inputs: [options.requirementsFile, options.testCasesFile, options.executionsFile, options.defectsFile]
      .filter(Boolean)
      .map((f) => path.basename(f)),
    state: {},
    trace: [],
  };
  if (!ctx.data.requirements.length) throw new Error("No requirements found in the requirements file.");
  if (!ctx.data.testCases.length && !options.allowEmptyTestCases) throw new Error("No test cases found in the test cases file.");

  async function runAgent(agent, label) {
    const started = Date.now();
    const result = await agent.run(ctx);
    const entry = { agent: label || agent.name, summary: result.summary, llmCalls: result.llmCalls || 0, ms: Date.now() - started };
    ctx.trace.push(entry);
    log(`[${entry.agent}] ${entry.summary}`);
  }

  log(`QA agent started in ${ctx.llm.mode} mode: ${ctx.data.requirements.length} requirements, ${ctx.data.testCases.length} test cases.`);
  for (const agent of PIPELINE) await runAgent(agent);
  await runAgent(critic);

  // Bounded self-repair: the critic removes ungrounded items; downstream agents recompute once.
  const repaired = ctx.state.criticRepaired;
  if (repaired.scenarios || repaired.mappings) {
    for (const agent of [testSuiteAuditor, riskAssessor, testCaseDrafter, releasePlanner]) {
      await runAgent(agent, `${agent.name} (repair pass)`);
    }
    await runAgent(critic, "Critic (re-check)");
  } else if (repaired.suggestions) {
    await runAgent(releasePlanner, `${releasePlanner.name} (repair pass)`);
    await runAgent(critic, "Critic (re-check)");
  }

  await runAgent(reportWriter);
  return ctx;
}

module.exports = { runPipeline, DEFAULT_OPTIONS };
