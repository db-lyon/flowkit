import { getEventListeners } from 'node:events'
import { mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { connectProjectDaemon, readDiscovery, startProjectDaemon, type DaemonOptions } from '../../src/daemon/index.js'

async function fixture(cleanup: (cb: () => Promise<void>) => void, overrides: Partial<DaemonOptions> = {}) {
  const root = mkdtempSync(join(tmpdir(), 'flowkit-stream-'))
  const directory = join(root, 'daemon')
  let lifecycle!: AbortSignal
  const options: DaemonOptions = {
    root, directory, version: '1',
    initialize: (_, signal) => { lifecycle = signal },
    async execute(_, ctx) {
      ctx.emit('progress', 'first\n😀')
      if (await ctx.ask('continue') !== 'retry') throw new Error()
      ctx.emit('continued')
    },
    ...overrides,
  }
  const server = await startProjectDaemon(options)
  cleanup(async () => {
    await server.close()
    rmSync(root, { recursive: true, force: true })
  })
  const { token, port } = readDiscovery(join(directory, readdirSync(directory)[0], 'server.json'))!
  const client = await connectProjectDaemon(options)
  return { client, options, lifecycle, token, url: 'http://127.0.0.1:' + port + '/v1/events' }
}

it('replays, streams new events and ends at the terminal state', async ({ onTestFinished }) => {
  const { client, options, lifecycle } = await fixture(onTestFinished)
  const peer = await connectProjectDaemon(options)
  const { id } = await client.start('start')
  const events = []
  for await (const event of client.stream(id)) {
    events.push(event)
    if (event.type === 'waiting') {
      const { request } = await peer.get(id)
      await peer.decide(id, request!.id, 'retry')
    }
  }
  expect(events).toEqual(await peer.events(id))
  expect(events.map(event => event.type)).toEqual(['started', 'progress', 'waiting', 'decision', 'continued', 'succeeded'])
  expect(events[1].detail).toBe('first\n😀')
  const resumed = []
  for await (const event of peer.stream(id, 3)) resumed.push(event)
  expect(resumed).toEqual(events.slice(3))
  expect(getEventListeners(lifecycle, 'abort')).toHaveLength(0)
})

it('aborts only the observer, removes the listener and preserves the pending decision', async ({ onTestFinished }) => {
  const { client, lifecycle } = await fixture(onTestFinished)
  const { id } = await client.start(null)
  await vi.waitFor(async () => expect((await client.get(id)).state).toBe('waiting'))
  const abort = new AbortController()
  const reader = client.stream(id, 3, abort.signal)
  const pending = reader.next()
  const rejected = expect(pending).rejects.toMatchObject({ name: 'AbortError' })
  await vi.waitFor(() => expect(getEventListeners(lifecycle, 'abort')).toHaveLength(1))
  abort.abort()
  await rejected
  await vi.waitFor(() => expect(getEventListeners(lifecycle, 'abort')).toHaveLength(0))
  expect((await client.get(id)).state).toBe('waiting')
  await client.cancel(id)
})

it('requires the local host and token, rejects browser origins and honors Last-Event-ID', async ({ onTestFinished }) => {
  const { url, token, client } = await fixture(onTestFinished, { execute: async () => {} })
  const { id } = await client.start(null)
  const target = url + '?run=' + id
  const headers = { authorization: 'Bearer ' + token }
  expect((await fetch(target)).status).toBe(403)
  expect((await fetch(target, { headers: { ...headers, origin: 'https://example.com' } })).status).toBe(403)
  const response = await fetch(target, { headers: { ...headers, 'last-event-id': '1' } })
  expect(response.headers.get('content-type')).toBe('text/event-stream')
  expect(await response.text()).toMatch(/^id: 2\n/)
  await expect(client.stream(id, -1).next()).rejects.toMatchObject({ status: 400 })
  await expect(client.stream(id, 999).next()).rejects.toMatchObject({ status: 400 })
  await expect(client.stream('unknown').next()).rejects.toMatchObject({ status: 404 })
})

it('returns 410 for an expired cursor and allows replay from zero', async ({ onTestFinished }) => {
  const { client } = await fixture(onTestFinished, { async execute(_, ctx) {
    for (let index = 0; index < 513; index++) ctx.emit('step', index)
  } })
  const { id } = await client.start(null)
  await expect(client.stream(id, 1).next()).rejects.toMatchObject({ status: 410 })
  const events = []
  for await (const event of client.stream(id)) events.push(event)
  expect(events).toHaveLength(512)
  expect(events).toEqual(await client.events(id))
}, 20000)

it('lets a second client cancel while the original client is waiting for confirmation', async ({ onTestFinished }) => {
  const { client, options } = await fixture(onTestFinished, { invoke: async (_, ctx, callbacks) => {
    ctx.emit('checking')
    return callbacks.call('confirm', 'private')
  } })
  const peer = await connectProjectDaemon(options)
  const blocked = vi.fn(() => new Promise(() => {}))
  const rejected = expect(client.invoke('private', { confirm: blocked })).rejects.toThrow()
  await vi.waitFor(() => expect(blocked).toHaveBeenCalledWith('private'))
  const [{ id }] = await peer.list()
  await peer.cancel(id)
  await rejected
  expect((await peer.get(id)).state).toBe('cancelled')
  expect(JSON.stringify(await peer.events(id))).not.toContain('private')
})
