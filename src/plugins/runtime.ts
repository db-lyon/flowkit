import { pathToFileURL } from 'node:url'
import { ExtensionServices, type ExtensionServicesApi } from '../daemon/services.js'
import type { ResolvedPlugin } from './manifest.js'

export type Dispose = () => void | Promise<void>
export interface PluginContext {
  name: string
  directory: string
  services?: ExtensionServicesApi
  onDispose(cleanup: Dispose): void
  require(permission: string): void
}

/** The host serializes refresh with work. Never replace active services mid-call. */
export class PluginRuntime<T extends object> {
  private current?: { key: string; value: T; close: Dispose }

  constructor(private readonly create: () => T, private readonly expose: (state: T, context: PluginContext) => object) {}

  async refresh(plugins: readonly ResolvedPlugin[]): Promise<T> {
    const key = JSON.stringify(plugins.map(p => [p.name, p.integrity, p.permissions]))
    if (this.current?.key === key) return this.current.value
    await this.close()
    const value = this.create()
    const services = new ExtensionServices()
    const cleanup: Dispose[] = []
    const close = async () => {
      const errors = []
      for (const dispose of cleanup.splice(0).reverse()) {
        try { await dispose() } catch (error) { errors.push(error) }
      }
      if (errors.length) throw new AggregateError(errors, 'Plugin cleanup failed.')
    }
    try {
      for (const plugin of plugins) {
        if (!plugin.entrypoint) continue
        const { name, directory, permissions } = plugin
        let active = true
        cleanup.push(() => { active = false; services.revokeOwner(name) })
        const context: PluginContext = {
          name, directory,
          services: permissions.includes('services') ? services.forOwner(name) : undefined,
          onDispose(fn) {
            if (!active || typeof fn !== 'function') throw new Error('Invalid plugin cleanup.')
            cleanup.push(fn)
          },
          require(key) {
            if (!active || !permissions.includes(key)) throw new Error(`${name} lacks permission ${key}.`)
          },
        }
        const module = await import(pathToFileURL(plugin.entrypoint).href)
        const owner = module.activate ? module : module.default
        if (typeof owner?.activate !== 'function') throw new Error(`${name} must export activate(api).`)
        const result = await owner.activate(Object.freeze({ ...context, ...this.expose(value, context) }))
        if (typeof result === 'function') context.onDispose(result)
        else if (result !== undefined) {
          if (typeof result?.dispose !== 'function') throw new Error(`${name} returned an invalid disposer.`)
          context.onDispose(() => result.dispose())
        }
      }
      this.current = { key, value, close }
      return value
    } catch (error) {
      await close()
      throw error
    }
  }

  async close() {
    const prior = this.current
    this.current = undefined
    await prior?.close()
  }
}
