import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { PluginCatalog, PluginRuntime, type PluginInfo } from '../../src/plugins/index.js'
import { resolveRecoveryModel } from '../../src/recovery/model.js'

let base: string
let plugin: string
let catalog: PluginCatalog
function project(name: string) {
  const root = join(base, name)
  mkdirSync(root)
  writeFileSync(join(root, 'test.yml'), 'project: {name: example}\n')
  return new PluginCatalog({
    project: join(root, 'test.yml'), lockfile: join(root, 'test.lock'), storage: join(base, 'cache'),
    manifest: 'test.plugin.yml', api: '1.2.0', permissions: ['services', 'models.register'],
  })
}

const allow = async () => true
beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'flowkit-catalog-'))
  catalog = project('project')
  plugin = join(base, 'package')
  mkdirSync(plugin)
  write('package.json', '{"name":"acme","version":"1.0.0","type":"module"}')
  write('test.plugin.yml', 'name: acme\ndaemon: { api: "^1.1.0", entrypoint: ./main.js, permissions: [services] }')
  write('main.js', 'export function activate(api) { api.context.push("up"); return { dispose() {api.context.push("down")} } }')
})
afterEach(() => rmSync(base, { recursive: true, force: true, maxRetries: 4 }))
function write(file: string, contents: string) { writeFileSync(join(plugin, file), contents) }

it('binds consent to a project and exact contents, preserves the old install after a refusal', async () => {
  const approve = vi.fn(async (_p: PluginInfo) => false)
  await expect(catalog.manage('install', plugin, approve)).rejects.toThrow(/declined/)
  expect(approve.mock.calls[0][0]).toMatchObject({ name: 'acme', permissions: ['daemon', 'services'] })
  expect(await catalog.list()).toEqual([])
  await catalog.manage('install', plugin, allow)
  const old = await catalog.load()
  const other = project('other')
  await expect(other.manage('install', plugin, approve)).rejects.toThrow(/declined/)
  write('main.js', 'throw new Error("must not run on install")')
  await expect(catalog.manage('update', plugin, approve)).rejects.toThrow(/declined/)
  expect(await catalog.load()).toEqual(old)
  const [updated] = await catalog.manage('update', plugin, allow)
  expect(updated.integrity).not.toEqual(old[0].integrity)
  expect(await catalog.list()).toEqual([updated])
  await catalog.manage('uninstall', 'acme', allow)
  expect(await catalog.load()).toEqual([])
  await expect(catalog.manage('install', plugin, approve)).rejects.toThrow(/declined/)
})

it('restores a locked package offline only after local consent', async () => {
  await catalog.manage('install', plugin, allow)
  const other = project('other')
  for (const file of ['test.yml', 'test.lock']) {
    writeFileSync(join(base, 'other', file), readFileSync(join(base, 'project', file)))
  }
  await expect(other.load()).rejects.toThrow(/approve/)
  expect(await other.list()).toMatchObject([{ status: 'untrusted' }])
  await other.manage('install', undefined, allow)
  expect(await other.load()).toEqual(await catalog.load())
})

it('never sends a missing local package to the registry on restore or update', async () => {
  await catalog.manage('install', plugin, allow)
  rmSync(join(base, 'cache', 'packages'), { recursive: true })
  await expect(catalog.manage('install', undefined, allow)).rejects.toThrow(/local directory/)
  await expect(catalog.manage('update', 'acme', allow)).rejects.toThrow(/local plugin directory/)
})

it('activates once per revision, then disposes and unwinds failed activation', async () => {
  const events: string[] = []
  const runtime = new PluginRuntime(() => ({}), () => ({ context: events }))
  await catalog.manage('install', plugin, allow)
  // Vitest limits dynamic imports to its workspace. The installed consumer exercises the package cache.
  const fixture = async (name: string) => (await catalog.load()).map(p => ({ ...p, entrypoint: join(import.meta.dirname, name) }))
  const first = await runtime.refresh(await fixture('fixture.mjs'))
  expect(await runtime.refresh(await fixture('fixture.mjs'))).toBe(first)
  expect(events).toEqual(['up'])
  write('main.js', 'export function activate(api) { api.onDispose(()=>api.context.push("undo")); api.require("models.register") }')
  await catalog.manage('update', plugin, allow)
  await expect(runtime.refresh(await fixture('denied.mjs'))).rejects.toThrow(/models.register/)
  await runtime.close()
  expect(events).toEqual(['up', 'down', 'undo'])
})

it('reads workflows and a local UI without executing an entrypoint', async () => {
  write('test.plugin.yml', 'name: acme\ncontributes: { tasks: tasks.yml, flows: flows.yml, ui: index.html }')
  write('tasks.yml', 'run: { class_path: Log }')
  write('flows.yml', 'build: { steps: { 1: { task: run } } }')
  write('index.html', 'hello')
  expect(await catalog.manage('install', plugin, allow)).toMatchObject([{ permissions: ['ui', 'workflows'], daemon: false }])
  const [installed] = await catalog.load()
  expect(installed.tasks.run.class_path).toBe('Log')
  expect(installed.flows.build.steps?.[1].task).toBe('run')
})

it.each(['api: "^2.0.0", entrypoint: main.js', 'api: "^1.0.0", entrypoint: ../main.js',
  'api: "^1.0.0", entrypoint: main.js, permissions: [unknown]'])('rejects before approval %s', async daemon => {
  write('test.plugin.yml', 'name: acme\ndaemon: { ' + daemon + ' }')
  const approve = vi.fn(allow)
  await expect(catalog.manage('install', plugin, approve)).rejects.toThrow()
  expect(approve).not.toHaveBeenCalled()
})

it('requires explicit plugin model selection and does not inherit unrelated endpoints', () => {
  expect(resolveRecoveryModel({ provider: 'plugin:local', model: 'demo' }, {}, { provider: 'openai-compatible', endpoint: 'https://example.com' }))
    .toEqual({ provider: 'plugin:local', model: 'demo' })
  expect(() => resolveRecoveryModel({ provider: 'plugin:../evil', model: 'demo' }, {}, {})).toThrow()
})

it('restores multiple pinned local directories independently without enabling a partial project', async () => {
  const first = plugin
  await catalog.manage('install', first, allow)
  plugin = join(base, 'second')
  mkdirSync(plugin)
  write('package.json', '{"name":"other","version":"1.0.0"}')
  write('test.plugin.yml', 'name: other\ncontributes: { ui: index.html }')
  write('index.html', '<title>Other</title>')
  await catalog.manage('install', plugin, allow)
  const lock = join(base, 'project', 'test.lock')
  const before = readFileSync(lock, 'utf8')
  rmSync(join(base, 'cache'), { recursive: true })
  await catalog.manage('install', first, allow)
  await expect(catalog.load()).rejects.toThrow(/approve/)
  await catalog.manage('install', plugin, allow)
  expect((await catalog.load()).map(p => p.name)).toEqual(['acme', 'other'])
  expect(readFileSync(lock, 'utf8')).toBe(before)
})
