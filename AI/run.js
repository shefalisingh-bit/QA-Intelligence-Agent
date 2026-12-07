// CLI entry point.
//   node AI/run.js                       -> runs on the bundled sample data
//   node AI/run.js --requirements r.csv --testcases t.csv [--executions e.csv] [--defects d.csv]
//                  [--out AI/reports] [--testers 2] [--days 3] [--minutes-per-day 360]
//   .xlsx works too: --requirements book.xlsx --testcases book.xlsx [--requirements-sheet "Name"] [--testcases-sheet "Name"]
const path = require("path");
try {
  require("dotenv").config();
} catch (error) {
  // dotenv is optional here; environment variables can also be set in the shell.
}
const { runPipeline } = require("./orchestrator");

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    if (!argv[i].startsWith("--")) continue;
    const key = argv[i].slice(2);
    const next = argv[i + 1];
    if (next === undefined || next.startsWith("--")) {
      args[key] = true;
    } else {
      args[key] = next;
      i++;
    }
  }
  return args;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const sample = path.join(__dirname, "data", "sample");
  const useSample = !args.requirements && !args.testcases;
  const options = {
    requirementsFile: args.requirements || path.join(sample, "requirements.csv"),
    testCasesFile: args.testcases || path.join(sample, "test_cases.csv"),
    executionsFile: args.executions || (useSample ? path.join(sample, "execution_results.csv") : undefined),
    defectsFile: args.defects || (useSample ? path.join(sample, "defect_history.csv") : undefined),
  };
  // For .xlsx workbooks the sheet is chosen by name hint; override with these when needed.
  if (typeof args["requirements-sheet"] === "string") options.requirementsSheet = args["requirements-sheet"];
  if (typeof args["testcases-sheet"] === "string") options.testCasesSheet = args["testcases-sheet"];
  if (args.out) options.outDir = path.resolve(args.out);
  if (args.testers) options.testers = Number(args.testers);
  if (args.days) options.days = Number(args.days);
  if (args["minutes-per-day"]) options.minutesPerDay = Number(args["minutes-per-day"]);

  if (useSample) console.log("No input files given: running on the bundled sample data (AI/data/sample).");
  const ctx = await runPipeline(options);
  console.log(`\nDone. Open ${path.join(ctx.options.outDir, "QA_Report.html")}`);
}

main().catch((error) => {
  console.error(`QA agent failed: ${error.message}`);
  process.exitCode = 1;
});
