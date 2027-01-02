import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { gitFileHistory } from '../src/index.js';

it('reads literal paths and subjects from a linked worktree without running configured helpers', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'history-'));
  const root = join(dir, 'repo');
  const tree = join(dir, 'worktree');
  const git = (...args: string[]) => execFileSync('git', args, {
    cwd: root, windowsHide: true, encoding: 'utf8',
    env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot,
      GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' },
  }).trim();
  try {
    await mkdir(root);
    git('init', '-q');
    git('config', 'user.name', 'Fixture');
    git('config', 'user.email', 'fixture@example.invalid');
    await mkdir(join(root, 'sub'));
    await writeFile(join(root, 'sub', '[ab]'), 'one');
    git('add', '.');
    git('commit', '-qm', 'literal', '-m', 'Private commit body');
    const id = git('rev-parse', 'HEAD');
    await writeFile(join(root, 'sub', 'a'), 'another');
    git('add', '.');
    git('commit', '-qm', 'unrelated');
    await writeFile(join(root, 'sub', '-file'), 'two');
    git('add', '.');
    git('commit', '-qm', 'second');
    git('worktree', 'add', '-q', '--detach', tree);
    for (const key of ['core.fsmonitor', 'diff.external', 'gpg.program']) git('config', key, 'missing-helper');
    git('config', 'log.showSignature', 'true');
    const cwd = join(tree, 'sub');
    const first = await gitFileHistory(cwd, '[ab]', 5);
    expect(first).toEqual([{ id, subject: 'literal', date: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/) }]);
    const files = ['[ab]', '-file'];
    expect((await gitFileHistory(cwd, files, 1)).map(c => c.subject)).toEqual(['second']);
    expect((await gitFileHistory(cwd, files, 3)).map(c => c.subject)).toEqual(['second', 'literal']);
    expect(await gitFileHistory(cwd, 'absent', 1)).toEqual([]);
    await writeFile(join(root, '.git', 'shallow'), git('rev-parse', 'HEAD') + '\n');
    expect((await gitFileHistory(cwd, files, 3)).map(c => c.subject)).toEqual(['second']);
    await writeFile(join(root, '.git', 'shallow'), 'invalid\n');
    await expect(gitFileHistory(cwd, files, 3)).rejects.toThrow(/shallow/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}, 30_000);

it('rejects traversal and observes abort before spawning Git', async () => {
  for (const file of ['../a', '/a', 'a/../b', 'C:\\file', '', 'bad\0name']) {
    await expect(gitFileHistory('.', file, 1)).rejects.toThrow(/relative/);
  }
  expect(await gitFileHistory('.', [], 1)).toEqual([]);
  await expect(gitFileHistory('.', 'a', 1, AbortSignal.abort(new Error('stopped')))).rejects.toThrow('stopped');
});
