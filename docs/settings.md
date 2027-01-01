# Settings and policy

Use `@db-lyon/flowkit/settings` to resolve a choice across several sources and explain which one took effect. The host supplies each source and decides who may edit it.

```ts
import { setting, resolveSettings, patchSettings, SettingsStore } from '@db-lyon/flowkit/settings'
import { z } from 'zod'

const sources = ['user', 'project']
const rules = {
  model: setting({ schema: z.string().min(1), default: 'local', description: 'Model', sources }),
  requests: setting({
    schema: z.int().positive(), default: 100, description: 'Request limit', sources,
    restriction: count => -count,
  }),
}
const store = new SettingsStore(privateDirectory, projectRoot)
const user = store.read('user')
const project = store.read('project')
const next = patchSettings(rules, 'project', project.values, { requests: 5 })
const preview = resolveSettings(rules, { user: user.values, project: next })
store.write('project', project.revision, next)
```

For a preference, the last declared source with a value wins. For a limit, the highest restriction score wins, including the default. Equal scores favor the later source. Each result includes the effective value, its source and the sources it displaced. Unknown keys, invalid values and unauthorized sources fail validation. Pass `null` in a patch to remove a saved override.

Keep the private directory outside the checkout. User settings apply across projects. Project settings belong to the canonical project path. A concurrent write or stale revision raises `SettingsConflictError`. Reload before editing again. Windows inherits directory access controls. Store credentials separately.

Recheck a limit at the operation it governs. For custom task code, pass a `beforeDynamic` function to `TaskRegistry`. Throw to stop resolution before loading the module. The hook also runs on cached lookups. Registered tasks need their own checks before executing scripts or sending data.
