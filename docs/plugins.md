# Project plugins

Use `@db-lyon/flowkit/plugins` to install workflow definitions, a local HTML page or a module that runs in the daemon. A package can supply any combination. The host names the manifest, declares the supported API version and defines the permissions.

## Install a package

```ts
import { PluginCatalog, PluginRuntime } from '@db-lyon/flowkit/plugins'
import { homedir } from 'node:os'
import { join } from 'node:path'

const catalog = new PluginCatalog({
  project: join(process.cwd(), 'example.yml'),
  lockfile: join(process.cwd(), 'example-plugins.lock'),
  storage: join(homedir(), '.example', 'plugins'),
  manifest: 'example.plugin.yml',
  api: '1.0.0',
  permissions: ['services']
})
```

Call `catalog.manage('install', './my-plugin', approve)` with a local directory or npm package specifier. The async `approve` callback receives the package name, version, integrity digest and permissions. Return true only after reviewing the package. Use `update` with a package specifier, `uninstall` with a package name or `install` without a specifier to restore the project.

Commit the project's `plugins:` list and lockfile. Approval belongs to the local account, project path, API version and installed contents. A different checkout requires approval. The cache includes dependencies. If a fresh npm resolution differs from a lockfile pin, restore the original package tree or review an update. For local packages, the lockfile records the origin as local. Supply the folder again on another machine. Flowkit never looks up a locked local package on npm.

Registry packages require npm with source restrictions for Git, directories, files and remote URLs. Installation skips lifecycle scripts. A local package without dependencies works without npm.

## Activate a package

A package named `example-tools` can ship this `example.plugin.yml` alongside its `package.json`.

```yaml
name: example-tools
contributes:
  tasks: tasks.yml
  flows: flows.yml
  ui: index.html
daemon:
  entrypoint: main.mjs
  api: "^1.0.0"
  permissions: [services]
```

Each workflow file maps names directly to task or flow definitions. Paths are relative to the package. The API version must be an exact three-part version or a caret range. The host decides how to expose the definitions and HTML page.

```js
export function activate(api) {
  const remove = api.services.provide('example.tools', { count: 0 })
  api.onDispose(remove)
}
```

**Only activate trusted code.** A module runs in the host process with the account's privileges. Permission checks govern the host API. They cannot restrict direct access to Node.js, files or environment variables.

```ts
const runtime = new PluginRuntime(() => ({}), () => ({}))
try {
  const plugins = await catalog.load()
  await runtime.refresh(plugins)
  // Run the project's work here.
} finally {
  await runtime.close()
}
```

Keep one runtime per project. Serialize refresh with execution and call it before each run. Unchanged packages stay active. A changed set disposes the old registrations in reverse order before activation. If activation fails, Flowkit runs the registered cleanup functions and revokes services. Register cleanup as soon as each resource opens.

The second constructor argument receives the new state and plugin context. Return the host API to expose. Call `context.require(permission)` in each privileged method. `context.services` is available only to packages declaring `services`.
