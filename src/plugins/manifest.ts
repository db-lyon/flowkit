import { realpathSync, statSync } from 'node:fs'
import { isAbsolute, join, relative, sep } from 'node:path'
import { z } from 'zod'
import { loadRawYaml } from '../config/loader.js'
import { FlowDefinitionSchema, TaskDefinitionSchema } from '../config/schema.js'
import type { PluginPin } from './project.js'

const file = z.string().min(1).max(512)
const ids = z.string().regex(/^[a-zA-Z][\w-]{0,99}$/).refine(name => !['constructor','prototype'].includes(name))
const version = /^\^?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/
const manifest = z.strictObject({
  name: z.string().min(1),
  contributes: z.strictObject({ tasks: file.optional(), flows: file.optional(), ui: file.optional() }).optional(),
  daemon: z.strictObject({
    entrypoint: file, api: z.string().regex(version),
    permissions: z.array(z.string().min(1)).default([]),
  }).optional(),
})

export type PluginHost = {
  manifest: string
  api: string
  permissions: readonly string[]
}

function matches(range: string, api: string) {
  if (!version.test(api) || api.startsWith('^')) throw new Error('Invalid plugin host API version.')
  if (!range.startsWith('^')) return range === api
  const [major, minor, patch] = range.slice(1).split('.').map(Number)
  const [a, b, c] = api.split('.').map(Number)
  return major === a && (major > 0 && b > minor || b === minor && (major || minor ? c >= patch : c === patch))
}

function inside(root: string, path: string) {
  if (isAbsolute(path) || /[:\\\0]/.test(path) || path.split('/').includes('..')) throw new Error('Use package-relative plugin paths.')
  const target = realpathSync(join(root, path))
  const rel = relative(realpathSync(root), target)
  if (!rel || rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel) || !statSync(target).isFile()) {
    throw new Error('Plugin file outside its package.')
  }
  return target
}

export function describePlugin(host: PluginHost, directory: string, pin: PluginPin) {
  const yaml = (path: string) => loadRawYaml(inside(directory, path))
  const { name, contributes, daemon } = manifest.parse(yaml(host.manifest))
  if (name !== pin.name) throw new Error(`Plugin name must match package ${pin.name}.`)
  const permissions = new Set(daemon?.permissions)
  if (daemon) {
    if (!matches(daemon.api, host.api)) throw new Error(`${name} requires plugin API ${daemon.api}. This host provides ${host.api}.`)
    for (const key of permissions) if (!host.permissions.includes(key)) throw new Error(`${name} requests unknown permission ${key}.`)
    permissions.add('daemon')
  }
  const tasks = contributes?.tasks ? z.record(ids, TaskDefinitionSchema).parse(yaml(contributes.tasks)) : {}
  const flows = contributes?.flows ? z.record(ids, FlowDefinitionSchema).parse(yaml(contributes.flows)) : {}
  const ui = contributes?.ui && inside(directory, contributes.ui)
  if (ui && !/\.html?$/i.test(ui)) throw new Error('Plugin views require an HTML entry point.')
  if (ui) permissions.add('ui')
  if (Object.keys(tasks).length || Object.keys(flows).length) permissions.add('workflows')
  if (!permissions.size) throw new Error(`${name} contributes nothing.`)
  return { ...pin, directory, tasks, flows, ui, permissions: [...permissions].sort(),
    entrypoint: daemon && inside(directory, daemon.entrypoint) }
}
export type ResolvedPlugin = ReturnType<typeof describePlugin>
