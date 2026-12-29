import { expect, it } from 'vitest';
import { nextRound } from '../../src/index.js';

const limits = { attemptsLeft: 1, requestsLeft: 2, msLeft: 500 };
const baseline = ['test_math.py::test_add', 'test_math.py::test_divide'];
type PytestResult = { failed: string[]; skipped: number };
function evaluate(current: PytestResult, prior?: PytestResult) {
  if (current.skipped > 0) return 'blocked';
  if (!current.failed.length) return 'passed';
  const failures = prior?.failed ?? baseline;
  return current.failed.length < failures.length && current.failed.every(id => failures.includes(id))
    ? 'progress' : 'stalled';
}

it('compares failed pytest node IDs with the baseline and the preceding attempt', () => {
  const first = { digest: 'a', result: { failed: [baseline[1]!], skipped: 0 } };
  const second = { digest: 'b', result: { failed: [baseline[0]!], skipped: 0 } };
  expect(nextRound([], limits, evaluate)).toEqual({ action: 'run', attempt: 1 });
  expect(nextRound([first], limits, evaluate)).toEqual({ action: 'run', attempt: 2 });
  expect(nextRound([first, second], limits, evaluate)).toEqual({ action: 'stop', reason: 'stalled' });
  expect(nextRound([first, first], limits, evaluate)).toEqual({ action: 'stop', reason: 'repeated' });
  for (const skipped of [0, 1]) {
    const last = { digest: 'c', result: { failed: [], skipped } };
    expect(nextRound([first, last], { ...limits, attemptsLeft: 0 }, evaluate))
      .toEqual({ action: 'stop', reason: skipped ? 'blocked' : 'passed' });
  }
});

it('requires a positive remaining allowance on each axis', () => {
  for (const key of Object.keys(limits)) {
    for (const value of [0, -1, NaN, Infinity]) {
      expect(nextRound([], { ...limits, [key]: value }, evaluate)).toEqual({ action: 'stop', reason: 'limit' });
    }
  }
});
