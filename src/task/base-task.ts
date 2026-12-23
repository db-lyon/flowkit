import type { Logger } from '../logger.js';
import { noopLogger } from '../logger.js';
import type { TaskRegistry } from './registry.js';
import type { LLMProvider, LLMToolHandler } from './llm-provider.js';
import type { TaskDefinition, OptionSpecs, OutputSpecs } from '../config/schema.js';
import type { TokenLedger } from './token-ledger.js';
import { resolvePathReferences, type ReferenceContext } from '../references.js';
import { resolveTaskCall } from './task-resolution.js';
import type { RunWarning } from './warnings.js';
import type { FlowStepResult, RetryStop } from '../flow/runner.js';
import type {
  ChildStepRunner,
  ChildStepSpec,
  ChildStepTarget,
  ExpandFunction,
} from './composite.js';

/**
 * Ambient state handed to a task at construction.
 *
 * `FlowRunner` derives a fresh context per invocation so each task carries its
 * own `taskReferenceContext` (see below). Treat it as **read-only**: writing a
 * key onto `ctx` inside a task does not reach the next step, another task, or a
 * sub-agent. Share state through a mutable object placed on the context by the
 * host instead, e.g. `context: { cache: new Map() }`.
 */
export interface TaskContext {
  /**
   * Lifecycle phase for this specific task invocation. Optional here because
   * this is the shape a *host* builds, and Flowkit owns the value: the runner
   * and `TaskRegistry.create` supply it before a task ever observes it. A
   * running task reads it through `ResolvedTaskContext`, where it is required.
   */
  readonly executionPhase?: ExecutionPhase;
  logger?: Logger;
  registry?: TaskRegistry;
  /** LLM provider consumed by `AgentPromptTask` / `AgentTask`. */
  llm?: LLMProvider;
  /** Host-provided cancellation signal observed by this task's LLM calls and retry backoff. */
  readonly signal?: AbortSignal;
  /** Programmatic agent tools, keyed by the name exposed to the model. */
  agentTools?: Record<string, LLMToolHandler>;
  /**
   * Configured task definitions, supplied by `FlowRunner`, so that tasks used
   * as agent tools inherit their configured `class_path` and `options` defaults.
   */
  taskDefinitions?: Record<string, TaskDefinition>;
  /**
   * Reference scope for `${ns.path}` interpolation of a called task's
   * *configured defaults*. Supplied by `FlowRunner` and propagated into nested
   * tasks and sub-agents, so a task resolves the same references however deep
   * it is invoked. Options passed at the call site are runtime data and are
   * never interpolated.
   */
  taskReferenceContext?: ReferenceContext;
  /**
   * Root folder of the source this task runs in, set by `FlowRunner` for tasks
   * in a source scope. A task runs in the scope of the step or caller that
   * invoked it, so a host-registered `shell` invoked by a step in source `A`
   * gets `A`'s root. Flowkit does not set it for tasks in the host scope; a
   * host context may carry its own value, which passes through untouched.
   * `ShellTask` uses it as the default `cwd` only in a source scope (a non-empty
   * `taskReferenceContext.scope`), so a host `projectDir` never moves a shell
   * command's working directory.
   */
  projectDir?: string;
  /**
   * Run a configured flow as an agent tool. Wired by `FlowRunner`; absent when
   * a task runs outside one. Returns a task-shaped result whose `data.steps`
   * maps each step name to its output.
   */
  runFlow?: (flowName: string, params?: Record<string, unknown>) => Promise<TaskResult>;
  /**
   * Run a configured agent as an agent tool (the sub-agent fan-out path). Wired
   * by `FlowRunner`. `depth` carries the caller's depth + 1 for recursion
   * bounding; `AgentTask` passes it through.
   */
  runAgent?: (
    agentName: string,
    input: Record<string, unknown>,
    depth: number,
    ledger?: TokenLedger,
  ) => Promise<TaskResult>;
  /**
   * Run one child task or flow through the runner, as a composite task does:
   * the child is recorded under this task's result (`TaskResult.children`),
   * gets the step's retry, option-schema, deprecation and hook treatment, and
   * its rollback record is harvested with the parent's. Wired by `FlowRunner`
   * for every task it runs; absent when a task is constructed directly. Tasks
   * normally call it through `BaseTask.step`.
   */
  step?: ChildStepRunner;
  /**
   * Internal, wired by `FlowRunner`: the context fields bound to a reference
   * scope (`taskReferenceContext`, `step`, `runAgent`, and in a source scope
   * `projectDir` and the profile's `contextFor` values), rebuilt for
   * `references`. `BaseTask.resolve` uses it when the task it calls runs in
   * another source scope, so the callee's own `ctx.step` and sub-agents resolve
   * in its scope. A key set to `undefined` is removed from the callee's context.
   */
  __inScope?: (references: ReferenceContext) => Partial<TaskContext>;
  /** Current agent-recursion depth, threaded by `FlowRunner.runAgent`. */
  __agentDepth?: number;
  /**
   * Shared token ledger for the current agent subtree, threaded by
   * `FlowRunner.runAgent` so a parent's `tokenBudget` bounds its sub-agents too.
   */
  __tokenLedger?: TokenLedger;
  [key: string]: unknown;
}

/** Public lifecycle phases assigned by `FlowRunner` to each task invocation. */
export type ExecutionPhase =
  | 'task'
  | 'on_start'
  | 'on_success'
  | 'on_failure'
  | 'finally'
  | 'rollback';

/**
 * Host context accepted by runners and direct task construction.
 *
 * An alias of `TaskContext`, named for the boundary it documents. It is not an
 * `Omit<TaskContext, 'executionPhase'>`: `TaskContext` carries a string index
 * signature, so `keyof` it is `string | number` and `Omit` would erase every
 * named field, silently turning the host-facing surface into `{[k: string]:
 * unknown}` and dropping all compile-time checking of `logger`, `llm`, and the
 * rest.
 */
export type TaskContextInput = TaskContext;

/**
 * Context as a *running task* observes it: identical to `TaskContext` except
 * the lifecycle phase is guaranteed present, because Flowkit resolved it during
 * construction. This is the type of `BaseTask.ctx`.
 */
export type ResolvedTaskContext = TaskContext & {
  readonly executionPhase: ExecutionPhase;
};

/**
 * Phase used when nothing better is known: direct construction, or a
 * `registry.create()` whose caller supplied no phase. Declared once and
 * referenced everywhere, so adding a phase or changing the fallback is a
 * single-site edit rather than a hunt through the runner and the registry.
 */
export const DEFAULT_EXECUTION_PHASE: ExecutionPhase = 'task';

/**
 * The one place a host context becomes a task context.
 *
 * Returns `ctx` **itself** when the phase is already set, which is every path
 * through `FlowRunner`. That matters beyond allocation: a host may pass a class
 * instance or a service object as its context, and copying would strip its
 * prototype methods and break identity for anything comparing contexts. When a
 * phase must be added, the prototype is carried onto the new object for the
 * same reason.
 */
export function resolveTaskContext(ctx: TaskContextInput): ResolvedTaskContext {
  if (ctx.executionPhase !== undefined) return ctx as ResolvedTaskContext;
  const proto = Object.getPrototypeOf(ctx) as object | null;
  return Object.assign(Object.create(proto) as TaskContext, ctx, {
    executionPhase: DEFAULT_EXECUTION_PHASE,
  }) as ResolvedTaskContext;
}

/**
 * Rollback record returned by a mutation task.
 * The runner invokes `taskName` with `payload` (in reverse step order)
 * when `rollback_on_failure` is enabled and the flow fails.
 *
 * A failing task may attach one too, for the part of its mutation that landed
 * before it gave up. That record is harvested like any other, and because it is
 * the last one collected it is the first one invoked, so the partial write is
 * undone before the steps around it. Attach it only for what actually applied.
 */
export interface RollbackRecord {
  /**
   * The inverse task, named as code names it: inside a source scope it is
   * qualified with that scope when the rollback runs (`undeploy` from a task
   * running in `A` invokes `A:undeploy`).
   */
  taskName: string;
  payload: Record<string, unknown>;
  /**
   * The source scope the record was created in. Set by `FlowRunner` on records
   * from tasks running in a source; absent in the host's scope. To invoke a
   * record yourself, resolve `registry.resolveName(taskName, scope)`.
   */
  scope?: string;
}

export interface TaskResult {
  success: boolean;
  data?: Record<string, unknown>;
  error?: Error;
  duration?: number;
  rollback?: RollbackRecord;
  /**
   * Non-fatal notices added by the runner, e.g. that the task is deprecated.
   * A task may add its own; the runner appends rather than replaces.
   */
  warnings?: RunWarning[];
  /**
   * Child steps a composite ran through `ctx.step`, in order. Set by the
   * runner; a task does not fill it itself.
   */
  children?: FlowStepResult[];
  /**
   * Attempts made, counting `priorAttempts`. Set by `FlowRunner.runTask` when
   * called with retry settings.
   */
  attempts?: number;
  /**
   * Set by `FlowRunner.runTask` when retrying ended early: `beforeRetry`
   * returned `{ stop }`, or the signal aborted. `success` stays false; this
   * marks the failure as resumable or cancelled rather than final.
   */
  retryStop?: RetryStop;
}

export abstract class BaseTask<TOpts = Record<string, unknown>> {
  /**
   * Declared options, checked by `FlowRunner` before the task runs. A task
   * definition's `options_schema` refines it per option. Optional: a class
   * that declares nothing is not checked.
   */
  declare static optionsSchema?: OptionSpecs;
  /** Declared `data` outputs, for `describe` and docs. Not enforced. */
  declare static outputs?: OutputSpecs;
  /** Fallback description when the task definition has none. */
  declare static description?: string;
  /** Mark every use of the class deprecated. A definition's `deprecated` overrides it. */
  declare static deprecated?: boolean | string;
  /** The replacement named in the deprecation warning. */
  declare static replacedBy?: string;
  /**
   * For a composite: the children it would run for given options, without
   * running anything, for plans and describe. Return `null` when they depend on
   * runtime results. See `ExpandFunction`.
   */
  declare static expand?: ExpandFunction;

  protected logger: Logger;
  /**
   * Typed `TaskContext`, not `ResolvedTaskContext`, so a subclass can narrow it
   * to the host's own context interface (which is built from `TaskContext` and
   * so leaves the phase optional). The value is always phase-resolved at
   * runtime; a task that needs the non-optional type can assert
   * `ResolvedTaskContext`.
   */
  protected ctx: TaskContext;
  protected options: TOpts;

  constructor(ctx: TaskContextInput, options: TOpts) {
    this.ctx = resolveTaskContext(ctx);
    this.options = options;
    const parentLogger = this.ctx.logger ?? noopLogger;
    this.logger = parentLogger.child({ task: this.constructor.name });
  }

  /**
   * Lifecycle phase for this invocation, always present. Read this rather than
   * `ctx.executionPhase`: `ctx` is typed as the host-facing `TaskContext`, where
   * the phase is optional so host context interfaces stay constructible, but
   * Flowkit resolves it before any task observes it.
   */
  protected get executionPhase(): ExecutionPhase {
    return (this.ctx as ResolvedTaskContext).executionPhase;
  }

  abstract get taskName(): string;

  abstract execute(): Promise<TaskResult>;

  /** Override for option validation — called before execute(). */
  protected validate(): void {}

  /**
   * Resolve another task by its configured name or class path from the registry.
   *
   * A FlowRunner supplies configured definitions on the context. Honor that
   * indirection here too: task-to-task calls must use the same class_path and
   * default options as an ordinary flow step or an agent tool, including
   * `${ns.path}` interpolation of those defaults. `options` are this task's own
   * runtime data and stay literal (see `resolveTaskCall`).
   * The child receives a fresh context with the ordinary `task` phase while
   * retaining the caller's host services and reference scope.
   *
   * Inside a source, `taskName` is qualified with the scope this task runs in
   * (`deploy` called from a task running in `A` is `A:deploy`); see
   * `TaskRegistry.resolveName`.
   *
   * Returns an unexecuted task instance — call `.run()` on it yourself when you
   * need to inspect or configure the task before running.
   */
  protected async resolve<T extends BaseTask = BaseTask>(
    taskName: string,
    options?: Record<string, unknown>,
  ): Promise<T> {
    const registry = this.requireRegistry(taskName);
    const name = registry.resolveName(taskName, this.ctx.taskReferenceContext?.scope);
    return this.resolveIdentity<T>(name, options);
  }

  /**
   * `resolve` for a name that is already final: an identity or alias, as every
   * name in config is after `loadSources`. The caller's scope is not applied.
   * `AgentTask` uses it for its configured tools.
   */
  protected async resolveIdentity<T extends BaseTask = BaseTask>(
    name: string,
    options?: Record<string, unknown>,
  ): Promise<T> {
    const registry = this.requireRegistry(name);
    const identity = registry.resolveName(name);
    // The callee runs in its own name's scope.
    const parentRefs = this.ctx.taskReferenceContext;
    const scope = registry.scopeOf(identity);
    let refs = parentRefs;
    let scoped: Partial<TaskContext> = {};
    if ((parentRefs?.scope ?? '') !== scope) {
      refs = { ...(parentRefs ?? { steps: [] }) };
      if (scope) refs.scope = scope;
      else delete refs.scope;
      scoped = this.ctx.__inScope?.(refs) ?? this.outOfRunnerScope(registry, parentRefs?.scope, refs);
    }
    // Paths in options this task's code wrote are relative to this task's scope.
    const resolved = resolveTaskCall(
      identity,
      this.ctx.taskDefinitions,
      options && resolvePathReferences(options, parentRefs),
      refs,
    );
    // A task-to-task call is ordinary work: it does not inherit the caller's
    // hook or rollback phase.
    const childCtx: TaskContext = { ...this.ctx, ...scoped, executionPhase: DEFAULT_EXECUTION_PHASE };
    // A scope change marks the previous scope's own values `undefined` when the
    // host context has none: they are dropped, not carried over.
    for (const [key, value] of Object.entries(scoped)) {
      if (value === undefined) delete childCtx[key];
    }
    return registry.create(resolved.classPath, childCtx, resolved.options) as Promise<T>;
  }

  /**
   * Scope-bound fields for a callee in another scope when no `FlowRunner` wired
   * `__inScope`: the new references and the callee scope's values
   * (`projectDir`, `contextFor`). A previous scope's value still on the context
   * as the registry gave it is dropped (`undefined`).
   */
  private outOfRunnerScope(
    registry: TaskRegistry,
    fromScope: string | undefined,
    refs: ReferenceContext,
  ): Partial<TaskContext> {
    const next = registry.scopeContext(refs.scope);
    const out: Partial<TaskContext> = {};
    for (const [key, value] of Object.entries(registry.scopeContext(fromScope))) {
      if (!(key in next) && this.ctx[key] === value) out[key] = undefined;
    }
    return { ...out, ...next, taskReferenceContext: refs };
  }

  private requireRegistry(taskName: string): TaskRegistry {
    const registry = this.ctx.registry;
    if (!registry) {
      throw new Error(
        `Cannot resolve task "${taskName}" — no registry in context. ` +
          'Tasks can only resolve other tasks when run via FlowRunner.',
      );
    }
    return registry;
  }

  /**
   * Resolve and execute another task by name in a single call.
   * The resolved task shares the caller's host services through a fresh context.
   * The name resolves as in `resolve`.
   */
  protected async call(
    taskName: string,
    options?: Record<string, unknown>,
  ): Promise<TaskResult> {
    const task = await this.resolve(taskName, options);
    return task.run();
  }

  /**
   * Run one child task (by configured name) or flow (`{ flow: name }`) through
   * the runner and return its result; see `TaskContext.step`. Never throws for
   * a failed child. Outside a runner there is no bookkeeping to do, so a task
   * child falls back to `call()` and a flow child fails.
   */
  protected async step(
    target: ChildStepTarget,
    options?: Record<string, unknown>,
    spec?: ChildStepSpec,
  ): Promise<TaskResult> {
    if (this.ctx.step) return this.ctx.step(target, options, spec);
    if (typeof target === 'object' && 'flow' in target) {
      return {
        success: false,
        error: new Error(`Cannot run flow "${target.flow}" as a child step outside a FlowRunner`),
      };
    }
    const name = typeof target === 'string' ? target : target.task;
    try {
      return await this.call(name, options);
    } catch (err) {
      return { success: false, error: err instanceof Error ? err : new Error(String(err)) };
    }
  }

  /**
   * Lifecycle wrapper: validate → execute → return result.
   * Catches exceptions and returns `{ success: false }` instead of throwing.
   */
  async run(): Promise<TaskResult> {
    const startTime = Date.now();

    this.logger.debug(`Starting task: ${this.taskName}`);

    try {
      this.validate();
      const result = await this.execute();
      result.duration = Date.now() - startTime;

      this.logger.debug(
        { success: result.success, duration: result.duration },
        `Completed task: ${this.taskName}`,
      );

      return result;
    } catch (error) {
      const duration = Date.now() - startTime;
      this.logger.error({ error, duration }, `Failed task: ${this.taskName}`);

      return {
        success: false,
        error: error instanceof Error ? error : new Error(String(error)),
        duration,
      };
    }
  }
}

// Symbol.for, so every loaded copy of flowkit stamps and reads the same key.
const TASK_BRAND = Symbol.for('@db-lyon/flowkit/BaseTask');
Object.defineProperty(BaseTask.prototype, TASK_BRAND, { value: true });

/**
 * Whether `value` is a class extending BaseTask from any copy of flowkit.
 * `instanceof` answers only for this copy, and a task file can load another.
 */
export function extendsBaseTask(value: unknown): boolean {
  if (typeof value !== 'function') return false;
  const proto: unknown = value.prototype;
  if (!proto || typeof proto !== 'object') return false;
  const parent: object | null = Object.getPrototypeOf(proto);
  return parent !== null && TASK_BRAND in parent;
}
