// Minimal, dependency-free .xlsx reader (values only) built on Node's zlib.
// Supports shared/inline strings, numbers, booleans and multiple sheets. Formulas are read as their cached
// value. It deliberately ignores styles, so dates arrive as Excel serial numbers.
// Safety: uncompressed sizes are capped (zip-bomb protection) and ZIP64 archives are rejected.
const zlib = require("zlib");
const fs = require("fs");

const MAX_ENTRY_BYTES = 50 * 1024 * 1024;
const MAX_CELLS = 2000000;

function readZipEntries(buffer, wanted) {
  const EOCD_SIGNATURE = 0x06054b50;
  let eocd = -1;
  for (let i = buffer.length - 22; i >= Math.max(0, buffer.length - 65557); i--) {
    if (buffer.readUInt32LE(i) === EOCD_SIGNATURE) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error("This is not a valid .xlsx file (zip directory not found).");
  const total = buffer.readUInt16LE(eocd + 10);
  let offset = buffer.readUInt32LE(eocd + 16);
  if (total === 0xffff || offset === 0xffffffff) throw new Error("ZIP64 workbooks are not supported.");

  const entries = {};
  for (let n = 0; n < total; n++) {
    if (buffer.readUInt32LE(offset) !== 0x02014b50) throw new Error("The .xlsx file is corrupt.");
    const method = buffer.readUInt16LE(offset + 10);
    const compressedSize = buffer.readUInt32LE(offset + 20);
    const uncompressedSize = buffer.readUInt32LE(offset + 24);
    const nameLength = buffer.readUInt16LE(offset + 28);
    const extraLength = buffer.readUInt16LE(offset + 30);
    const commentLength = buffer.readUInt16LE(offset + 32);
    const localOffset = buffer.readUInt32LE(offset + 42);
    const name = buffer.toString("utf8", offset + 46, offset + 46 + nameLength);
    offset += 46 + nameLength + extraLength + commentLength;

    if (!wanted(name)) continue;
    if (uncompressedSize > MAX_ENTRY_BYTES) throw new Error(`Workbook part ${name} is too large.`);
    const localNameLength = buffer.readUInt16LE(localOffset + 26);
    const localExtraLength = buffer.readUInt16LE(localOffset + 28);
    const start = localOffset + 30 + localNameLength + localExtraLength;
    const data = buffer.subarray(start, start + compressedSize);
    entries[name] =
      method === 0
        ? data.toString("utf8")
        : method === 8
        ? zlib.inflateRawSync(data, { maxOutputLength: MAX_ENTRY_BYTES }).toString("utf8")
        : (() => {
            throw new Error(`Unsupported compression method in ${name}.`);
          })();
  }
  return entries;
}

function decodeXml(text) {
  return text
    .replace(/&#x([0-9a-fA-F]+);/g, (m, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (m, d) => String.fromCodePoint(parseInt(d, 10)))
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

function attributes(tag) {
  const out = {};
  tag.replace(/([\w:.-]+)\s*=\s*"([^"]*)"/g, (m, k, v) => {
    out[k] = decodeXml(v);
    return m;
  });
  return out;
}

// Concatenate the text runs of a <si> / <is> element, skipping phonetic hints.
function richText(xml) {
  const cleaned = xml.replace(/<rPh\b[\s\S]*?<\/rPh>/g, "");
  let text = "";
  cleaned.replace(/<t\b[^>]*>([\s\S]*?)<\/t>|<t\b[^>]*\/>/g, (m, content) => {
    text += decodeXml(content || "");
    return m;
  });
  return text;
}

function columnIndex(ref) {
  const letters = ref.match(/^[A-Z]+/)[0];
  let n = 0;
  for (const ch of letters) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
}

function parseSheet(xml, sharedStrings) {
  const rows = [];
  let cellCount = 0;
  xml.replace(/<row\b([^>]*?)(?:\/>|>([\s\S]*?)<\/row>)/g, (m, rowAttrs, body) => {
    if (!body) return m;
    const rowNumber = Number(attributes(rowAttrs).r);
    const cells = [];
    body.replace(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g, (cm, cellAttrs, cellBody) => {
      if (!cellBody) return cm;
      if (++cellCount > MAX_CELLS) throw new Error("The worksheet has too many cells.");
      const a = attributes(cellAttrs);
      if (!a.r) return cm;
      let value = "";
      if (a.t === "inlineStr") {
        value = richText(cellBody);
      } else {
        const v = cellBody.match(/<v\b[^>]*>([\s\S]*?)<\/v>/);
        if (v) {
          const raw = decodeXml(v[1]);
          if (a.t === "s") value = sharedStrings[Number(raw)] || "";
          else if (a.t === "b") value = raw === "1" ? "TRUE" : "FALSE";
          else value = raw;
        }
      }
      if (value !== "") cells[columnIndex(a.r)] = value;
      return cm;
    });
    if (cells.some((c) => c !== undefined)) rows[(rowNumber || rows.length + 1) - 1] = Array.from(cells, (c) => (c === undefined ? "" : c));
    return m;
  });
  return Array.from(rows, (r) => r || []).filter((r) => r.some((c) => String(c).trim() !== ""));
}

// Returns [{ name, rows }] where rows is a 2D array (first non-empty row is usually the header).
function readWorkbookBuffer(buffer) {
  const parts = readZipEntries(buffer, (name) => /^xl\/(workbook\.xml|_rels\/workbook\.xml\.rels|sharedStrings\.xml|worksheets\/[^/]+\.xml)$/.test(name));
  if (!parts["xl/workbook.xml"]) throw new Error("This does not look like an Excel workbook.");

  const sharedStrings = [];
  if (parts["xl/sharedStrings.xml"]) {
    parts["xl/sharedStrings.xml"].replace(/<si\b[^>]*>([\s\S]*?)<\/si>|<si\b[^>]*\/>/g, (m, body) => {
      sharedStrings.push(richText(body || ""));
      return m;
    });
  }

  const targets = {};
  (parts["xl/_rels/workbook.xml.rels"] || "").replace(/<Relationship\b[^>]*\/?>/g, (tag) => {
    const a = attributes(tag);
    if (a.Id && a.Target) targets[a.Id] = a.Target.replace(/^\/?(xl\/)?/, "");
    return tag;
  });

  const sheets = [];
  parts["xl/workbook.xml"].replace(/<sheet\b[^>]*\/?>/g, (tag) => {
    const a = attributes(tag);
    const target = targets[a["r:id"]];
    const xml = target && parts[`xl/${target}`];
    if (a.name && xml) sheets.push({ name: a.name, rows: parseSheet(xml, sharedStrings) });
    return tag;
  });
  if (!sheets.length) throw new Error("No readable worksheets were found in this workbook.");
  return sheets;
}

function readWorkbook(filePath) {
  return readWorkbookBuffer(fs.readFileSync(filePath));
}

// readZipEntries and decodeXml are shared with the .docx reader so both keep the same zip safety limits.
module.exports = { readWorkbook, readWorkbookBuffer, readZipEntries, decodeXml };
