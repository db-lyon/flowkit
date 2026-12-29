import { describe, it, expect } from 'vitest';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { TaskRegistry } from '../../src/task/registry.js';
import {
  BaseTask,
  type TaskResult,
  type TaskContext,
  type ExecutionPhase,
} from '../../src/task/base-task.js';
import type { TaskConstructor } from '../../src/task/registry.js';

class StubTask extends BaseTask {
  get taskName() {
    return 'stub';
  }
  async execute(): Promise<TaskResult> {
    return {
      success: true,
      data: { ran: true, executionPhase: this.ctx.executionPhase },
    };
  }
}

const Stub = StubTask as unknown as TaskConstructor;

class ExplicitContextTask extends BaseTask {
  // Optional: a host constructing this class directly may omit the phase. The
  // assertions below cover the registry path, which always supplies it.
  private readonly observedPhase: ExecutionPhase | undefined;

  constructor(ctx: TaskContext, options: Record<string, unknown>) {
    const observedPhase = ctx.executionPhase;
    super(ctx, options);
    this.observedPhase = observedPhase;
  }

  get taskName() {
    return 'explicit';
  }

  async execute(): Promise<TaskResult> {
    return { success: true, data: { observedPhase: this.observedPhase } };
  }
}

describe('TaskRegistry', () => {
  it('resolves only explicit registrations and aliases in a restricted registry', async () => {
    const reg = new TaskRegistry({ registeredOnly: true })
      .register('echo', Stub).registerClassPath('safe.Echo', Stub);
    reg.useSources({ sources: { src: { root: process.cwd() } }, aliases: {
      echoAlias: 'echo', unsafe: 'test.fixtures.dynamic-explicit-task',
    } });
    for (const name of ['echo', 'safe.Echo', 'echoAlias']) expect(await reg.resolve(name)).toBe(Stub);
    for (const name of [
      'test.fixtures.dynamic-explicit-task', 'unsafe', 'src:echo', 'src:run.sh',
      'src:test/fixtures/dynamic-explicit-task.ts',
    ]) await expect(reg.resolve(name)).rejects.toThrow('not registered');
    expect(reg.fallbackFor('src:echo')).toBeUndefined();
  });

  it('registers and resolves by name', async () => {
    const reg = new TaskRegistry();
    reg.register('my_task', Stub);
    expect(await reg.resolve('my_task')).toBe(StubTask);
  });

  it('registers and resolves by class_path', async () => {
    const reg = new TaskRegistry();
    reg.registerClassPath('my.tasks.Stub', Stub);
    expect(await reg.resolve('my.tasks.Stub')).toBe(StubTask);
  });

  it('creates a task instance', async () => {
    const reg = new TaskRegistry();
    reg.register('my_task', Stub);
    const task = await reg.create('my_task', {}, { foo: 'bar' });
    expect(task).toBeInstanceOf(StubTask);
    const result = await task.run();
    expect(result.success).toBe(true);
    expect(result.data?.executionPhase).toBe('task');
  });

  it('requires callers of resolved public constructors to pass a complete context', async () => {
    const reg = new TaskRegistry().register('my_task', Stub);
    const TaskClass = await reg.resolve('my_task');

    const result = await new TaskClass({ executionPhase: 'task' }, {}).run();

    expect(result.data?.executionPhase).toBe('task');
  });

  it('normalizes omitted phase in create before invoking explicit TaskContext constructors', async () => {
    const reg = new TaskRegistry().register('explicit', ExplicitContextTask);

    const task = await reg.create('explicit', {}, {});
    const result = await task.run();

    expect(task).toBeInstanceOf(ExplicitContextTask);
    expect(result.data?.observedPhase).toBe('task');
  });

  it('normalizes omitted phase in create for dynamic class-path constructors', async () => {
    const reg = new TaskRegistry();

    const task = await reg.create('test.fixtures.dynamic-explicit-task', {}, {});
    const result = await task.run();

    expect(task.taskName).toBe('dynamic-explicit');
    expect(result.data?.observedPhase).toBe('task');
  });

  it('loads a dynamic task built on a second copy of BaseTask', async () => {
    const fixture = await import('../fixtures/dynamic-second-copy-task.js');
    expect(fixture.SecondCopyBaseTask).not.toBe(BaseTask);

    const reg = new TaskRegistry();
    const task = await reg.create('test.fixtures.dynamic-second-copy-task', {}, {});
    const result = await task.run();

    expect(task.taskName).toBe('dynamic-second-copy');
    expect(result.success).toBe(true);
  });

  it('resolves a dynamic class path against baseDir, not the cwd', async () => {
    const testDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
    // 'fixtures.*' exists under test/, never under the repo root the run starts in.
    await expect(new TaskRegistry().resolve('fixtures.dynamic-explicit-task')).rejects.toThrow(
      /Cannot resolve task/,
    );

    const reg = new TaskRegistry({ baseDir: testDir });
    expect(reg.baseDir).toBe(testDir);
    const task = await reg.create('fixtures.dynamic-explicit-task', {}, {});
    expect(task.taskName).toBe('dynamic-explicit');
  });

  it('names the baseDir paths it searched when nothing is there', async () => {
    const base = path.resolve('no-such-dir');
    await expect(new TaskRegistry({ baseDir: base }).resolve('tasks.Missing')).rejects.toThrow(
      path.join(base, 'tasks', 'Missing.ts'),
    );
  });

  it('refuses a dynamic class that only looks like a task', async () => {
    const reg = new TaskRegistry();

    await expect(reg.create('test.fixtures.dynamic-not-a-task', {}, {})).rejects.toThrow(
      /does not extend BaseTask/,
    );
  });

  it('preserves documented class-extends-Original wrap decorators', async () => {
    const reg = new TaskRegistry().register('explicit', ExplicitContextTask);
    reg.wrap('explicit', (Original) => {
      const ExplicitOriginal = Original as unknown as typeof ExplicitContextTask;
      return class Wrapped extends ExplicitOriginal {
        get taskName() {
          return 'wrapped';
        }

        async execute(): Promise<TaskResult> {
          const result = await super.execute();
          return {
            ...result,
            data: { ...result.data, wrapped: true },
          };
        }
      };
    });

    const task = await reg.create('explicit', {}, {});
    const result = await task.run();

    expect(task.taskName).toBe('wrapped');
    expect(result.data?.observedPhase).toBe('task');
    expect(result.data?.wrapped).toBe(true);
  });

  it('preserves a supplied execution phase without mutating the input context', async () => {
    const reg = new TaskRegistry();
    reg.register('my_task', Stub);
    const ctx = { executionPhase: 'rollback' as const };

    const task = await reg.create('my_task', ctx, {});
    const result = await task.run();

    expect(result.data?.executionPhase).toBe('rollback');
    expect(ctx).toEqual({ executionPhase: 'rollback' });
  });

  it('lists all registered names and class paths', () => {
    const reg = new TaskRegistry();
    reg.register('a', Stub);
    reg.register('b', Stub);
    reg.registerClassPath('x.y.Z', Stub);
    const list = reg.listRegistered();
    expect(list).toContain('a');
    expect(list).toContain('b');
    expect(list).toContain('x.y.Z');
  });

  it('throws for unknown task', async () => {
    const reg = new TaskRegistry();
    await expect(reg.resolve('nonexistent')).rejects.toThrow('Cannot resolve task');
  });

  it('registerAll bulk-registers by name', async () => {
    const reg = new TaskRegistry();
    reg.registerAll({ a: Stub, b: Stub });
    expect(await reg.resolve('a')).toBe(StubTask);
    expect(await reg.resolve('b')).toBe(StubTask);
  });

  it('registerClassPaths bulk-registers by class path', async () => {
    const reg = new TaskRegistry();
    reg.registerClassPaths({ 'x.A': Stub, 'x.B': Stub });
    expect(await reg.resolve('x.A')).toBe(StubTask);
    expect(await reg.resolve('x.B')).toBe(StubTask);
  });

  it('register returns this for chaining', () => {
    const reg = new TaskRegistry();
    const result = reg.register('a', Stub).register('b', Stub);
    expect(result).toBe(reg);
  });

  it('resolve and create follow aliases from useSources', async () => {
    const reg = new TaskRegistry().register('studio:bake', Stub).register('direct', Stub);
    reg.useSources({ sources: {}, aliases: { bake: 'studio:bake', direct: 'studio:bake' } });
    expect(await reg.resolve('bake')).toBe(Stub);
    const task = await reg.create('bake', {}, {});
    expect((await task.run()).data).toMatchObject({ ran: true });
    // A name registered as written wins over an alias of the same name.
    const Other = class extends StubTask {} as unknown as TaskConstructor;
    reg.register('direct', Other);
    expect(await reg.resolve('direct')).toBe(Other);
  });

  it('resolves an alias to a task in a source', async () => {
    const reg = new TaskRegistry().register('shell', Stub);
    reg.useSources({
      sources: { lib: { root: path.dirname(fileURLToPath(import.meta.url)) } },
      aliases: { run: 'lib:shell' },
    });
    expect(await reg.resolve('run')).toBe(Stub);
  });

  it('prefers class_path over name when both match', async () => {
    class OtherTask extends BaseTask {
      get taskName() {
        return 'other';
      }
      async execute(): Promise<TaskResult> {
        return { success: true };
      }
    }
    const Other = OtherTask as unknown as TaskConstructor;

    const reg = new TaskRegistry();
    reg.registerClassPath('ambiguous', Stub);
    reg.register('ambiguous', Other);
    // class_path map is checked first
    expect(await reg.resolve('ambiguous')).toBe(StubTask);
  });
});

describe('host context preservation', () => {
  /** Reads whatever the host put on the context, including prototype members. */
  class ProbeTask extends BaseTask {
    get taskName() {
      return 'probe';
    }
    async execute(): Promise<TaskResult> {
      const ctx = this.ctx as { getDb?: () => string };
      return {
        success: true,
        data: {
          hasMethod: typeof ctx.getDb === 'function',
          db: ctx.getDb?.(),
          phase: this.executionPhase,
        },
      };
    }
  }

  class HostContext {
    // A class used as context needs the index signature to satisfy
    // `TaskContext`; TypeScript does not infer one for class types.
    [key: string]: unknown;
    executionPhase?: ExecutionPhase;
    getDb(): string {
      return 'db-handle';
    }
  }

  it('keeps prototype methods on a class-instance context through create', async () => {
    const reg = new TaskRegistry().register('probe', ProbeTask as unknown as TaskConstructor);
    const host = new HostContext();

    const result = await (await reg.create('probe', host, {})).run();

    // A spread would drop getDb: it lives on HostContext.prototype, not on the
    // instance, so a host passing a service object must not be shallow-copied.
    expect(result.data).toMatchObject({ hasMethod: true, db: 'db-handle', phase: 'task' });
  });

  it('hands the task the caller’s own context object when a phase is set', async () => {
    const reg = new TaskRegistry().register('probe', ProbeTask as unknown as TaskConstructor);
    const host = new HostContext();
    host.executionPhase = 'rollback';

    const task = await reg.create('probe', host, {});

    // Identity, not just shape: anything comparing contexts (or writing shared
    // state onto one) depends on this being the same object.
    expect((task as unknown as { ctx: unknown }).ctx).toBe(host);
    expect((await task.run()).data).toMatchObject({ phase: 'rollback' });
  });

  it('does not mutate the caller’s context when it must add a phase', async () => {
    const reg = new TaskRegistry().register('probe', ProbeTask as unknown as TaskConstructor);
    const host = new HostContext();

    await (await reg.create('probe', host, {})).run();

    expect(host.executionPhase).toBeUndefined();
  });
});
