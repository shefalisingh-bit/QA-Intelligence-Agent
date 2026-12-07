const {
  AMBIGUOUS_WORDS,
  PERFORMANCE_WORDS,
  hasNegativeIntent,
  hasWord,
  detectDimensions,
} = require("../utilities/domain");
const { tokenize } = require("../utilities/textUtil");

const NAME = "Requirement Analyst";

// Words that make a line a statement of behaviour rather than a heading.
const STATEMENT_CUES =
  /\b(must|should|shall|will|won'?t|cannot|can|may|not|no|is|are|be|being|shows?|shown|display(?:s|ed)?|render(?:s|ed)?|appears?|sent|sends?|redirect(?:s|ed)?|removes?|removed|keeps?|made|served|supported|applies|apply|if|when|before|after|during|per|than)\b/i;

const wordCount = (line) => line.split(/\s+/).filter(Boolean).length;

// "Premium / Excluded Users", "Targeting Options": short, no verb-like cue, every word capitalised (or a connector).
function isTitleCase(line) {
  return line
    .split(/\s+/)
    .filter((w) => /[a-z]/i.test(w))
    .every((w) => /^[A-Z0-9(]/.test(w) || /^(and|or|of|for|the|to|in|on|a)$/.test(w));
}

// Short labels such as "Only Web", "VOD" or "Banner Specifications" organise the text but are not testable.
function isHeadingLine(line) {
  if (/[.!?;:]$/.test(line) || /:\s*\S/.test(line)) return false;
  if (STATEMENT_CUES.test(line)) return false;
  const words = wordCount(line);
  if (words <= 4 && !/\d/.test(line)) return true;
  return words <= 6 && isTitleCase(line);
}

// A line ending in ":" introduces the short lines that follow it ("Clicking the banner:" ...).
function isLeadIn(line) {
  return /:$/.test(line) && wordCount(line) <= 14;
}

const NEW_SCOPE = /^(if|in case|when|for|based|during|on|only|once|after|before)\b/i;

// Split acceptance-criteria text into individual testable statements. Handles one-per-line lists, compact
// "a; b; c" text, numbered lists, and structured prose with headings and lead-in lines.
function splitCriteria(text) {
  const raw = String(text || "").replace(/\r/g, "");
  const lines = raw.split("\n").map((l) => l.trim()).filter(Boolean);
  const compact = lines.length <= 1; // one-line text uses ";" or numbering as separators
  const pieces = compact
    ? lines.flatMap((l) => l.split(/;|\|(?!\|)|(?:^|\s)\d+[.)]\s+/))
    : lines;
  const criteria = [];
  let lead = "";
  pieces.forEach((piece) => {
    const line = piece.replace(/^(?:[-*\u2022]|\d+[.)])\s*/, "").replace(/\s+/g, " ").trim();
    if (!line) return;
    if (!compact && isHeadingLine(line)) {
      lead = "";
      return;
    }
    if (!compact && isLeadIn(line)) {
      lead = line.slice(0, -1).trim();
      return;
    }
    const startsNewScope = NEW_SCOPE.test(line) || wordCount(line) > 14;
    const statement = lead && !startsNewScope ? `${lead}: ${line}` : line;
    if (startsNewScope) lead = "";
    if (!criteria.includes(statement)) criteria.push(statement);
  });
  return criteria;
}

// Numbered section headings ("1. User Type Behaviour") split a long requirement into areas that are
// specified, risk-scored and covered separately. Returns [{ number, title, text }]; one area when unsectioned.
function splitAreas(text) {
  const lines = String(text || "").replace(/\r/g, "").split("\n");
  const isSectionHeading = (line) => {
    const m = line.trim().match(/^(\d{1,2})[.)]\s+(.+)$/);
    return !!m && !/[.!?;:]$/.test(m[2]) && wordCount(m[2]) <= 6 && !STATEMENT_CUES.test(m[2]) && isTitleCase(m[2]);
  };
  const headingIdx = lines.map((l, i) => (isSectionHeading(l) ? i : -1)).filter((i) => i >= 0);
  if (headingIdx.length < 2) return [{ number: 0, title: "", text: String(text || "") }];
  const areas = [];
  const preamble = lines.slice(0, headingIdx[0]).join("\n");
  if (preamble.trim()) areas.push({ number: 0, title: "Overview", text: preamble });
  headingIdx.forEach((start, i) => {
    const end = i + 1 < headingIdx.length ? headingIdx[i + 1] : lines.length;
    areas.push({
      number: i + 1,
      title: lines[start].trim().replace(/^\d{1,2}[.)]\s+/, ""),
      text: lines.slice(start + 1, end).join("\n"),
    });
  });
  return areas;
}

// Parse "Given ... When ... Then ..." if the author already wrote it that way.
function parseGherkin(text) {
  const m = text.match(/given\s+(.+?)\s+when\s+(.+?)\s+then\s+(.+)/i);
  if (m) return { given: m[1].trim(), when: m[2].trim(), then: m[3].trim() };
  // "If the user locks the screen, no ad is shown" reads as a trigger and a result.
  const c = text.match(/^(?:if|when|once|after|upon)\s+(.+?),\s*(?:then\s+)?(.+)$/i);
  return c ? { given: null, when: c[1].trim(), then: c[2].trim() } : { given: null, when: null, then: null };
}

function lint(reqId, criteria) {
  const smells = [];
  const add = (type, severity, detail, criterionId) =>
    smells.push({ reqId, criterionId: criterionId || "", type, severity, detail });

  if (!criteria.length) {
    add("NO_ACCEPTANCE_CRITERIA", "High", "Requirement has no acceptance criteria, so it cannot be tested objectively.");
    return smells;
  }
  criteria.forEach((c) => {
    const ambiguous = hasWord(c.text, AMBIGUOUS_WORDS);
    if (ambiguous.length) {
      add("AMBIGUOUS_WORDING", "Medium", `Uses unmeasurable wording: ${ambiguous.join(", ")}.`, c.id);
    }
    if (hasWord(c.text, PERFORMANCE_WORDS).length && !/\d/.test(c.text)) {
      add("NO_MEASURABLE_TARGET", "High", "Performance-related criterion has no numeric target (for example seconds or percent).", c.id);
    }
    if (c.text.split(/\s+/).length < 4) {
      add("TOO_VAGUE", "Medium", "Criterion is too short to derive a clear expected result.", c.id);
    }
  });
  if (criteria.length >= 3 && !criteria.some((c) => hasNegativeIntent(c.text))) {
    add("NO_NEGATIVE_PATH", "Medium", "No criterion describes failure, invalid input, expiry or denial behaviour.");
  }
  return smells;
}

async function enhanceWithLlm(llm, requirement, spec) {
  const result = await llm.completeJson(
    "You are a QA requirements analyst for OTT applications. Reply with JSON only.",
    `Requirement ${requirement.reqId} (${requirement.module}): ${requirement.description}\n` +
      `Acceptance criteria:\n${spec.criteria.map((c) => `- ${c.text}`).join("\n") || "(none)"}\n\n` +
      'Return {"criteria":[{"text":"...","given":"...","when":"...","then":"..."}],' +
      '"smells":[{"type":"CONTRADICTION|UNTESTABLE|MISSING_DETAIL","detail":"..."}]}. ' +
      "Keep the criteria faithful to the original; do not invent new behaviour. Report only real problems as smells."
  );
  if (!result || typeof result !== "object") return false;
  if (Array.isArray(result.criteria) && result.criteria.length === spec.criteria.length) {
    result.criteria.forEach((c, i) => {
      if (c && typeof c.then === "string" && c.then.trim()) {
        spec.criteria[i].given = typeof c.given === "string" ? c.given.trim() : null;
        spec.criteria[i].when = typeof c.when === "string" ? c.when.trim() : null;
        spec.criteria[i].then = c.then.trim();
      }
    });
  }
  if (Array.isArray(result.smells)) {
    result.smells.slice(0, 5).forEach((s) => {
      if (s && typeof s.type === "string" && typeof s.detail === "string") {
        spec.smells.push({
          reqId: requirement.reqId,
          criterionId: "",
          type: `LLM_${s.type.toUpperCase().replace(/[^A-Z_]/g, "")}`,
          severity: "Medium",
          detail: s.detail.trim(),
        });
      }
    });
  }
  return true;
}

async function run(ctx) {
  const { requirements } = ctx.data;
  let llmCalls = 0;
  const specs = [];
  for (const requirement of requirements) {
    const areas = splitAreas(requirement.acceptanceCriteria);
    const split = areas.length > 1;
    for (const area of areas) {
      const reqId = split ? `${requirement.reqId}.${area.number}` : requirement.reqId;
      const criteria = splitCriteria(area.text).map((text, i) => ({
        id: `${reqId}-C${i + 1}`,
        text,
        ...parseGherkin(text),
      }));
      if (split && !criteria.length) continue;
      const spec = {
        reqId,
        parentId: split ? requirement.reqId : "",
        area: split ? area.title : "",
        module: requirement.module,
        platform: requirement.platform || "",
        priority: requirement.priority,
        description: requirement.description,
        criteria,
        dimensions: detectDimensions(
          ctx.knowledge,
          `${requirement.module} ${requirement.description} ${area.title} ${area.text}`,
          requirement.platform
        ),
        smells: [],
      };
      spec.smells = lint(reqId, criteria);
      if (ctx.llm.enabled && criteria.length) {
        if (await enhanceWithLlm(ctx.llm, { ...requirement, reqId }, spec)) llmCalls++;
      }
      spec.keywords = tokenize(`${requirement.description} ${area.title} ${area.text}`);
      specs.push(spec);
    }
  }
  ctx.state.specs = specs;
  const criteriaCount = specs.reduce((n, s) => n + s.criteria.length, 0);
  const smellCount = specs.reduce((n, s) => n + s.smells.length, 0);
  const parents = new Set(specs.map((s) => s.parentId || s.reqId)).size;
  return {
    summary: `Built ${specs.length} testable specs from ${parents} requirements with ${criteriaCount} acceptance criteria; found ${smellCount} requirement smells.`,
    llmCalls,
  };
}

module.exports = { name: NAME, run, splitCriteria, splitAreas };
