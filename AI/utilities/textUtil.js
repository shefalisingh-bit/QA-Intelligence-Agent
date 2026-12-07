const STOP_WORDS = new Set(
  (
    "a an and are as at be but by for from has have if in into is it its of on or that the their then there " +
    "these this to was were will with when while user users should shall must can able verify ensure check " +
    "system application app"
  ).split(" ")
);

// Light stemmer: enough to match "playing"/"played"/"plays" without an NLP dependency.
function stem(word) {
  if (word.length > 5 && word.endsWith("ing")) return word.slice(0, -3);
  if (word.length > 4 && word.endsWith("ed")) return word.slice(0, -2);
  if (word.length > 4 && word.endsWith("es")) return word.slice(0, -2);
  if (word.length > 3 && word.endsWith("s")) return word.slice(0, -1);
  return word;
}

function tokenize(text) {
  return String(text || "")
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .split(/\s+/)
    .filter((w) => w && w.length > 1 && !STOP_WORDS.has(w))
    .map(stem);
}

function jaccard(tokensA, tokensB) {
  const a = new Set(tokensA);
  const b = new Set(tokensB);
  if (!a.size && !b.size) return 0;
  let inter = 0;
  a.forEach((t) => {
    if (b.has(t)) inter++;
  });
  return inter / (a.size + b.size - inter);
}

function containsAny(text, words) {
  const tokens = new Set(tokenize(text));
  return words.some((w) => tokens.has(stem(String(w).toLowerCase())));
}

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function truncate(text, max) {
  const s = String(text || "");
  return s.length > max ? `${s.slice(0, max - 3)}...` : s;
}

module.exports = { tokenize, stem, jaccard, containsAny, clamp, truncate };
