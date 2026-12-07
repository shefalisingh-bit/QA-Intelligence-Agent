// Compares two versions of a requirement's acceptance criteria: what is unchanged, reworded, added or removed.
// Pure functions, no I/O. Words (not stemmed tokens) are compared so that a changed number such as "3 seconds" -> "5 seconds" shows up.

const MIN_MATCH = 0.4; // below this similarity a criterion counts as removed and another as added
const SAME_AREA_BONUS = 0.05;

const words = (text) => String(text || "").toLowerCase().match(/[a-z0-9]+(?:['\u2019][a-z]+)?/g) || [];
const normalized = (text) => words(text).join(" ");

function similarity(a, b) {
  const setA = new Set(words(a));
  const setB = new Set(words(b));
  if (!setA.size || !setB.size) return 0;
  let shared = 0;
  setA.forEach((w) => {
    if (setB.has(w)) shared++;
  });
  return shared / (setA.size + setB.size - shared);
}

// Words that left and words that arrived, in reading order, without repeats.
function changedWords(oldText, newText) {
  const oldWords = words(oldText);
  const newWords = words(newText);
  const inNew = new Set(newWords);
  const inOld = new Set(oldWords);
  const unique = (list) => [...new Set(list)];
  return { removedWords: unique(oldWords.filter((w) => !inNew.has(w))), addedWords: unique(newWords.filter((w) => !inOld.has(w))) };
}

// oldList and newList hold { id, text, area }. Result entries are in the order of the new version, removed ones last.
function diffCriteria(oldList, newList) {
  const oldMatched = new Map(); // old index -> new index
  const newMatched = new Map();

  newList.forEach((n, j) => {
    const i = oldList.findIndex((o, idx) => !oldMatched.has(idx) && normalized(o.text) === normalized(n.text));
    if (i >= 0) {
      oldMatched.set(i, j);
      newMatched.set(j, { old: i, similarity: 1 });
    }
  });

  const candidates = [];
  oldList.forEach((o, i) => {
    if (oldMatched.has(i)) return;
    newList.forEach((n, j) => {
      if (newMatched.has(j)) return;
      const score = similarity(o.text, n.text) + ((o.area || "") === (n.area || "") ? SAME_AREA_BONUS : 0);
      if (score >= MIN_MATCH) candidates.push({ i, j, score });
    });
  });
  candidates.sort((a, b) => b.score - a.score);
  candidates.forEach(({ i, j, score }) => {
    if (oldMatched.has(i) || newMatched.has(j)) return;
    oldMatched.set(i, j);
    newMatched.set(j, { old: i, similarity: Math.min(1, score) });
  });

  const changes = newList.map((n, j) => {
    const match = newMatched.get(j);
    if (!match) return { kind: "added", area: n.area || "", old: null, new: n, similarity: 0, removedWords: [], addedWords: [] };
    const o = oldList[match.old];
    const unchanged = normalized(o.text) === normalized(n.text);
    return { kind: unchanged ? "unchanged" : "modified", area: n.area || o.area || "", old: o, new: n, similarity: Math.round(match.similarity * 100) / 100, ...(unchanged ? { removedWords: [], addedWords: [] } : changedWords(o.text, n.text)) };
  });
  oldList.forEach((o, i) => {
    if (!oldMatched.has(i)) changes.push({ kind: "removed", area: o.area || "", old: o, new: null, similarity: 0, removedWords: [], addedWords: [] });
  });
  return changes;
}

module.exports = { diffCriteria, changedWords, similarity, MIN_MATCH };
