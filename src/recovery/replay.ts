import { performance } from 'node:perf_hooks';

export type ReplayCase<Input> = {
  id: string;
  outcome: 'passed' | 'failed';
  input: Input;
};

export type ReplayOptions<Input> = {
  history: readonly ReplayCase<Input>[];
  holdout: readonly ReplayCase<Input>[];
  /** Trusted synchronous rules. Returning true blocks the input. */
  baseline: (input: Input) => boolean;
  proposed: (input: Input) => boolean;
  maxCases: number;
  timeoutMs: number;
  signal?: AbortSignal;
};

export type ReplayMetrics = {
  cases: number;
  baseline: { preventedFailures: number; falsePositives: number };
  proposed: { preventedFailures: number; falsePositives: number };
  regressions: number;
  evaluations: number;
  elapsedMs: number;
};

export type ReplayReport = {
  history: ReplayMetrics;
  holdout: ReplayMetrics;
  elapsedMs: number;
  /** Replay itself makes no model calls. */
  requests: 0;
};

/** Compare trusted preflight predicates. The deadline is checked between synchronous evaluations. */
export function replay<Input>(options: ReplayOptions<Input>): ReplayReport {
  const started = performance.now();
  const { history, holdout, maxCases, timeoutMs, signal, baseline, proposed } = options;
  if (!Number.isSafeInteger(maxCases) || maxCases < 1 || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 ||
      !Array.isArray(history) || !Array.isArray(holdout) || history.length + holdout.length > maxCases ||
      typeof baseline !== 'function' || typeof proposed !== 'function') {
    throw new Error('Replay requires two preflight rules and valid case and time limits.');
  }
  function check() {
    signal?.throwIfAborted();
    if (performance.now() - started >= timeoutMs) throw new Error('Replay deadline exceeded.');
  }

  // Validate both sets before giving either rule any input.
  const seen = new Set<string>();
  for (const split of [history, holdout]) {
    let failures = 0;
    for (const item of split) {
      check();
      if (!item || typeof item.id !== 'string' || !item.id.trim() || seen.has(item.id) ||
          !Object.hasOwn(item, 'input') || !['passed', 'failed'].includes(item.outcome)) {
        throw new Error('Replay cases need distinct IDs, inputs and known outcomes.');
      }
      seen.add(item.id);
      if (item.outcome === 'failed') failures++;
    }
    if (!failures || failures === split.length) throw new Error('Each sample needs passing and failing cases.');
  }

  function score(split: readonly ReplayCase<Input>[]): ReplayMetrics {
    const start = performance.now();
    const metrics: ReplayMetrics = {
      cases: split.length, evaluations: 0, regressions: 0, elapsedMs: 0,
      baseline: { preventedFailures: 0, falsePositives: 0 },
      proposed: { preventedFailures: 0, falsePositives: 0 },
    };
    function evaluate(rule: (input: Input) => boolean, input: Input) {
      check();
      const blocked = rule(structuredClone(input));
      metrics.evaluations++;
      check();
      if (typeof blocked !== 'boolean') throw new Error('A preflight rule must return a boolean.');
      return blocked;
    }
    for (const { input, outcome } of split) {
      const before = evaluate(baseline, input);
      const after = evaluate(proposed, input);
      const failed = outcome === 'failed';
      const key = failed ? 'preventedFailures' : 'falsePositives';
      if (before) metrics.baseline[key]++;
      if (after) metrics.proposed[key]++;
      if (before === failed && after !== failed) metrics.regressions++;
    }
    metrics.elapsedMs = performance.now() - start;
    return metrics;
  }

  return { history: score(history), holdout: score(holdout), elapsedMs: performance.now() - started, requests: 0 };
}
