const { tokenize, stem } = require("./textUtil");

const AMBIGUOUS_WORDS = [
  "fast", "quickly", "quick", "seamless", "smooth", "user-friendly", "easy", "easily", "appropriate",
  "properly", "correctly", "efficient", "efficiently", "good", "better", "optimal", "reasonable",
  "minimal", "robust", "intuitive", "adequate", "as expected", "and so on", "etc", "similar", "various",
  "some", "several", "large", "many",
];

const VAGUE_EXPECTED_PATTERNS = [
  /works?\s+(fine|well|correctly|properly)/i,
  /as\s+expected/i,
  /should\s+work/i,
  /^\s*ok\.?\s*$/i,
  /^\s*(is\s+)?successful(ly)?\.?\s*$/i,
  /is\s+(correct|fine|good)\b/i,
  /no\s+issues?/i,
  /behaves?\s+(normally|correctly)/i,
];

const NEGATIVE_WORDS = [
  "error", "invalid", "fail", "failure", "denied", "reject", "unable", "cannot", "wrong", "incorrect",
  "expired", "expire", "block", "unauthorized", "timeout", "lock", "restrict", "not", "without",
];

const PERFORMANCE_WORDS = ["fast", "quick", "load", "latency", "buffer", "response", "startup", "start", "speed"];

function isVagueExpected(text) {
  const t = String(text || "").trim();
  if (!t) return true;
  if (VAGUE_EXPECTED_PATTERNS.some((p) => p.test(t))) return true;
  return t.split(/\s+/).length < 4;
}

// "no", "won't" and similar are stopwords for matching, so they are checked on the raw text.
const NEGATION_PHRASES = /\b(no|never|nor|won'?t|don'?t|doesn'?t|isn'?t|aren'?t|can'?t|shall not|will not)\b|n[’']t\b/i;

function hasNegativeIntent(text) {
  const tokens = new Set(tokenize(text));
  return NEGATIVE_WORDS.some((w) => tokens.has(stem(w))) || NEGATION_PHRASES.test(String(text || ""));
}

function hasWord(text, words) {
  const lower = String(text || "").toLowerCase();
  return words.filter((w) => new RegExp(`(^|[^a-z])${w.replace(/[-/\\^$*+?.()|[\]{}]/g, "\\$&")}([^a-z]|$)`).test(lower));
}

// Module criticality on a 1..5 scale. The module name wins; description text is a capped fallback.
function moduleCriticality(knowledge, moduleName, descriptionText) {
  const table = knowledge.moduleCriticality || {};
  const moduleTokens = new Set(tokenize(moduleName));
  let best = 0;
  Object.keys(table).forEach((key) => {
    if (moduleTokens.has(stem(key))) best = Math.max(best, table[key]);
  });
  if (best) return best;
  const descTokens = new Set(tokenize(descriptionText));
  Object.keys(table).forEach((key) => {
    if (descTokens.has(stem(key))) best = Math.max(best, Math.min(4, table[key]));
  });
  return best || 3;
}

// A test case links to a spec when it names the spec's id or, for a requirement split into areas, its parent id.
function linksTo(tc, spec) {
  return tc.linkedReqs.includes(spec.reqId) || (!!spec.parentId && tc.linkedReqs.includes(spec.parentId));
}

// Module names rarely match exactly between requirement and test case sheets ("Pause Banner Phase 1" vs
// "Ad Rendering"). Treat them as compatible when they share a word, or when the test case module matches no
// requirement module at all (unknown module, so it must not be used to rule a match out).
function moduleCompatible(tcModule, specModule, knownModules) {
  const a = tokenize(tcModule);
  const b = tokenize(specModule);
  if (!a.length || !b.length) return true;
  if (a.some((t) => b.includes(t))) return true;
  const matchesAnyRequirementModule = knownModules.some((m) => tokenize(m).some((t) => a.includes(t)));
  return !matchesAnyRequirementModule;
}

function splitPlatforms(platform) {
  return String(platform || "")
    .split(/[,;|/]/)
    .map((s) => s.trim())
    .filter(Boolean);
}

// Which test dimensions (device, plan, region, network, drm) does this requirement touch?
function detectDimensions(knowledge, text, platform) {
  const tokens = new Set(tokenize(text));
  const found = [];
  Object.keys(knowledge.dimensionKeywords || {}).forEach((name) => {
    const hit = knowledge.dimensionKeywords[name].some((k) => tokens.has(stem(k)));
    if (hit) found.push(name);
  });
  const platforms = splitPlatforms(platform);
  if (platforms.length && !found.includes("device")) found.push("device");
  return found.map((name) => ({
    name,
    values: name === "device" && platforms.length ? platforms : knowledge.dimensions[name] || [],
  }));
}

module.exports = {
  AMBIGUOUS_WORDS,
  NEGATIVE_WORDS,
  PERFORMANCE_WORDS,
  isVagueExpected,
  hasNegativeIntent,
  hasWord,
  moduleCriticality,
  detectDimensions,
  splitPlatforms,
  linksTo,
  moduleCompatible,
};
