import { describe, it, expect } from 'vitest';
import { FlowRunner, type PlanStep } from '../../src/flow/runner.js';
import { BaseTask, type TaskResult } from '../../src/task/base-task.js';
import { TaskRegistry, type TaskConstructor } from '../../src/task/registry.js';
import type { TaskDefinition, FlowDefinition } from '../../src/config/schema.js';

// ---------------------------------------------------------------------------
// Stub tasks
// ---------------------------------------------------------------------------

class PassTask extends BaseTask {
  get taskName() {
    return 'pass';
  }
  async execute(): Promise<TaskResult> {
    return { success: true, data: { task: 'pass' } };
  }
}

class FailTask extends BaseTask {
  get taskName() {
    return 'fail';
  }
  async execute(): Promise<TaskResult> {
    return { success: false, error: new Error('intentional') };
  }
}

class RecordTask extends BaseTask<{ label?: string }> {
  get taskName() {
    return 'record';
  }
  async execute(): Promise<TaskResult> {
    const log = (this.ctx as Record<string, unknown>).__log as string[];
    log.push(this.options.label ?? 'record');
    return { success: true, data: { label: this.options.label } };
  }
}

class SignalTask extends BaseTask<{ signal: AbortSignal }> {
  get taskName() {
    return 'signal';
  }
  async execute(): Promise<TaskResult> {
    return { success: true, data: { signal: this.options.signal } };
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function createRegistry(): TaskRegistry {
  return new TaskRegistry()
    .registerClassPath('test.Pass', PassTask as unknown as TaskConstructor)
    .registerClassPath('test.Fail', FailTask as unknown as TaskConstructor)
    .registerClassPath('test.Record', RecordTask as unknown as TaskConstructor)
    .registerClassPath('test.Signal', SignalTask as unknown as TaskConstructor);
}

function makeRunner(
  tasks: Record<string, TaskDefinition>,
  flows: Record<string, FlowDefinition>,
  ctxExtra?: Record<string, unknown>,
  hooks?: Parameters<typeof FlowRunner.prototype.run extends (...a: never[]) => unknown
    ? never
    : never> extends never
    ? Record<string, unknown>
    : never,
): FlowRunner {
  return new FlowRunner({
    tasks,
    flows,
    registry: createRegistry(),
    context: { ...ctxExtra },
    hooks: hooks as any,
  });
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('FlowRunner.runTask', () => {
  it('runs a single task directly, merging caller options over the task defaults', async () => {
    const log: string[] = [];
    const runner = makeRunner(
      { rec: { class_path: 'test.Record', options: { label: 'default' } } },
      {},
      { __log: log },
    );
    const result = await runner.runTask('rec', { label: 'override' });
    expect(result.success).toBe(true);
    expect(result.data).toEqual({ label: 'override' });
    expect(log).toEqual(['override']); // ran exactly once, no flow wrapper
  });

  it('uses the task defaults when no options are passed', async () => {
    const log: string[] = [];
    const runner = makeRunner({ rec: { class_path: 'test.Record', options: { label: 'default' } } }, {}, { __log: log });
    await runner.runTask('rec');
    expect(log).toEqual(['default']);
  });

  it('falls back to the name as the class path for an unconfigured task', async () => {
    const runner = makeRunner({}, {});
    const result = await runner.runTask('test.Pass');
    expect(result.success).toBe(true);
  });

  it('runs an option-only task definition (no class_path) by resolving via its name', async () => {
    const log: string[] = [];
    const registry = new TaskRegistry().registerClassPath('record', RecordTask as unknown as TaskConstructor);
    const runner = new FlowRunner({
      tasks: { record: { options: { label: 'opt-only' } } }, // option-only: no class_path
      flows: {},
      registry,
      context: { __log: log },
    });
    const result = await runner.runTask('record');
    expect(result.success).toBe(true);
    expect(log).toEqual(['opt-only']);
  });

  it('interpolates references in both the task defaults and the caller options', async () => {
    const log: string[] = [];
    const runner = new FlowRunner({
      tasks: { rec: { class_path: 'test.Record', options: { label: '${project.name}' } } },
      flows: {},
      registry: createRegistry(),
      context: { __log: log },
      references: { project: { name: 'flowkit', tag: 'v1' } },
    });
    expect((await runner.runTask('rec')).data).toEqual({ label: 'flowkit' });
    // A direct invocation's options stand in for a step's configured options.
    expect((await runner.runTask('rec', { label: '${project.tag}' })).data).toEqual({ label: 'v1' });
  });

  it('preserves an AbortSignal passed through runTask options', async () => {
    const controller = new AbortController();
    const runner = makeRunner({ signal: { class_path: 'test.Signal', options: {} } }, {});

    const result = await runner.runTask('signal', { signal: controller.signal });

    expect(result.success).toBe(true);
    expect((result.data as { signal: AbortSignal }).signal).toBe(controller.signal);
  });

  it('surfaces a task failure as a failed result', async () => {
    const runner = makeRunner({ boom: { class_path: 'test.Fail', options: {} } }, {});
    const result = await runner.runTask('boom');
    expect(result.success).toBe(false);
    expect(result.error?.message).toBe('intentional');
  });

  it('reports an unresolvable reference as a failed result, not a throw', async () => {
    // A step converts a bad reference into { success: false }; a direct
    // invocation is the same primitive and must report it the same way.
    const runner = makeRunner({ rec: { class_path: 'test.Record', options: {} } }, {});
    const result = await runner.runTask('rec', { label: '${steps.earlier.data.id}' });
    expect(result.success).toBe(false);
    expect(result.error?.message).toContain('Unresolvable step reference');
  });

  it('reports an unloadable class path as a failed result, not a throw', async () => {
    const runner = makeRunner({ ghost: { class_path: 'test.NoSuchTask', options: {} } }, {});
    const result = await runner.runTask('ghost');
    expect(result.success).toBe(false);
    expect(result.error).toBeInstanceOf(Error);
  });
});

describe('FlowRunner', () => {
  it('runs a single-step flow', async () => {
    const runner = makeRunner(
      { my_task: { class_path: 'test.Pass', options: {} } },
      { simple: { description: 'Simple', steps: { '1': { task: 'my_task' } } } },
    );
    const result = await runner.run({ flowName: 'simple' });
    expect(result.success).toBe(true);
    expect(result.steps).toHaveLength(1);
    expect(result.steps[0].type).toBe('task');
    expect(result.steps[0].name).toBe('my_task');
    expect(result.duration).toBeGreaterThanOrEqual(0);
  });

  it('executes steps in numeric order', async () => {
    const log: string[] = [];
    const runner = makeRunner(
      { rec: { class_path: 'test.Record', options: {} } },
      {
        ordered: {
          description: 'Ordered',
          steps: {
            '3': { task: 'rec', options: { label: 'third' } },
            '1': { task: 'rec', options: { label: 'first' } },
            '2': { task: 'rec', options: { label: 'second' } },
          },
        },
      },
      { __log: log },
    );
    await runner.run({ flowName: 'ordered' });
    expect(log).toEqual(['first', 'second', 'third']);
  });

  it('merges step options over task definition defaults', async () => {
    const log: string[] = [];
    const runner = makeRunner(
      { rec: { class_path: 'test.Record', options: { label: 'default' } } },
      {
        test: {
          description: 'Merge test',
          steps: {
            '1': { task: 'rec' },
            '2': { task: 'rec', options: { label: 'override' } },
          },
        },
      },
      { __log: log },
    );
    await runner.run({ flowName: 'test' });
    expect(log).toEqual(['default', 'override']);
  });

  it('runs nested flows', async () => {
    const log: string[] = [];
    const runner = makeRunner(
      { rec: { class_path: 'test.Record', options: {} } },
      {
        inner: {
          description: 'Inner',
          steps: {
            '1': { task: 'rec', options: { label: 'inner-1' } },
            '2': { task: 'rec', options: { label: 'inner-2' } },
          },
        },
        outer: {
          description: 'Outer',
          steps: {
            '1': { task: 'rec', options: { label: 'before' } },
            '2': { flow: 'inner' },
            '3': { task: 'rec', options: { label: 'after' } },
          },
        },
      },
      { __log: log },
    );
    const result = await runner.run({ flowName: 'outer' });
    expect(result.success).toBe(true);
    expect(log).toEqual(['before', 'inner-1', 'inner-2', 'after']);
  });

  it('skips steps by task name', async () => {
    const log: string[] = [];
    const runner = makeRunner(
      {
        a: { class_path: 'test.Record', options: { label: 'a' } },
        b: { class_path: 'test.Record', options: { label: 'b' } },
      },
      {
        test: {
          description: 'Skip test',
          steps: {
            '1': { task: 'a' },
            '2': { task: 'b' },
            '3': { task: 'a' },
          },
        },
      },
      { __log: log },
    );
    await runner.run({ flowName: 'test', skip: ['b'] });
    expect(log).toEqual(['a', 'a']);
  });

  it('skips steps by step number', async () => {
    const log: string[] = [];
    const runner = makeRunner(
      { rec: { class_path: 'test.Record', options: {} } },
      {
        test: {
          description: 'Skip number',
          steps: {
            '1': { task: 'rec', options: { label: 'a' } },
            '2': { task: 'rec', options: { label: 'b' } },
            '3': { task: 'rec', options: { label: 'c' } },
          },
        },
      },
      { __log: log },
    );
    await runner.run({ flowName: 'test', skip: ['2'] });
    expect(log).toEqual(['a', 'c']);
  });

  it('handles task: None as auto-skip', async () => {
    const log: string[] = [];
    const runner = makeRunner(
      { rec: { class_path: 'test.Record', options: {} } },
      {
        test: {
          description: 'None test',
          steps: {
            '1': { task: 'rec', options: { label: 'a' } },
            '2': { task: 'None' },
            '3': { task: 'rec', options: { label: 'c' } },
          },
        },
      },
      { __log: log },
    );
    const result = await runner.run({ flowName: 'test' });
    expect(result.success).toBe(true);
    expect(log).toEqual(['a', 'c']);
    expect(result.steps[1].skipped).toBe(true);
    expect(result.steps[1].name).toBe('None');
  });

  it('handles flow: None as auto-skip, in the run and in the plan', async () => {
    const log: string[] = [];
    const runner = makeRunner(
      { rec: { class_path: 'test.Record', options: {} } },
      {
        inner: { description: 'inner', steps: { '1': { task: 'rec', options: { label: 'inner' } } } },
        test: {
          description: 'None test',
          steps: {
            '1': { task: 'rec', options: { label: 'a' } },
            '2': { flow: 'None' },
            '3': { flow: 'inner', task: 'None' },
            '4': { task: 'rec', options: { label: 'c' } },
          },
        },
      },
      { __log: log },
    );
    const result = await runner.run({ flowName: 'test' });
    expect(result.success).toBe(true);
    expect(log).toEqual(['a', 'c']);
    expect(result.steps[1]).toMatchObject({ type: 'flow', name: 'None', skipped: true, skipReason: 'static' });
    expect(result.steps[2]).toMatchObject({ name: 'None', skipped: true });

    const plan = await runner.run({ flowName: 'test', plan: true, expandNestedFlows: true });
    expect(plan.steps.map((s) => [s.name, s.skipped])).toEqual([
      ['rec', false],
      ['None', true],
      ['None', true],
      ['rec', false],
    ]);
  });

  it('returns plan without executing', async () => {
    const log: string[] = [];
    const runner = makeRunner(
      { rec: { class_path: 'test.Record', options: {} } },
      {
        test: {
          description: 'Plan test',
          steps: {
            '1': { task: 'rec' },
            '2': { flow: 'inner' },
          },
        },
        inner: {
          description: 'Inner',
          steps: { '1': { task: 'rec' } },
        },
      },
      { __log: log },
    );
    const result = await runner.run({ flowName: 'test', plan: true });
    expect(result.success).toBe(true);
    expect(log).toEqual([]);
    expect(result.steps).toHaveLength(2);
    expect(result.steps[0].type).toBe('task');
    expect(result.steps[1].type).toBe('flow');
  });

  it('stops on task failure and reports error', async () => {
    const log: string[] = [];
    const runner = makeRunner(
      {
        rec: { class_path: 'test.Record', options: {} },
        fail: { class_path: 'test.Fail', options: {} },
      },
      {
        test: {
          description: 'Failure test',
          steps: {
            '1': { task: 'rec', options: { label: 'before' } },
            '2': { task: 'fail' },
            '3': { task: 'rec', options: { label: 'after' } },
          },
        },
      },
      { __log: log },
    );
    const result = await runner.run({ flowName: 'test' });
    expect(result.success).toBe(false);
    expect(log).toEqual(['before']);
    expect(result.steps).toHaveLength(2);
    expect(result.error?.message).toBe('intentional');
  });

  it('throws on unknown flow name', async () => {
    const runner = makeRunner({}, {});
    await expect(runner.run({ flowName: 'nope' })).rejects.toThrow('not found');
  });

  it('fails the step, not the run, when a step\'s class cannot be loaded', async () => {
    // Construction failure is reported like any other task failure, so the
    // flow's own error handling (and `retries`) applies to it.
    const log: string[] = [];
    const runner = makeRunner(
      {
        ghost: { class_path: 'test.NoSuchTask', options: {} },
        rec: { class_path: 'test.Record', options: {} },
      },
      {
        test: {
          description: 'Unloadable class',
          steps: { '1': { task: 'ghost' }, '2': { task: 'rec', options: { label: 'after' } } },
        },
      },
      { __log: log },
    );
    const result = await runner.run({ flowName: 'test' });
    expect(result.success).toBe(false);
    expect(result.steps).toHaveLength(1);
    expect(result.steps[0]?.result?.success).toBe(false);
    // Step 2 never ran: the failure stopped the flow rather than escaping it.
    expect(log).toEqual([]);
  });

  it('retries a step whose class fails to load', async () => {
    const runner = makeRunner(
      { ghost: { class_path: 'test.NoSuchTask', options: {} } },
      {
        test: {
          description: 'Retry construction',
          steps: { '1': { task: 'ghost', retries: 2 } },
        },
      },
    );
    const result = await runner.run({ flowName: 'test' });
    expect(result.success).toBe(false);
    expect(result.steps[0]?.attempts).toBe(3);
  });

  it('allows class_path directly as task reference', async () => {
    const runner = makeRunner(
      {},
      {
        test: {
          description: 'Direct class_path',
          steps: { '1': { task: 'test.Pass' } },
        },
      },
    );
    const result = await runner.run({ flowName: 'test' });
    expect(result.success).toBe(true);
  });

  // ---- Hooks ----

  it('fires lifecycle hooks in order', async () => {
    const events: string[] = [];
    const hooks = {
      beforeRun: async () => {
        events.push('beforeRun');
      },
      afterRun: async () => {
        events.push('afterRun');
      },
      beforeStep: async (step: PlanStep) => {
        events.push(`before:${step.name}`);
      },
      afterStep: async (step: PlanStep) => {
        events.push(`after:${step.name}`);
      },
    };

    const runner = makeRunner(
      { pass: { class_path: 'test.Pass', options: {} } },
      { test: { description: 'Hook test', steps: { '1': { task: 'pass' } } } },
      {},
      hooks,
    );
    await runner.run({ flowName: 'test' });
    expect(events).toEqual(['beforeRun', 'before:pass', 'after:pass', 'afterRun']);
  });

  it('fires onStepError on failure', async () => {
    const events: string[] = [];
    const hooks = {
      onStepError: async (step: PlanStep, err: Error) => {
        events.push(`error:${step.name}:${err.message}`);
      },
      afterRun: async () => {
        events.push('afterRun');
      },
    };

    const runner = makeRunner(
      { fail: { class_path: 'test.Fail', options: {} } },
      { test: { description: 'Error hook', steps: { '1': { task: 'fail' } } } },
      {},
      hooks,
    );
    const result = await runner.run({ flowName: 'test' });
    expect(result.success).toBe(false);
    expect(events).toEqual(['error:fail:intentional', 'afterRun']);
  });

  it('beforeRun/afterRun fire only for top-level flow', async () => {
    const events: string[] = [];
    const hooks = {
      beforeRun: async () => {
        events.push('beforeRun');
      },
      afterRun: async () => {
        events.push('afterRun');
      },
      beforeStep: async (step: PlanStep) => {
        events.push(`before:${step.name}`);
      },
      afterStep: async (step: PlanStep) => {
        events.push(`after:${step.name}`);
      },
    };

    const runner = makeRunner(
      { pass: { class_path: 'test.Pass', options: {} } },
      {
        inner: { description: 'Inner', steps: { '1': { task: 'pass' } } },
        outer: {
          description: 'Outer',
          steps: {
            '1': { task: 'pass' },
            '2': { flow: 'inner' },
          },
        },
      },
      {},
      hooks,
    );
    await runner.run({ flowName: 'outer' });

    // beforeRun and afterRun appear exactly once (top-level only)
    expect(events.filter((e) => e === 'beforeRun')).toHaveLength(1);
    expect(events.filter((e) => e === 'afterRun')).toHaveLength(1);

    // beforeStep/afterStep fire for all steps including nested
    expect(events).toEqual([
      'beforeRun',
      'before:pass',
      'after:pass',
      'before:inner',
      'before:pass', // inner flow's step
      'after:pass',
      'after:inner',
      'afterRun',
    ]);
  });

  it('resolves ${steps.<id>.<path>} references in step options', async () => {
    class EchoTask extends BaseTask<{ input?: unknown }> {
      get taskName() {
        return 'echo';
      }
      async execute(): Promise<TaskResult> {
        return { success: true, data: { echoed: this.options.input } };
      }
    }

    const registry = new TaskRegistry()
      .registerClassPath('test.Record', RecordTask as unknown as TaskConstructor)
      .registerClassPath('test.Echo', EchoTask as unknown as TaskConstructor);

    const runner = new FlowRunner({
      tasks: {
        record: { class_path: 'test.Record', options: {} },
        echo: { class_path: 'test.Echo', options: {} },
      },
      flows: {
        chain: {
          description: 'Chain step outputs',
          steps: {
            '1': { task: 'record', options: { label: 'first' } },
            '2': { task: 'echo', options: { input: '${steps.1.label}' } },
            '3': { task: 'echo', options: { input: 'via ${steps.record.label}' } },
          },
        },
      },
      registry,
      context: { __log: [] },
    });

    const result = await runner.run({ flowName: 'chain' });

    expect(result.success).toBe(true);
    expect(result.steps[1]!.result?.data).toEqual({ echoed: 'first' });
    expect(result.steps[2]!.result?.data).toEqual({ echoed: 'via first' });
  });

  it('fails the step when a reference cannot be resolved', async () => {
    const runner = makeRunner(
      { echo: { class_path: 'test.Pass', options: {} } },
      {
        broken: {
          description: 'References a step that does not exist',
          steps: {
            '1': { task: 'echo', options: { input: '${steps.missing.x}' } },
          },
        },
      },
    );

    const result = await runner.run({ flowName: 'broken' });

    expect(result.success).toBe(false);
    expect(result.error?.message).toMatch(/Unresolvable step reference/);
  });
});

// ---------------------------------------------------------------------------
// Phase 1 — flow hooks + retry
// ---------------------------------------------------------------------------

describe('FlowRunner — flow-level hooks', () => {
  it('runs on_start before steps and on_success after', async () => {
    const log: string[] = [];
    class LogTask extends BaseTask<{ label: string }> {
      get taskName() { return 'log'; }
      async execute(): Promise<TaskResult> {
        log.push(this.options.label);
        return { success: true, data: { label: this.options.label } };
      }
    }
    const registry = new TaskRegistry().registerClassPath(
      'test.Log',
      LogTask as unknown as TaskConstructor,
    );
    const runner = new FlowRunner({
      tasks: { log: { class_path: 'test.Log', options: {} } },
      flows: {
        f: {
          description: 'hook flow',
          on_start: [{ task: 'log', options: { label: 'start' } }],
          on_success: [{ task: 'log', options: { label: 'success' } }],
          finally: [{ task: 'log', options: { label: 'finally' } }],
          steps: {
            '1': { task: 'log', options: { label: 'step1' } },
            '2': { task: 'log', options: { label: 'step2' } },
          },
        },
      },
      registry,
      context: {},
    });
    const result = await runner.run({ flowName: 'f' });
    expect(result.success).toBe(true);
    expect(log).toEqual(['start', 'step1', 'step2', 'success', 'finally']);
  });

  it('runs on_failure instead of on_success when a step fails', async () => {
    const log: string[] = [];
    class LogTask extends BaseTask<{ label: string }> {
      get taskName() { return 'log'; }
      async execute(): Promise<TaskResult> {
        log.push(this.options.label);
        return { success: true };
      }
    }
    const registry = new TaskRegistry()
      .registerClassPath('test.Log', LogTask as unknown as TaskConstructor)
      .registerClassPath('test.Fail', FailTask as unknown as TaskConstructor);
    const runner = new FlowRunner({
      tasks: {
        log: { class_path: 'test.Log', options: {} },
        fail: { class_path: 'test.Fail', options: {} },
      },
      flows: {
        f: {
          description: 'failure flow',
          on_success: [{ task: 'log', options: { label: 'success' } }],
          on_failure: [{ task: 'log', options: { label: 'failure' } }],
          finally: [{ task: 'log', options: { label: 'finally' } }],
          steps: {
            '1': { task: 'fail' },
          },
        },
      },
      registry,
      context: {},
    });
    const result = await runner.run({ flowName: 'f' });
    expect(result.success).toBe(false);
    expect(log).toEqual(['failure', 'finally']);
  });

  it('exposes ${error.message} inside on_failure steps', async () => {
    let captured: unknown;
    class CaptureTask extends BaseTask<{ msg: string }> {
      get taskName() { return 'capture'; }
      async execute(): Promise<TaskResult> {
        captured = this.options.msg;
        return { success: true };
      }
    }
    const registry = new TaskRegistry()
      .registerClassPath('test.Fail', FailTask as unknown as TaskConstructor)
      .registerClassPath('test.Capture', CaptureTask as unknown as TaskConstructor);
    const runner = new FlowRunner({
      tasks: {
        fail: { class_path: 'test.Fail', options: {} },
        capture: { class_path: 'test.Capture', options: {} },
      },
      flows: {
        f: {
          description: 'error ref',
          on_failure: [{ task: 'capture', options: { msg: 'got: ${error.message}' } }],
          steps: { '1': { task: 'fail' } },
        },
      },
      registry,
      context: {},
    });
    const result = await runner.run({ flowName: 'f' });
    expect(result.success).toBe(false);
    expect(captured).toBe('got: intentional');
  });

  it('captures hook failures in hookErrors without changing primary outcome', async () => {
    const runner = makeRunner(
      {
        pass: { class_path: 'test.Pass', options: {} },
        fail: { class_path: 'test.Fail', options: {} },
      },
      {
        f: {
          description: 'hook fail',
          on_success: [{ task: 'fail' }],
          finally: [{ task: 'fail' }],
          steps: { '1': { task: 'pass' } },
        },
      },
    );
    const result = await runner.run({ flowName: 'f' });
    expect(result.success).toBe(true);
    expect(result.hookErrors).toHaveLength(2);
    expect(result.hookErrors![0]!.phase).toBe('on_success');
    expect(result.hookErrors![1]!.phase).toBe('finally');
  });

  it('on_start failure aborts the flow before steps run', async () => {
    const log: string[] = [];
    class LogTask extends BaseTask<{ label: string }> {
      get taskName() { return 'log'; }
      async execute(): Promise<TaskResult> {
        log.push(this.options.label);
        return { success: true };
      }
    }
    const registry = new TaskRegistry()
      .registerClassPath('test.Log', LogTask as unknown as TaskConstructor)
      .registerClassPath('test.Fail', FailTask as unknown as TaskConstructor);
    const runner = new FlowRunner({
      tasks: {
        log: { class_path: 'test.Log', options: {} },
        fail: { class_path: 'test.Fail', options: {} },
      },
      flows: {
        f: {
          description: 'on_start failure',
          on_start: [{ task: 'fail' }],
          on_failure: [{ task: 'log', options: { label: 'failure' } }],
          steps: { '1': { task: 'log', options: { label: 'step' } } },
        },
      },
      registry,
      context: {},
    });
    const result = await runner.run({ flowName: 'f' });
    expect(result.success).toBe(false);
    expect(log).toEqual(['failure']); // step1 never ran
  });
});

describe('FlowRunner — per-step retry', () => {
  it('retries a failing step up to retries+1 attempts', async () => {
    let calls = 0;
    class FlakyTask extends BaseTask {
      get taskName() { return 'flaky'; }
      async execute(): Promise<TaskResult> {
        calls++;
        if (calls < 3) return { success: false, error: new Error('transient') };
        return { success: true, data: { ok: true } };
      }
    }
    const registry = new TaskRegistry().registerClassPath(
      'test.Flaky',
      FlakyTask as unknown as TaskConstructor,
    );
    const runner = new FlowRunner({
      tasks: { flaky: { class_path: 'test.Flaky', options: {} } },
      flows: {
        f: {
          description: 'retry',
          steps: { '1': { task: 'flaky', retries: 2 } },
        },
      },
      registry,
      context: {},
    });
    const result = await runner.run({ flowName: 'f' });
    expect(result.success).toBe(true);
    expect(calls).toBe(3);
    expect(result.steps[0]!.attempts).toBe(3);
  });

  it('honors retryOn substring match', async () => {
    let calls = 0;
    class TypedFailTask extends BaseTask {
      get taskName() { return 'tf'; }
      async execute(): Promise<TaskResult> {
        calls++;
        return { success: false, error: new Error('permanent auth denied') };
      }
    }
    const registry = new TaskRegistry().registerClassPath(
      'test.TF',
      TypedFailTask as unknown as TaskConstructor,
    );
    const runner = new FlowRunner({
      tasks: { tf: { class_path: 'test.TF', options: {} } },
      flows: {
        f: {
          description: 'retryOn',
          steps: { '1': { task: 'tf', retries: 5, retryOn: 'transient' } },
        },
      },
      registry,
      context: {},
    });
    const result = await runner.run({ flowName: 'f' });
    expect(result.success).toBe(false);
    expect(calls).toBe(1); // retryOn doesn't match, no retry
    expect(result.steps[0]?.attempts).toBe(1);
  });
});

describe('FlowRunner failure boundaries', () => {
  it('rejects ambiguous step numbers even when the schema is bypassed', () => {
    const runner = makeRunner({}, {});
    expect(() => runner.resolveExecutionPlan({
      steps: { '1': { task: 'first' }, '01': { task: 'second' } },
    }, new Set())).toThrow(/step number/);
  });

  it('records one result and runs each failing observer once', async () => {
    const calls: string[] = [];
    const runner = makeRunner(
      { pass: { class_path: 'test.Pass', options: {} } },
      { f: { steps: { '1': { task: 'pass' } } } },
      {},
      {
        afterStep: async () => { calls.push('after'); throw 'observer'; },
        onStepError: async () => { calls.push('error'); throw new Error('secondary'); },
      },
    );
    const result = await runner.run({ flowName: 'f' });
    expect(result.error?.message).toBe('observer');
    expect(result.steps).toHaveLength(1);
    expect(calls).toEqual(['after', 'error']);
  });

  it('unwinds all partial child attempts across composite and nested flow retries once', async () => {
    let calls = 0;
    const log: string[] = [];
    class Partial extends PassTask {
      async execute(): Promise<TaskResult> {
        calls++;
        return {
          success: calls === 4,
          error: calls === 4 ? undefined : new Error('transient'),
          rollback: { taskName: 'undo', payload: { label: String(calls) } },
        };
      }
    }
    class Composite extends PassTask {
      async execute(): Promise<TaskResult> {
        const result = await this.step('partial', {}, { retries: 1 });
        return { success: result.success, error: result.error };
      }
    }
    const runner = new FlowRunner({
      registry: createRegistry()
        .registerClassPath('Partial', Partial as unknown as TaskConstructor)
        .registerClassPath('Composite', Composite as unknown as TaskConstructor),
      context: { __log: log },
      tasks: {
        undo: { class_path: 'test.Record', options: {} },
        partial: { class_path: 'Partial', options: {} },
        composite: { class_path: 'Composite', options: {} },
        fail: { class_path: 'test.Fail', options: {} },
      },
      flows: {
        outer: { steps: { '1': { flow: 'middle', retries: 1 }, '2': { task: 'fail' } } },
        middle: { steps: { '1': { flow: 'inner' } } },
        inner: { steps: { '1': { task: 'composite' } } },
      },
    });
    const result = await runner.run({ flowName: 'outer', rollback_on_failure: true });
    expect(result.steps[0]?.attempts).toBe(2);
    expect(result.error?.message).toBe('intentional');
    expect(log).toEqual(['4', '3', '2', '1']);
  });
});

// ---------------------------------------------------------------------------
// Phase 2 — rollback
// ---------------------------------------------------------------------------

describe('FlowRunner — rollback on failure', () => {
  it('invokes rollback records in reverse order when a later step fails', async () => {
    const log: string[] = [];
    class CreateTask extends BaseTask<{ label: string }> {
      get taskName() { return 'create'; }
      async execute(): Promise<TaskResult> {
        log.push(`create:${this.options.label}`);
        return {
          success: true,
          data: { label: this.options.label },
          rollback: {
            taskName: 'remove',
            payload: { label: this.options.label },
          },
        };
      }
    }
    class RemoveTask extends BaseTask<{ label: string }> {
      get taskName() { return 'remove'; }
      async execute(): Promise<TaskResult> {
        log.push(`remove:${this.options.label}`);
        return { success: true };
      }
    }
    const registry = new TaskRegistry()
      .registerClassPath('test.Create', CreateTask as unknown as TaskConstructor)
      .registerClassPath('test.Remove', RemoveTask as unknown as TaskConstructor)
      .registerClassPath('test.Fail', FailTask as unknown as TaskConstructor);
    const runner = new FlowRunner({
      tasks: {
        create: { class_path: 'test.Create', options: {} },
        remove: { class_path: 'test.Remove', options: {} },
        fail: { class_path: 'test.Fail', options: {} },
      },
      flows: {
        f: {
          description: 'rollback',
          rollback_on_failure: true,
          steps: {
            '1': { task: 'create', options: { label: 'a' } },
            '2': { task: 'create', options: { label: 'b' } },
            '3': { task: 'fail' },
          },
        },
      },
      registry,
      context: {},
    });
    const result = await runner.run({ flowName: 'f' });
    expect(result.success).toBe(false);
    expect(log).toEqual(['create:a', 'create:b', 'remove:b', 'remove:a']);
    expect(result.rollback).toEqual({ attempted: 2, succeeded: 2, errors: [] });
  });

  it('invokes a nested flow inverse exactly once, not once per level', async () => {
    // The child inherits rollback_on_failure through the run options, so it
    // used to unwind its own records AND bubble the same ones to the parent,
    // which unwound them again. A create followed by two removes is not a
    // rollback: it is the undo running twice against state already restored,
    // which for a delete-shaped inverse is an error at best and a second
    // deletion at worst.
    const log: string[] = [];
    class CreateTask extends BaseTask<{ label: string }> {
      get taskName() { return 'create'; }
      async execute(): Promise<TaskResult> {
        log.push(`create:${this.options.label}`);
        return {
          success: true,
          data: { label: this.options.label },
          rollback: { taskName: 'remove', payload: { label: this.options.label } },
        };
      }
    }
    class RemoveTask extends BaseTask<{ label: string }> {
      get taskName() { return 'remove'; }
      async execute(): Promise<TaskResult> {
        log.push(`remove:${this.options.label}`);
        return { success: true };
      }
    }
    const registry = new TaskRegistry()
      .registerClassPath('test.Create', CreateTask as unknown as TaskConstructor)
      .registerClassPath('test.Remove', RemoveTask as unknown as TaskConstructor)
      .registerClassPath('test.Fail', FailTask as unknown as TaskConstructor);
    const runner = new FlowRunner({
      tasks: {
        create: { class_path: 'test.Create', options: {} },
        remove: { class_path: 'test.Remove', options: {} },
        fail: { class_path: 'test.Fail', options: {} },
      },
      flows: {
        child: {
          description: 'the inner flow, which fails after recording an inverse',
          steps: {
            '1': { task: 'create', options: { label: 'inner' } },
            '2': { task: 'fail' },
          },
        },
        parent: {
          description: 'the outer flow',
          steps: {
            '1': { task: 'create', options: { label: 'outer' } },
            '2': { flow: 'child' },
          },
        },
      },
      registry,
      context: {},
    });
    // Passed in the RUN OPTIONS, which is how a caller arms it per-run. Options
    // spread into every nested run, so the child sees it armed too.
    const result = await runner.run({ flowName: 'parent', rollback_on_failure: true });

    expect(result.success).toBe(false);
    // Each inverse once, in reverse order, with the child's record taking its
    // place in the parent's sequence rather than being unwound early.
    expect(log).toEqual(['create:outer', 'create:inner', 'remove:inner', 'remove:outer']);
    expect(result.rollback).toEqual({ attempted: 2, succeeded: 2, errors: [] });
  });

  it('still unwinds a nested flow that no ancestor will unwind for it', async () => {
    // The mirror case. The parent asked for no rollback, so suppressing the
    // child's own unwind would mean its rollback_on_failure did nothing at all.
    const log: string[] = [];
    class CreateTask extends BaseTask<{ label: string }> {
      get taskName() { return 'create'; }
      async execute(): Promise<TaskResult> {
        log.push(`create:${this.options.label}`);
        return {
          success: true,
          rollback: { taskName: 'remove', payload: { label: this.options.label } },
        };
      }
    }
    class RemoveTask extends BaseTask<{ label: string }> {
      get taskName() { return 'remove'; }
      async execute(): Promise<TaskResult> {
        log.push(`remove:${this.options.label}`);
        return { success: true };
      }
    }
    const registry = new TaskRegistry()
      .registerClassPath('test.Create', CreateTask as unknown as TaskConstructor)
      .registerClassPath('test.Remove', RemoveTask as unknown as TaskConstructor)
      .registerClassPath('test.Fail', FailTask as unknown as TaskConstructor);
    const runner = new FlowRunner({
      tasks: {
        create: { class_path: 'test.Create', options: {} },
        remove: { class_path: 'test.Remove', options: {} },
        fail: { class_path: 'test.Fail', options: {} },
      },
      flows: {
        child: {
          description: 'the inner flow, which owns its own unwind',
          rollback_on_failure: true,
          steps: {
            '1': { task: 'create', options: { label: 'inner' } },
            '2': { task: 'fail' },
          },
        },
        parent: {
          description: 'the outer flow, which asked for nothing',
          steps: { '1': { flow: 'child' } },
        },
      },
      registry,
      context: {},
    });
    const result = await runner.run({ flowName: 'parent' });

    expect(result.success).toBe(false);
    expect(log).toEqual(['create:inner', 'remove:inner']);
  });

  it('continues rollback past individual inverse failures', async () => {
    const log: string[] = [];
    class CreateTask extends BaseTask<{ label: string }> {
      get taskName() { return 'create'; }
      async execute(): Promise<TaskResult> {
        log.push(`create:${this.options.label}`);
        return {
          success: true,
          rollback: {
            taskName: this.options.label === 'b' ? 'bad_remove' : 'remove',
            payload: { label: this.options.label },
          },
        };
      }
    }
    class RemoveTask extends BaseTask<{ label: string }> {
      get taskName() { return 'remove'; }
      async execute(): Promise<TaskResult> {
        log.push(`remove:${this.options.label}`);
        return { success: true };
      }
    }
    class BadRemoveTask extends BaseTask {
      get taskName() { return 'bad_remove'; }
      async execute(): Promise<TaskResult> {
        log.push('bad_remove');
        return { success: false, error: new Error('cannot undo') };
      }
    }
    const registry = new TaskRegistry()
      .registerClassPath('test.Create', CreateTask as unknown as TaskConstructor)
      .registerClassPath('test.Remove', RemoveTask as unknown as TaskConstructor)
      .registerClassPath('test.BadRemove', BadRemoveTask as unknown as TaskConstructor)
      .registerClassPath('test.Fail', FailTask as unknown as TaskConstructor);
    const runner = new FlowRunner({
      tasks: {
        create: { class_path: 'test.Create', options: {} },
        remove: { class_path: 'test.Remove', options: {} },
        bad_remove: { class_path: 'test.BadRemove', options: {} },
        fail: { class_path: 'test.Fail', options: {} },
      },
      flows: {
        f: {
          description: 'rollback-with-errors',
          rollback_on_failure: true,
          steps: {
            '1': { task: 'create', options: { label: 'a' } },
            '2': { task: 'create', options: { label: 'b' } },
            '3': { task: 'fail' },
          },
        },
      },
      registry,
      context: {},
    });
    const result = await runner.run({ flowName: 'f' });
    expect(result.success).toBe(false);
    expect(log).toEqual(['create:a', 'create:b', 'bad_remove', 'remove:a']);
    expect(result.rollback!.attempted).toBe(2);
    expect(result.rollback!.succeeded).toBe(1);
    expect(result.rollback!.errors).toHaveLength(1);
  });

  it('passes a rollback payload through literally, `${...}` and all', async () => {
    // A payload is runtime data the task recorded. A `${steps....}` inside it is
    // not a reference to resolve — and must not throw out of a step's scope,
    // where performRollback's catch would bury it as a failed rollback.
    const seen: Record<string, unknown>[] = [];
    class CreateTask extends BaseTask {
      get taskName() { return 'create'; }
      async execute(): Promise<TaskResult> {
        return {
          success: true,
          rollback: {
            taskName: 'remove',
            payload: {
              whole: '${steps.create.data.id}',
              embedded: 'restore ${steps.create.data.id} now',
              nested: { list: ['${error.message}'] },
            },
          },
        };
      }
    }
    class RemoveTask extends BaseTask<Record<string, unknown>> {
      get taskName() { return 'remove'; }
      async execute(): Promise<TaskResult> {
        seen.push(this.options);
        return { success: true };
      }
    }
    const registry = new TaskRegistry()
      .registerClassPath('test.Create', CreateTask as unknown as TaskConstructor)
      .registerClassPath('test.Remove', RemoveTask as unknown as TaskConstructor)
      .registerClassPath('test.Fail', FailTask as unknown as TaskConstructor);
    const runner = new FlowRunner({
      tasks: {
        create: { class_path: 'test.Create', options: {} },
        remove: { class_path: 'test.Remove', options: {} },
        fail: { class_path: 'test.Fail', options: {} },
      },
      flows: {
        f: {
          description: 'literal-payload',
          rollback_on_failure: true,
          steps: { '1': { task: 'create' }, '2': { task: 'fail' } },
        },
      },
      registry,
      context: {},
    });
    const result = await runner.run({ flowName: 'f' });
    expect(result.success).toBe(false);
    expect(result.rollback).toEqual({ attempted: 1, succeeded: 1, errors: [] });
    expect(seen).toEqual([
      {
        whole: '${steps.create.data.id}',
        embedded: 'restore ${steps.create.data.id} now',
        nested: { list: ['${error.message}'] },
      },
    ]);
  });

  it('interpolates the inverse task\'s configured defaults, with the payload winning', async () => {
    const seen: Record<string, unknown>[] = [];
    class CreateTask extends BaseTask {
      get taskName() { return 'create'; }
      async execute(): Promise<TaskResult> {
        return {
          success: true,
          rollback: { taskName: 'remove', payload: { label: 'from-payload' } },
        };
      }
    }
    class RemoveTask extends BaseTask<Record<string, unknown>> {
      get taskName() { return 'remove'; }
      async execute(): Promise<TaskResult> {
        seen.push(this.options);
        return { success: true };
      }
    }
    const registry = new TaskRegistry()
      .registerClassPath('test.Create', CreateTask as unknown as TaskConstructor)
      .registerClassPath('test.Remove', RemoveTask as unknown as TaskConstructor)
      .registerClassPath('test.Fail', FailTask as unknown as TaskConstructor);
    const runner = new FlowRunner({
      tasks: {
        create: { class_path: 'test.Create', options: {} },
        // Configured defaults are configuration, so they still interpolate.
        remove: { class_path: 'test.Remove', options: { org: '${org.username}', label: 'default' } },
        fail: { class_path: 'test.Fail', options: {} },
      },
      flows: {
        f: {
          description: 'rollback-defaults',
          rollback_on_failure: true,
          steps: { '1': { task: 'create' }, '2': { task: 'fail' } },
        },
      },
      registry,
      context: {},
      references: { org: { username: 'admin@example.com' } },
    });
    const result = await runner.run({ flowName: 'f' });
    expect(result.success).toBe(false);
    expect(result.rollback).toEqual({ attempted: 1, succeeded: 1, errors: [] });
    expect(seen).toEqual([{ org: 'admin@example.com', label: 'from-payload' }]);
  });

  it('resolves the rollback task through its configured class_path', async () => {
    const seen: string[] = [];
    class CreateTask extends BaseTask {
      get taskName() { return 'create'; }
      async execute(): Promise<TaskResult> {
        // Records the configured alias, not the class path.
        return { success: true, rollback: { taskName: 'remove_alias', payload: {} } };
      }
    }
    class RemoveTask extends BaseTask<{ label?: string }> {
      get taskName() { return 'remove'; }
      async execute(): Promise<TaskResult> {
        seen.push(this.options.label ?? 'none');
        return { success: true };
      }
    }
    const registry = new TaskRegistry()
      .registerClassPath('test.Create', CreateTask as unknown as TaskConstructor)
      .registerClassPath('vendor.tasks.Remove', RemoveTask as unknown as TaskConstructor)
      .registerClassPath('test.Fail', FailTask as unknown as TaskConstructor);
    const runner = new FlowRunner({
      tasks: {
        create: { class_path: 'test.Create', options: {} },
        remove_alias: { class_path: 'vendor.tasks.Remove', options: { label: 'aliased' } },
        fail: { class_path: 'test.Fail', options: {} },
      },
      flows: {
        f: {
          description: 'rollback-alias',
          rollback_on_failure: true,
          steps: { '1': { task: 'create' }, '2': { task: 'fail' } },
        },
      },
      registry,
      context: {},
    });
    const result = await runner.run({ flowName: 'f' });
    expect(result.rollback).toEqual({ attempted: 1, succeeded: 1, errors: [] });
    expect(seen).toEqual(['aliased']);
  });

  it('does not roll back when rollback_on_failure is false', async () => {
    const log: string[] = [];
    class CreateTask extends BaseTask<{ label: string }> {
      get taskName() { return 'create'; }
      async execute(): Promise<TaskResult> {
        log.push(`create:${this.options.label}`);
        return {
          success: true,
          rollback: { taskName: 'remove', payload: { label: this.options.label } },
        };
      }
    }
    class RemoveTask extends BaseTask {
      get taskName() { return 'remove'; }
      async execute(): Promise<TaskResult> {
        log.push('remove'); // should never fire
        return { success: true };
      }
    }
    const registry = new TaskRegistry()
      .registerClassPath('test.Create', CreateTask as unknown as TaskConstructor)
      .registerClassPath('test.Remove', RemoveTask as unknown as TaskConstructor)
      .registerClassPath('test.Fail', FailTask as unknown as TaskConstructor);
    const runner = new FlowRunner({
      tasks: {
        create: { class_path: 'test.Create', options: {} },
        remove: { class_path: 'test.Remove', options: {} },
        fail: { class_path: 'test.Fail', options: {} },
      },
      flows: {
        f: {
          description: 'no-rollback',
          steps: {
            '1': { task: 'create', options: { label: 'a' } },
            '2': { task: 'fail' },
          },
        },
      },
      registry,
      context: {},
    });
    const result = await runner.run({ flowName: 'f' });
    expect(result.success).toBe(false);
    expect(log).toEqual(['create:a']);
    expect(result.rollback).toBeUndefined();
  });

  it('finally runs after rollback', async () => {
    const log: string[] = [];
    class CreateTask extends BaseTask<{ label: string }> {
      get taskName() { return 'create'; }
      async execute(): Promise<TaskResult> {
        log.push(`create:${this.options.label}`);
        return {
          success: true,
          rollback: { taskName: 'remove', payload: { label: this.options.label } },
        };
      }
    }
    class RemoveTask extends BaseTask<{ label: string }> {
      get taskName() { return 'remove'; }
      async execute(): Promise<TaskResult> {
        log.push(`remove:${this.options.label}`);
        return { success: true };
      }
    }
    class TickTask extends BaseTask<{ label: string }> {
      get taskName() { return 'tick'; }
      async execute(): Promise<TaskResult> {
        log.push(`tick:${this.options.label}`);
        return { success: true };
      }
    }
    const registry = new TaskRegistry()
      .registerClassPath('test.Create', CreateTask as unknown as TaskConstructor)
      .registerClassPath('test.Remove', RemoveTask as unknown as TaskConstructor)
      .registerClassPath('test.Tick', TickTask as unknown as TaskConstructor)
      .registerClassPath('test.Fail', FailTask as unknown as TaskConstructor);
    const runner = new FlowRunner({
      tasks: {
        create: { class_path: 'test.Create', options: {} },
        remove: { class_path: 'test.Remove', options: {} },
        tick: { class_path: 'test.Tick', options: {} },
        fail: { class_path: 'test.Fail', options: {} },
      },
      flows: {
        f: {
          description: 'rollback-then-finally',
          rollback_on_failure: true,
          finally: [{ task: 'tick', options: { label: 'final' } }],
          steps: {
            '1': { task: 'create', options: { label: 'a' } },
            '2': { task: 'fail' },
          },
        },
      },
      registry,
      context: {},
    });
    const result = await runner.run({ flowName: 'f' });
    expect(result.success).toBe(false);
    expect(log).toEqual(['create:a', 'remove:a', 'tick:final']);
  });
});

// ---------------------------------------------------------------------------
// Rollback records attached to a step that FAILED after partly applying
// ---------------------------------------------------------------------------

/** Succeeds and records its inverse. */
function createTaskClass(log: string[]) {
  return class CreateTask extends BaseTask<{ label: string }> {
    get taskName() { return 'create'; }
    async execute(): Promise<TaskResult> {
      log.push(`create:${this.options.label}`);
      return {
        success: true,
        rollback: { taskName: 'remove', payload: { label: this.options.label } },
      };
    }
  };
}

/** Fails, but part of the mutation landed, so it records the inverse for that part. */
function partialTaskClass(log: string[]) {
  return class PartialTask extends BaseTask<{ label: string }> {
    get taskName() { return 'partial'; }
    async execute(): Promise<TaskResult> {
      log.push(`partial:${this.options.label}`);
      return {
        success: false,
        error: new Error('applied part of the change, then gave up'),
        rollback: { taskName: 'remove', payload: { label: this.options.label } },
      };
    }
  };
}

function removeTaskClass(log: string[]) {
  return class RemoveTask extends BaseTask<{ label: string }> {
    get taskName() { return 'remove'; }
    async execute(): Promise<TaskResult> {
      log.push(`remove:${this.options.label}`);
      return { success: true };
    }
  };
}

function partialRollbackRunner(
  log: string[],
  flows: Record<string, FlowDefinition>,
  extraTasks: Record<string, TaskDefinition> = {},
  extraClasses: Record<string, TaskConstructor> = {},
): FlowRunner {
  const registry = new TaskRegistry()
    .registerClassPath('test.Create', createTaskClass(log) as unknown as TaskConstructor)
    .registerClassPath('test.Partial', partialTaskClass(log) as unknown as TaskConstructor)
    .registerClassPath('test.Remove', removeTaskClass(log) as unknown as TaskConstructor)
    .registerClassPath('test.Fail', FailTask as unknown as TaskConstructor);
  for (const [path, ctor] of Object.entries(extraClasses)) registry.registerClassPath(path, ctor);
  return new FlowRunner({
    tasks: {
      create: { class_path: 'test.Create', options: {} },
      partial: { class_path: 'test.Partial', options: {} },
      remove: { class_path: 'test.Remove', options: {} },
      fail: { class_path: 'test.Fail', options: {} },
      ...extraTasks,
    },
    flows,
    registry,
    context: {},
  });
}

describe('FlowRunner - rollback records from a failed step', () => {
  it('invokes a failing step’s own inverse first, then unwinds the earlier steps', async () => {
    const log: string[] = [];
    const runner = partialRollbackRunner(log, {
      f: {
        description: 'partial-write-stops-the-run',
        rollback_on_failure: true,
        steps: {
          '1': { task: 'create', options: { label: 'a' } },
          '2': { task: 'create', options: { label: 'b' } },
          '3': { task: 'partial', options: { label: 'c' } },
        },
      },
    });
    const result = await runner.run({ flowName: 'f' });
    expect(result.success).toBe(false);
    // The partial write is the innermost change, so its inverse runs first.
    expect(log).toEqual([
      'create:a',
      'create:b',
      'partial:c',
      'remove:c',
      'remove:b',
      'remove:a',
    ]);
    expect(result.rollback).toEqual({ attempted: 3, succeeded: 3, errors: [] });
  });

  it('harvests the record when ignore_failure lets the run continue', async () => {
    const log: string[] = [];
    const runner = partialRollbackRunner(log, {
      f: {
        description: 'partial-write-then-the-run-continues',
        rollback_on_failure: true,
        steps: {
          '1': { task: 'partial', options: { label: 'a' }, ignore_failure: true },
          '2': { task: 'create', options: { label: 'b' } },
          '3': { task: 'fail' },
        },
      },
    });
    const result = await runner.run({ flowName: 'f' });
    expect(result.success).toBe(false);
    expect(result.steps[0]!.ignoredFailure).toBe(true);
    // Records unwind in reverse application order, the tolerated failure included.
    expect(log).toEqual(['partial:a', 'create:b', 'remove:b', 'remove:a']);
    expect(result.rollback).toEqual({ attempted: 2, succeeded: 2, errors: [] });
  });

  it('bubbles a nested flow’s failing step record up to the parent', async () => {
    const log: string[] = [];
    const runner = partialRollbackRunner(log, {
      inner: {
        description: 'inner',
        steps: {
          '1': { task: 'create', options: { label: 'a' } },
          '2': { task: 'partial', options: { label: 'b' } },
        },
      },
      outer: {
        description: 'outer',
        rollback_on_failure: true,
        steps: {
          '1': { flow: 'inner' },
        },
      },
    });
    const result = await runner.run({ flowName: 'outer' });
    expect(result.success).toBe(false);
    expect(log).toEqual(['create:a', 'partial:b', 'remove:b', 'remove:a']);
    expect(result.rollback).toEqual({ attempted: 2, succeeded: 2, errors: [] });
    // The child's step results survive on the parent's step, so a caller can
    // say which child step failed instead of parsing the run error message.
    const nested = result.steps[0]!.nestedSteps!;
    expect(nested).toHaveLength(2);
    expect(nested[1]!.name).toBe('partial');
    expect(nested[1]!.result!.success).toBe(false);
    expect(nested[1]!.result!.rollback!.taskName).toBe('remove');
  });

  it('invents no record for a failing step that carries none', async () => {
    const log: string[] = [];
    const runner = partialRollbackRunner(log, {
      f: {
        description: 'failure-without-a-record',
        rollback_on_failure: true,
        steps: {
          '1': { task: 'create', options: { label: 'a' } },
          '2': { task: 'fail' },
        },
      },
    });
    const result = await runner.run({ flowName: 'f' });
    expect(result.success).toBe(false);
    expect(log).toEqual(['create:a', 'remove:a']);
    expect(result.rollback).toEqual({ attempted: 1, succeeded: 1, errors: [] });
  });

  it('runs no inverse from a failed step when rollback_on_failure is off', async () => {
    const log: string[] = [];
    const runner = partialRollbackRunner(log, {
      f: {
        description: 'rollback-off',
        steps: {
          '1': { task: 'create', options: { label: 'a' } },
          '2': { task: 'partial', options: { label: 'b' } },
        },
      },
    });
    const result = await runner.run({ flowName: 'f' });
    expect(result.success).toBe(false);
    expect(log).toEqual(['create:a', 'partial:b']);
    expect(result.rollback).toBeUndefined();
  });

  it('marks a rollback error that came from a failed step', async () => {
    const log: string[] = [];
    class BadRemoveTask extends BaseTask<{ label: string }> {
      get taskName() { return 'bad_remove'; }
      async execute(): Promise<TaskResult> {
        log.push(`bad_remove:${this.options.label}`);
        return { success: false, error: new Error('cannot undo the partial write') };
      }
    }
    class HalfWrittenTask extends BaseTask<{ label: string }> {
      get taskName() { return 'half_written'; }
      async execute(): Promise<TaskResult> {
        log.push(`half_written:${this.options.label}`);
        return {
          success: false,
          error: new Error('applied part of the change, then gave up'),
          rollback: { taskName: 'bad_remove', payload: { label: this.options.label } },
        };
      }
    }
    const runner = partialRollbackRunner(
      log,
      {
        f: {
          description: 'inverse-of-a-partial-write-fails',
          rollback_on_failure: true,
          steps: {
            '1': { task: 'create', options: { label: 'a' } },
            '2': { task: 'half_written', options: { label: 'b' } },
          },
        },
      },
      {
        bad_remove: { class_path: 'test.BadRemove', options: {} },
        half_written: { class_path: 'test.HalfWritten', options: {} },
      },
      {
        'test.BadRemove': BadRemoveTask as unknown as TaskConstructor,
        'test.HalfWritten': HalfWrittenTask as unknown as TaskConstructor,
      },
    );
    const result = await runner.run({ flowName: 'f' });
    expect(result.success).toBe(false);
    expect(log).toEqual(['create:a', 'half_written:b', 'bad_remove:b', 'remove:a']);
    expect(result.rollback!.attempted).toBe(2);
    expect(result.rollback!.succeeded).toBe(1);
    expect(result.rollback!.errors).toHaveLength(1);
    expect(result.rollback!.errors[0]!.taskName).toBe('bad_remove');
    expect(result.rollback!.errors[0]!.fromFailedStep).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Phase 3 — sub-flow option overrides, when, ignore_failure, plan expansion
// ---------------------------------------------------------------------------

describe('FlowRunner — sub-flow option overrides', () => {
  it('threads an enclosing flow step’s overrides into a nested flow task', async () => {
    const log: string[] = [];
    const runner = makeRunner(
      { rec: { class_path: 'test.Record', options: { label: 'default' } } },
      {
        inner: { description: 'Inner', steps: { '1': { task: 'rec' } } },
        outer: {
          description: 'Outer',
          steps: { '1': { flow: 'inner', options: { rec: { label: 'injected' } } } },
        },
      },
      { __log: log },
    );
    const result = await runner.run({ flowName: 'outer' });
    expect(result.success).toBe(true);
    expect(log).toEqual(['injected']); // previously ['default'] — overrides were dropped
  });

  it('precedence: task default < parent override < step inline < runtime params', async () => {
    const run = async (params?: Record<string, unknown>): Promise<string[]> => {
      const log: string[] = [];
      const runner = makeRunner(
        { rec: { class_path: 'test.Record', options: { label: 'default' } } },
        {
          inner: {
            description: 'Inner',
            steps: {
              '1': { task: 'rec' }, // takes the parent override
              '2': { task: 'rec', options: { label: 'inline' } }, // inline beats parent override
            },
          },
          outer: {
            description: 'Outer',
            steps: { '1': { flow: 'inner', options: { rec: { label: 'parent' } } } },
          },
        },
        { __log: log },
      );
      await runner.run({ flowName: 'outer', params });
      return log;
    };

    expect(await run()).toEqual(['parent', 'inline']);
    expect(await run({ label: 'runtime' })).toEqual(['runtime', 'runtime']); // params win over all
  });
});

describe('FlowRunner — when conditions', () => {
  it('skips a step when `when` is the literal false and runs when true', async () => {
    const log: string[] = [];
    const runner = makeRunner(
      { rec: { class_path: 'test.Record', options: {} } },
      {
        f: {
          description: 'when',
          steps: {
            '1': { task: 'rec', options: { label: 'a' } },
            '2': { task: 'rec', options: { label: 'b' }, when: false },
            '3': { task: 'rec', options: { label: 'c' }, when: true },
          },
        },
      },
      { __log: log },
    );
    const result = await runner.run({ flowName: 'f' });
    expect(result.success).toBe(true);
    expect(log).toEqual(['a', 'c']);
    expect(result.steps[1]!.skipped).toBe(true);
    expect(result.steps[1]!.skipReason).toBe('when');
  });

  it('evaluates a string `when` via built-in ${...} reference truthiness', async () => {
    const log: string[] = [];
    const runner = makeRunner(
      { rec: { class_path: 'test.Record', options: {} } },
      {
        f: {
          description: 'when-ref',
          steps: {
            '1': { task: 'rec', options: { label: 'on' } },
            '2': { task: 'rec', options: { label: 'ran' }, when: '${steps.1.label}' }, // 'on' truthy
            '3': { task: 'rec', options: { label: 'gone' }, when: '${steps.1.missing}' }, // undefined → falsy
          },
        },
      },
      { __log: log },
    );
    const result = await runner.run({ flowName: 'f' });
    expect(result.success).toBe(true);
    expect(log).toEqual(['on', 'ran']);
    expect(result.steps[2]!.skipReason).toBe('when');
  });

  it('uses a custom conditionEvaluator for string `when`', async () => {
    const log: string[] = [];
    const runner = new FlowRunner({
      tasks: { rec: { class_path: 'test.Record', options: {} } },
      flows: {
        f: {
          description: 'ce',
          steps: {
            '1': { task: 'rec', options: { label: 'prod' }, when: 'env == prod' },
            '2': { task: 'rec', options: { label: 'dev' }, when: 'env == dev' },
          },
        },
      },
      registry: createRegistry(),
      context: { __log: log },
      conditionEvaluator: (expr) => expr === 'env == prod',
    });
    await runner.run({ flowName: 'f' });
    expect(log).toEqual(['prod']);
  });
});

describe('FlowRunner — ignore_failure', () => {
  it('records a failed step but continues the flow', async () => {
    const log: string[] = [];
    const runner = makeRunner(
      {
        rec: { class_path: 'test.Record', options: {} },
        fail: { class_path: 'test.Fail', options: {} },
      },
      {
        f: {
          description: 'ignore',
          steps: {
            '1': { task: 'rec', options: { label: 'before' } },
            '2': { task: 'fail', ignore_failure: true },
            '3': { task: 'rec', options: { label: 'after' } },
          },
        },
      },
      { __log: log },
    );
    const result = await runner.run({ flowName: 'f' });
    expect(result.success).toBe(true);
    expect(log).toEqual(['before', 'after']);
    expect(result.steps[1]!.result?.success).toBe(false);
    expect(result.steps[1]!.ignoredFailure).toBe(true);
  });

  it('without ignore_failure the same flow aborts', async () => {
    const log: string[] = [];
    const runner = makeRunner(
      {
        rec: { class_path: 'test.Record', options: {} },
        fail: { class_path: 'test.Fail', options: {} },
      },
      {
        f: {
          description: 'no-ignore',
          steps: {
            '1': { task: 'rec', options: { label: 'before' } },
            '2': { task: 'fail' },
            '3': { task: 'rec', options: { label: 'after' } },
          },
        },
      },
      { __log: log },
    );
    const result = await runner.run({ flowName: 'f' });
    expect(result.success).toBe(false);
    expect(log).toEqual(['before']);
  });
});

describe('FlowRunner — plan expansion', () => {
  it('expands nested flows with hierarchical paths only when opted in', async () => {
    const runner = makeRunner(
      { rec: { class_path: 'test.Record', options: {} } },
      {
        inner: {
          description: 'Inner',
          steps: { '1': { task: 'rec' }, '2': { task: 'rec' } },
        },
        outer: {
          description: 'Outer',
          steps: { '1': { task: 'rec' }, '2': { flow: 'inner' } },
        },
      },
    );

    const flat = await runner.run({ flowName: 'outer', plan: true });
    expect(flat.steps).toHaveLength(2); // default unchanged: one line per flow step
    expect((flat.steps[1] as unknown as { path?: string }).path).toBeUndefined();

    const expanded = await runner.run({ flowName: 'outer', plan: true, expandNestedFlows: true });
    expect(expanded.steps.map((s) => (s as unknown as { path?: string }).path)).toEqual([
      '1',
      '2',
      '2/1',
      '2/2',
    ]);
  });
});
