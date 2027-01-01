import { linkSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { SessionAuthority } from '../../src/daemon/authority.js'
import { DaemonError } from '../../src/daemon/types.js'

let dir: string
let file: string
let auth: SessionAuthority
const owner = 'owner'
const ttl = 60_000
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'flowkit-authority-'))
  file = join(dir, 'authority.json')
  auth = new SessionAuthority(dir)
})
afterEach(() => {
  vi.useRealTimers()
  rmSync(dir, { recursive: true, force: true })
})

function denied(action: () => unknown) {
  expect(action).toThrow(expect.objectContaining({ status: 403 }))
}

it('charges a single budget across siblings, restarts and revoked children', () => {
  const parent = auth.issue(owner, 'execute', ttl, 2)
  const left = auth.issue(parent.id, 'execute', ttl, 1)
  const right = auth.issue(parent.id, 'execute', ttl, 50)
  for (const { id } of [left, right]) auth.decide(owner, request(id), 'persistent')
  const spend = (id: string) => auth.check(id, 'execute', 'run', 'private request')
  expect(auth.budget(right.id).remainingRuns).toBe(2)
  spend(left.id)
  expect(() => spend(left.id)).toThrow(/limit/)
  auth.revoke(owner, left.id)
  auth = new SessionAuthority(dir)
  expect(auth.budget(right.id).remainingRuns).toBe(1)
  spend(right.id)
  expect(() => spend(right.id)).toThrow(/limit/)
  expect(auth.budget(parent.id).remainingRuns).toBe(0)
  expect(auth.list(owner).every(item => item.remainingRuns === 0)).toBe(true)
  expect(() => auth.issue(owner, 'plan', ttl, 2)).toThrow()
  expect(() => auth.issue(owner, 'execute', ttl, 0)).toThrow()
})

function request(actor: string, fingerprint = 'private request') {
  denied(() => auth.check(actor, 'execute', 'run', fingerprint))
  const pending = auth.pending(owner).at(-1)!
  expect(() => auth.check(actor, 'execute', 'run', fingerprint)).toThrow(pending.id)
  return pending.id
}

it('issues opaque credentials with strictly bounded authority and expiry', () => {
  vi.useFakeTimers()
  const parent = auth.issue(owner, 'plan', ttl)
  expect(auth.whoami(owner)).toEqual({ id: owner, mode: 'owner' })
  expect(auth.whoami(auth.authenticate(parent.token))).toEqual({ id: parent.id, mode: 'plan' })
  expect(parent.token).toMatch(/^[0-9a-f]{64}$/)
  denied(() => auth.issue(parent.id, 'execute', ttl))
  const child = auth.issue(parent.id, 'read', ttl * 2)
  const grandchild = auth.issue(child.id, 'read', 100)
  auth.check(parent.id, 'plan', 'preview', 'test')
  auth.check(child.id, 'read', 'inspect', 'test')
  denied(() => auth.check(child.id, 'plan', 'preview', 'test'))
  denied(() => auth.check(parent.id, 'execute', 'run', 'test'))
  expect(auth.pending(owner)).toEqual([])
  vi.advanceTimersByTime(100)
  denied(() => auth.authenticate(grandchild.token))
  expect(auth.list(owner)).toHaveLength(2)
  vi.advanceTimersByTime(ttl - 100)
  denied(() => auth.assertActive(child.id))
  denied(() => auth.authenticate(parent.token))
  expect(auth.list(owner)).toEqual([])
})

it('protects the management operations and cascades revocation through delegations and approvals', () => {
  const parent = auth.issue(owner, 'execute', ttl)
  const child = auth.issue(parent.id, 'execute', ttl)
  const other = auth.issue(owner, 'read', ttl)
  const id = request(child.id)
  auth.check(owner, 'control', 'revoke', 'test')
  for (const action of [
    () => auth.check(parent.id, 'control', 'revoke', 'test'),
    () => auth.list(parent.id), () => auth.pending(parent.id), () => auth.audit(parent.id),
    () => auth.revoke(parent.id, child.id), () => auth.decide(parent.id, id, 'persistent'),
  ]) denied(action)
  auth.revoke(owner, parent.id)
  auth = new SessionAuthority(dir)
  denied(() => auth.authenticate(child.token))
  denied(() => auth.assertActive(child.id))
  denied(() => auth.issue(parent.id, 'read', ttl))
  expect(auth.list(owner).map(item => item.id)).toEqual([other.id])
  expect(auth.pending(owner)).toEqual([])
  expect(() => auth.decide(owner, id, 'once')).toThrow(DaemonError)
})

it('deduplicates pending requests across restart and consumes once before returning', () => {
  const client = auth.issue(owner, 'execute', ttl)
  const id = request(client.id)
  auth = new SessionAuthority(dir)
  expect(auth.authenticate(client.token)).toBe(client.id)
  expect(request(client.id)).toBe(id)
  expect(auth.pending(owner)).toHaveLength(1)
  auth.decide(owner, id, 'once')
  expect(() => auth.decide(owner, id, 'persistent')).toThrow(DaemonError)
  auth = new SessionAuthority(dir)
  auth.check(client.id, 'execute', 'run', 'private request')
  auth = new SessionAuthority(dir)
  expect(request(client.id)).not.toBe(id)
})

it('matches grants on the identity, operation and invocation and clears session grants on restart', () => {
  const { id } = auth.issue(owner, 'execute', ttl)
  const second = auth.issue(owner, 'execute', ttl)
  auth.decide(owner, request(id), 'session')
  auth.check(id, 'execute', 'run', 'private request')
  auth.check(id, 'execute', 'run', 'private request')
  denied(() => auth.check(second.id, 'execute', 'run', 'private request'))
  denied(() => auth.check(id, 'execute', 'other', 'private request'))
  auth.decide(owner, request(id, 'another'), 'persistent')
  auth.decide(owner, request(id, 'blocked'), 'deny')
  auth = new SessionAuthority(dir)
  auth.check(id, 'execute', 'run', 'another')
  auth.check(id, 'execute', 'run', 'another')
  denied(() => auth.check(id, 'execute', 'run', 'blocked'))
  expect(auth.pending(owner)).toHaveLength(2)
  denied(() => auth.check(id, 'execute', 'run', 'private request'))
  expect(auth.pending(owner)).toHaveLength(3)
})

it('keeps tokens and request content out of the state and visible metadata', () => {
  const client = auth.issue(owner, 'execute', ttl)
  const id = request(client.id)
  auth.decide(owner, id, 'persistent')
  auth.check(client.id, 'execute', 'run', 'private request')
  const raw = readFileSync(file, 'utf8')
  expect(raw).not.toContain(client.token)
  expect(raw).not.toContain('private request')
  expect(JSON.stringify([auth.list(owner), auth.pending(owner), auth.audit(owner)])).not.toContain(JSON.parse(raw).clients[0].digest)
  expect(auth.audit(owner).map(item => item.outcome)).toEqual(['allowed', 'pending', 'pending', 'persistent', 'allowed'])
})

it('cannot reuse a session approval after another instance records a denial', () => {
  const { id } = auth.issue(owner, 'execute', ttl)
  auth.decide(owner, request(id), 'session')
  const previous = auth
  auth = new SessionAuthority(dir)
  auth.decide(owner, request(id), 'deny')
  denied(() => previous.check(id, 'execute', 'run', 'private request'))
  expect(auth.pending(owner)).toEqual([])
})

it('expires pending requests and persistent approvals with the delegated identity', () => {
  vi.useFakeTimers()
  const { id } = auth.issue(owner, 'execute', ttl)
  auth.decide(owner, request(id), 'persistent')
  const pending = request(id, 'other')
  vi.advanceTimersByTime(ttl)
  denied(() => auth.check(id, 'execute', 'run', 'private request'))
  expect(auth.pending(owner)).toEqual([])
  expect(() => auth.decide(owner, pending, 'once')).toThrow(DaemonError)
})

it('rejects malformed input without authorizing an operation', () => {
  for (const ttlMs of [0, -1, 0.5, Infinity, Number.MAX_SAFE_INTEGER])
    expect(() => auth.issue(owner, 'execute', ttlMs)).toThrow(DaemonError)
  expect(() => auth.issue(owner, 'owner' as never, 1000)).toThrow(DaemonError)
  const { id } = auth.issue(owner, 'execute', ttl)
  denied(() => auth.authenticate(id))
  denied(() => auth.authenticate(owner))
  denied(() => auth.authenticate('0'.repeat(64)))
  expect(() => auth.check(id, 'unknown' as never, 'run', 'arg')).toThrow(DaemonError)
  expect(() => auth.check(id, 'read', 'private\ninput', 'arg')).toThrow(DaemonError)
  expect(() => auth.check(id, 'execute', 'run', '')).toThrow(DaemonError)
  const pending = request(id)
  expect(() => auth.decide(owner, pending, 'always' as never)).toThrow(DaemonError)
  expect(auth.pending(owner)).toHaveLength(1)
})

it('fails closed on broken state, linked records and escalated descendants', () => {
  const client = auth.issue(owner, 'read', ttl)
  auth.issue(client.id, 'read', ttl)
  const state = JSON.parse(readFileSync(file, 'utf8'))
  state.clients[1].mode = 'execute'
  for (const raw of ['{', '{}', JSON.stringify(state)]) {
    writeFileSync(file, raw)
    expect(() => new SessionAuthority(dir)).toThrow(DaemonError)
    expect(() => auth.authenticate(client.token)).toThrow(DaemonError)
  }
  state.clients[1].mode = 'read'
  writeFileSync(file, JSON.stringify(state))
  linkSync(file, join(dir, 'linked'))
  expect(() => new SessionAuthority(dir)).toThrow(DaemonError)
})
