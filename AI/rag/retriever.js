const { tokenize } = require("../utilities/textUtil");

// Small local BM25 index. Runs offline, so client data never leaves the machine for retrieval.
class Bm25Index {
  constructor(docs, { k1 = 1.4, b = 0.75 } = {}) {
    this.k1 = k1;
    this.b = b;
    this.docs = docs.map((doc) => {
      const tokens = tokenize(doc.text);
      const tf = new Map();
      tokens.forEach((t) => tf.set(t, (tf.get(t) || 0) + 1));
      return { ...doc, tokens, tf, length: tokens.length };
    });
    this.avgLength = this.docs.reduce((sum, d) => sum + d.length, 0) / (this.docs.length || 1) || 1;
    this.df = new Map();
    this.docs.forEach((d) => {
      new Set(d.tokens).forEach((t) => this.df.set(t, (this.df.get(t) || 0) + 1));
    });
  }

  idf(term) {
    const n = this.docs.length;
    const df = this.df.get(term) || 0;
    return Math.log(1 + (n - df + 0.5) / (df + 0.5));
  }

  // Returns the best matches. "coverage" is the idf-weighted share of the query terms found in
  // the document (0..1), which is easier to threshold than a raw BM25 score.
  search(query, limit = 5, filter) {
    const terms = [...new Set(tokenize(query))];
    if (!terms.length) return [];
    const totalIdf = terms.reduce((sum, t) => sum + this.idf(t), 0) || 1;
    const results = [];
    this.docs.forEach((doc) => {
      if (filter && !filter(doc)) return;
      let score = 0;
      let matchedIdf = 0;
      terms.forEach((t) => {
        const f = doc.tf.get(t) || 0;
        if (!f) return;
        const idf = this.idf(t);
        matchedIdf += idf;
        score += (idf * (f * (this.k1 + 1))) / (f + this.k1 * (1 - this.b + (this.b * doc.length) / this.avgLength));
      });
      if (score > 0) results.push({ doc, score, coverage: matchedIdf / totalIdf });
    });
    return results.sort((a, b) => b.score - a.score).slice(0, limit);
  }
}

module.exports = { Bm25Index };
