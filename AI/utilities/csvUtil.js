const fs = require("fs");
const path = require("path");
const { readWorkbook } = require("./xlsxReader");

// Parse CSV text (RFC 4180 style: quoted fields, escaped quotes, CRLF/LF) into a 2D array.
function parseCsv(text) {
  const src = String(text).replace(/^\uFEFF/, "");
  const rows = [];
  let row = [];
  let field = "";
  let inQuotes = false;
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (inQuotes) {
      if (ch === '"') {
        if (src[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ",") {
      row.push(field);
      field = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && src[i + 1] === "\n") i++;
      row.push(field);
      field = "";
      rows.push(row);
      row = [];
    } else {
      field += ch;
    }
  }
  if (field !== "" || row.length) {
    row.push(field);
    rows.push(row);
  }
  return rows.filter((r) => r.some((c) => String(c).trim() !== ""));
}

function normalizeHeader(header) {
  return String(header)
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
}

function rowsToObjects(rows) {
  if (!rows.length) return [];
  const headers = rows[0].map(normalizeHeader);
  return rows.slice(1).map((r) => {
    const obj = {};
    headers.forEach((h, idx) => {
      obj[h] = r[idx] === undefined || r[idx] === null ? "" : String(r[idx]).trim();
    });
    return obj;
  });
}

// Read a .csv or .xlsx file (built-in readers, no dependencies) as an array of objects with
// normalized (lower_snake_case) headers. For workbooks, sheetName defaults to the first sheet.
function readTable(filePath, sheetName) {
  const ext = path.extname(filePath).toLowerCase();
  if (!fs.existsSync(filePath)) {
    throw new Error(`Input file not found: ${filePath}`);
  }
  if (ext === ".csv") {
    return rowsToObjects(parseCsv(fs.readFileSync(filePath, "utf8")));
  }
  if (ext === ".xlsx") {
    const sheets = readWorkbook(filePath);
    const sheet = sheetName ? sheets.find((s) => s.name.trim() === sheetName.trim()) : sheets[0];
    if (!sheet) throw new Error(`Sheet "${sheetName}" not found in ${filePath}.`);
    return rowsToObjects(sheet.rows);
  }
  throw new Error(`Unsupported input file type "${ext}" for ${filePath}. Use .csv or .xlsx (save .xls files as .xlsx).`);
}

// Neutralise spreadsheet formula injection when a CSV is opened in Excel.
function escapeCell(value) {
  if (value === undefined || value === null) return "";
  let text = Array.isArray(value) ? value.join(" | ") : String(value);
  if (typeof value === "string" && /^[=+\-@\t\r]/.test(text)) text = `'${text}`;
  if (/[",\r\n]/.test(text)) text = `"${text.replace(/"/g, '""')}"`;
  return text;
}

function toCsv(rows, columns) {
  const cols = columns || (rows.length ? Object.keys(rows[0]) : []);
  const lines = [cols.join(",")];
  rows.forEach((r) => lines.push(cols.map((c) => escapeCell(r[c])).join(",")));
  return lines.join("\n") + "\n";
}

function writeCsv(filePath, rows, columns) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, toCsv(rows, columns), "utf8");
}

// Parse CSV text into objects with normalized (lower_snake_case) headers.
function csvTextToObjects(text) {
  return rowsToObjects(parseCsv(text));
}

module.exports = { parseCsv, csvTextToObjects, rowsToObjects, readTable, toCsv, writeCsv, normalizeHeader };
