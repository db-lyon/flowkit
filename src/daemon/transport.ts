import { randomBytes, timingSafeEqual } from 'node:crypto'
import * as fs from 'node:fs'
import * as http from 'node:http'
import type { Socket } from 'node:net'
import { dirname } from 'node:path'
import type { Duplex } from 'node:stream'

export interface LoopbackOptions {
  port?: number
  maxHeaderSize?: number
  closeTimeoutMs?: number
  onError?: (error: Error) => void
  onUpgrade?: (request: http.IncomingMessage, socket: Duplex, head: Buffer) => void
}

/** Bind only IPv4 loopback. The host checks credentials and authorizes upgrades. */
export async function listenLoopback(handler: http.RequestListener, options: LoopbackOptions = {}) {
  let closing: Promise<void> | undefined
  const server = http.createServer({ maxHeaderSize: options.maxHeaderSize }, (request, response) => {
    // A response still active at close() can become an idle keep-alive afterward.
    response.once('finish', () => {
      if (closing) setImmediate(() => server.closeIdleConnections())
    })
    handler(request, response)
  })
  const sockets = new Set<Socket>()
  server.on('connection', socket => {
    sockets.add(socket)
    socket.once('close', () => sockets.delete(socket))
  })
  if (options.onUpgrade) server.on('upgrade', options.onUpgrade)
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(options.port ?? 0, '127.0.0.1', () => {
      server.off('error', reject)
      if (options.onError) server.on('error', options.onError)
      resolve()
    })
  })
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Missing loopback address')
  return {
    server, port: address.port,
    close(): Promise<void> {
      // Allow the shutdown response to flush. HTTP closeAllConnections omits upgraded sockets.
      return closing ??= new Promise<void>(resolve => {
        const force = setTimeout(() => {
          for (const socket of sockets) socket.destroy()
        }, options.closeTimeoutMs ?? 5000)
        force.unref()
        server.close(() => {
          clearTimeout(force)
          resolve()
        })
        server.closeIdleConnections()
      })
    },
  }
}

export function tokensMatch(presented: string | null | undefined, expected: string): boolean {
  if (!presented || !expected) return false
  const a = Buffer.from(presented)
  const b = Buffer.from(expected)
  return a.length === b.length && timingSafeEqual(a, b)
}

export function newToken(): string {
  return randomBytes(32).toString('hex')
}

export type DiscoveryRecord = { pid: number; port: number; token: string; [key: string]: unknown }

export function readDiscovery(file: string): DiscoveryRecord | null {
  try {
    const d = JSON.parse(fs.readFileSync(file, 'utf8'))
    return Number.isSafeInteger(d?.pid) && d.pid > 0 && Number.isInteger(d.port) &&
      d.port > 0 && d.port <= 65535 && typeof d.token === 'string' && d.token ? d : null
  } catch {
    return null
  }
}

export function writeDiscovery<T extends { pid: number; port: number; token: string }>(file: string, record: T): void {
  writePrivateRecord(file, record)
}

export function writePrivateRecord(file: string, record: object): void {
  fs.mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
  const tmp = file + '.' + randomBytes(16).toString('hex') + '.tmp'
  fs.writeFileSync(tmp, JSON.stringify(record, null, 2), { mode: 0o600, flag: 'wx' })
  try {
    fs.renameSync(tmp, file)
  } finally {
    fs.rmSync(tmp, { force: true })
  }
}

export function removeDiscovery(file: string, pid = process.pid): void {
  if (readDiscovery(file)?.pid === pid) fs.rmSync(file, { force: true })
}

function isPidAlive(pid: number) {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error instanceof Error && 'code' in error && error.code === 'EPERM'
  }
}

/** A lock older than this is stale even if its pid is alive, which covers pid reuse. */
export const START_LOCK_STALE_MS = 5 * 60_000
/** A lock that cannot be read yet may be mid-write; it is stale only after this. */
const UNREADABLE_GRACE_MS = 10_000

export interface StartLock {
  pid: number
  /** Epoch ms the lock was taken. */
  at: number
}

export interface StartLockOptions {
  pid?: number
  isAlive?: (pid: number) => boolean
  now?: () => number
  staleMs?: number
  pollMs?: number
  onWait?: (holder: StartLock | null) => void
}

function readLockFile(file: string): { lock: StartLock | null; mtimeMs: number } | null {
  let mtimeMs: number
  let raw: string
  try {
    mtimeMs = fs.statSync(file).mtimeMs
    raw = fs.readFileSync(file, 'utf-8')
  } catch {
    return null
  }
  try {
    const v = JSON.parse(raw) as Partial<StartLock>
    if (typeof v.pid === 'number' && typeof v.at === 'number') return { lock: { pid: v.pid, at: v.at }, mtimeMs }
  } catch {
    // half written, or junk
  }
  return { lock: null, mtimeMs }
}

/** The lock when a live starter holds it, else null. */
export function liveStartLock(file: string, opts: StartLockOptions = {}): StartLock | null {
  const isAlive = opts.isAlive ?? isPidAlive
  const now = (opts.now ?? Date.now)()
  const staleMs = opts.staleMs ?? START_LOCK_STALE_MS
  const read = readLockFile(file)
  if (!read) return null
  if (!read.lock) return now - read.mtimeMs < UNREADABLE_GRACE_MS ? { pid: 0, at: read.mtimeMs } : null
  if (!isAlive(read.lock.pid) || now - read.lock.at >= staleMs) return null
  return read.lock
}

/** Take the lock, reclaiming a stale one. False when a live starter holds it. */
export function tryTakeStartLock(file: string, opts: StartLockOptions = {}): boolean {
  const pid = opts.pid ?? process.pid
  fs.mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = fs.openSync(file, 'wx', 0o600)
      try {
        fs.writeSync(fd, JSON.stringify({ pid, at: (opts.now ?? Date.now)() }))
      } finally {
        fs.closeSync(fd)
      }
      return true
    } catch (e) {
      // Windows reports EPERM for a file another process is deleting.
      const code = (e as NodeJS.ErrnoException).code
      if (code !== 'EEXIST' && code !== 'EPERM') throw e
    }
    if (liveStartLock(file, opts)) return false
    try {
      fs.rmSync(file, { force: true })
    } catch {
      return false
    }
  }
  return false
}

/** Remove the lock, but only if `pid` holds it. */
export function releaseStartLock(file: string, pid: number = process.pid): void {
  const read = readLockFile(file)
  if (read?.lock?.pid !== pid) return
  try {
    fs.rmSync(file, { force: true })
  } catch {
    // goes stale on its own
  }
}

export type StartTurn<T> = { action: 'defer'; live: T } | { action: 'start'; existing: T | null }

/** The caller releases the lock after publishing or abandoning startup. */
export async function waitForStartTurn<T extends { pid: number }>(
  file: string, read: () => Promise<T | null>, satisfies: (record: T) => boolean, opts: StartLockOptions = {},
): Promise<StartTurn<T>> {
  const pid = opts.pid ?? process.pid
  let reported = false
  for (;;) {
    const before = await read()
    if (before && before.pid !== pid && satisfies(before)) return { action: 'defer', live: before }
    if (tryTakeStartLock(file, opts)) {
      try {
        // Another starter might have published between our first read and lock acquisition.
        const after = await read()
        if (!after || after.pid === pid || !satisfies(after)) {
          return { action: 'start', existing: after?.pid === pid ? null : after }
        }
        releaseStartLock(file, pid)
        return { action: 'defer', live: after }
      } catch (error) {
        releaseStartLock(file, pid)
        throw error
      }
    }
    if (!reported) opts.onWait?.(liveStartLock(file, opts))
    reported = true
    await new Promise(resolve => setTimeout(resolve, opts.pollMs ?? 250))
  }
}

export interface DaemonEvent {
  id: number
  type: string
  at: string
  data: Record<string, unknown>
}

export class EventLog<Type extends string = string> {
  private nextId = 1
  private readonly kept: DaemonEvent[] = []
  private readonly listeners = new Set<(e: DaemonEvent) => void>()

  constructor(private readonly capacity = 1000) {}

  publish(type: Type, data: Record<string, unknown> = {}): DaemonEvent {
    return this.append(type, data)
  }

  /** An extension's event, published as `<owner>.<type>`. */
  publishFor(owner: string, type: string, data: Record<string, unknown> = {}): DaemonEvent {
    return this.append(`${owner}.${type}`, data)
  }

  private append(type: string, data: Record<string, unknown>): DaemonEvent {
    const event: DaemonEvent = { id: this.nextId++, type, at: new Date().toISOString(), data }
    this.kept.push(event)
    if (this.kept.length > this.capacity) this.kept.splice(0, this.kept.length - this.capacity)
    for (const l of this.listeners) {
      try {
        l(event)
      } catch {
        // A broken subscriber must not stop the others.
      }
    }
    return event
  }

  /** Events after `lastId`, oldest first. `gap` is true when some were already dropped. */
  since(lastId: number): { events: DaemonEvent[]; gap: boolean } {
    const events = this.kept.filter((e) => e.id > lastId)
    const oldest = this.kept[0]?.id ?? this.nextId
    return { events, gap: lastId > 0 && lastId < oldest - 1 }
  }

  get lastId(): number {
    return this.nextId - 1
  }

  subscribe(listener: (e: DaemonEvent) => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }
}

/** Wait for in-flight calls to finish, up to `ms`. True when they drained. */
export async function drainInflight(inflight: () => number, ms: number, sleep = (t: number) => new Promise((r) => setTimeout(r, t))): Promise<boolean> {
  const deadline = Date.now() + ms
  while (inflight() > 0) {
    const remaining = deadline - Date.now()
    if (remaining <= 0) return false
    await sleep(Math.min(remaining, 250))
  }
  return true
}
