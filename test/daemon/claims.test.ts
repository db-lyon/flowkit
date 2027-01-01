import { expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SessionClaims } from '../../src/daemon/claims.js'
import { ProjectRuns } from '../../src/daemon/runs.js'
import { DaemonError } from '../../src/daemon/types.js'

function fixture() {
  const executors = new Set(['alice', 'bob'])
  let clock = 100
  const claims = new SessionClaims(actor => executors.has(actor), () => clock)
  return { claims, executors, advance: (ms: number) => { clock += ms } }
}

it('refuses a whole batch on conflict, including for the owner and the same client', () => {
  const { claims } = fixture()
  const done = claims.claim('alice', 'first', ['org/ab', 'org/ab'])
  for (const actor of ['owner', 'alice', 'bob'])
    expect(() => claims.claim(actor, 'second', ['workspace', 'org/ab'])).toThrow(/using/)
  expect(claims.list().runs).toEqual([{ resource: 'org/ab', actor: 'alice', runId: 'first' }])
  claims.claim('owner', 'third', ['workspace'])()
  done()
  const next = claims.claim('bob', 'second', ['workspace', 'org/ab'])
  done()
  expect(claims.list().runs).toHaveLength(2)
  next()
  expect(claims.list().runs).toEqual([])
})

it('keeps reservations between runs and only permits a transfer or release when idle', () => {
  const { claims } = fixture()
  const item = claims.reserve('workspace', 'alice', 100)
  expect(() => claims.claim('owner', 'run', ['workspace'])).toThrow(/reserved/)
  expect(() => claims.reserve('workspace', 'alice', 500)).toThrow(/reserved/)
  const done = claims.claim('alice', 'run', ['workspace'])
  expect(() => claims.release(item.id)).toThrow(/using/)
  expect(() => claims.transfer(item.id, 'bob')).toThrow(/using/)
  done()
  expect(claims.list()).toEqual({ reservations: [item], runs: [] })
  expect(claims.release(item.id)).toEqual(item)
  claims.claim('bob', 'next', ['workspace'])()
})

it('rejects stale changes after transfer, even if the holder changed back', () => {
  const { claims, advance } = fixture()
  const initial = claims.reserve('workspace', 'alice', 100)
  advance(50)
  const moved = claims.transfer(initial.id, 'bob')
  expect(moved).toMatchObject({ actor: 'bob', resource: 'workspace', expiresAt: 200 })
  expect(() => claims.claim('alice', 'old', ['workspace'])).toThrow(/reserved/)
  const back = claims.transfer(moved.id, 'alice')
  expect(() => claims.transfer(initial.id, 'bob')).toThrow(/changed/)
  expect(() => claims.release(initial.id)).toThrow(/changed/)
  advance(50)
  expect(() => claims.transfer(back.id, 'bob')).toThrow(/expired/)
  expect(claims.list().reservations).toEqual([])
  claims.claim('bob', 'new', ['workspace'])()
})

it.each(['expiry', 'revocation'])('holds resources through %s until actual completion', cause => {
  const { claims, executors, advance } = fixture()
  claims.reserve('workspace', 'alice', 10)
  const done = claims.claim('alice', 'cancelling', ['workspace'])
  if (cause === 'expiry') advance(10)
  else executors.delete('alice')
  expect(claims.list().reservations).toEqual([])
  expect(() => claims.reserve('workspace', 'bob', 1)).toThrow(/using/)
  expect(() => claims.claim('bob', 'next', ['workspace'])).toThrow(/using/)
  done()
  claims.claim('bob', 'next', ['workspace'])()
})

it('refuses invalid holders and prunes their idle reservations', () => {
  const { claims, executors } = fixture()
  const item = claims.reserve('workspace', 'alice', 100)
  expect(() => claims.transfer(item.id, 'reader')).toThrow(/execute/)
  expect(() => claims.reserve('org/ab', 'reader', 100)).toThrow(/execute/)
  claims.claim('reader', 'authorized-read', ['org/ab'])()
  expect(claims.list().reservations).toEqual([item])
  executors.delete('alice')
  claims.reserve('workspace', 'bob', 100)
  expect(() => claims.release(item.id)).toThrow(/changed/)
})

it('rejects invalid resource names and durations before claiming anything', () => {
  const { claims } = fixture()
  for (const ttl of [0, -1, 0.5, NaN, Infinity, 86_400_001])
    expect(() => claims.reserve('workspace', 'alice', ttl)).toThrow(/duration/)
  for (const resource of ['', 'org with spaces', 'x'.repeat(257)]) {
    expect(() => claims.claim('alice', 'job', ['workspace', resource])).toThrow(/resource name/)
    expect(() => claims.reserve(resource, 'alice', 10)).toThrow(/resource name/)
  }
  expect(claims.list()).toEqual({ reservations: [], runs: [] })
})

it('isolates internal state from returned objects and snapshots', () => {
  const { claims } = fixture()
  const item = claims.reserve('workspace', 'alice', 100)
  item.actor = 'bob'
  claims.list().reservations[0].actor = 'bob'
  expect(() => claims.claim('bob', 'job', ['workspace'])).toThrow(/reserved/)
  const done = claims.claim('alice', 'job', ['workspace'])
  claims.list().runs[0].resource = 'other'
  done()
  expect(claims.list().runs).toEqual([])
})

it('preserves reservations on authorization storage errors', () => {
  let failure = 0
  const claims = new SessionClaims(() => {
    if (failure) throw new DaemonError('Failure', failure)
    return true
  })
  claims.reserve('workspace', 'alice', 10000)
  failure = 500
  expect(() => claims.claim('owner', 'job', ['workspace'])).toThrow('Failure')
  failure = 0
  expect(claims.list().reservations).toHaveLength(1)
})

it('keeps a cancelling run exclusive until cleanup finishes, then permits transfer', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'claims-'))
  const { claims } = fixture()
  const item = claims.reserve('workspace', 'alice', 100)
  let finish!: () => void
  const stopping = new Promise<void>(resolve => { finish = resolve })
  const runs = new ProjectRuns(directory, {
    root: directory, directory, version: '1',
    execute: async () => stopping,
  })
  try {
    const run = runs.start({}, undefined, 'alice', id => claims.claim('alice', id, ['workspace']))
    await Promise.resolve()
    expect(runs.cancel(run.id).state).toBe('cancelling')
    expect(() => claims.transfer(item.id, 'bob')).toThrow(/using/)
    finish()
    await runs.close()
    expect(runs.get(run.id).state).toBe('cancelled')
    expect(claims.transfer(item.id, 'bob').actor).toBe('bob')
  } finally {
    finish()
    await runs.close()
    rmSync(directory, { recursive: true, force: true })
  }
})
