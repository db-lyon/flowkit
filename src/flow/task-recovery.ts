import { AsyncLocalStorage } from 'node:async_hooks';
import type { RecoverySettings } from '../config/schema.js';
import type { TaskResult } from '../task/base-task.js';

/** Only the trusted host receives raw options and errors. Redact them before forwarding any evidence. */
export interface TaskFailure {
  task: string;
  classPath: string;
  /** The failing leaf, e.g. 2/1 in a nested flow, or 0 for a standalone task. */
  path: string;
  error: Error;
  options: Readonly<Record<string, unknown>>;
  /** One-based recovery attempt, independent of ordinary retries. */
  attempt: number;
  settings: { enabled: true; mode: 'analyze' | 'repair'; max_attempts: number; model?: string };
  signal?: AbortSignal;
}

export interface TaskRecovery {
  settings?: RecoverySettings;
  /** Request another attempt only after the host has verified that replay is safe. */
  onFailure(failure: TaskFailure): Promise<'retry' | 'stop'>;
}

/** A narrower scope can reduce a budget or disable a capability, but cannot lift a restriction. */
export function recoveryScope(parent: RecoverySettings | undefined, local?: RecoverySettings): RecoverySettings {
  if (parent?.enabled === false || parent?.mode === 'off' || local?.enabled === false || local?.mode === 'off') {
    return { enabled: false };
  }
  const max = local?.max_attempts ?? parent?.max_attempts;
  return {
    enabled: local?.enabled ?? parent?.enabled,
    mode: parent?.mode === 'analyze' ? 'analyze' : local?.mode ?? parent?.mode,
    max_attempts: max === undefined ? undefined : Math.min(max, parent?.max_attempts ?? max),
    model: local?.model ?? parent?.model,
  };
}

// A handler can itself use Flowkit. Keep that work out of recovery, without blocking unrelated runs.
const recovering = new AsyncLocalStorage<boolean>();

export async function requestReplay(
  host: TaskRecovery,
  settings: RecoverySettings,
  failure: Omit<TaskFailure, 'settings' | 'error'>,
  result: TaskResult,
): Promise<boolean> {
  const { signal, attempt } = failure;
  const max = settings.max_attempts ?? 3;
  if (recovering.getStore() || signal?.aborted || result.retryStop || result.error?.name === 'AbortError'
    || !Number.isSafeInteger(max) || attempt > max || result.children?.length
    || settings.enabled === false || settings.mode === 'off' || (!settings.enabled && !settings.mode)) return false;
  const mode = settings.mode === 'repair' && !result.rollback ? 'repair' : 'analyze';
  const decision = await recovering.run(true, () => host.onFailure({
    ...failure, error: result.error ?? new Error(`Task ${failure.task} failed`),
    settings: { enabled: true, mode, max_attempts: max, model: settings.model },
  }));
  return decision === 'retry' && mode === 'repair' && !signal?.aborted;
}
