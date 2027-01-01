# @db-lyon/flowkit

Run YAML-defined flows from inside your Node.js app. You write tasks as classes, and flows string them together in layered YAML, so each environment or developer can change a flow without touching the shared file.

Flowkit runs in your process by default. Use a [project daemon](docs/daemon.md) when work must continue after a client disconnects.

```bash
npm install @db-lyon/flowkit   # Node.js 20+
```

## Quick start

```yaml
# pipeline.yml
tasks:
  foo:
    class_path: tasks.Foo   # loads tasks/Foo.ts or tasks/Foo.js
    options:
      mode: a

flows:
  main:
    steps:
      10: { task: foo }
```

```typescript
// tasks/Foo.ts
import { BaseTask, type TaskResult } from '@db-lyon/flowkit';

export default class Foo extends BaseTask<{ mode: string }> {
  get taskName() { return 'foo'; }

  async execute(): Promise<TaskResult> {
    return { success: true, data: { mode: this.options.mode } };
  }
}
```

```typescript
// run.ts
import { loadConfig, EngineConfigSchema, TaskRegistry, FlowRunner } from '@db-lyon/flowkit';

const { config, configDir } = loadConfig({ filename: 'pipeline.yml', schema: EngineConfigSchema, envVar: 'APP_ENV' });
const registry = new TaskRegistry({ baseDir: configDir });
const runner = new FlowRunner({ tasks: config.tasks, flows: config.flows, registry, context: {} });

const result = await runner.run({ flowName: 'main' });
console.log(result.success); // true
```

Node 22.18 and later load `.ts` tasks directly; on older versions, compile them to `.js` first. [Getting started](docs/getting-started.md) walks through it step by step.

## Layering

Steps are numbered, and each YAML layer changes them by number.

```yaml
# pipeline.yml: committed
tasks:
  foo: { class_path: tasks.Foo }
  bar: { class_path: tasks.Bar }
  baz: { class_path: tasks.Baz, options: { mode: a } }

flows:
  main:
    steps:
      10: { task: foo }
      20: { task: bar }
      30: { task: baz }
```

```yaml
# pipeline.staging.yml: added when APP_ENV=staging
tasks:
  qux: { class_path: tasks.Qux }

flows:
  main:
    steps:
      25: { task: qux }              # new step between bar and baz
      30: { options: { mode: b } }   # same step, different option
```

```yaml
# pipeline.local.yml: uncommitted, just for you
flows:
  main:
    steps:
      10: { task: None }             # switch off foo
```

With `APP_ENV=staging` on your machine, `main` runs:

```text
10  foo   off (local)
20  bar
25  qux   (staging)
30  baz   mode: b (staging)
```

Flows can also come from other repositories, pinned by a lockfile. See [Sources](docs/sources.md).

## Scope

Steps run one after another, and a run doesn't survive a restart. For durable or distributed workflows, use a workflow engine; for cached build graphs, use a build system.

## Docs

- [Getting started](docs/getting-started.md): a first project, step by step
- [Configuration](docs/configuration.md): YAML schema, layering, strict validation
- [Flows](docs/flows.md): step references, conditions, retries, hooks, rollback, plan mode
- [Sources](docs/sources.md): flows from other repositories, the lockfile
- [Custom tasks](docs/custom-tasks.md): task classes, composite tasks, [shell commands](docs/custom-tasks.md#built-in-shelltask)
- [AI agents](docs/ai-agents.md): LLM steps and tool-calling agents
- [Plugins](docs/plugins.md) covers project packages, approval and daemon activation
- [Project daemons](docs/daemon.md) covers background runs, reconnecting clients and extension services
- [Recovery](docs/recovery.md) covers diagnosis, patch verification and replaying preflight checks
- [Guards](docs/guards.md): checks before and after your tool's operations
- [API reference](docs/api-reference.md) covers core exports and types.
- [Release notes](docs/releases.md): what changed in each version

## License

MIT. See [LICENSE](LICENSE).
