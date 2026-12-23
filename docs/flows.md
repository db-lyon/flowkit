# Flows

A flow runs its steps in step-number order, each one a task or another flow.
[Configuration](configuration.md#flow-definition) lists the fields a flow and a
step accept. This page covers what they do when a flow runs, and how to start,
plan and observe a run from code.

## Running a flow

`FlowRunner.run()` runs one flow and resolves to a `FlowRunResult`:

```typescript
const result = await runner.run({
  flowName: 'release',
  params: { environment: 'prod' },
  skip: ['notify'],
});
```

The main steps run in order. A step that fails stops them, unless it sets
`ignore_failure`, and the flow's `on_failure`, rollback and `finally` phases
follow. A flow name that is not in the configuration throws.

### Run options

| Option | Effect |
|--------|--------|
| `flowName` | The flow to run. |
| `params` | Runtime options, merged over every step's options. See [Options merging](#options-merging). |
| `optionsScope` | `'step'` addresses `params` to individual steps. See [Step-scoped runtime options](#step-scoped-runtime-options). |
| `skip` | Task names or step numbers to skip, in nested flows and hook steps too. |
| `rollback_on_failure` | Overrides the flow's own setting. See [Rollback on failure](#rollback-on-failure). |
| `plan` | Return the plan instead of running. See [Plan mode](#plan-mode). |
| `expandNestedFlows`, `expandComposites` | Plan mode only. |

The full type is [`FlowRunOptions`](api-reference.md#flowrunoptions).

### Plan mode

`run({ flowName, plan: true })` runs nothing. It returns a `FlowRunResult`
whose `steps` are the plan: the `on_start` steps, the main steps, then the
`on_success`, `on_failure` and `finally` steps.

A row is `skipped` only when the configuration or the caller skips it
statically: `task: None` or `flow: None`, or a match in `skip`. Plan mode does
not evaluate `when:` or checks, so a step that a condition would skip at run
time still appears as one that runs; use [`preflight`](#preflight-checks) to
evaluate checks. Rows for a deprecated task or flow carry `deprecated` and
`replaced_by`, and the plan's `warnings` list each deprecation once.

The step-scoped `params` check and `strictStepReferences` apply to a plan as
they do to a run, so a plan fails on the same problems.

- `expandNestedFlows: true` follows each flow step with its child flow's rows.
  Each row gets a `path` (`2/1` is step 1 of the flow run by step 2) and a
  `depth`. Without it, a nested flow is one row.
- `expandComposites: true` lists the children of composite tasks that declare
  a static `expand`. See [`expand`: the child plan without running it](custom-tasks.md#expand-the-child-plan-without-running-it).

### Lifecycle hooks

`FlowRunnerConfig.hooks` takes callbacks that observe a run from code, apart
from the [flow-level hooks](#flow-level-hooks) a flow declares in YAML:

| Hook | Called |
|------|--------|
| `beforeRun(flowName, plan)` | Once, before the top-level flow's first step, after its flow checks pass. |
| `afterRun(result)` | Once, with the top-level flow's result. |
| `beforeStep(step)` | Before each main step runs, nested flows included. |
| `afterStep(step, result)` | After each main step, including skipped and failed ones. A skipped step gets no `beforeStep`. |
| `onStepError(step, error, completed)` | When a step fails and the flow stops. A failure covered by `ignore_failure` does not call it. |

Plan mode calls none of them. See [`FlowRunnerHooks`](api-reference.md#flowrunnerhooks)
for the signatures, and [Guards](guards.md) to wrap or deny a host operation
rather than observe a step.

### The run result

| Field | Holds |
|-------|-------|
| `success` | Whether the flow succeeded. A failed `on_success`, `on_failure` or `finally` step does not change it. |
| `steps` | One `FlowStepResult` per main step. |
| `error` | The first error that failed the flow. |
| `duration` | Total milliseconds. |
| `hookErrors` | Failures in flow-level hook steps. |
| `rollback` | What rollback ran, when it ran. |
| `warnings` | Deprecations and fired `warn` checks, without repeats. |
| `checks` | Every check that fired, nested flows included. |

Each `FlowStepResult` carries the task's `result` (a `TaskResult`), `skipped`
with a `skipReason` of `static`, `when` or `check`, `attempts` after retries,
`ignoredFailure` when `ignore_failure` let the flow continue, and, for a flow
step, the child flow's `nestedSteps`. The full types are
[`FlowRunResult`](api-reference.md#flowrunresult) and
[`FlowStepResult`](api-reference.md#flowstepresult).

## Options merging

When a step executes, options are merged as: **task defaults** + **step overrides** (step wins):

```yaml
tasks:
  deploy:
    class_path: tasks.Deploy
    options:
      environment: staging
      notify: true

flows:
  release:
    description: Deploy to production
    steps:
      1:
        task: deploy
        options:
          environment: production    # overrides "staging"
          # notify: true is inherited from task defaults
```

Runtime parameters passed to `FlowRunner.run({ params })` merge on top with the highest priority (**task defaults < step overrides < runtime params**).

### Step-scoped runtime options

By default runtime `params` are **flat**: every key is merged into every step's
options, so `params: { environment: 'prod' }` reaches the build, the test and
the deploy alike. Opt in to the **step** scope to address each step instead:

```yaml
flows:
  release:
    options_scope: step          # or FlowRunnerConfig.optionsScope / run({ optionsScope })
    steps:
      1: { task: build }
      2: { flow: ci }            # ci: 1: lint, 2: test
      3: { task: deploy }
```

```typescript
await runner.run({
  flowName: 'release',
  params: {
    deploy: { environment: 'prod' },   // every step running the `deploy` task
    '2/2': { coverage: 90 },           // step 2 of the flow run by step 2 (ci's `test`)
    '1': { target: 'release' },        // main step 1
  },
});
```

Under the step scope each `params` key is a **selector** and its value an
options object:

| Selector | Matches |
|----------|---------|
| a task name, e.g. `deploy` or `asset.list` (dots are part of the name) | every step running that task, anywhere in the run: main steps, nested flows and hook steps |
| a step path, e.g. `3` or `2/1` | one main step; `/` descends into the flow a step runs, as in an expanded plan's `path` |

- A path is more specific than a name: when both address a step, the path's
  value wins on a shared key.
- The scoped value takes the runtime slot in the precedence order, so it
  still overrides task defaults, enclosing-flow overrides and step options.
- A selector that matches no task name or step path, or a value that is not an
  object, fails the run (and a plan) before anything starts, naming each bad key.
- Hook steps are addressed by task name only.
- The scope is fixed by the flow the run starts on. Nested flows follow it and
  their own `options_scope` is ignored.
- `when:` expressions and `conditionEvaluator` still receive `params` as passed.

Resolution order for the scope: `run({ optionsScope })`, then the flow's
`options_scope`, then `FlowRunnerConfig.optionsScope`, then `flat`. Nothing
changes unless one of them says `step`.

## Step references

Option values may reference the output of earlier steps in the same flow using `${steps.<id>.<path>}`:

```yaml
flows:
  chain:
    description: Pass one step's output into the next
    steps:
      1:
        task: build
        options:
          target: plugin
      2:
        task: deploy
        options:
          artifact: ${steps.1.path}            # whole-value → raw type preserved
          message:  "deployed ${steps.build.version}"  # embedded → stringified
```

- **`<id>`** is a step number (`1`) or a task name (`build`, `level.place_actor`). Task names with dots are matched longest-prefix-first.
- **`<path>`** is a dot path into the step's `result.data`.
- When a task name appears in multiple steps, references resolve to the **most recently completed** one.
- A reference that fills the entire string (`"${steps.1.path}"`) is replaced with the raw value, so objects and arrays round-trip. References embedded inside a larger string are stringified.
- References that can't be resolved throw and fail the step.

References resolve just before the step runs, against the results of already-completed steps in the current flow. Nested flows have their own reference scope — they don't see their parent flow's steps.

### Binding by identity, and the uniqueness rule

A reference names a step by **identity**, its number or its task name, never by
position relative to the referencing step. That is why step numbers are worth
keeping stable (and gapped: `10`, `20`, `30`): an overlay that inserts step `15`
changes no reference.

- A number binds to exactly one step. Prefer it whenever a task runs more than
  once in a flow.
- A name binds to the step running that task. When several main steps run the
  same task, the runtime rule is the one above: the most recently completed
  one wins. That is well defined but fragile, because which one is "most
  recent" depends on where the referencing step sits.
- The same resolution applies in `when:` and in check `when`s. Hook steps see
  every main step that ran. A flow step's `options` are overrides for the
  tasks inside the nested flow, and references in them resolve against the
  nested flow's steps.

Set `strictStepReferences: true` on the `FlowRunner` to make the uniqueness
rule an error instead: a run or plan refuses to start, naming each reference,
when a `${steps.<id>}` in a step's options, `when` or checks is **ambiguous** (a
name used by more than one main step), **unknown** (no such number or name) or
**forward** (the step has not run yet at that point). The check covers the flow
a run starts on and every flow nested under it. It is opt-in because a config
that relies on "most recent wins" would otherwise stop running.
`runner.checkStepReferences(flowName)` returns the same findings without
enforcing them, for a linter or a `describe` command:

```typescript
runner.checkStepReferences('release');
// [{ flowName: 'release', stepNumber: 3, reference: '${steps.deploy.url}', kind: 'ambiguous',
//    message: '${steps.deploy.url}: "deploy" is the name of steps 1, 2; reference one by number' }]
```

Task definition defaults are not scanned: they resolve in whichever step runs
the task.

## Conditional steps

A step with `when:` runs only if the condition holds. A falsy condition skips
the step (`skipReason: 'when'`) and the flow continues.

```yaml
steps:
  1: { task: build }
  2:
    task: publish
    when: "${steps.build.changed}"
```

A boolean decides directly. A string is evaluated just before the step would
run:

- With a `conditionEvaluator` on the `FlowRunner`, flowkit calls it with the
  expression and a `ConditionContext`: the completed `steps`, the run's
  `params`, the task `context`, `references` (the runner's host namespaces)
  and, in `on_failure` and `finally`, the `error`.
- Without one, flowkit resolves the `${...}` references in the string and tests
  the result. `false`, `0`, `null`, `undefined` and the empty string are
  falsy, as are the strings `"false"`, `"0"`, `"null"` and `"undefined"`.
  Anything else is truthy.

A condition that throws fails the step, and `ignore_failure` applies. Hook
steps honor `when:` too. Plan mode does not evaluate conditions.

## Flow-level hooks

A flow can attach steps that run around the main step sequence, keyed by flow outcome:

```yaml
flows:
  deploy:
    description: Deploy to prod
    on_start:   [ { task: notify, options: { msg: "starting" } } ]
    on_success: [ { task: notify, options: { msg: "done ${steps.build.version}" } } ]
    on_failure: [ { task: notify, options: { msg: "failed: ${error.message}" } } ]
    finally:    [ { task: cleanup } ]
    steps:
      1: { task: build }
      2: { task: push }
```

- **`on_start`** runs before any step. Its failure aborts the flow before steps execute.
- **`on_success`** runs when all steps succeed.
- **`on_failure`** runs when any step fails. It can reference the error via the `${error.*}` namespace.
- **`finally`** runs after either outcome, after `on_success`/`on_failure`.

Hook steps share the full step execution model — same task dispatch, same option merging, same runtime params, same `${steps.X.y}` resolution. Inside `on_failure` and `finally`, the `${error.message}`, `${error.name}`, `${error.stack}`, and `${error.step}` references resolve to the failure that triggered them.

Hook failures are captured in `FlowRunResult.hookErrors` but **do not** change the flow's primary success/failure outcome — a failed notifier doesn't rewrite history.

## Per-step retry

A step can retry itself on failure:

```yaml
steps:
  1:
    task: flaky_network_call
    retries: 3            # up to 4 total attempts
    retryDelay: 500       # ms between attempts
    retryOn: "timeout"    # only retry when the error message contains this substring
```

Omit `retryOn` to retry on any error. The number of attempts taken appears on `FlowStepResult.attempts`.

In a flow declared in code, `retryDelay` can also be a function of the attempt
that just failed (from 1), which gives the step a growing schedule. Pass the
flows as `FlowRunnerConfig.flows`:

```ts
import type { FlowDefinition } from '@db-lyon/flowkit';

const flows: Record<string, FlowDefinition> = {
  install: {
    steps: {
      1: { task: 'install', retries: 5, retryDelay: (attempt) => 5000 + 30000 * (attempt - 1) },
    },
  },
};
```

Aborting `context.signal` before or during a retry delay ends retrying at once,
and the step fails with `retryStop`. Code can also set a runner-wide delay function
for steps without their own `retryDelay`, a `retryWhen` predicate that replaces
`retryOn`, and a `beforeRetry` hook that can
end retrying so the caller can resume later. `runTask` takes the same settings per
call. See [Retry hooks](api-reference.md#retry-hooks).

## Rollback on failure

Mutating tasks may return a `rollback` record on their `TaskResult` pointing to an inverse task:

```ts
return {
  success: true,
  data: { label: 'MyPillar' },
  rollback: { taskName: 'delete_actor', payload: { label: 'MyPillar' } },
};
```

When a flow sets `rollback_on_failure: true` (or the caller passes it on `FlowRunOptions`) and a later step fails, the runner invokes the collected rollback records in **reverse order**, best-effort: it continues past individual failures and reports all errors in `FlowRunResult.rollback`.

```yaml
flows:
  safe_deploy:
    description: Deploy with rollback on failure
    rollback_on_failure: true
    steps:
      1: { task: create_thing, options: { label: A } }
      2: { task: create_thing, options: { label: B } }
      3: { task: finalize }  # if this fails, thing:B then thing:A are rolled back
```

Rollback runs after `on_failure` and before `finally`. Nested flow steps' rollback records bubble up to the parent flow so a single `rollback_on_failure` setting covers the whole tree.

The outermost flow with rollback armed is the one that invokes them. A nested flow that fails while an ancestor has rollback armed does not unwind its own records: it already handed them upward, and the ancestor holds the full reverse order. Unwinding at both levels would run each inverse twice against state the first pass had already restored, which for a delete-shaped inverse is a second deletion. A nested flow whose ancestors asked for no rollback still unwinds its own, so `rollback_on_failure` on a child flow means what it says. A flow run from an `on_failure` or `finally` hook always owns its own unwind, because hook records are not bubbled into the host run.

A **failing** task may attach a rollback record too, for the part of its mutation that landed before it gave up:

```ts
return {
  success: false,
  error: new Error('renamed 3 of 7 packages, then the batch aborted'),
  rollback: { taskName: 'rename_back', payload: { moved: ['a', 'b', 'c'] } },
};
```

That record is collected like any other. Because the failing step is the last one collected and records are invoked in reverse order, its inverse runs **first**, before the inverses of the steps that came before it. That is the order the partial write needs: undoing an earlier step while the half-applied change is still in place is what leaves the inconsistent state behind. A record attached to a failure describes only the part that applied, so build its payload from what actually landed. Entries in `rollback.errors` that came from a failing step are marked `fromFailedStep: true`.

A step that fails with no rollback record contributes nothing, so a task that only records on success behaves exactly as before.

The inverse task's configured `options` are resolved for `${ns.path}` references as usual, then the `payload` is merged over them. A payload is runtime data the task recorded, not configuration, so it is passed through **literally** — a `${...}` captured inside one reaches the inverse task unchanged.

Rollback runs outside any step's scope, so those configured `options` resolve against the host namespaces only. A `${steps.…}` or `${error.…}` in an inverse task's defaults has nothing to resolve against and fails that one rollback record (it is reported in `rollback.errors`; the remaining records still run). Keep inverse-task defaults to host namespaces and put step-derived values in the `payload`.

## `agent_prompt` — LLM step

When a `LLMProvider` is attached to the context under `ctx.llm`, the built-in `agent_prompt` task invokes it:

```yaml
steps:
  1:
    task: agent_prompt
    options:
      system: "You are a deployment triage agent."
      prompt: "Last error: ${error.message}. Suggest a fix."
      model: claude-opus-4-6
      maxTokens: 512
      schema: { type: object, properties: { fix: { type: string } } }  # optional
```

Returns `{ text, parsed?, usage? }`. Provider failures become step failures; missing provider is a clear error.

## Preflight checks

A flow or a step can declare `checks`: conditions that gate it, evaluated by the
same `conditionEvaluator` as `when:` (or the built-in `${...}` truthiness
fallback). A check **fires** when its `when` is truthy, and its `action` applies:

| `action` | At run time |
|----------|-------------|
| `error` | The step fails with a `CheckFailedError` carrying `message`, before it starts. The flow aborts whatever `ignore_failure` says: a gate is not a failure to tolerate. |
| `skip` | The step is skipped (`skipReason: 'check'`). |
| `warn` | A `check` warning is added to `FlowRunResult.warnings` and the step runs. |

```yaml
flows:
  import_assets:
    checks:                                    # gate the whole flow
      - when: "not editor.connected"
        action: error
        message: No editor is connected.
    steps:
      1:
        task: import
        checks:
          - when: "editor.has_modal_dialog"
            action: error
            message: A modal dialog is open in the editor.
          - when: "not project.python_enabled"
            action: skip
      2:
        task: validate
        checks:
          - { when: "${project.dirty}", action: warn, message: Unsaved changes. }
```

- Step checks run in order, just before the step would run and after `when:`
  has let it. Error beats skip beats warn.
- Flow checks run before anything in the flow, `on_start` included. An `error`
  fails the flow with no steps; a `skip` returns success with every main step
  skipped (`skipReason: 'check'`). For a nested flow the verdict becomes the
  flow step's.
- Checks on hook steps are enforced too; a fired `error` is reported in
  `hookErrors`.
- A check whose expression throws (for example one that reads a step result
  that does not exist) fails the step the way a throwing `when:` does, and
  `ignore_failure` applies.
- The evaluator's `ConditionContext` carries `check`, `step`, `flowName` and
  `references` (the runner's host namespaces) alongside the usual `steps`,
  `params`, `context` and `error`, so a check can be written against host state.
- Fired checks are listed on the step (`FlowStepResult.checks`) and for the
  whole run, nested flows included (`FlowRunResult.checks`).

`FlowRunner.preflight(flowName, params?, { skip? })` evaluates every check in a
flow without running anything and reports what would happen to each step:

```typescript
const pf = await runner.preflight('import_assets', { path: '/Game/X' });
pf.ok;     // false when any `error` check fired
pf.checks; // the flow's own checks, evaluated
pf.steps;  // [{ path: '1', status: 'error', checks: [...] }, { path: '2', status: 'run', ... }]
```

Each row has a `status` of `run`, `skip` (statically, or a `skip` check fired),
`error` or `unknown`. Nothing has run at preflight, so checks see no step
results; one that reads a step result cannot be evaluated, its outcome carries
the `error`, and the row is `unknown` rather than guessed. Nested flows are
expanded with the same paths as an expanded plan, and hook steps are listed as
`<phase>/<n>`. Plan mode (`run({ plan: true })`) lists each step's declared
`checks` unevaluated.
