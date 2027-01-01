import { afterEach, expect, it, vi } from 'vitest'
import { runWorker } from '../../src/daemon/worker.js'
import type { RunContext } from '../../src/daemon/types.js'

const entry = new URL('./worker.mjs', import.meta.url)
const options = { cwd: process.cwd(), timeoutMs: 10000 }

function fixture() {
  const controller = new AbortController()
  const ctx = {
    id: 'demo', actor: 'child', binding: 'bound', signal: controller.signal,
    emit: vi.fn(), label: vi.fn(), fail: vi.fn(), assertActive: vi.fn(), ask: vi.fn(),
  } satisfies RunContext
  return { controller, ctx }
}

afterEach(() => vi.unstubAllEnvs())

it('passes only the selected environment, forwards run events and checks authority in the daemon', async () => {
  vi.stubEnv('WORKER_SECRET', 'private')
  const { ctx } = fixture()
  await runWorker(entry, 'private', ctx, { ...options, env: { WORKER_ALLOWED: 'value' } })
  expect(ctx.label).toHaveBeenCalledWith('running')
  expect(ctx.emit).toHaveBeenCalledWith('observed', {
    id: 'demo', actor: 'child', binding: 'bound', env: 'value', private: false, pid: expect.any(Number),
  })
  expect(ctx.emit.mock.calls[0][1].pid).not.toBe(process.pid)
  expect(ctx.assertActive.mock.calls.length).toBeGreaterThanOrEqual(4)
})

it('stops at a declined checkpoint before the worker can advance', async () => {
  const { ctx } = fixture()
  ctx.label.mockImplementation(() => ctx.assertActive.mockImplementation(() => { throw new Error('private') }))
  await expect(runWorker(entry, 'work', ctx, options)).rejects.toThrow('Worker failed.')
  expect(ctx.emit).not.toHaveBeenCalled()
})

it.each(['fail', 'exit', 'throw', 'malformed'])('rejects %s without leaking details', async input => {
  await expect(runWorker(entry, input, fixture().ctx, options)).rejects.toThrow('Worker failed.')
})

it('kills an unresponsive worker on cancellation', async () => {
  const { ctx, controller } = fixture()
  ctx.emit.mockImplementation(() => controller.abort())
  await expect(runWorker(entry, 'block', ctx, options)).rejects.toThrow('Worker cancelled.')
  expect(ctx.emit).toHaveBeenCalledWith('busy', undefined)
})

it('enforces a deadline and rejects unbounded timeouts', async () => {
  const { ctx } = fixture()
  await expect(runWorker(entry, 'block', ctx, { ...options, timeoutMs: 100 })).rejects.toThrow('Worker timed out.')
  await expect(runWorker(entry, 'work', ctx, { ...options, timeoutMs: Infinity })).rejects.toThrow('Invalid worker timeout.')
})
