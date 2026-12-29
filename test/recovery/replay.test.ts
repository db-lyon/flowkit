import { expect, it, vi } from 'vitest';
import { replay, type ReplayOptions } from '../../src/recovery/replay.js';

type Input = { imports: string[] };
const options: ReplayOptions<Input> = {
  history: [
    { id: 'build1', outcome: 'failed', input: { imports: ['missing'] } },
    { id: 'build2', outcome: 'passed', input: { imports: ['abc'] } },
  ],
  holdout: [
    { id: 'build3', outcome: 'failed', input: { imports: ['removed'] } },
    { id: 'build4', outcome: 'passed', input: { imports: ['missing', 'local'] } },
  ],
  baseline: input => input.imports.includes('removed'),
  proposed: input => input.imports.includes('missing'),
  maxCases: 4,
  timeoutMs: 5000,
};

it('separates historical improvements from newly blocked passes and missed failures on holdout cases', () => {
  const result = replay(options);
  expect(result.history).toMatchObject({
    cases: 2, evaluations: 4, regressions: 0,
    baseline: { preventedFailures: 0, falsePositives: 0 },
    proposed: { preventedFailures: 1, falsePositives: 0 },
  });
  expect(result.holdout).toMatchObject({
    cases: 2, evaluations: 4, regressions: 2,
    baseline: { preventedFailures: 1, falsePositives: 0 },
    proposed: { preventedFailures: 0, falsePositives: 1 },
  });
  expect(result.elapsedMs).toBeGreaterThanOrEqual(result.history.elapsedMs + result.holdout.elapsedMs);
  expect(result.requests).toBe(0);
});

it('rejects overlap, missing controls and oversized samples before evaluating any input', () => {
  const baseline = vi.fn(options.baseline);
  for (const change of [
    { holdout: options.history }, { history: options.history.slice(1) }, { holdout: [] },
    { maxCases: 3 }, { timeoutMs: 0 }, { signal: AbortSignal.abort() },
  ]) expect(() => replay({ ...options, baseline, ...change })).toThrow();
  expect(baseline).not.toHaveBeenCalled();
});

it('isolates rule inputs and never treats a string as an executable rule', () => {
  const result = replay({ ...options, baseline(input) { input.imports.length = 0; return false; } });
  expect(result.history.proposed.preventedFailures).toBe(1);
  expect(options.history[0]?.input.imports).toEqual(['missing']);
  expect(() => replay({ ...options, proposed: 'return true' as never })).toThrow();
  expect(() => replay({ ...options, proposed: (() => 'true') as never })).toThrow();
});

it('stops between evaluations on cancellation and deadline', () => {
  const controller = new AbortController();
  const proposed = vi.fn(options.proposed);
  expect(() => replay({ ...options, proposed, signal: controller.signal,
    baseline() { controller.abort(); return false; } })).toThrow();
  expect(proposed).not.toHaveBeenCalled();
  const clock = vi.spyOn(performance, 'now').mockReturnValue(0);
  try {
    expect(() => replay({ ...options, proposed,
      baseline() { clock.mockReturnValue(options.timeoutMs); return false; } })).toThrow(/deadline/);
    expect(proposed).not.toHaveBeenCalled();
  } finally {
    clock.mockRestore();
  }
});
