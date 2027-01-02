import { afterEach, describe, expect, it, vi } from 'vitest';
import { chmod, link, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { SourceIndex, stronglyConnectedComponents } from '../src/index.js';

const folders: string[] = [];
afterEach(async () => {
  for (const dir of folders.splice(0)) await rm(dir, { recursive: true, force: true });
});
async function file() {
  const folder = await mkdtemp(join(tmpdir(), 'source-snapshot-'));
  folders.push(folder);
  return join(folder, 'private', 'index.json');
}
const files = new Map([['one', 'A raw'], ['two', 'B raw'], ['three', 'C raw']]);
const parse = (path: string, text: string) => [path + text[0]];
function decode(value: unknown, path: string) {
  if (typeof value !== 'string' || !value.startsWith(path)) throw new Error('Invalid item');
  return value;
}
function build() {
  const index = new SourceIndex<string>();
  index.update(files, parse);
  return index;
}

describe('parsed snapshots', () => {
  it('never serves staged results and only reuses unchanged sources', () => {
    const snapshot = build().snapshot('v1');
    expect(JSON.stringify(snapshot)).not.toContain('raw');
    const fresh = build();
    fresh.restore(snapshot, 'v1', decode);
    expect(fresh.values()).toEqual([]);
    expect(fresh.search('one', item => [item], 5)).toEqual([]);
    const parser = vi.fn(parse);
    fresh.update(new Map([['two', 'B raw'], ['one', 'D raw']]), parser);
    expect(parser.mock.calls).toEqual([['one', 'D raw']]);
    expect(fresh.values()).toEqual(['twoB', 'oneD']);
    fresh.update(files, parser);
    expect(parser).toHaveBeenCalledWith('three', 'C raw');
  });

  it('rejects duplicate paths, invalid items, unknown versions and malformed snapshots', () => {
    const snapshot = build().snapshot('v1');
    snapshot.files[0].items.push('invalid');
    snapshot.files.push(snapshot.files[1]);
    const index = new SourceIndex<string>();
    const parser = vi.fn(parse);
    index.restore(snapshot, 'v1', decode);
    index.update(files, parser);
    expect(parser.mock.calls).toEqual([['one', 'A raw'], ['two', 'B raw']]);
    for (const invalid of [null, {}, { ...snapshot, version: 'v2' }, { ...snapshot, format: 2 }]) {
      parser.mockClear();
      index.restore(invalid, 'v1', decode);
      index.update(files, parser);
      expect(parser).toHaveBeenCalledTimes(3);
    }
  });

  it('loads a private atomic file across restarts and recovers from missing or corrupt data', async () => {
    const path = await file();
    const index = new SourceIndex<string>();
    await index.load(path, 'v1', decode);
    await build().save(path, 'v1');
    await build().save(path, 'v1');
    if (process.getuid) expect((await stat(path)).mode & 0o777).toBe(0o600);
    expect(await readdir(dirname(path))).toEqual(['index.json']);
    expect(await readFile(path, 'utf8')).not.toContain('raw');
    await index.load(path, 'v1', decode);
    index.update(files, () => { throw new Error('unexpected parse'); });
    expect(index.values()).toEqual(build().values());
    await writeFile(path, '{');
    await index.load(path, 'v1', decode);
    expect(index.values()).toEqual([]);
  });

  it('refuses linked files and insecure permissions', async () => {
    const path = await file();
    const index = build();
    await index.save(path, 'v1');
    if (process.getuid) {
      await chmod(path, 0o644);
      await expect(index.load(path, 'v1', decode)).rejects.toThrow(/private/);
      await chmod(path, 0o600);
    }
    await link(path, path + '.link');
    await expect(index.save(path, 'v1')).rejects.toThrow(/private/);
    await expect(index.load(path, 'v1', decode)).rejects.toThrow(/private/);
  });
});

describe('strongly connected components', () => {
  it('separates cycles, singletons, isolated and target-only keys', () => {
    const groups = stronglyConnectedComponents(new Map([
      ['a', ['b', 'd']], ['b', ['a', 'c']], ['c', ['c']], ['d', ['e']], ['e', ['d', 'f']], ['g', []],
    ]));
    expect(groups.map(group => group.sort().join('')).sort()).toEqual(['ab', 'c', 'de', 'f', 'g']);
  });

  it('avoids recursion on deep graphs', () => {
    const graph = new Map<string, string[]>();
    for (let i = 0; i < 20_000; i++) graph.set(String(i), [String((i + 1) % 20_000)]);
    expect(stronglyConnectedComponents(graph).map(group => group.length)).toEqual([20_000]);
  });
});
