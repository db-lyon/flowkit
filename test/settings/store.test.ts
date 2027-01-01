import { createHash } from 'node:crypto'
import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { SettingsConflictError, SettingsStore } from '../../src/settings/store.js'

let root: string
let directory: string
let project: string
let store: SettingsStore
let file: string

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'flowkit-settings-'))
  directory = join(root, 'private')
  project = join(root, 'project')
  mkdirSync(project)
  store = new SettingsStore(directory, project)
  file = join(directory, 'user.json')
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

it('shares user settings and keys project settings by the canonical project directory', () => {
  const user = store.read('user')
  const local = store.read('project')
  expect(user.values).toEqual({})
  expect(existsSync(directory)).toBe(false)
  const saved = store.write('user', user.revision, { enabled: false, list: [1, null, { a: 'b' }] })
  const settings = store.write('project', local.revision, { enabled: true })
  const alias = join(root, 'alias')
  symlinkSync(project, alias, 'junction')
  expect(new SettingsStore(directory, alias).read('project')).toEqual(settings)
  const other = join(root, 'other')
  mkdirSync(other)
  const second = new SettingsStore(directory, other)
  expect(second.read('user')).toEqual(saved)
  expect(second.read('project').values).toEqual({})
  const canonical = realpathSync.native(project)
  const hash = createHash('sha256').update(process.platform === 'win32' ? canonical.toLowerCase() : canonical).digest('hex')
  expect(readdirSync(join(directory, 'projects'))).toEqual([hash + '.json'])
  expect(readdirSync(project)).toEqual([])
})

it('serializes writers and rejects stale or wrong-scope revisions without overwriting', () => {
  const other = new SettingsStore(directory, project)
  const initial = other.read('user')
  const saved = store.write('user', initial.revision, { a: 1 })
  expect(() => other.write('user', initial.revision, {})).toThrow(SettingsConflictError)
  expect(() => other.write('user', store.read('project').revision, {})).toThrow(SettingsConflictError)
  expect(readdirSync(directory)).toEqual(['user.json'])
  mkdirSync(file + '.lock')
  expect(() => other.write('user', saved.revision, {})).toThrow(SettingsConflictError)
  expect(existsSync(file + '.lock')).toBe(true)
  expect(other.read('user')).toEqual(saved)
  rmSync(file + '.lock', { recursive: true })
  const next = other.write('user', saved.revision, { b: 2 })
  expect(store.read('user')).toEqual(next)
  expect(next.values).toEqual({ b: 2 })
})

it('preserves malformed state and releases the lock on failure', () => {
  const { revision } = store.read('user')
  mkdirSync(directory, { mode: 0o700 })
  for (const invalid of ['', 'broken', 'null', '[]', '"text"', '{"count":1e999}', Buffer.from([0xff])]) {
    writeFileSync(file, invalid, { mode: 0o600 })
    expect(() => store.read('user')).toThrow()
    expect(() => store.write('user', revision, {})).toThrow()
    expect(readFileSync(file)).toEqual(Buffer.from(invalid))
    expect(readdirSync(directory)).toEqual(['user.json'])
  }
})

it('rejects invalid values before JSON can silently discard or coerce them', () => {
  const { revision } = store.read('user')
  const cycle: Record<string, unknown> = {}
  cycle.self = cycle
  for (const invalid of [null, [], cycle, { a: NaN }, { a: undefined }, { a: new Date() }, { a: 1n }, { a: Array(1) }]) {
    expect(() => store.write('user', revision, invalid as Record<string, unknown>)).toThrow(/JSON object/)
  }
  expect(() => store.read('other' as 'user')).toThrow(/scope/)
  expect(existsSync(directory)).toBe(false)
})

it('keeps settings out of the checkout even through a linked ancestor', () => {
  expect(() => new SettingsStore(join(project, 'private'), project)).toThrow(/outside/)
  const alias = join(root, 'linked')
  symlinkSync(project, alias, 'junction')
  expect(() => new SettingsStore(join(alias, 'private'), project)).toThrow(/outside/)
  const { revision } = store.read('project')
  mkdirSync(directory, { mode: 0o700 })
  symlinkSync(project, join(directory, 'projects'), 'junction')
  expect(() => store.write('project', revision, {})).toThrow(/outside/)
  expect(readdirSync(project)).toEqual([])
})

it('rejects linked state files', () => {
  const { revision } = store.read('user')
  mkdirSync(directory, { mode: 0o700 })
  const external = join(root, 'external')
  writeFileSync(external, '{}', { mode: 0o600 })
  linkSync(external, file)
  expect(() => store.read('user')).toThrow(/links/)
  expect(() => store.write('user', revision, {})).toThrow(/links/)
})

it.skipIf(process.platform === 'win32')('creates private state and refuses exposed files or directories', () => {
  store.write('user', store.read('user').revision, {})
  expect(statSync(directory).mode & 0o777).toBe(0o700)
  expect(statSync(file).mode & 0o777).toBe(0o600)
  chmodSync(file, 0o644)
  expect(() => store.read('user')).toThrow(/private/)
  chmodSync(file, 0o600)
  chmodSync(directory, 0o755)
  expect(() => store.read('user')).toThrow(/private/)
})
