import { execFileSync } from 'node:child_process'
import { randomUUID, X509Certificate } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import {
  connectProjectDaemon, connectRemoteProject, startProjectDaemon, startRemoteGateway, DaemonError,
  type RemoteClientOptions, type RemoteGatewayOptions, type RemoteProject, type RemoteRun,
} from '../../src/daemon/index.js'

const root = mkdtempSync(join(tmpdir(), 'flowkit-mtls-'))
function certificate(name: string) {
  const gitSsl = join(process.env.ProgramFiles ?? 'C:/Program Files', 'Git', 'usr', 'bin', 'openssl.exe')
  const ssl = process.platform === 'win32' && existsSync(gitSsl) ? gitSsl : 'openssl'
  const cert = join(root, name + '.crt')
  const key = join(root, name + '.key')
  execFileSync(ssl, ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes',
    '-days', '1', '-subj', '/CN=' + name, '-addext', 'subjectAltName=IP:127.0.0.1', '-keyout', key, '-out', cert],
  { stdio: 'pipe', windowsHide: true })
  const pem = readFileSync(cert)
  return { cert: pem, key: readFileSync(key), fingerprint256: new X509Certificate(pem).fingerprint256 }
}

let server: ReturnType<typeof certificate>
let writer: ReturnType<typeof certificate>
let observer: ReturnType<typeof certificate>
let other: ReturnType<typeof certificate>
beforeAll(() => {
  server = certificate('server')
  writer = certificate('writer')
  observer = certificate('observer')
  other = certificate('other')
}, 20000)
afterAll(() => rmSync(root, { recursive: true, force: true }))

const revision = 'a'.repeat(40)
const turn = (): RemoteRun => ({ kind: 'flow', name: 'review', turnId: randomUUID(), target: 'dev' })

async function setup(cleanup: (fn: () => Promise<void>) => void) {
  const directory = mkdtempSync(join(root, 'project-'))
  const options = { root, directory, version: '1' }
  const daemon = await startProjectDaemon({
    ...options,
    async execute(_, ctx) {
      ctx.label('private tenant')
      ctx.emit('private diagnostic', { token: 'private token' })
      await ctx.ask('private request')
    },
  })
  const client = await connectProjectDaemon(options)
  const prepare = vi.fn<RemoteProject['prepare']>((input, identity) => {
    if (input.name !== 'review' || input.target !== 'dev') throw new Error('private policy')
    return { input, identity }
  })
  const start = vi.spyOn(client, 'start')
  const host: RemoteProject = { version: '1', client, revision: () => revision, prepare }
  const gatewayOptions: RemoteGatewayOptions = {
    tls: { cert: server.cert, key: server.key, ca: Buffer.concat([writer.cert, observer.cert]) },
    directory,
    projects: { first: host, second: { ...host } },
    peers: [
      { id: 'build', fingerprint256: writer.fingerprint256, project: 'first', scopes: ['start', 'observe', 'cancel'] },
      { id: 'review', fingerprint256: observer.fingerprint256, project: 'first', scopes: ['observe'] },
      { id: 'review', fingerprint256: observer.fingerprint256, project: 'second', scopes: ['observe', 'cancel'] },
    ],
  }
  let gateway = await startRemoteGateway(gatewayOptions)
  cleanup(async () => {
    await gateway.close()
    await daemon.close()
  })
  const connect = (peer = writer, overrides: Partial<RemoteClientOptions> = {}) => connectRemoteProject({
    url: 'https://127.0.0.1:' + gateway.port, project: 'first', version: '1', revision,
    tls: { cert: peer.cert, key: peer.key, ca: server.cert }, ...overrides,
  })
  async function restart() {
    await gateway.close()
    gateway = await startRemoteGateway(gatewayOptions)
  }
  return { connect, restart, prepare, start, host, client }
}

it('binds peer identity to the certificate, scopes access and filters private run data', async ({ onTestFinished }) => {
  const { connect, prepare, client } = await setup(onTestFinished)
  const owner = connect()
  const read = connect(observer)
  const isolated = connect(observer, { project: 'second' })
  const input = turn()
  const { id } = await owner.start(input)
  expect(prepare).toHaveBeenCalledWith(input, { peer: 'build', project: 'first', revision })
  await vi.waitFor(async () => expect((await read.get(id)).state).toBe('waiting'))
  const history = await read.events(id, 1)
  expect(history.map(entry => entry.type)).toEqual(['progress', 'progress', 'waiting'])
  expect(JSON.stringify([history, await read.list(), await read.get(id)])).not.toContain('private')
  await expect(read.cancel(id)).rejects.toMatchObject({ status: 403 })
  await expect(read.start(turn())).rejects.toMatchObject({ status: 403 })
  await expect(isolated.list()).resolves.toEqual([])
  await expect(isolated.cancel(id)).rejects.toMatchObject({ status: 404 })
  await expect(isolated.get(id)).rejects.toMatchObject({ status: 404 })
  await expect(isolated.events(id)).rejects.toMatchObject({ status: 404 })
  expect((await client.get(id)).state).toBe('waiting')
  await owner.cancel(id)
  await vi.waitFor(async () => expect((await read.get(id)).state).toBe('cancelled'))
  const local = await client.start('local')
  await expect(owner.cancel(local.id)).rejects.toMatchObject({ status: 404 })
  expect((await owner.list()).map(run => run.id)).toEqual([id])
})

it('rejects insecure endpoints, untrusted certificates, stale callers and disallowed requests', async ({ onTestFinished }) => {
  const { connect, start, host } = await setup(onTestFinished)
  expect(() => connect(writer, { url: 'http://127.0.0.1' })).toThrow('HTTPS')
  await expect(connect(other).list()).rejects.toMatchObject({ status: 503 })
  await expect(connect(writer, { tls: { cert: writer.cert, key: writer.key, ca: other.cert } }).list()).rejects.toMatchObject({ status: 503 })
  await expect(connect(writer, { project: 'second' }).list()).rejects.toMatchObject({ status: 403 })
  await expect(connect(writer, { version: '0' }).start(turn())).rejects.toMatchObject({ status: 409 })
  await expect(connect(writer, { revision: 'main' }).start(turn())).rejects.toMatchObject({ status: 400 })
  await expect(connect(writer, { revision: 'b'.repeat(40) }).start(turn())).rejects.toMatchObject({ status: 409 })
  await expect(connect().start({ ...turn(), name: 'unapproved' })).rejects.toMatchObject({ status: 403, message: 'Remote operation denied.' })
  await expect(connect().start({ ...turn(), source: 'private source' } as RemoteRun)).rejects.toMatchObject({ status: 400 })
  host.revision = () => { throw new DaemonError('private file') }
  await expect(connect().start(turn())).rejects.not.toThrow('private file')
  expect(start).not.toHaveBeenCalled()
})

it('deduplicates concurrent or repeated submissions across restarts and refuses changed turns', async ({ onTestFinished }) => {
  const { connect, start, restart } = await setup(onTestFinished)
  const input = turn()
  const [one, two] = await Promise.all([connect().start(input), connect().start(input)])
  expect(two.id).toBe(one.id)
  await restart()
  expect((await connect().start({ ...input, turnId: input.turnId.toUpperCase() })).id).toBe(one.id)
  await expect(connect().start({ ...input, target: 'other' })).rejects.toMatchObject({ status: 409 })
  expect(start).toHaveBeenCalledTimes(1)
})

it('never submits again when the local daemon lost its response', async ({ onTestFinished }) => {
  const { connect, start, restart } = await setup(onTestFinished)
  start.mockRejectedValueOnce(new Error('private operation'))
  const input = turn()
  await expect(connect().start(input)).rejects.toThrow('Submission uncertain')
  await restart()
  await expect(connect().start(input)).rejects.toThrow('Submission uncertain')
  expect(start).toHaveBeenCalledTimes(1)
})
