import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { installPlugin, resolvePlugin, restorePlugin } from '../../src/plugins/install.js'
import * as npm from '../../src/plugins/install-npm.js'

let root: string
let cache: string
let source: string
const plugin = { name: '@local/example', version: '1.2.3', scripts: { postinstall: 'exit 1' } }

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'flowkit-plugins-'))
  cache = join(root, 'cache')
  source = join(root, 'plugin')
  await mkdir(source)
  await writeFile(join(source, 'package.json'), JSON.stringify(plugin))
  await writeFile(join(source, 'main.js'), 'export default 42')
})
afterEach(async () => {
  vi.restoreAllMocks()
  await rm(root, { recursive: true, force: true })
})

it('snapshots local folders without npm, keeps old pins and handles concurrent installs', async () => {
  const first = await installPlugin(cache, source)
  expect(first).toMatchObject({ name: plugin.name, version: plugin.version })
  expect(first.integrity).toMatch(/^sha256-[a-f0-9]{64}$/)
  await writeFile(join(source, 'main.js'), 'export default 43')
  const [second, same] = await Promise.all([installPlugin(cache, source), installPlugin(cache, 'file:' + source)])
  expect(same).toEqual(second)
  expect(second.integrity).not.toEqual(first.integrity)
  expect(await readFile(join(await restorePlugin(cache, first), 'main.js'), 'utf8')).toBe('export default 42')
  expect(await readdir(cache)).toHaveLength(2)
})

it('never replaces a corrupt snapshot or accepts a different identity', async () => {
  const first = await installPlugin(cache, source)
  await expect(resolvePlugin(cache, { ...first, version: '1.2.4' })).rejects.toThrow(/identity/)
  await expect(resolvePlugin(cache, { ...first, integrity: '../plugin' })).rejects.toThrow(/pin/)
  await writeFile(join(first.directory, 'main.js'), 'changed')
  await expect(restorePlugin(cache, first)).rejects.toThrow(/integrity/)
  await expect(installPlugin(cache, source)).rejects.toThrow(/integrity/)
})

it('rejects links during installation and resolution', async () => {
  const first = await installPlugin(cache, source)
  await symlink(source, join(first.directory, 'link'), 'junction')
  await expect(resolvePlugin(cache, first)).rejects.toThrow(/links/)
  await symlink(first.directory, join(source, 'link'), 'junction')
  await expect(installPlugin(cache, source)).rejects.toThrow(/links/)
})

it('refuses command flags, remote URLs, git specs and local dependency paths before npm starts', async () => {
  for (const input of ['--global', 'https://example.org/archive', 'a/b', 'a@git+ssh://host/repo', 'a@file:../p', '@org/../p']) {
    await expect(installPlugin(cache, input)).rejects.toThrow(/specification/)
  }
  await writeFile(join(source, 'package.json'), JSON.stringify({ ...plugin, dependencies: { test: 'file:../bad' } }))
  await expect(installPlugin(cache, source)).rejects.toThrow(/registry dependencies/)
  expect(await readdir(cache)).toEqual([])
})

/** A one-file npm tarball for the loopback registry. */
function tarball(manifest: object) {
  const contents = Buffer.from(JSON.stringify(manifest))
  const tar = Buffer.alloc(2048)
  tar.write('package/package.json')
  tar.write('0000644', 100)
  tar.write(contents.length.toString(8).padStart(11, '0'), 124)
  tar.fill(32, 148, 156)
  tar.write('0', 156)
  tar.write('ustar', 257)
  const sum = tar.reduce((total, byte) => total + byte, 0)
  tar.write(sum.toString(8).padStart(6, '0') + '\0 ', 148)
  contents.copy(tar, 512)
  return gzipSync(tar)
}

it('pins a registry package with its dependencies without executing lifecycle scripts', async context => {
  let registry = ''
  let remote = false
  let blocked = false
  const server = createServer((req, res) => {
    const name = req.url?.split('/')[1]
    if (name === 'forbidden') remote = true
    if (name !== 'example' && name !== 'helper') return res.writeHead(404).end()
    const item = { ...plugin, name, dependencies: name === 'example' ? { helper: '^1' }
      : blocked ? { forbidden: registry + 'forbidden/pkg.tgz' } : {} }
    const bytes = tarball(item)
    if (req.url?.endsWith('.tgz')) return res.end(bytes)
    const dist = { tarball: registry + name + '/pkg.tgz', integrity: 'sha512-' + createHash('sha512').update(bytes).digest('base64') }
    res.setHeader('Content-Type', 'application/json')
    res.end(JSON.stringify({ name, 'dist-tags': { latest: item.version }, versions: { [item.version]: { ...item, dist } } }))
  })
  await new Promise<void>(ready => server.listen(0, '127.0.0.1', ready))
  try {
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('No local registry')
    registry = 'http://127.0.0.1:' + address.port + '/'
    const install = npm.installDependencies
    vi.spyOn(npm, 'installDependencies').mockImplementation((work, groups) => install(work, groups, registry))
    const pinned = await installPlugin(cache, 'example@^1').catch(error => {
      if (error.message.includes('Upgrade npm')) return undefined
      throw error
    })
    if (!pinned) return context.skip()
    expect(pinned.version).toBe('1.2.3')
    const dependency = join(pinned.directory, '../node_modules/helper/package.json')
    expect(JSON.parse(await readFile(dependency, 'utf8')).name).toBe('helper')
    await rm(join(cache, pinned.integrity), { recursive: true })
    expect(await restorePlugin(cache, pinned)).toBe(pinned.directory)
    await writeFile(dependency, '{}')
    await expect(resolvePlugin(cache, pinned)).rejects.toThrow(/integrity/)
    blocked = true
    await expect(installPlugin(cache, 'example@latest')).rejects.toThrow()
    expect(remote).toBe(false)
  } finally {
    server.closeAllConnections()
    server.close()
  }
}, 30_000)
