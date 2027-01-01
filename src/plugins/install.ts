import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { copyFile, lstat, mkdir, mkdtemp, readdir, realpath, rename, rm } from 'node:fs/promises'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { dependencies, installDependencies, manifest, packageName, packageVersion, registryVersion } from './install-npm.js'

type Pin = { name: string; version: string; integrity: string }
type Installed = Pin & { directory: string }

function inside(parent: string, child: string) {
  const path = relative(parent, child)
  return !isAbsolute(path) && path !== '..' && !path.startsWith('..' + sep)
}

async function directory(path: string) {
  const info = await lstat(path)
  if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('Expected a directory without symlinks')
  return realpath(path)
}

async function cacheRoot(cache: string) {
  const root = await directory(cache)
  if (inside(await realpath(process.cwd()), root)) throw new Error('Keep the plugin cache outside the checkout')
  const stat = await lstat(root)
  if (process.getuid && (stat.uid !== process.getuid() || (stat.mode & 0o022))) {
    throw new Error('Use a private plugin cache owned by the current user')
  }
  return root
}

/** Frame each path and file length so neither delimiters nor a different file split can preserve the hash. */
async function tree(root: string, copyTo?: string) {
  const hash = createHash('sha256')
  async function visit(path: string, prefix: string) {
    for (const name of (await readdir(path)).sort()) {
      const file = join(path, name)
      const stat = await lstat(file)
      if (stat.isSymbolicLink() || !(stat.isDirectory() || stat.isFile()) || (stat.isFile() && stat.nlink !== 1)) {
        throw new Error('Plugins cannot contain links or special files')
      }
      if (copyTo && ['.git', '.npmrc', 'node_modules'].includes(name)) continue
      const key = prefix + name
      hash.update(JSON.stringify([key, stat.isDirectory() ? null : stat.size]))
      if (stat.isDirectory()) {
        if (copyTo) await mkdir(join(copyTo, key))
        await visit(file, key + '/')
      } else if (copyTo) {
        await copyFile(file, join(copyTo, key))
      } else {
        for await (const bytes of createReadStream(file)) hash.update(bytes)
      }
    }
  }
  await visit(root, '')
  return 'sha256-' + hash.digest('hex')
}

export function parsePluginSpec(spec: string) {
  if (!spec || spec.includes('\0') || /^(?:file:)?[/\\]{2}[^/\\]/.test(spec)) throw new Error('Invalid plugin specification')
  if (isAbsolute(spec) || /^(?:file:|\.{1,2}(?:[/\\]|$))/.test(spec)) {
    const path = spec.startsWith('file:///') ? fileURLToPath(spec) : spec.replace(/^file:/, '')
    if (!path) throw new Error('Missing plugin directory')
    return { path: resolve(path) }
  }
  const at = spec.lastIndexOf('@')
  const name = at > 0 ? spec.slice(0, at) : spec
  const selector = at > 0 ? spec.slice(at + 1) : 'latest'
  if (!packageName(name) || !registryVersion(selector)) throw new Error('Invalid npm plugin specification')
  return { name, selector }
}

async function unpack(root: string, stage: string, spec: ReturnType<typeof parsePluginSpec>) {
  const work = join(stage, 'work')
  const bundle = join(stage, 'bundle')
  const plugin = join(bundle, 'package')
  await mkdir(work)
  await mkdir(bundle)
  if (spec.path) {
    const source = await directory(spec.path)
    if (inside(source, root)) throw new Error('The cache cannot be inside a plugin')
    await mkdir(plugin)
    await tree(source, plugin)
    await manifest(plugin)
    await installDependencies(work, await dependencies(plugin))
  } else {
    if (!spec.name) throw new Error('Missing npm package name')
    await installDependencies(work, { dependencies: { [spec.name]: spec.selector }, optionalDependencies: {}, peerDependencies: {} })
    await rename(join(work, 'node_modules', spec.name), plugin)
  }
  await rename(join(work, 'node_modules'), join(bundle, 'node_modules')).catch(error => {
    if (error.code !== 'ENOENT') throw error
  })
  const integrity = await tree(bundle)
  const identity = await manifest(plugin)
  if (spec.name && identity.name !== spec.name) throw new Error('Unexpected npm package name')
  return { ...identity, integrity }
}

function checkPin(pin: Pin) {
  if (!packageName(pin.name) || typeof pin.version !== 'string' || pin.version.length > 256 || !packageVersion.test(pin.version)
    || typeof pin.integrity !== 'string' || !/^sha256-[0-9a-f]{64}$/.test(pin.integrity)) throw new Error('Invalid plugin pin')
}

/** Verify the whole deployment, including dependencies. Never fetch during resolution. */
export async function resolvePlugin(cache: string, pin: Pin): Promise<string> {
  checkPin(pin)
  const bundle = await directory(join(await cacheRoot(cache), pin.integrity))
  if (await tree(bundle) !== pin.integrity) throw new Error('Plugin integrity mismatch')
  const path = join(bundle, 'package')
  const identity = await manifest(path)
  if (identity.name !== pin.name || identity.version !== pin.version) throw new Error('Plugin identity mismatch')
  return path
}

async function install(cache: string, spec: string, expected?: Pin): Promise<Installed> {
  const source = parsePluginSpec(spec)
  await mkdir(cache, { recursive: true, mode: 0o700 })
  const root = await cacheRoot(cache)
  const stage = await mkdtemp(join(root, '.install-'))
  try {
    const pin = await unpack(root, stage, source)
    if (expected && (expected.integrity !== pin.integrity || expected.version !== pin.version)) {
      throw new Error('The npm package or its dependencies differ from the pinned contents')
    }
    const target = join(root, pin.integrity)
    const existing = await lstat(target).catch(error => {
      if (error.code !== 'ENOENT') throw error
    })
    if (!existing) {
      await rename(join(stage, 'bundle'), target).catch(error => {
        if (!['EEXIST', 'ENOTEMPTY', 'EPERM'].includes(error.code)) throw error
      })
    }
    return { ...pin, directory: await resolvePlugin(root, pin) }
  } finally {
    await rm(stage, { recursive: true, force: true })
  }
}

export function installPlugin(cache: string, spec: string): Promise<Installed> {
  return install(cache, spec)
}

/** Only a missing cache entry permits re-resolution. Never replace a damaged entry. */
export async function restorePlugin(cache: string, pin: Pin): Promise<string> {
  checkPin(pin)
  const target = join(cache, pin.integrity)
  const existing = await lstat(target).catch(error => {
    if (error.code !== 'ENOENT') throw error
  })
  if (existing) return resolvePlugin(cache, pin)
  return (await install(cache, pin.name + '@' + pin.version, pin)).directory
}
