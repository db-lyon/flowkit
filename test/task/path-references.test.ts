import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadSources } from '../../src/config/sources.js';
import { EngineConfigSchema } from '../../src/config/schema.js';
import { TaskRegistry, type TaskConstructor } from '../../src/task/registry.js';
import { FlowRunner } from '../../src/flow/runner.js';
import { BaseTask, type TaskResult } from '../../src/task/base-task.js';
import { resolveReferences } from '../../src/references.js';

const M = 'flowkit.yml';
const baseTaskUrl = pathToFileURL(path.resolve('src/task/base-task.ts')).href;

let tmp: string;
beforeEach(() => {
  const root = path.resolve('node_modules', '.cache');
  fs.mkdirSync(root, { recursive: true });
  tmp = fs.mkdtempSync(path.join(root, 'flowkit-path-refs-'));
});
afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

function write(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

/** Returns the options it was given, references resolved. */
class Probe extends BaseTask {
  get taskName() {
    return 'probe';
  }
  async execute(): Promise<TaskResult> {
    ran.push(this.options);
    return { success: true, data: { options: this.options } };
  }
}

/** Options of every Probe run, in order. Hook steps report no result, so tests read this. */
const ran: Record<string, unknown>[] = [];

/** Host composite: runs a child task and a child flow with code-written paths. */
class Stepper extends BaseTask {
  get taskName() {
    return 'stepper';
  }
  async execute(): Promise<TaskResult> {
    const a = await this.step('probe', { f: '${path.x}' });
    const b = await this.step({ flow: String(this.options.flowName) }, { f: '${path.x}' });
    return { success: a.success && b.success };
  }
}

/** Every step that finished, in order, with the options its task saw. */
type Finished = { name: string; options: Record<string, unknown> | undefined };

const HOST = {
  sources: { lib: { path: 'lib' }, app: { path: 'app', manifest: 'inner/flowkit.yml' } },
  tasks: {
    // An override written in the host: its bare ${path.x} is the host's.
    'lib:pt': { options: { o: '${path.x}', p: '${path.lib:x}' } },
  },
  flows: {
    h: {
      steps: {
        1: {
          task: 'probe',
          options: {
            a: '${path.x}',
            b: '${path.lib:x}',
            c: '${path.host}',
            d: '${path.host:y.z/f.txt}',
            bare: 'rel/bare.txt',
            nested: '${path.lib:util:u.tar.gz}',
            embedded: 'run ${path.lib:s/b.sh} now',
            appRoot: '${path.app:q}',
          },
        },
      },
    },
    'h-escape': { steps: { 1: { task: 'probe', options: { a: '${path.lib:../outside.txt}' } } } },
    'h-escape-host': { steps: { 1: { task: 'probe', options: { a: '${path.host:../outside.txt}' } } } },
    'h-unknown': { steps: { 1: { task: 'probe', options: { a: '${path.nope:x}' } } } },
    'h-pt': { steps: { 1: { task: 'lib:pt' } } },
    'h-step': {
      steps: { 1: { task: 'lib:pt', options: { f: '${path.x}', g: '${path.lib:x}' } } },
    },
    'h-hook': {
      steps: { 1: { task: 'probe', options: { f: 'main' } } },
      on_success: [{ task: 'lib:pt', options: { f: '${path.x}' } }],
    },
    // Flow-level override: keyed by the child flow's task names.
    'h-override': {
      steps: { 1: { flow: 'lib:pf', options: { 'lib:probe': { f: '${path.x}' } } } },
    },
    hpf: { steps: { 1: { task: 'probe' } } },
    'h-stepper': { steps: { 1: { task: 'stepper', options: { flowName: 'hpf' } } } },
    'h-lib-stepper': { steps: { 1: { task: 'lib:stepper' } } },
  },
};

const LIB = `
sources:
  util:
    path: util
tasks:
  pt:
    class_path: probe
  caller:
    class_path: tasks.Caller
  stepper:
    class_path: tasks.LibStepper
flows:
  pf:
    steps:
      1:
        task: probe
  s:
    steps:
      1:
        task: probe
        options:
          a: \${path.x}
          b: \${path.util:x}
          c: \${path.host:h.txt}
          d: \${path.host}
          dotted: \${path.v1.2/f.txt}
  s-escape:
    steps:
      1:
        task: probe
        options:
          a: \${path.../escape.txt}
  s-host-escape:
    steps:
      1:
        task: probe
        options:
          a: \${path.host:../escape.txt}
`;

const APP = `
tasks:
  noop:
    class_path: probe
flows:
  a:
    steps:
      1:
        task: probe
        options:
          inRoot: \${path.r.txt}
          inBoundary: \${path.../top.txt}
          outside: \${path.../../x.txt}
`;

async function setup(opts: { hostDir?: boolean } = {}) {
  write(path.join(tmp, 'lib', M), LIB);
  write(
    path.join(tmp, 'lib', 'tasks', 'Caller.ts'),
    `import { BaseTask } from '${baseTaskUrl}';
export default class Caller extends BaseTask {
  get taskName() { return 'caller'; }
  async execute() { return this.call('util:noop', { f: '\${path.x}', g: '\${path.util:y}' }); }
}
`,
  );
  write(
    path.join(tmp, 'lib', 'tasks', 'LibStepper.ts'),
    `import { BaseTask } from '${baseTaskUrl}';
export default class LibStepper extends BaseTask {
  get taskName() { return 'stepper'; }
  async execute() {
    const a = await this.step('probe', { f: '\${path.x}' });
    const b = await this.step({ flow: 'pf' }, { f: '\${path.x}' });
    return { success: a.success && b.success };
  }
}
`,
  );
  write(path.join(tmp, 'lib', 'util', M), 'tasks:\n  noop:\n    class_path: probe\n');
  write(path.join(tmp, 'app', 'inner', M), APP);
  const host = EngineConfigSchema.parse(HOST);
  const registry = new TaskRegistry({ baseDir: tmp })
    .register('probe', Probe)
    .register('stepper', Stepper as unknown as TaskConstructor);
  const finished: Finished[] = [];
  const loaded = await loadSources(host, {
    configDir: tmp,
    filename: M,
    registeredTasks: registry.listRegistered(),
  });
  registry.useSources(opts.hostDir === false ? { ...loaded, hostDir: undefined } : loaded);
  const runner = new FlowRunner({
    tasks: loaded.config.tasks,
    flows: loaded.config.flows,
    registry,
    context: {},
    hooks: {
      async afterStep(step, rec) {
        finished.push({ name: step.name, options: rec.result?.data?.options as Record<string, unknown> | undefined });
      },
    },
  });
  return { runner, registry, loaded, finished };
}

const abs = (...p: string[]) => path.resolve(tmp, ...p);
const norm = (p: unknown) => fs.realpathSync(path.dirname(String(p))) + path.sep + path.basename(String(p));

async function optionsOf(runner: FlowRunner, flowName: string): Promise<Record<string, unknown>> {
  const res = await runner.run({ flowName });
  if (!res.success) throw res.error ?? new Error('flow failed');
  return res.steps[0]!.result!.data!.options as Record<string, unknown>;
}

describe('${path...} in the host config', () => {
  it('resolves each table row; bare strings stay untouched', async () => {
    const { runner } = await setup();
    const o = await optionsOf(runner, 'h');
    expect(o.a).toBe(abs('x'));
    expect(o.b).toBe(abs('lib', 'x'));
    expect(o.c).toBe(abs());
    expect(o.d).toBe(abs('y.z', 'f.txt'));
    expect(o.bare).toBe('rel/bare.txt');
    expect(o.nested).toBe(abs('lib', 'util', 'u.tar.gz'));
    expect(o.embedded).toBe(`run ${abs('lib', 's', 'b.sh')} now`);
  });

  it("${path.B:x} for a source with a manifest in a subfolder is under that source's root", async () => {
    const { runner } = await setup();
    const o = await optionsOf(runner, 'h');
    expect(o.appRoot).toBe(abs('app', 'inner', 'q'));
  });

  it("an override's values resolve in the host's scope", async () => {
    const { runner } = await setup();
    const o = await optionsOf(runner, 'h-pt');
    expect(o.o).toBe(abs('x'));
    expect(o.p).toBe(abs('lib', 'x'));
  });

  it('rejects a path that leaves a source or the host folder', async () => {
    const { runner } = await setup();
    const a = await runner.run({ flowName: 'h-escape' });
    expect(a.success).toBe(false);
    expect(a.error?.message).toMatch(/\$\{path\.lib:\.\.\/outside\.txt\}.*outside source "lib"/);
    const b = await runner.run({ flowName: 'h-escape-host' });
    expect(b.success).toBe(false);
    expect(b.error?.message).toMatch(/outside the host config folder/);
  });

  it('rejects an unknown source and names the declared ones', async () => {
    const { runner } = await setup();
    const r = await runner.run({ flowName: 'h-unknown' });
    expect(r.success).toBe(false);
    expect(r.error?.message).toMatch(/unknown source "nope".*lib/);
  });
});

describe('${path...} inside a source', () => {
  it('resolves each table row', async () => {
    const { runner } = await setup();
    const o = await optionsOf(runner, 'lib:s');
    expect(o.a).toBe(abs('lib', 'x'));
    expect(o.b).toBe(abs('lib', 'util', 'x'));
    expect(o.c).toBe(abs('h.txt'));
    expect(o.d).toBe(abs());
  });

  it('keeps dots in file names', async () => {
    const { runner } = await setup();
    const o = await optionsOf(runner, 'lib:s');
    expect(o.dotted).toBe(abs('lib', 'v1.2', 'f.txt'));
  });

  it('rejects paths past the boundary, in a source and toward the host', async () => {
    const { runner } = await setup();
    const ok = await runner.run({ flowName: 'app:a' });
    expect(ok.success).toBe(false);
    expect(ok.error?.message).toMatch(/\$\{path\.app:\.\.\/\.\.\/x\.txt\}.*outside source "app"/);

    const esc = await runner.run({ flowName: 'lib:s-escape' });
    expect(esc.success).toBe(false);
    expect(esc.error?.message).toMatch(/outside source "lib"/);

    const hostEsc = await runner.run({ flowName: 'lib:s-host-escape' });
    expect(hostEsc.success).toBe(false);
    expect(hostEsc.error?.message).toMatch(/outside the host config folder/);
  });

  it('a path that stays inside the boundary but above the root resolves', async () => {
    const { registry } = await setup();
    expect(registry.resolvePath('../top.txt', 'app')).toBe(abs('app', 'top.txt'));
    expect(registry.resolvePath('r.txt', 'app')).toBe(abs('app', 'inner', 'r.txt'));
  });

  it('rejects an escape through a symlink', async () => {
    const { registry } = await setup();
    const outside = abs('outside-dir');
    fs.mkdirSync(outside);
    try {
      fs.symlinkSync(outside, abs('lib', 'link'), 'junction');
    } catch {
      return; // no permission to create links here
    }
    expect(() => registry.resolvePath('lib:link/new.txt', undefined)).toThrow(/outside source "lib"/);
  });
});

describe('the host folder must be known', () => {
  it('throws a clear error naming the reference and the option', async () => {
    const { runner } = await setup({ hostDir: false });
    const r = await runner.run({ flowName: 'h' });
    expect(r.success).toBe(false);
    // The loader wrote the host's bare ${path.x} as ${path.host:x}.
    expect(r.error?.message).toMatch(/\$\{path\.host:x\}.*hostDir/s);
  });

  it('FlowRunnerConfig.hostDir supplies it', async () => {
    const registry = new TaskRegistry().register('probe', Probe);
    const cfg = EngineConfigSchema.parse({
      flows: { f: { steps: { 1: { task: 'probe', options: { a: '${path.x}', b: '${path.host}' } } } } },
    });
    const runner = new FlowRunner({ tasks: cfg.tasks, flows: cfg.flows, registry, context: {}, hostDir: tmp });
    const o = await optionsOf(runner, 'f');
    expect(norm(o.a)).toBe(norm(abs('x')));
    expect(o.b).toBe(tmp);
  });

  it('a host without sources that never uses ${path...} is unaffected', async () => {
    const registry = new TaskRegistry().register('probe', Probe);
    const cfg = EngineConfigSchema.parse({
      flows: { f: { steps: { 1: { task: 'probe', options: { a: 'plain', b: '${env.X}' } } } } },
    });
    const runner = new FlowRunner({ tasks: cfg.tasks, flows: cfg.flows, registry, context: {} });
    const o = await optionsOf(runner, 'f');
    expect(o).toEqual({ a: 'plain', b: '${env.X}' });
  });

  it('resolveReferences without a resolver rejects a path reference', () => {
    expect(() => resolveReferences('${path.x}', { steps: [] })).toThrow(/\$\{path\.x\}.*hostDir/s);
  });
});

describe('path is a reserved namespace', () => {
  it('a host registering a path reference namespace gets an error at construction', () => {
    const cfg = EngineConfigSchema.parse({ flows: {} });
    expect(
      () =>
        new FlowRunner({
          tasks: cfg.tasks,
          flows: cfg.flows,
          registry: new TaskRegistry(),
          context: {},
          references: { path: { x: 1 } },
        }),
    ).toThrow(/reserved reference namespace/);
  });
});

describe('whose scope a bare ${path.x} belongs to', () => {
  it('host-written step options on a source task resolve under the host folder', async () => {
    const { runner } = await setup();
    const o = await optionsOf(runner, 'h-step');
    expect(o.f).toBe(abs('x'));
    expect(o.g).toBe(abs('lib', 'x'));
  });

  it('a host hook step on a source task keeps the host meaning', async () => {
    const { runner } = await setup();
    ran.length = 0;
    const res = await runner.run({ flowName: 'h-hook' });
    expect(res.success).toBe(true);
    // The main step ran first (f: 'main'); the on_success hook is lib:pt.
    expect(ran.map((o) => o.f)).toEqual(['main', abs('x')]);
  });

  it('a host flow-level override on a source flow keeps the host meaning', async () => {
    const { runner, finished } = await setup();
    const res = await runner.run({ flowName: 'h-override' });
    expect(res.success).toBe(true);
    expect(finished.find((s) => s.name === 'lib:probe')?.options).toMatchObject({ f: abs('x') });
  });

  it("ctx.step options resolve in the caller's scope, for a child task and a child flow", async () => {
    const { runner, finished } = await setup();
    const lib = await runner.run({ flowName: 'h-lib-stepper' });
    expect(lib.success).toBe(true);
    const inLib = finished.filter((s) => s.name === 'lib:probe');
    expect(inLib).toHaveLength(2);
    for (const s of inLib) expect(s.options).toMatchObject({ f: abs('lib', 'x') });

    finished.length = 0;
    const host = await runner.run({ flowName: 'h-stepper' });
    expect(host.success).toBe(true);
    const inHost = finished.filter((s) => s.name === 'probe');
    expect(inHost).toHaveLength(2);
    for (const s of inHost) expect(s.options).toMatchObject({ f: abs('x') });
  });

  it('run params against a source flow resolve under the host folder', async () => {
    const { runner } = await setup();
    const res = await runner.run({ flowName: 'lib:pf', params: { f: '${path.x}', g: '${path.lib:x}' } });
    expect(res.success).toBe(true);
    const o = res.steps[0]!.result!.data!.options as Record<string, unknown>;
    expect(o.f).toBe(abs('x'));
    expect(o.g).toBe(abs('lib', 'x'));
  });

  it('runTask options from the host caller resolve under the host folder', async () => {
    const { runner } = await setup();
    const res = await runner.runTask('lib:pt', { f: '${path.x}' });
    expect(res.data!.options).toMatchObject({ f: abs('x') });
  });

  it("options a source task's code passes to this.call resolve in the caller's scope", async () => {
    const { runner } = await setup();
    const res = await runner.runTask('lib:caller');
    expect(res.error?.message).toBeUndefined();
    expect(res.success).toBe(true);
    // Caller runs in lib; the callee, lib:util:noop, runs in lib:util.
    expect(res.data!.options).toMatchObject({ f: abs('lib', 'x'), g: abs('lib', 'util', 'y') });
  });
});
