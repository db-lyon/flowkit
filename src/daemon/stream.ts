import type { IncomingMessage, ServerResponse } from 'node:http'
import type { ProjectRuns } from './runs.js'
import type { DiscoveryRecord } from './transport.js'
import { DaemonError, type RunEvent } from './types.js'

/** The caller authenticates the connection before any run lookup. */
export function serveEvents(req: IncomingMessage, res: ServerResponse, runs: ProjectRuns, signal: AbortSignal) {
  const query = new URLSearchParams(req.url?.split('?')[1])
  const id = query.get('run')
  const cursor = req.headers['last-event-id'] ?? query.get('after') ?? '0'
  if (!id || typeof cursor !== 'string' || !/^\d+$/.test(cursor)) throw new DaemonError('Expected a run and numeric cursor.', 400)
  let after = Number(cursor)
  // Validate before committing headers, so expired cursors give the same 410 as events().
  const initial = runs.events(id, after)
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store' })
  res.flushHeaders()
  let blocked = false
  const unsubscribe = runs.subscribe(id, () => { if (!blocked) pump() })
  function cleanup() {
    unsubscribe()
    signal.removeEventListener('abort', stop)
    res.off('drain', drain)
    res.off('close', cleanup)
    res.off('error', cleanup)
  }
  function stop() {
    cleanup()
    res.end()
  }
  function drain() {
    blocked = false
    pump()
  }
  function pump(first?: RunEvent[]) {
    try {
      for (const event of first ?? runs.events(id!, after)) {
        after = event.seq
        if (!res.write('id: ' + after + '\ndata: ' + JSON.stringify(event) + '\n\n')) {
          // Replay from the retained cursor on drain instead of buffering a slow reader's backlog.
          blocked = true
          res.once('drain', drain)
          return
        }
      }
      const { state } = runs.get(id!)
      if (!['running', 'waiting', 'cancelling'].includes(state)) {
        cleanup()
        res.end('event: end\ndata: ' + JSON.stringify(state) + '\n\n')
      }
    } catch (error) {
      cleanup()
      const failure = error instanceof DaemonError ? error : new DaemonError('Event stream unavailable.', 503)
      res.end('event: error\ndata: ' + JSON.stringify({ message: failure.message, status: failure.status }) + '\n\n')
    }
  }
  res.once('close', cleanup)
  res.once('error', cleanup)
  signal.addEventListener('abort', stop, { once: true })
  pump(initial)
}

export async function* streamEvents(
  record: Pick<DiscoveryRecord, 'port' | 'token'>, id: string, after = 0, signal?: AbortSignal,
): AsyncGenerator<RunEvent> {
  const query = new URLSearchParams({ run: id, after: String(after) })
  try {
    const response = await fetch('http://127.0.0.1:' + record.port + '/v1/events?' + query, {
      redirect: 'error', signal, headers: { Authorization: 'Bearer ' + record.token, Accept: 'text/event-stream' },
    })
    if (!response.ok) {
      const value = await response.json() as { error?: string }
      throw new DaemonError(value.error ?? 'Event stream unavailable.', response.status)
    }
    if (!response.body || response.headers.get('content-type') !== 'text/event-stream') throw new Error()
    const reader = response.body.getReader()
    const decoder = new TextDecoder()
    let buffer = ''
    try {
      for (;;) {
        const { value, done } = await reader.read()
        if (done) throw new Error()
        buffer += decoder.decode(value, { stream: true })
        let split: number
        while ((split = buffer.indexOf('\n\n')) !== -1) {
          const block = buffer.slice(0, split)
          buffer = buffer.slice(split + 2)
          const [header, data] = block.split('\n')
          if (!data?.startsWith('data: ')) throw new Error()
          if (header === 'event: end') return
          const payload = JSON.parse(data.slice(6))
          if (header === 'event: error') throw new DaemonError(payload.message, payload.status)
          if (!Number.isSafeInteger(payload.seq) || header !== 'id: ' + payload.seq || (after && payload.seq !== after + 1)) throw new Error()
          after = payload.seq
          signal?.throwIfAborted()
          yield payload
        }
        if (buffer.length > 65536) throw new Error()
      }
    } finally {
      await reader.cancel().catch(() => {})
    }
  } catch (error) {
    signal?.throwIfAborted()
    if (error instanceof DaemonError) throw error
    throw new DaemonError('Event stream disconnected. Reconnect with the last sequence number.', 503)
  }
}
