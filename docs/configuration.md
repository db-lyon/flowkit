# Configuration

Flowkit uses YAML files for declarative configuration, with support for layered merging, environment overlays, and schema validation via Zod.

## YAML schema

A flowkit config file has two top-level keys:

```yaml
tasks:
  # ...
flows:
  # ...
```

Both default to `{}` if omitted.

### Task definition

```yaml
tasks:
  my_task:
    class_path: path.to.MyTask    # required — how to resolve the task class
    description: What this task does  # optional
    group: etl                     # optional — logical grouping label
    options:                       # optional — default options passed to the task
      key: value
```

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `class_path` | `string` | yes | Dotted path to the task class, or a registered name |
| `description` | `string` | no | Human-readable description |
| `group` | `string` | no | Logical grouping label |
| `options` | `object` | no | Default options (merged with step-level overrides) |
| `options_schema` | `object` | no | Declared options, refining the class's `optionsSchema`. See [Declaring options](custom-tasks.md#declaring-options) |
| `outputs` | `object` | no | Declared `data` outputs (`type`, `description`), for `describe`. Not enforced |
| `deprecated` | `boolean \| string` | no | Mark the task deprecated. See [Deprecation](#deprecation) |
| `replaced_by` | `string` | no | The task to use instead, named in the deprecation warning |

### Flow definition

```yaml
flows:
  my_flow:
    description: What this flow does  # required
    steps:
      1:
        task: my_task               # reference a task by name
        options:                    # optional — override/extend task defaults
          key: override_value
      2:
        flow: other_flow            # reference another flow (nesting)
      3:
        task: None                  # skip sentinel — step is always skipped
      4:
        flow: None                  # same, for a step that referenced a flow
```

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `description` | `string` | yes | Human-readable flow description |
| `steps` | `object` | yes | Steps keyed by number (execution order) |
| `checks` | `array` | no | Flow-level preflight checks. See [Preflight checks](#preflight-checks) |
| `options_scope` | `'flat' \| 'step'` | no | How runtime `params` reach steps. See [Step-scoped runtime options](#step-scoped-runtime-options) |
| `deprecated` | `boolean \| string` | no | Mark the flow deprecated. See [Deprecation](#deprecation) |
| `replaced_by` | `string` | no | The flow to use instead, named in the deprecation warning |

### Flow step

Each step must have exactly one of `task` or `flow` (mutually exclusive), unless `task: None` or `flow: None` is used to mark a skipped step. `None` in either slot wins, so an overlay can switch off an inherited step by number whichever key the base used.

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `task` | `string` | one of task/flow | Task name to execute |
| `flow` | `string` | one of task/flow | Nested flow name to execute |
| `options` | `object` | no | Override options for this step |
| `when` | `string \| boolean` | no | Run the step only when truthy |
| `ignore_failure` | `boolean` | no | Record a failure and continue |
| `retries` / `retryDelay` / `retryOn` | | no | See [Per-step retry](#per-step-retry) |
| `checks` | `array` | no | Preflight checks. See [Preflight checks](#preflight-checks) |

Step numbers are sorted numerically at execution time, so `1, 2, 10` runs in that order (not lexicographic `1, 10, 2`).

### Options merging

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

### Step references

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

#### Binding by identity, and the uniqueness rule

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

### Flow-level hooks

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

### Per-step retry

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

### Rollback on failure

Mutating tasks may return a `rollback` record on their `TaskResult` pointing to an inverse task:

```ts
return {
  success: true,
  data: { label: 'MyPillar' },
  rollback: { taskName: 'delete_actor', payload: { label: 'MyPillar' } },
};
```

When a flow sets `rollback_on_failure: true` (or the caller passes it on `FlowRunRunOptions`) and a later step fails, the runner invokes the collected rollback records in **reverse order**, best-effort: it continues past individual failures and reports all errors in `FlowRunResult.rollback`.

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

### `agent_prompt` — LLM step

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

### Preflight checks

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

### Deprecation

Tasks and flows can be retired without breaking the configs that still use
them. A deprecated task or flow still runs; the run and the plan say so:

```yaml
tasks:
  deploy_legacy:
    class_path: tasks.Deploy
    deprecated: "Targets the old cluster."   # or just `true`
    replaced_by: deploy

flows:
  release_v1:
    deprecated: true
    replaced_by: release
    steps:
      1: { task: deploy_legacy }
```

- A run collects a structured warning for every deprecated task or flow it
  ran, on the step's `result.warnings` and, without repeats, on
  `FlowRunResult.warnings`:
  `{ code: 'deprecated', kind: 'task', name: 'deploy_legacy', replacedBy: 'deploy', message: 'Task "deploy_legacy" is deprecated: Targets the old cluster. Use "deploy" instead.' }`.
  `runTask` puts it on the returned `TaskResult.warnings`. The runner's logger
  gets it at `warn` too.
- Plan mode marks each deprecated row with `deprecated` and `replaced_by` and
  returns the same warnings on the plan's `warnings`. Skipped steps are not
  reported.
- A task class can declare `static deprecated` and `static replacedBy`; a
  definition's `deprecated` (including `false`) overrides the class.
- `FlowRunner.describeTask(name)` and `describeFlow(name)` expose both fields.

## Config layering

`loadConfig()` merges up to four layers, left to right:

```
defaults (code)  →  base file  →  env overlay  →  local overlay
```

| Layer | Source | Purpose |
|-------|--------|---------|
| 1. Defaults | `options.defaults` in code | Hardcoded fallbacks |
| 2. Base file | `pipeline.yml` | Project-level config (committed) |
| 3. Env overlay | `pipeline.staging.yml` | Environment-specific overrides |
| 4. Local overlay | `pipeline.local.yml` | Developer-specific overrides (gitignored) |

### Example

```typescript
import { loadConfig, EngineConfigSchema } from '@db-lyon/flowkit';

const { config, configDir } = loadConfig({
  filename: 'pipeline.yml',
  schema: EngineConfigSchema,

  // Hardcoded defaults merged under everything
  defaults: {
    tasks: {},
    flows: {},
  },

  // Environment name — loads pipeline.{env}.yml
  env: process.env.NODE_ENV,
  // Or read from a specific env var:
  // envVar: 'APP_ENV',

  // Directory to search (default: cwd)
  configDir: './config',
});
```

The `configDir` return value tells you where the config was loaded from.

### Environment selection

You can specify the environment explicitly or via an env var:

```typescript
// Explicit
loadConfig({ filename: 'app.yml', schema, env: 'production' });

// From env var — reads process.env.APP_ENV
loadConfig({ filename: 'app.yml', schema, envVar: 'APP_ENV' });
```

If both `env` and `envVar` are provided, `env` takes precedence.

## Deep merge behavior

Config layers are merged using `deepMerge()`, which follows these rules:

| Scenario | Behavior |
|----------|----------|
| Objects | Recursive key-by-key merge (override wins per-key) |
| Arrays | Override replaces the base array |
| Scalars | Override wins |
| `null` override | Explicitly nullifies the base value |
| `undefined` override | No-op (base preserved) |

### Array append mode

By default, arrays in an overlay replace the base array entirely. To append instead, add `__merge: append` to the override array:

```yaml
# base.yml
plugins:
  - eslint
  - prettier

# base.local.yml
plugins:
  - __merge: append
  - my-custom-plugin
```

Result: `['eslint', 'prettier', 'my-custom-plugin']`

The `__merge` annotation is stripped from the final array.

## Strict validation

Zod drops keys a schema does not declare, so a typo such as `retires: 3` or
`ignore_failur: true` loads cleanly and then does nothing. Pass `strict` to
make the loader reject them instead:

```typescript
const { config } = loadConfig({
  filename: 'pipeline.yml',
  schema: EngineConfigSchema,
  strict: true,
});
// UnknownConfigKeyError: Unknown config key:
//   flows.ci.steps.2.retires (did you mean "retries"?)
```

The check runs on the merged layers, before the schema parses them, and walks
the schema you pass: tasks, flows, steps, hook steps, agents, agent tools and
budgets, plus any section a host adds with `EngineConfigSchema.extend(...)`.
Free-form maps (`options`, an agent's `schema`, a tool's `parameters`) are not
checked, and neither is any object schema declared `.passthrough()` or with a
`.catchall()`.

A host that keeps sections in the same file but does not declare them in the
schema it passes lists them as `passthroughKeys`. Only top-level keys can be
exempted this way:

```typescript
loadConfig({
  filename: 'ue-mcp.yml',
  schema: HostConfigSchema,
  strict: { passthroughKeys: ['bridge', 'editor'] },
});
```

Strict validation is opt-in. Without `strict`, unknown keys are dropped
exactly as before. `findUnknownKeys(schema, value)` and
`assertKnownKeys(schema, value)` run the same check on config that does not
come through `loadConfig`.

## Sources

`sources:` runs the tasks, flows and agents of other projects, taken from a git
repository or a local folder. Each entry names a namespace, and the source's
entries are addressed from the host config as `<namespace>:<name>`:

```yaml
sources:
  shared:
    github: acme/pipeline-tasks
    release: latest
  local_lib:
    path: ../lib

flows:
  release:
    steps:
      1:
        flow: shared:build
      2:
        task: local_lib:notify
      3:
        task: shared:scripts/bake.sh
```

**Adding a source means trusting its authors.** A source's YAML can run any
command through `shell`, so there is no per-source switch that would make its
code safe to load. The control is pinning: the lockfile turns every change to
a source into a diff to review, and `lock: 'frozen'` stops CI from running
anything that was not reviewed.

| Key | Meaning |
|---|---|
| `path` | A folder, relative to the host config's folder. |
| `github` | `owner/repo` or a full URL. |
| `git` | Any URL `git fetch` accepts. |
| `ref`, `branch`, `tag`, `commit`, `release` | Pins a `github` or `git` source; at most one. Without a pin, the remote's default branch is used. `commit` is a full 40-character SHA. |
| `manifest` | The source's config file, relative to its folder. Defaults to the profile's manifest name, else the host's config filename. |

Exactly one of `path`, `github` and `git` is required, and a `path` source takes
no pin. `release` is `github` only:

| `release` | Resolves to |
|---|---|
| `latest` | The newest non-prerelease. |
| `latest_beta` | The newest release, prereleases included. |
| `previous` | The non-prerelease before `latest`. |

Source names match `[A-Za-z0-9_-]+`. `host` is reserved, because
`${path.host}` refers to the host config's folder.

### Loading sources

`loadConfig` stays synchronous and leaves `sources:` alone. Fetch and merge
them with `loadSources`, then give the registry the result:

```typescript
import { loadConfig, loadSources, EngineConfigSchema, TaskRegistry, FlowRunner } from '@db-lyon/flowkit';

const loaded = loadConfig({ filename: 'pipeline.yml', schema: EngineConfigSchema });
const result = await loadSources(loaded.config, {
  configDir: loaded.configDir,
  filename: 'pipeline.yml',
  lock: process.env.CI ? 'frozen' : 'auto',
});

const runner = new FlowRunner({
  tasks: result.config.tasks,
  flows: result.config.flows,
  agents: result.config.agents,
  registry: new TaskRegistry({ baseDir: loaded.configDir }).useSources(result),
  context: {},
});
await runner.run({ flowName: 'shared:build' });
```

`result.warnings` lists non-fatal problems, each naming its source.
`useSources` also carries the host config's folder (`result.hostDir`) to the
runner, which `${path...}` needs; pass `hostDir` to `FlowRunner` instead if
you do not use it. Without a `sources:` key, host sources or local sources,
`loadSources` returns the config untouched. If a lockfile is left over from
sources you removed, it also clears their lockfile entries and prunes their
cache.

Git sources are fetched with `git fetch --depth 1` into
`<configDir>/.flowkit/sources/`, one folder per commit, so add `.flowkit/` to
`.gitignore`. Each load deletes cached commits that no lockfile entry refers to
and nothing has used for 7 days. Authentication is whatever git is configured
with, plus `GITHUB_TOKEN` (falling back to `gh auth token`). The token is sent
only to github.com hosts, and reaches `git` through the environment, never the
command line. GitHub Enterprise and other hosts get none, so they rely on
git's own credentials.

A source's own `sources:` load too, to a depth of 8. Two sources that resolve
to the same repo at the same commit share one copy, and a cycle is an error
naming the chain (`A → B → A`). Every source error names the source chain,
where it came from (URL or path) and the pin, and for a git failure says
whether it was authentication, not-found or network.

### The lockfile

`flowkit-sources.lock` sits next to the host config and is committed. It
records the commit each git source resolved to, so every machine and CI run
uses the same code. Entries are keyed by the source's chain (`studio`,
`studio:lib`) and store a hash of its fetch fields (URL, pin, manifest), so
changing where a source comes from makes its entry stale. Path and host
sources have no entries, and neither do git sources nested in a local source.
A host profile can rename the file with `lockfile`.

| `lock` | Behavior |
|---|---|
| `auto` (default) | Use current entries. Resolve any missing or stale one and write it; the first load creates the file. No network when every entry is current. |
| `refresh` | Resolve every entry again and write the file. A host's update command calls this. |
| `frozen` | For CI. Fail on a missing or stale entry, naming it, and never write. |

A new release under `release: latest`, or a branch that has moved, is picked
up only by `refresh`, so each change shows up as a lockfile diff in review.

### Names and addresses

Every task, flow and agent from a source has an identity: `A:name`, or
`A:B:name` for a source `B` nested in `A`. A source's config is read as it
would be in its own project, then every name in it gets the prefix:

- `task: deploy` in a source flow becomes `task: shared:deploy`. A step
  reference to it, `${steps.deploy.url}`, becomes `${steps.shared:deploy.url}`.
- `class_path: tasks.Deploy` becomes `shared:tasks.Deploy`, and loads
  `tasks/Deploy.ts` (or `.js`) from the source's folder. It never falls back
  to a file in the host: `shared:tasks/Deploy` loads from `shared` or fails.
  `tasks/Generate` in two sources are two files, cached separately.
- A name a source uses but does not define falls back to a task the host
  registered in code, such as `shell`. `FlowRunner.fallbacks`, `plan` and
  `describe` list them. The list is a snapshot taken when the runner is built.

A step target, `ctx.step` target, `this.call()` name or `this.resolve()` name
written as `A:B:target` resolves in this order:

1. A name defined in that source, or an alias registered for it.
2. A file, if the target ends in `.ts`, `.js`, `.mjs` or `.sh`
   (`A:scripts/bake.sh`).
3. A task the host registered in code.
4. A class path in that source (`A:tasks/Generate` or `A:tasks.Generate`).

A `.ts`, `.js` or `.mjs` file loads as a task class. A `.sh` file runs as
`bash <file>` through `ShellTask` with its working directory set to the
source's root. On Windows, flowkit uses Git Bash from `PATH`, from next to
Git's `cmd` folder, or from `%ProgramFiles%\Git`. For any other extension,
use `task: shell` with a command, for example
`command: pwsh -File ${path.A:scripts/bake.ps1}`. A `.ts` task class needs a
Node that runs TypeScript natively, or a loader the host registers.

A prefix counts as a namespace only if it is a declared source, so
`build:prod` stays a plain name. Run params, step-scoped options and skip sets
from the host name identities (`shared:deploy`), not the bare names.

A task runs in the scope of whatever invoked it: a flow step, or a
`ctx.step`, `call()` or `resolve()` call from another task. A host built-in
such as `shell` invoked from a source step therefore runs in the source's
scope, and its own `this.call('x')` resolves as `A:x`.

### Overrides

A host config entry named with a source's identity is deep-merged over that
source's task or flow, the way an overlay merges over a base config:

```yaml
tasks:
  shared:deploy:
    options:
      environment: staging
```

What the host writes resolves in the host's scope: a `class_path` or
`${path.x}` in an override means the host's. The task itself still runs in the
source. A host entry whose prefix is a declared source but whose name the
source does not define is an error that lists the closest names. Agents cannot
be overridden.

### Files and `${path...}`

Options that name files use `${path...}`, in sources and in the host alike. A
bare relative string is passed to the task unchanged.

| Reference | In the host config | Inside source `A` |
|---|---|---|
| `${path.x}` | `x` under the host config's folder | `x` under `A`'s root |
| `${path.B:x}` | `x` under source `B`'s root | `x` under `A`'s nested source `B` |
| `${path.host}`, `${path.host:x}` | The host config's folder, or `x` under it | The same: the only way for a source to reach the host |

A source's root is the folder that holds its manifest. Every path is checked
by real path against the source's boundary, the whole fetched repo or folder,
so `..` and symlinks cannot reach outside it. Dots in file names work
(`${path.out/v1.2/app.tar.gz}`).

`TaskContext.projectDir` holds the root of the source a task runs in.
`ShellTask` uses it as the default `cwd` in a source scope. flowkit sets it
only in a source scope; outside one, `ShellTask` ignores any `projectDir` the
host context carries.

> **Breaking: `path` is a reserved reference namespace.** `${path.x}` used to
> stay literal when the host had no `path` namespace. It now resolves, and
> throws when no host folder is known (pass `hostDir` to `FlowRunner`, or use
> `registry.useSources(...)`). In the host config, `${path.x}` must stay inside
> the host config's folder. This also applies to options a task passes to
> `this.call()` and `ctx.step`. A host that passes a `path` key in
> `FlowRunnerConfig.references` gets an error at construction; rename it.

### Local overrides

A host with machine-local config layers passes their `sources:` as
`localSources`. Only `path` sources are allowed there. A local source with the
same name as a committed one replaces it on that machine, so
`shared: { path: ../shared }` runs your checkout instead of the pinned commit,
and the lockfile entry is untouched. Every load warns, for example
`shared: using local path ../shared instead of locked v1.5`. Local sources do
not exist in CI or the cloud, so anything a project needs belongs in a
committed layer. Keep machine-local `sources:` out of `config`.

```typescript
await loadSources(loaded.config, {
  configDir: loaded.configDir,
  filename: 'pipeline.yml',
  localSources: { shared: { path: '../shared' } },
});
```

### Host profile and host sources

An application built on flowkit passes a `profile` to `loadSources` to adapt
sources to its own manifests. Every field is optional.

| Field | Default |
|---|---|
| `manifest` | The host's config filename. |
| `lockfile` | `flowkit-sources.lock`. |
| `parse(raw, source)` | Parse with the host schema; any error fails the source. Return `{ config, warnings }` to salvage instead. |
| `classPathCandidates(classPath, root)` | `<p>.ts`, `<p>.js`, `<p>/index.ts`, `<p>/index.js`. |
| `sections` | Handlers for manifest keys beyond `tasks`, `flows` and `agents`. A handler receives the source's entries and returns them namespaced, with any aliases. |
| `onSourceReady(source)` | None. Runs on every load, so it must be idempotent. |
| `contextFor(source)` | None. Values merged into the `TaskContext` of every task that runs in that source. |
| `aliasConflicts` | `error`. `first-wins` keeps the earlier name and warns. |

A top-level manifest key with no handler is ignored with a warning naming the
source. Pass the same profile to `registry.useSources(result, profile)` so
`classPathCandidates` and `contextFor` apply. Files a handler reads go through
`source.file(relPath)`, which applies the boundary check.

A host that has packages carrying tasks and flows, such as installed plugins,
passes each as a **host source**:

```typescript
await loadSources(loaded.config, {
  configDir: loaded.configDir,
  profile,
  hostSources: { tripo: { path: tripoPackageDir, manifest: 'tripo.plugin.yml' } },
});
```

A host source gets everything a `sources:` entry gets except fetching and a
lockfile entry, since the host's package manager has already pinned it. Git
sources it nests are locked under its name. A host source and a `sources:`
entry with the same name are an error.

An alias is another name for an identity, such as a host's dispatch names. It
resolves globally, and one that matches another alias, a config name or a task
registered in code is an error unless the profile sets `first-wins`. Pass
`registeredTasks: registry.listRegistered()` so that check sees the host's own
tasks.

### Importing flowkit from source code

A source's task classes can `import { BaseTask } from '@db-lyon/flowkit'`
wherever the source sits and however the host is installed. flowkit registers
a module hook that answers that specifier, from files inside a source's
boundary, with the running copy. It needs Node 20.6 or later, and uses
`module.registerHooks` on 22.15+ and 23.5+. If the hook cannot start, flowkit
emits a process warning with code `FLOWKIT_IMPORT_HOOK_OFF` and adds a hint to
load errors it causes. Every other import resolves the normal Node way, from
the nearest `node_modules` above the file: the host config folder's for a
fetched source, and the source's own tree for a `path` source. A source
cannot bring npm dependencies of its own; flowkit never runs a package
manager.

### Agent tool names

Agent tool names must match `^[a-zA-Z0-9_-]{1,64}$`, and identities contain
`:`. Any other name is shown to the model in a safe form with an 8-hex hash
suffix, such as `level.place_actor` as `level_place_actor_<hash>`. Valid names
are unchanged, and calls map back to the real name.

## Finding config files

`findConfigFile()` walks up parent directories to locate a file:

```typescript
import { findConfigFile } from '@db-lyon/flowkit';

const path = findConfigFile('pipeline.yml');
// Searches cwd, then parent, then grandparent, etc.
```

Throws if the file isn't found in any ancestor directory.

## Loading raw YAML

For cases where you need the raw parsed YAML without schema validation:

```typescript
import { loadRawYaml } from '@db-lyon/flowkit';

const data = loadRawYaml('/path/to/file.yml');
```

## Custom schemas

`EngineConfigSchema` is the minimal schema flowkit needs. You can extend it for your own config sections:

```typescript
import { z } from 'zod';
import { EngineConfigSchema } from '@db-lyon/flowkit';

const AppConfigSchema = EngineConfigSchema.extend({
  database: z.object({
    host: z.string(),
    port: z.number().default(5432),
  }),
  features: z.record(z.string(), z.boolean()).default({}),
});

const { config } = loadConfig({
  filename: 'app.yml',
  schema: AppConfigSchema,
});

// config.tasks, config.flows, config.database, config.features
```

### Reusing the step and flow schemas

A host that declares flows outside the main config file (a plugin manifest, a
flow built in code) should validate them with flowkit's own schemas rather than
a copy, so every step field (`when`, `ignore_failure`, `retries`, `None` skips,
and whatever is added later) keeps working there too.

```typescript
import { FlowDefinitionSchema, FlowStepObjectSchema, refineFlowStep } from '@db-lyon/flowkit';

// A whole flow, with a host-only field.
const ManifestFlowSchema = FlowDefinitionSchema.extend({ group: z.string().optional() });

// A step with a host-only field. `FlowStepSchema` is refined and cannot be
// extended, so extend the object form and refine it again.
const ManifestStepSchema = refineFlowStep(FlowStepObjectSchema.extend({ label: z.string().optional() }));
```
