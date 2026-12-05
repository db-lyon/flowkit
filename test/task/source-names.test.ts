import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { loadSources } from '../../src/config/sources.js';
import { EngineConfigSchema } from '../../src/config/schema.js';
import { TaskRegistry } from '../../src/task/registry.js';
import { FlowRunner } from '../../src/flow/runner.js';
import { BaseTask, type TaskResult } from '../../src/task/base-task.js';
import { findSourceFallbacks, resolveName, sourceScope } from '../../src/task/names.js';
import type { LLMProvider } from '../../src/task/llm-provider.js';

const M = 'flowkit.yml';
const baseTaskUrl = pathToFileURL(path.resolve('src/task/base-task.ts')).href;

let tmp: string;
beforeEach(() => {
  // Inside the project root: vitest will not import modules from os.tmpdir().
  const root = path.resolve('node_modules', '.cache');
  fs.mkdirSync(root, { recursive: true });
  tmp = fs.mkdtempSync(path.join(root, 'flowkit-source-names-'));
  (globalThis as { __undo?: string[] }).__undo = [];
});
afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

function write(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

function git(cwd: string, ...args: string[]): void {
  execFileSync('git', args, { cwd, stdio: 'ignore' });
}

/** A task class file whose `execute` body is `body`. */
function taskFile(name: string, body: string): string {
  return `
import { BaseTask } from '${baseTaskUrl}';
export default class ${name} extends BaseTask {
  get taskName() { return '${name}'; }
  async execute() { ${body} }
}
`;
}

const undo = () => (globalThis as { __undo?: string[] }).__undo!;

class HostDeploy extends BaseTask {
  get taskName() {
    return 'host-deploy';
  }
  async execute(): Promise<TaskResult> {
    return { success: true, data: { who: 'host' } };
  }
}

class HostUndeploy extends BaseTask {
  get taskName() {
    return 'host-undeploy';
  }
  async execute(): Promise<TaskResult> {
    undo().push('host');
    return { success: true };
  }
}

class HostEcho extends BaseTask {
  get taskName() {
    return 'host-echo';
  }
  async execute(): Promise<TaskResult> {
    return { success: true, data: { x: 'echoed', ...this.options } };
  }
}

/** Registered in code; when a source step invokes it, its own calls resolve in that source. */
class HostCaller extends BaseTask {
  get taskName() {
    return 'host-caller';
  }
  async execute(): Promise<TaskResult> {
    const r = await this.call('deploy');
    return { success: r.success, data: { got: r.data } };
  }
}

const LIB_YML = `
sources:
  util:
    path: util
tasks:
  deploy:
    class_path: tasks.Deploy
  undeploy:
    class_path: tasks.Undeploy
  fail:
    class_path: tasks.Fail
  release:
    class_path: tasks/Release
  fanout:
    class_path: tasks.Fanout
  tidy:
    class_path: tasks.Tidy
flows:
  ship:
    rollback_on_failure: true
    steps:
      1:
        task: deploy
      2:
        task: fail
  shout:
    steps:
      1:
        task: echo
        options:
          msg: hi
      2:
        task: release
        options:
          from: \${steps.echo.x}
  call-host:
    steps:
      1:
        task: caller
  fan:
    steps:
      1:
        task: fanout
  nested:
    steps:
      1:
        flow: util:go
  hooked:
    steps:
      1:
        task: deploy
    finally:
      - task: tidy
agents:
  helper:
    system: HELPER
    budget:
      tokenBudget: 100000
    tools:
      - name: undo
        task: undeploy
      - name: sub
        agent: worker
  worker:
    system: WORKER
    tools:
      - name: tidy
        task: tidy
`;

const UTIL_YML = `
tasks:
  deploy:
    class_path: tasks.Deploy
    description: Deploy from util
  relay:
    class_path: tasks.Relay
flows:
  go:
    description: Util's flow
    steps:
      1:
        task: deploy
`;

function writeLib(): void {
  const lib = path.join(tmp, 'lib');
  write(path.join(lib, M), LIB_YML);
  write(
    path.join(lib, 'tasks', 'Deploy.ts'),
    taskFile('Deploy', `return { success: true, data: { who: 'lib' }, rollback: { taskName: 'undeploy', payload: { id: 1 } } };`),
  );
  write(path.join(lib, 'tasks', 'Undeploy.ts'), taskFile('Undeploy', `globalThis.__undo.push('lib'); return { success: true };`));
  write(path.join(lib, 'tasks', 'Fail.ts'), taskFile('Fail', `return { success: false, error: new Error('boom') };`));
  write(
    path.join(lib, 'tasks', 'Release.ts'),
    taskFile('Release', `const r = await this.call('deploy'); return { success: r.success, data: { got: r.data, from: this.options.from } };`),
  );
  write(
    path.join(lib, 'tasks', 'Fanout.ts'),
    taskFile('Fanout', `const r = await this.step('deploy'); return { success: r.success, data: { got: r.data } };`).replace(
      'get taskName()',
      `static expand() { return [{ task: 'deploy' }]; }\n  get taskName()`,
    ),
  );
  write(path.join(lib, 'tasks', 'Tidy.ts'), taskFile('Tidy', `return this.call('undeploy');`));
  write(path.join(lib, 'util', M), UTIL_YML);
  write(path.join(lib, 'util', 'tasks', 'Deploy.ts'), taskFile('Deploy', `return { success: true, data: { who: 'util' } };`));
  write(
    path.join(lib, 'util', 'tasks', 'Relay.ts'),
    taskFile('Relay', `const r = await this.call('deploy'); return { success: r.success, data: { got: r.data } };`),
  );
}

/** HELPER calls `undo` and `sub` once; WORKER calls `tidy` once; then each stops. */
function agentProvider(): LLMProvider {
  const counts: Record<string, number> = {};
  return {
    async complete(req) {
      const sys = req.system ?? '';
      const n = (counts[sys] = (counts[sys] ?? 0) + 1);
      if (n > 1) return { text: 'done', finishReason: 'stop' };
      if (sys.includes('HELPER')) {
        return {
          text: '',
          finishReason: 'tool_use',
          toolCalls: [
            { id: '1', name: 'undo', arguments: {} },
            { id: '2', name: 'sub', arguments: { prompt: 'go' } },
          ],
        };
      }
      return { text: '', finishReason: 'tool_use', toolCalls: [{ id: '1', name: 'tidy', arguments: {} }] };
    },
  };
}

async function libRunner(aliases?: Record<string, string>) {
  writeLib();
  const host = EngineConfigSchema.parse({ sources: { lib: { path: 'lib' } } });
  const registry = new TaskRegistry({ baseDir: tmp })
    .register('deploy', HostDeploy)
    .register('undeploy', HostUndeploy)
    .register('echo', HostEcho)
    .register('caller', HostCaller);
  const loaded = await loadSources(host, { configDir: tmp, filename: M, registeredTasks: registry.listRegistered() });
  registry.useSources({ ...loaded, aliases: { ...loaded.aliases, ...aliases } });
  const runner = new FlowRunner({
    tasks: loaded.config.tasks,
    flows: loaded.config.flows,
    agents: loaded.config.agents,
    registry,
    context: { llm: agentProvider() },
  });
  return { runner, registry, loaded };
}

describe('resolveName', () => {
  it('qualifies a name with the scope, even one that has a namespace', () => {
    expect(resolveName('deploy')).toBe('deploy');
    expect(resolveName('deploy', '')).toBe('deploy');
    expect(resolveName('deploy', 'A')).toBe('A:deploy');
    expect(resolveName('B:deploy', 'A')).toBe('A:B:deploy');
  });

  it('follows an alias registered for the qualified name', () => {
    expect(resolveName('pretty', undefined, { pretty: 'A:deploy' })).toBe('A:deploy');
    expect(resolveName('pretty', 'B', { pretty: 'A:deploy' })).toBe('B:pretty');
  });

  it('finds the longest declared source chain; other prefixes are plain names', () => {
    expect(sourceScope('a:b:tasks.X', ['a', 'a:b'])).toBe('a:b');
    expect(sourceScope('a:x', ['a', 'a:b'])).toBe('a');
    expect(sourceScope('build:prod', ['a'])).toBe('');
  });
});

describe('scoped class paths', () => {
  it('loads tasks/Foo from each source separately', async () => {
    for (const s of ['a', 'b']) {
      write(path.join(tmp, s, 'tasks', 'Foo.ts'), taskFile('Foo', `return { success: true, data: { from: '${s}' } };`));
    }
    const registry = new TaskRegistry({
      sources: { a: { root: path.join(tmp, 'a') }, b: { root: path.join(tmp, 'b') } },
    });
    const A = await registry.resolve('a:tasks/Foo');
    const B = await registry.resolve('b:tasks.Foo');
    expect(A).not.toBe(B);
    expect((await new A({}, {}).run()).data).toEqual({ from: 'a' });
    expect((await new B({}, {}).run()).data).toEqual({ from: 'b' });
    expect(await registry.resolve('a:tasks.Foo')).not.toBe(B);
  });

  it('never falls back to the host for a class path, naming the source and the candidates', async () => {
    write(path.join(tmp, 'tasks', 'Foo.ts'), taskFile('Foo', `return { success: true };`));
    fs.mkdirSync(path.join(tmp, 'a'));
    const registry = new TaskRegistry({ baseDir: tmp, sources: { a: { root: path.join(tmp, 'a') } } });
    expect(await registry.resolve('tasks.Foo')).toBeDefined();
    const err = await registry.resolve('a:tasks.Foo').catch((e: Error) => e);
    expect((err as Error).message).toContain('Source "a"');
    expect((err as Error).message).toContain(path.join(tmp, 'a', 'tasks', 'Foo.ts'));
    expect((err as Error).message).toContain(path.join(tmp, 'a', 'tasks', 'Foo', 'index.js'));
    expect((err as Error).message).not.toContain(path.join(tmp, 'tasks', 'Foo.ts') + '\n');
  });

  it('names the source when a class file it found fails to load', async () => {
    write(path.join(tmp, 'a', 'tasks', 'Plain.ts'), `export default class Plain {}`);
    write(path.join(tmp, 'a', 'tasks', 'Throws.ts'), `throw new Error('import blew up');`);
    write(path.join(tmp, 'a', 'gen.ts'), `export const nothing = 1;`);
    const registry = new TaskRegistry({ sources: { a: { root: path.join(tmp, 'a') } } });
    await expect(registry.resolve('a:tasks.Plain')).rejects.toThrow(
      /^Source "a" \(.*\): cannot load task "a:tasks\.Plain": .*does not extend BaseTask/,
    );
    await expect(registry.resolve('a:tasks.Throws')).rejects.toThrow(
      /^Source "a" \(.*\): cannot load task "a:tasks\.Throws": import blew up/,
    );
    await expect(registry.resolve('a:gen.ts')).rejects.toThrow(
      /^Source "a" \(.*\): cannot load task "a:gen\.ts": .*does not export a default class/,
    );
  });

  it('uses the profile classPathCandidates', async () => {
    // A .ts file so vitest can load it; ue-mcp's candidates name dist/<p>.js.
    write(path.join(tmp, 'a', 'tasks', 'Foo.ts'), taskFile('Foo', `return { success: true, data: { dist: false } };`));
    write(path.join(tmp, 'a', 'dist', 'tasks', 'Foo.ts'), taskFile('Foo', `return { success: true, data: { dist: true } };`));
    const registry = new TaskRegistry().useSources(
      { sources: { a: { root: path.join(tmp, 'a') } } },
      { classPathCandidates: (p) => [`dist/${p}.ts`] },
    );
    const Foo = await registry.resolve('a:tasks.Foo');
    expect((await new Foo({}, {}).run()).data).toEqual({ dist: true });
  });

  it('loads a .ts file target from the source, and points other files at task: shell', async () => {
    write(path.join(tmp, 'a', 'scripts', 'gen.ts'), taskFile('Gen', `return { success: true, data: { gen: true } };`));
    write(path.join(tmp, 'a', 'bake.ps1'), 'Write-Host hi');
    const registry = new TaskRegistry({ sources: { a: { root: path.join(tmp, 'a') } } }).register('bake.ps1', HostEcho);
    const Gen = await registry.resolve('a:scripts/gen.ts');
    expect((await new Gen({}, {}).run()).data).toEqual({ gen: true });
    await expect(new TaskRegistry({ sources: { a: { root: path.join(tmp, 'a') } } }).resolve('a:bake.ps1')).rejects.toThrow(
      /Source "a" .*"bake\.ps1" is a \.ps1 file.*task: shell/,
    );
    await expect(registry.resolve('a:missing.ts')).rejects.toThrow(/Source "a" .*no file/);
  });

  it('loads class paths from a fetched source, with no trust switch', async () => {
    const repo = path.join(tmp, 'repo');
    write(
      path.join(repo, M),
      `tasks:\n  foo:\n    class_path: tasks.Foo\n  gone:\n    class_path: tasks.Gone\n`,
    );
    write(path.join(repo, 'tasks', 'Foo.ts'), taskFile('Foo', `return { success: true, data: { fetched: true } };`));
    git(repo, 'init', '-q');
    git(repo, 'add', '.');
    git(repo, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'init');
    git(repo, 'tag', 'v1');
    const url = pathToFileURL(repo).href;

    const loaded = await loadSources(EngineConfigSchema.parse({ sources: { ext: { git: url, tag: 'v1' } } }), {
      configDir: tmp,
      filename: M,
      cacheDir: path.join(tmp, 'cache'),
    });
    expect(loaded.sources.ext!.origin.kind).toBe('git');
    const registry = new TaskRegistry().useSources(loaded);
    const runner = new FlowRunner({ tasks: loaded.config.tasks, flows: {}, registry, context: {} });
    expect((await runner.runTask('ext:foo')).data).toEqual({ fetched: true });

    const gone = await runner.runTask('ext:gone');
    expect(gone.success).toBe(false);
    expect(gone.error!.message).toContain(`Source "ext" (${url}, tag v1 at ${loaded.sources.ext!.commit!.slice(0, 12)})`);
  });
});

describe('names from code resolve in the caller scope', () => {
  it("this.call('deploy') inside a source task resolves the source's deploy", async () => {
    const { runner } = await libRunner();
    const r = await runner.runTask('lib:release');
    expect(r.data).toMatchObject({ got: { who: 'lib' } });
    expect((await runner.runTask('deploy')).data).toEqual({ who: 'host' });
  });

  it("ctx.step('deploy') inside a source task runs the source's deploy, recorded by identity", async () => {
    const { runner } = await libRunner();
    const res = await runner.run({ flowName: 'lib:fan' });
    expect(res.success).toBe(true);
    const fan = res.steps[0]!.result!;
    expect(fan.data).toEqual({ got: { who: 'lib' } });
    expect(fan.children!.map((c) => c.name)).toEqual(['lib:deploy']);
  });

  it('a host-registered task invoked by a source step runs in that source', async () => {
    const { runner } = await libRunner();
    const res = await runner.run({ flowName: 'lib:call-host' });
    expect(res.steps[0]!.name).toBe('lib:caller');
    expect(res.steps[0]!.result!.data).toEqual({ got: { who: 'lib' } });
  });

  it('rolls a source task back in the scope its record was created in', async () => {
    const { runner } = await libRunner();
    const res = await runner.run({ flowName: 'lib:ship' });
    expect(res.success).toBe(false);
    expect(res.rollback).toMatchObject({ attempted: 1, succeeded: 1 });
    expect(undo()).toEqual(['lib']);
    expect(res.steps[0]!.result!.rollback).toEqual({ taskName: 'undeploy', payload: { id: 1 }, scope: 'lib' });
  });

  it("this.call inside a nested A:B source resolves in A:B", async () => {
    const { runner } = await libRunner();
    expect((await runner.runTask('lib:util:relay')).data).toEqual({ got: { who: 'util' } });
  });

  it('hook steps in a source flow run in the source', async () => {
    const { runner } = await libRunner();
    const res = await runner.run({ flowName: 'lib:hooked' });
    expect(res.success).toBe(true);
    expect(res.hookErrors).toBeUndefined();
    // finally: tidy → this.call('undeploy') → lib:undeploy, not the host's undeploy.
    expect(undo()).toEqual(['lib']);
  });

  it("a source agent's task tools and sub-agents run in the source", async () => {
    const { runner } = await libRunner();
    const r = await runner.runTask('lib:helper', { prompt: 'go' });
    expect(r.error?.message).toBeUndefined();
    expect(r.success).toBe(true);
    // undo → lib:undeploy; sub → lib:worker → tidy → this.call('undeploy') → lib:undeploy.
    expect(undo()).toEqual(['lib', 'lib']);
  });

  it("plan-mode composite expansion names children in the composite's scope", async () => {
    const { runner } = await libRunner();
    const plan = await runner.run({ flowName: 'lib:fan', plan: true, expandComposites: true });
    expect(plan.steps.map((s) => s.name)).toEqual(['lib:fanout', 'lib:deploy']);
  });

  it('a host caller may use an alias', async () => {
    const { runner } = await libRunner({ pretty: 'lib:release' });
    expect((await runner.runTask('pretty')).data).toMatchObject({ got: { who: 'lib' } });
    expect((await runner.describeTask('pretty')).class_path).toBe('lib:tasks/Release');
  });
});

describe('fallbacks to tasks registered in code', () => {
  it('are decided from the loaded config and listed', async () => {
    const { runner, registry, loaded } = await libRunner();
    const expected = [
      { name: 'lib:caller', source: 'lib', task: 'caller' },
      { name: 'lib:echo', source: 'lib', task: 'echo' },
    ];
    expect(runner.fallbacks).toEqual(expected);
    expect(findSourceFallbacks(loaded, registry.registeredNames())).toEqual(expected);
  });

  it('run under the identity the loader wrote, so step references bind', async () => {
    const { runner } = await libRunner();
    const res = await runner.run({ flowName: 'lib:shout' });
    expect(res.success).toBe(true);
    expect(res.steps.map((s) => s.name)).toEqual(['lib:echo', 'lib:release']);
    expect(res.steps[0]!.result!.data).toEqual({ x: 'echoed', msg: 'hi' });
    expect(res.steps[1]!.result!.data).toMatchObject({ from: 'echoed' });
  });

  it('are marked by plan, preflight, describeFlow and describeTask', async () => {
    const { runner } = await libRunner();
    const plan = await runner.run({ flowName: 'lib:shout', plan: true });
    expect(plan.steps.map((s) => (s as { fallback?: string }).fallback)).toEqual(['echo', undefined]);
    const pre = await runner.preflight('lib:shout');
    expect(pre.steps.map((s) => s.fallback)).toEqual(['echo', undefined]);
    expect(runner.describeFlow('lib:shout').steps[0]!.fallback).toBe('echo');
    const d = await runner.describeTask('lib:echo');
    expect(d).toMatchObject({ name: 'lib:echo', class_path: 'lib:echo', fallback: 'echo' });
    expect((await runner.describeTask('lib:deploy')).fallback).toBeUndefined();
  });
});

describe('nested source names (A:B:)', () => {
  it('plan, preflight and describe work on A:B: names', async () => {
    const { runner } = await libRunner();

    const plan = await runner.run({ flowName: 'lib:util:go', plan: true });
    expect(plan.success).toBe(true);
    expect(plan.steps.map((s) => s.name)).toEqual(['lib:util:deploy']);

    const nested = await runner.run({ flowName: 'lib:nested', plan: true, expandNestedFlows: true });
    expect(nested.steps.map((s) => s.name)).toEqual(['lib:util:go', 'lib:util:deploy']);

    const pre = await runner.preflight('lib:nested');
    expect(pre.ok).toBe(true);
    expect(pre.steps.map((s) => [s.name, s.path, s.status])).toEqual([
      ['lib:util:go', '1', 'run'],
      ['lib:util:deploy', '1/1', 'run'],
    ]);

    expect(runner.describeFlow('lib:util:go')).toMatchObject({
      name: 'lib:util:go',
      description: "Util's flow",
      steps: [{ name: 'lib:util:deploy' }],
    });
    expect(await runner.describeTask('lib:util:deploy')).toMatchObject({
      name: 'lib:util:deploy',
      class_path: 'lib:util:tasks.Deploy',
      description: 'Deploy from util',
    });

    const run = await runner.run({ flowName: 'lib:nested' });
    expect(run.success).toBe(true);
    expect(run.steps[0]!.nestedSteps![0]!.result!.data).toEqual({ who: 'util' });
  });
});
