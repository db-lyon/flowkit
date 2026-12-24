# API reference

Complete reference for all public exports from `@db-lyon/flowkit`.

## Config

*Import from `@db-lyon/flowkit` or `@db-lyon/flowkit/config`*

### `loadConfig(options)`

Load, layer, and validate YAML configuration files.

```typescript
function loadConfig<T extends z.ZodType>(
  options: LoadConfigOptions<T>,
): LoadedConfig<z.infer<T>>
```

**`LoadConfigOptions<T>`**

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `filename` | `string` | yes | Primary config filename (e.g., `'app.yml'`) |
| `schema` | `z.ZodType` | yes | Zod schema applied after merging all layers |
| `defaults` | `unknown` | no | Built-in defaults merged under the project file |
| `env` | `string` | no | Environment name — loads `{base}.{env}.{ext}` overlay |
| `envVar` | `string` | no | Env var to read environment name from when `env` is not passed |
| `configDir` | `string` | no | Directory to search (default: `process.cwd()`) |
| `strict` | `boolean \| { passthroughKeys?: string[] }` | no | Reject keys the schema does not declare, with an `UnknownConfigKeyError`. Off by default. See [Strict validation](configuration.md#strict-validation) |

**`LoadedConfig<T>`**

| Field | Type | Description |
|-------|------|-------------|
| `config` | `T` | The validated, merged configuration object |
| `configDir` | `string` | The directory the config was loaded from |

---

### `findUnknownKeys(schema, value, options?)` / `assertKnownKeys(schema, value, options?)`

The check behind `loadConfig({ strict })`, for config that does not come
through the loader.

```typescript
interface UnknownConfigKey {
  path: string;        // e.g. 'flows.ci.steps.2.retires', 'tasks["asset.list"].x'
  key: string;
  suggestion?: string; // nearest declared key, when close enough to be a typo
}
interface FindUnknownKeysOptions {
  passthroughKeys?: readonly string[]; // top-level keys left unchecked
}

function findUnknownKeys(schema: z.ZodTypeAny, value: unknown, options?: FindUnknownKeysOptions): UnknownConfigKey[];
function assertKnownKeys(schema: z.ZodTypeAny, value: unknown, options?: FindUnknownKeysOptions): void; // throws UnknownConfigKeyError

class UnknownConfigKeyError extends Error {
  readonly keys: UnknownConfigKey[];
}
```

---

### `findConfigFile(filename, startDir?)`

Walk up parent directories looking for a file by name.

```typescript
function findConfigFile(filename: string, startDir?: string): string
```

Returns the absolute path. Throws if not found.

---

### `loadRawYaml(filePath)`

Parse a YAML file and return the raw result (no schema validation).

```typescript
function loadRawYaml(filePath: string): unknown
```

---

### `deepMerge(base, override)`

Recursively merge two values. Objects merge key-by-key, arrays replace (unless `__merge: 'append'`), scalars override, `null` nullifies, `undefined` is a no-op.

```typescript
function deepMerge(base: unknown, override: unknown): unknown
```

---

### Zod schemas

| Schema | Validates |
|--------|-----------|
| `TaskOptionsSchema` | `Record<string, unknown>` |
| `TaskDefinitionSchema` | Task definition object |
| `FlowStepSchema` | Single flow step (task xor flow) |
| `FlowStepObjectSchema` | The same step fields as an unrefined `z.object`, for hosts to `.extend()` |
| `FlowStepsSchema` | A `steps:` map keyed by step number |
| `FlowDefinitionSchema` | Flow with description and steps |
| `SourceDefinitionSchema` | One `sources:` entry; exactly one of `path`, `github`, `git` |
| `SourceNameSchema` | A source name (`[A-Za-z0-9_-]+`, not `host`) |
| `EngineConfigSchema` | Top-level config with `tasks`, `flows`, `agents` and `sources` |

### `loadSources(config, options)`

```typescript
async function loadSources<T>(config: T, options: LoadSourcesOptions): Promise<LoadedSources<T>>
```

Fetches the config's `sources:` and merges their tasks, flows and agents in
under `<namespace>:<name>`. `LoadSourcesOptions`: `configDir` (required),
`filename`, `profile` (`SourceProfile`), `hostSources`, `localSources`,
`lock` (`'auto'` default, `'refresh'`, `'frozen'`), `cacheDir`,
`registeredTasks` and `logger`. `LoadedSources` holds `config`, `sources`,
`aliases`, `sections`, `warnings` and `hostDir`. Pass it to
`registry.useSources(loaded, profile?)`. See
[Sources](sources.md).

`refineFlowStep(schema)` applies the step target rule (exactly one of `task`
or `flow`, or a `None` skip) to any step object schema, so a host manifest can
reuse every step field the runner understands and add its own:

```typescript
import { FlowStepObjectSchema, refineFlowStep } from '@db-lyon/flowkit';

const ManifestStepSchema = refineFlowStep(
  FlowStepObjectSchema.extend({ label: z.string().optional() }),
);
```

---

### Config types

```typescript
type TaskOptions = Record<string, unknown>;

type TaskDefinition = {
  class_path: string;
  description?: string;
  group?: string;
  options: TaskOptions;  // defaults to {}
};

type FlowStep = {
  task?: string;
  flow?: string;
  options?: TaskOptions;
};

type FlowDefinition = {
  description: string;
  steps: Record<string, FlowStep>;
};

type EngineConfig = {
  tasks: Record<string, TaskDefinition>;
  flows: Record<string, FlowDefinition>;
};
```

---

## Task

*Import from `@db-lyon/flowkit` or `@db-lyon/flowkit/task`*

### `BaseTask<TOpts>`

Abstract base class for all tasks.

```typescript
abstract class BaseTask<TOpts = Record<string, unknown>> {
  protected ctx: TaskContext;
  protected options: TOpts;
  protected logger: Logger;

  constructor(ctx: TaskContextInput, options: TOpts);

  abstract get taskName(): string;
  abstract execute(): Promise<TaskResult>;
  protected validate(): void;
  async run(): Promise<TaskResult>;
  protected resolve<T extends BaseTask>(taskName: string, options?: Record<string, unknown>): Promise<T>;
  protected call(taskName: string, options?: Record<string, unknown>): Promise<TaskResult>;
  protected step(
    target: ChildStepTarget,
    options?: Record<string, unknown>,
    spec?: ChildStepSpec,
  ): Promise<TaskResult>;

  // Optional class-level declarations
  static optionsSchema?: OptionSpecs;
  static outputs?: OutputSpecs;
  static description?: string;
  static deprecated?: boolean | string;
  static replacedBy?: string;
  static expand?: ExpandFunction;
}

type ChildStepTarget = string | { task: string } | { flow: string };
interface ChildStepSpec {
  retries?: number;
  retryDelay?: RetryDelay;   // ms, or (attempt) => ms
  retryOn?: string;          // ignored when retryWhen is set
  retryWhen?: RetryWhen;     // replaces retryOn and the runner-wide retryWhen for this child
}
type ChildPlanEntry =
  | { task: string; options?: Record<string, unknown> }
  | { flow: string; options?: Record<string, unknown> };
interface ExpandContext {
  taskName: string;
  taskDefinitions: Record<string, TaskDefinition>;
  flows: Record<string, FlowDefinition>;
  references?: Record<string, unknown>;
}
type ExpandFunction = (
  options: Record<string, unknown>,
  ctx: ExpandContext,
) => ChildPlanEntry[] | null | Promise<ChildPlanEntry[] | null>;

// Every rollback record in a result tree, children first; invoke in reverse.
function collectRollbackRecords(result: TaskResult): RollbackRecord[];
```

`step()` runs a composite child through the runner (`ctx.step`); see
[Composite tasks](custom-tasks.md#composite-tasks).

| Method | Description |
|--------|-------------|
| `taskName` | (getter) Human-readable name for logging |
| `execute()` | Perform the task's work. Return a `TaskResult`. |
| `validate()` | Optional. Called before `execute()`. Throw to abort. |
| `run()` | Lifecycle wrapper: validate → execute → catch errors → add duration. Called by the flow runner. |

---

### `TaskContext`

```typescript
type ExecutionPhase =
  | 'task'
  | 'on_start'
  | 'on_success'
  | 'on_failure'
  | 'finally'
  | 'rollback';

interface TaskContext {
  readonly executionPhase?: ExecutionPhase;
  logger?: Logger;
  /** Root of the source the task runs in. Set only for tasks in a source. */
  projectDir?: string;
  /** Cancels LLM work and retry backoff owned by this task invocation. */
  readonly signal?: AbortSignal;
  /** Run one composite child through the runner. Supplied by FlowRunner. */
  step?: (target: ChildStepTarget, options?: Record<string, unknown>, spec?: ChildStepSpec) => Promise<TaskResult>;
  [key: string]: unknown;
}

// Alias of TaskContext, named for the host boundary it documents.
type TaskContextInput = TaskContext;

// What a running task observes: Flowkit resolved the phase at construction.
type ResolvedTaskContext = TaskContext & {
  readonly executionPhase: ExecutionPhase;
};
```

`executionPhase` is optional on `TaskContext` so that a host context interface
built on it (`interface FlowContext extends TaskContext { ... }`) stays
constructible without naming a phase Flowkit owns. Inside a task, read
`this.executionPhase`, which is always resolved:

```typescript
protected get executionPhase(): ExecutionPhase;
```

Each task receives a fresh context whose `executionPhase` identifies why that
specific invocation is running. Ordinary steps, nested-flow steps, direct
`runTask` calls, task-to-task calls, and agent/tool work use `task`. Hook tasks
use their named phase, and rollback-record invocations use `rollback`.

When a host supplies `context.signal`, `AgentTask` and `AgentPromptTask` forward
that host/run-scoped signal to their LLM requests, including structured-output
repair calls. A direct task may instead receive its own invocation signal. YAML
and configuration schemas do not accept signals or functions.

Hosts continue to pass their shared services through `FlowRunnerConfig.context`
without setting a phase. Flowkit owns the field and derives it per invocation;
tasks should only read it.

---

### `TaskResult`

```typescript
interface TaskResult {
  success: boolean;
  data?: Record<string, unknown>;
  error?: Error;
  duration?: number;  // milliseconds, set by run()
  rollback?: RollbackRecord;
  warnings?: RunWarning[]; // non-fatal notices; the runner appends deprecation warnings
  children?: FlowStepResult[]; // composite child steps run through ctx.step, set by the runner
  attempts?: number;           // set by runTask with retry settings; counts priorAttempts
  retryStop?: RetryStop;       // set by runTask when retrying ended early
}

interface RunWarning {
  code: 'deprecated' | 'check';
  message: string;
  name: string;              // the task or flow it is about
  kind?: 'task' | 'flow';
  replacedBy?: string;       // for 'deprecated'
  stepNumber?: number;       // for 'check'
}
```

`deprecationWarning(kind, name, deprecated, replacedBy)` builds the
`deprecated` warning (or returns `undefined`), and `mergeWarnings(...lists)`
concatenates lists without repeats, for a host that assembles its own.

---

### `ShellTask`

Built-in task that executes shell commands through the platform shell with
streamed stdout and stderr.

```typescript
class ShellTask extends BaseTask<ShellTaskOptions> {
  get taskName(): string;       // "shell:{command}"
  protected validate(): void;   // requires command
  async execute(): Promise<TaskResult>;
}
```

**`ShellTaskOptions`**

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `command` | `string` | (required) | Shell command to execute |
| `cwd` | `string` | `undefined` | Working directory. Inside a source, defaults to the source's `projectDir` |
| `timeout` | `number` | `300000` | Timeout in milliseconds (5 min) |
| `env` | `Record<string, string>` | `undefined` | Environment variables for the command, added to the inherited ones |
| `inheritEnv` | `boolean` | `true` | Whether the command also gets the environment of this process |
| `interactive` | `boolean` | `false` | Give the command this process's stdin, stdout and stderr. Its output is not captured |
| `signal` | `AbortSignal` | `undefined` | Cancels this individual programmatic invocation; not representable in YAML |

**Success result:** `data.output` contains trimmed stdout.

**Failure result:** `data.exitCode`, `data.stderr`, `data.stdout`.

When `signal` is already aborted, no shell process is launched and the task
returns the normal failed result with `Shell command cancelled`. An abort during
execution requests termination of the spawned shell process. On Windows,
Flowkit makes a best-effort `taskkill /T /F` request for that invocation's
shell PID and falls back to direct shell termination only if that request
fails or the five-second terminal deadline expires. On POSIX,
signal-bearing invocations run in a dedicated process group. Flowkit requests
`SIGTERM`, allows 250ms for cooperative cleanup, and then escalates the group
to `SIGKILL`. Neither approach guarantees termination of descendants that have
escaped the managed process tree or group; callers must not treat the returned
result as proof of complete descendant termination.

For signal-bearing invocations, Flowkit waits for the spawned shell to close
after requesting termination. If the operating system does not report closure
within one second on POSIX or five seconds on Windows, it returns the
cancellation or timeout result with the output captured so far; that bounded
fallback requests force termination and releases Flowkit's Node handles for
the root shell and any Windows `taskkill` helper, but is not confirmation that
either process, or any escaped descendant, has
exited. POSIX
signal-bearing invocations are in a separate process group, so terminal Ctrl+C
does not reach them automatically; cancel through the supplied `AbortSignal`.

Trailing stdout and stderr fragments are captured once. This corrects the
duplicate final-partial-line output in earlier releases.

---

### `TaskRegistry`

Registry that maps names and class paths to task constructors.

```typescript
class TaskRegistry {
  register(name: string, ctor: TaskConstructor): this;
  registerClassPath(classPath: string, ctor: TaskConstructor): this;
  registerAll(entries: Record<string, TaskConstructor>): this;
  registerClassPaths(entries: Record<string, TaskConstructor>): this;
  async resolve(classPathOrName: string): Promise<TaskConstructor>;
  async create(
    classPathOrName: string,
    ctx: TaskContextInput,
    options: Record<string, unknown>,
  ): Promise<BaseTask>;
  listRegistered(): string[];
  async describe(
    name: string,
    taskDefinitions?: Record<string, TaskDefinition>,
  ): Promise<TaskDescription>;
}
```

| Method | Description |
|--------|-------------|
| `register(name, ctor)` | Register by short name |
| `registerClassPath(path, ctor)` | Register by dotted class path |
| `registerAll(entries)` | Bulk register by short name |
| `registerClassPaths(entries)` | Bulk register by class path |
| `new TaskRegistry({ baseDir?, sources?, aliases?, classPathCandidates?, hostDir? })` | `baseDir` is the folder unregistered class paths resolve from (default: `process.cwd()`). The rest address sources; prefer `useSources` |
| `useSources(loaded, profile?)` | Address the sources `loadSources` returned: their folders, aliases and host folder. `profile` supplies `classPathCandidates` and `contextFor` |
| `resolve(nameOrPath)` | Look up a constructor. A name that is not registered but is an alias resolves as its identity. Falls back to dynamic filesystem import from `baseDir`. |
| `create(nameOrPath, ctx, opts)` | Resolve + instantiate in one call; omitted phase defaults to `task` |
| `listRegistered()` | Return all registered names and class paths |
| `describe(name, defs?)` | Class metadata folded with the configured definition. See below |

**`TaskDescription`**

```typescript
interface TaskDescription {
  name: string;
  class_path: string;
  description?: string;                 // definition, else the class's static description
  group?: string;
  options: Record<string, unknown>;     // schema defaults, then definition options (uninterpolated)
  options_schema?: OptionSpecs;         // class optionsSchema refined by definition options_schema
  outputs?: OutputSpecs;
  idempotent?: boolean;
  reversible?: boolean;
}
```

**Option schemas**

```typescript
type OptionSpecs = Record<string, OptionSpec>;
interface OptionSpec {
  type?: OptionType | OptionType[]; // 'string' | 'number' | 'integer' | 'boolean' | 'object' | 'array' | 'null'
  description?: string;
  required?: boolean;
  default?: unknown;
  enum?: unknown[];
  const?: unknown;
  minimum?: number; maximum?: number; exclusiveMinimum?: number; exclusiveMaximum?: number;
  minLength?: number; maxLength?: number; pattern?: string;
  minItems?: number; maxItems?: number; items?: Record<string, unknown>;
  properties?: Record<string, unknown>; additionalProperties?: boolean | Record<string, unknown>;
  nullable?: boolean;
}
type OutputSpecs = Record<string, { type?: OptionType | OptionType[]; description?: string; items?: object; properties?: object }>;

class TaskOptionsError extends Error {
  readonly taskName: string;
  readonly issues: { option: string; message: string }[];
}

function validateTaskOptions(specs: OptionSpecs | undefined, options: Record<string, unknown>): TaskOptionIssue[];
function assertTaskOptions(taskName: string, specs: OptionSpecs | undefined, options: Record<string, unknown>): Record<string, unknown>; // defaults applied; throws TaskOptionsError
function applyOptionDefaults(specs: OptionSpecs | undefined, options: Record<string, unknown>): Record<string, unknown>;
function mergeOptionSpecs(base?: OptionSpecs, override?: OptionSpecs): OptionSpecs | undefined;
function taskClassMetadata(ctor: unknown): TaskClassMetadata; // { description?, optionsSchema?, outputs? }
```

Zod: `OptionSpecSchema`, `OptionSpecsSchema`, `OutputSpecSchema`, `OutputSpecsSchema`.

**`TaskConstructor`**

```typescript
type TaskConstructor = new (
  ctx: TaskContext,
  options: Record<string, unknown>,
) => BaseTask;
```

`TaskRegistry.create()` derives the complete invocation context before
construction. `resolve()` returns the registered or dynamically loaded
constructor itself; a caller that instantiates a resolved constructor directly
gets the same defaulting from `BaseTask`, so it does not need to supply a phase.

---

## Flow

*Import from `@db-lyon/flowkit` or `@db-lyon/flowkit/flow`*

### `FlowRunner`

Orchestration engine that executes flows.

```typescript
class FlowRunner {
  constructor(config: FlowRunnerConfig);
  async run(options: FlowRunOptions): Promise<FlowRunResult>;
  async runTask(
    taskName: string,
    options?: Record<string, unknown>,
    retry?: RetrySettings,
  ): Promise<TaskResult>;
  async describeTask(taskName: string): Promise<TaskDescription>;
  describeFlow(flowName: string): FlowDescription;
  checkStepReferences(flowName: string): StepReferenceIssue[];
  async expandTask(taskName: string, options?: Record<string, unknown>): Promise<ChildPlanEntry[] | null>;
  async preflight(
    flowName: string,
    params?: Record<string, unknown>,
    options?: { skip?: string[] },
  ): Promise<PreflightResult>;
  resolveExecutionPlan(
    flow: FlowDefinition,
    skipSet: Set<string>,
  ): PlanStep[];
}
```

---

**`StepReferenceIssue`**

```typescript
interface StepReferenceIssue {
  flowName: string;
  stepNumber: number;
  phase?: HookPhase;
  reference: string;                          // e.g. '${steps.deploy.url}'
  kind: 'ambiguous' | 'unknown' | 'forward';
  message: string;
}
```

**Checks and preflight**

```typescript
type StepCheck = { when: string | boolean; action: 'error' | 'warn' | 'skip'; message?: string };

interface CheckOutcome {
  scope: 'flow' | 'step';
  flowName: string;
  stepNumber?: number;
  name?: string;
  path?: string;
  when: string | boolean;
  action: 'error' | 'warn' | 'skip';
  message: string;      // declared, or one naming the condition
  triggered: boolean;   // the condition was truthy
  error?: Error;        // the evaluator threw
}

class CheckFailedError extends Error {
  readonly outcome: CheckOutcome;
}

interface PreflightResult {
  flowName: string;
  ok: boolean;               // no `error` check fired
  checks: CheckOutcome[];    // the flow's own
  steps: PreflightStep[];
  warnings?: RunWarning[];   // fired `warn` checks, deprecations
}

interface PreflightStep {
  stepNumber: number;
  type: 'task' | 'flow';
  name: string;
  path: string;              // '2/1', or '<phase>/<n>' for hooks
  depth: number;
  phase?: HookPhase;
  status: 'run' | 'skip' | 'error' | 'unknown';
  skipReason?: 'static' | 'check';
  checks: CheckOutcome[];
  deprecated?: boolean | string;
  replaced_by?: string;
}

interface ConditionContext {
  steps: FlowStepResult[];
  params?: Record<string, unknown>;
  context: TaskContext;
  error?: { message: string; name: string; stack?: string; step?: string };
  references?: Record<string, unknown>; // FlowRunnerConfig.references
  step?: PlanStep;                      // the step being gated
  check?: StepCheck;                    // set when evaluating a check
  flowName?: string;
}
```

**`FlowDescription`**

```typescript
interface FlowDescription {
  name: string;
  description?: string;
  deprecated?: boolean | string;
  replaced_by?: string;
  rollback_on_failure?: boolean;
  options_scope?: 'flat' | 'step';
  checks?: StepCheck[];
  steps: PlanStep[]; // main steps in run order
}
```

---

### `FlowRunnerConfig`

```typescript
interface FlowRunnerConfig {
  tasks: Record<string, TaskDefinition>;
  flows: Record<string, FlowDefinition>;
  registry: TaskRegistry;
  context: TaskContextInput;
  hooks?: FlowRunnerHooks;
  logger?: Logger;
  conditionEvaluator?: ConditionEvaluator;
  references?: Record<string, unknown>; // must not contain `path`, which is reserved
  hostDir?: string; // folder of the host config, for ${path.host} and the host's ${path.x}
  agents?: Record<string, AgentDefinition>;
  nestedAgentTaskFactory?: NestedAgentTaskFactory;
  optionsScope?: 'flat' | 'step'; // default for how `params` reach steps; default 'flat'
  strictStepReferences?: boolean; // refuse ambiguous/unknown/forward ${steps.x}; default false
  retry?: RetryDefaults;          // runner-wide delay function and retryWhen
}
```

`nestedAgentTaskFactory` customizes only configured sub-agents invoked through
`agent:` tools. Flowkit calls it with the fully prepared child `TaskContext` and
compiled `AgentTaskOptions`. When omitted, the behavior is equivalent to:

```typescript
(ctx, options) => new AgentTask(ctx, options)
```

Direct `AgentTask` construction, configured agents run as flow steps, registry
resolution, recursion depth, shared token ledger, references, cancellation
signals, task registry, execution phase, and tool behavior are otherwise
unchanged.

```typescript
interface NestedAgentTask {
  run(): Promise<TaskResult>;
}

type NestedAgentTaskFactory = (
  ctx: ResolvedTaskContext & { readonly executionPhase: 'task' },
  options: AgentTaskOptions,
) => NestedAgentTask;
```

---

### `FlowRunOptions`

```typescript
interface FlowRunOptions {
  flowName: string;       // name of the flow to execute
  skip?: string[];        // task names or step numbers to skip
  plan?: boolean;         // return plan without executing
  params?: Record<string, unknown>; // runtime options, highest precedence
  optionsScope?: 'flat' | 'step';   // how `params` are addressed; see flows.md
  rollback_on_failure?: boolean;
  expandNestedFlows?: boolean;      // plan mode: expand nested flows into child rows
  expandComposites?: boolean;       // plan mode: list composite children from static expand()
}
```

---

### `FlowRunResult`

```typescript
interface FlowRunResult {
  success: boolean;
  steps: FlowStepResult[];
  duration: number;       // total milliseconds
  error?: Error;          // first error that caused failure
  hookErrors?: HookError[];
  rollback?: RollbackResult;
  warnings?: RunWarning[]; // deprecations and fired `warn` checks, without repeats
  checks?: CheckOutcome[]; // every check that fired, nested flows included
}
```

---

### `FlowStepResult`

```typescript
interface FlowStepResult {
  stepNumber: number;
  type: 'task' | 'flow';
  name: string;
  result?: TaskResult;
  skipped: boolean;
  duration: number;              // milliseconds
  attempts?: number;
  retryStop?: RetryStop;         // retrying ended early; the step still failed
  skipReason?: 'static' | 'when' | 'check';
  ignoredFailure?: boolean;
  checks?: CheckOutcome[];       // checks that fired for this step (and inside its flow)
  nestedSteps?: FlowStepResult[]; // for a `flow` step: the child's own steps
  path?: string;                 // for a composite child step: e.g. '2/1'
}
```

---

### `PlanStep`

Represents a step in the execution plan (returned by plan mode or passed to hooks).

```typescript
interface PlanStep {
  stepNumber: number;
  type: 'task' | 'flow';
  name: string;
  skipped: boolean;
  options?: Record<string, unknown>;
  retries?: number;
  retryDelay?: RetryDelay;         // ms, or a function from a code-declared step or a runTask call
  retryOn?: string;
  when?: string | boolean;
  ignore_failure?: boolean;
  checks?: StepCheck[];            // declared, unevaluated
  phase?: HookPhase;               // hook steps only
  path?: string;                   // expanded plans: hierarchical id, e.g. '2/1'
  depth?: number;
  deprecated?: boolean | string;   // plan mode: the target is deprecated
  replaced_by?: string;
  composite?: 'expanded' | 'opaque'; // plan mode with expandComposites
  runTask?: true;                  // a direct runTask call, as hooks see it
}
```

---

### `FlowRunnerHooks`

```typescript
interface FlowRunnerHooks {
  beforeRun?(flowName: string, plan: PlanStep[]): Promise<void>;
  afterRun?(result: FlowRunResult): Promise<void>;
  beforeStep?(step: PlanStep): Promise<void>;
  afterStep?(step: PlanStep, result: FlowStepResult): Promise<void>;
  onStepError?(
    step: PlanStep,
    error: Error,
    completed: FlowStepResult[],
  ): Promise<void>;
  beforeRetry?: BeforeRetry;
}
```

| Hook | Fires | Scope |
|------|-------|-------|
| `beforeRun` | Once before execution starts | Top-level flow only |
| `afterRun` | Once after execution completes | Top-level flow only |
| `beforeStep` | Before each step executes | Main and nested steps, composite children and `runTask` calls; not flow-level hook steps |
| `afterStep` | After each step completes | Main and nested steps, composite children and `runTask` calls; not flow-level hook steps |
| `onStepError` | When a step fails | Main and nested steps and `runTask` calls; not flow-level hook steps |
| `beforeRetry` | After a failed attempt that will be retried, before the delay | Every retried step, and `runTask` calls with retry settings that set no `beforeRetry` |

For a flow's main step, the step hooks fire once around all its attempts:
`beforeStep`, every attempt, `afterStep`, then `onStepError` once if the step
failed. If `beforeStep` throws, the step fails without running, and
`onStepError` follows without `afterStep`. A failing step under
`ignore_failure` gets no `onStepError`; if its `beforeStep` threw, it gets
`afterStep` instead. If `afterStep` throws, a step that succeeded or was
skipped fails, and `onStepError` follows. A throwing `onStepError` is logged
and changes nothing.

A `runTask` call fires the same hooks in the same order. Its `PlanStep` has
`runTask: true`, `stepNumber` 0 and the call's `options`. `afterStep` gets the
call's `FlowStepResult`. With retry settings, it carries `attempts`, plus
`previousAttempts` and `retryStop` when they apply. `onStepError` gets that
result as its only completed step. Invalid retry settings fail the call before
any hook fires.

---

### Retry hooks

A step's `retries`, `retryDelay` and `retryOn` usually come from YAML, and a
flow declared in code can also set `retryDelay` to a function. Code can add a
runner-wide delay function, a `retryWhen` predicate, a `beforeRetry` hook and an
abort signal, and can retry a `runTask` call:

```typescript
type RetryDelay = number | ((attempt: number) => number);
type RetryWhen = (result: TaskResult | FlowRunResult, attempt: number) => boolean | Promise<boolean>;
type BeforeRetry = (
  step: PlanStep,
  attempt: number,
  delayMs: number,
) => void | RetryStopRequest | Promise<void | RetryStopRequest>;

interface RetryStopRequest { stop: string }       // e.g. { stop: 'RETRY_WAIT' }

interface RetryStop {
  reason: 'stopped' | 'cancelled';
  stop?: string;      // the code beforeRetry returned
  attempt: number;    // the attempt that failed last, counting priorAttempts
  delayMs: number;    // the wait the next attempt would have had
}

interface RetryDefaults {                         // FlowRunnerConfig.retry
  retryDelay?: RetryDelay;                        // used when a step sets no retryDelay
  retryWhen?: RetryWhen;                          // replaces every step's retryOn
}

interface RetrySettings extends RetryDefaults {   // runTask's third argument
  retries?: number;
  retryOn?: string;
  beforeRetry?: BeforeRetry;
  priorAttempts?: number;
  signal?: AbortSignal;
}
```

- **Delay function.** `attempt` is the attempt that just failed, from 1. A
  schedule of 5 s, then 30 s longer on each retry, is
  `(attempt) => 5000 + 30000 * (attempt - 1)`. A flow step declared in code
  can set `retryDelay` to its own function. YAML steps take only a number.
  Either way, a step's own `retryDelay` wins over the runner's. A
  function that returns a negative or non-finite number fails the step, or the
  `runTask` call.
- **`retryWhen`.** Decides from the result, such as an error code, instead of
  matching `retryOn` against the message. A runner-wide `retryWhen` also
  replaces a `runTask` call's `retryOn`. A `runTask` call or a composite's
  child step (`ChildStepSpec.retryWhen`) can set its own, which wins over the
  runner-wide one. A `TaskOptionsError` is never retried, and the attempt
  limit still applies.
- **`beforeRetry`.** Returning `{ stop }` ends retrying. The result is the
  failed attempt's, with `retryStop: { reason: 'stopped', stop, ... }`. In a
  flow the step fails as any failed step does, so `ignore_failure` still
  applies, and `FlowStepResult.retryStop` marks it.
- **Cancellation.** Retrying listens to `context.signal`, or to
  `RetrySettings.signal` when a `runTask` call passes one. If the signal aborts
  during a delay, or before one starts, retrying ends at once with
  `retryStop: { reason: 'cancelled', ... }`.
- **`priorAttempts`.** Attempts an earlier run already made. Attempt numbers
  and the delay function continue from it, and it counts against `retries`.
  With `retries: 3` and `priorAttempts: 2`, at most two attempts run. At least
  one always runs.
- **`runTask` settings.** Each field left out falls back to the runner's:
  `FlowRunnerConfig.retry`, `hooks.beforeRetry`, `context.signal`. With
  settings, the result carries `attempts`. Without them, the task runs once, as
  before. Invalid `retries` or `priorAttempts` fail the call without running
  the task.

```typescript
const result = await runner.runTask('install', { version }, {
  retries: 20,
  priorAttempts: saved.attempts,
  retryDelay: (attempt) => 5000 + 30000 * (attempt - 1),
  retryWhen: (r) => (r.error as { code?: string } | undefined)?.code === 'UNAVAILABLE',
  beforeRetry: (_step, _attempt, delayMs) => (delayMs > 60_000 ? { stop: 'RETRY_WAIT' } : undefined),
});
if (result.retryStop?.stop === 'RETRY_WAIT') saveForLater(result.attempts);
```

---

## DAG

*Import from `@db-lyon/flowkit` or `@db-lyon/flowkit/dag`*

### `topologicalSort(nodes)`

Sort a directed acyclic graph in dependency order (dependencies first).

```typescript
function topologicalSort<T>(nodes: DagNode<T>[]): DagNode<T>[]
```

Throws `CircularDependencyError` if the graph has cycles. Throws `MissingDependencyError` if a node references a dependency that doesn't exist.

---

### `DagNode<T>`

```typescript
interface DagNode<T = unknown> {
  id: string;
  dependencies: string[];
  data: T;
}
```

---

### `CircularDependencyError`

```typescript
class CircularDependencyError extends Error {
  cycle: string[];  // e.g., ['a', 'b', 'c', 'a']
}
```

---

### `MissingDependencyError`

```typescript
class MissingDependencyError extends Error {
  nodeId: string;     // the node that has the bad dependency
  missingDep: string; // the dependency that doesn't exist
}
```

---

## Guard

*Import from `@db-lyon/flowkit` or `@db-lyon/flowkit/guard`*

A before/after pipeline around one host operation. See [guards.md](guards.md) for the guide.

### `Guard<Ctx, TResult>`

```typescript
interface Guard<Ctx extends GuardContext = GuardContext, TResult = unknown> {
  readonly name: string;
  readonly order?: number;                                  // lower runs first, default 0
  appliesTo?(ctx: Ctx): boolean | Promise<boolean>;         // default: always
  before?(ctx: Ctx): Promise<void>;                         // throw to DENY
  after?(ctx: Ctx, result: TResult): Promise<TResult | void>; // return to replace
}
```

---

### `GuardContext`

The minimum a host context must provide. Extend it with whatever the operation carries.

```typescript
interface GuardContext {
  meta: Map<string, unknown>;  // scratch space shared across guards for one operation
}

function guardContextBase(): GuardContext
```

---

### `lazy(ctx, key, compute)`

Wrap a computation so it runs at most once per operation, cached into `ctx.meta` under `key`.

```typescript
function lazy<T>(ctx: GuardContext, key: string, compute: () => T): () => T
```

---

### `GuardRegistry<Ctx, TResult>`

Ordered set of guards. Sorted on registration by `order`, then by name.

```typescript
class GuardRegistry<Ctx extends GuardContext = GuardContext, TResult = unknown> {
  register(guard: Guard<Ctx, TResult>): this;
  registerAll(guards: Iterable<Guard<Ctx, TResult>>): this;
  list(): readonly Guard<Ctx, TResult>[];
  names(): string[];
  get size(): number;
}
```

---

### `runGuarded(ctx, registry, invoke)`

Run one operation through the pipeline: `before` in order, `invoke`, `after` in reverse.

```typescript
function runGuarded<Ctx extends GuardContext, TResult>(
  ctx: Ctx,
  registry: GuardRegistry<Ctx, TResult>,
  invoke: () => Promise<TResult>,
): Promise<TResult>
```

Applicability resolves once, up front. A `before` throw denies the operation and propagates unchanged. With an empty registry this is exactly `invoke()`.

---

### `discoverTaskGuards(registry, options)`

Build a `Guard` for every `guard.<name>.<before|after><Scope?>` task in a `TaskRegistry`.

```typescript
function discoverTaskGuards<Ctx extends GuardContext, TResult = unknown>(
  registry: TaskRegistry,
  options: DiscoverTaskGuardsOptions<Ctx, TResult>,
): Guard<Ctx, TResult>[]

interface DiscoverTaskGuardsOptions<Ctx extends GuardContext, TResult = unknown> {
  scopes?: Record<string, (ctx: Ctx) => boolean | Promise<boolean>>;
  contextFor(ctx: Ctx): TaskContext;
  optionsFor(ctx: Ctx, result?: TResult): Record<string, unknown>;
  onDeny?(info: GuardTaskFailure<Ctx>): Error;
  onError?(info: GuardTaskFailure<Ctx>): Error;
  onAfterFailure?(info: GuardTaskFailure<Ctx>): void;
  logger?: Logger;
}

interface GuardTaskFailure<Ctx extends GuardContext> {
  readonly guard: string;     // 'p4' for guard.p4.beforeWrite
  readonly phase: string;     // 'beforeWrite'
  readonly taskName: string;  // 'guard.p4.beforeWrite'
  readonly ctx: Ctx;
  readonly reason: string;
  readonly cause?: Error;
}
```

Throws at discovery if a task names a scope the host did not register.

---

## Logger

*Import from `@db-lyon/flowkit`*

### `Logger` interface

```typescript
interface Logger {
  debug(...args: unknown[]): void;
  info(...args: unknown[]): void;
  warn(...args: unknown[]): void;
  error(...args: unknown[]): void;
  child(bindings: Record<string, unknown>): Logger;
}
```

Compatible with pino, winston, and similar structured loggers.

### `noopLogger`

A silent logger that discards all output. Used as the default when no logger is provided.

```typescript
const noopLogger: Logger;
```
