// Writes drafted test cases the way a person on the project would: "To verify ..." titles, a pre condition,
// numbered steps that start with the project's usual set-up steps, and numbered expected results that line up
// with the steps. The house style is learned from the existing test cases (no model training, no network).

const TYPO_FIXES = [
  [/\bconten content\b/gi, "content"],
  [/\bconten\b/gi, "content"],
  [/\bsucessfully\b/gi, "successfully"],
  [/\bconfgured\b/gi, "configured"],
  [/\bremians\b/gi, "remains"],
  [/\buntill\b/gi, "until"],
];
const MIN_GROUP = 3; // fewer existing test cases than this is not enough to learn a pattern
const MIN_SHARE = 0.4; // a step must appear in at least this share of the group to count as "usual"
const MAX_PREFIX = 4;

const fixTypos = (text) => TYPO_FIXES.reduce((t, [pattern, fix]) => t.replace(pattern, fix), String(text || ""));
const squash = (text) => String(text || "").replace(/\s+/g, " ").trim();
const capFirst = (s) => (s ? s.charAt(0).toUpperCase() + s.slice(1) : s);
const LOWER_STARTERS = new Set(["the", "a", "an", "if", "when", "once", "after", "upon", "while", "on", "in", "for", "all", "no", "each", "every", "any", "only", "by", "this", "these", "that", "it", "they", "there", "user", "users", "viewer", "during"]);
const lowerFirst = (s) => {
  const first = String(s || "").split(/\s+/)[0].toLowerCase();
  return LOWER_STARTERS.has(first) ? s.charAt(0).toLowerCase() + s.slice(1) : s;
};
const statement = (text) => squash(text).replace(/[\s.;:,]+$/, "").replace(/,?\s+(or|and)$/i, "");

// "1. Launch the app\r\n  2. Tap play" -> ["Launch the app", "Tap play"]
function splitLines(cell) {
  return String(cell || "")
    .split(/\r?\n/)
    .map((line) => squash(line.replace(/^\s*\d+\s*[.)]\s*/, "")))
    .filter(Boolean);
}

const numbered = (lines) => lines.map((line, i) => `${i + 1}. ${line}`).join("\n");

function mostCommon(values) {
  const counts = new Map();
  values.forEach((v) => counts.set(v.key, { ...(counts.get(v.key) || { value: v.value, n: 0 }), n: (counts.get(v.key)?.n || 0) + 1 }));
  let best = null;
  counts.forEach((c) => {
    if (!best || c.n > best.n) best = c;
  });
  return best;
}

function learnGroup(tcs) {
  const style = { prefix: [], preCondition: "", titleLead: "To verify", size: tcs.length };
  const parsed = tcs.map((tc) => ({ steps: splitLines(tc.steps), expected: splitLines(tc.expectedResult) }));
  if (tcs.length >= MIN_GROUP) {
    for (let i = 0; i < MAX_PREFIX; i++) {
      const owners = parsed.filter((p) => p.steps.length > i + 1); // the last step is usually the specific check, so never "usual"
      const step = mostCommon(owners.map((p) => ({ key: fixTypos(p.steps[i]).toLowerCase().replace(/[.\s]+$/, ""), value: fixTypos(p.steps[i]) })));
      if (!step || step.n / tcs.length < MIN_SHARE) break;
      const sameStep = owners.filter((p) => fixTypos(p.steps[i]).toLowerCase().replace(/[.\s]+$/, "") === fixTypos(step.value).toLowerCase().replace(/[.\s]+$/, ""));
      const expected = mostCommon(sameStep.filter((p) => p.expected.length > i).map((p) => ({ key: fixTypos(p.expected[i]).toLowerCase(), value: fixTypos(p.expected[i]) })));
      style.prefix.push({ step: step.value, expected: expected ? expected.value : "" });
    }
  }
  const pre = mostCommon(tcs.filter((tc) => squash(tc.preCondition)).map((tc) => ({ key: fixTypos(squash(tc.preCondition)).toLowerCase(), value: fixTypos(squash(tc.preCondition)) })));
  if (pre) style.preCondition = pre.value;
  const verify = tcs.filter((tc) => /^to verify\b/i.test(squash(tc.title))).length;
  style.titleLead = verify / (tcs.length || 1) >= MIN_SHARE ? "To verify" : tcs.length >= MIN_GROUP ? "Verify" : "To verify";
  return style;
}

// Learn the usual set-up steps, pre condition and title wording, per module and for the whole suite.
function learnStyle(testCases) {
  const byModule = new Map();
  testCases.forEach((tc) => {
    const key = squash(tc.module).toLowerCase();
    if (!byModule.has(key)) byModule.set(key, []);
    byModule.get(key).push(tc);
  });
  const profile = { global: learnGroup(testCases), modules: new Map() };
  byModule.forEach((tcs, key) => profile.modules.set(key, learnGroup(tcs)));
  return profile;
}

const MODULE_STOP = new Set(["the", "and", "for", "with", "phase"]);
const moduleWords = (s) => squash(s).toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 2 && !MODULE_STOP.has(w));

// The usual set-up steps and title wording are shared across the suite, but a pre condition belongs to a feature:
// it is reused only for the same or a similar module ("Pause Banner" and "Pause Banner Phase 1").
function styleFor(profile, module) {
  const base = profile.global;
  let own = profile.modules.get(squash(module).toLowerCase());
  if (!own) {
    const wanted = moduleWords(module);
    let bestOverlap = 0;
    profile.modules.forEach((group, key) => {
      const overlap = moduleWords(key).filter((w) => wanted.includes(w)).length;
      if (overlap > bestOverlap) {
        bestOverlap = overlap;
        own = group;
      }
    });
  }
  if (!own) return { prefix: base.prefix, preCondition: "", titleLead: base.titleLead };
  return {
    prefix: own.prefix.length ? own.prefix : base.prefix,
    preCondition: own.preCondition,
    titleLead: own.size >= MIN_GROUP ? own.titleLead : base.titleLead,
  };
}

// ---------- sentence helpers ----------
const VERBS = {
  includes: "include", contains: "contain", displays: "display", shows: "show", appears: "appear", remains: "remain",
  disappears: "disappear", removes: "remove", keeps: "keep", supports: "support", applies: "apply", conforms: "conform",
  triggers: "trigger", loads: "load", plays: "play", opens: "open", redirects: "redirect", resumes: "resume", starts: "start",
  stops: "stop", enables: "enable", allows: "allow", requires: "require", uses: "use", makes: "make", becomes: "become",
  switches: "switch", navigates: "navigate", renders: "render", fits: "fit", closes: "close", pauses: "pause", sends: "send",
  returns: "return", blocks: "block", hides: "hide", updates: "update", saves: "save",
};

const PARTICIPLE_START = /^(supported|enabled|disabled|displayed|shown|allowed|limited|restricted|hidden|blocked|triggered|controlled|governed|configured|applied|required|provided|rendered|available|applicable)\b\s*(.*)$/i;
const MAX_TITLE = 140;

const firstSentence = (s) => s.split(/(?<=[.!?])\s+(?=[A-Z])/)[0].replace(/[\s.;:,]+$/, "");
const shorten = (s) => (s.length <= MAX_TITLE ? s : `${s.slice(0, MAX_TITLE - 3).replace(/\s+\S*$/, "")}...`);

// Requirement fragments become sentences: "Supported only in landscape" -> "The feature is supported only in landscape",
// "Size: 300x250" -> "The size is 300x250", "no audio" -> "There is no audio", "Removes the ad" -> "The app removes the ad".
function normalize(text) {
  const s = firstSentence(statement(text));
  if (/^no\s/i.test(s) && !/\b(is|are|will|shall|should|must|can|does|do|shown|displayed)\b/i.test(s)) return `There is ${s.charAt(0).toLowerCase()}${s.slice(1)}`;
  const toBe = s.match(/^([^:]{2,60}):\s*to be\s+(.+)$/i);
  if (toBe) return `${toBe[1]} is to be ${toBe[2]}`;
  const label = s.match(/^([A-Za-z][A-Za-z /]{1,40}):\s+(.{2,80})$/);
  if (label && label[1].trim().split(/\s+/).length <= 4 && !/^(if|when|once|after|upon)\b/i.test(label[1]) && !/^\w+ing\b/i.test(label[1])) {
    const name = label[1].trim().toLowerCase();
    return `The ${name} ${/s$/.test(name) ? "are" : "is"} ${label[2]}`;
  }
  const p = s.match(PARTICIPLE_START);
  if (p) return `The feature is ${p[1].toLowerCase()}${p[2] ? ` ${p[2]}` : ""}`;
  const first = s.split(/\s+/)[0].toLowerCase();
  if (VERBS[first]) return `The app ${s.charAt(0).toLowerCase()}${s.slice(1)}`;
  return s;
}

// "The banner is displayed" -> "The banner should be displayed"; null when the statement cannot be reshaped.
function reshape(s) {
  if (!s) return null;
  let out = s;
  if (/\s(?:is|are) to be\s/i.test(s)) out = s.replace(/\s(?:is|are) to be\s/i, " should be ");
  else if (/\b(should|shall|must)\b/i.test(s)) out = s.replace(/\b(shall|must)\b/i, "should");
  else if (/\b(won['’]t|will not|shall not)\b/i.test(s)) out = s.replace(/\b(won['’]t|will not|shall not)\b/i, "should not");
  else if (/\bwill\b/i.test(s)) out = s.replace(/\bwill\b/i, "should");
  else if (/\b(cannot|can['’]t|can not)\b/i.test(s)) out = s.replace(/\b(cannot|can['’]t|can not)\b/i, "should not be able to");
  else if (/\bcan\b/i.test(s)) out = s.replace(/\bcan\b/i, "should be able to");
  else if (/\b(does|do) not\b/i.test(s)) out = s.replace(/\b(does|do) not\b/i, "should not");
  else if (/\s(is|are)\s/i.test(s)) out = s.replace(/\s(is|are)\s(not\s)?/i, (m, v, not) => ` should ${not ? "not " : ""}be `);
  else {
    const verb = Object.keys(VERBS).find((v) => new RegExp(`\\s${v}\\b`, "i").test(s));
    if (!verb) return null;
    out = s.replace(new RegExp(`\\s${verb}\\b`, "i"), ` should ${VERBS[verb]}`);
  }
  return capFirst(out);
}

const shape = (text) => reshape(normalize(text));
const expectedLine = (text) => shape(text) || `System behaviour should match the requirement: ${statement(text)}`;
const toShould = expectedLine;

function baseVerb(word) {
  const w = word.toLowerCase();
  const irregular = { has: "have", is: "be", goes: "go", does: "do" };
  if (irregular[w]) return irregular[w];
  if (/ies$/.test(w)) return w.replace(/ies$/, "y");
  if (/(ches|shes|sses|xes|zes)$/.test(w)) return w.replace(/es$/, "");
  if (/s$/.test(w) && !/ss$/.test(w)) return w.replace(/s$/, "");
  return w;
}

function baseFromParticiple(word) {
  const w = word.toLowerCase();
  if (/ied$/.test(w)) return w.replace(/ied$/, "y");
  if (/ssed$/.test(w)) return w.replace(/ed$/, "");
  if (/([bdgmnprt])\1ed$/.test(w)) return w.replace(/(.)\1ed$/, "$1");
  if (/[cgsvzu]ed$/.test(w)) return w.replace(/d$/, "");
  return w.replace(/ed$/, "");
}

function baseFromGerund(word) {
  const stem = word.toLowerCase().replace(/ing$/, "");
  if (/ss$/.test(stem)) return stem;
  if (/([bdgmnprt])\1$/.test(stem)) return stem.slice(0, -1);
  if (/[aeiou][cgsvzu]$/.test(stem)) return `${stem}e`;
  return stem;
}

const USER_SUBJECT = /^(?:the\s+|a\s+)?(?:user|users|viewer|subscriber|s\/he|he|she|they)\s+(\w+)\b(.*)$/i;
const PASSIVE = /^(.+?)\s+(?:is|are)\s+(\w+(?:ed))\s*(?:by\s+(?:the\s+)?(?:user|viewer))?(.*)$/i;

// A trigger clause such as "user pauses a video", "playback is paused by user" or "Closing the banner" as a tester's instruction.
function triggerStep(clause) {
  const c = statement(clause);
  if (!c) return null;
  let m = c.match(/^(\w+ing)\s+(.+)$/i);
  if (m && !/^(during|following|according|including|existing)$/i.test(m[1])) return { step: capFirst(`${baseFromGerund(m[1])} ${m[2]}`), action: true };
  m = c.match(USER_SUBJECT);
  if (m && !/^(is|are|has|have|should|can|will|must)$/i.test(m[1])) return { step: capFirst(`${/ed$/i.test(m[1]) ? baseFromParticiple(m[1]) : baseVerb(m[1])}${m[2]}`), action: true };
  m = c.match(PASSIVE);
  if (m) return { step: capFirst(`${baseFromParticiple(m[2])} the ${m[1].replace(/^(the|a|an)\s+/i, "")}${m[3]}`.replace(/\s+/g, " ").trim()), action: true };
  return { step: `Make sure ${lowerFirst(c)}`, action: false };
}

// Which part of a criterion is the trigger, and which part is what must be observed?
// `subject` is the wording used in the title when it differs from the plain statement.
function splitTrigger(criterion) {
  const text = firstSentence(statement(criterion.text));
  if (criterion.when) return { trigger: criterion.when, observe: criterion.then || text, subject: "" };
  const gerund = text.match(/^(\w+ing\s+[^:,]{2,60}):\s*(.+)$/i);
  if (gerund && !/^(during|following|according|including|existing)\b/i.test(gerund[1])) {
    const observe = normalize(gerund[2]);
    return { trigger: gerund[1], observe, subject: `on ${gerund[1].charAt(0).toLowerCase()}${gerund[1].slice(1)}, ${lowerFirst(observe)}` };
  }
  const lead = text.match(/^(?:[A-Za-z][^,:]{0,40},\s*)?(?:if|when|once|after|upon)\s+([^,;:]+)[,:]\s*(?:then\s+)?(.+)$/i);
  if (lead) return { trigger: lead[1], observe: lead[2], subject: "" };
  const mid = text.match(/\b(?:when|once|after|upon|whenever)\s+([^.,;:]+)/i);
  if (mid && mid[1].trim().split(/\s+/).length >= 2) return { trigger: mid[1].trim(), observe: text, subject: "" };
  return { trigger: "", observe: text, subject: "" };
}

// Can this criterion be turned into a concrete check (a behaviour or a trigger), or is it only a note?
const isBehaviour = (criterion) => !!reshape(firstSentence(statement(criterion.text))) || !!splitTrigger(criterion).trigger;

// Steps are imperative ("Close the banner"), so the first letter goes lower case unless it starts an acronym ("SKU ...").
const lowerStart = (s) => (/^[A-Z][A-Z0-9]/.test(s) ? s : s.charAt(0).toLowerCase() + s.slice(1));
const userCan = (step) => `User should be able to ${lowerStart(step.replace(/[.]+$/, ""))}`;

const DEFAULT_PREFIX = (module) => [
  { step: "Launch the app", expected: "App should launch successfully" },
  { step: `Navigate to ${module || "the feature under test"}`, expected: `${capFirst(module || "The feature")} screen should be displayed` },
];

const DIMENSION_STEPS = {
  plan: (v) => ({ step: `Log in as a user with the plan: ${v}`, expected: `User should be logged in with the plan: ${v}` }),
  region: (v) => ({ step: `Access the app as a user in: ${v}`, expected: `App should be accessible for the user in: ${v}` }),
  network: (v) => ({ step: `Set the network condition to: ${v}`, expected: `Network condition should be set to: ${v}` }),
  drm: (v) => ({ step: `Play content protected with ${v}`, expected: `Content protected with ${v} should be playable` }),
};

const DEFAULT_PRECONDITION = (module) => `App should be installed and the data and configuration needed for ${module || "this feature"} should be available`;

// Build one test case. `similar` is an optional existing test case, written by a person, whose own steps are reused.
function writeTestCase({ type, criterion, module, style, dimensionName, dimensionValue, blindSpot, similar }) {
  const prefix = (style.prefix.length ? style.prefix : DEFAULT_PREFIX(module)).map((p) => ({ ...p }));
  const lead = style.titleLead;
  let title;
  let tail = []; // [{step, expected}] after the usual set-up steps
  let finalExpected;

  const text = criterion ? normalize(criterion.text) : "";
  const { trigger, observe, subject } = criterion ? splitTrigger(criterion) : { trigger: "", observe: "", subject: "" };
  const observeStep = (s) => (shape(s) ? `Observe that ${lowerFirst(normalize(s))}` : `Observe the behaviour for: ${statement(s)}`);
  const borrowed = [];
  if (similar) {
    const steps = splitLines(similar.steps);
    const expected = splitLines(similar.expectedResult);
    for (let i = Math.min(prefix.length, steps.length); i < steps.length; i++) {
      if (/^observe\b/i.test(steps[i])) break;
      borrowed.push({ step: fixTypos(steps[i]), expected: expected.length === steps.length ? fixTypos(expected[i]) : userCan(fixTypos(steps[i])) });
    }
  }
  const triggerPair = () => {
    if (borrowed.length) return borrowed;
    const t = trigger ? triggerStep(trigger) : null;
    if (!t) return [];
    return [{ step: t.step, expected: t.action ? userCan(t.step) : shape(trigger) || capFirst(statement(trigger)) }];
  };

  if (type === "blindspot") {
    title = `${lead} ${lowerStart(statement(blindSpot.title))}`;
    const steps = blindSpot.steps;
    tail = steps.map((step, i) => ({ step, expected: i === steps.length - 1 ? blindSpot.expected : userCan(step) }));
    finalExpected = blindSpot.expected;
  } else if (type === "negative") {
    title = `${lead} failure or invalid-input handling for: ${subject ? shorten(subject) : lowerFirst(shorten(text))}`;
    tail = [
      ...triggerPair(),
      trigger
        ? { step: `Repeat the flow with the condition not met or with invalid input (${statement(trigger)})`, expected: "Invalid or missing condition should be handled without breaking the flow" }
        : { step: "Try the same feature with invalid input, or without the required condition being met", expected: "Invalid or missing condition should be handled without breaking the flow" },
      { step: "Observe the app behaviour and the message shown", expected: "App should not crash or hang, a clear error message should be shown where applicable and the user data and state should remain unchanged" },
    ];
    tail = tail.filter((p, i, all) => all.findIndex((q) => q.step === p.step) === i);
    finalExpected = tail[tail.length - 1].expected;
  } else {
    const on = type === "dimension" ? ` on ${dimensionValue}` : "";
    title = `${lead} ${subject ? shorten(subject) : lowerFirst(shorten(text))}${on}`;
    if (type === "dimension") {
      if (dimensionName === "device") {
        if (/launch/i.test(prefix[0].step)) {
          prefix[0] = { step: `${prefix[0].step} on ${dimensionValue}`, expected: `${prefix[0].expected} on ${dimensionValue}` };
        } else {
          prefix.unshift({ step: `Launch the app on ${dimensionValue}`, expected: `App should launch successfully on ${dimensionValue}` });
        }
      } else if (DIMENSION_STEPS[dimensionName]) {
        tail.push(DIMENSION_STEPS[dimensionName](dimensionValue));
      }
    }
    tail.push(...triggerPair());
    finalExpected = toShould(observe);
    tail.push({ step: observeStep(observe), expected: finalExpected });
  }

  const all = [...prefix, ...tail];
  return {
    title: title.replace(/\s+/g, " ").trim(),
    steps: all.map((p) => p.step),
    expectedLines: all.map((p) => p.expected || userCan(p.step)),
    finalExpected,
  };
}

module.exports = { learnStyle, styleFor, writeTestCase, splitLines, numbered, toShould, shape, statement, isBehaviour, triggerStep, splitTrigger, fixTypos, DEFAULT_PRECONDITION };
