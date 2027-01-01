import { expect, it } from 'vitest'
import { ResourceLeaseRegistry, resolveLeaseConfig } from '../../src/daemon/leases.js'

const alice = { id: 'a', label: 'Alice' }
const bob = { id: 'b', label: 'Bob' }

it('isolates scopes and refuses an entire batch if one resource is held', () => {
  const leases = new ResourceLeaseRegistry()
  leases.acquire('one', ['x'], alice)
  leases.acquire('two', ['x'], bob)
  expect(() => leases.acquire('one', ['y', 'x'], bob)).toThrow()
  expect(leases.list('one')).toMatchObject([{ path: 'x', holder: 'a' }])
  expect(leases.release('b', 'one')).toEqual([])
  expect(leases.conflict('one', ['x'], 'a')).toBeNull()
  expect(leases.releaseHolder('a')).toBe(1)
  expect(leases.list()).toMatchObject([{ scope: 'two', holder: 'b' }])
})

it('honors explicit renewals and expires leases at the deadline', () => {
  let now = 100
  const leases = new ResourceLeaseRegistry()
  leases.now = () => now
  leases.acquire('one', ['x'], alice, 1, true)
  now += 100
  leases.acquire('one', ['x'], alice, 10)
  expect(leases.acquire('one', ['x'], alice, 1, true)).toMatchObject([
    { acquiredAt: 100, expiresAt: 10200, implicit: false },
  ])
  now = 10200
  expect(leases.acquire('one', ['x'], bob, 1, true)).toMatchObject([
    { holder: 'b', acquiredAt: now, implicit: true },
  ])
})

it('uses host normalization, overlap rules and error types', () => {
  const leases = new ResourceLeaseRegistry({
    normalize: path => path.trim() || null,
    key: path => path.toLowerCase(),
    overlaps: (a, b) => b.startsWith(a + '/'),
    invalidPath: path => new RangeError(path),
    conflictError: lease => new Error(lease.holderLabel),
  })
  expect(() => leases.acquire('one', ['y', ' '], alice)).toThrow(RangeError)
  leases.acquire('one', [' team '], alice)
  expect(() => leases.acquire('one', ['team/x'], bob)).toThrow('Alice')
  expect(leases.release('a', 'one', [' TEAM '])).toHaveLength(1)
  expect(leases.list()).toEqual([])
})

it('bounds durations and only enables implicit leases in auto mode for shared sessions', () => {
  const leases = new ResourceLeaseRegistry()
  expect(leases.implicit).toBe(false)
  leases.liveSessions = () => 2
  expect(leases.implicit).toBe(true)
  leases.config = resolveLeaseConfig({ mode: 'off', ttlSeconds: 1e9 })
  expect(leases.config.ttlSeconds).toBe(86400)
  expect(leases.enforcing).toBe(false)
  expect(leases.implicit).toBe(false)
})
