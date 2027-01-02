import { describe, expect, it, vi } from 'vitest';
import { semanticSearch, SourceVectorCache } from '../src/source-vectors.js';

const fields = (name: string) => [name];
const provider = () => vi.fn(async (texts: string[]) => texts.map(text => {
  if (text === 'expiry') return [1, 0];
  if (text === 'Renewal\nDate') return [3, 4];
  if (text === 'price') return [0, 20];
  return [-1, 0];
}));

describe('semantic search', () => {
  it('batches unique texts, ranks by cosine and keeps input order for ties', async () => {
    const embed = provider();
    const items = ['price', 'Renewal', 'other', 'Renewal', 'expiry'].map((name, id) => ({ name, id }));
    const hits = await semanticSearch(items, ' expiry ', item => [item.name, item.name === 'Renewal' ? ' Date' : ''], 4,
      { embed, batchSize: 2 });
    expect(hits.map(hit => hit.item.id)).toEqual([4, 1, 3, 0]);
    expect(hits.map(hit => hit.score)).toEqual([1, 0.6, 0.6, 0]);
    expect(embed.mock.calls.map(([texts]) => texts)).toEqual([['expiry'], ['price', 'Renewal\nDate'], ['other', 'expiry']]);
  });

  it('reuses only unchanged documents for the same model and discards stale matches', async () => {
    const cache = new SourceVectorCache();
    const embed = provider();
    const run = (items: string[], model = 'v1') => semanticSearch(items, 'expiry', fields, 5, { cache, model, embed });
    await run(['price', 'old']);
    expect(await run(['price', 'new'])).toEqual([{ item: 'price', score: 0 }, { item: 'new', score: -1 }]);
    await run(['price'], 'v2');
    await run(['price']);
    cache.clear();
    await run(['price']);
    expect(embed.mock.calls.map(([texts]) => texts)).toEqual([
      ['expiry'], ['price', 'old'], ['expiry'], ['new'], ['expiry'], ['price'], ['expiry'], ['expiry'], ['price'],
    ]);
  });

  it('evicts the least recently used vectors within the memory limit', async () => {
    const embed = provider();
    const cache = new SourceVectorCache(32);
    const run = (items: string[]) => semanticSearch(items, 'expiry', fields, 1, { cache, model: 'v1', embed });
    await run(['price', 'b']);
    await run(['price', 'c']);
    await run(['price', 'b']);
    expect(embed.mock.calls.at(-1)?.[0]).toEqual(['b']);
  });

  it('skips empty documents and queries without calling the provider', async () => {
    const embed = provider();
    expect(await semanticSearch([' '], 'expiry', fields, 1, { embed })).toEqual([]);
    expect(await semanticSearch(['price'], ' ', fields, 1, { embed })).toEqual([]);
    expect(await semanticSearch(['price'], 'expiry', fields, 0, { embed })).toEqual([]);
    await expect(semanticSearch(['a'], 'q', fields, 1, { embed, batchSize: 1.5 })).rejects.toThrow(/batch size/);
    await expect(semanticSearch(['a'], 'q', fields, 1, { embed, cache: new SourceVectorCache() })).rejects.toThrow(/model/);
    expect(embed).not.toHaveBeenCalled();
  });

  it('rejects missing, invalid, zero or inconsistent vectors without caching a failed batch', async () => {
    for (const rows of [[], [[]], [[0, 0]], [[1, NaN]], [[Infinity, 1]], [[1]], [[1, 1], [1, 1]]]) {
      const embed = provider().mockResolvedValueOnce([[1, 0]]).mockResolvedValueOnce(rows);
      const options = { embed, model: 'v1', cache: new SourceVectorCache() };
      await expect(semanticSearch(['price'], 'expiry', fields, 1, options)).rejects.toThrow();
      expect(await semanticSearch(['price'], 'expiry', fields, 1, options)).toEqual([{ item: 'price', score: 0 }]);
      expect(embed).toHaveBeenCalledTimes(4);
    }
  });

  it('detects a new dimension for a cached model and normalizes extreme finite values', async () => {
    const cache = new SourceVectorCache();
    const embed = provider().mockResolvedValueOnce([[Number.MIN_VALUE, 0]]).mockResolvedValueOnce([[Number.MAX_VALUE, 0]]);
    const options = { cache, model: 'v1', embed };
    expect(await semanticSearch(['price'], 'expiry', fields, 1, options)).toEqual([{ item: 'price', score: 1 }]);
    embed.mockResolvedValueOnce([[1]]);
    await expect(semanticSearch(['price'], 'expiry', fields, 1, options)).rejects.toThrow(/dimensions/);
  });

  it('forwards cancellation and stops before another batch even if the provider ignores it', async () => {
    const control = new AbortController();
    const embed = vi.fn(async (texts: string[], signal?: AbortSignal) => {
      expect(signal).toBe(control.signal);
      if (texts.includes('a')) control.abort();
      return [[1]];
    });
    const options = { embed, batchSize: 1, signal: control.signal };
    await expect(semanticSearch(['a', 'b'], 'q', fields, 1, options)).rejects.toMatchObject({ name: 'AbortError' });
    await expect(semanticSearch(['a'], 'q', fields, 1, options)).rejects.toBe(control.signal.reason);
    expect(embed).toHaveBeenCalledTimes(2);
  });
});
