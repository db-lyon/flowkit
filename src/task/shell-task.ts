import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { BaseTask, type TaskContext, type TaskResult } from './base-task.js';
import {
  beginShellTermination,
  POSIX_SIGTERM_GRACE_MS,
  terminationGraceMs,
  type ShellTerminationHandle,
} from './shell-termination.js';

export interface ShellTaskOptions {
  command: string;
  cwd?: string;
  timeout?: number;
  /** Cancels this individual shell invocation when aborted. */
  signal?: AbortSignal;
}

/** Stable internal error text returned when a shell invocation is cancelled. */
const SHELL_TASK_CANCELLED_MESSAGE = 'Shell command cancelled';

function isAbortSignal(value: unknown): value is AbortSignal {
  // A structural check can admit a lookalike whose addEventListener throws
  // after spawn, recreating the detached-child leak this validation prevents.
  return value instanceof AbortSignal;
}

/**
 * Task that executes a shell command.
 *
 * Stdout and stderr stream line-by-line through `this.logger` as they
 * arrive, so observers (per-step hooks, log-shipping clients, live UIs)
 * see output in real time instead of waiting for the command to finish:
 *
 *   logger.info({ stream: 'stdout' }, line)
 *   logger.warn({ stream: 'stderr' }, line)
 *
 * The final `TaskResult.data.output` / `stderr` still contains the full
 * captured text for callers that just want the end result.
 *
 * Usage in YAML:
 *   steps:
 *     2:
 *       task: shell
 *       options:
 *         command: npm run build
 *         cwd: /path/to/project    # optional
 *         timeout: 300000           # optional, default 5 min
 *
 * Without `cwd`, a shell task running in a source scope (see
 * `TaskContext.projectDir`) runs in the source's root; elsewhere it runs in the
 * process's working directory, whatever `projectDir` a host context carries.
 */
export class ShellTask extends BaseTask<ShellTaskOptions> {
  get taskName() {
    return `shell:${this.options.command}`;
  }

  protected validate(): void {
    if (!this.options.command || typeof this.options.command !== 'string') {
      throw new Error('ShellTask requires a "command" option');
    }
    if (this.options.signal !== undefined && !isAbortSignal(this.options.signal)) {
      throw new Error('ShellTask "signal" must be an AbortSignal');
    }
  }

  async execute(): Promise<TaskResult> {
    const { command, timeout = 300_000, signal } = this.options;
    // A task running in a source scope defaults to the source's root
    // (`projectDir`). Outside one the process cwd applies, as before sources,
    // even when a host context carries a `projectDir` of its own.
    const inSource = Boolean(this.ctx.taskReferenceContext?.scope);
    const cwd = this.options.cwd ?? (inSource ? this.ctx.projectDir : undefined);

    // Do this before creating the Promise (and, importantly, before spawn) so
    // an already-cancelled run cannot launch a process at all.
    if (signal?.aborted) {
      return {
        success: false,
        error: new Error(SHELL_TASK_CANCELLED_MESSAGE),
        data: { exitCode: null, signal: null, stderr: '', stdout: '' },
      };
    }

    return new Promise<TaskResult>((resolve) => {
      // Cross-platform: route through the platform shell so command strings
      // like "npm run build" or "echo $HOME && ls" work the same way they
      // did under execSync.
      const child = spawn(command, {
        cwd,
        shell: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        // A host with no console of its own (a daemon, a service) would otherwise
        // give every Windows shell step a visible console window. No-op elsewhere.
        windowsHide: true,
        // A signal-bearing POSIX invocation gets its own process group so its
        // shell and ordinary descendants can be terminated together. Keep the
        // legacy spawn behavior unchanged when no signal was supplied.
        ...(signal && process.platform !== 'win32' ? { detached: true } : {}),
      });

      let stdoutBuf = '';
      let stderrBuf = '';
      let stdoutTail = '';
      let stderrTail = '';
      let terminalCause: 'running' | 'cancelled' | 'timedOut' = 'running';
      let settled = false;
      let abortListenerRegistered = false;
      let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
      let terminationTimer: ReturnType<typeof setTimeout> | undefined;
      let escalationTimer: ReturnType<typeof setTimeout> | undefined;
      let terminator: ShellTerminationHandle | undefined;
      let terminationEscalated = false;
      let pendingTerminalClose:
        | { exitCode: number | null; exitSignal: NodeJS.Signals | null }
        | undefined;
      const onStdoutData = (chunk: string) => {
        stdoutBuf += chunk;
        emitLines(chunk, 'stdout', (line) => {
          this.logger.info({ stream: 'stdout' }, line);
        });
      };
      const onStderrData = (chunk: string) => {
        stderrBuf += chunk;
        emitLines(chunk, 'stderr', (line) => {
          this.logger.warn({ stream: 'stderr' }, line);
        });
      };

      const emitLines = (
        chunk: string,
        tailRef: 'stdout' | 'stderr',
        emit: (line: string) => void,
      ) => {
        // Maintain a small tail buffer so we never emit a partial line.
        // Each newline we see flushes everything before it as one line;
        // the remainder carries over to the next chunk.
        const combined = (tailRef === 'stdout' ? stdoutTail : stderrTail) + chunk;
        const parts = combined.split(/\r?\n/);
        const remainder = parts.pop() ?? '';
        if (tailRef === 'stdout') stdoutTail = remainder;
        else stderrTail = remainder;
        for (const line of parts) {
          if (line.length > 0) emit(line);
        }
      };

      child.stdout?.setEncoding('utf-8');
      child.stderr?.setEncoding('utf-8');

      child.stdout?.on('data', onStdoutData);
      child.stderr?.on('data', onStderrData);

      const flushTails = () => {
        if (stdoutTail.length > 0) {
          this.logger.info({ stream: 'stdout' }, stdoutTail);
          stdoutTail = '';
        }
        if (stderrTail.length > 0) {
          this.logger.warn({ stream: 'stderr' }, stderrTail);
          stderrTail = '';
        }
      };

      const removeAbortListener = () => {
        if (!abortListenerRegistered) return;
        abortListenerRegistered = false;
        signal?.removeEventListener('abort', onAbort);
      };

      const cleanup = () => {
        if (timeoutTimer) clearTimeout(timeoutTimer);
        if (terminationTimer) clearTimeout(terminationTimer);
        if (escalationTimer) clearTimeout(escalationTimer);
        removeAbortListener();
        // A bounded fallback may settle before a misbehaving child closes.
        // Stop capturing output then, while retaining the child error handler
        // until Node finishes closing it.
        child.stdout?.removeListener('data', onStdoutData);
        child.stderr?.removeListener('data', onStderrData);
        terminator?.dispose();
      };

      const resultData = (
        exitCode: number | null,
        exitSignal: NodeJS.Signals | null,
        includeSignal = true,
      ) => {
        flushTails();
        return {
          exitCode,
          ...(includeSignal ? { signal: exitSignal } : {}),
          stderr: stderrBuf.trimEnd(),
          stdout: stdoutBuf.trimEnd(),
        };
      };

      const settle = (result: TaskResult) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(result);
      };

      const settleTerminal = (exitCode: number | null, exitSignal: NodeJS.Signals | null) => {
        const data = resultData(exitCode, exitSignal);
        settle({
          success: false,
          error: new Error(
            terminalCause === 'cancelled'
              ? SHELL_TASK_CANCELLED_MESSAGE
              : `Shell command timed out after ${timeout}ms`,
          ),
          data,
        });
      };

      const requestTermination = (cause: 'cancelled' | 'timedOut') => {
        if (settled || terminalCause !== 'running') return;
        terminalCause = cause;
        if (timeoutTimer) clearTimeout(timeoutTimer);
        removeAbortListener();

        // Preserve the legacy no-signal timeout path exactly: kill the shell
        // and wait for close. The bounded cancellation contract applies only
        // when a caller supplied an AbortSignal.
        if (cause === 'timedOut' && !signal) {
          try {
            child.kill('SIGKILL');
          } catch {
            // The existing error/close handlers retain responsibility for the
            // final task result.
          }
          return;
        }
        try {
          terminator = beginShellTermination(child);
          terminator.onTreeKillComplete(() => {
            if (!pendingTerminalClose || settled || terminalCause === 'running') return;
            const pending = pendingTerminalClose;
            pendingTerminalClose = undefined;
            settleTerminal(pending.exitCode, pending.exitSignal);
          });
          if (terminator.platform !== 'win32') {
            escalationTimer = setTimeout(() => {
              terminationEscalated = true;
              terminator?.escalate();
              if (pendingTerminalClose) {
                const pending = pendingTerminalClose;
                pendingTerminalClose = undefined;
                settleTerminal(pending.exitCode, pending.exitSignal);
              }
            }, POSIX_SIGTERM_GRACE_MS);
          }
          terminationTimer = setTimeout(() => {
            terminator?.release();
            settleTerminal(null, null);
          }, terminationGraceMs(terminator.platform));
        } catch {
          // `close` or the bounded fallback below will settle the terminal
          // result; a kill race must not escape as an unhandled exception.
        }
      };

      const onAbort = () => requestTermination('cancelled');

      timeoutTimer = setTimeout(() => requestTermination('timedOut'), timeout);

      signal?.addEventListener('abort', onAbort, { once: true });
      abortListenerRegistered = Boolean(signal);

      child.on('error', (err) => {
        if (terminalCause !== 'running') {
          // Preserve the legacy no-signal timeout result if the kill itself
          // errors and no `close` follows. Without this, a timeout could leave
          // the task pending indefinitely; the original error and data shape
          // remain intact for compatibility.
          if (terminalCause === 'timedOut' && !signal) {
            settle({
              success: false,
              error: err instanceof Error ? err : new Error(String(err)),
              data: resultData(null, null, false),
            });
          }
          return;
        }
        settle({
          success: false,
          error: err instanceof Error ? err : new Error(String(err)),
          data: resultData(null, null, Boolean(signal)),
        });
      });

      child.on('close', (code, exitSignal) => {
        if (settled) return;
        if (terminalCause !== 'running') {
          const waitsForPosixEscalation =
            terminator !== undefined &&
            terminator.platform !== 'win32' &&
            !terminationEscalated;
          const waitsForWindowsTree =
            terminator?.platform === 'win32' && !terminator.isTreeKillComplete();
          if (waitsForPosixEscalation || waitsForWindowsTree) {
            // A root shell may close before its descendants are finished.
            // Keep the POSIX escalation or Windows taskkill operation owned
            // until it finishes or reaches the bounded terminal deadline.
            pendingTerminalClose = { exitCode: code, exitSignal };
            return;
          }
          settleTerminal(code, exitSignal);
          return;
        }
        const data = resultData(code, exitSignal);
        if (code === 0) {
          settle({ success: true, data: { output: data.stdout } });
          return;
        }
        settle({
          success: false,
          error: new Error(
            `Shell command failed (exit ${code}): ${(data.stderr || data.stdout).trimEnd()}`,
          ),
          data,
        });
      });
    });
  }
}

/**
 * bash for Windows, such as Git Bash, or undefined. Looks on `PATH`; for a
 * Git for Windows `Git\cmd` entry (all a default install puts on `PATH`) also
 * in its `bin` and `usr\bin`; then in `%ProgramFiles%\Git`. The WSL launchers
 * (`System32\bash.exe`, `WindowsApps\bash.exe`) are skipped: they run the script
 * inside WSL, where Windows paths and the source's folder do not apply.
 *
 * `env` is a plain record, not `NodeJS.ProcessEnv`, so the published
 * declarations do not need `@types/node`.
 */
export function findWindowsBash(
  env: Record<string, string | undefined> = process.env,
): string | undefined {
  const get = (name: string) => {
    const key = Object.keys(env).find((k) => k.toUpperCase() === name);
    return key === undefined ? undefined : env[key];
  };
  const systemRoot = (get('SYSTEMROOT') ?? 'C:\\Windows').toLowerCase();
  const isWsl = (dir: string) => {
    const lower = path.win32.normalize(dir).toLowerCase();
    return lower.startsWith(path.win32.join(systemRoot, 'system32')) || lower.includes('\\windowsapps');
  };
  const candidates: string[] = [];
  for (const dir of (get('PATH') ?? '').split(';').filter(Boolean)) {
    if (isWsl(dir)) continue;
    candidates.push(path.win32.join(dir, 'bash.exe'));
    if (/(^|\\)git\\cmd\\?$/i.test(path.win32.normalize(dir))) {
      candidates.push(path.win32.join(dir, '..', 'bin', 'bash.exe'));
      candidates.push(path.win32.join(dir, '..', 'usr', 'bin', 'bash.exe'));
    }
  }
  const programFiles = get('PROGRAMFILES');
  if (programFiles) candidates.push(path.win32.join(programFiles, 'Git', 'bin', 'bash.exe'));
  return candidates.find((c) => fs.existsSync(c));
}

/** The command line that runs `file` with bash, or throws when Windows has no bash on `PATH`. */
function bashCommand(file: string, label: string): string {
  if (process.platform !== 'win32') return `bash '${file.replace(/'/g, `'\\''`)}'`;
  const bash = findWindowsBash();
  if (!bash) {
    throw new Error(
      `${label}: running "${file}" needs bash, and no bash was found on PATH or in %ProgramFiles%\\Git ` +
        `(WSL's bash.exe is not used). Put Git Bash's folder on PATH, or run the script ` +
        `with \`task: shell\` and an explicit command.`,
    );
  }
  return `"${bash}" "${file.replace(/\\/g, '/')}"`;
}

/**
 * A task class that runs the shell script `file` as `bash <file>` through
 * `ShellTask`: what a `.sh` target in a source resolves to. It takes
 * `ShellTask`'s options except `command`; without `cwd` it runs in
 * `projectDir`, the root of the source it runs in. `label` names the source
 * and target in errors.
 */
export function shellScriptTask(
  file: string,
  label: string,
): new (ctx: TaskContext, options: Record<string, unknown>) => BaseTask {
  class ShellScriptTask extends ShellTask {
    get taskName() {
      return `shell:${file}`;
    }

    protected validate(): void {
      if (this.options.command !== undefined) {
        throw new Error(`${label}: a shell script target runs the script itself; remove the "command" option`);
      }
      this.options = { ...this.options, command: bashCommand(file, label) };
      super.validate();
    }
  }
  return ShellScriptTask as unknown as new (ctx: TaskContext, options: Record<string, unknown>) => BaseTask;
}
