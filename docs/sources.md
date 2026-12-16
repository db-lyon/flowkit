# Sources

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

## Loading sources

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

## The lockfile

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

## Names and addresses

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
`bash <file>` through [`ShellTask`](custom-tasks.md#built-in-shelltask) with its working directory set to the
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

## Overrides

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

## Files and `${path...}`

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

## Local overrides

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

## Host profile and host sources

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

## Importing flowkit from source code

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

## Agent tool names

Agent tool names must match `^[a-zA-Z0-9_-]{1,64}$`, and identities contain
`:`. Any other name is shown to the model in a safe form with an 8-hex hash
suffix, such as `level.place_actor` as `level_place_actor_<hash>`. Valid names
are unchanged, and calls map back to the real name.
