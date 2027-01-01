type Source<T> = { content: string; items: T[] };

function words(text: string): string[] {
  return text.normalize('NFKC')
    .replace(/(\p{Lu})(\p{Lu}\p{Ll})/gu, '$1 $2')
    .replace(/([\p{Ll}\p{N}])(\p{Lu})/gu, '$1 $2')
    .toLowerCase().match(/[\p{L}\p{M}\p{N}]+/gu) ?? [];
}

// One insertion, deletion, substitution or adjacent transposition.
function near(a: string, b: string): boolean {
  if (a.length < 4 || Math.abs(a.length - b.length) > 1) return false;
  let i = 0;
  while (i < a.length && a[i] === b[i]) i++;
  if (a.length !== b.length) {
    return a.length > b.length ? a.slice(i + 1) === b.slice(i) : a.slice(i) === b.slice(i + 1);
  }
  return a.slice(i + 1) === b.slice(i + 1)
    || (a[i] === b[i + 1] && a[i + 1] === b[i] && a.slice(i + 2) === b.slice(i + 2));
}

function rank(terms: string[], compact: string, fields: readonly string[]): number {
  const scores = terms.map(() => 0);
  for (const field of fields) {
    const tokens = words(field);
    const joined = tokens.join('');
    if (joined === compact) return 5 * terms.length;
    if (tokens.length > 1) tokens.push(joined);
    for (let i = 0; i < terms.length; i++) {
      const term = terms[i];
      for (const token of tokens) {
        if (scores[i] === 4) break;
        const score = token === term ? 4 : token.startsWith(term) ? 3
          : term.length >= 3 && token.includes(term) ? 2 : near(term, token) ? 1 : 0;
        scores[i] = Math.max(scores[i], score);
      }
    }
  }
  return scores.includes(0) ? 0 : scores.reduce((sum, score) => sum + score, 0);
}

/** In-memory parse cache. Supply a complete snapshot on each update. */
export class SourceIndex<T> {
  private sources = new Map<string, Source<T>>();

  update(files: ReadonlyMap<string, string>, parse: (path: string, content: string) => T[]): void {
    const next = new Map<string, Source<T>>();
    for (const [path, content] of files) {
      const previous = this.sources.get(path);
      next.set(path, previous?.content === content ? previous : { content, items: parse(path, content) });
    }
    this.sources = next;
  }

  private *items(): IterableIterator<T> {
    for (const source of this.sources.values()) yield* source.items;
  }

  values(): T[] {
    return Array.from(this.items());
  }

  search(query: string, fields: (item: T) => readonly string[], limit: number): T[] {
    return searchSources(this.items(), query, fields, limit);
  }
}

/** Match all terms. Keep at most limit results, breaking ties in source order. */
export function searchSources<T>(
  items: Iterable<T>, query: string, fields: (item: T) => readonly string[], limit: number,
): T[] {
  if (!Number.isSafeInteger(limit) || limit < 1) return [];
  const terms = words(query);
  if (!terms.length) return [];
  const compact = terms.join('');
  const best: { item: T; score: number }[] = [];
  for (const item of items) {
    const score = rank(terms, compact, fields(item));
    if (!score || (best.length === limit && score <= best[limit - 1].score)) continue;
    let low = 0;
    let high = best.length;
    while (low < high) {
      const mid = Math.floor((low + high) / 2);
      if (best[mid].score >= score) low = mid + 1;
      else high = mid;
    }
    if (best.length === limit) best.pop();
    best.splice(low, 0, { item, score });
  }
  return best.map(match => match.item);
}

/** Follow incoming edges breadth first. Each map entry lists the key's dependencies. */
export function dependentKeys(key: string, edges: ReadonlyMap<string, readonly string[]>, depth: number): string[] {
  if (!Number.isSafeInteger(depth) || depth < 1) return [];
  const incoming = new Map<string, string[]>();
  for (const [source, targets] of edges) {
    for (const target of targets) {
      const list = incoming.get(target);
      if (list) list.push(source);
      else incoming.set(target, [source]);
    }
  }
  const seen = new Set([key]);
  const queue = [key];
  let start = 0;
  for (let level = 0; level < depth && start < queue.length; level++) {
    const end = queue.length;
    while (start < end) {
      for (const source of incoming.get(queue[start++]) ?? []) {
        if (seen.has(source)) continue;
        seen.add(source);
        queue.push(source);
      }
    }
  }
  return queue.slice(1);
}
