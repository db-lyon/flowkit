import { createHash, randomUUID } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, sep } from 'node:path'
import { installPlugin, parsePluginSpec, resolvePlugin, restorePlugin } from './install.js'
import { describePlugin, type PluginHost, type ResolvedPlugin } from './manifest.js'
import { readPluginProject, type PluginPin } from './project.js'

export type PluginInfo = PluginPin & {
  permissions: string[]
  daemon: boolean
  status: 'ready' | 'untrusted' | 'missing' | 'changed'
}
export type Approval = (plugin: PluginInfo) => Promise<boolean>

type Config = PluginHost & {
  project: string
  lockfile: string
  storage: string
  validate?: (plugins: readonly ResolvedPlugin[]) => void
}
function pin({ name, version, integrity, local }: PluginPin): PluginPin { return { name, version, integrity, ...local && { local } } }
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const info = (p: ResolvedPlugin, trusted: boolean): PluginInfo => ({
  ...pin(p), daemon: !!p.entrypoint, permissions: [...p.permissions], status: trusted ? 'ready' : 'untrusted',
})

/** Trust is local to an account, a canonical project and the exact installed bytes. */
export class PluginCatalog {
  private readonly root: string
  private readonly cache: string
  constructor(private readonly config: Config) {
    this.root = realpathSync(dirname(config.project))
    this.cache = join(config.storage, 'packages')
  }
  private project() { return readPluginProject(this.config.project, this.config.lockfile) }

  private receipt(p: PluginPin) {
    const base = this.config.storage
    const directory = join(base, 'trust', hash([this.root, this.config.manifest, this.config.api]))
    for (const folder of [base, join(base, 'trust'), directory]) {
      if (!existsSync(folder)) continue
      const stat = lstatSync(folder)
      const path = relative(this.root, realpathSync(folder))
      if (!stat.isDirectory() || (!isAbsolute(path) && path !== '..' && !path.startsWith('..' + sep)) ||
        process.getuid && (stat.uid !== process.getuid() || stat.mode & 0o022)) {
        throw new Error('Keep plugin storage private and outside the project.')
      }
    }
    return join(directory, hash(pin(p)))
  }

  private trusted(p: PluginPin) {
    const file = this.receipt(p)
    if (!existsSync(file)) return false
    const stat = lstatSync(file)
    return stat.isFile() && stat.nlink === 1 && stat.size < 4096 &&
      (!process.getuid || stat.uid === process.getuid() && !(stat.mode & 0o022)) &&
      readFileSync(file, 'utf8') === hash([this.root, pin(p)])
  }

  private approve(p: PluginPin) {
    const file = this.receipt(p)
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
    this.receipt(p)
    const temp = file + '.' + randomUUID()
    writeFileSync(temp, hash([this.root, pin(p)]), { flag: 'wx', mode: 0o600 })
    renameSync(temp, file)
  }

  async list(): Promise<PluginInfo[]> {
    const { entries, pins } = this.project()
    return Promise.all(entries.map(async entry => {
      const saved = pins.find(p => p.name === entry.name)
      const missing: PluginInfo = { ...entry, integrity: saved?.integrity ?? '', daemon: false, permissions: [], status: 'missing' }
      if (!saved) return missing
      try {
        const path = await resolvePlugin(this.cache, saved)
        return info(describePlugin(this.config, path, saved), this.trusted(saved))
      } catch (error) {
        return { ...missing, status: (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'changed' }
      }
    }))
  }

  async load(): Promise<ResolvedPlugin[]> {
    const { entries, pins } = this.project()
    const plugins = await Promise.all(entries.map(async entry => {
      const saved = pins.find(p => p.name === entry.name)
      if (!saved || !this.trusted(saved)) throw new Error(`Install and approve ${entry.name}@${entry.version} on this machine.`)
      return describePlugin(this.config, await resolvePlugin(this.cache, saved), saved)
    }))
    this.config.validate?.(plugins)
    return plugins
  }

  async manage(operation: 'install' | 'update' | 'uninstall', spec: string | undefined, approve: Approval): Promise<PluginInfo[]> {
    const { entries, pins, save } = this.project()
    const storage = relative(this.root, this.config.storage)
    if (!isAbsolute(storage) && storage !== '..' && !storage.startsWith('..' + sep)) {
      throw new Error('Keep plugin storage outside the project.')
    }
    if (operation === 'uninstall') {
      const existing = (await this.list()).find(p => p.name === spec)
      if (!existing) throw new Error('Choose a plugin listed in this project.')
      const remaining = pins.filter(p => p.name !== spec)
      if (remaining.length !== entries.length - 1) throw new Error('Restore missing pins first.')
      save(remaining)
      if (existing.integrity) rmSync(this.receipt(existing), { force: true })
      return [existing]
    }
    if (operation === 'update' && !spec) throw new Error('Choose a plugin to update.')
    let restoring = false
    const selected = new Set<string>()
    const next = new Map(pins.map(p => [p.name, pin(p)]))
    if (spec) {
      const target = parsePluginSpec(spec)
      if (target.name && next.get(target.name)?.local) throw new Error('Supply the local plugin directory.')
      const installed = await installPlugin(this.cache, spec)
      const existing = entries.find(p => p.name === installed.name)
      if (operation === 'update' && !existing) throw new Error(`${installed.name} is not installed.`)
      if (operation === 'install' && existing && (existing.version !== installed.version ||
        next.has(installed.name) && next.get(installed.name)?.integrity !== installed.integrity)) {
        throw new Error(`Use update to change the installed version of ${installed.name}.`)
      }
      const prior = next.get(installed.name)
      restoring = operation === 'install' && prior?.integrity === installed.integrity && !!prior.local === !!target.path
      next.set(installed.name, pin({ ...installed, ...target.path && { local: true } }))
      selected.add(installed.name)
    }
    for (const entry of entries) {
      if (!next.has(entry.name)) {
        if (spec) throw new Error('Restore missing pins before changing another plugin.')
        next.set(entry.name, pin(await installPlugin(this.cache, entry.name + '@' + entry.version)))
      }
      if (!spec) selected.add(entry.name)
    }
    const ordered = [...entries.map(entry => next.get(entry.name)!), ...[...next.values()].filter(p => !entries.some(e => e.name === p.name))]
    const plugins: ResolvedPlugin[] = []
    for (const p of ordered) {
      // A new checkout may need several local directories. Defer only missing
      // siblings of an unchanged pin. load() still requires the complete set.
      const dir = !spec && !p.local ? await restorePlugin(this.cache, p) : await resolvePlugin(this.cache, p).catch(error => {
        if (restoring && !selected.has(p.name) && error.code === 'ENOENT') return undefined
        if (p.local && error.code === 'ENOENT') throw new Error(`Supply the local directory for ${p.name}.`)
        throw error
      })
      if (!dir) continue
      plugins.push(describePlugin(this.config, dir, p))
    }
    this.config.validate?.(plugins)
    const affected = plugins.filter(p => selected.has(p.name))
    const pending = affected.filter(p => !this.trusted(p))
    for (const p of pending) {
      if (!await approve(info(p, false))) throw new Error(`Approval declined for ${p.name}.`)
    }
    for (const p of pending) await resolvePlugin(this.cache, p)
    const added: PluginPin[] = []
    try {
      for (const p of pending) { this.approve(p); added.push(p) }
      if ((spec && !restoring) || pins.length !== entries.length) save(ordered)
    } catch (error) {
      for (const p of added) rmSync(this.receipt(p), { force: true })
      throw error
    }
    for (const old of pins) if (next.get(old.name)?.integrity !== old.integrity || next.get(old.name)?.local !== old.local) rmSync(this.receipt(old), { force: true })
    return affected.map(p => info(p, true))
  }
}
