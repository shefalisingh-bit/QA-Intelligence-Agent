// Minimal, dependency-free .docx reader: the text of a Word document as headings, paragraphs and tables.
// It reuses the zip reader of the .xlsx reader, so it has the same zip-bomb limits (capped part sizes, no ZIP64).
// Images, comments, headers, footers and tracked deletions are ignored; only word/document.xml and the style
// names in word/styles.xml are read.
const { readZipEntries, decodeXml } = require("./xlsxReader");

const MAX_BLOCKS = 50000;

const attr = (tag, name) => {
  const m = tag.match(new RegExp(`${name}="([^"]*)"`));
  return m ? decodeXml(m[1]) : "";
};

// Text of one paragraph or cell: text runs, tabs and line breaks.
function runText(xml) {
  let text = "";
  xml
    .replace(/<w:del\b[\s\S]*?<\/w:del>/g, "")
    .replace(/<w:t\b[^>]*>([\s\S]*?)<\/w:t>|<w:t\b[^>]*\/>|<w:tab\b[^>]*\/>|<w:br\b[^>]*\/>|<w:cr\b[^>]*\/>/g, (m, content) => {
      if (/^<w:tab\b/.test(m)) text += "\t";
      else if (/^<w:(?:br|cr)\b/.test(m)) text += "\n";
      else text += decodeXml(content || "");
      return m;
    });
  return text;
}

function styleNames(stylesXml) {
  const names = {};
  (stylesXml || "").replace(/<w:style\b[^>]*>[\s\S]*?<\/w:style>/g, (block) => {
    const id = attr(block.match(/<w:style\b[^>]*>/)[0], "w:styleId");
    const name = block.match(/<w:name\b[^>]*>/);
    if (id) names[id] = name ? attr(name[0], "w:val").toLowerCase() : id.toLowerCase();
    return block;
  });
  return names;
}

// 0 = document title, 1-9 = heading level, null = not a heading.
function headingLevel(styleId, names, paragraphXml) {
  const name = (names[styleId] || styleId || "").toLowerCase();
  if (name === "title") return 0;
  const m = name.match(/^heading\s*(\d)$/);
  if (m) return Number(m[1]);
  const outline = paragraphXml.match(/<w:outlineLvl\b[^>]*>/);
  if (outline) {
    const level = Number(attr(outline[0], "w:val"));
    if (Number.isFinite(level) && level < 9) return level + 1;
  }
  return null;
}

function paragraphBlock(xml, names) {
  const text = runText(xml).replace(/[ \t\u00a0]+/g, " ").replace(/ *\n */g, "\n").trim();
  const style = xml.match(/<w:pStyle\b[^>]*>/);
  const styleId = style ? attr(style[0], "w:val") : "";
  const level = headingLevel(styleId, names, xml);
  const list = /<w:numPr\b/.test(xml) || /list/i.test(names[styleId] || styleId);
  return { text, level, list };
}

// Returns an ordered list of blocks:
//   { type: "heading", level, text } | { type: "paragraph", text, list } | { type: "table", rows: [[cell text]] }
function readDocxBuffer(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 22 || buffer.readUInt32LE(0) !== 0x04034b50) {
    throw new Error("This is not a Word document (.docx or .doc).");
  }
  const parts = readZipEntries(buffer, (name) => name === "word/document.xml" || name === "word/styles.xml");
  const body = parts["word/document.xml"];
  if (!body) throw new Error("This does not look like a Word document (word/document.xml is missing).");
  const names = styleNames(parts["word/styles.xml"]);

  const blocks = [];
  body.replace(/<w:tbl\b[\s\S]*?<\/w:tbl>|<w:p\b[^>]*?(?:\/>|>[\s\S]*?<\/w:p>)/g, (xml) => {
    if (blocks.length > MAX_BLOCKS) throw new Error("The document has too many paragraphs.");
    if (xml.startsWith("<w:tbl")) {
      const rows = [];
      xml.replace(/<w:tr\b[\s\S]*?<\/w:tr>/g, (tr) => {
        const cells = [];
        tr.replace(/<w:tc\b[\s\S]*?<\/w:tc>/g, (tc) => {
          const paragraphs = [];
          tc.replace(/<w:p\b[^>]*?(?:\/>|>[\s\S]*?<\/w:p>)/g, (p) => {
            const t = paragraphBlock(p, names).text;
            if (t) paragraphs.push(t);
            return p;
          });
          cells.push(paragraphs.join("\n"));
          return tc;
        });
        if (cells.some((c) => c)) rows.push(cells);
        return tr;
      });
      if (rows.length) blocks.push({ type: "table", rows });
      return xml;
    }
    const p = paragraphBlock(xml, names);
    if (!p.text) return xml;
    if (p.level !== null) blocks.push({ type: "heading", level: p.level, text: p.text });
    else blocks.push({ type: "paragraph", text: p.text, list: p.list });
    return xml;
  });
  return blocks;
}

module.exports = { readDocxBuffer };
