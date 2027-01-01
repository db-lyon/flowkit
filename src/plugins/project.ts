import * as fs from 'node:fs'
import { isAbsolute, join, resolve } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { dump, load, JSON_SCHEMA } from 'js-yaml'
import { z } from 'zod'
import { packageName, packageVersion } from './install-npm.js'

const entry = z.strictObject({
  name: z.string().refine(packageName),
  version: z.string().max(256).regex(packageVersion),
})
const pin = entry.extend({ local: z.literal(true).optional(), integrity: z.string().regex(/^sha256-[a-f0-9]{64}$/) })
export type PluginPin = z.infer<typeof pin>
type Entry = z.infer<typeof entry>
type Span = { start: number; end: number; kind: string; value: unknown }

function unique<T extends Entry>(entries: T[]) {
  if (new Set(entries.map(item => item.name)).size !== entries.length) throw new Error('List each plugin only once.')
  return entries
}

function lockPins(text: string | undefined) {
  if (text === undefined) return []
  try {
    const data = JSON.parse(text)
    // JSON.parse silently accepts duplicate keys. Require an unambiguous JSON object.
    load(text, { schema: JSON_SCHEMA })
    return unique(z.strictObject({ version: z.literal(1), plugins: z.array(pin) }).parse(data).plugins)
  } catch {
    throw new Error('Invalid plugin lockfile. Check the package names, versions and integrity values.')
  }
}

const uneditable = () => new Error('Use one top-level plugins list with explicit name and version fields, without anchors or aliases.')

/** Locate the actual root mapping nodes, never a line in a literal, comment or nested mapping. */
function inspect(source: string) {
  const nodes: Span[] = []
  let depth = 0
  let start = 0
  let parsed: unknown
  try {
    parsed = load(source, {
      listener(event, state) {
        if (event === 'open') {
          if (++depth === 2) start = state.position
        } else if (depth-- === 2) {
          nodes.push({ start, end: Math.min(source.length, state.position), kind: state.kind, value: state.result })
        }
      },
    })
  } catch {
    throw new Error('Invalid project YAML. Check for duplicate keys and multiple documents.')
  }
  const object = parsed as Record<string, unknown> | undefined
  if (!object || !Object.hasOwn(object, 'plugins')) {
    // A YAML file without plugins is also used by commands that never edit it.
    const emptyMap = nodes.length === 1 && nodes[0].kind === 'mapping'
      && /^\{[ \t]*\}$/.test(source.slice(nodes[0].start, nodes[0].end)) ? nodes[0] : undefined
    return { parsed, entries: [] as Entry[], emptyMap }
  }
  const index = nodes.findIndex((node, i) => i % 2 === 0 && node.value === 'plugins')
  const key = nodes[index]
  const value = nodes[index + 1]
  if (!key || value?.kind !== 'sequence' || nodes.some((n, i) => i % 2 === 0 && n.value === '<<')) throw uneditable()
  const prefix = source.slice(source.lastIndexOf('\n', key.start - 1) + 1, value.start)
  const raw = source.slice(value.start, value.end)
  const code = raw.replace(/#[^\r\n]*/g, '')
  if (!/^(?:plugins|'plugins'|"plugins")[ \t]*:$/.test(prefix)
      || /[&*!|>\\?]/.test(code) || (code.trimStart().startsWith('[') && /[\r\n]/.test(code.trim()))) throw uneditable()
  const result = z.array(entry).safeParse(object.plugins)
  if (!result.success) throw uneditable()
  return { parsed, entries: unique(result.data), value, raw }
}

function edit(source: string, current: ReturnType<typeof inspect>, entries: Entry[]) {
  if (isDeepStrictEqual(entries, current.entries)) return source
  const newline = source.includes('\r\n') ? '\r\n' : '\n'
  const render = (list: Entry[], inline = false) =>
    dump(list, { flowLevel: inline ? 0 : -1, lineWidth: -1, noRefs: true }).trimEnd()
  const { value, raw, parsed } = current
  let updated: string
  if (value && raw !== undefined) {
    let body: string
    const lines = raw.split(/\r?\n/)
    const comment = (line: string) => /^\s*(?:#|$)/.test(line)
    const first = lines.findIndex(line => !comment(line))
    if (first === -1) throw uneditable()
    if (lines[first].trimStart().startsWith('[')) {
      lines[first] = lines[first].replace(/\[.*\]/, () => render(entries, true))
      body = lines.join(newline)
    } else {
      const starts = lines.flatMap((line, i) => /^ *-(?:\s|$)/.test(line) ? [i] : [])
      if (first < 1 || first !== starts[0] || starts.length !== current.entries.length) throw uneditable()
      const indent = lines[first].match(/^ */)![0]
      let end = lines.length
      while (end > first && comment(lines[end - 1])) end--
      const kept = lines.slice(0, first)
      if (!entries.length) kept[0] = ' []' + kept[0]
      const original = new Map(current.entries.map((item, i) => [item.name, {
        version: item.version, lines: lines.slice(starts[i], starts[i + 1] ?? end),
      }]))
      for (const item of entries) {
        const old = original.get(item.name)
        if (old?.version === item.version) {
          kept.push(...old.lines)
        } else {
          const fresh = render([item]).split('\n').map(line => indent + line)
          for (const line of old?.lines ?? []) {
            if (comment(line)) kept.push(line)
            else if (fresh.length) kept.push(fresh.shift()! + (line.match(/[ \t]+#.*$/)?.[0] ?? ''))
            else if (line.includes('#')) kept.push(indent + line.slice(line.indexOf('#')))
          }
          kept.push(...fresh)
        }
        original.delete(item.name)
      }
      // Keep orphaned comments when a plugin is removed, without attaching
      // them to a different plugin's version or name.
      for (const old of original.values()) {
        for (const line of old.lines) {
          if (comment(line)) kept.push(line)
          else if (line.includes('#')) kept.push(indent + line.slice(line.indexOf('#')))
        }
      }
      body = [...kept, ...lines.slice(end)].join(newline)
    }
    updated = source.slice(0, value.start) + body + source.slice(value.end)
  } else if (current.emptyMap) {
    updated = source.slice(0, current.emptyMap.start) + 'plugins: ' + render(entries, true) + source.slice(current.emptyMap.end)
  } else {
    const end = source.search(/^\.\.\.(?=\s|$)/m)
    const before = end < 0 ? source : source.slice(0, end)
    const suffix = source.slice(before.length)
    const block = render(entries).split('\n').map(line => '  ' + line).join(newline)
    updated = before + (before && !before.endsWith('\n') ? newline : '') + 'plugins:' + newline + block + newline + suffix
  }
  // Do not accept any splice that changes the meaning of the rest of the document.
  const expected = { ...(parsed as object), plugins: entries }
  if (!isDeepStrictEqual(inspect(updated).parsed, expected)) throw uneditable()
  return updated
}

const changed = () => new Error('The project or plugin lockfile changed. Read both files again before saving.')
const marker = (file: string) => file + '.flowkit-write'

function snapshot(file: string) {
  const info = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false })
  if (!info) return undefined
  if (!info.isFile() || info.nlink !== 1n) throw new Error('Use regular, unlinked project and lock files.')
  const bytes = fs.readFileSync(file)
  const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
  return { text, dev: info.dev, ino: info.ino, mtime: info.mtimeNs, mode: Number(info.mode & 0o777n) }
}

type Snapshot = ReturnType<typeof snapshot>
type Change = { file: string; original: Snapshot; text: string }

function verify(file: string, expected: Snapshot) {
  if (!isDeepStrictEqual(snapshot(file), expected)) throw changed()
}

function unlocked(files: string[]) {
  if (files.some(file => fs.lstatSync(marker(file), { throwIfNoEntry: false }))) throw changed()
}

/** Readers reject in-progress pairs. Exclusive publication never overwrites a concurrent replacement. */
function commit(changes: Change[]) {
  const locked: string[] = []
  const undo: (() => void)[] = []
  let recoverable = true
  try {
    for (const { file } of changes) {
      fs.mkdirSync(marker(file), { mode: 0o700 })
      locked.push(marker(file))
    }
    const expected = new Map(changes.map(change => [change.file, change.original]))
    const writes = changes.filter(change => change.text !== change.original?.text)
    for (const { file, original } of changes) verify(file, original)
    for (const { file, original, text } of writes) {
      const temp = join(marker(file), 'new')
      fs.writeFileSync(temp, text, { flag: 'wx', mode: original?.mode ?? 0o600, flush: true })
      if (original) fs.chmodSync(temp, original.mode)
    }
    for (const { file, original } of writes) {
      const backup = join(marker(file), 'old')
      const temp = join(marker(file), 'new')
      const next = snapshot(temp)
      if (original) {
        fs.renameSync(file, backup)
        undo.push(() => fs.linkSync(backup, file))
        verify(backup, original)
      }
      fs.linkSync(temp, file)
      undo.push(() => {
        fs.rmSync(temp, { force: true })
        verify(file, next)
        fs.unlinkSync(file)
      })
      fs.unlinkSync(temp)
      expected.set(file, next)
    }
    for (const [file, state] of expected) verify(file, state)
  } catch (error) {
    for (const rollback of undo.reverse()) {
      try { rollback() } catch { recoverable = false }
    }
    if (!recoverable) throw new Error('Concurrent edits blocked rollback. Inspect the .flowkit-write directories before retrying.')
    throw error
  } finally {
    if (recoverable) {
      for (const directory of locked) {
        for (const name of ['new', 'old']) fs.rmSync(join(directory, name), { force: true })
        fs.rmdirSync(directory)
      }
    }
  }
}

/** Read the project and its separate integrity pins as one optimistic edit. */
export function readPluginProject(manifest: string, lockfile: string) {
  if (!isAbsolute(manifest) || !isAbsolute(lockfile)) throw new Error('Use absolute project and lockfile paths.')
  const files = [resolve(manifest), resolve(lockfile)]
  if (new Set(files.map(file => process.platform === 'win32' ? file.toLowerCase() : file)).size !== 2) throw changed()
  unlocked(files)
  const project = snapshot(files[0])
  const lock = snapshot(files[1])
  verify(files[0], project)
  verify(files[1], lock)
  unlocked(files)
  const text = project?.text ?? ''
  const bom = text.startsWith('\uFEFF') ? '\uFEFF' : ''
  const source = text.slice(bom.length)
  const current = inspect(source)
  const entries = current.entries
  const pins = lockPins(lock?.text)
  const versions = new Map(entries.map(item => [item.name, item.version]))
  if (pins.some(item => versions.get(item.name) !== item.version)) throw new Error('The plugin lockfile does not match the project.')
  return {
    entries: structuredClone(entries), pins,
    save(values: PluginPin[]): void {
      const plugins = unique(z.array(pin).parse(values))
      const updated = edit(source, current, plugins.map(({ name, version }) => ({ name, version })))
      if (!project && !lock && !plugins.length) {
        unlocked(files)
        for (const file of files) verify(file, undefined)
        return
      }
      commit([
        { file: files[0], original: project, text: bom + updated },
        { file: files[1], original: lock, text: JSON.stringify({ version: 1, plugins }, null, 2) + '\n' },
      ])
    },
  }
}
