# Configuration

Flowkit uses YAML files for declarative configuration, with support for layered merging, environment overlays, and schema validation via Zod.

This page covers the config file and how it loads. What flows do at run time is in [Flows](flows.md), and borrowing tasks and flows from other projects is in [Sources](sources.md).

## YAML schema

A flowkit config file has two top-level keys:

```yaml
tasks:
  # ...
flows:
  # ...
```

Both default to `{}` if omitted. A config can also declare [`agents:`](ai-agents.md#declarative-agents) and [`sources:`](sources.md).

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
| `options` | `object` | no | Default options (merged with step-level overrides). See [Options merging](flows.md#options-merging) |
| `options_schema` | `object` | no | Declared options, refining the class's `optionsSchema`. See [Declaring options](custom-tasks.md#declaring-options) |
| `outputs` | `object` | no | Declared `data` outputs (`type`, `description`), for `describe`. Not enforced |
| `deprecated` | `boolean \| string` | no | Mark the task deprecated. See [Deprecation](#deprecation) |
| `replaced_by` | `string` | no | The task to use instead, named in the deprecation warning |

### Flow definition

```yaml
flows:
  my_flow:
    description: What this flow does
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
| `description` | `string` | no | Human-readable flow description. An overlay that changes an existing flow need not repeat it |
| `steps` | `object` | no | Steps keyed by number (execution order). Defaults to none, so an overlay can change only hooks or options |
| `on_start` / `on_success` / `on_failure` / `finally` | `array` | no | Steps run around the main steps. See [Flow-level hooks](flows.md#flow-level-hooks) |
| `rollback_on_failure` | `boolean` | no | Undo completed steps when one fails. See [Rollback on failure](flows.md#rollback-on-failure) |
| `checks` | `array` | no | Flow-level preflight checks. See [Preflight checks](flows.md#preflight-checks) |
| `options_scope` | `'flat' \| 'step'` | no | How runtime `params` reach steps. See [Step-scoped runtime options](flows.md#step-scoped-runtime-options) |
| `deprecated` | `boolean \| string` | no | Mark the flow deprecated. See [Deprecation](#deprecation) |
| `replaced_by` | `string` | no | The flow to use instead, named in the deprecation warning |

### Flow step

Each step must have exactly one of `task` or `flow` (mutually exclusive), unless `task: None` or `flow: None` is used to mark a skipped step. `None` in either slot wins, so an overlay can switch off an inherited step by number whichever key the base used.

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `task` | `string` | one of task/flow | Task name to execute |
| `flow` | `string` | one of task/flow | Nested flow name to execute |
| `options` | `object` | no | Override options for this step. Values can reference earlier steps; see [Step references](flows.md#step-references) |
| `when` | `string \| boolean` | no | Run the step only when truthy. See [Conditional steps](flows.md#conditional-steps) |
| `ignore_failure` | `boolean` | no | Record a failure and continue |
| `retries` / `retryDelay` / `retryOn` | | no | See [Per-step retry](flows.md#per-step-retry) |
| `checks` | `array` | no | Preflight checks. See [Preflight checks](flows.md#preflight-checks) |

Step numbers are sorted numerically at execution time, so `1, 2, 10` runs in that order (not lexicographic `1, 10, 2`).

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
- [Plan mode](flows.md#plan-mode) marks each deprecated row with `deprecated` and `replaced_by` and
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
