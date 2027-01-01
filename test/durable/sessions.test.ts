import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { DurableSessions } from '../../src/durable/index.js'

const [major, minor] = process.versions.node.split('.').map(Number)
describe.skipIf(major < 22 || (major === 22 && minor < 19))('Pi Durable SQLite sessions', () => {
  let dir: string
  let db: DurableSessions

  async function open() {
    const { DurableSessions } = await import('../../src/durable/index.js')
    db = await DurableSessions.open(join(dir, 'sessions.sqlite'))
  }

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'flowkit-durable-'))
    await open()
  })

  afterEach(async () => {
    await db?.close()
    await rm(dir, { recursive: true, force: true })
  })

  it('admits a turn once and keeps uncertain and accepted jobs separate across restarts', async () => {
    const input = { prompt: 'validate', files: ['a'] }
    const turns = await Promise.all([db.begin('main', 'one', input), db.begin('main', 'one', input)])
    expect(turns.map(item => item.created)).toEqual([true, false])
    await db.begin('delegate', 'one', { parent: { sessionId: 'main', turnId: 'one' } })
    await db.handoff('delegate', 'one', 'job')
    await db.close()
    await open()
    expect(await db.pending()).toMatchObject([
      { sessionId: 'main', state: 'intent', jobId: null },
      { sessionId: 'delegate', state: 'accepted', jobId: 'job' },
    ])
    expect(await db.begin('main', 'one', input)).toMatchObject({ created: false })
    await db.finish('delegate', 'one', { passed: true })
    await db.close()
    await open()
    expect(await db.pending()).toMatchObject([{ sessionId: 'main' }])
    expect(await db.history('delegate')).toMatchObject([{
      state: 'done', jobId: 'job', output: { passed: true }, input: { parent: { sessionId: 'main', turnId: 'one' } },
    }])
    expect(await db.history('main')).toMatchObject([{ state: 'intent', input }])
  })

  it('atomically records a preassigned job ID and returns the original after a restart', async () => {
    const { turn } = await db.begin('local', 'step', {}, 'original')
    expect(turn).toMatchObject({ state: 'accepted', jobId: 'original' })
    await db.close()
    await open()
    expect(await db.begin('local', 'step', {}, 'duplicate')).toEqual({ created: false, turn })
  })

  it('rejects conflicting writes and keeps repeated acknowledgments harmless', async () => {
    await db.begin('__proto__', 'one', {})
    await expect(db.begin('__proto__', 'one', { different: true })).rejects.toThrow('different input')
    await db.handoff('__proto__', 'one', 'abc')
    await db.handoff('__proto__', 'one', 'abc')
    await expect(db.handoff('__proto__', 'one', 'xyz')).rejects.toThrow()
    await db.finish('__proto__', 'one', { passed: false })
    await db.finish('__proto__', 'one', { passed: false })
    await expect(db.finish('__proto__', 'one', { passed: true })).rejects.toThrow()
    expect(await db.begin('__proto__', 'one', {})).toMatchObject({ created: false, turn: { state: 'done' } })
    expect(await db.pending()).toEqual([])
  })

  it('paginates histories in admission order even if turns finish in reverse order', async () => {
    const ids = Array.from({ length: 52 }, (_, i) => String(i))
    for (const id of ids) await db.begin('many', id, {})
    for (const id of [...ids].reverse()) await db.finish('many', id, {})
    expect((await db.history('many')).map(turn => turn.turnId)).toEqual(ids)
  })
})
