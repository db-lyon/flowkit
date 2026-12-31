import { expect, it, vi } from 'vitest';
import {
  BaseTask, EngineConfigSchema, FlowRunner, TaskRegistry, type FlowRunnerConfig,
  type RecoverySettings, type TaskFailure, type TaskResult,
} from '../../src/index.js';
import { recover, recoveryConfig } from '../../src/recovery/index.js';

const failure = new Error('failed');
const fail = () => ({ success: false, error: failure });
const repair = { mode: 'repair' } as const;

function sample(handler: (input: TaskFailure) => Promise<'retry' | 'stop'>, settings?: RecoverySettings,
  extra: Partial<FlowRunnerConfig> = {}, action: () => TaskResult = fail) {
  const calls: string[] = [];
  class Work extends BaseTask {
    get taskName() { return 'Work'; }
    async execute(): Promise<TaskResult> {
      const name = String(this.options.name);
      calls.push(name);
      if (name === 'work') return action();
      if (name === 'composite') return this.ctx.step!('work');
      if (name === 'container') return this.ctx.step!({ flow: 'inner' });
      return { success: true, data: { previous: name } };
    }
  }
  const runner = new FlowRunner({
    tasks: Object.fromEntries(['work', 'prepare', 'finish', 'composite', 'container'].map(name =>
      [name, { class_path: 'Work', options: { name } }])),
    flows: { inner: { steps: { 1: { task: 'work' } } } },
    registry: new TaskRegistry().register('Work', Work),
    context: {}, recovery: { settings, onFailure: handler }, ...extra,
  });
  return { runner, calls };
}

it('recovers the failed leaf after retries and continues from the same checkpoint', async () => {
  let repaired = false;
  const handler = vi.fn(async (_: TaskFailure) => { repaired = true; return 'retry' as const; });
  const afterStep = vi.fn();
  const error = vi.fn();
  const { runner, calls } = sample(handler, repair, {
    flows: {
      outer: { steps: { 1: { task: 'prepare' }, 2: { flow: 'nested' }, 3: { task: 'finish' } } },
      nested: {
        recovery: { model: 'local', max_attempts: 2 },
        steps: { 1: { task: 'prepare' }, 2: { task: 'work', retries: 1, options: { source: '${steps.1.previous}' } } },
      },
    },
    hooks: { afterStep, onStepError: error },
  }, () => { if (!repaired) throw failure; return { success: true }; });
  const result = await runner.run({ flowName: 'outer' });
  expect(result.success).toBe(true);
  expect(calls).toEqual(['prepare', 'prepare', 'work', 'work', 'work', 'finish']);
  expect(handler).toHaveBeenCalledOnce();
  expect(handler).toHaveBeenCalledWith(expect.objectContaining({
    task: 'work', classPath: 'Work', path: '2/2', attempt: 1, error: failure,
    options: { source: 'prepare', name: 'work' },
    settings: { enabled: true, mode: 'repair', model: 'local', max_attempts: 2 },
  }));
  expect(result.steps[1]!.nestedSteps![1]!.previousAttempts).toHaveLength(2);
  expect(result.steps[1]!.nestedSteps![1]!.attempts).toBe(3);
  expect(afterStep).toHaveBeenCalledTimes(5);
  expect(error).not.toHaveBeenCalled();
});

it('bounds standalone retries, counts recovery separately and reports a single terminal failure', async () => {
  const seen: TaskFailure[] = [];
  const onStepError = vi.fn();
  const { runner, calls } = sample(async failure => { seen.push(failure); return 'retry'; }, repair, { hooks: { onStepError } });
  const result = await runner.runTask('work', {}, { retries: 2 });
  expect(seen.map(x => x.attempt)).toEqual([1, 2, 3]);
  expect(seen[0]?.path).toBe('0');
  expect(result).toMatchObject({ success: false, error: failure, attempts: 6 });
  expect(calls).toHaveLength(6);
  expect(onStepError).toHaveBeenCalledOnce();
});

it('requires opt-in and respects opt-outs at every level', async () => {
  const handler = vi.fn(async () => 'retry' as const);
  const { runner } = sample(handler);
  await runner.runTask('work');
  for (const source of ['outer', 'inner', 'work']) {
    const config = EngineConfigSchema.parse({
      recovery: repair,
      flows: {
        outer: { steps: { 1: { flow: 'inner' } }, recovery: { enabled: source !== 'outer' } },
        inner: { steps: { 1: { task: 'work' } }, recovery: source === 'inner' ? { mode: 'off' } : repair },
      },
      tasks: { work: { class_path: 'Work', options: { name: 'work' }, recovery: { enabled: source !== 'work' } } },
    });
    const { runner } = sample(handler, config.recovery, { flows: config.flows, tasks: config.tasks });
    expect((await runner.run({ flowName: 'outer' })).success).toBe(false);
  }
  expect(handler).not.toHaveBeenCalled();
});

it('limits diagnosis to one call when the task can only analyze', async () => {
  const handler = vi.fn(async (_: TaskFailure) => 'retry' as const);
  const { runner, calls } = sample(handler, repair, {
    tasks: { work: { class_path: 'Work', options: { name: 'work' }, recovery: { mode: 'analyze' } } },
  });
  await runner.runTask('work');
  expect(handler.mock.calls[0]![0].settings.mode).toBe('analyze');
  expect(calls).toEqual(['work']);
});

it('preserves the failure if the handler fails and does not recurse through the handler', async () => {
  const handler = vi.fn(async (): Promise<'stop'> => {
    await runner.runTask('work');
    throw new Error('provider error');
  });
  const { runner } = sample(handler, repair);
  expect((await runner.runTask('work')).error).toBe(failure);
  expect(handler).toHaveBeenCalledOnce();
});

it('does not recover explicitly stopped, cancelled, ignored or hook failures', async () => {
  const handler = vi.fn(async () => 'retry' as const);
  const { runner } = sample(handler, repair, {
    flows: {
      outer: { steps: { 1: { flow: 'inner', ignore_failure: true }, 2: { task: 'work', ignore_failure: true } },
        finally: [{ task: 'work' }] },
      inner: { steps: { 1: { task: 'work' } } },
    },
  });
  await runner.run({ flowName: 'outer' });
  await runner.runTask('work', {}, { retries: 1, beforeRetry: () => ({ stop: 'stop' }) });
  await runner.runTask('work', {}, { signal: AbortSignal.abort() });
  expect(handler).not.toHaveBeenCalled();
});

it('does not replay after the signal aborts during recovery', async () => {
  const controller = new AbortController();
  const { runner, calls } = sample(async () => { controller.abort(); return 'retry'; }, repair);
  await runner.runTask('work', {}, { signal: controller.signal });
  expect(calls).toEqual(['work']);
});

it.each(['composite', 'container'])('recovers only the leaf of a %s', async target => {
  const handler = vi.fn(async (_: TaskFailure) => 'stop' as const);
  const { runner } = sample(handler, repair, { flows: {
    outer: { steps: { 1: { task: target } } }, inner: { steps: { 1: { task: 'work' } } },
  } });
  await runner.run({ flowName: 'outer' });
  expect(handler).toHaveBeenCalledOnce();
  expect(handler.mock.calls[0]![0].path).toBe(target === 'container' ? '1/1/1' : '1/1');
});

it('keeps rollback for partial writes and limits the handler to analysis', async () => {
  const handler = vi.fn(async (_: TaskFailure) => 'retry' as const);
  const { runner, calls } = sample(handler, repair, {}, () => ({
    ...fail(), rollback: { taskName: 'finish', payload: {} },
  }));
  const result = await runner.run({ flowName: 'inner', rollback_on_failure: true });
  expect(result.rollback?.attempted).toBe(1);
  expect(calls).toEqual(['work', 'finish']);
  expect(handler.mock.calls[0]![0].settings.mode).toBe('analyze');
});

it('honors an explicit opt-out for offline recovery too', async () => {
  const complete = vi.fn();
  await expect(recover({ config: recoveryConfig('recovery: {enabled: false}'), provider: { complete },
    evidence: [{ id: 'test' }] })).rejects.toThrow('enabled settings');
  expect(complete).not.toHaveBeenCalled();
});
