import { createHash } from 'node:crypto';
import { readSnapshot, writeSnapshot } from './source-snapshot.js';

type Source<T> = { hash: string; items: T[] };
type Decoder<T> = (item: unknown, path: string) => T;
export type SourceSnapshot<T> = {
  format: 1;
  version: string;
  files: Array<Source<T> & { path: string }>;
};

export function words(text: string): string[] {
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
  private staged = new Map<string, Source<T>>();

  snapshot(version: string): SourceSnapshot<T> {
    return { format: 1, version, files: Array.from(this.sources, ([path, { hash, items }]) =>
      ({ path, hash, items: [...items] })) };
  }

  /** Stage decoded items. Only update can make them visible after checking the current contents. */
  restore(data: unknown, version: string, decode: Decoder<T>): void {
    this.sources.clear();
    this.staged.clear();
    const snapshot = data as Partial<SourceSnapshot<unknown>> | null;
    if (snapshot?.format !== 1 || snapshot.version !== version || !Array.isArray(snapshot.files)) return;
    const seen = new Set<string>();
    for (const file of snapshot.files) {
      if (!file || typeof file.path !== 'string') continue;
      if (seen.has(file.path)) {
        this.staged.delete(file.path);
        continue;
      }
      seen.add(file.path);
      if (typeof file.hash !== 'string' || !/^[a-f0-9]{64}$/.test(file.hash) || !Array.isArray(file.items)) continue;
      try {
        const items = Array.from(file.items, item => decode(item, file.path));
        this.staged.set(file.path, { hash: file.hash, items });
      } catch {
        // A rejected item invalidates this entire file.
      }
    }
  }

  async load(file: string, version: string, decode: Decoder<T>): Promise<void> {
    this.restore(await readSnapshot(file), version, decode);
  }

  async save(file: string, version: string): Promise<void> {
    await writeSnapshot(file, this.snapshot(version));
  }

  update(files: ReadonlyMap<string, string>, parse: (path: string, content: string) => T[]): void {
    const next = new Map<string, Source<T>>();
    for (const [path, content] of files) {
      const hash = createHash('sha256').update(content, 'utf16le').digest('hex');
      const previous = this.sources.get(path) ?? this.staged.get(path);
      next.set(path, previous?.hash === hash ? previous : { hash, items: parse(path, content) });
    }
    this.sources = next;
    this.staged.clear();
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

/** Iterative Kosaraju traversal. Includes isolated keys and dependency-only nodes. */
export function stronglyConnectedComponents(edges: ReadonlyMap<string, readonly string[]>): string[][] {
  const incoming = new Map<string, string[]>();
  for (const [key, targets] of edges) {
    if (!incoming.has(key)) incoming.set(key, []);
    for (const target of targets) {
      const list = incoming.get(target);
      if (list) list.push(key);
      else incoming.set(target, [key]);
    }
  }
  const seen = new Set<string>();
  const finished: string[] = [];
  for (const root of incoming.keys()) {
    if (seen.has(root)) continue;
    const stack = [{ key: root, next: 0 }];
    seen.add(root);
    while (stack.length) {
      const frame = stack[stack.length - 1];
      const targets = edges.get(frame.key);
      if (!targets || frame.next === targets.length) {
        finished.push(frame.key);
        stack.pop();
        continue;
      }
      const key = targets[frame.next++];
      if (!seen.has(key)) {
        seen.add(key);
        stack.push({ key, next: 0 });
      }
    }
  }
  const groups: string[][] = [];
  for (const root of finished.reverse()) {
    if (!seen.delete(root)) continue;
    const group = [root];
    for (const key of group) {
      for (const from of incoming.get(key)!) if (seen.delete(from)) group.push(from);
    }
    groups.push(group);
  }
  return groups;
}
