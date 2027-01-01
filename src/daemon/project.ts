import { Admission } from './admission.js'
import { serveEvents, streamEvents } from './stream.js'
import { serveInvocation, invokeRemote, withInvocationSignal } from './rpc.js'
import { createConnection } from 'node:net'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { lstatSync, mkdirSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { listenLoopback, newToken, readDiscovery, releaseStartLock, removeDiscovery, tokensMatch, tryTakeStartLock, writeDiscovery, type DiscoveryRecord } from './transport.js'
import { DaemonError, type ConnectOptions, type DaemonClient, type DaemonOptions } from './types.js'
import { ProjectRuns } from './runs.js'

const protocol = 1
const requestLimit = 256 * 1024
function location(options: ConnectOptions) {
  const root = realpathSync.native(options.root)
  const key = createHash('sha256').update(process.platform === 'win32' ? root.toLowerCase() : root).digest('hex')
  const dir = join(options.directory, key)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const stat = lstatSync(dir)
  if (!stat.isDirectory() || (process.getuid && (stat.uid !== process.getuid() || (stat.mode & 0o077)))) {
    throw new DaemonError('Use a private daemon directory owned by the current user.')
  }
  return { root, key, dir, file: join(dir, 'server.json'), lock: join(dir, 'start.lock') }
}

async function live(file: string) {
  const record = readDiscovery(file)
  if (!record) return null
  try { process.kill(record.pid, 0) }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return null
    throw error
  }
  // A reused PID is not proof of ownership. Only a positive refusal proves the
  // listener is gone. A slow or incompatible listener must keep its lock.
  const refused = await new Promise<boolean>(resolve => {
    const socket = createConnection(record.port, '127.0.0.1')
    const done = (value: boolean) => { socket.destroy(); resolve(value) }
    socket.once('connect', () => done(false))
    socket.once('error', error => done((error as NodeJS.ErrnoException).code === 'ECONNREFUSED'))
    socket.setTimeout(1000, () => done(false))
  })
  return refused ? null : record
}

async function readRequest(req: IncomingMessage) {
  if (req.method !== 'POST' || req.url !== '/v1' || req.headers['content-type'] !== 'application/json')
    throw new DaemonError('Expected a JSON request.', 400)
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > requestLimit) throw new DaemonError('Request too large.', 413)
    chunks.push(chunk)
  }
  try {
    const body = JSON.parse(Buffer.concat(chunks).toString())
    if (body && typeof body.method === 'string' && Array.isArray(body.args)) return body
  } catch { /* invalid JSON */ }
  throw new DaemonError('Invalid request.', 400)
}

function send(res: ServerResponse, status: number, value: unknown) {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
  res.end(JSON.stringify(value))
}

export async function startProjectDaemon(options: DaemonOptions) {
  const { file, key, lock, dir } = location(options)
  if (!tryTakeStartLock(lock)) throw new DaemonError('A project daemon is starting.')
  try {
    if ((await live(file))) throw new DaemonError('A project daemon already owns this worktree.')
    const sessions = options.access && new Admission(dir, options)
    const endpoint = join(dir, 'sessions.json')
    const runs = new ProjectRuns(dir, options)
    const lifecycle = new AbortController()
    const token = newToken()
    let timer: NodeJS.Timeout
    let closing = false
    let finish!: () => void
    const closed = new Promise<void>(resolve => { finish = resolve })
    function reset() {
      clearTimeout(timer)
      if (!closing) timer = setTimeout(() => {
        if (runs.busy) reset()
        else void close()
      }, options.idleMs ?? 1_800_000)
    }

    async function handle(req: IncomingMessage, res: ServerResponse) {
      if (req.headers.origin !== undefined || req.headers.host !== '127.0.0.1:' + listener.port) throw new DaemonError('Forbidden.', 403)
      const actor = tokensMatch(req.headers.authorization, 'Bearer ' + token) ? 'owner' : sessions?.authenticate(req.headers.authorization)
      if (!actor) throw new DaemonError('Forbidden.', 403)
      if (req.method === 'GET' && req.url?.split('?')[0] === '/v1/events') {
        if (closing) throw new DaemonError('Daemon is stopping.')
        reset()
        sessions?.check(actor, 'stream')
        if (actor === 'owner') return serveEvents(req, res, runs, lifecycle.signal)
        const stop = new AbortController()
        const cleanup = sessions?.follow(actor, () => stop.abort())
        if (cleanup) res.once('close', cleanup)
        return serveEvents(req, res, runs, AbortSignal.any([stop.signal, lifecycle.signal]))
      }
      if (req.url === '/v1/invoke') {
        return serveInvocation(req, res, async (input, callbacks, signal, version) => {
          if (closing || !options.invoke || version !== options.version) throw new DaemonError('Incompatible or stopping daemon.')
          reset()
          if (!sessions) return runs.invoke(ctx => options.invoke!(input, ctx, withInvocationSignal(callbacks, ctx.signal)), signal)
          const { binding, claim } = await sessions.admit(actor, 'invoke', input)
          if (closing) throw new DaemonError('Daemon is stopping.')
          return runs.invoke(ctx => sessions.run(actor, ctx, () => runs.cancel(ctx.id),
            live => options.invoke!(input, { ...live, binding }, withInvocationSignal(callbacks, live.signal))), signal, actor, claim)
        })
      }
      const { method, args, version } = await readRequest(req)
      if (closing) throw new DaemonError('Daemon is stopping.')
      reset()
      const [id, request, decision] = args
      if (method === 'authority') {
        if (!sessions) throw new DaemonError('Sessions are unavailable.', 404)
        return sessions.manage(actor, id)
      }
      if (method !== 'start' && method !== 'inspect') {
        const read = ['hello', 'get', 'list', 'events'].includes(method)
        sessions?.check(actor, read || ['cancel', 'decide', 'shutdown'].includes(method) ? method : 'unknown', !read)
      }
      switch (method) {
        case 'hello': return { key, protocol, version: options.version }
        case 'inspect':
          if (!options.inspect || version !== options.version) throw new DaemonError('Incompatible daemon.')
          await sessions?.admit(actor, 'inspect', id)
          const value = await options.inspect(id)
          sessions?.assert(actor)
          return value
        case 'start':
          if (version !== options.version) throw new DaemonError('Daemon version changed. Stop it after active work finishes.')
          const admission = await sessions?.admit(actor, 'start', id)
          if (closing) throw new DaemonError('Daemon is stopping.')
          if (options.lookup) {
            const prior = await options.lookup(id)
            if (closing) throw new DaemonError('Daemon is stopping.')
            sessions?.assert(actor)
            if (prior) return runs.get(prior)
          }
          if (!sessions) return runs.start(id)
          return runs.start(id, (input, ctx) => sessions.run(actor, ctx, () => runs.cancel(ctx.id),
            live => options.execute(input, { ...live, binding: admission?.binding })), actor, admission?.claim)
        case 'get': return runs.get(id)
        case 'list': return runs.list()
        case 'events': return runs.events(id, request ?? 0)
        case 'decide': return runs.decide(id, request, decision)
        case 'cancel': return runs.cancel(id)
        case 'shutdown':
          if (runs.busy) throw new DaemonError('Cancel or finish the active run before shutdown.')
          void close()
          return null
        default: throw new DaemonError('Unknown operation.', 404)
      }
    }
    const listener = await listenLoopback((req, res) => {
      handle(req, res).then(value => { if (!res.headersSent && !res.destroyed) send(res, 200, value) }, error => {
        const failure = error instanceof DaemonError ? error : new DaemonError('Daemon operation failed.', 500)
        if (!res.headersSent && !res.destroyed) send(res, failure.status, { error: failure.message })
      })
    })
    listener.server.requestTimeout = 0
    async function close() {
      if (closing) return closed
      closing = true
      clearTimeout(timer)
      try {
        lifecycle.abort()
        await runs.close()
        removeDiscovery(file)
        if (sessions) removeDiscovery(endpoint)
        await listener.close()
      } finally {
        finish()
      }
    }
    try {
      options.initialize?.(dir, lifecycle.signal)
      if (sessions) writeDiscovery(endpoint, { pid: process.pid, port: listener.port, token: 'session', key, protocol, version: options.version })
      writeDiscovery(file, { pid: process.pid, port: listener.port, token, key, protocol, version: options.version })
    } catch (error) {
      lifecycle.abort()
      await listener.close()
      throw error
    }
    reset()
    return { closed, close }
  } finally { releaseStartLock(lock) }
}

function client(record: DiscoveryRecord, version: string) {
  async function call<T>(method: string, ...args: unknown[]): Promise<T> {
    const body = JSON.stringify({ method, args, version })
    if (Buffer.byteLength(body) > requestLimit) throw new DaemonError('Request too large.', 413)
    try {
      const response = await fetch('http://127.0.0.1:' + record.port + '/v1', {
        method: 'POST', body, redirect: 'error', signal: AbortSignal.timeout(10000),
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + record.token },
      })
      const value = await response.json() as { error?: string }
      if (!response.ok) throw new DaemonError(value.error ?? 'Daemon refused the request.', response.status)
      return value as T
    } catch (error) {
      if (error instanceof DaemonError) throw error
      throw new DaemonError('Connection lost. Reconnect and check run status before repeating any change.', 503)
    }
  }
  const api: DaemonClient = {
    invoke: (input, callbacks, signal) => invokeRemote(record, input, callbacks, signal, version),
    authority: command => call('authority', command),
    inspect: input => call('inspect', input),
    start: input => call('start', input),
    list: () => call('list'),
    get: id => call('get', id),
    events: (id, after = 0) => call('events', id, after),
    stream: (id, after, signal) => streamEvents(record, id, after, signal),
    decide: (id, request, decision) => call('decide', id, request, decision),
    cancel: id => call('cancel', id),
    shutdown: async () => { await call('shutdown') },
  }
  return { api, hello: () => call<{ key: string; protocol: number; version: string }>('hello') }
}

export async function connectProjectDaemon(options: ConnectOptions): Promise<DaemonClient> {
  const { root, file, key, dir } = location(options)
  if (options.sessionToken !== undefined) {
    if (!/^[0-9a-f]{64}$/.test(options.sessionToken)) throw new DaemonError('Invalid session credential.', 403)
    const record = await live(join(dir, 'sessions.json'))
    if (!record || record.token !== 'session' || record.key !== key || record.protocol !== protocol || typeof record.version !== 'string')
      throw new DaemonError('No session endpoint. The owner must start the project daemon.', 404)
    const session = client({ ...record, token: 'session.' + options.sessionToken }, record.version)
    const hello = await session.hello()
    if (hello.key !== key || hello.protocol !== protocol || hello.version !== record.version)
      throw new DaemonError('Incompatible session endpoint.')
    return session.api
  }
  const deadline = Date.now() + (options.startupMs ?? 20000)
  let launched = false
  let failed = false
  do {
    const record = (await live(file))
    if (record) {
      if (record.key !== key || record.protocol !== protocol) throw new DaemonError('Incompatible daemon discovery record.')
      const connection = client(record, options.version)
      const hello = await connection.hello()
      if (hello.key !== key || hello.protocol !== protocol) throw new DaemonError('Incompatible project daemon.')
      if (options.replaceIdle && options.launch && hello.version !== options.version) {
        await connection.api.shutdown()
        await sleep(80)
        continue
      }
      return connection.api
    }
    if (!options.launch) throw new DaemonError('No daemon is running for this worktree.', 404)
    if (!launched) {
      const lock = join(dir, 'launch.lock')
      if (tryTakeStartLock(lock)) {
        try {
          if ((await live(file))) continue
          const child = spawn(options.launch.command, options.launch.args, {
            cwd: root, windowsHide: true, detached: true, stdio: 'ignore', shell: false,
          })
          child.once('error', () => { failed = true })
          child.once('exit', () => { failed = true })
          child.unref()
          launched = true
          while (!failed && Date.now() < deadline && !(await live(file))) await sleep(50)
        } finally { releaseStartLock(lock) }
      }
    }
    if (failed && !(await live(file))) throw new DaemonError('Project daemon exited during startup.')
    await sleep(50)
  } while (Date.now() < deadline)
  throw new DaemonError('Timed out starting the project daemon.')
}
