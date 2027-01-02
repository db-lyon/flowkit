import { createHash } from 'node:crypto';
export { ollamaEmbedder } from './source-ollama.js';

export type SemanticSearchOptions = {
  embed: (texts: string[], signal?: AbortSignal) => Promise<number[][]>;
  signal?: AbortSignal;
  batchSize?: number;
  cache?: SourceVectorCache;
  /** Include the provider, model revision and preprocessing settings when using a cache. */
  model?: string;
};

type Store = { bytes: number; vectors: Map<string, Float64Array> };
const stores = new WeakMap<SourceVectorCache, Store>();

/** A bounded in-memory cache of normalized document vectors. Scope one instance to a project. */
export class SourceVectorCache {
  constructor(readonly maxBytes = 128 * 1024 * 1024) {
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) throw new RangeError('Use a positive cache size in bytes.');
    this.clear();
  }

  clear(): void {
    stores.set(this, { bytes: 0, vectors: new Map() });
  }
}

function remember(cache: SourceVectorCache, key: string, vector: Float64Array) {
  const store = stores.get(cache)!;
  const { vectors } = store;
  if (vector.byteLength > cache.maxBytes || vectors.has(key)) return;
  while (store.bytes + vector.byteLength > cache.maxBytes || vectors.size >= 65536) {
    const oldest = vectors.keys().next().value!;
    store.bytes -= vectors.get(oldest)!.byteLength;
    vectors.delete(oldest);
  }
  vectors.set(key, vector);
  store.bytes += vector.byteLength;
}

function normalize(row: number[], size?: number): Float64Array {
  if (!Array.isArray(row) || !row.length || (size !== undefined && row.length !== size)) {
    throw new Error('Embedding vectors must have the same nonzero dimension.');
  }
  let scale = 0;
  for (const n of row) {
    if (!Number.isFinite(n)) throw new Error('Embedding values must be finite numbers.');
    scale = Math.max(scale, Math.abs(n));
  }
  if (!scale) throw new Error('Cannot compare a zero embedding vector.');
  // Rescale before squaring so large and tiny finite vectors both retain their direction.
  const result = Float64Array.from(row, n => n / scale);
  let sum = 0;
  for (const n of result) sum += n * n;
  const norm = Math.sqrt(sum);
  for (let i = 0; i < result.length; i++) result[i] /= norm;
  return result;
}

function cosine(query: Float64Array, vector: Float64Array) {
  if (query.length !== vector.length) throw new Error('Embedding dimensions changed. Check the model or clear the cache.');
  let score = 0;
  for (let i = 0; i < query.length; i++) score += query[i] * vector[i];
  return Math.max(-1, Math.min(1, score));
}

async function embed(texts: string[], options: SemanticSearchOptions, dimension?: number) {
  options.signal?.throwIfAborted();
  const expected = texts.length;
  const rows = await options.embed(texts, options.signal);
  options.signal?.throwIfAborted();
  if (!Array.isArray(rows) || rows.length !== expected) throw new Error('Expected one embedding vector per input.');
  return Array.from(rows, row => normalize(row, dimension));
}

async function scoresFor(texts: Set<string>, query: Float64Array, options: SemanticSearchOptions, batchSize: number) {
  const { cache, signal, model } = options;
  const scores = new Map<string, number>();
  const pending: { text: string; key: string }[] = [];
  async function flush() {
    const vectors = await embed(pending.map(entry => entry.text), options, query.length);
    pending.forEach(({ key, text }, i) => {
      scores.set(text, cosine(query, vectors[i]));
      if (cache) remember(cache, key, vectors[i]);
    });
    pending.length = 0;
  }
  for (const text of texts) {
    signal?.throwIfAborted();
    const key = cache ? createHash('sha256').update(JSON.stringify([model, text])).digest('hex') : '';
    const vectors = cache && stores.get(cache)!.vectors;
    const hit = vectors?.get(key);
    if (vectors && hit) {
      vectors.delete(key);
      vectors.set(key, hit);
      scores.set(text, cosine(query, hit));
    } else {
      pending.push({ text, key });
      if (pending.length === batchSize) await flush();
    }
  }
  if (pending.length) await flush();
  return scores;
}

/** Rank nonempty field text by cosine similarity, breaking ties in source order. */
export async function semanticSearch<T>(
  items: readonly T[], query: string, fields: (item: T) => readonly string[], limit: number, options: SemanticSearchOptions,
): Promise<Array<{ item: T; score: number }>> {
  const { signal, batchSize = 16, cache, model } = options;
  signal?.throwIfAborted();
  if (!Number.isSafeInteger(limit) || limit < 1 || !query.trim()) return [];
  if (!Number.isSafeInteger(batchSize) || batchSize < 1) throw new RangeError('Use a positive integer batch size.');
  if (cache && !model?.trim()) throw new Error('Specify the embedding model when caching vectors.');
  const candidates: { item: T; text: string }[] = [];
  for (const item of items) {
    signal?.throwIfAborted();
    const values = fields(item);
    if (!Array.isArray(values) || values.some(value => typeof value !== 'string')) {
      throw new TypeError('Provide an array of strings for each item.');
    }
    const text = values.map(value => value.trim()).filter(Boolean).join('\n');
    if (text) candidates.push({ item, text });
  }
  if (!candidates.length) return [];
  const [vector] = await embed([query.trim()], options);
  const scores = await scoresFor(new Set(candidates.map(c => c.text)), vector, options, batchSize);
  signal?.throwIfAborted();
  return candidates.map(({ item, text }) => ({ item, score: scores.get(text)! }))
    .sort((a, b) => b.score - a.score).slice(0, limit);
}
