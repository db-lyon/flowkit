import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { loadSources } from '../../src/config/sources.js';
import { EngineConfigSchema, SourceDefinitionSchema } from '../../src/config/schema.js';
import { TaskRegistry } from '../../src/task/registry.js';
import { FlowRunner } from '../../src/flow/runner.js';
import { BaseTask, type TaskResult } from '../../src/task/base-task.js';

const SHA = 'a'.repeat(40);
const baseTaskUrl = pathToFileURL(path.resolve('src/task/base-task.ts')).href;

const SOURCE_YML = `
tasks:
  greet:
    class_path: tasks.Greet
    options:
      who: world
  echo:
    class_path: tasks.Echo
flows:
  hello:
    steps:
      1:
        task: greet
      2:
        task: echo
        options:
          said: \${steps.greet.message}
          first: \${steps.1.message}
`;

const GREET_TS = `
import { BaseTask } from '${baseTaskUrl}';
export default class Greet extends BaseTask {
  get taskName() { return 'greet'; }
  async execute() { return { success: true, data: { message: 'hello ' + this.options.who } }; }
}
`;

const ECHO_TS = `
import { BaseTask } from '${baseTaskUrl}';
export default class Echo extends BaseTask {
  get taskName() { return 'echo'; }
  async execute() { return { success: true, data: { ...this.options } }; }
}
`;

class HostEcho extends BaseTask {
  get taskName() {
    return 'host-echo';
  }
  async execute(): Promise<TaskResult> {
    return { success: true, data: { host: true, ...this.options } };
  }
}

function writeSource(dir: string): void {
  fs.mkdirSync(path.join(dir, 'tasks'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'pipeline.yml'), SOURCE_YML);
  fs.writeFileSync(path.join(dir, 'tasks', 'Greet.ts'), GREET_TS);
  fs.writeFileSync(path.join(dir, 'tasks', 'Echo.ts'), ECHO_TS);
}

function git(cwd: string, ...args: string[]): void {
  execFileSync('git', args, { cwd, stdio: 'ignore' });
}

let tmp: string;
beforeEach(() => {
  // Inside the project root: vitest will not import modules from os.tmpdir().
  const root = path.resolve('node_modules', '.cache');
  fs.mkdirSync(root, { recursive: true });
  tmp = fs.mkdtempSync(path.join(root, 'flowkit-sources-'));
});
afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('sources schema', () => {
  it('requires exactly one location', () => {
    expect(SourceDefinitionSchema.safeParse({}).success).toBe(false);
    expect(SourceDefinitionSchema.safeParse({ path: 'a', git: 'b' }).success).toBe(false);
    expect(SourceDefinitionSchema.safeParse({ github: 'o/r' }).success).toBe(true);
  });

  it('rejects a URL or ref that starts with "-", which git would read as an option', () => {
    for (const def of [
      { git: '--upload-pack=touch x' },
      { github: '-o/r' },
      { git: 'u', ref: '--foo' },
      { git: 'u', branch: '-b' },
      { git: 'u', tag: '-t' },
    ]) {
      const r = SourceDefinitionSchema.safeParse(def);
      expect(r.success).toBe(false);
      expect(r.error!.issues.map((i) => i.message).join('; ')).toMatch(/cannot start with "-"/);
    }
    expect(SourceDefinitionSchema.safeParse({ git: 'u', branch: 'feat-x' }).success).toBe(true);
  });

  it('allows at most one pin, and none on a path source', () => {
    expect(SourceDefinitionSchema.safeParse({ git: 'u', tag: 'v1', branch: 'main' }).success).toBe(false);
    expect(SourceDefinitionSchema.safeParse({ github: 'o/r', tag: 'v1', release: 'latest' }).success).toBe(false);
    expect(SourceDefinitionSchema.safeParse({ path: 'a', tag: 'v1' }).success).toBe(false);
    expect(SourceDefinitionSchema.safeParse({ path: 'a', ref: 'x' }).success).toBe(false);
    expect(SourceDefinitionSchema.safeParse({ path: 'a', branch: 'x' }).success).toBe(false);
    expect(SourceDefinitionSchema.safeParse({ path: 'a', commit: SHA }).success).toBe(false);
    expect(SourceDefinitionSchema.safeParse({ path: 'a' }).success).toBe(true);
    for (const pin of [{ ref: 'r' }, { branch: 'b' }, { tag: 't' }, { commit: SHA }]) {
      expect(SourceDefinitionSchema.safeParse({ git: 'u', ...pin }).success).toBe(true);
    }
  });

  it('takes release only with github, and only the three values', () => {
    for (const release of ['latest', 'latest_beta', 'previous']) {
      expect(SourceDefinitionSchema.safeParse({ github: 'o/r', release }).success).toBe(true);
    }
    expect(SourceDefinitionSchema.safeParse({ github: 'o/r', release: 'newest' }).success).toBe(false);
    const git = SourceDefinitionSchema.safeParse({ git: 'u', release: 'latest' });
    expect(git.success).toBe(false);
    expect(SourceDefinitionSchema.safeParse({ path: 'a', release: 'latest' }).success).toBe(false);
  });

  it('requires commit to be a full 40-hex SHA', () => {
    expect(SourceDefinitionSchema.safeParse({ git: 'u', commit: SHA }).success).toBe(true);
    expect(SourceDefinitionSchema.safeParse({ git: 'u', commit: 'abc' }).success).toBe(false);
    expect(SourceDefinitionSchema.safeParse({ git: 'u', commit: SHA.slice(1) }).success).toBe(false);
    expect(SourceDefinitionSchema.safeParse({ git: 'u', commit: 'g'.repeat(40) }).success).toBe(false);
  });

  it('accepts an optional manifest', () => {
    const r = SourceDefinitionSchema.safeParse({ github: 'o/r', manifest: 'tools/ci/flow.yml' });
    expect(r.success && r.data.manifest).toBe('tools/ci/flow.yml');
  });

  it('no longer has filename or allow_remote_code', () => {
    const r = SourceDefinitionSchema.safeParse({ path: 'a', filename: 'x.yml', allow_remote_code: true });
    expect(r.success).toBe(true);
    expect(r.success && 'filename' in r.data).toBe(false);
    expect(r.success && 'allow_remote_code' in r.data).toBe(false);
  });

  it('validates source names and reserves host', () => {
    const parse = (name: string) => EngineConfigSchema.safeParse({ sources: { [name]: { path: 'a' } } });
    for (const ok of ['studio', 'my-lib', 'a_b', 'A1']) expect(parse(ok).success).toBe(true);
    for (const bad of ['a:b', 'a.b', 'a b', '']) expect(parse(bad).success).toBe(false);
    const host = parse('host');
    expect(host.success).toBe(false);
    expect(host.success ? '' : host.error.message).toMatch(/reserved/);
  });

  it('defaults to no sources', () => {
    expect(EngineConfigSchema.parse({}).sources).toEqual({});
  });
});

describe('loadSources', () => {
  it('leaves a config without sources unchanged', async () => {
    const config = EngineConfigSchema.parse({ tasks: { a: { class_path: 'x' } } });
    const loaded = await loadSources(config, { configDir: tmp, filename: 'pipeline.yml' });
    expect(loaded.config).toBe(config);
    expect(loaded.sources).toEqual({});
  });

  it('merges a path source as <ns>:<name>, with references namespaced', async () => {
    writeSource(path.join(tmp, 'lib'));
    const config = EngineConfigSchema.parse({
      sources: { lib: { path: 'lib' } },
      tasks: { 'lib:greet': { options: { who: 'host' } } },
    });

    const { config: merged, sources } = await loadSources(config, {
      configDir: tmp,
      filename: 'pipeline.yml',
    });

    expect(sources.lib).toMatchObject({
      name: 'lib',
      chain: ['lib'],
      root: path.join(tmp, 'lib'),
      boundary: path.join(tmp, 'lib'),
      origin: { kind: 'path', path: 'lib' },
    });
    expect(merged.tasks['lib:greet']).toMatchObject({
      class_path: 'lib:tasks.Greet',
      options: { who: 'host' },
    });
    const steps = merged.flows['lib:hello']!.steps;
    expect(steps['1']!.task).toBe('lib:greet');
    expect(steps['2']!.options).toEqual({
      said: '${steps.lib:greet.message}',
      first: '${steps.1.message}',
    });
  });

  it('runs a source flow end to end, loading classes from the source folder', async () => {
    writeSource(path.join(tmp, 'lib'));
    const config = EngineConfigSchema.parse({ sources: { lib: { path: 'lib' } } });
    const { config: merged, sources } = await loadSources(config, {
      configDir: tmp,
      filename: 'pipeline.yml',
    });

    const runner = new FlowRunner({
      tasks: merged.tasks,
      flows: merged.flows,
      registry: new TaskRegistry({ baseDir: tmp, sources }),
      context: {},
    });
    const result = await runner.run({ flowName: 'lib:hello' });

    expect(result.steps.map((s) => s.result?.error?.message ?? 'ok')).toEqual(['ok', 'ok']);
    expect(result.success).toBe(true);
    const echo = result.steps.find((s) => s.name === 'lib:echo');
    expect(echo?.result?.data).toEqual({ said: 'hello world', first: 'hello world' });
  });

  it('fetches a git source at a tag and reuses the cached copy', async () => {
    const repo = path.join(tmp, 'repo');
    writeSource(repo);
    git(repo, 'init', '-q');
    git(repo, 'add', '.');
    git(repo, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'init');
    git(repo, 'tag', 'v1');

    const config = EngineConfigSchema.parse({
      sources: { lib: { git: pathToFileURL(repo).href, tag: 'v1' } },
    });
    const opts = { configDir: tmp, filename: 'pipeline.yml', cacheDir: path.join(tmp, 'cache') };

    const first = await loadSources(config, opts);
    expect(first.sources.lib!.origin.kind).toBe('git');
    expect(fs.existsSync(path.join(first.sources.lib!.root, 'pipeline.yml'))).toBe(true);
    expect(first.config.flows['lib:hello']).toBeDefined();

    fs.rmSync(repo, { recursive: true, force: true });
    const second = await loadSources(config, opts);
    expect(second.sources.lib!.root).toBe(first.sources.lib!.root);
  });

  it('names the source and ref when a fetch fails', async () => {
    const config = EngineConfigSchema.parse({
      sources: { lib: { git: pathToFileURL(path.join(tmp, 'missing')).href, branch: 'main' } },
    });
    await expect(
      loadSources(config, { configDir: tmp, filename: 'pipeline.yml' }),
    ).rejects.toThrow(/Source "lib" \(file:.*, branch main\)/);
  });
});

describe('registry sources', () => {
  it('loads a class path from the source root', async () => {
    writeSource(path.join(tmp, 'lib'));
    const registry = new TaskRegistry({
      sources: { lib: { root: path.join(tmp, 'lib') } },
    }).registerClassPath('tasks.Echo', HostEcho);

    const task = await registry.create('lib:tasks.Echo', {}, {});
    expect(task.taskName).toBe('echo');
  });

  it('picks the longest matching source for a nested class path', async () => {
    writeSource(path.join(tmp, 'lib', 'util'));
    const registry = new TaskRegistry({
      sources: { lib: { root: path.join(tmp, 'lib') }, 'lib:util': { root: path.join(tmp, 'lib', 'util') } },
    });
    const task = await registry.create('lib:util:tasks.Greet', {}, { who: 'x' });
    expect(task.taskName).toBe('greet');
  });

  it('never falls back to a class path the host registered', async () => {
    fs.mkdirSync(path.join(tmp, 'lib'));
    const registry = new TaskRegistry({
      sources: { lib: { root: path.join(tmp, 'lib') } },
    }).registerClassPath('tasks.Echo', HostEcho);

    await expect(registry.create('lib:tasks.Echo', {}, {})).rejects.toThrow(
      /Source "lib" \(.*lib\): cannot resolve task "lib:tasks\.Echo".*Searched:/s,
    );
  });

  it('falls back to a task the host registered by name', async () => {
    fs.mkdirSync(path.join(tmp, 'lib'));
    const registry = new TaskRegistry({
      sources: { lib: { root: path.join(tmp, 'lib') } },
    }).register('shell', HostEcho);

    const task = await registry.create('lib:shell', {}, {});
    expect(task.taskName).toBe('host-echo');
    expect(registry.fallbackFor('lib:shell')).toBe('shell');
  });

  it('treats a prefix that is not a declared source as part of a host class path', async () => {
    await expect(new TaskRegistry().resolve('nope:tasks.X')).rejects.toThrow(
      /^Cannot resolve task "nope:tasks\.X"/,
    );
  });
});
