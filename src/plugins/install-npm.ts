import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { readFile, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'

const run = promisify(execFile)
const segment = '[a-z0-9][a-z0-9._-]*'
const namePattern = new RegExp(`^(?:@${segment}/)?${segment}$`)
export const packageVersion = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/
const reserved = /^(?:node_modules|package\.json|constructor|prototype|con|aux|nul|prn|com\d|lpt\d)(?:\.|$)/i

export function packageName(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 214 && namePattern.test(value)
    && value.split('/').every(part => !part.endsWith('.') && !reserved.test(part))
}

export function registryVersion(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 256
    && /^(?:[a-zA-Z][\w.-]*|[~^<>=*v0-9][\w.*+~^<>= |\-]*)$/.test(value)
}

function checkDependencies(dependencies: unknown) {
  if (!dependencies || typeof dependencies !== 'object' || Array.isArray(dependencies)) throw new Error('Invalid dependency list')
  for (const [name, version] of Object.entries(dependencies)) {
    if (!packageName(name) || !registryVersion(version)) throw new Error('Only npm registry dependencies are supported')
  }
}

export async function manifest(directory: string): Promise<{ name: string; version: string }> {
  const value = JSON.parse(await readFile(join(directory, 'package.json'), 'utf8'))
  if (!packageName(value?.name) || typeof value.version !== 'string'
    || value.version.length > 256 || !packageVersion.test(value.version)) throw new Error('Invalid plugin package identity')
  return { name: value.name, version: value.version }
}

export async function dependencies(directory: string) {
  const { dependencies = {}, optionalDependencies = {}, peerDependencies = {} } =
    JSON.parse(await readFile(join(directory, 'package.json'), 'utf8'))
  for (const group of [dependencies, optionalDependencies, peerDependencies]) checkDependencies(group)
  return { dependencies, optionalDependencies, peerDependencies }
}

/** Use the npm shipped beside Node, never a project command or a shell shim. */
function npmCli() {
  const bin = dirname(process.execPath)
  const cli = [join(bin, 'node_modules/npm/bin/npm-cli.js'), join(bin, '../lib/node_modules/npm/bin/npm-cli.js'),
    '/usr/share/nodejs/npm/bin/npm-cli.js'].find(existsSync)
  if (!cli) throw new Error('Installing registry plugins requires npm beside Node')
  return cli
}

/** Resolve without extracting, then install the verified lock with the same restrictions. */
export async function installDependencies(work: string, groups: Awaited<ReturnType<typeof dependencies>>,
  registry = 'https://registry.npmjs.org/') {
  if (Object.values(groups).every(group => !Object.keys(group).length)) return
  if (registry !== 'https://registry.npmjs.org/' && !/^http:\/\/127\.0\.0\.1:\d+\/$/.test(registry)) throw new Error('Invalid npm registry')
  const cli = npmCli()
  const empty = join(work, 'empty')
  await writeFile(empty, '')
  await writeFile(join(work, 'package.json'), JSON.stringify({ name: 'flowkit-plugin-install', private: true, ...groups }))
  const npm = (...args: string[]) => run(process.execPath, [cli, ...args], {
    cwd: work, windowsHide: true, timeout: 180_000,
    env: { HOME: work, USERPROFILE: work, SystemRoot: process.env.SystemRoot, PATH: dirname(process.execPath),
      npm_config_userconfig: empty, npm_config_globalconfig: join(work, 'global'), npm_config_cache: join(work, 'cache'),
      npm_config_registry: registry, npm_config_update_notifier: 'false' },
  })
  const restrictions = ['allow-git', 'allow-file', 'allow-directory', 'allow-remote']
  const { stdout } = await npm('config', 'get', ...restrictions)
  if (restrictions.some(name => !stdout.includes(name + '=all'))) {
    throw new Error('Upgrade npm to a version that supports restricting dependency sources')
  }
  const flags = ['--ignore-scripts', '--no-bin-links', '--no-audit', '--no-fund', '--omit=dev',
    '--fetch-retries=1', ...restrictions.map(name => '--' + name + '=none')]
  await npm('install', '--package-lock-only', ...flags)
  const lock = JSON.parse(await readFile(join(work, 'package-lock.json'), 'utf8'))
  for (const [path, entry] of Object.entries(lock.packages)) {
    if (!path) continue
    if (!entry || typeof entry !== 'object' || !('resolved' in entry) || typeof entry.resolved !== 'string'
        || !entry.resolved.startsWith(registry) || !('integrity' in entry) || typeof entry.integrity !== 'string'
        || !/^sha512-[a-zA-Z0-9+/]{86}==$/.test(entry.integrity)) throw new Error('Unverified npm dependency')
    for (const group of ['dependencies', 'optionalDependencies', 'peerDependencies']) {
      if (Object.hasOwn(entry, group)) checkDependencies(Reflect.get(entry, group))
    }
  }
  await npm('ci', ...flags)
  await rm(join(work, 'node_modules/.package-lock.json'), { force: true })
}
