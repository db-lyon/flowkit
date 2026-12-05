import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { loadSources } from '../../src/config/sources.js';
import type { LoadedSource } from '../../src/config/sources-types.js';
import { EngineConfigSchema } from '../../src/config/schema.js';
import { TaskRegistry, type TaskConstructor } from '../../src/task/registry.js';
import { FlowRunner } from '../../src/flow/runner.js';
import { BaseTask, type TaskContext, type TaskResult } from '../../src/task/base-task.js';
import type { LLMProvider } from '../../src/task/llm-provider.js';
import { ShellTask, findWindowsBash } from '../../src/task/shell-task.js';

const M = 'flowkit.yml';
const baseTaskUrl = pathToFileURL(path.resolve('src/task/base-task.ts')).href;

let tmp: string;
beforeEach(() => {
  // Inside the project root: vitest will not import modules from os.tmpdir().
  const root = path.resolve('node_modules', '.cache');
  fs.mkdirSync(root, { recursive: true });
  tmp = fs.mkdtempSync(path.join(root, 'flowkit-source-scope-'));
  (globalThis as { __seen?: Seen[] }).__seen = [];
});
afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

function write(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

function taskFile(name: string, body: string): string {
  return `
import { BaseTask } from '${baseTaskUrl}';
export default class ${name} extends BaseTask {
  get taskName() { return '${name}'; }
  async execute() { ${body} }
}
`;
}

/** Reports what its context carries. Registered in code, so sources fall back to it. */
class Probe extends BaseTask {
  get taskName() {
    return 'probe';
  }
  async execute(): Promise<TaskResult> {
    const c = this.ctx;
    return {
      success: true,
      data: {
        hasProjectDir: 'projectDir' in c,
        projectDir: c.projectDir,
        shared: c.shared,
        hasLibOnly: 'libOnly' in c,
        utilOnly: c.utilOnly,
        scope: c.taskReferenceContext?.scope,
        options: this.options,
      },
    };
  }
}

type Seen = {
  who: string;
  hasProjectDir: boolean;
  projectDir?: unknown;
  shared?: unknown;
  hasLibOnly: boolean;
  phase?: string;
  scope?: string;
  output?: unknown;
};
const seen = () => ((globalThis as { __seen?: Seen[] }).__seen ??= []);

function snapshot(who: string, c: TaskContext): Seen {
  return {
    who,
    hasProjectDir: 'projectDir' in c,
    projectDir: c.projectDir,
    shared: c.shared,
    hasLibOnly: 'libOnly' in c,
    phase: (c as { executionPhase?: string }).executionPhase,
    scope: c.taskReferenceContext?.scope,
  };
}

/** Records the context it ran with on `globalThis.__seen`. */
class Recorder extends BaseTask {
  get taskName() {
    return 'record';
  }
  async execute(): Promise<TaskResult> {
    seen().push(snapshot(String(this.options.who ?? 'record'), this.ctx));
    return { success: true };
  }
}

/** ShellTask that also records its context and output. */
class RecordingShell extends ShellTask {
  async execute(): Promise<TaskResult> {
    const r = await super.execute();
    seen().push({ ...snapshot('shell', this.ctx), output: r.data?.output });
    return r;
  }
}

const bashAvailable =
  process.platform === 'win32'
    ? findWindowsBash() !== undefined
    : spawnSync('bash', ['--version'], { stdio: 'ignore' }).status === 0;

const PRINT_CWD = 'node -e "process.stdout.write(process.cwd())"';

const HOST_YML = {
  sources: { lib: { path: 'lib' } },
  tasks: {
    // An override: the host's options deep-merge over lib's probe-task.
    'lib:probe-task': { options: { from: 'host' } },
    // Host-scope tasks lib reaches through the aliases in `HOST_ALIASES`.
    'host-record': { class_path: 'record', options: { who: 'host-record' } },
    'host-shell-task': { class_path: 'shell', options: { command: PRINT_CWD } },
  },
  flows: {
    'host-shell': { steps: { 1: { task: 'shell', options: { command: PRINT_CWD } } } },
    'host-probe': { steps: { 1: { task: 'probe' } } },
  },
};

const LIB_YML = `
sources:
  util:
    path: util
tasks:
  probe-task:
    class_path: probe
    options:
      from: lib
  call-util:
    class_path: tasks.CallUtil
  step-util:
    class_path: tasks.StepUtil
  call-host:
    class_path: tasks.CallHost
  deploy:
    class_path: tasks.Deploy
  fail:
    class_path: tasks.Fail
  undo:
    class_path: record
    options:
      who: undo
  tidy:
    class_path: record
    options:
      who: tidy
flows:
  ship:
    rollback_on_failure: true
    steps:
      1:
        task: deploy
      2:
        task: fail
  hooked:
    steps:
      1:
        task: tidy
    finally:
      - task: tidy
        options:
          who: finally-hook
  build:
    steps:
      1:
        task: shell
        options:
          command: ${PRINT_CWD}
  probe:
    steps:
      1:
        task: probe
  script:
    steps:
      1:
        task: scripts/hello.sh
  script-command:
    steps:
      1:
        task: scripts/hello.sh
        options:
          command: echo nope
`;

const LIB_AGENTS_YML = `
agents:
  helper:
    system: LIBAGENT
    budget:
      tokenBudget: 100000
    tools:
      - name: hp
        task: hostprobe
      - name: hs
        task: hostshell
      - name: rec
        task: tidy
`;

/** Names lib uses that resolve, through aliases, to host-scope tasks. */
const HOST_ALIASES = { 'lib:hostprobe': 'host-record', 'lib:hostshell': 'host-shell-task' };

/** LIBAGENT calls `hp`, `hs` and `rec` once, then stops. */
function agentProvider(): LLMProvider {
  let n = 0;
  return {
    async complete() {
      if (n++ > 0) return { text: 'done', finishReason: 'stop' };
      return {
        text: '',
        finishReason: 'tool_use',
        toolCalls: [
          { id: '1', name: 'hp', arguments: {} },
          { id: '2', name: 'hs', arguments: {} },
          { id: '3', name: 'rec', arguments: {} },
        ],
      };
    },
  };
}

const UTIL_YML = `
tasks:
  noop:
    class_path: probe
`;

function writeLib(): void {
  const lib = path.join(tmp, 'lib');
  write(path.join(lib, M), LIB_YML + LIB_AGENTS_YML);
  write(path.join(lib, 'tasks', 'CallHost.ts'), taskFile('CallHost', `await this.call('hostshell'); return this.call('hostprobe');`));
  write(
    path.join(lib, 'tasks', 'Deploy.ts'),
    taskFile('Deploy', `return { success: true, rollback: { taskName: 'undo', payload: {} } };`),
  );
  write(path.join(lib, 'tasks', 'Fail.ts'), taskFile('Fail', `return { success: false, error: new Error('boom') };`));
  write(path.join(lib, 'tasks', 'CallUtil.ts'), taskFile('CallUtil', `return this.call('util:probe');`));
  write(path.join(lib, 'tasks', 'StepUtil.ts'), taskFile('StepUtil', `return this.step('util:probe');`));
  write(path.join(lib, 'scripts', 'hello.sh'), 'echo "hello from $(basename "$PWD")"\n');
  write(path.join(lib, 'util', M), UTIL_YML);
}

const contextFor = (source: LoadedSource) =>
  source.name === 'lib'
    ? { shared: 'lib', libOnly: true, manifest: path.basename(source.manifestPath) }
    : { utilOnly: source.name };

async function setup(opts: { withContextFor?: boolean } = {}) {
  writeLib();
  const host = EngineConfigSchema.parse(HOST_YML);
  const registry = new TaskRegistry({ baseDir: tmp })
    .register('shell', RecordingShell as unknown as TaskConstructor)
    .register('probe', Probe)
    .register('record', Recorder);
  const profile = opts.withContextFor === false ? {} : { contextFor };
  const loaded = await loadSources(host, {
    configDir: tmp,
    filename: M,
    profile,
    registeredTasks: registry.listRegistered(),
  });
  registry.useSources({ ...loaded, aliases: { ...loaded.aliases, ...HOST_ALIASES } }, profile);
  const runner = new FlowRunner({
    tasks: loaded.config.tasks,
    flows: loaded.config.flows,
    agents: loaded.config.agents,
    registry,
    context: { shared: 'host', llm: agentProvider() },
  });
  return { runner, registry, loaded };
}

const real = (p: string) => fs.realpathSync(p);

describe('projectDir and ShellTask cwd', () => {
  it('runs a shell step in a source in the source root', async () => {
    const { runner, loaded } = await setup();
    const res = await runner.run({ flowName: 'lib:build' });
    expect(res.success).toBe(true);
    expect(res.steps[0]!.name).toBe('lib:shell');
    expect(real(res.steps[0]!.result!.data!.output as string)).toBe(real(loaded.sources.lib!.root));
  });

  it('leaves a host shell step in the process working directory, with no projectDir', async () => {
    const { runner } = await setup();
    const res = await runner.run({ flowName: 'host-shell' });
    expect(res.success).toBe(true);
    expect(real(res.steps[0]!.result!.data!.output as string)).toBe(real(process.cwd()));
    const probe = await runner.run({ flowName: 'host-probe' });
    expect(probe.steps[0]!.result!.data).toMatchObject({ hasProjectDir: false, shared: 'host', hasLibOnly: false });
  });

  it('ShellTask: projectDir is the default cwd only in a source scope; an explicit cwd wins', async () => {
    const out = path.join(tmp, 'other');
    fs.mkdirSync(out);
    const inSource = { projectDir: out, taskReferenceContext: { steps: [], scope: 'lib' } };
    const viaProject = await new ShellTask(inSource, { command: PRINT_CWD }).run();
    expect(real(viaProject.data!.output as string)).toBe(real(out));
    const explicit = await new ShellTask(inSource, { command: PRINT_CWD, cwd: tmp }).run();
    expect(real(explicit.data!.output as string)).toBe(real(tmp));
    const noScope = await new ShellTask({ projectDir: out }, { command: PRINT_CWD }).run();
    expect(real(noScope.data!.output as string)).toBe(real(process.cwd()));
  });
});

describe('contextFor', () => {
  it("merges the source's values into tasks running in it, not into host tasks", async () => {
    const { runner, loaded } = await setup();
    const res = await runner.run({ flowName: 'lib:probe' });
    expect(res.steps[0]!.result!.data).toMatchObject({
      projectDir: loaded.sources.lib!.root,
      shared: 'lib',
      hasLibOnly: true,
      scope: 'lib',
    });
    const host = await runner.runTask('probe');
    expect(host.data).toMatchObject({ hasProjectDir: false, shared: 'host', hasLibOnly: false });
  });

  it('receives the LoadedSource, once per source', async () => {
    const { registry, loaded } = await setup();
    // `manifest` comes from `source.manifestPath`, a LoadedSource field.
    expect(registry.scopeContext('lib')).toEqual({
      shared: 'lib',
      libOnly: true,
      manifest: M,
      projectDir: loaded.sources.lib!.root,
    });
    expect(registry.scopeContext('lib')).toBe(registry.scopeContext('lib'));
    expect(registry.scopeContext('')).toEqual({});
    expect(registry.scopeContext('nope')).toEqual({});
  });

  it("does not leak the caller scope's values into a callee in another scope (call)", async () => {
    const { runner, loaded } = await setup();
    const res = await runner.runTask('lib:call-util');
    expect(res.success).toBe(true);
    expect(res.data).toMatchObject({
      projectDir: loaded.sources['lib:util']!.root,
      // lib set `shared`; util does not, so the host's value comes back.
      shared: 'host',
      hasLibOnly: false,
      utilOnly: 'lib:util',
      scope: 'lib:util',
    });
  });

  it("does not leak the caller scope's values into a child in another scope (ctx.step)", async () => {
    const { runner, loaded } = await setup();
    const res = await runner.runTask('lib:step-util');
    expect(res.success).toBe(true);
    expect(res.data).toMatchObject({
      projectDir: loaded.sources['lib:util']!.root,
      shared: 'host',
      hasLibOnly: false,
      utilOnly: 'lib:util',
    });
  });

  it('outside a runner, a call into another scope swaps the scope values', async () => {
    const { registry, loaded } = await setup();
    const task = await registry.create(
      'lib:tasks.CallUtil',
      { registry, ...registry.scopeContext('lib'), taskReferenceContext: { steps: [], scope: 'lib' } },
      {},
    );
    const res = await task.run();
    expect(res.success).toBe(true);
    expect(res.data).toMatchObject({
      projectDir: loaded.sources['lib:util']!.root,
      hasLibOnly: false,
      utilOnly: 'lib:util',
      scope: 'lib:util',
    });
    expect((res.data as { shared?: unknown }).shared).toBeUndefined();
  });

  it('without contextFor, a source task still gets projectDir', async () => {
    const { runner, loaded } = await setup({ withContextFor: false });
    const res = await runner.run({ flowName: 'lib:probe' });
    expect(res.steps[0]!.result!.data).toMatchObject({
      projectDir: loaded.sources.lib!.root,
      shared: 'host',
      hasLibOnly: false,
    });
  });
});

describe('a host projectDir does not move shell', () => {
  it('a host with no sources and context.projectDir runs shell in the process cwd', async () => {
    const elsewhere = path.join(tmp, 'elsewhere');
    fs.mkdirSync(elsewhere);
    const cfg = EngineConfigSchema.parse({
      flows: { f: { steps: { 1: { task: 'shell', options: { command: PRINT_CWD } } } } },
    });
    const registry = new TaskRegistry({ baseDir: tmp }).register('shell', ShellTask as unknown as TaskConstructor);
    const runner = new FlowRunner({ tasks: cfg.tasks, flows: cfg.flows, registry, context: { projectDir: elsewhere } });
    const res = await runner.run({ flowName: 'f' });
    expect(res.success).toBe(true);
    expect(real(res.steps[0]!.result!.data!.output as string)).toBe(real(process.cwd()));
  });

  it('a source task calling back into host scope runs host shell in the process cwd, with host values', async () => {
    const { runner } = await setup();
    const res = await runner.runTask('lib:call-host');
    expect(res.success).toBe(true);
    const [shell, rec] = seen();
    expect(shell).toMatchObject({ who: 'shell', hasProjectDir: false, hasLibOnly: false, shared: 'host' });
    expect(shell!.scope).toBeUndefined();
    expect(real(shell!.output as string)).toBe(real(process.cwd()));
    expect(rec).toMatchObject({ who: 'host-record', hasProjectDir: false, hasLibOnly: false, shared: 'host' });
  });
});

describe('scope values on hooks, rollback and agents', () => {
  it("a rollback record created in lib runs its task with lib's values", async () => {
    const { runner, loaded } = await setup();
    const res = await runner.run({ flowName: 'lib:ship' });
    expect(res.success).toBe(false);
    expect(res.rollback).toMatchObject({ attempted: 1, succeeded: 1 });
    expect(seen()).toEqual([
      expect.objectContaining({
        who: 'undo',
        phase: 'rollback',
        projectDir: loaded.sources.lib!.root,
        shared: 'lib',
        hasLibOnly: true,
        scope: 'lib',
      }),
    ]);
  });

  it("a hook step in a source flow runs with the source's values", async () => {
    const { runner, loaded } = await setup();
    const res = await runner.run({ flowName: 'lib:hooked' });
    expect(res.success).toBe(true);
    const hook = seen().find((s) => s.who === 'finally-hook');
    expect(hook).toMatchObject({
      phase: 'finally',
      projectDir: loaded.sources.lib!.root,
      shared: 'lib',
      hasLibOnly: true,
      scope: 'lib',
    });
  });

  it('an agent in lib: its lib tool gets lib values; a host-scope tool drops them and sees the host values', async () => {
    const { runner, loaded } = await setup();
    const res = await runner.runTask('lib:helper', { prompt: 'go' });
    expect(res.success).toBe(true);
    const byWho = Object.fromEntries(seen().map((s) => [s.who, s]));
    expect(byWho['host-record']).toMatchObject({ hasProjectDir: false, hasLibOnly: false, shared: 'host' });
    expect(byWho['host-record']!.scope).toBeUndefined();
    expect(byWho.shell).toMatchObject({ hasProjectDir: false, hasLibOnly: false, shared: 'host' });
    expect(real(byWho.shell!.output as string)).toBe(real(process.cwd()));
    expect(byWho.tidy).toMatchObject({
      projectDir: loaded.sources.lib!.root,
      shared: 'lib',
      hasLibOnly: true,
      scope: 'lib',
    });
  });
});

describe('overrides', () => {
  it('an overridden source task still runs in the source', async () => {
    const { runner, loaded } = await setup();
    const res = await runner.runTask('lib:probe-task');
    expect(res.success).toBe(true);
    expect(res.data).toMatchObject({
      projectDir: loaded.sources.lib!.root,
      shared: 'lib',
      scope: 'lib',
      options: { from: 'host' },
    });
  });
});

describe('.sh script targets', () => {
  it.skipIf(!bashAvailable)('runs a .sh target with bash in the source root', async () => {
    const { runner } = await setup();
    const res = await runner.run({ flowName: 'lib:script' });
    expect(res.steps[0]!.name).toBe('lib:scripts/hello.sh');
    expect(res.success).toBe(true);
    expect(res.steps[0]!.result!.data!.output).toBe('hello from lib');
  });

  it('rejects a command option on a .sh target', async () => {
    const { runner } = await setup();
    const res = await runner.run({ flowName: 'lib:script-command' });
    expect(res.success).toBe(false);
    expect(res.steps[0]!.result!.error!.message).toMatch(
      /Source "lib".*scripts\/hello\.sh.*remove the "command" option/,
    );
  });

  it.skipIf(process.platform !== 'win32')(
    'on Windows without bash on PATH, fails naming the script and pointing at task: shell',
    async () => {
      const { runner } = await setup();
      const saved = process.env.PATH;
      const savedProgramFiles = process.env.ProgramFiles;
      process.env.PATH = 'C:\\Windows\\System32';
      process.env.ProgramFiles = path.join(tmp, 'no-program-files');
      try {
        const res = await runner.run({ flowName: 'lib:script' });
        expect(res.success).toBe(false);
        const msg = res.steps[0]!.result!.error!.message;
        expect(msg).toContain('hello.sh');
        expect(msg).toContain('no bash was found on PATH');
        expect(msg).toContain('task: shell');
      } finally {
        process.env.PATH = saved;
        process.env.ProgramFiles = savedProgramFiles;
      }
    },
  );

  it.skipIf(process.platform !== 'win32')('findWindowsBash skips the WSL launchers', () => {
    const dir = path.join(tmp, 'WindowsApps');
    write(path.join(dir, 'bash.exe'), '');
    const git = path.join(tmp, 'git-bin');
    write(path.join(git, 'bash.exe'), '');
    expect(findWindowsBash({ PATH: dir, SystemRoot: 'C:\\Windows' })).toBeUndefined();
    expect(findWindowsBash({ PATH: `${dir};${git}`, SystemRoot: 'C:\\Windows' })).toBe(
      path.win32.join(git, 'bash.exe'),
    );
  });

  it.skipIf(process.platform !== 'win32')(
    'findWindowsBash finds Git Bash from a default install that puts only Git\\cmd on PATH',
    () => {
      // A Git for Windows tree: cmd\git.exe on PATH, bash in bin\ and usr\bin\.
      const gitRoot = path.join(tmp, 'Program Files', 'Git');
      write(path.join(gitRoot, 'cmd', 'git.exe'), '');
      write(path.join(gitRoot, 'usr', 'bin', 'bash.exe'), '');
      const cmd = path.join(gitRoot, 'cmd');
      const none = path.join(tmp, 'none');
      expect(findWindowsBash({ PATH: cmd, SystemRoot: 'C:\\Windows', ProgramFiles: none })).toBe(
        path.win32.join(gitRoot, 'usr', 'bin', 'bash.exe'),
      );
      write(path.join(gitRoot, 'bin', 'bash.exe'), '');
      expect(findWindowsBash({ Path: `${cmd}\\`, SystemRoot: 'C:\\Windows', ProgramFiles: none })).toBe(
        path.win32.join(gitRoot, 'bin', 'bash.exe'),
      );
      // Nothing on PATH: %ProgramFiles%\Git\bin\bash.exe.
      expect(
        findWindowsBash({ PATH: none, SystemRoot: 'C:\\Windows', ProgramFiles: path.join(tmp, 'Program Files') }),
      ).toBe(path.win32.join(gitRoot, 'bin', 'bash.exe'));
      expect(findWindowsBash({ PATH: none, SystemRoot: 'C:\\Windows', ProgramFiles: none })).toBeUndefined();
      // The WSL launchers stay skipped.
      const apps = path.join(tmp, 'WindowsApps');
      write(path.join(apps, 'bash.exe'), '');
      expect(findWindowsBash({ PATH: apps, SystemRoot: 'C:\\Windows', ProgramFiles: none })).toBeUndefined();
    },
  );
});
