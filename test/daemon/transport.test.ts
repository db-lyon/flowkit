import { once } from 'node:events'
import { mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { connect } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import {
  drainInflight, EventLog, listenLoopback, liveStartLock, newToken,
  readDiscovery, releaseStartLock, removeDiscovery, tokensMatch,
  tryTakeStartLock, waitForStartTurn, writeDiscovery,
} from '../../src/daemon/transport.js'

function tempFile(cleanup: (callback: () => void) => void) {
  const dir = mkdtempSync(join(tmpdir(), 'flowkit-daemon-'))
  cleanup(() => rmSync(dir, { recursive: true, force: true }))
  return join(dir, 'daemon.json')
}

it('binds loopback exclusively and flushes the shutdown response before closing', async ({ onTestFinished }) => {
  const listener = await listenLoopback((_, response) => {
    void listener.close()
    setImmediate(() => response.end('stopped'))
  })
  onTestFinished(() => listener.close())
  expect(listener.server.address()).toMatchObject({ address: '127.0.0.1', port: listener.port })
  await expect(listenLoopback(() => {}, { port: listener.port })).rejects.toMatchObject({ code: 'EADDRINUSE' })
  const response = await fetch('http://127.0.0.1:' + listener.port)
  expect(await response.text()).toBe('stopped')
  expect(listener.close()).toBe(listener.close())
  await listener.close()
  expect(listener.server.listening).toBe(false)
})

it('bounds shutdown even when an upgraded connection never closes', async ({ onTestFinished }) => {
  const listener = await listenLoopback(() => {}, {
    onUpgrade: (_, socket) => { socket.write('HTTP/1.1 101 Switching Protocols\r\n\r\n') },
    closeTimeoutMs: 20,
  })
  onTestFinished(() => listener.close())
  const socket = connect(listener.port, '127.0.0.1')
  onTestFinished(() => { socket.destroy() })
  const closed = once(socket, 'close')
  socket.write('GET / HTTP/1.1\r\nHost: localhost\r\nConnection: Upgrade\r\nUpgrade: test\r\n\r\n')
  await once(socket, 'data')
  await listener.close()
  await closed
})

it('compares non-empty tokens as bytes', () => {
  const token = newToken()
  expect(token).toMatch(/^[0-9a-f]{64}$/)
  expect(tokensMatch(token, token)).toBe(true)
  expect(tokensMatch('é', 'e')).toBe(false)
  expect(tokensMatch('a', 'b')).toBe(false)
  expect(tokensMatch(undefined, token)).toBe(false)
  expect(tokensMatch('', '')).toBe(false)
})

it('replaces the private discovery record and keeps the successor on old daemon shutdown', ({ onTestFinished }) => {
  const file = tempFile(onTestFinished)
  const record = { pid: 2, port: 2222, token: newToken(), version: 'v2' }
  writeDiscovery(file, { ...record, pid: 1 })
  writeDiscovery(file, record)
  removeDiscovery(file, 1)
  expect(readDiscovery(file)).toEqual(record)
  expect(readdirSync(join(file, '..'))).toEqual(['daemon.json'])
  if (process.platform !== 'win32') expect(statSync(file).mode & 0o777).toBe(0o600)
  removeDiscovery(file, 2)
  expect(readDiscovery(file)).toBeNull()
  for (const bad of ['{', JSON.stringify({ ...record, port: 99999 }), JSON.stringify({ ...record, token: '' })]) {
    writeFileSync(file, bad)
    expect(readDiscovery(file)).toBeNull()
  }
})

it('defers when another starter published between checking and acquiring the start lock', async ({ onTestFinished }) => {
  const file = tempFile(onTestFinished)
  const record = { pid: 3 }
  let reads = 0
  const turn = await waitForStartTurn(file, async () => ++reads === 1 ? null : record, () => true, { pid: 2 })
  expect(turn).toEqual({ action: 'defer', live: record })
  expect(liveStartLock(file, { isAlive: () => true })).toBeNull()
})

it('releases the lock if reading the record after acquisition fails', async ({ onTestFinished }) => {
  const file = tempFile(onTestFinished)
  let reads = 0
  await expect(waitForStartTurn(file, async () => {
    if (++reads === 2) throw new Error('read failed')
    return null
  }, () => true)).rejects.toThrow('read failed')
  expect(liveStartLock(file)).toBeNull()
})

it('respects an active lock and reclaims it when the owner exits', ({ onTestFinished }) => {
  const file = tempFile(onTestFinished)
  const alive = () => true
  expect(tryTakeStartLock(file, { pid: 1 })).toBe(true)
  expect(tryTakeStartLock(file, { pid: 2, isAlive: alive })).toBe(false)
  expect(tryTakeStartLock(file, { pid: 2, isAlive: () => false })).toBe(true)
  releaseStartLock(file, 1)
  expect(liveStartLock(file, { isAlive: alive })?.pid).toBe(2)
  releaseStartLock(file, 2)
  expect(liveStartLock(file, { isAlive: alive })).toBeNull()
})

it('isolates subscribers and reports gaps in bounded event replay', () => {
  const log = new EventLog<'ready'>(2)
  const received: string[] = []
  log.subscribe(() => { throw new Error('subscriber failed') })
  const unsubscribe = log.subscribe(event => received.push(event.type))
  log.publish('ready')
  log.publishFor('host', 'started')
  unsubscribe()
  const third = log.publish('ready')
  const fourth = log.publishFor('host', 'stopped')
  expect(received).toEqual(['ready', 'host.started'])
  expect(log.since(1)).toEqual({ events: [third, fourth], gap: true })
  expect(log.since(2).gap).toBe(false)
  expect(log.since(log.lastId).events).toEqual([])
})

it('reports whether in-flight requests drained before the deadline', async () => {
  let count = 1
  expect(await drainInflight(() => count, 5000, async () => { count-- })).toBe(true)
  expect(await drainInflight(() => 1, 0)).toBe(false)
})
