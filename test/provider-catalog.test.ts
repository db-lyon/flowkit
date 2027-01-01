import { describe, expect, it, vi } from 'vitest';
import { discoverProviderTools, providerToolDigest, type ProviderTool } from '../src/index.js';

const inputSchema = { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] };
const tool = { name: 'get', inputSchema, description: 'Get an item', annotations: { readOnlyHint: true } };

describe('provider tool digest', () => {
  it('covers only contract fields and sorts object keys at every depth', () => {
    const digest = providerToolDigest(tool);
    expect(digest).toMatch(/^[a-f0-9]{64}$/);
    expect(providerToolDigest({
      ...tool, inputSchema: { required: ['id'], properties: inputSchema.properties, type: 'object' },
      _meta: { id: 3 }, timestamp: 200,
    })).toBe(digest);
    for (const change of [
      { name: 'find' }, { description: 'Find' }, { annotations: { readOnlyHint: false } },
      { outputSchema: { type: 'object' } }, { inputSchema: { type: 'object' } },
    ]) expect(providerToolDigest({ ...tool, ...change })).not.toBe(digest);
  });

  it('preserves array order and special JSON object keys', () => {
    const digest = (values: string[]) => providerToolDigest({ ...tool, annotations: { values } });
    expect(digest(['x', 'y'])).not.toBe(digest(['y', 'x']));
    expect(providerToolDigest({ ...tool, annotations: { ['__proto__']: true } }))
      .not.toBe(providerToolDigest({ ...tool, annotations: {} }));
  });
});

describe('provider discovery', () => {
  it('retains order, identity and provider fields across empty pages', async () => {
    const first = { ...tool, id: 1 };
    const second = { ...tool, name: 'search', id: 2 };
    const tools = await discoverProviderTools(async cursor => {
      if (!cursor) return { tools: [first], nextCursor: 'a' };
      if (cursor === 'a') return { tools: [], nextCursor: 'b' };
      return { tools: [second] };
    });
    expect(tools.map(t => t.id)).toEqual([1, 2]);
    expect(tools[0]).toBe(first);
    expect(tools[1]).toBe(second);
  });

  it('rejects malformed contracts in both entry points', async () => {
    for (const invalid of [
      null, {}, { name: 'get' }, { inputSchema }, { ...tool, name: 'a b' }, { ...tool, name: '' },
      { ...tool, description: 4 }, { ...tool, annotations: [] }, { ...tool, annotations: { id: NaN } },
      { ...tool, outputSchema: {} }, { ...tool, inputSchema: { type: 'array' } },
      { ...tool, inputSchema: { type: 'object', required: [false] } },
      { ...tool, inputSchema: { type: 'object', properties: { id: null } } },
    ]) {
      const bad = invalid as ProviderTool;
      expect(() => providerToolDigest(bad)).toThrow();
      await expect(discoverProviderTools(async () => ({ tools: [bad] }))).rejects.toThrow();
    }
  });

  it('rejects invalid pages, duplicates and cycles', async () => {
    await expect(discoverProviderTools(async () => ({ tools: null! }))).rejects.toThrow(/page/);
    await expect(discoverProviderTools(async () => ({ tools: [], nextCursor: '' }))).rejects.toThrow(/cursor/);
    await expect(discoverProviderTools(async cursor => ({
      tools: [tool], nextCursor: cursor ? undefined : 'a',
    }))).rejects.toThrow(/Duplicate/);
    await expect(discoverProviderTools(async cursor => ({
      tools: [], nextCursor: cursor === 'a' ? 'b' : 'a',
    }))).rejects.toThrow(/cycle/);
  });

  it('bounds both page count and total tools', async () => {
    let pages = 0;
    await expect(discoverProviderTools(async () => ({ tools: [], nextCursor: String(++pages) })))
      .rejects.toThrow(/100 pages/);
    expect(pages).toBe(100);
    await expect(discoverProviderTools(async cursor => ({
      tools: cursor ? Array(10_000).fill(tool) : [tool], nextCursor: 'a',
    }))).rejects.toThrow(/10000 tools/);
  });

  it('observes cancellation before listing and while a page is pending', async () => {
    const list = vi.fn(() => new Promise<never>(() => {}));
    const reason = new Error('cancel');
    await expect(discoverProviderTools(list, AbortSignal.abort(reason))).rejects.toBe(reason);
    expect(list).not.toHaveBeenCalled();
    const controller = new AbortController();
    const pending = discoverProviderTools(list, controller.signal);
    controller.abort(reason);
    await expect(pending).rejects.toBe(reason);
    expect(list).toHaveBeenCalledTimes(1);
  });
});
