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
  override?: Pick<RecoverySettings, 'enabled' | 'mode'>;
  /** Request another attempt only after the host has verified that replay is safe. */
  onFailure(failure: TaskFailure): Promise<'retry' | 'stop'>;
}

/** False marks an ignored step or hook. Neither YAML nor a CLI override can re-enable it. */
export function recoveryScope(parent: RecoverySettings | false | undefined, local?: RecoverySettings): RecoverySettings | false {
  if (parent === false) return false;
  const max = local?.max_attempts ?? parent?.max_attempts;
  return {
    enabled: local?.enabled ?? (local?.mode ? true : parent?.enabled ?? !!parent?.mode),
    mode: local?.mode ?? parent?.mode,
    max_attempts: max === undefined ? undefined : Math.min(max, parent?.max_attempts ?? max),
    model: local?.model ?? parent?.model,
  };
}

// A handler can itself use Flowkit. Keep that work out of recovery, without blocking unrelated runs.
const recovering = new AsyncLocalStorage<boolean>();

export async function requestReplay(
  host: TaskRecovery,
  scope: RecoverySettings,
  failure: Omit<TaskFailure, 'settings' | 'error'>,
  result: TaskResult,
): Promise<boolean> {
  const { signal, attempt } = failure;
  const settings = recoveryScope(scope, host.override);
  if (!settings || !settings.enabled) return false;
  const max = settings.max_attempts ?? 3;
  if (recovering.getStore() || signal?.aborted || result.retryStop || result.error?.name === 'AbortError'
    || !Number.isSafeInteger(max) || attempt > max || result.children?.length) return false;
  const mode = result.rollback ? 'analyze' : settings.mode ?? 'repair';
  const decision = await recovering.run(true, () => host.onFailure({
    ...failure, error: result.error ?? new Error(`Task ${failure.task} failed`),
    settings: { enabled: true, mode, max_attempts: max, model: settings.model },
  }));
  return decision === 'retry' && mode === 'repair' && !signal?.aborted;
}
