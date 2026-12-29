export type Decision =
  | { action: 'run'; attempt: number }
  | { action: 'stop'; reason: 'passed' | 'blocked' | 'limit' | 'repeated' | 'stalled' };

export function nextRound<Result>(
  history: readonly { digest: string; result: Result }[],
  limits: { attemptsLeft: number; requestsLeft: number; msLeft: number },
  evaluate: (current: Result, prior?: Result) => 'passed' | 'blocked' | 'progress' | 'stalled',
): Decision {
  const latest = history.at(-1);
  if (latest) {
    const verdict = evaluate(latest.result, history.at(-2)?.result);
    if (verdict === 'passed' || verdict === 'blocked') return { action: 'stop', reason: verdict };
    if (history.some((entry, i) => i < history.length - 1 && entry.digest === latest.digest)) {
      return { action: 'stop', reason: 'repeated' };
    }
    if (verdict !== 'progress') return { action: 'stop', reason: 'stalled' };
  }
  const { attemptsLeft, requestsLeft, msLeft } = limits;
  if (![attemptsLeft, requestsLeft].every(n => Number.isSafeInteger(n) && n > 0) ||
      !Number.isFinite(msLeft) || msLeft <= 0) return { action: 'stop', reason: 'limit' };
  return { action: 'run', attempt: history.length + 1 };
}
