import { once } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import { expect, it, vi } from 'vitest'
import { invokeRemote, serveInvocation } from '../../src/daemon/rpc.js'
import { listenLoopback, newToken } from '../../src/daemon/transport.js'
import { DaemonError } from '../../src/daemon/types.js'

async function fixture(cleanup: (cb: () => Promise<void>) => void, invoke: Parameters<typeof serveInvocation>[2]) {
  const token = newToken()
  const listener = await listenLoopback((req, res) => {
    if (req.headers.authorization !== 'Bearer ' + token || req.url !== '/v1/invoke') {
      res.writeHead(403).end()
      return
    }
    void serveInvocation(req, res, invoke)
  })
  cleanup(listener.close)
  return { port: listener.port, token, server: listener.server }
}

it('correlates concurrent replies, notifies progress and preserves typed values', async ({ onTestFinished }) => {
  const progress = vi.fn()
  const nested = { data: Buffer.alloc(120_000, 7), ids: new Set(['ñ', '😀']), index: new Map([[2, 3n]]) }
  const host = await fixture(onTestFinished, async (input, callbacks, _, version) => {
    callbacks.notify('progress', 'start', input)
    const replies = await Promise.all([
      callbacks.call<boolean>('approve', 30, false),
      callbacks.call<boolean>('approve', 0, true),
    ])
    return { replies, version, echoed: await callbacks.call('echo', input) }
  })
  const result = await invokeRemote(host, nested, {
    approve: async (ms: number, answer: boolean) => { await delay(ms); return answer },
    progress, echo: value => value,
  }, undefined, 'host-1')
  expect(progress).toHaveBeenCalledWith('start', nested)
  expect(result).toEqual({ replies: [false, true], version: 'host-1', echoed: nested })
})

it('preserves admission errors and own error fields without transferring a remote stack', async ({ onTestFinished }) => {
  const host = await fixture(onTestFinished, async () => {
    const error = Object.assign(new DaemonError('Busy.', 409), { code: 'BUSY', detail: Buffer.from('value') })
    error.stack = 'private host stack'
    throw error
  })
  const error = await invokeRemote(host, null).catch(error => error)
  expect(error).toBeInstanceOf(Error)
  expect(error).toMatchObject({ message: 'Busy.', code: 'BUSY', status: 409, detail: Buffer.from('value') })
  expect((error as Error).stack).not.toContain('private host stack')
  await expect(invokeRemote({ ...host, token: 'wrong' }, null)).rejects.toMatchObject({ status: 403 })
})

it('fails closed on missing, inherited and throwing callbacks', async ({ onTestFinished }) => {
  const host = await fixture(onTestFinished, async (input, callbacks) => callbacks.call(String(input)))
  await expect(invokeRemote(host, 'missing')).rejects.toThrow('Unknown callback')
  await expect(invokeRemote(host, 'constructor')).rejects.toThrow('Unknown callback')
  await expect(invokeRemote(host, 'confirm', {
    confirm: async () => { throw Object.assign(new Error('Declined'), { code: 'DECLINED' }) },
  })).rejects.toMatchObject({ message: 'Declined', code: 'DECLINED' })
})

it('propagates explicit cancellation even during a blocked callback', async ({ onTestFinished }) => {
  const abort = new AbortController()
  const host = await fixture(onTestFinished, async (_, callbacks, signal) => {
    await callbacks.call('confirm').catch(() => undefined)
    return { aborted: signal.aborted }
  })
  expect(await invokeRemote(host, null, {
    confirm: () => { abort.abort(); return new Promise(() => {}) },
  }, abort.signal)).toEqual({ aborted: true })
  await expect(invokeRemote(host, null, {}, abort.signal)).rejects.toMatchObject({ name: 'AbortError' })
})

it('leaves work alive after disconnect and rejects outstanding and future decisions', async ({ onTestFinished }) => {
  let finish!: (value: boolean) => void
  const completed = new Promise<boolean>(resolve => { finish = resolve })
  const host = await fixture(onTestFinished, async (_, callbacks, signal) => {
    const declined = await callbacks.call('confirm').then(() => false, () => true)
    callbacks.notify('progress', 2)
    const unavailable = await callbacks.call('confirm').then(() => false, () => true)
    finish(declined && unavailable && !signal.aborted)
  })
  const accepted = once(host.server, 'connection')
  await expect(invokeRemote(host, null, {
    confirm: async () => { const [socket] = await accepted; socket.destroy() },
  })).rejects.toMatchObject({ status: 503 })
  expect(await completed).toBe(true)
})
