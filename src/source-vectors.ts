import { createHash } from 'node:crypto';
import { endianness } from 'node:os';
import { maxSnapshotBytes, readSnapshot, writeSnapshot } from './source-snapshot.js';
export { ollamaEmbedder } from './source-ollama.js';

export type SemanticSearchProgress = {
  completed: number;
  total: number;
  cached: number;
  embedded: number;
};

export type SemanticSearchOptions = {
  embed: (texts: string[], signal?: AbortSignal) => Promise<number[][]>;
  signal?: AbortSignal;
  batchSize?: number;
  /** Unique document counts before the first batch and after each successful batch. */
  onProgress?: (progress: SemanticSearchProgress) => void | Promise<void>;
  cache?: SourceVectorCache;
  /** Include the provider, model revision and preprocessing settings when using a cache. */
  model?: string;
};

type Store = { bytes: number; vectors: Map<string, Float64Array> };
const stores = new WeakMap<SourceVectorCache, Store>();
const maxEntries = 65_536;
const maxDimensions = 65_536;
const littleEndian = endianness() === 'LE';

function encode(vector: Float64Array): string {
  const bytes = Buffer.from(vector.buffer, vector.byteOffset, vector.byteLength);
  return (littleEndian ? bytes : Buffer.from(bytes).swap64()).toString('base64');
}

function decode(value: unknown, maxBytes: number): Float64Array | undefined {
  if (typeof value !== 'string' || !value.length || value.length % 4
    || value.length > 4 * Math.ceil(Math.min(maxBytes, maxDimensions * 8) / 3)) return;
  const bytes = Buffer.from(value, 'base64');
  if (!bytes.length || bytes.length % 8 || bytes.length > maxBytes || bytes.toString('base64') !== value) return;
  if (!littleEndian) bytes.swap64();
  const vector = new Float64Array(bytes.buffer, bytes.byteOffset, bytes.length / 8);
  let norm = 0;
  for (const n of vector) norm += n * n;
  if (Number.isFinite(norm) && Math.abs(norm - 1) < 1e-9) return vector;
}

/** A bounded in-memory cache of normalized document vectors. Scope one instance to a project. */
export class SourceVectorCache {
  constructor(readonly maxBytes = 128 * 1024 * 1024) {
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) throw new RangeError('Use a positive cache size in bytes.');
    this.clear();
  }

  clear(): void {
    stores.set(this, { bytes: 0, vectors: new Map() });
  }

  get size(): number {
    return stores.get(this)!.vectors.size;
  }

  /** Replace this cache with validated entries from a private snapshot. */
  async load(file: string): Promise<void> {
    const data = await readSnapshot(file);
    this.clear();
    if (!data || typeof data !== 'object' || !('format' in data) || data.format !== 'vectors-v1'
      || !('entries' in data) || !Array.isArray(data.entries) || data.entries.length > maxEntries) return;
    for (const entry of data.entries) {
      if (!Array.isArray(entry) || entry.length !== 2) continue;
      const [key, value] = entry;
      if (typeof key !== 'string' || !/^[a-f0-9]{64}$/.test(key)) continue;
      const vector = decode(value, this.maxBytes);
      if (vector) remember(this, key, vector);
    }
  }

  /** Save the most recent entries that fit the private snapshot byte budget. */
  async save(file: string): Promise<void> {
    const snapshot = { format: 'vectors-v1', entries: [] as [string, string][] };
    let available = maxSnapshotBytes - JSON.stringify(snapshot).length;
    const entries = Array.from(stores.get(this)!.vectors);
    for (let i = entries.length - 1; i >= 0; i--) {
      const [key, vector] = entries[i];
      if (vector.length > maxDimensions) continue;
      // ASCII key and base64 plus quotes, brackets and commas.
      const length = key.length + 4 * Math.ceil(vector.byteLength / 3) + 8;
      if (length > available) continue;
      available -= length;
      snapshot.entries.push([key, encode(vector)]);
    }
    snapshot.entries.reverse();
    await writeSnapshot(file, snapshot);
  }
}

function remember(cache: SourceVectorCache, key: string, vector: Float64Array) {
  const store = stores.get(cache)!;
  const { vectors } = store;
  if (vector.byteLength > cache.maxBytes || vectors.has(key)) return;
  while (store.bytes + vector.byteLength > cache.maxBytes || vectors.size >= maxEntries) {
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
    }
  }
  const cached = scores.size;
  const report = () => options.onProgress?.({
    completed: scores.size, total: texts.size, cached, embedded: scores.size - cached,
  });
  await report();
  for (let offset = 0; offset < pending.length; offset += batchSize) {
    const batch = pending.slice(offset, offset + batchSize);
    const vectors = await embed(batch.map(entry => entry.text), options, query.length);
    batch.forEach(({ key, text }, i) => {
      scores.set(text, cosine(query, vectors[i]));
      if (cache) remember(cache, key, vectors[i]);
    });
    await report();
  }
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
