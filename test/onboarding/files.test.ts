import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { applyFilePlan } from '../../src/onboarding/index.js';

describe('file plans', () => {
  let root: string;
  const file = (path: string) => join(root, path);
  const changes = [
    { path: 'obsolete', before: 'old', after: null },
    { path: 'config', before: 'initial', after: 'new' },
    { path: 'nested/file', before: null, after: '' },
    { path: 'unchanged', before: 'same', after: 'same' },
  ];

  beforeEach(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), 'onboarding-')));
    await writeFile(file('obsolete'), 'old');
    await writeFile(file('config'), 'initial');
    await writeFile(file('unchanged'), 'same');
    await writeFile(file('unrelated'), 'mine');
  });
  afterEach(async () => { await rm(root, { recursive: true, force: true }); });

  async function expectOriginal() {
    expect((await readdir(root)).sort()).toEqual(['config', 'obsolete', 'unchanged', 'unrelated']);
    expect(await readFile(file('config'), 'utf8')).toBe('initial');
    expect(await readFile(file('obsolete'), 'utf8')).toBe('old');
  }

  it('previews without touching files or creating directories', async () => {
    const preview = await applyFilePlan(root, changes, { dryRun: true });
    expect(preview).toEqual(['obsolete', 'config', 'nested/file']);
    await expectOriginal();
    expect(await applyFilePlan(root, changes)).toEqual(preview);
    expect((await readdir(root)).sort()).toEqual(['config', 'nested', 'unchanged', 'unrelated']);
    expect(await readFile(file('config'), 'utf8')).toBe('new');
    expect(await readFile(file('nested/file'), 'utf8')).toBe('');
    expect(await readFile(file('unrelated'), 'utf8')).toBe('mine');
  });

  it.each([true, false])('rejects stale snapshots without leaking contents, dryRun=%s', async dryRun => {
    await writeFile(file('unchanged'), 'private');
    const result = applyFilePlan(root, changes, { dryRun });
    await expect(result).rejects.toThrow('File changed');
    await expect(result).rejects.not.toThrow(/private|same/);
    await expectOriginal();
  });

  it('restores created, changed and deleted paths when interrupted', async () => {
    const { signal } = new AbortController();
    vi.spyOn(signal, 'throwIfAborted').mockImplementation(() => {
      if (existsSync(file('nested/file'))) throw new Error('Interrupted');
    });
    await expect(applyFilePlan(root, changes, { signal })).rejects.toThrow('Interrupted');
    await expectOriginal();
  });

  it('rejects unsafe paths, device aliases, collisions and overlapping files', async () => {
    for (const path of ['../x', '..\\x', '/x', 'C:x', 'C:\\x', '\\\\host\\x', 'x:y', 'nul.txt',
      '.git/config', 'foo./x', 'folder/../x', 'folder/.. /x', 'NESTED\\File', 'nested', 'CONFIG/foo']) {
      await expect(applyFilePlan(root, [...changes, { path, before: null, after: 'bad' }])).rejects.toThrow();
    }
    await expectOriginal();
  });

  it('refuses to follow directory links', async () => {
    await mkdir(file('real'));
    await symlink(file('real'), file('nested'), 'junction');
    await expect(applyFilePlan(root, changes)).rejects.toThrow('link');
    expect(await readdir(file('real'))).toEqual([]);
    expect(await readFile(file('obsolete'), 'utf8')).toBe('old');
  });
});
