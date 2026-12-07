const { Bm25Index } = require("../rag/retriever");
const { hasNegativeIntent } = require("../utilities/domain");

const NAME = "Scenario Designer";
const BLIND_SPOT_MIN_COVERAGE = 0.35;
const BLIND_SPOT_LIMIT = 2;

function buildBlindSpotIndex(knowledge) {
  return new Bm25Index(
    knowledge.blindSpots.map((b) => ({
      id: b.id,
      text: `${b.area} ${b.title} ${b.keywords.join(" ")}`,
      meta: b,
    }))
  );
}

// RAG: retrieve OTT blind spots that the requirement text never mentions. The requirement summary
// and each acceptance criterion are used as separate queries so one long query does not dilute matches.
function retrieveBlindSpots(index, spec, minCoverage, limit) {
  const best = new Map();
  [`${spec.module} ${spec.description}`, ...spec.criteria.map((c) => c.text)].forEach((query) => {
    index.search(query, limit).forEach((hit) => {
      if (hit.coverage >= minCoverage && hit.coverage > (best.get(hit.doc.id) || { coverage: 0 }).coverage) {
        best.set(hit.doc.id, { coverage: hit.coverage, spot: hit.doc.meta });
      }
    });
  });
  return [...best.values()].sort((a, b) => b.coverage - a.coverage).slice(0, limit);
}

async function run(ctx) {
  const blindSpotIndex = buildBlindSpotIndex(ctx.knowledge);
  const scenarios = [];
  const seen = new Set();
  let counter = 0;

  const add = (scenario) => {
    const key = `${scenario.reqId}|${scenario.type}|${scenario.title.toLowerCase()}`;
    if (seen.has(key)) return;
    seen.add(key);
    counter++;
    scenarios.push({ id: `SC-${String(counter).padStart(3, "0")}`, ...scenario });
  };

  ctx.state.specs.forEach((spec, specIndex) => {
    spec.criteria.forEach((criterion) => {
      const then = criterion.then || criterion.text;
      add({
        reqId: spec.reqId,
        criterionId: criterion.id,
        module: spec.module,
        type: "positive",
        dimensionValue: "",
        title: `Verify: ${criterion.text}`,
        steps: criterion.when
          ? [`Given ${criterion.given || "the precondition is met"}`, `When ${criterion.when}`]
          : [`Navigate to ${spec.module}`, `Perform the action covered by: ${criterion.text}`],
        expected: then,
      });

      if (!hasNegativeIntent(criterion.text)) {
        add({
          reqId: spec.reqId,
          criterionId: criterion.id,
          module: spec.module,
          type: "negative",
          dimensionValue: "",
          title: `Verify failure or invalid-input handling for: ${criterion.text}`,
          steps: [
            `Navigate to ${spec.module}`,
            `Trigger the failure, invalid input or denied condition related to: ${criterion.text}`,
          ],
          expected: "An explicit error message is shown and the user state and data remain unchanged.",
        });
      }
    });

    // Dimension scenarios: one representative value per dimension (capped per requirement), rotated
    // across requirements and criteria so every value appears somewhere in the suite.
    if (spec.criteria.length) {
      spec.dimensions.slice(0, ctx.options.maxDimensionScenarios).forEach((dimension, dimIndex) => {
        if (!dimension.values.length) return;
        const criterion = spec.criteria[dimIndex % spec.criteria.length];
        // One representative value by default; every named platform (up to 4) when the caller asks for it.
        const values =
          ctx.options.expandPlatforms && dimension.name === "device"
            ? dimension.values.slice(0, 4)
            : [dimension.values[(specIndex + dimIndex) % dimension.values.length]];
        values.forEach((value) =>
          add({
            reqId: spec.reqId,
            criterionId: criterion.id,
            module: spec.module,
            type: "dimension",
            dimensionName: dimension.name,
            dimensionValue: value,
            title: `Verify on ${dimension.name} "${value}": ${criterion.text}`,
            steps: [`Set up ${dimension.name} as "${value}"`, `Perform the action covered by: ${criterion.text}`],
            expected: criterion.then || criterion.text,
          })
        );
      });
    }

    retrieveBlindSpots(blindSpotIndex, spec, ctx.options.blindSpotMinCoverage || BLIND_SPOT_MIN_COVERAGE, ctx.options.blindSpotLimit || BLIND_SPOT_LIMIT).forEach(({ spot }) =>
      add({
        reqId: spec.reqId,
        criterionId: "",
        module: spec.module,
        type: "blindspot",
        dimensionValue: "",
        title: spot.title,
        steps: spot.steps,
        expected: spot.expected,
        source: spot.id,
      })
    );
  });

  ctx.state.scenarios = scenarios;
  const byType = scenarios.reduce((acc, s) => ({ ...acc, [s.type]: (acc[s.type] || 0) + 1 }), {});
  return {
    summary: `Generated ${scenarios.length} scenarios (${Object.entries(byType)
      .map(([k, v]) => `${v} ${k}`)
      .join(", ")}).`,
    llmCalls: 0,
  };
}

module.exports = { name: NAME, run };
