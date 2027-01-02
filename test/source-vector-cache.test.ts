import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { semanticSearch, SourceVectorCache, type SemanticSearchProgress } from '../src/index.js';

let root: string;
let file: string;
const fields = (item: string) => [item];
const provider = () => vi.fn(async (texts: string[]) => texts.map(text => text === 'first' ? [0, 5] : [3, 4]));
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'vector-cache-'));
  file = join(root, 'private', 'vectors.json');
});
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

it('stores only hashed keys and normalized vectors and invalidates changed inputs after restart', async () => {
  const cache = new SourceVectorCache();
  const embed = provider();
  const options = { cache, embed, model: 'secret-model' };
  const original = await semanticSearch(['first', 'private-text'], 'secret-query', fields, 2, options);
  await cache.save(file);
  expect(await readFile(file, 'utf8')).not.toMatch(/secret-query|secret-model|private-text|first/);
  const restored = new SourceVectorCache();
  await restored.load(file);
  expect(restored.size).toBe(2);
  const onProgress = vi.fn();
  const run = (items: string[], model = options.model) => semanticSearch(items, 'secret-query', fields, 2,
    { cache: restored, embed, model, onProgress });
  embed.mockClear();
  expect(await run(['first', 'private-text'])).toEqual(original);
  expect(onProgress.mock.calls).toEqual([[{ cached: 2, embedded: 0, completed: 2, total: 2 }]]);
  await run(['first', 'changed']);
  await run(['first'], 'new-model');
  expect(embed.mock.calls.map(([texts]) => texts)).toEqual([
    ['secret-query'], ['secret-query'], ['changed'], ['secret-query'], ['first'],
  ]);
});

it('awaits progress, saves completed batches and resumes only unfinished documents', async () => {
  const cache = new SourceVectorCache();
  const docs = ['first', 'second', 'second', 'third'];
  const failed = provider().mockResolvedValueOnce([[1, 0]]).mockResolvedValueOnce([[1, 0], [0, 1]])
    .mockRejectedValueOnce(new Error('provider failed'));
  const progress: SemanticSearchProgress[] = [];
  await expect(semanticSearch(docs, 'query', fields, 2, {
    cache, embed: failed, model: 'a', batchSize: 2,
    async onProgress(counts) {
      progress.push(counts);
      expect(failed).toHaveBeenCalledTimes(progress.length);
      if (counts.embedded) await cache.save(file);
    },
  })).rejects.toThrow('provider failed');
  expect(progress).toEqual([
    { cached: 0, embedded: 0, completed: 0, total: 3 },
    { cached: 0, embedded: 2, completed: 2, total: 3 },
  ]);
  const resumed = new SourceVectorCache();
  await resumed.load(file);
  const embed = provider();
  const onProgress = vi.fn();
  await semanticSearch(docs, 'query', fields, 2, { cache: resumed, embed, model: 'a', onProgress });
  expect(embed.mock.calls.map(([texts]) => texts)).toEqual([['query'], ['third']]);
  expect(onProgress.mock.calls).toEqual([
    [{ cached: 2, embedded: 0, completed: 2, total: 3 }],
    [{ cached: 2, embedded: 1, completed: 3, total: 3 }],
  ]);
});

it('rejects invalid hashes, encoding, vector lengths, norms and snapshot versions', async () => {
  const cache = new SourceVectorCache();
  await cache.save(file);
  const format = 'vectors-v1';
  const key = '0'.repeat(64);
  const encode = (n: number) => {
    const data = Buffer.alloc(8);
    data.writeDoubleLE(n);
    return data.toString('base64');
  };
  for (const snapshot of [
    { format: 'old', entries: [[key, encode(1)]] },
    { format, entries: [['bad', encode(1)], [key, 'AAAA'], [key, encode(1) + '!!!!']] },
    { format, entries: [null, [key, encode(Infinity)], [key, encode(NaN)], [key, encode(0)], [key, encode(2)]] },
  ]) {
    await writeFile(file, JSON.stringify(snapshot));
    await cache.load(file);
    expect(cache.size).toBe(0);
  }
});

it('restores recent vectors first when the new cache has a smaller budget', async () => {
  const cache = new SourceVectorCache();
  const embed = provider();
  const options = { model: 'm', embed, cache };
  await semanticSearch(['first', 'second'], 'query', fields, 2, options);
  await semanticSearch(['first'], 'query', fields, 2, options);
  await cache.save(file);
  const restored = new SourceVectorCache(16);
  await restored.load(file);
  expect(restored.size).toBe(1);
  embed.mockClear();
  await semanticSearch(['second', 'first'], 'query', fields, 2, { ...options, cache: restored, batchSize: 1 });
  expect(embed.mock.calls.map(([texts]) => texts)).toEqual([['query'], ['second']]);
});
