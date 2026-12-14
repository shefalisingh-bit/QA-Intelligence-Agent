// Minimal, dependency-free reader for legacy Word 97-2003 (.doc) files: the text of the document as paragraphs and tables.
// A .doc is an OLE compound file (not a zip). The text lives in the "WordDocument" stream, in pieces described by
// the piece table in the "0Table"/"1Table" stream. Everything runs in memory and nothing is executed or converted
// by another program, so the file never leaves this process. Only the main body text is read: headers, footers,
// footnotes, comments, pictures and text boxes are ignored, and style names (headings) are not available.
const MAX_STREAM = 50 * 1024 * 1024;
const MAX_BLOCKS = 50000;
const FREE = 0xfffffffe; // end of chain; 0xFFFFFFFF is "free"
const OLE_MAGIC = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);

const isOleFile = (buffer) => Buffer.isBuffer(buffer) && buffer.length >= 512 && buffer.subarray(0, 8).equals(OLE_MAGIC);

// ---------- OLE compound file ----------
function readStreams(buffer) {
  const shift = buffer.readUInt16LE(0x1e);
  const miniShift = buffer.readUInt16LE(0x20);
  if ((shift !== 9 && shift !== 12) || miniShift !== 6) throw new Error("This Word file uses an unsupported layout.");
  const sectorSize = 1 << shift;
  const miniSize = 1 << miniShift;
  const sectorCount = Math.floor(buffer.length / sectorSize);
  const sector = (n) => {
    if (n >= sectorCount) throw new Error("This Word file is damaged (sector out of range).");
    const start = (n + 1) * sectorSize;
    if (start + sectorSize > buffer.length) throw new Error("This Word file is damaged (it ends early).");
    return buffer.subarray(start, start + sectorSize);
  };

  // FAT: the sector chain table. Its sectors are listed in the header (109) and then in DIFAT sectors.
  const fatSectors = [];
  for (let i = 0; i < 109; i++) {
    const n = buffer.readUInt32LE(0x4c + i * 4);
    if (n < FREE) fatSectors.push(n);
  }
  let difat = buffer.readUInt32LE(0x44);
  for (let guard = 0; difat < FREE && guard < 4096; guard++) {
    const data = sector(difat);
    for (let i = 0; i < sectorSize / 4 - 1; i++) {
      const n = data.readUInt32LE(i * 4);
      if (n < FREE) fatSectors.push(n);
    }
    difat = data.readUInt32LE(sectorSize - 4);
  }
  const fat = [];
  fatSectors.forEach((n) => {
    const data = sector(n);
    for (let i = 0; i < sectorSize / 4; i++) fat.push(data.readUInt32LE(i * 4));
  });

  const chain = (first, limit) => {
    const parts = [];
    let total = 0;
    for (let n = first, guard = 0; n < FREE; n = fat[n], guard++) {
      if (guard > fat.length || n === undefined) throw new Error("This Word file is damaged (bad sector chain).");
      total += sectorSize;
      if (total > limit) throw new Error("This Word file is too large to read.");
      parts.push(sector(n));
    }
    return Buffer.concat(parts);
  };

  // Directory: 128-byte entries naming each stream.
  const directory = chain(buffer.readUInt32LE(0x30), MAX_STREAM);
  const entries = [];
  for (let off = 0; off + 128 <= directory.length; off += 128) {
    const nameLength = directory.readUInt16LE(off + 64);
    const type = directory[off + 66];
    if (!type || nameLength < 2 || nameLength > 64) continue;
    entries.push({ name: directory.toString("utf16le", off, off + nameLength - 2), type, start: directory.readUInt32LE(off + 116), size: directory.readUInt32LE(off + 120) });
  }
  const root = entries.find((e) => e.type === 5);
  if (!root) throw new Error("This Word file is damaged (no root entry).");

  // Mini streams (under 4 KB) are stored inside the root entry's own stream.
  let miniFat = null;
  let miniData = null;
  const loadMini = () => {
    if (miniFat) return;
    const table = chain(buffer.readUInt32LE(0x3c), MAX_STREAM);
    miniFat = [];
    for (let i = 0; i + 4 <= table.length; i += 4) miniFat.push(table.readUInt32LE(i));
    miniData = chain(root.start, MAX_STREAM);
  };

  const cutoff = buffer.readUInt32LE(0x38) || 4096;
  return (name) => {
    const entry = entries.find((e) => e.type === 2 && e.name === name);
    if (!entry) return null;
    if (entry.size > MAX_STREAM) throw new Error("This Word file is too large to read.");
    if (entry.size >= cutoff) return chain(entry.start, MAX_STREAM).subarray(0, entry.size);
    loadMini();
    const parts = [];
    for (let n = entry.start, guard = 0; n < FREE; n = miniFat[n], guard++) {
      if (guard > miniFat.length || n === undefined) throw new Error("This Word file is damaged (bad mini sector chain).");
      const start = n * miniSize;
      if (start + miniSize > miniData.length) throw new Error("This Word file is damaged (mini stream ends early).");
      parts.push(miniData.subarray(start, start + miniSize));
    }
    return Buffer.concat(parts).subarray(0, entry.size);
  };
}

// ---------- Word text ----------
let cp1252;
function decodeLatin(bytes) {
  if (cp1252 === undefined) {
    try {
      cp1252 = new TextDecoder("windows-1252");
    } catch (error) {
      cp1252 = null;
    }
  }
  return cp1252 ? cp1252.decode(bytes) : bytes.toString("latin1");
}

// The piece table (CLX) says where each run of characters is stored and whether it is 8-bit or UTF-16.
function mainText(word, table) {
  if (word.length < 0x1aa) throw new Error("This is not a readable Word document.");
  const ccpText = word.readInt32LE(0x4c);
  const fcClx = word.readUInt32LE(0x1a2);
  const lcbClx = word.readUInt32LE(0x1a6);
  if (ccpText < 0 || ccpText > 20 * 1024 * 1024) throw new Error("This Word file is damaged (bad text length).");
  if (!ccpText) return "";
  if (!lcbClx || fcClx + lcbClx > table.length) throw new Error("This Word file is damaged (no text table).");
  const clx = table.subarray(fcClx, fcClx + lcbClx);
  let pos = 0;
  while (pos < clx.length && clx[pos] === 0x01) pos += 3 + clx.readUInt16LE(pos + 1); // skip formatting data
  if (clx[pos] !== 0x02) throw new Error("This Word file is damaged (no piece table).");
  const plcLength = clx.readUInt32LE(pos + 1);
  const plc = clx.subarray(pos + 5, pos + 5 + plcLength);
  const pieces = Math.floor((plc.length - 4) / 12);
  let text = "";
  for (let i = 0; i < pieces; i++) {
    const from = plc.readUInt32LE(i * 4);
    const to = Math.min(plc.readUInt32LE((i + 1) * 4), ccpText);
    if (to <= from) continue;
    const fcRaw = plc.readUInt32LE((pieces + 1) * 4 + i * 8 + 2);
    const compressed = (fcRaw & 0x40000000) !== 0;
    const fc = fcRaw & 0x3fffffff;
    const count = to - from;
    const start = compressed ? fc / 2 : fc;
    const end = start + (compressed ? count : count * 2);
    if (end > word.length) throw new Error("This Word file is damaged (text runs past the end).");
    text += compressed ? decodeLatin(word.subarray(start, end)) : word.toString("utf16le", start, end);
  }
  return text;
}

// Field codes (hyperlinks, page numbers) sit between \x13 and \x14; only the shown result between \x14 and \x15 is text.
function stripFields(text) {
  if (!text.includes("\x13")) return text;
  let out = "";
  const stack = [];
  for (const ch of text) {
    if (ch === "\x13") stack.push({ result: false });
    else if (ch === "\x14") {
      if (stack.length) stack[stack.length - 1].result = true;
    } else if (ch === "\x15") stack.pop();
    else if (!stack.length || stack[stack.length - 1].result) out += ch;
  }
  return out;
}

const clean = (text) =>
  text
    .replace(/\x0b/g, "\n")
    .replace(/\x1e/g, "-")
    .replace(/[\x00-\x06\x08\x0c\x0e-\x1f]/g, "")
    .replace(/[ \t\u00a0]+/g, " ")
    .replace(/ *\n */g, "\n")
    .trim();

// Returns the same block list as the .docx reader (without headings or list flags):
//   { type: "paragraph", text, list: false } | { type: "table", rows: [[cell text]] }
function readDocBuffer(buffer) {
  if (!isOleFile(buffer)) throw new Error("This is not a Word .doc file.");
  const stream = readStreams(buffer);
  const word = stream("WordDocument");
  if (!word || word.length < 0x1aa || word.readUInt16LE(0) !== 0xa5ec) throw new Error("This does not look like a Word document (no WordDocument stream).");
  const flags = word.readUInt16LE(0x0a);
  if (flags & 0x0100) throw new Error("This Word file is password protected. Remove the password and try again.");
  if (word.readUInt16LE(2) < 0xc1) throw new Error("This Word file is older than Word 97. Open it in Word and save it as .docx.");
  const table = stream(flags & 0x0200 ? "1Table" : "0Table");
  if (!table) throw new Error("This Word file is damaged (no table stream).");

  const text = stripFields(mainText(word, table));
  const blocks = [];
  const push = (block) => {
    if (blocks.length > MAX_BLOCKS) throw new Error("The document has too many paragraphs.");
    blocks.push(block);
  };
  const addParagraphs = (chunk) => {
    chunk.split(/[\r\f]/).forEach((line) => {
      const t = clean(line);
      if (t) push({ type: "paragraph", text: t, list: false });
    });
  };

  // Cell and row ends are \x07. A cell ends with one, and the row ends with a second one right after the last cell.
  let rows = [];
  let cells = [];
  const flushTable = () => {
    if (rows.length) push({ type: "table", rows });
    rows = [];
  };
  let i = 0;
  while (i < text.length) {
    const bell = text.indexOf("\x07", i);
    if (bell < 0) {
      flushTable();
      addParagraphs(text.slice(i));
      break;
    }
    const piece = text.slice(i, bell);
    i = bell + 1;
    if (!piece && cells.length) {
      // Row end.
      if (cells.some((c) => c)) rows.push(cells);
      cells = [];
      continue;
    }
    // Paragraphs before the first cell of a row are taken as text outside the table (the end of the previous table is
    // not marked, so this also closes it). A first cell that itself holds several paragraphs keeps only its last one.
    let content = piece;
    if (!cells.length) {
      const cut = Math.max(piece.lastIndexOf("\r"), piece.lastIndexOf("\f"));
      if (cut >= 0) {
        flushTable();
        addParagraphs(piece.slice(0, cut + 1));
        content = piece.slice(cut + 1);
      }
    }
    cells.push(
      content
        .split(/[\r\f]/)
        .map(clean)
        .filter(Boolean)
        .join("\n")
    );
  }
  flushTable();
  return blocks;
}

module.exports = { readDocBuffer, isOleFile };
