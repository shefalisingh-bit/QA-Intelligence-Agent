// Turns Word (.docx and legacy .doc) documents into user story rows (the Requirements table columns).
// One document is one story. A document that holds several "As a ... I want ..." stories is split into several.
// Understands labelled lines or two-column tables ("User Story ID: ...", "Title: ...", "Priority: ...",
// "Platform: ...", "Module: ..."), numbered criteria ("AC-01: Name" followed by its text) and bulleted criteria
// under an "Acceptance Criteria" heading. Anything it cannot find is left empty for the user to fill in.
const { readDocxBuffer } = require("./docxReader");
const { readDocBuffer, isOleFile } = require("./docReader");

const MAX_FIELD = 32767;
const STORY_START = /^as\s+an?\b/i;
const WANT = /\bi\s+(?:want|need|would\s+like|wish)\b/i;
const STORY_CONTINUES = /^(?:i\s+(?:want|need|would\s+like|wish)|so\s+that|and\s+i)\b/i;
const AC_MARKER = /^(?:acceptance\s+criteri(?:a|on)\b|ac\s*:)\s*:?\s*(.*)$/i;
const AC_ITEM = /^ac[\s_-]?(\d+)\s*[:.)\-\u2013]\s*(.*)$/i;
const STOP = /^(?:notes?|assumptions?|dependencies|out\s+of\s+scope|open\s+questions?|references?|attachments?)\s*(?:[:\-\u2013]|$)/i;
const SEP = "\\s*[:\\-\\u2013]\\s*";
const LABELS = [
  ["id", new RegExp(`^(?:user\\s+story\\s+id|story\\s+id|req(?:uirement)?\\s*id|ticket(?:\\s+id)?|jira(?:\\s+(?:id|key))?|key)${SEP}(.+)$`, "i")],
  ["priority", new RegExp(`^priority${SEP}(.+)$`, "i")],
  ["platform", new RegExp(`^(?:platforms?|devices?)${SEP}(.+)$`, "i")],
  ["module", new RegExp(`^(?:module|feature|component|area)${SEP}(.+)$`, "i")],
  ["title", new RegExp(`^(?:story\\s+)?title${SEP}(.+)$`, "i")],
  ["name", new RegExp(`^user\\s+story${SEP}(\\S.*)$`, "i")],
];

const words = (text) => text.split(/\s+/).filter(Boolean).length;
const oneLine = (text) => text.replace(/\s+/g, " ").replace(/;/g, ",").trim();

function labelOf(text) {
  const line = text.replace(/\s+/g, " ").trim();
  for (const [key, pattern] of LABELS) {
    const m = line.match(pattern);
    if (!m) continue;
    // "User Story: As a viewer, I want ..." is the story itself, not a name.
    if (key === "name" && STORY_START.test(m[1])) return null;
    return [key, m[1].trim()];
  }
  return null;
}

// Tables become lines so one code path handles both: "AC-01 | text" rows and "Priority | P1" rows.
function toParagraphs(blocks) {
  const out = [];
  blocks.forEach((b) => {
    if (b.type === "heading") out.push({ text: b.text, list: false, heading: b.level });
    else if (b.type === "paragraph") out.push({ text: b.text, list: b.list, heading: 0 });
    else {
      b.rows.forEach((cells) => {
        const filled = cells.map((c) => c.trim()).filter(Boolean);
        if (!filled.length) return;
        const [first, ...rest] = filled;
        const text = rest.length && (AC_ITEM.test(`${first}:`) || labelOf(`${first}: ${rest.join(" ")}`)) ? `${first}: ${rest.join(" ")}` : filled.join(" ");
        out.push({ text, list: false, heading: 0 });
      });
    }
  });
  return out;
}

const startsStory = (paras, i) => {
  const p = paras[i];
  if (p.list || p.heading || !STORY_START.test(p.text)) return false;
  return WANT.test(p.text) || Boolean(paras[i + 1] && /^i\s+(?:want|need|would\s+like|wish)\b/i.test(paras[i + 1].text));
};

// Cut the document at each extra story, taking the heading or label lines just above it along.
function splitStories(paras) {
  const anchors = paras.map((p, i) => (startsStory(paras, i) ? i : -1)).filter((i) => i >= 0);
  if (anchors.length < 2) return [paras];
  const starts = [0];
  anchors.slice(1).forEach((anchor, k) => {
    const previous = anchors[k];
    let start = anchor;
    while (start - 1 > previous + 1 && (paras[start - 1].heading || labelOf(paras[start - 1].text))) start--;
    starts.push(start);
  });
  return starts.map((s, k) => paras.slice(s, k + 1 < starts.length ? starts[k + 1] : paras.length));
}

function criteriaFrom(post) {
  const numbered = post.some((p) => AC_ITEM.test(p.text));
  const items = [];
  let current = null;
  for (const p of post) {
    const t = p.text;
    if (STOP.test(t)) break;
    const m = t.match(AC_ITEM);
    if (m) {
      current = { name: m[2], parts: [] };
      items.push(current);
    } else if (numbered) {
      if (current) current.parts.push(t);
    } else if (p.list || (!/:$/.test(t) && words(t) >= 5)) {
      items.push({ name: t, parts: [] });
    }
  }
  return items.map((i) => oneLine(i.parts.length ? i.parts.join(" ") : i.name)).filter(Boolean);
}

function parseSegment(paras, fallbackName) {
  const fields = {};
  const pre = [];
  const post = [];
  let inCriteria = false;
  paras.forEach((p) => {
    if (!inCriteria) {
      const marker = !p.list && p.text.match(AC_MARKER);
      if (marker) {
        inCriteria = true;
        if (marker[1]) post.push({ text: marker[1], list: false, heading: 0 });
        return;
      }
      const label = !p.list && !p.heading && labelOf(p.text);
      if (label) {
        if (!fields[label[0]]) fields[label[0]] = label[1];
        return;
      }
      pre.push(p);
    } else {
      post.push(p);
    }
  });

  const heading = pre.find((p) => p.heading && p.heading <= 2);
  const first = pre.findIndex((p, i) => startsStory(pre, i));
  let story = "";
  if (first >= 0) {
    story = pre[first].text;
    for (let i = first + 1; i < pre.length && STORY_CONTINUES.test(pre[i].text); i++) story += ` ${pre[i].text}`;
  }
  const title = fields.title || (heading && heading.text) || "";
  const description = [title && title !== story ? title : "", story || (title ? "" : pre.slice(0, 3).map((p) => p.text).join("\n"))].filter(Boolean).join("\n");
  const criteria = criteriaFrom(post);
  if (!description && !criteria.length) return null;

  const module = fields.module || fields.name || (heading && heading.text) || fallbackName;
  return {
    req_id: /^[A-Za-z][\w.-]{1,39}$/.test(fields.id || "") ? fields.id : "",
    module: module.slice(0, 100),
    description: description.slice(0, MAX_FIELD),
    priority: fields.priority || "",
    platform: (fields.platform || "").slice(0, 100),
    acceptance_criteria: criteria.join("\n").slice(0, MAX_FIELD),
  };
}

const nameFromFile = (fileName) => String(fileName || "").replace(/\.docx?$/i, "").replace(/[_]+/g, " ").replace(/\s+/g, " ").trim() || "General";

// Returns the stories found in one Word file (.docx, or a legacy .doc) as Requirements rows (the id may be blank when the file has none).
function storiesFromDocx(buffer, fileName) {
  const paras = toParagraphs(isOleFile(buffer) ? readDocBuffer(buffer) : readDocxBuffer(buffer));
  if (!paras.length) throw new Error("The document has no text.");
  const seen = new Set();
  const rows = splitStories(paras)
    .map((segment) => parseSegment(segment, nameFromFile(fileName)))
    .filter(Boolean)
    .map((row) => {
      if (row.req_id && seen.has(row.req_id.toLowerCase())) row.req_id = "";
      if (row.req_id) seen.add(row.req_id.toLowerCase());
      return row;
    });
  if (!rows.length) throw new Error("No user story or acceptance criteria were found in this document.");
  return rows;
}

module.exports = { storiesFromDocx };
