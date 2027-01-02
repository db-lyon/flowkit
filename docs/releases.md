# Release notes

## 0.41.0

[Save document embeddings](source-vectors.md) between searches, resume after a failed batch and combine similarity scores with exact name matches. Check the installed Ollama model’s digest before reusing its vectors.

## 0.40.0

[Reuse parsed files after a restart](source-index.md), group mutually dependent components and inspect their Git history. [Search by meaning](source-vectors.md) with your own embedding function or a locally installed Ollama model.

## 0.39.0

[Index source files](source-index.md) in memory, search across identifiers and labels, and find components that depend on a changed key.

## 0.38.0

Use [provider catalogs](provider-catalog.md) to list tools across pages and detect changes to a tool before calling it.

## 0.25.0

### Environment and terminal for shell commands

`ShellTask` takes three new options. `env` sets environment variables for the command. `inheritEnv: false` keeps the environment of the process from it. `interactive: true` gives it the process's own stdin, stdout and stderr, so a person can answer it. Commands that set none of them run as before. See [ShellTask options](custom-tasks.md#shelltask-options).

## 0.24.0

### Retry predicate per child step

`ChildStepSpec`, the third argument of `this.step()` and `ctx.step`, takes `retryWhen(result, attempt)`, the same `RetryWhen` that `runTask` takes per call. It decides from the failed result, such as an error code, whether to retry the child. It replaces the child's `retryOn` match and the runner-wide `retryWhen`. Children without it retry as in 0.23.1. See [Composite tasks](custom-tasks.md#composite-tasks).

## 0.23.1

### Fix

`ChildStepSpec.retryDelay`, the third argument of `this.step()` and `ctx.step`, is now typed `RetryDelay`: a number of milliseconds or `(attempt) => ms`, the same as a flow step's `retryDelay`. The runner already accepted a function there, but the type allowed only a number, so callers had to cast. Code that reads `ChildStepSpec.retryDelay` as a number must handle the function. See [Composite tasks](custom-tasks.md#composite-tasks).

## 0.23.0

### Upgrade checklist

- `FlowStep.retryDelay` and `PlanStep.retryDelay` are now typed `number | ((attempt: number) => number)`. Code that reads either as a number must handle the function, for example with a `typeof` check. Configs and code that only set a number need no change. A `runTask` call that passes a delay function now also puts it on the `PlanStep` its hooks receive.

### Delay function per flow step

A flow step declared in code can set `retryDelay` to `(attempt) => ms`, the same function `runTask` and `FlowRunnerConfig.retry.retryDelay` take. A step's own `retryDelay`, number or function, wins over the runner's. `FlowStepSchema` accepts a function as well as a nonnegative integer. YAML steps still take only a number. See [Per-step retry](flows.md#per-step-retry).

## 0.22.0

### Upgrade checklist

- If a host sets `beforeStep`, `afterStep` or `onStepError`, they now also fire for `runTask` calls. A hook that must tell these calls from flow steps can check `step.runTask`, which only a `runTask` call sets. `stepNumber` 0 is not enough, since a flow step keyed `0` has it too. A throwing `beforeStep` now fails a `runTask` call without running the task, and a throwing `afterStep` fails a call that succeeded.

### Step hooks for `runTask`

A `runTask` call fires `beforeStep`, `afterStep` and `onStepError` in the same order as for a flow's main step, so a host can observe tasks it runs without a flow. With retry settings, each hook fires once around all attempts. A runner without these hooks behaves as in 0.21.0. See [`FlowRunnerHooks`](api-reference.md#flowrunnerhooks).

## 0.21.0

### Upgrade checklist

- If a host passes `context.signal`, aborting it before or during a step's retry delay now ends retrying at once. The step fails with its last result and `retryStop.reason` set to `cancelled`. Before, the delay ran out and the next attempt ran.

### Retry hooks

Code can now shape retries beyond the YAML `retries`, `retryDelay` and `retryOn`. Apart from cancellation (above), retries without these settings behave as in 0.20.0. See [Retry hooks](api-reference.md#retry-hooks).

- **Delay function.** `FlowRunnerConfig.retry.retryDelay` or `runTask`'s `retryDelay` can be `(attempt) => ms`. A step's numeric `retryDelay` still wins.
- **`retryWhen(result, attempt)`.** Decides from the result, such as an error code. It replaces `retryOn` matching when given.
- **`beforeRetry(step, attempt, delayMs)`.** Set it in `hooks` or per `runTask` call. Returning `{ stop: code }`, such as `{ stop: 'RETRY_WAIT' }`, ends retrying, and the result carries `retryStop` so the caller can tell a resumable stop from a failure.
- **Cancellation.** `runTask` takes its own `signal`, used in place of `context.signal`.
- **`priorAttempts`.** A resumed `runTask` call continues its attempt count and delay schedule, and earlier attempts count against `retries`.
- **`runTask(name, options, retry)`.** The third argument retries a task without a flow step. The result carries `attempts`, and `retryStop` when retrying ended early.

## 0.20.0

### Upgrade checklist

- Use nonnegative safe integers for step numbers. Replace quoted keys such as `"01"` with unique numbers and update any references. Flowkit rejects ambiguous keys during validation and planning.
- Give each DAG node a unique ID. `topologicalSort` throws `DuplicateNodeError` when IDs repeat.
- Review retry settings on nested flows. A retry now reruns the child flow, including steps that already succeeded. Remove retries where repeating the work would be unsafe.
- Supply reference namespaces and values as own properties. Inherited properties no longer resolve.

### Fixes

- Rollback now includes partial work from earlier attempts, nested flows and composite tasks. Step results report the actual attempt count and expose failed attempts in `previousAttempts`.
- A failing step hook no longer duplicates the step in the run history. Class-based guards retain `this` in their `after` methods.
- Agent budgets count provider-reported usage for each schema repair. Reaching the limit fails the step. Calls already in flight can exceed the budget.
- Task debug logs omit options, prompts and tool arguments.
- Configuration searches stop at the filesystem root. Appending arrays preserves null items.
- Deep DAGs no longer depend on the JavaScript call stack. Shell tasks scan each new output chunk once, even on long lines.

## 0.19.0

- **Breaking: `path` is a reserved reference namespace.** `${path.x}` used to
  stay literal when no `path` namespace was registered. It now resolves
  against the host config's folder, or a source's, and throws when no host
  folder is known. Pass `hostDir` to `FlowRunner`, or use
  `registry.useSources(await loadSources(...))`. In the host config,
  `${path.x}` must stay inside the host config's folder. This includes options
  a task passes to `this.call()` and `ctx.step`. A host that passes a `path`
  key in `references` now gets an error at construction.
- **Sources.** A `sources:` key borrows the tasks, flows and agents of other
  projects, from a `path`, or a `github` / `git` repo pinned by `ref`,
  `branch`, `tag`, `commit` or `release` (`latest`, `latest_beta`,
  `previous`). `await loadSources(config, { configDir, filename })` fetches
  them and merges their entries in as `<namespace>:<name>`, or
  `<namespace>:<nested>:<name>` for a source's own sources. Pass the result to
  `registry.useSources(result)`. See [Sources](sources.md).
  - Class paths, files and `${path.x}` resolve inside the source that wrote
    them. `${path.B:x}` reaches a nested source, and `${path.host:x}` the host
    config's folder. `.ts`, `.js` and `.mjs` targets load as task classes,
    `.sh` runs through bash (on Windows, Git Bash).
  - `flowkit-sources.lock` records the commit each git source resolved to.
    Commit it and add `.flowkit/` to `.gitignore`. `lock: 'auto'` (default)
    resolves missing or stale entries, `'refresh'` re-resolves all, and
    `'frozen'` fails on any missing or stale entry, for CI.
  - Host config entries named `<namespace>:<name>` deep-merge over the
    source's task or flow, with the host's values resolving in the host's
    scope. A `path` source in `localSources` replaces a committed source on
    one machine, with a warning on every load.
  - Hosts adapt sources through a `profile` (manifest and lockfile names,
    `parse`, `classPathCandidates`, `sections`, `onSourceReady`, `contextFor`,
    `aliasConflicts`) and `hostSources` for packages installed in code.
  - New `TaskContext.projectDir` holds the root of the source a task runs in.
    `ShellTask` defaults `cwd` to it inside a source; hosts without sources
    are unchanged.
  - Source task classes can import `@db-lyon/flowkit` through a module hook
    (Node 20.6 or later). If it cannot start, flowkit emits the warning
    `FLOWKIT_IMPORT_HOOK_OFF`.
  - Adding a source means trusting its authors. There is no per-source trust
    switch; pin and commit the lockfile, and run CI with `frozen`. The GitHub
    token (`GITHUB_TOKEN` or `gh auth token`) is sent only to github.com
    hosts.
- **Agent tool names.** A tool name outside `^[a-zA-Z0-9_-]{1,64}$`, such as
  `level.place_actor` or `lib:deploy`, is shown to the model as a safe form
  with an 8-hex hash suffix (`level_place_actor_<hash>`). Calls map back to the
  real name. Valid names are unchanged.
- **Fix: dynamic task imports on Windows.** The registry built a `file://C:/...`
  URL, which Node rejects, so a class path outside the project root failed to
  load on Windows. It now uses `pathToFileURL`.

## 0.18.2

- **Registry base directory.** `new TaskRegistry({ baseDir })` resolves an
  unregistered dotted `class_path` from `baseDir` instead of `process.cwd()`,
  so a host can resolve the class paths in a config file from that file's
  folder. Without the option the lookup is unchanged.

## 0.18.1

- **zod 4.** flowkit now depends on `zod ^4.6.7` (zod 3 has no release fixing
  GHSA-mrhx-c7xc-m3w5). A host that extends the exported schemas must use
  zod 4 as well; `z.record` takes an explicit key schema there.

## 0.18.0

Task and flow primitives for hosts that model every action as a task, a flow
or a composite. Everything here is additive or opt-in: a config and a host
that use none of it run exactly as before.

- **`flow: None`** skips a step the way `task: None` does, so an overlay can
  switch off an inherited step whichever key the base used.
- **Shared step schema.** `FlowStepObjectSchema` (unrefined, extendable),
  `refineFlowStep(schema)` and `FlowStepsSchema` let a host validate its own
  manifests with the runner's step fields instead of a copy.
- **Strict config (opt-in).** `loadConfig({ strict: true })` fails on keys the
  schema does not declare, naming each by path with a did-you-mean;
  `{ passthroughKeys }` exempts host top-level sections.
  `findUnknownKeys` / `assertKnownKeys` / `UnknownConfigKeyError` run the same
  check elsewhere.
- **Option schemas.** Task classes declare `static optionsSchema` and
  `static outputs`; a definition refines them with `options_schema` and
  `outputs`. `FlowRunner` fills schema defaults and validates before
  constructing the task, on every runner path, with a `TaskOptionsError` naming
  the task and option (never retried). `registry.describe(name, defs)` and
  `runner.describeTask(name)` fold class metadata with the definition.
- **Deprecation.** `deprecated` / `replaced_by` on task and flow definitions,
  `static deprecated` / `static replacedBy` on classes. Running or planning one
  adds a structured `RunWarning` to the step, `TaskResult.warnings` and
  `FlowRunResult.warnings`; `describeTask` and the new `describeFlow` expose it.
- **Step-scoped runtime options (opt-in).** `options_scope: step` (flow),
  `FlowRunnerConfig.optionsScope` or `run({ optionsScope })` make each `params`
  key a selector (task name, or step path such as `2/1`) addressing only the
  matching steps. Unknown selectors fail before anything runs. Default `flat`.
- **Preflight checks.** Flows and steps declare
  `checks: [{ when, action: error | warn | skip, message }]`, evaluated by the
  `conditionEvaluator`, whose `ConditionContext` now also carries `references`,
  `step`, `check` and `flowName`. The runner enforces them;
  `runner.preflight(flowName, params)` reports every step's outcome without
  running anything.
- **Composites.** `ctx.step(target, options, spec)` / `BaseTask.step` run a
  child task or flow through the runner: recorded on `TaskResult.children`,
  step hooks, retries, option checks, deprecation and rollback capture, under a
  flow or a bare `runTask`. An optional static `expand(options, ctx)` lists the
  children for `run({ plan: true, expandComposites: true })` and
  `runner.expandTask(name)`. `collectRollbackRecords(result)` walks the tree.
- **Step references.** The identity rule and the most-recent-wins tie-break
  are documented. `runner.checkStepReferences(flowName)` reports ambiguous,
  unknown and forward `${steps.x}` references; `strictStepReferences: true`
  refuses to run or plan such a flow (opt-in).

## 0.17.0

`AgentTaskOptions` and `AgentPromptOptions` now accept an optional programmatic
`retryOn(err: Error) => boolean` predicate. Flowkit forwards it unchanged to
the shared completion runner for normal turns and structured-answer completion.
When omitted, retry behavior is unchanged: non-cancellation provider failures
retry according to the configured/default retry count and delay. `AgentRunFields` and agent
YAML/config schemas remain plain-data only; this function-valued `retryOn` is
host-owned and must be supplied in code. It is distinct from the existing
flow-step `retryOn` string matcher.

Agent and prompt tasks now also forward the host/run-scoped
`TaskContext.signal` supplied through `FlowRunner` to every completion and
repair turn; directly constructed tasks may instead receive an
invocation-specific signal. Cancellation prevents new attempts during retry
backoff, while the completion runner removes listeners used to combine request
and timeout signals on every terminal path.

`LLMAbortError` is exported from the root and `./task` entrypoints so hosts can
recognize the generic cancellation outcome with `instanceof` when needed.

On Windows, ShellTask now allows its bounded `taskkill /T /F` tree-termination
operation up to five seconds before releasing the command root. This reduces
the chance of ending the helper early on a loaded host while retaining a
bounded cancellation result.

## 0.16.0

FlowRunner now accepts a provider-agnostic nested agent task factory for
configured sub-agents invoked through `agent:` tools:

```typescript
interface NestedAgentTask {
  run(): Promise<TaskResult>;
}

type NestedAgentTaskFactory = (
  ctx: ResolvedTaskContext & { readonly executionPhase: 'task' },
  options: AgentTaskOptions,
) => NestedAgentTask;

new FlowRunner({
  // ...
  nestedAgentTaskFactory: (ctx, options) => new AgentTask(ctx, options),
});
```

The default remains equivalent to `new AgentTask(ctx, options)`, so existing
consumers do not need to change. Hosts that wrap Flowkit tasks can use the
factory to preserve their own task subclass or task construction policy for
nested `agent:` tool execution without changing direct `AgentTask` behavior or
using global registration.

## 0.15.0

Flowkit now exposes a generic execution-lifecycle contract on every task:

```typescript
type ExecutionPhase =
  | 'task'
  | 'on_start'
  | 'on_success'
  | 'on_failure'
  | 'finally'
  | 'rollback';

// Inside a task:
protected get executionPhase(): ExecutionPhase;
```

The runner derives a fresh context for each invocation. Ordinary work,
including nested flows, direct task calls, task-to-task calls, agents, and
tools, receives `task`; hooks and rollback invocations receive their matching
phase. A nested flow or sub-agent cannot carry its caller's phase into its own
ordinary work.

This is additive for hosts, including at the type level. `executionPhase` is
**optional** on `TaskContext`, so a host context interface built on it stays
constructible without naming a phase:

```typescript
interface FlowContext extends TaskContext, ToolContext {}
const ctx: FlowContext = { bridge, project }; // still compiles
```

Making the field required would have broken every downstream context type that
extends `TaskContext`, which is why it is not. Inside a task, read
`this.executionPhase` rather than `this.ctx.executionPhase`: the accessor is
typed `ExecutionPhase` with no `undefined`, because Flowkit resolves the value
before any task observes it. `ResolvedTaskContext` names that resolved shape for
code that needs the type directly.

`TaskRegistry.create()` accepts host-style context without an `executionPhase`
and derives `task` before construction. Code that calls `registry.resolve()` and
directly instantiates the returned constructor gets the same defaulting from
`BaseTask`, so it does not need to supply a phase either.

Guard hosts are unaffected: `DiscoverTaskGuardsOptions.contextFor` returns
`TaskContext`, unchanged from 0.14.0.

The context a host passes is no longer copied when it already carries a phase,
which is every path through `FlowRunner`. A host may therefore pass a class
instance or service object as its context and keep its prototype methods and
object identity; previously each invocation shallow-copied it. `Flowkit` exports
`resolveTaskContext` and `DEFAULT_EXECUTION_PHASE` for hosts that construct
tasks themselves and want the same normalization.

A string `when:` condition now receives the phase of the step it gates, so a
`finally` hook gating on `context.executionPhase` sees `'finally'` rather than
the runner's seed value.
