import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { expect, it, vi } from 'vitest'
import { connectProjectDaemon, startProjectDaemon, type DaemonClient, type DaemonOptions } from '../../src/daemon/index.js'

it('enforces client identity on every transport, preserves pending consent and cancels revoked descendants', async () => {
  const root = mkdtempSync(join(tmpdir(), 'flowkit-admit-'))
  const directory = join(root, 'daemon')
  let revision = 'a'
  const options: DaemonOptions = {
    root, directory, version: 'test',
    resources: () => ['workspace'],
    access: method => method === 'inspect' ? { effect: 'plan', operation: 'preview' }
      : { effect: 'execute', operation: method, binding: revision },
    async inspect() { return 'safe plan' },
    async execute(_, ctx) {
      ctx.assertActive!()
      ctx.emit('working')
      await new Promise<void>(resolve => ctx.signal.addEventListener('abort', () => resolve(), { once: true }))
    },
    async invoke(_, ctx) { return ctx.actor },
  }
  let daemon = await startProjectDaemon(options)
  const connect = (sessionToken?: string) => connectProjectDaemon({ ...options, sessionToken })
  const issue = (client: DaemonClient, mode: string) =>
    client.authority<{ id: string; token: string }>({ kind: 'issue', mode, ttlMs: 60_000, maxRuns: mode === 'execute' ? 2 : undefined })
  let owner = await connect()
  const requests = () => owner.authority<{ id: string; operation: string }[]>({ kind: 'pending' })
  const grant = async (decision: string, operation: string) => {
    const request = (await requests()).find(p => p.operation === operation)!
    await owner.authority({ kind: 'decide', id: request.id, decision })
  }
  try {
    const parent = await issue(owner, 'execute')
    const controller = await connect(parent.token)
    const child = await issue(controller, 'execute')
    const observer = await connect((await issue(controller, 'read')).token)
    const planner = await connect((await issue(controller, 'plan')).token)
    expect(await observer.list()).toEqual([])
    await expect(observer.inspect({})).rejects.toThrow(/Forbidden/)
    expect(await planner.inspect({})).toBe('safe plan')
    await expect(planner.invoke('secret')).rejects.toThrow(/Forbidden/)
    await expect(planner.start({})).rejects.toThrow(/Forbidden/)
    await expect(observer.shutdown()).rejects.toThrow(/Forbidden/)
    await expect(observer.authority({ kind: 'pending' })).rejects.toThrow(/Forbidden/)
    const first = await connect(child.token)
    await expect(first.invoke('secret')).rejects.toThrow(/pending/)
    await daemon.close()
    await expect(connect(child.token)).rejects.toThrow(/owner/)
    daemon = await startProjectDaemon(options)
    owner = await connect()
    await grant('once', 'invoke')
    const worker = await connect(child.token)
    const reserve = { kind: 'reserve', resource: 'workspace', actor: parent.id, ttlMs: 60000 }
    await expect(worker.authority(reserve)).rejects.toThrow(/Forbidden/)
    const held = await owner.authority<{ id: string }>(reserve)
    await expect(worker.invoke('secret')).rejects.toThrow(/reserved/)
    expect(await worker.authority({ kind: 'budget' })).toEqual({ remainingRuns: 2 })
    const next = await owner.authority<{ id: string }>({ kind: 'transfer', id: held.id, actor: child.id })
    await expect(owner.start('secret')).rejects.toThrow(/reserved/)
    expect(await worker.invoke('secret')).toBe(child.id)
    await expect(worker.invoke('secret')).rejects.toThrow(/pending/)
    await expect(worker.start('secret')).rejects.toThrow(/pending/)
    const preview = await owner.authority<{ fingerprint: string }>({ kind: 'preview', input: 'secret' })
    expect(await requests()).toContainEqual(expect.objectContaining({ operation: 'start', fingerprint: preview.fingerprint }))
    await grant('persistent', 'start')
    revision = 'b'
    await expect(worker.start('secret')).rejects.toThrow(/pending/)
    revision = 'a'
    const run = await worker.start('secret')
    expect(run.actor).toBe(child.id)
    expect(await worker.authority({ kind: 'budget' })).toEqual({ remainingRuns: 0 })
    await expect(owner.authority({ kind: 'release', id: next.id })).rejects.toThrow(/using/)
    await expect(worker.cancel(run.id)).rejects.toThrow(/Forbidden/)
    await expect(worker.decide(run.id, 'test', 'stop')).rejects.toThrow(/Forbidden/)
    const stream = worker.stream(run.id)
    expect((await stream.next()).value.type).toBe('started')
    await owner.authority({ kind: 'revoke', id: parent.id })
    await vi.waitFor(async () => expect((await owner.get(run.id)).state).toBe('cancelled'))
    expect(await owner.authority({ kind: 'leases' })).toEqual({ reservations: [], runs: [] })
    await expect(worker.list()).rejects.toThrow(/Forbidden/)
    await expect(connect(child.token)).rejects.toThrow(/Forbidden/)
    await expect((async () => { for await (const _ of stream) { /* drain */ } })()).rejects.toThrow()
    const dir = join(directory, readdirSync(directory)[0]!)
    const state = readFileSync(join(dir, 'authority.json'), 'utf8')
    for (const privateValue of ['secret', parent.token, child.token]) expect(state).not.toContain(privateValue)
  } finally {
    await daemon.close()
    rmSync(root, { recursive: true, force: true, maxRetries: 5 })
  }
}, 30000)
