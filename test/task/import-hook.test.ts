import { beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

// The hook is a Node `module.register` hook, which vitest's module pipeline
// does not run, so these tests drive the built dist from child node processes.
const root = path.resolve(__dirname, '..', '..');
const dist = path.join(root, 'dist');
const hasDist = fs.existsSync(path.join(dist, 'task', 'import-hook-loader.js'));
const [major, minor] = process.versions.node.split('.').map(Number);
const hasRegister = major! > 20 || (major === 20 && minor! >= 6);
const ready = hasDist && hasRegister;

let env: Record<string, string> = {};

function runNode(script: string): { status: number | null; out: string; err: string } {
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    encoding: 'utf8',
    timeout: 30_000,
    env: { ...process.env, ...env },
  });
  return { status: r.status, out: r.stdout.trim(), err: r.stderr };
}

// `registerHooks` (in-thread) where Node has it, else `module.register`; the
// env switch runs the `register` path on a Node that has both.
describe.skipIf(!ready).each([
  ['default hook', {}],
  ['module.register hook', { FLOWKIT_IMPORT_HOOK: 'register' }],
])('source import hook (%s)', (_label, caseEnv) => {
  beforeEach(() => {
    env = caseEnv;
  });

  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'flowkit-import-hook-'));
  const source = path.join(work, 'source');
  const stranger = path.join(work, 'stranger');
  fs.mkdirSync(source, { recursive: true });
  fs.mkdirSync(stranger, { recursive: true });
  const taskSrc = (extra: string) => `import { BaseTask } from '@db-lyon/flowkit';
import { TaskRegistry } from '@db-lyon/flowkit/task';
${extra}
export default class Hello extends BaseTask {
  get taskName() { return 'hello'; }
  async execute() { return { success: true, data: { same: TaskRegistry === (globalThis.__registry) } }; }
}
`;
  fs.writeFileSync(path.join(source, 'hello.mjs'), taskSrc(''));
  fs.writeFileSync(path.join(stranger, 'hello.mjs'), taskSrc(''));
  const dist2 = pathToFileURL(path.join(dist, 'task', 'index.js')).href;

  it('lets a source outside the project import and extend BaseTask from the running copy', () => {
    const r = runNode(`
      import { TaskRegistry } from ${JSON.stringify(dist2)};
      globalThis.__registry = TaskRegistry;
      const registry = new TaskRegistry();
      registry.useSources({ sources: { A: { root: ${JSON.stringify(source)}, boundary: ${JSON.stringify(source)} } } });
      const task = await registry.create('A:hello.mjs', {}, {});
      const result = await task.run();
      console.log(JSON.stringify({ ok: result.success, same: result.data?.same }));
    `);
    expect(r.status, r.err).toBe(0);
    expect(JSON.parse(r.out), r.err).toEqual({ ok: true, same: true });
  });

  it('matches a source reached through a symlink or junction', () => {
    const link = path.join(work, 'linked-source');
    fs.symlinkSync(source, link, 'junction');
    const r = runNode(`
      import { TaskRegistry } from ${JSON.stringify(dist2)};
      globalThis.__registry = TaskRegistry;
      const registry = new TaskRegistry();
      registry.useSources({ sources: { A: { root: ${JSON.stringify(link)}, boundary: ${JSON.stringify(link)} } } });
      const task = await registry.create('A:hello.mjs', {}, {});
      const result = await task.run();
      console.log(JSON.stringify({ ok: result.success, same: result.data?.same }));
    `);
    expect(r.status, r.err).toBe(0);
    expect(JSON.parse(r.out), r.err).toEqual({ ok: true, same: true });
  });

  it('warns instead of throwing when the boundary list outgrows the hook buffer', () => {
    const r = runNode(`
      import { TaskRegistry } from ${JSON.stringify(dist2)};
      const registry = new TaskRegistry();
      registry.useSources({ sources: { A: { root: ${JSON.stringify(source)} } } });
      const many = {};
      for (let i = 0; i < 4000; i++) many['S' + i] = { root: ${JSON.stringify(work)} + '/' + 'x'.repeat(100) + i };
      let threw = false;
      try { registry.useSources({ sources: many }); } catch { threw = true; }
      console.log(JSON.stringify({ threw }));
    `);
    expect(r.status, r.err).toBe(0);
    expect(JSON.parse(r.out), r.err).toEqual({ threw: false });
    expect(r.err).toContain('FLOWKIT_IMPORT_HOOK_OFF');
  });

  it('does not answer for files outside every source boundary', () => {
    const r = runNode(`
      import { TaskRegistry } from ${JSON.stringify(dist2)};
      import { pathToFileURL } from 'node:url';
      const registry = new TaskRegistry();
      registry.useSources({ sources: { A: { root: ${JSON.stringify(source)}, boundary: ${JSON.stringify(source)} } } });
      try { await import(pathToFileURL(${JSON.stringify(path.join(stranger, 'hello.mjs'))}).href); console.log('resolved'); }
      catch (e) { console.log('failed:' + e.code); }
    `);
    expect(r.out, r.err).toBe('failed:ERR_MODULE_NOT_FOUND');
  });

  it('picks up sources loaded after the first registration', () => {
    const later = path.join(work, 'later');
    fs.mkdirSync(later, { recursive: true });
    fs.writeFileSync(path.join(later, 'hello.mjs'), taskSrc(''));
    const r = runNode(`
      import { TaskRegistry } from ${JSON.stringify(dist2)};
      const first = new TaskRegistry();
      first.useSources({ sources: { A: { root: ${JSON.stringify(source)} } } });
      const second = new TaskRegistry();
      second.useSources({ sources: { B: { root: ${JSON.stringify(later)} } } });
      const task = await second.create('B:hello.mjs', {}, {});
      console.log(JSON.stringify({ ok: (await task.run()).success }));
    `);
    expect(r.status, r.err).toBe(0);
    expect(JSON.parse(r.out), r.err).toEqual({ ok: true });
  });

  it('is not registered for a host without sources', () => {
    const r = runNode(`
      import { TaskRegistry } from ${JSON.stringify(dist2)};
      new TaskRegistry().useSources({ sources: {} });
      console.log('done');
    `);
    expect(r.out, r.err).toBe('done');
  });
});
