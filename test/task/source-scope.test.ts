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
import { BaseTask, type TaskResult } from '../../src/task/base-task.js';
import { ShellTask, findWindowsBash } from '../../src/task/shell-task.js';

const M = 'flowkit.yml';
const baseTaskUrl = pathToFileURL(path.resolve('src/task/base-task.ts')).href;

let tmp: string;
beforeEach(() => {
  // Inside the project root: vitest will not import modules from os.tmpdir().
  const root = path.resolve('node_modules', '.cache');
  fs.mkdirSync(root, { recursive: true });
  tmp = fs.mkdtempSync(path.join(root, 'flowkit-source-scope-'));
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
flows:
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

const UTIL_YML = `
tasks:
  noop:
    class_path: probe
`;

function writeLib(): void {
  const lib = path.join(tmp, 'lib');
  write(path.join(lib, M), LIB_YML);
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
    .register('shell', ShellTask as unknown as TaskConstructor)
    .register('probe', Probe);
  const profile = opts.withContextFor === false ? {} : { contextFor };
  const loaded = await loadSources(host, {
    configDir: tmp,
    filename: M,
    profile,
    registeredTasks: registry.listRegistered(),
  });
  registry.useSources(loaded, profile);
  const runner = new FlowRunner({
    tasks: loaded.config.tasks,
    flows: loaded.config.flows,
    registry,
    context: { shared: 'host' },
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

  it('ShellTask: an explicit cwd wins over projectDir', async () => {
    const out = path.join(tmp, 'other');
    fs.mkdirSync(out);
    const viaProject = await new ShellTask({ projectDir: out }, { command: PRINT_CWD }).run();
    expect(real(viaProject.data!.output as string)).toBe(real(out));
    const explicit = await new ShellTask({ projectDir: out }, { command: PRINT_CWD, cwd: tmp }).run();
    expect(real(explicit.data!.output as string)).toBe(real(tmp));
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
      process.env.PATH = 'C:\\Windows\\System32';
      try {
        const res = await runner.run({ flowName: 'lib:script' });
        expect(res.success).toBe(false);
        const msg = res.steps[0]!.result!.error!.message;
        expect(msg).toContain('hello.sh');
        expect(msg).toContain('no bash was found on PATH');
        expect(msg).toContain('task: shell');
      } finally {
        process.env.PATH = saved;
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
});
