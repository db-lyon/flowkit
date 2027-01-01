import { createHash } from 'node:crypto'
import { lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, rmdirSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'

export type SettingsScope = 'user' | 'project'
export interface SettingsSnapshot {
  revision: string
  values: Record<string, unknown>
}

export class SettingsConflictError extends Error {
  override name = 'SettingsConflictError'
}

function digest(text: string): string {
  return createHash('sha256').update(text).digest('hex')
}

// Resolve existing ancestors before creating anything, including through junctions.
function canonicalDirectory(directory: string): string {
  const missing: string[] = []
  let current = directory
  while (!lstatSync(current, { throwIfNoEntry: false })) {
    if (dirname(current) === current) throw new Error('Cannot resolve the settings directory.')
    missing.unshift(basename(current))
    current = dirname(current)
  }
  return join(realpathSync.native(current), ...missing)
}

function requirePrivate(path: string, directory: boolean): boolean {
  const stat = lstatSync(path, { throwIfNoEntry: false })
  if (!stat) return false
  if (directory ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1)
    throw new Error('Settings require regular files and directories without links.')
  if (process.getuid && (stat.uid !== process.getuid() || (stat.mode & 0o077)))
    throw new Error('Settings must be private and owned by the current user.')
  return true
}

// JSON.stringify silently drops undefined, changes non-finite numbers and calls toJSON.
function validJson(value: unknown, ancestors: Set<object>): boolean {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return true
  if (typeof value !== 'object') return Number.isFinite(value)
  if (ancestors.has(value)) return false
  const array = Array.isArray(value)
  const prototype = Object.getPrototypeOf(value)
  if (array ? prototype !== Array.prototype : prototype !== Object.prototype && prototype !== null) return false
  const keys = Reflect.ownKeys(value)
  if (array && keys.length !== value.length + 1) return false
  ancestors.add(value)
  const valid = keys.every((key, index) => {
    if (array && key === 'length') return true
    if (typeof key !== 'string' || (array && key !== String(index))) return false
    const descriptor = Object.getOwnPropertyDescriptor(value, key)
    return descriptor?.enumerable && 'value' in descriptor && validJson(descriptor.value, ancestors)
  })
  ancestors.delete(value)
  return valid
}

function assertValues(value: unknown): asserts value is SettingsSnapshot['values'] {
  if (!value || typeof value !== 'object' || Array.isArray(value) || !validJson(value, new Set()))
    throw new Error('Settings must be a JSON object.')
}

export class SettingsStore {
  private readonly root: string
  private readonly directory: string
  private readonly key: string

  constructor(directory: string, project: string) {
    this.root = realpathSync.native(project)
    if (!statSync(this.root).isDirectory()) throw new Error('Expected a project directory.')
    this.key = digest(process.platform === 'win32' ? this.root.toLowerCase() : this.root)
    this.directory = resolve(directory)
    this.checkLocation(this.directory)
  }

  private checkLocation(directory: string): void {
    const path = relative(this.root, canonicalDirectory(directory))
    if (!isAbsolute(path) && path !== '..' && !path.startsWith('..' + sep))
      throw new Error('Keep settings outside the project directory.')
  }

  private file(scope: SettingsScope, create: boolean): string {
    if (scope !== 'user' && scope !== 'project') throw new Error('Unknown settings scope.')
    const folders = [this.directory]
    if (scope === 'project') folders.push(join(this.directory, 'projects'))
    for (const folder of folders) {
      this.checkLocation(folder)
      if (create) mkdirSync(folder, { recursive: true, mode: 0o700 })
      requirePrivate(folder, true)
    }
    return join(folders.at(-1)!, scope === 'user' ? 'user.json' : this.key + '.json')
  }

  read(scope: SettingsScope): SettingsSnapshot {
    const file = this.file(scope, false)
    const text = requirePrivate(file, false)
      ? new TextDecoder('utf-8', { fatal: true }).decode(readFileSync(file))
      : undefined
    let values: unknown
    try { values = text === undefined ? {} : JSON.parse(text) }
    catch { throw new Error('Malformed settings JSON.') }
    assertValues(values)
    return { revision: digest(file + '\0' + (text ?? '')), values }
  }

  write(scope: SettingsScope, revision: string, values: Record<string, unknown>): SettingsSnapshot {
    assertValues(values)
    const file = this.file(scope, true)
    const lock = file + '.lock'
    try { mkdirSync(lock, { mode: 0o700 }) }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      throw new SettingsConflictError('Settings are locked. Check for another writer before retrying.')
    }
    const temp = join(lock, 'pending.json')
    try {
      if (this.read(scope).revision !== revision)
        throw new SettingsConflictError('Settings changed. Read them again before saving.')
      writeFileSync(temp, JSON.stringify(values, null, 2) + '\n', { flag: 'wx', mode: 0o600 })
      renameSync(temp, file)
      return this.read(scope)
    } finally {
      rmSync(temp, { force: true })
      rmdirSync(lock)
    }
  }
}
