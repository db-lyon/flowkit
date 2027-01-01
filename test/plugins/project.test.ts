import * as fs from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { load } from 'js-yaml'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { readPluginProject, type PluginPin } from '../../src/plugins/project.js'

vi.mock('node:fs', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs')>()
  return { ...actual, linkSync: vi.fn(actual.linkSync) }
})

let root: string
let manifest: string
let lockfile: string
const pin: PluginPin = { name: '@example/check', version: '1.2.3-beta.4', integrity: 'sha256-' + 'a'.repeat(64) }
const second = { ...pin, name: 'other', version: '2.0.0' }
const yaml = (text: string) => fs.writeFileSync(manifest, text)
const lock = (plugins: unknown) => fs.writeFileSync(lockfile, JSON.stringify({ version: 1, plugins }))
const text = () => fs.readFileSync(manifest, 'utf8')
const read = () => readPluginProject(manifest, lockfile)
const clean = () => expect(fs.readdirSync(root).sort()).toEqual(['plugins.json', 'project.yml'])

beforeEach(() => {
  root = fs.mkdtempSync(join(tmpdir(), 'flowkit-plugin-edit-'))
  manifest = join(root, 'project.yml')
  lockfile = join(root, 'plugins.json')
})
afterEach(() => {
  vi.mocked(fs.linkSync).mockReset()
  fs.rmSync(root, { recursive: true, force: true })
})

it('creates a missing project only on an explicit addition', () => {
  expect(read()).toMatchObject({ entries: [], pins: [] })
  read().save([])
  expect(fs.readdirSync(root)).toEqual([])
  read().save([pin, second])
  expect(load(text())).toEqual({ plugins: [{ name: pin.name, version: pin.version }, { name: second.name, version: second.version }] })
  expect(text()).not.toContain('sha256')
  expect(JSON.parse(fs.readFileSync(lockfile, 'utf8'))).toEqual({ version: 1, plugins: [pin, second] })
  expect(read().pins).toEqual([pin, second])
  clean()
})

it('changes only the root list and keeps the BOM, CRLF, comments, folded scalars and unrelated anchors', () => {
  const head = '\uFEFF---\r\n# project\r\nconfig: &cfg\r\n  plugins: [nested]\r\nnotes: |\r\n  plugins: []\r\n'
  const tail = '# another section\r\nother: *cfg\r\n...\r\n'
  yaml(head + 'plugins: # tools\r\n  # keep me\r\n  - name: other # note\r\n    version: 2.0.0\r\n' + tail)
  read().save([second, pin])
  expect(text().startsWith(head + 'plugins: # tools\r\n  # keep me\r\n  - name: other # note\r\n')).toBe(true)
  expect(text().endsWith(tail)).toBe(true)
  expect(text()).not.toMatch(/(?<!\r)\n/)
  read().save([])
  expect(text()).toContain('# note')
  expect(text().endsWith(tail)).toBe(true)
  expect(read()).toMatchObject({ entries: [], pins: [] })
})

it('adds a top-level key before the document end, ignoring lookalikes', () => {
  const prefix = '# plugins: []\nnotes: |\n  plugins: []\nconfig:\n  plugins: [nested]\n'
  yaml(prefix + '... # done\n')
  read().save([pin])
  expect(text().startsWith(prefix)).toBe(true)
  expect(text().endsWith('... # done\n')).toBe(true)
  expect(read().entries).toEqual([{ name: pin.name, version: pin.version }])
})

it.each(['plugins: [] # empty\n', '"plugins": [{name: other, version: 2.0.0}] # items\n',
  "plugins:\n- {name: other, version: 2.0.0}\n", "plugins:\n  - name: other\n    version: 2.0.0"])('updates %j', original => {
  yaml(original)
  read().save([pin])
  expect(read().pins).toEqual([pin])
  if (original.includes('#')) expect(text()).toContain(original.slice(original.indexOf('#')))
})

it('keeps hand-written YAML byte-for-byte when only completing missing pins', () => {
  const source = "plugins:\n  - {name: '@example/check', version: '1.2.3-beta.4'}\n  - name: other\n    version: 2.0.0"
  yaml(source)
  lock([second])
  expect(read().pins).toEqual([second])
  read().save([pin, second])
  expect(text()).toBe(source)
  expect(read().pins).toEqual([pin, second])
})

it.each(['', '# comment', '{ project: { name: project } }', 'project: &defaults\n  other: true\nmore: *defaults\n', '---\n...\n'])('accepts YAML with no plugins %j', source => {
  yaml(source)
  expect(read()).toMatchObject({ entries: [], pins: [] })
})

it.each([
  'plugins: []\nplugins: []',
  'plugins: []\n---\nplugins: []',
  'plugins: null',
  'plugins: {other: 1.0.0}',
  'plugins: [{name: other, version: latest}]',
  'plugins: [{name: other, version: 2.0.0, integrity: unsafe}]',
  'plugins: [{name: other, version: 2.0.0}, {name: other, version: 2.1.0}]',
  'plugins: &list []\ncopy: *list',
  'base: &list []\nplugins: *list',
  'base: &defaults {plugins: []}\n<<: *defaults',
  '{plugins: []}',
])('rejects ambiguous or unsupported declarations %j', source => {
  yaml(source)
  expect(read).toThrow()
  expect(text()).toBe(source)
})

it('rejects unmatched, duplicate, malformed and untrusted pin fields', () => {
  yaml('plugins: [{name: other, version: 2.0.0}]')
  for (const invalid of [[pin], [{ ...second, version: '2.0.1' }], [second, second],
    [{ ...second, integrity: 'sha256-ALIAS' }], [{ ...second, source: 'local' }]]) {
    lock(invalid)
    expect(read).toThrow()
  }
  fs.writeFileSync(lockfile, '{"version":1,"plugins":[],"plugins":[]}')
  expect(read).toThrow()
  fs.writeFileSync(lockfile, 'version: 1\nplugins: []')
  expect(read).toThrow()
  fs.unlinkSync(lockfile)
  expect(() => read().save([pin, pin])).toThrow()
  expect(() => read().save([{ ...pin, name: '../path' }])).toThrow()
})

it('rejects stale writers and concurrent content or creation changes to either file', () => {
  yaml('project: {}\n')
  const stale = read()
  lock([])
  expect(() => stale.save([pin])).toThrow()
  const two = read()
  yaml('project: {}\n# my changes\n')
  expect(() => two.save([pin])).toThrow()
  expect(text()).toContain('# my changes')
  const old = read()
  read().save([pin])
  expect(() => old.save([second])).toThrow()
  expect(read().pins).toEqual([pin])
  clean()
})

it('rejects linked files, relative paths and overlapping edits', () => {
  yaml('project: {}')
  fs.linkSync(manifest, lockfile)
  expect(read).toThrow()
  fs.unlinkSync(lockfile)
  expect(() => readPluginProject('project.yml', lockfile)).toThrow()
  expect(() => readPluginProject(manifest, manifest)).toThrow()
  const old = read()
  fs.mkdirSync(lockfile + '.flowkit-write')
  expect(read).toThrow()
  expect(() => old.save([pin])).toThrow()
  expect(fs.existsSync(manifest + '.flowkit-write')).toBe(false)
  expect(fs.existsSync(lockfile + '.flowkit-write')).toBe(true)
})

it('restores both original files after failure publishing the second file', async () => {
  read().save([pin])
  const before = [text(), fs.readFileSync(lockfile, 'utf8')]
  const actual = await vi.importActual<typeof import('node:fs')>('node:fs')
  vi.mocked(fs.linkSync).mockImplementationOnce(actual.linkSync).mockImplementationOnce(() => { throw new Error('publish failed') })
  expect(() => read().save([second])).toThrow('publish failed')
  expect([text(), fs.readFileSync(lockfile, 'utf8')]).toEqual(before)
  expect(read().pins).toEqual([pin])
  clean()
})

it('keeps comments with unchanged plugins and saves an empty mapping', () => {
  yaml('# starter\n{} # project\n')
  read().save([pin])
  expect(text()).toContain('# starter')
  expect(text()).toContain('# project')
  fs.unlinkSync(lockfile)
  const other = '  - { name: other, version: "2.0.0" } # second'
  yaml("plugins:\n  - name: '@example/check' # first\n    version: 1.2.3-beta.4\n" + other + '\n')
  read().save([second])
  expect(text()).toContain(other)
  expect(text()).toContain('# first')
  expect(read().pins).toEqual([second])
})

it('blocks readers and keeps concurrent hand edits if the first published file changes during the second write', async () => {
  read().save([pin])
  const actual = await vi.importActual<typeof import('node:fs')>('node:fs')
  const concurrent = 'project: concurrent\n'
  vi.mocked(fs.linkSync).mockImplementationOnce(actual.linkSync).mockImplementationOnce((from, to) => {
    expect(read).toThrow()
    actual.linkSync(from, to)
    yaml(concurrent)
  })
  expect(() => read().save([second])).toThrow('Concurrent edits blocked rollback')
  expect(text()).toBe(concurrent)
  expect(read).toThrow()
  expect(fs.readFileSync(join(manifest + '.flowkit-write', 'old'), 'utf8')).toContain(pin.name)
})

it('refuses to add plugins to an uneditable flow mapping without damaging it', () => {
  const document = '{project: {name: untouched}}'
  yaml(document)
  expect(() => read().save([pin])).toThrow()
  expect(text()).toBe(document)
  expect(fs.existsSync(lockfile)).toBe(false)
})
