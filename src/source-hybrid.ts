import { words } from './source-index.js';

/** Format retrieval inputs before embedding. Keep the original text for lexical ranking. */
export function retrievalText(model: string): {
  query: (text: string) => string;
  document: (title: string, body: string) => string;
} {
  if (/^embeddinggemma(?::[^:]+)?$/i.test(model)) {
    return {
      query: text => 'task: search result | query: ' + text,
      document: (title, body) => 'title: ' + (title || 'none') + ' | text: ' + body,
    };
  }
  return { query: text => text, document: (title, body) => [title, body].filter(Boolean).join('\n') };
}

function lexical(query: string[]) {
  const phrase = ' ' + query.join(' ') + ' ';
  const compact = query.join('');
  const terms = new Set(query.filter(term => term.length >= 2));
  return (fields: readonly string[]) => {
    if (!query.length) return 0;
    const found = new Set<string>();
    let bonus = 0;
    for (const [index, text] of fields.entries()) {
      const tokens = words(text);
      if (!tokens.length) continue;
      // An exact identifier outranks even a perfect cosine match on a different name.
      if (tokens.join('') === compact) {
        if (index === 0) return 4;
        bonus = Math.max(bonus, 1.8);
      }
      if (query.length > 1 && (' ' + tokens.join(' ') + ' ').includes(phrase)) {
        bonus = Math.max(bonus, index === 0 ? 1.5 : 1);
      }
      for (const token of tokens) if (terms.has(token)) found.add(token);
    }
    return Math.max(bonus, terms.size ? 0.5 * (found.size / terms.size) ** 2 : 0);
  };
}

/** Blend cosine scores with lexical evidence. Supply the component name first, then labels and context. */
export function rankHybrid<T>(
  hits: readonly { item: T; score: number }[], query: string, fields: (item: T) => readonly string[], limit: number,
): Array<{ item: T; score: number; rankScore: number }> {
  if (!Number.isSafeInteger(limit) || limit < 1) return [];
  const boost = lexical(words(query));
  return hits.map(({ item, score }) => {
    if (!Number.isFinite(score) || Math.abs(score) > 1) throw new RangeError('Expected a cosine similarity from -1 to 1.');
    return { item, score, rankScore: score + boost(fields(item)) };
  }).sort((a, b) => b.rankScore - a.rankScore).slice(0, limit);
}
