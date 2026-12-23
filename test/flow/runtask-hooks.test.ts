import { describe, it, expect } from 'vitest';
import {
  FlowRunner,
  type FlowRunnerHooks,
  type FlowStepResult,
  type PlanStep,
} from '../../src/flow/runner.js';
import { BaseTask, type TaskResult } from '../../src/task/base-task.js';
import { TaskRegistry, type TaskConstructor } from '../../src/task/registry.js';

interface Script {
  calls: number;
  /** Results by call number (1-based); past the end, the last one repeats. */
  results: TaskResult[];
}

const fail = (message = 'transient'): TaskResult => ({ success: false, error: new Error(message) });
const ok: TaskResult = { success: true, data: { ok: true } };

/** Hooks that log each call as a short event string, and keep the arguments. */
function recordingHooks(overrides: Partial<FlowRunnerHooks> = {}) {
  const events: string[] = [];
  const args = {
    before: [] as PlanStep[],
    after: [] as Array<[PlanStep, FlowStepResult]>,
    error: [] as Array<[PlanStep, Error, FlowStepResult[]]>,
  };
  const hooks: FlowRunnerHooks = {
    beforeStep: async (step) => {
      events.push(`before:${step.name}`);
      args.before.push(step);
    },
    afterStep: async (step, result) => {
      events.push(`after:${step.name}:${result.result?.success}`);
      args.after.push([step, result]);
    },
    onStepError: async (step, error, completed) => {
      events.push(`error:${step.name}:${error.message}`);
      args.error.push([step, error, completed]);
    },
    beforeRetry: (_step, attempt) => {
      events.push(`retry:${attempt}`);
    },
    ...overrides,
  };
  return { events, args, hooks };
}

function runnerFor(script: Script, hooks: FlowRunnerHooks): FlowRunner {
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
    flows: { f: { steps: { '1': { task: 'scripted', retries: 2 } } } },
    registry: new TaskRegistry().registerClassPath('test.Scripted', ScriptedTask as unknown as TaskConstructor),
    context: {},
    hooks,
  });
}

describe('runTask step hooks', () => {
  it('fires beforeStep and afterStep around a successful call, and no onStepError', async () => {
    const { events, args, hooks } = recordingHooks();
    const result = await runnerFor({ calls: 0, results: [ok] }, hooks).runTask('scripted', { a: 1 });
    expect(result.success).toBe(true);
    expect(events).toEqual(['before:scripted', 'after:scripted:true']);
    expect(args.before[0]).toMatchObject({
      stepNumber: 0,
      type: 'task',
      name: 'scripted',
      skipped: false,
      options: { a: 1 },
      runTask: true,
    });
    const [afterStep, record] = args.after[0]!;
    expect(afterStep).toBe(args.before[0]);
    expect(record).toMatchObject({ stepNumber: 0, type: 'task', name: 'scripted', skipped: false });
    expect(record.result).toBe(result);
    expect(record.duration).toBeGreaterThanOrEqual(0);
  });

  it('fires onStepError once, after afterStep, when the call fails', async () => {
    const { events, args, hooks } = recordingHooks();
    const result = await runnerFor({ calls: 0, results: [fail('boom')] }, hooks).runTask('scripted');
    expect(result.success).toBe(false);
    expect(events).toEqual(['before:scripted', 'after:scripted:false', 'error:scripted:boom']);
    const [step, error, completed] = args.error[0]!;
    expect(step).toBe(args.before[0]);
    expect(error).toBe(result.error);
    expect(completed).toEqual([args.after[0]![1]]);
  });

  it('fires each hook once around all retries, and onStepError once at the end', async () => {
    const { events, args, hooks } = recordingHooks();
    const script: Script = { calls: 0, results: [fail()] };
    const result = await runnerFor(script, hooks).runTask('scripted', {}, { retries: 2 });
    expect(script.calls).toBe(3);
    expect(events).toEqual([
      'before:scripted',
      'retry:1',
      'retry:2',
      'after:scripted:false',
      'error:scripted:transient',
    ]);
    const record = args.after[0]![1];
    expect(record.attempts).toBe(3);
    expect(record.previousAttempts).toHaveLength(2);
    expect(result.attempts).toBe(3);
  });

  it('matches the hook sequence of the same task run as a flow step', async () => {
    const flowHooks = recordingHooks();
    await runnerFor({ calls: 0, results: [fail(), ok] }, flowHooks.hooks).run({ flowName: 'f' });
    const taskHooks = recordingHooks();
    await runnerFor({ calls: 0, results: [fail(), ok] }, taskHooks.hooks).runTask('scripted', {}, { retries: 2 });
    expect(taskHooks.events).toEqual(flowHooks.events);

    expect(flowHooks.args.before[0]!.runTask).toBeUndefined();

    const failedFlow = recordingHooks();
    await runnerFor({ calls: 0, results: [fail()] }, failedFlow.hooks).run({ flowName: 'f' });
    const failedTask = recordingHooks();
    await runnerFor({ calls: 0, results: [fail()] }, failedTask.hooks).runTask('scripted', {}, { retries: 2 });
    expect(failedTask.events).toEqual(failedFlow.events);
  });

  it('reports a retry stop to afterStep and onStepError', async () => {
    const { events, args, hooks } = recordingHooks({ beforeRetry: () => ({ stop: 'RETRY_WAIT' }) });
    const result = await runnerFor({ calls: 0, results: [fail()] }, hooks).runTask('scripted', {}, { retries: 3 });
    expect(events).toEqual(['before:scripted', 'after:scripted:false', 'error:scripted:transient']);
    expect(args.error[0]![2][0]!.retryStop).toEqual({ reason: 'stopped', stop: 'RETRY_WAIT', attempt: 1, delayMs: 0 });
    expect(result.retryStop?.stop).toBe('RETRY_WAIT');
  });

  it('fails without running the task when beforeStep throws, skipping afterStep', async () => {
    const thrown = new Error('not now');
    const { events, args, hooks } = recordingHooks({
      beforeStep: async () => {
        throw thrown;
      },
    });
    const script: Script = { calls: 0, results: [ok] };
    const result = await runnerFor(script, hooks).runTask('scripted');
    expect(script.calls).toBe(0);
    expect(result).toEqual({ success: false, error: thrown });
    expect(events).toEqual(['error:scripted:not now']);
    expect(args.error[0]![2]).toEqual([expect.objectContaining({ name: 'scripted', result })]);
  });

  it('fails a successful call when afterStep throws', async () => {
    const { events, hooks } = recordingHooks({
      afterStep: async () => {
        throw new Error('observer broke');
      },
    });
    const result = await runnerFor({ calls: 0, results: [ok] }, hooks).runTask('scripted');
    expect(result.success).toBe(false);
    expect(result.error?.message).toBe('observer broke');
    expect(result.data).toEqual({ ok: true });
    expect(events).toEqual(['before:scripted', 'error:scripted:observer broke']);
  });

  it('keeps the outcome when onStepError throws', async () => {
    const { hooks } = recordingHooks({
      onStepError: async () => {
        throw new Error('observer broke');
      },
    });
    const result = await runnerFor({ calls: 0, results: [fail('boom')] }, hooks).runTask('scripted');
    expect(result.success).toBe(false);
    expect(result.error?.message).toBe('boom');
  });
});
