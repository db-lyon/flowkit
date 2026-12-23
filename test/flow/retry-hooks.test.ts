import { describe, it, expect } from 'vitest';
import { FlowRunner, type FlowRunnerConfig, type FlowRunResult, type PlanStep } from '../../src/flow/runner.js';
import type { ChildStepSpec, ChildStepTarget } from '../../src/task/composite.js';
import { BaseTask, type TaskResult } from '../../src/task/base-task.js';
import { TaskRegistry, type TaskConstructor } from '../../src/task/registry.js';
import { FlowStepSchema, type FlowDefinition } from '../../src/config/schema.js';

/** An error carrying a structured code, as a host task would report it. */
class CodedError extends Error {
  constructor(message: string, readonly code: string) {
    super(message);
  }
}

interface Script {
  calls: number;
  /** Results by call number (1-based); past the end, the last one repeats. */
  results: TaskResult[];
}

function runnerFor(
  script: Script,
  flows: Record<string, FlowDefinition> = {},
  extra: Partial<FlowRunnerConfig> = {},
): FlowRunner {
  class ScriptedTask extends BaseTask {
    get taskName() {
      return 'scripted';
    }
    async execute(): Promise<TaskResult> {
      script.calls++;
      return script.results[Math.min(script.calls, script.results.length) - 1]!;
    }
  }
  return new FlowRunner({
    tasks: { scripted: { class_path: 'test.Scripted', options: {} } },
    flows,
    registry: new TaskRegistry().registerClassPath('test.Scripted', ScriptedTask as unknown as TaskConstructor),
    context: {},
    ...extra,
  });
}

const fail = (message = 'transient', code = 'E_BUSY'): TaskResult => ({
  success: false,
  error: new CodedError(message, code),
});
const ok: TaskResult = { success: true, data: { ok: true } };

describe('retry hook: cancel signal during the delay', () => {
  it('ends a flow step retry at once when the context signal aborts', async () => {
    const controller = new AbortController();
    const script: Script = { calls: 0, results: [fail()] };
    const runner = runnerFor(
      script,
      { f: { steps: { '1': { task: 'scripted', retries: 3, retryDelay: 60_000 } } } },
      { context: { signal: controller.signal } },
    );
    setTimeout(() => controller.abort(), 20);
    const started = Date.now();
    const result = await runner.run({ flowName: 'f' });
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(result.success).toBe(false);
    expect(script.calls).toBe(1);
    expect(result.steps[0]!.attempts).toBe(1);
    expect(result.steps[0]!.retryStop).toEqual({ reason: 'cancelled', attempt: 1, delayMs: 60_000 });
  });

  it('ends a runTask retry at once when the per-call signal aborts', async () => {
    const controller = new AbortController();
    const script: Script = { calls: 0, results: [fail()] };
    const runner = runnerFor(script);
    setTimeout(() => controller.abort(), 20);
    const started = Date.now();
    const result = await runner.runTask('scripted', {}, { retries: 3, retryDelay: 60_000, signal: controller.signal });
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(result.success).toBe(false);
    expect(result.error?.message).toBe('transient');
    expect(script.calls).toBe(1);
    expect(result.retryStop).toEqual({ reason: 'cancelled', attempt: 1, delayMs: 60_000 });
  });

  it('does not retry when the signal aborted before the delay', async () => {
    const controller = new AbortController();
    controller.abort();
    const script: Script = { calls: 0, results: [fail()] };
    const runner = runnerFor(script, {}, { context: { signal: controller.signal } });
    const result = await runner.runTask('scripted', {}, { retries: 3 });
    expect(script.calls).toBe(1);
    expect(result.retryStop?.reason).toBe('cancelled');
  });
});

describe('retry hook: delay function', () => {
  it('calls a runner-wide delay function with each failed attempt and waits that long', async () => {
    const seen: number[] = [];
    const script: Script = { calls: 0, results: [fail(), fail(), ok] };
    const runner = runnerFor(
      script,
      { f: { steps: { '1': { task: 'scripted', retries: 2 } } } },
      { retry: { retryDelay: (attempt) => (seen.push(attempt), 40 * attempt) } },
    );
    const started = Date.now();
    const result = await runner.run({ flowName: 'f' });
    expect(result.success).toBe(true);
    expect(seen).toEqual([1, 2]);
    // 40 ms then 80 ms. Allow timer coarseness.
    expect(Date.now() - started).toBeGreaterThanOrEqual(110);
  });

  it('computes the cci schedule for runTask: 5 s, then 30 s longer each retry', async () => {
    // Each call stops before waiting, so the test reads the schedule without sleeping.
    const script: Script = { calls: 0, results: [fail()] };
    const runner = runnerFor(script);
    const delays: number[] = [];
    for (const priorAttempts of [0, 1, 2]) {
      const result = await runner.runTask('scripted', {}, {
        retries: 5,
        priorAttempts,
        retryDelay: (attempt) => 5_000 + 30_000 * (attempt - 1),
        beforeRetry: () => ({ stop: 'RETRY_WAIT' }),
      });
      delays.push(result.retryStop!.delayMs);
    }
    expect(delays).toEqual([5_000, 35_000, 65_000]);
  });

  it('lets a step’s own retryDelay win over the runner-wide function', async () => {
    let called = false;
    const script: Script = { calls: 0, results: [fail(), ok] };
    const runner = runnerFor(
      script,
      { f: { steps: { '1': { task: 'scripted', retries: 1, retryDelay: 0 } } } },
      { retry: { retryDelay: () => ((called = true), 0) } },
    );
    expect((await runner.run({ flowName: 'f' })).success).toBe(true);
    expect(called).toBe(false);
  });

  it('fails the call when a delay function returns a negative number', async () => {
    const script: Script = { calls: 0, results: [fail()] };
    const runner = runnerFor(script);
    const result = await runner.runTask('scripted', {}, { retries: 1, retryDelay: () => -1 });
    expect(result.success).toBe(false);
    expect(result.error).toBeInstanceOf(RangeError);
    expect(script.calls).toBe(1);
  });
});

describe('retry hook: per-step delay function', () => {
  /** Two steps that each fail twice, then succeed. */
  function twoSteps(): Script {
    return { calls: 0, results: [fail(), fail(), ok, fail(), fail(), ok] };
  }

  it('gives one flow step its own growing schedule', async () => {
    const delays: Array<[string, number, number]> = [];
    const script: Script = { calls: 0, results: [fail(), fail(), ok] };
    const runner = runnerFor(
      script,
      {
        f: {
          steps: { '1': { task: 'scripted', retries: 3, retryDelay: (attempt) => 5 + 10 * (attempt - 1) } },
        },
      },
      { hooks: { beforeRetry: (step, attempt, delayMs) => void delays.push([step.name, attempt, delayMs]) } },
    );
    const started = Date.now();
    const result = await runner.run({ flowName: 'f' });
    expect(result.success).toBe(true);
    expect(result.steps[0]!.attempts).toBe(3);
    expect(delays).toEqual([
      ['scripted', 1, 5],
      ['scripted', 2, 15],
    ]);
    expect(Date.now() - started).toBeGreaterThanOrEqual(15);
  });

  it('uses the runner default for a step without its own delay, and the step function for one with it', async () => {
    const delays: Array<[number, number]> = [];
    const runner = runnerFor(
      twoSteps(),
      {
        f: {
          steps: {
            '1': { task: 'scripted', retries: 2 },
            '2': { task: 'scripted', retries: 2, retryDelay: (attempt) => 2 * attempt },
          },
        },
      },
      {
        retry: { retryDelay: (attempt) => 3 * attempt },
        hooks: { beforeRetry: (step, attempt, delayMs) => void delays.push([step.stepNumber, delayMs]) },
      },
    );
    const result = await runner.run({ flowName: 'f' });
    expect(result.success).toBe(true);
    expect(delays).toEqual([
      [1, 3],
      [1, 6],
      [2, 2],
      [2, 4],
    ]);
  });

  it('keeps a fixed number working, and it also wins over the runner default', async () => {
    const delays: number[] = [];
    const runner = runnerFor(
      { calls: 0, results: [fail(), fail(), ok] },
      { f: { steps: { '1': { task: 'scripted', retries: 2, retryDelay: 1 } } } },
      {
        retry: { retryDelay: () => 60_000 },
        hooks: { beforeRetry: (_step, _attempt, delayMs) => void delays.push(delayMs) },
      },
    );
    expect((await runner.run({ flowName: 'f' })).success).toBe(true);
    expect(delays).toEqual([1, 1]);
  });

  it('shows the step function on the plan, and fails the step on a negative delay', async () => {
    const schedule = (attempt: number) => attempt - 2;
    const script: Script = { calls: 0, results: [fail()] };
    const runner = runnerFor(script, { f: { steps: { '1': { task: 'scripted', retries: 3, retryDelay: schedule } } } });
    expect(runner.describeFlow('f').steps[0]!.retryDelay).toBe(schedule);
    const result = await runner.run({ flowName: 'f' });
    expect(result.success).toBe(false);
    expect(result.steps[0]!.result?.error).toBeInstanceOf(RangeError);
    expect(script.calls).toBe(1);
  });

  it('lets the step schema accept a number or a function, and nothing else', () => {
    expect(FlowStepSchema.safeParse({ task: 't', retryDelay: 500 }).success).toBe(true);
    expect(FlowStepSchema.safeParse({ task: 't', retryDelay: (n: number) => n }).success).toBe(true);
    expect(FlowStepSchema.safeParse({ task: 't', retryDelay: '500' }).success).toBe(false);
    expect(FlowStepSchema.safeParse({ task: 't', retryDelay: -1 }).success).toBe(false);
  });
});

/**
 * A runner whose flow `f` runs one composite step, `parent`. The composite runs
 * `target` once as a child step with `spec`. Flow `g` is a single `scripted` step.
 */
function compositeRunner(
  script: Script,
  target: ChildStepTarget,
  spec: ChildStepSpec,
  extra: Partial<FlowRunnerConfig> = {},
): FlowRunner {
  class ScriptedTask extends BaseTask {
    get taskName() {
      return 'scripted';
    }
    async execute(): Promise<TaskResult> {
      script.calls++;
      return script.results[Math.min(script.calls, script.results.length) - 1]!;
    }
  }
  class ParentTask extends BaseTask {
    get taskName() {
      return 'parent';
    }
    async execute(): Promise<TaskResult> {
      const child = await this.step(target, {}, spec);
      return { success: child.success, error: child.error };
    }
  }
  return new FlowRunner({
    tasks: {
      scripted: { class_path: 'test.Scripted', options: {} },
      parent: { class_path: 'test.Parent', options: {} },
    },
    flows: {
      f: { steps: { '1': { task: 'parent' } } },
      g: { steps: { '1': { task: 'scripted' } } },
    },
    registry: new TaskRegistry()
      .registerClassPath('test.Scripted', ScriptedTask as unknown as TaskConstructor)
      .registerClassPath('test.Parent', ParentTask as unknown as TaskConstructor),
    context: {},
    ...extra,
  });
}

describe('retry hook: child step delay function', () => {
  it('waits the delays a composite child’s function computes', async () => {
    const script: Script = { calls: 0, results: [fail(), fail(), ok] };
    const seen: number[] = [];
    const delays: Array<[string, number, number]> = [];
    // Typed as ChildStepSpec with no cast: a function delay is accepted.
    const runner = compositeRunner(
      script,
      'scripted',
      { retries: 3, retryDelay: (attempt) => (seen.push(attempt), 5 + 10 * (attempt - 1)) },
      {
        retry: { retryDelay: () => 60_000 },
        hooks: { beforeRetry: (step, attempt, delayMs) => void delays.push([step.name, attempt, delayMs]) },
      },
    );
    const started = Date.now();
    const result = await runner.run({ flowName: 'f' });
    expect(result.success).toBe(true);
    expect(script.calls).toBe(3);
    expect(seen).toEqual([1, 2]);
    expect(delays).toEqual([
      ['scripted', 1, 5],
      ['scripted', 2, 15],
    ]);
    const elapsed = Date.now() - started;
    // 5 + 15 ms; a little slack for timer granularity.
    expect(elapsed).toBeGreaterThanOrEqual(15);
    expect(elapsed).toBeLessThan(60_000);
  });
});

describe('retry hook: child step retryWhen', () => {
  const busyOnly = (result: TaskResult | FlowRunResult): boolean =>
    (result.error as CodedError | undefined)?.code === 'E_BUSY';

  it('retries a task child only on the errors its predicate accepts', async () => {
    const seen: number[] = [];
    const script: Script = { calls: 0, results: [fail('busy', 'E_BUSY'), fail('denied', 'E_DENIED'), ok] };
    const runner = compositeRunner(script, 'scripted', {
      retries: 20,
      retryOn: 'denied',
      retryWhen: (result, attempt) => (seen.push(attempt), busyOnly(result)),
    });
    const result = await runner.run({ flowName: 'f' });
    expect(result.success).toBe(false);
    expect(script.calls).toBe(2);
    expect(seen).toEqual([1, 2]);
    expect(result.steps[0]!.result!.error!.message).toBe('denied');
  });

  it('wins over the runner-wide retryWhen', async () => {
    const script: Script = { calls: 0, results: [fail('denied', 'E_DENIED'), ok] };
    const runner = compositeRunner(
      script,
      'scripted',
      { retries: 20, retryWhen: busyOnly },
      { retry: { retryWhen: () => true } },
    );
    const result = await runner.run({ flowName: 'f' });
    expect(result.success).toBe(false);
    expect(script.calls).toBe(1);
  });

  it('decides retries of a flow child from the flow’s result', async () => {
    const results: Array<TaskResult | FlowRunResult> = [];
    const script: Script = { calls: 0, results: [fail('busy'), fail('denied'), ok] };
    const runner = compositeRunner(script, { flow: 'g' }, {
      retries: 20,
      retryWhen: (result) => (results.push(result), !(result.error?.message ?? '').includes('denied')),
    });
    const result = await runner.run({ flowName: 'f' });
    expect(result.success).toBe(false);
    expect(script.calls).toBe(2);
    expect(results).toHaveLength(2);
    expect(results.every((r) => 'steps' in r)).toBe(true);
  });
});

describe('retry hook: retryWhen', () => {
  it('retries on a structured error code and replaces the retryOn substring match', async () => {
    const seen: number[] = [];
    const script: Script = { calls: 0, results: [fail('no match here', 'E_BUSY'), ok] };
    const runner = runnerFor(
      script,
      { f: { steps: { '1': { task: 'scripted', retries: 2, retryOn: 'transient' } } } },
      {
        retry: {
          retryWhen: (result, attempt) => {
            seen.push(attempt);
            return (result.error as CodedError | undefined)?.code === 'E_BUSY';
          },
        },
      },
    );
    const result = await runner.run({ flowName: 'f' });
    expect(result.success).toBe(true);
    expect(script.calls).toBe(2);
    expect(seen).toEqual([1]);
  });

  it('stops retrying when retryWhen returns false, even if retryOn would match', async () => {
    const script: Script = { calls: 0, results: [fail('transient', 'E_AUTH')] };
    const runner = runnerFor(script);
    const result = await runner.runTask('scripted', {}, {
      retries: 3,
      retryOn: 'transient',
      retryWhen: (r) => (r.error as CodedError | undefined)?.code === 'E_BUSY',
    });
    expect(result.success).toBe(false);
    expect(script.calls).toBe(1);
    expect(result.attempts).toBe(1);
    expect(result.retryStop).toBeUndefined();
  });
});

describe('retry hook: beforeRetry', () => {
  it('stops a runTask retry with a resumable outcome distinct from failure', async () => {
    const calls: Array<[string, number, number]> = [];
    const script: Script = { calls: 0, results: [fail()] };
    const runner = runnerFor(script);
    const result = await runner.runTask('scripted', {}, {
      retries: 5,
      retryDelay: 1_000,
      beforeRetry: (step: PlanStep, attempt, delayMs) => {
        calls.push([step.name, attempt, delayMs]);
        return { stop: 'RETRY_WAIT' };
      },
    });
    expect(script.calls).toBe(1);
    expect(calls).toEqual([['scripted', 1, 1_000]]);
    expect(result.success).toBe(false);
    expect(result.attempts).toBe(1);
    expect(result.retryStop).toEqual({ reason: 'stopped', stop: 'RETRY_WAIT', attempt: 1, delayMs: 1_000 });
  });

  it('runs hooks.beforeRetry for flow steps and marks the stopped step', async () => {
    const script: Script = { calls: 0, results: [fail(), fail(), ok] };
    const runner = runnerFor(
      script,
      { f: { steps: { '1': { task: 'scripted', retries: 5 } } } },
      { hooks: { beforeRetry: async (_step, attempt) => (attempt === 2 ? { stop: 'RETRY_WAIT' } : undefined) } },
    );
    const result = await runner.run({ flowName: 'f' });
    expect(script.calls).toBe(2);
    expect(result.success).toBe(false);
    expect(result.steps[0]!.attempts).toBe(2);
    expect(result.steps[0]!.previousAttempts).toHaveLength(1);
    expect(result.steps[0]!.retryStop).toEqual({ reason: 'stopped', stop: 'RETRY_WAIT', attempt: 2, delayMs: 0 });
  });

  it('retries as usual when beforeRetry returns nothing', async () => {
    const script: Script = { calls: 0, results: [fail(), ok] };
    const runner = runnerFor(script);
    const result = await runner.runTask('scripted', {}, { retries: 1, beforeRetry: () => undefined });
    expect(result.success).toBe(true);
    expect(result.attempts).toBe(2);
    expect(result.retryStop).toBeUndefined();
  });
});

describe('retry hook: prior attempts', () => {
  it('continues the attempt count and the delay schedule of a resumed run', async () => {
    const seen: number[] = [];
    const script: Script = { calls: 0, results: [fail()] };
    const runner = runnerFor(script);
    const result = await runner.runTask('scripted', {}, {
      retries: 3,
      priorAttempts: 2,
      retryDelay: (attempt) => (seen.push(attempt), 0),
    });
    // Attempts 3 and 4 run; 4 is the last of 1 + 3.
    expect(script.calls).toBe(2);
    expect(seen).toEqual([3]);
    expect(result.attempts).toBe(4);
  });

  it('still runs one attempt when the prior attempts used the whole budget', async () => {
    const script: Script = { calls: 0, results: [fail()] };
    const runner = runnerFor(script);
    const result = await runner.runTask('scripted', {}, { retries: 2, priorAttempts: 5 });
    expect(script.calls).toBe(1);
    expect(result.attempts).toBe(6);
  });

  it('rejects a negative prior-attempt count without running the task', async () => {
    const script: Script = { calls: 0, results: [ok] };
    const runner = runnerFor(script);
    const result = await runner.runTask('scripted', {}, { priorAttempts: -1 });
    expect(result.success).toBe(false);
    expect(result.error).toBeInstanceOf(TypeError);
    expect(script.calls).toBe(0);
  });
});

describe('retry hook: per-call runTask settings', () => {
  it('retries a task with no step definition', async () => {
    const script: Script = { calls: 0, results: [fail(), fail(), ok] };
    const runner = runnerFor(script);
    const result = await runner.runTask('scripted', {}, { retries: 2 });
    expect(result.success).toBe(true);
    expect(script.calls).toBe(3);
    expect(result.attempts).toBe(3);
  });

  it('honors retryOn per call', async () => {
    const script: Script = { calls: 0, results: [fail('permanent')] };
    const runner = runnerFor(script);
    const result = await runner.runTask('scripted', {}, { retries: 2, retryOn: 'transient' });
    expect(script.calls).toBe(1);
    expect(result.attempts).toBe(1);
  });

  it('runs once and adds no retry fields without settings, as before', async () => {
    const script: Script = { calls: 0, results: [fail(), ok] };
    const runner = runnerFor(script, {}, { retry: { retryWhen: () => true } });
    const result = await runner.runTask('scripted');
    expect(result.success).toBe(false);
    expect(script.calls).toBe(1);
    expect(result).not.toHaveProperty('attempts');
    expect(result).not.toHaveProperty('retryStop');
  });
});
