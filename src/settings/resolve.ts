import { z } from 'zod'

type Rule<T> = {
  schema: z.ZodType<T>
  description: string
  default: T
  sources: readonly string[]
  /** Higher ranks constrain lower ones regardless of layer order. */
  restriction?: (value: T) => number
}

export type Setting<T> = {
  value: T
  source: string
  ignored: string[]
  description: string
}

export function setting<T>(rule: Rule<T>) {
  const parse = (raw: unknown): T => rule.schema.parse(raw)
  const initial = parse(rule.default)
  return {
    sources: rule.sources,
    resolve(values: Map<string, unknown>): Setting<T> {
      let value = initial
      let source = 'default'
      const ignored: string[] = []
      for (const layer of rule.sources) {
        if (!values.has(layer)) continue
        const next = parse(values.get(layer))
        if (rule.restriction && rule.restriction(next) < rule.restriction(value)) {
          ignored.push(layer)
          continue
        }
        if (source !== 'default') ignored.push(source)
        source = layer
        value = next
      }
      return { source, value, ignored, description: rule.description }
    },
  }
}

type Rules = Record<string, ReturnType<typeof setting<unknown>>>
type Resolved<R extends Rules> = { [K in keyof R]: ReturnType<R[K]['resolve']> }

/** The host supplies trusted layer names. A layer may only contribute declared settings. */
export function resolveSettings<R extends Rules>(rules: R, layers: Record<string, unknown>): Resolved<R> {
  const entries = new Map(Object.keys(rules).map(key => [key, new Map<string, unknown>()]))
  for (const [source, raw] of Object.entries(layers)) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('Invalid settings in ' + source)
    for (const [key, value] of Object.entries(raw)) {
      if (!entries.has(key) || !rules[key].sources.includes(source)) throw new Error('Unsupported setting in ' + source)
      entries.get(key)!.set(source, value)
    }
  }
  return Object.fromEntries(Object.entries(rules).map(([key, rule]) => {
    try { return [key, rule.resolve(entries.get(key)!)] }
    catch { throw new Error('Invalid setting ' + key) }
  })) as Resolved<R>
}

/** Null deletes an override. Validate the complete result before saving it. */
export function patchSettings(rules: Rules, source: string, current: Record<string, unknown>, patch: unknown) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw new Error('Invalid settings patch')
  const next = { ...current }
  for (const [key, value] of Object.entries(patch)) {
    if (!Object.hasOwn(rules, key) || !rules[key].sources.includes(source)) throw new Error('Unsupported setting in ' + source)
    if (value === null) delete next[key]
    else next[key] = value
  }
  resolveSettings(rules, { [source]: next })
  return next
}
