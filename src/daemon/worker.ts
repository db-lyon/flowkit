import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'
import { DaemonError, type RunContext } from './types.js'

export interface WorkerContext extends RunContext {
  /** Ask the daemon to recheck this run's authority before an effect. */
  checkpoint(): Promise<void>
}

const start = z.strictObject({
  id: z.string(), actor: z.string().optional(), binding: z.string().optional(), input: z.unknown().optional(),
})
const checkpoint = z.strictObject({ check: z.int().positive() })
const message = z.union([
  checkpoint, z.strictObject({ label: z.string().max(256) }),
  z.strictObject({ event: z.string().min(1).max(128), detail: z.unknown().optional() }),
  z.strictObject({ success: z.boolean() }),
])
const failure = () => new DaemonError('Worker failed.', 500)

/** Run a trusted entry point in a separate process. The host supplies the entire environment. */
export async function runWorker(entry: URL, input: unknown, ctx: RunContext,
  options: { cwd: string; env?: NodeJS.ProcessEnv; timeoutMs: number }) {
  const { cwd, env = {}, timeoutMs } = options
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2 ** 31 - 1)
    throw new RangeError('Invalid worker timeout.')
  const check = () => { ctx.signal.throwIfAborted(); ctx.assertActive?.() }
  check()
  const child = spawn(process.execPath, [fileURLToPath(entry)], {
    cwd, env, windowsHide: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
  })
  await new Promise<void>((resolve, reject) => {
    let success: boolean | undefined
    let error: Error | undefined
    let force: NodeJS.Timeout | undefined
    function stop(reason: Error) {
      if (error) return
      error = reason
      force = setTimeout(() => child.kill('SIGKILL'), 1000)
      if (child.connected) child.send('cancel', err => { if (err) child.kill('SIGKILL') })
      else child.kill('SIGKILL')
    }
    const cancel = () => stop(new DaemonError('Worker cancelled.'))
    const deadline = setTimeout(() => stop(new DaemonError('Worker timed out.', 504)), timeoutMs)
    ctx.signal.addEventListener('abort', cancel, { once: true })
    child.on('error', () => stop(failure()))
    child.once('close', code => {
      clearTimeout(force)
      clearTimeout(deadline)
      ctx.signal.removeEventListener('abort', cancel)
      if (!error && success && code === 0) resolve()
      else reject(error ?? failure())
    })
    child.on('message', raw => {
      if (error) return
      try {
        check()
        if (success !== undefined) throw failure()
        const data = message.parse(raw)
        if ('check' in data) child.send(data, err => { if (err) stop(failure()) })
        else if ('event' in data) ctx.emit(data.event, data.detail)
        else if ('label' in data) ctx.label(data.label)
        else success = data.success
      } catch { stop(failure()) }
    })
    const { id, actor, binding } = ctx
    try { child.send({ id, actor, binding, input }, err => { if (err) stop(failure()) }) }
    catch { stop(failure()) }
  })
  check()
}

/** Serve exactly one request. Raw failures and private results never cross the channel. */
export function serveWorker(work: (input: unknown, ctx: WorkerContext) => Promise<void>) {
  if (!process.send) throw failure()
  const abort = new AbortController()
  const pending = new Map<number, () => void>()
  const send = (data: z.infer<typeof message>) => {
    abort.signal.throwIfAborted()
    process.send!(data, (error: Error | null) => {
      if (error) process.exit(1)
      if ('success' in data) process.exit(data.success ? 0 : 1)
    })
  }
  let next = 0
  let started = false
  let failed = false
  process.once('disconnect', () => process.exit(1))
  process.on('message', async raw => {
    if (raw === 'cancel') {
      abort.abort()
      for (const resume of pending.values()) resume()
      return
    }
    try {
      if (started) {
        const { check } = checkpoint.parse(raw)
        const resume = pending.get(check)
        if (!resume) throw failure()
        pending.delete(check)
        resume()
        return
      }
      started = true
      const { id, actor, binding, input } = start.parse(raw)
      await work(input, {
        id, actor, binding, signal: abort.signal,
        assertActive: () => abort.signal.throwIfAborted(),
        async checkpoint() {
          const check = ++next
          await new Promise<void>(resolve => {
            pending.set(check, resolve)
            send({ check })
          })
          abort.signal.throwIfAborted()
        },
        emit: (event, detail) => send({ event, detail }),
        label: label => send({ label }),
        fail: () => { failed = true },
        ask: async () => 'stop',
      })
      send({ success: !failed && !pending.size })
    } catch {
      if (abort.signal.aborted) process.exit(1)
      send({ success: false })
    }
  })
}
