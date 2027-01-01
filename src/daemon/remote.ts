import { createHash } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer, request } from 'node:https'
import type { IncomingMessage } from 'node:http'
import { join } from 'node:path'
import type { TLSSocket } from 'node:tls'
import { z } from 'zod'
import { DaemonError, type DaemonClient, type RunEvent, type RunSnapshot } from './types.js'

const name = z.string().regex(/^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/)
const revision = z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/)
const run = z.strictObject({ turnId: z.uuid().toLowerCase(), kind: name, name, target: name.optional() })
const common = { project: name, version: z.string().min(1).max(256), revision }
const command = z.discriminatedUnion('method', [
  z.strictObject({ ...common, method: z.literal('start'), input: run }),
  z.strictObject({ ...common, method: z.literal('list') }),
  z.strictObject({ ...common, method: z.literal('get'), id: z.uuid() }),
  z.strictObject({ ...common, method: z.literal('events'), id: z.uuid(), after: z.int().nonnegative() }),
  z.strictObject({ ...common, method: z.literal('cancel'), id: z.uuid() }),
])
type Command = z.infer<typeof command>
export type RemoteRun = z.infer<typeof run>
export type RemoteScope = 'observe' | 'start' | 'cancel'
export interface RemoteIdentity { peer: string; project: string; revision: string }
export interface RemotePeer {
  id: string
  fingerprint256: string
  project: string
  scopes: readonly RemoteScope[]
}
export interface RemoteTls { ca: string | Buffer; cert: string | Buffer; key: string | Buffer }
export interface RemoteProject {
  version: string
  client: Pick<DaemonClient, 'start' | 'list' | 'get' | 'events' | 'cancel'>
  /** Return the full commit of a clean, pinned worktree. Reject dirty or unavailable checkouts. */
  revision(): string | Promise<string>
  /** Validate the requested operation and target. Return a host-owned payload or throw to deny. */
  prepare(request: RemoteRun, identity: RemoteIdentity): unknown
}
export interface RemoteGatewayOptions {
  tls: RemoteTls
  directory: string
  host?: string
  port?: number
  peers: readonly RemotePeer[]
  projects: Record<string, RemoteProject>
}
export interface RemoteClientOptions {
  project: string
  version: string
  revision: string
  url: string
  tls: RemoteTls
}
export interface RemoteClient extends Pick<DaemonClient, 'list' | 'get' | 'events' | 'cancel'> {
  start(input: RemoteRun): Promise<RunSnapshot>
}

const path = '/v1/remote'
const hash = (...values: unknown[]) => createHash('sha256').update(JSON.stringify(values)).digest('hex')
const fingerprint = (value: string) => value.replaceAll(':', '').toUpperCase()
const denied = () => new DaemonError('Remote operation denied.', 403)
const invalid = () => new DaemonError('Invalid remote request.', 400)
const uncertain = () => new DaemonError('Submission uncertain. Check the remote run history before starting another turn.', 503)
const lifecycle = new Set(['started', 'waiting', 'decision', 'expired', 'cancelling', 'cancelled', 'succeeded', 'failed', 'interrupted'])

// Remote observers never receive local labels, pending requests, diagnostics or arbitrary event names.
function snapshot({ id, createdAt, updatedAt, state, cursor }: RunSnapshot): RunSnapshot {
  return { id, createdAt, updatedAt, state, cursor }
}
function event({ seq, type, time }: RunEvent): RunEvent {
  return { seq, time, type: lifecycle.has(type) ? type : 'progress' }
}
function credentials({ ca, cert, key }: RemoteTls) {
  if (!ca?.length || !cert?.length || !key?.length) throw new DaemonError('Supply a CA, certificate and private key.')
  return { ca, cert, key, minVersion: 'TLSv1.3' as const, rejectUnauthorized: true }
}

function parse(body: unknown) {
  const result = command.safeParse(body)
  if (!result.success) throw invalid()
  return result.data
}

async function read(req: IncomingMessage) {
  if (req.method !== 'POST' || req.url !== path || req.headers['content-type'] !== 'application/json'
    || req.headers.origin !== undefined || req.headers.authorization !== undefined) throw denied()
  const parts: Buffer[] = []
  let length = 0
  for await (const part of req) {
    if ((length += part.length) > 8192) throw invalid()
    parts.push(part)
  }
  try { return parse(JSON.parse(Buffer.concat(parts).toString())) }
  catch { throw invalid() }
}

async function local<T>(work: () => Promise<T>): Promise<T> {
  try { return await work() }
  catch (error) {
    if (error instanceof DaemonError && error.status === 410) throw new DaemonError('Event cursor expired. Resume at zero.', 410)
    if (error instanceof DaemonError && error.status === 404) throw new DaemonError('Unknown run.', 404)
    if (error instanceof DaemonError && error.status === 400) throw invalid()
    throw new DaemonError('Remote project unavailable.', 503)
  }
}

/** This listener is opt-in. It exposes a narrow command schema, never the local invocation interface. */
export async function startRemoteGateway(options: RemoteGatewayOptions) {
  if (options.host !== undefined && !options.host.trim()) throw new DaemonError('Expected an explicit host address.')
  const routes = new Map<string, RemotePeer>()
  for (const peer of options.peers) {
    const pin = fingerprint(peer.fingerprint256)
    const key = pin + '/' + peer.project
    if (!/^[A-F0-9]{64}$/.test(pin) || !name.safeParse(peer.id).success || !name.safeParse(peer.project).success
      || !Object.hasOwn(options.projects, peer.project) || routes.has(key)) throw new DaemonError('Invalid or duplicate remote peer.')
    routes.set(key, { ...peer, scopes: [...peer.scopes] })
  }
  const directory = join(options.directory, 'remote-turns')
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  const stat = lstatSync(directory)
  if (!stat.isDirectory() || (process.getuid && (stat.uid !== process.getuid() || (stat.mode & 0o077)))) {
    throw new DaemonError('Use a private directory for remote receipts.')
  }
  const marker = (project: string, id: string) => join(directory, hash(project, id) + '.run')
  const pending = new Map<string, Promise<RunSnapshot>>()

  async function dispatch(message: Command, pin: string) {
    const { project, version, revision } = message
    const peer = routes.get(pin + '/' + project)
    const scope = message.method === 'start' || message.method === 'cancel' ? message.method : 'observe'
    if (!peer?.scopes.includes(scope)) throw denied()
    const host = options.projects[project]!
    if (host.version !== version) throw new DaemonError('Remote project version changed.', 409)
    const { client } = host
    if (message.method === 'start') {
      const { input } = message
      const turn = join(directory, hash(project, input.turnId))
      const signature = hash(pin, peer.id, version, revision, input)
      const receipt = turn + '.accepted'
      async function existing() {
        if (readFileSync(turn, 'utf8') !== signature) throw new DaemonError('Turn ID already used.', 409)
        const active = pending.get(turn)
        if (active) return active
        if (!existsSync(receipt)) throw uncertain()
        const id = readFileSync(receipt, 'utf8')
        if (!z.uuid().safeParse(id).success || !existsSync(marker(project, id))) throw uncertain()
        return snapshot(await local(() => client.get(id)))
      }
      if (existsSync(turn)) return existing()
      let payload: unknown
      try { payload = await host.prepare(input, { project, peer: peer.id, revision }) }
      catch { throw denied() }
      if (payload == null || payload === false) throw denied()
      if (await local(async () => host.revision()) !== revision) throw new DaemonError('Remote project revision changed.', 409)
      // Claim before submission. A crash after this point must never trigger automatic resubmission.
      try { writeFileSync(turn, signature, { flag: 'wx', mode: 0o600, flush: true }) }
      catch {
        if (existsSync(turn)) return existing()
        throw uncertain()
      }
      const accepted = (async () => {
        try {
          const result = snapshot(await client.start(payload))
          writeFileSync(marker(project, result.id), '', { mode: 0o600, flag: 'wx', flush: true })
          writeFileSync(receipt, result.id, { mode: 0o600, flag: 'wx', flush: true })
          return result
        } catch { throw uncertain() }
      })()
      pending.set(turn, accepted)
      try { return await accepted }
      finally { pending.delete(turn) }
    }
    const visible = (id: string) => existsSync(marker(project, id))
    if (message.method === 'list') return (await local(() => client.list())).filter(item => visible(item.id)).map(snapshot)
    const { id } = message
    if (!visible(id)) throw new DaemonError('Unknown run.', 404)
    if (message.method === 'events') return (await local(() => client.events(id, message.after))).map(event)
    return snapshot(await local(() => message.method === 'cancel' ? client.cancel(id) : client.get(id)))
  }

  const server = createServer({
    ...credentials(options.tls), requestCert: true, requestTimeout: 15000, headersTimeout: 10000,
  }, (req, res) => {
    function reply(status: number, body: unknown) {
      res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
      res.end(JSON.stringify(body))
    }
    const socket = req.socket as TLSSocket
    const pin = socket.authorized && socket.getPeerCertificate()?.fingerprint256
    if (!pin) return reply(403, { error: 'Remote operation denied.' })
    read(req).then(message => dispatch(message, fingerprint(pin))).then(result => reply(200, result), error => {
      const failure = error instanceof DaemonError ? error : new DaemonError('Remote project unavailable.', 503)
      reply(failure.status, { error: failure.message })
    })
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(options.port ?? 0, options.host ?? '127.0.0.1', () => {
      server.off('error', reject)
      resolve()
    })
  })
  const address = server.address()
  if (!address || typeof address === 'string') throw new DaemonError('Missing remote address.')
  return { port: address.port, close: () => new Promise<void>(resolve => server.close(() => resolve())) }
}

/** One explicit HTTPS origin and one named project. Never follow redirects or retry a submission. */
export function connectRemoteProject(options: RemoteClientOptions): RemoteClient {
  const url = new URL(options.url)
  if (url.protocol !== 'https:' || url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw new DaemonError('Expected an HTTPS origin without credentials, path, query or fragment.')
  }
  const { project, version, revision } = options
  const tls = credentials(options.tls)
  url.pathname = path
  async function call<T>(args: object): Promise<T> {
    const body = JSON.stringify(parse({ project, version, revision, ...args }))
    return new Promise<T>((resolve, reject) => {
      const unavailable = () => reject('method' in args && args.method === 'start' ? uncertain() : new DaemonError('Remote project unavailable.', 503))
      const req = request(url, { ...tls, method: 'POST', agent: false, signal: AbortSignal.timeout(20000),
        headers: { 'Content-Type': 'application/json' },
      }, res => {
        res.on('error', unavailable)
        const chunks: Buffer[] = []
        let length = 0
        res.on('data', (chunk: Buffer) => {
          if ((length += chunk.length) > 512 * 1024) { res.destroy(); unavailable() }
          else chunks.push(chunk)
        })
        res.on('end', () => {
          try {
            const value = JSON.parse(Buffer.concat(chunks).toString())
            if (res.statusCode === 200) resolve(value as T)
            else reject(new DaemonError(value.error ?? 'Remote operation refused.', res.statusCode))
          } catch { unavailable() }
        })
      })
      req.on('error', unavailable)
      req.end(body)
    })
  }
  return {
    start: input => call({ method: 'start', input }),
    list: () => call({ method: 'list' }),
    get: id => call({ method: 'get', id }),
    events: (id, after = 0) => call({ method: 'events', id, after }),
    cancel: id => call({ method: 'cancel', id }),
  }
}
