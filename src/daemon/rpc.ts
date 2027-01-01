import { request, type IncomingMessage, type ServerResponse } from 'node:http'
import { DaemonError } from './types.js'
import type { DiscoveryRecord } from './transport.js'

export type ClientCallbacks = Record<string, (...args: any[]) => unknown>
export interface InvocationCallbacks {
  call<T = unknown>(id: string, ...args: unknown[]): Promise<T>
  notify(id: string, ...args: unknown[]): void
}

/** A second client can cancel the host run while the caller is deciding. */
export function withInvocationSignal(callbacks: InvocationCallbacks, signal: AbortSignal): InvocationCallbacks {
  return {
    async call<T>(id: string, ...args: unknown[]) {
      signal.throwIfAborted()
      let cancelled!: () => void
      const stop = new Promise<never>((_, reject) => {
        cancelled = () => reject(signal.reason)
        signal.addEventListener('abort', cancelled, { once: true })
      })
      try { return await Promise.race([callbacks.call<T>(id, ...args), stop]) }
      finally { signal.removeEventListener('abort', cancelled) }
    },
    notify(id, ...args) {
      if (!signal.aborted) callbacks.notify(id, ...args)
    },
  }
}

type Invoke = (input: unknown, callbacks: InvocationCallbacks, signal: AbortSignal, version: string) => Promise<unknown>
type Pending = { resolve(value: unknown): void; reject(error: Error): void }
const mime = 'application/x-ndjson'
const maxFrame = 64 * 1024 * 1024
const disconnected = () => new DaemonError('Connection lost. Check run status before repeating any change.', 503)
const invalid = () => new DaemonError('Invalid invocation message.', 400)

// Tag every container, so plain user data cannot be confused with a typed value.
// Never load a constructor by name or transfer executable values.
export function encode(value: unknown, depth = 0): unknown {
  if (depth > 128) throw new DaemonError('Invocation value is cyclic or too deeply nested.', 400)
  if (value === undefined) return ['undefined']
  if (typeof value === 'bigint') return ['bigint', String(value)]
  if (typeof value === 'function' || typeof value === 'symbol') throw new DaemonError('Pass callbacks by ID.', 400)
  if (typeof value === 'number' && !Number.isFinite(value)) throw invalid()
  if (value === null || typeof value !== 'object') return value
  const child = (item: unknown) => encode(item, depth + 1)
  if (value instanceof Uint8Array) return ['bytes', Buffer.from(value).toString('base64')]
  if (value instanceof Date) return ['date', value.toISOString()]
  if (Array.isArray(value)) return ['array', Array.from(value, child)]
  if (value instanceof Set) return ['set', Array.from(value, child)]
  if (value instanceof Map) return ['map', Array.from(value, ([k, v]) => [child(k), child(v)])]
  if (value instanceof Error) {
    const fields = Object.getOwnPropertyNames(value).filter(key => !['stack', 'name', 'message'].includes(key))
    return ['error', value.name, value.message, fields.map(key => [key, child(Reflect.get(value, key))])]
  }
  return ['object', Object.entries(value).map(([key, item]) => [key, child(item)])]
}

function decode(value: unknown, depth = 0): unknown {
  if (depth > 128) throw invalid()
  if (value === null || typeof value !== 'object') return value
  if (!Array.isArray(value)) throw invalid()
  const child = (item: unknown) => decode(item, depth + 1)
  const [type, data] = value
  switch (type) {
    case 'undefined': return undefined
    case 'bigint': return BigInt(data)
    case 'bytes': return Buffer.from(data, 'base64')
    case 'date': return new Date(data)
    case 'array': return data.map(child)
    case 'set': return new Set(data.map(child))
    case 'map': return new Map(data.map(([k, v]: unknown[]) => [child(k), child(v)]))
    case 'object': return Object.fromEntries(data.map(([key, v]: unknown[]) => [key, child(v)]))
    case 'error': {
      const error = new Error(value[2])
      error.name = data
      for (const [key, v] of value[3]) {
        Object.defineProperty(error, key, { value: child(v), enumerable: true, writable: true, configurable: true })
      }
      return error
    }
    default: throw invalid()
  }
}

type Frame = {
  id?: number
  method?: string
  params?: unknown[]
  result?: unknown
  error?: { code: number; message: string; data: unknown }
}

function frame(body: Frame) {
  const line = JSON.stringify({ jsonrpc: '2.0', ...body }) + '\n'
  if (Buffer.byteLength(line) > maxFrame) throw new DaemonError('Invocation message exceeds 64 MiB.', 413)
  return line
}

function failure(id: number, cause: unknown) {
  const error = cause instanceof Error ? cause : new Error('Invocation failed.')
  try {
    return frame({ id, error: { code: -32000, message: error.message, data: encode(error) } })
  } catch {
    const fallback = new Error('Could not transfer the remote error.')
    return frame({ id, error: { code: -32603, message: fallback.message, data: encode(fallback) } })
  }
}

function answer(id: number, value: unknown) {
  try { return frame({ id, result: encode(value) }) }
  catch (error) { return failure(id, error) }
}

function settle(message: Frame, pending: Pending) {
  if (message.error) {
    const error = decode(message.error.data)
    if (!(error instanceof Error)) throw invalid()
    pending.reject(error)
  } else if ('result' in message) pending.resolve(decode(message.result))
  else throw invalid()
}

// Split on bytes so a chunk boundary cannot corrupt a UTF-8 character.
function receive(stream: IncomingMessage, accept: (message: Frame) => void, lost: (error: Error) => void) {
  const parts: Buffer[] = []
  let size = 0
  stream.on('error', () => lost(disconnected()))
  stream.on('close', () => lost(disconnected()))
  stream.on('data', (chunk: Buffer) => {
    try {
      while (chunk.length) {
        const end = chunk.indexOf(10)
        const part = end < 0 ? chunk : chunk.subarray(0, end)
        size += part.length
        if (size >= maxFrame) throw invalid()
        parts.push(part)
        if (end < 0) return
        const body = JSON.parse(Buffer.concat(parts, size).toString())
        if (body?.jsonrpc !== '2.0') throw invalid()
        parts.length = size = 0
        accept(body)
        chunk = chunk.subarray(end + 1)
      }
    } catch {
      lost(invalid())
      stream.destroy()
    }
  })
}

/** Serve one authenticated invocation. The host owns admission, authorization and durable state. */
export async function serveInvocation(req: IncomingMessage, res: ServerResponse, invoke: Invoke): Promise<void> {
  if (req.method !== 'POST' || req.headers['content-type'] !== mime) {
    res.writeHead(400).end()
    return
  }
  const abort = new AbortController()
  const pending = new Map<number, Pending>()
  let next = 1
  let connected = true
  let started = false
  let finish!: () => void
  const done = new Promise<void>(resolve => { finish = resolve })
  const timeout = setTimeout(() => req.destroy(), 10000)
  function rejectCalls(error: Error) {
    for (const call of pending.values()) call.reject(error)
    pending.clear()
  }
  function lost(error: Error) {
    clearTimeout(timeout)
    connected = false
    rejectCalls(error)
    // Disconnection is not a cancellation. Await host cleanup even when no reply can be sent.
    if (!started) finish()
  }
  const callbacks: InvocationCallbacks = {
    async call<T>(name: string, ...args: unknown[]) {
      abort.signal.throwIfAborted()
      if (!connected) throw disconnected()
      const id = next++
      const data = frame({ id, method: 'callback', params: [name, encode(args)] })
      return new Promise<unknown>((resolve, reject) => {
        pending.set(id, { resolve, reject })
        res.write(data)
      }) as Promise<T>
    },
    notify(name, ...args) {
      if (connected && !abort.signal.aborted) res.write(frame({ method: 'callback', params: [name, encode(args)] }))
    },
  }

  async function run(input: unknown, version: string) {
    let reply: string
    try { reply = answer(0, await invoke(input, callbacks, abort.signal, version)) }
    catch (error) { reply = failure(0, error) }
    if (connected) res.end(reply)
    lost(disconnected())
    finish()
  }

  res.on('close', () => lost(disconnected()))
  res.on('error', () => lost(disconnected()))
  receive(req, message => {
    if (!connected || abort.signal.aborted) return
    if (!started) {
      if (message.method !== 'invoke' || message.id !== 0 || typeof message.params?.[0] !== 'string') throw invalid()
      const input = decode(message.params[1])
      clearTimeout(timeout)
      started = true
      res.writeHead(200, { 'Content-Type': mime, 'Cache-Control': 'no-store', Connection: 'close' })
      res.flushHeaders()
      void run(input, message.params[0])
    } else if (message.method === 'cancel') {
      abort.abort()
      rejectCalls(abort.signal.reason)
    } else if (message.id !== undefined) {
      const call = pending.get(message.id)
      if (!call) throw invalid()
      settle(message, call)
      pending.delete(message.id)
    } else throw invalid()
  }, lost)
  await done
}

/** Invoke over one private, full-duplex connection. Neither arguments nor replies enter the journal. */
export async function invokeRemote<T>(
  record: Pick<DiscoveryRecord, 'port' | 'token'>, input: unknown, callbacks: ClientCallbacks = {},
  signal?: AbortSignal, version = '',
): Promise<T> {
  signal?.throwIfAborted()
  const data = frame({ id: 0, method: 'invoke', params: [version, encode(input)] })
  return new Promise<T>((resolve, reject) => {
    const req = request({
      host: '127.0.0.1', port: record.port, path: '/v1/invoke', method: 'POST', agent: false,
      headers: { 'Content-Type': mime, Authorization: 'Bearer ' + record.token },
    })
    let done = false
    const cancel = () => { req.write(frame({ method: 'cancel' })) }
    function finish(error?: Error, value?: unknown) {
      if (done) return
      done = true
      signal?.removeEventListener('abort', cancel)
      req.end()
      if (error) reject(error)
      else resolve(value as T)
    }
    async function callback(name: string, args: unknown[], id?: number) {
      let reply: string
      try {
        if (!Object.hasOwn(callbacks, name) || typeof callbacks[name] !== 'function') throw new DaemonError('Unknown callback.', 400)
        const value = await callbacks[name](...args)
        if (id === undefined) return
        reply = answer(id, value)
      } catch (error) {
        if (id === undefined) return
        reply = failure(id, error)
      }
      if (!done && !signal?.aborted) req.write(reply)
    }
    req.on('error', () => finish(disconnected()))
    req.on('response', res => {
      if (res.statusCode !== 200 || res.headers['content-type'] !== mime) {
        res.resume()
        finish(new DaemonError('Daemon refused the invocation.', res.statusCode ?? 500))
        return
      }
      receive(res, message => {
        if (done) return
        if (message.id === 0) {
          settle(message, { resolve: value => finish(undefined, value), reject: finish })
          return
        }
        if (message.method !== 'callback' || typeof message.params?.[0] !== 'string') throw invalid()
        const args = decode(message.params[1])
        if (!Array.isArray(args)) throw invalid()
        if (!signal?.aborted) void callback(message.params[0], args, message.id)
      }, finish)
    })
    req.write(data)
    signal?.addEventListener('abort', cancel, { once: true })
  })
}
