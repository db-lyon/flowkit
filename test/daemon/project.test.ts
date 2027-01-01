import { afterEach, expect, it, vi } from 'vitest'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync, renameSync } from 'node:fs'
import { BaseTask, FlowRunner, TaskRegistry } from '../../src/index.js'
import { connectProjectDaemon, startProjectDaemon, readDiscovery, type DaemonOptions } from '../../src/daemon/index.js'

async function setup(execute: DaemonOptions['execute'], overrides: Partial<DaemonOptions> = {}) {
  const root = mkdtempSync(join(tmpdir(), 'daemon-'))
  const directory = join(root, 'data')
  const options = { root, directory, version: '1', execute, ...overrides }
  const server = await startProjectDaemon(options)
  const dir = join(directory, readdirSync(directory)[0]!)
  const client = await connectProjectDaemon(options)
  return { options, server, dir, client }
}

const cleanup: (() => Promise<void>)[] = []
afterEach(async () => { for (const fn of cleanup.splice(0)) await fn() })
async function fixture(...args: Parameters<typeof setup>) {
  const obj = await setup(...args)
  cleanup.push(async () => {
    await obj.server.close()
    rmSync(obj.options.root, { recursive: true, force: true })
  })
  return obj
}

it('lets another client retry just the failed leaf and rejects duplicate decisions', async () => {
  const calls: string[] = []
  class Work extends BaseTask {
    get taskName() { return 'Work' }
    async execute() {
      const name = String(this.options.name)
      calls.push(name)
      if (name === 'deploy' && calls.length === 2) throw new Error('secret')
      return { success: true }
    }
  }
  const { client, options, dir } = await fixture(async (_, ctx) => {
    ctx.label('build')
    const runner = new FlowRunner({
      registry: new TaskRegistry().register('Work', Work), context: {},
      tasks: Object.fromEntries(['prepare', 'deploy', 'finish'].map(name => [name, { class_path: 'Work', options: { name } }])),
      flows: {
        build: { steps: { 1: { task: 'prepare' }, 2: { flow: 'nested' }, 3: { task: 'finish' } } },
        nested: { steps: { 1: { task: 'deploy' } } },
      },
      recovery: { settings: { mode: 'repair' }, onFailure: ({ task, path }) => ctx.ask({ task, path }) },
    })
    if (!(await runner.run({ flowName: 'build' })).success) throw new Error('secret')
  })
  const { id } = await client.start('secret')
  const second = await connectProjectDaemon(options)
  await vi.waitFor(async () => expect((await second.get(id)).state).toBe('waiting'))
  const [run] = await second.list()
  expect(run).toMatchObject({ label: 'build', request: { detail: { task: 'deploy', path: '2/1' } } })
  await expect(second.start(null)).rejects.toMatchObject({ status: 409 })
  await expect(second.shutdown()).rejects.toThrow(/active/)
  await expect(second.decide(id, 'wrong', 'retry')).rejects.toThrow(/matching/)
  const request = run!.request!.id
  renameSync(dir, dir + '.moved')
  try {
    await expect(second.decide(id, request, 'retry')).rejects.toMatchObject({ status: 500 })
    expect(calls).toEqual(['prepare', 'deploy'])
  } finally { renameSync(dir + '.moved', dir) }
  await second.decide(id, request, 'retry')
  await expect(second.decide(id, request, 'retry')).rejects.toThrow(/matching/)
  await vi.waitFor(async () => expect((await client.get(id)).state).toBe('succeeded'))
  expect(calls).toEqual(['prepare', 'deploy', 'deploy', 'finish'])
  expect((await client.events(id, run!.cursor)).map(e => e.type)).toEqual(['decision', 'succeeded'])
  expect(readFileSync(join(dir, id + '.json'), 'utf8')).not.toContain('secret')
})

it('preserves history and interrupts abandoned work without executing it', async () => {
  const execute = vi.fn(async () => { throw new Error('secret') })
  const obj = await fixture(execute)
  const { id } = await obj.client.start({})
  await obj.client.shutdown()
  await obj.server.closed
  const file = join(obj.dir, id + '.json')
  const record = JSON.parse(readFileSync(file, 'utf8'))
  expect(record.run.state).toBe('failed')
  expect(JSON.stringify(record)).not.toContain('secret')
  record.run.state = 'waiting'
  record.run.request = { id: 'stale' }
  writeFileSync(file, JSON.stringify(record))
  obj.server = await startProjectDaemon(obj.options)
  const run = await (await connectProjectDaemon(obj.options)).get(id)
  expect(run.state).toBe('interrupted')
  expect(run.request).toBeUndefined()
  expect(execute).toHaveBeenCalledOnce()
})

it('rejects browser, unauthenticated, concurrent server and mismatched start requests', async () => {
  const { dir, options, client } = await fixture(async () => {})
  const { port, token } = readDiscovery(join(dir, 'server.json'))!
  for (const headers of [new Headers(), new Headers({ Authorization: 'Bearer ' + token, Origin: 'null' })]) {
    expect((await fetch('http://127.0.0.1:' + port + '/v1', { headers })).status).toBe(403)
  }
  await expect(startProjectDaemon(options)).rejects.toThrow(/owns/)
  const stale = await connectProjectDaemon({ ...options, version: 'old' })
  await expect(stale.start({})).rejects.toThrow(/version/)
  await expect(client.start('x'.repeat(300000))).rejects.toMatchObject({ status: 413 })
  expect(await stale.list()).toEqual([])
})

it('cancels pending requests and keeps worktrees independent', async () => {
  const { client, options } = await fixture(async (_, ctx) => { await ctx.ask('fix') })
  const { id } = await client.start({})
  const other = await startProjectDaemon({ ...options, root: options.directory })
  try { expect(await (await connectProjectDaemon({ ...options, root: options.directory })).list()).toEqual([]) }
  finally { await other.close() }
  await client.cancel(id)
  await vi.waitFor(async () => expect((await client.get(id)).state).toBe('cancelled'))
  await expect(client.events(id, 100)).rejects.toMatchObject({ status: 400 })
})

it('expires requests, then exits when idle', async () => {
  const { client, server } = await fixture(async (_, ctx) => {
    if (await ctx.ask('fix') === 'stop') throw new Error()
  }, { decisionMs: 20, idleMs: 500 })
  const { id } = await client.start({})
  await vi.waitFor(async () => expect((await client.get(id)).state).toBe('failed'))
  expect((await client.events(id)).map(e => e.type)).toContain('expired')
  await server.closed
})

it('removes malformed pending requests from failed runs', async () => {
  const { client } = await fixture(async (_, ctx) => { await ctx.ask('x'.repeat(33000)) })
  const { id } = await client.start({})
  const run = await client.get(id)
  expect(run.state).toBe('failed')
  expect(run.request).toBeUndefined()
})

it('runs attached and detached clients under one owner and keeps callback data private', async () => {
  const { client, options, dir } = await fixture(async () => {}, {
    async invoke(input, ctx, callbacks) {
      ctx.label('deploy')
      callbacks.notify('progress', ctx.id)
      const answer = await callbacks.call('approve', input)
      if (answer !== true) ctx.fail()
      return { answer, secret: 'private' }
    },
  })
  const observer = await connectProjectDaemon(options)
  const progress = vi.fn()
  const result = await client.invoke('private', {
    progress,
    approve: async question => {
      expect(question).toBe('private')
      expect(await observer.list()).toMatchObject([{ label: 'deploy', state: 'running' }])
      await expect(observer.start(null)).rejects.toThrow(/already running/)
      return true
    },
  })
  expect(result).toEqual({ answer: true, secret: 'private' })
  const [run] = await observer.list()
  expect(run!.state).toBe('succeeded')
  expect(progress).toHaveBeenCalledWith(run!.id)
  expect(readFileSync(join(dir, run!.id + '.json'), 'utf8')).not.toContain('private')
  await client.invoke('private', { progress, approve: () => false })
  expect((await observer.list())[0]!.state).toBe('failed')
})

it('aborts an attached call from a different client and propagates a host rejection', async () => {
  const { client, options } = await fixture(async () => {}, {
    async invoke(_, ctx) {
      await new Promise<void>(resolve => ctx.signal.addEventListener('abort', () => resolve(), { once: true }))
    },
  })
  const observer = await connectProjectDaemon(options)
  const result = expect(client.invoke('abort')).rejects.toThrow(/cancelled/)
  await vi.waitFor(async () => expect(await observer.list()).toHaveLength(1))
  await expect(connectProjectDaemon({ ...options, version: '2', replaceIdle: true, launch: { command: 'invalid', args: [] } })).rejects.toThrow(/active run/)
  const [run] = await observer.list()
  await observer.cancel(run!.id)
  await result
  expect((await observer.get(run!.id)).state).toBe('cancelled')
})
