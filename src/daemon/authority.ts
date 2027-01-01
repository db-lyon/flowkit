import { createHash, randomUUID } from 'node:crypto'
import { lstatSync, mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import { newToken, tokensMatch, writePrivateRecord } from './transport.js'
import { DaemonError } from './types.js'

const mode = z.enum(['read', 'plan', 'execute'])
const effect = z.enum([...mode.options, 'control'])
const choice = z.enum(['once', 'session', 'persistent', 'deny'])
const actorId = z.union([z.literal('owner'), z.uuidv4()])
const operationName = z.string().regex(/^[A-Za-z][A-Za-z0-9._:/-]{0,127}$/)
const hash = z.string().regex(/^[0-9a-f]{64}$/)
const time = z.int().nonnegative()
const client = z.strictObject({
  remainingRuns: z.int().nonnegative().optional(),
  id: z.uuidv4(), parent: actorId, mode, digest: hash, createdAt: time, expiresAt: time,
})
const approval = z.strictObject({
  id: z.uuidv4(), actor: z.uuidv4(), operation: operationName, fingerprint: hash,
  createdAt: time, expiresAt: time, decision: z.enum(['pending', ...choice.options]),
  session: z.uuidv4().optional(),
})
const event = z.strictObject({
  at: time, actor: actorId, operation: operationName, effect,
  outcome: z.enum(['allowed', 'blocked', 'pending', ...choice.options]),
  id: z.uuidv4().optional(), fingerprint: hash.optional(),
})
const state = z.strictObject({
  version: z.literal(1), clients: z.array(client).max(1024),
  approvals: z.array(approval).max(4096), audit: z.array(event).max(1000),
})
export type AccessMode = z.infer<typeof mode>
export type AccessEffect = z.infer<typeof effect>
type State = z.infer<typeof state>
type Event = z.infer<typeof event>
type Client = z.infer<typeof client>

function digest(text: string) {
  return createHash('sha256').update(text).digest('hex')
}

function invalid(): never { throw new DaemonError('Invalid daemon authorization state.', 500) }
function badInput(): never { throw new DaemonError('Invalid authorization request.', 400) }
function forbidden(): never { throw new DaemonError('Forbidden.', 403) }
function permits(granted: AccessMode, requested: AccessEffect) {
  return effect.options.indexOf(requested) <= mode.options.indexOf(granted)
}

// Issuance order makes a missing parent, a cycle or an increase in authority invalid.
function validate(data: State) {
  const clients = new Map<string, Client>()
  const tokens = new Set<string>()
  for (const item of data.clients) {
    const parent = clients.get(item.parent)
    if (item.parent !== 'owner' && (!parent || !permits(parent.mode, item.mode) ||
      parent.expiresAt < item.expiresAt || parent.createdAt > item.createdAt)) invalid()
    if (clients.has(item.id) || tokens.has(item.digest) || item.expiresAt <= item.createdAt) invalid()
    clients.set(item.id, item)
    tokens.add(item.digest)
  }
  const ids = new Set<string>()
  const keys = new Set<string>()
  for (const request of data.approvals) {
    const subject = clients.get(request.actor)
    const key = [request.actor, request.operation, request.fingerprint].join(' ')
    if (!subject || subject.mode !== 'execute' || subject.expiresAt !== request.expiresAt ||
      request.createdAt < subject.createdAt || request.createdAt >= request.expiresAt ||
      (request.decision === 'session') !== (request.session !== undefined) ||
      ids.has(request.id) || keys.has(key)) invalid()
    ids.add(request.id)
    keys.add(key)
  }
}

/** One synchronous writer per project daemon. Commit before returning permission to the caller. */
export class SessionAuthority {
  private readonly file: string
  private readonly session = randomUUID()
  private saved = false

  constructor(private readonly dir: string) {
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    this.file = join(dir, 'authority.json')
    this.read()
  }

  private read(): State {
    const dir = lstatSync(this.dir)
    if (!dir.isDirectory() || (process.getuid && (dir.uid !== process.getuid() || (dir.mode & 0o077)))) invalid()
    const file = lstatSync(this.file, { throwIfNoEntry: false })
    if (!file) {
      if (this.saved) invalid()
      return { version: 1, clients: [], approvals: [], audit: [] }
    }
    if (!file.isFile() || file.nlink !== 1 ||
      (process.getuid && (file.uid !== process.getuid() || (file.mode & 0o077)))) invalid()
    let data: State
    try { data = state.parse(JSON.parse(readFileSync(this.file, 'utf8'))) }
    catch { invalid() }
    validate(data)
    this.saved = true
    const now = Date.now()
    data.clients = data.clients.filter(item => item.expiresAt > now)
    data.approvals = data.approvals.filter(item => item.expiresAt > now &&
      (item.decision !== 'session' || item.session === this.session))
    return data
  }

  private record(data: State, detail: Omit<Event, 'at'>) {
    data.audit.push({ at: Date.now(), ...detail })
    if (data.audit.length > 1000) data.audit.shift()
    writePrivateRecord(this.file, data)
    this.saved = true
  }

  private subject(data: State, actor: string) {
    const subject = data.clients.find(item => item.id === actor)
    if (!subject || subject.createdAt > Date.now() || subject.expiresAt <= Date.now()) forbidden()
    return subject
  }

  private management(actor: string, operation: string) {
    const data = this.read()
    if (actor !== 'owner') {
      this.subject(data, actor)
      this.record(data, { actor, effect: 'control', operation, outcome: 'blocked' })
      forbidden()
    }
    return data
  }

  authenticate(token: string): string {
    if (!hash.safeParse(token).success) forbidden()
    const presented = digest(token)
    const data = this.read()
    const subject = data.clients.find(item => tokensMatch(presented, item.digest))
    if (!subject) forbidden()
    return this.subject(data, subject.id).id
  }

  assertActive(actor: string): void {
    if (actor !== 'owner') this.subject(this.read(), actor)
  }

  whoami(actor: string): { id: string; mode: 'owner' | AccessMode } {
    return { id: actor, mode: actor === 'owner' ? 'owner' : this.subject(this.read(), actor).mode }
  }

  issue(actor: string, requested: AccessMode, ttlMs: number, maxRuns?: number) {
    if (maxRuns !== undefined && (requested !== 'execute' || !Number.isSafeInteger(maxRuns) || maxRuns < 1)) badInput()
    const data = this.read()
    const parent = actor === 'owner' ? undefined : this.subject(data, actor)
    const now = Date.now()
    if (!mode.safeParse(requested).success || !Number.isSafeInteger(ttlMs) ||
      ttlMs <= 0 || !Number.isSafeInteger(now + ttlMs)) badInput()
    if (parent && (!permits(parent.mode, requested) || parent.expiresAt <= now)) {
      this.record(data, { actor, effect: requested, operation: 'issue', outcome: 'blocked' })
      forbidden()
    }
    if (data.clients.length >= 1024) throw new DaemonError('Too many active clients.', 429)
    const id = randomUUID()
    const token = newToken()
    const expiresAt = Math.min(now + ttlMs, parent?.expiresAt ?? Infinity)
    data.clients.push({ id, parent: actor, mode: requested, digest: digest(token), createdAt: now, expiresAt, remainingRuns: maxRuns })
    this.record(data, { actor, effect: requested, operation: 'issue', id, outcome: 'allowed' })
    return { id, token }
  }

  revoke(actor: string, id: string): void {
    const data = this.management(actor, 'revoke')
    if (!z.uuidv4().safeParse(id).success) badInput()
    const removed = new Set([id])
    for (const item of data.clients) if (removed.has(item.parent)) removed.add(item.id)
    data.clients = data.clients.filter(item => !removed.has(item.id))
    data.approvals = data.approvals.filter(item => !removed.has(item.actor))
    this.record(data, { actor, effect: 'control', operation: 'revoke', id, outcome: 'allowed' })
  }

  private budgets(data: State, subject: Client) {
    const clients = new Map(data.clients.map(item => [item.id, item]))
    const limits: Client[] = []
    for (let item: Client | undefined = subject; item; item = clients.get(item.parent)) {
      if (item.remainingRuns !== undefined) limits.push(item)
    }
    return limits
  }

  budget(actor: string) {
    const data = this.read()
    const limits = actor === 'owner' ? [] : this.budgets(data, this.subject(data, actor))
    return { remainingRuns: limits.length ? Math.min(...limits.map(item => item.remainingRuns!)) : null }
  }

  list(actor: string): Omit<Client, 'digest'>[] {
    const data = this.management(actor, 'list')
    const remaining = new Map<string, number>()
    return data.clients.map(({ digest: _, remainingRuns, ...visible }) => {
      const count = Math.min(remainingRuns ?? Infinity, remaining.get(visible.parent) ?? Infinity)
      remaining.set(visible.id, count)
      return Number.isFinite(count) ? { ...visible, remainingRuns: count } : visible
    })
  }

  audit(actor: string) {
    return this.management(actor, 'audit').audit
  }

  pending(actor: string) {
    return this.management(actor, 'pending').approvals.filter(item => item.decision === 'pending')
  }

  decide(actor: string, id: string, decision: z.infer<typeof choice>): void {
    const data = this.management(actor, 'decide')
    if (!z.uuidv4().safeParse(id).success || !choice.safeParse(decision).success) badInput()
    const request = data.approvals.find(item => item.id === id && item.decision === 'pending')
    if (!request) throw new DaemonError('Approval is no longer pending.', 409)
    this.subject(data, request.actor)
    request.decision = decision
    if (decision === 'session') request.session = this.session
    const { operation, fingerprint } = request
    this.record(data, { actor, effect: 'execute', operation, fingerprint, id, outcome: decision })
  }

  /** The host supplies a stable, public operation name and a fingerprint of the exact invocation. */
  check(actor: string, requested: AccessEffect, operation: string, fingerprint: string, commit = true): void {
    if (!effect.safeParse(requested).success || !operationName.safeParse(operation).success ||
      typeof fingerprint !== 'string' || !fingerprint.length) badInput()
    const data = this.read()
    const subject = actor === 'owner' ? undefined : this.subject(data, actor)
    const detail = { actor, effect: requested, operation, fingerprint: digest(fingerprint) }
    if (subject && !permits(subject.mode, requested)) {
      this.record(data, { ...detail, outcome: 'blocked' })
      forbidden()
    }
    if (!subject || requested !== 'execute') {
      this.record(data, { ...detail, outcome: 'allowed' })
      return
    }
    const limits = this.budgets(data, subject)
    if (limits.some(item => item.remainingRuns === 0)) {
      this.record(data, { ...detail, outcome: 'blocked' })
      throw new DaemonError('Session run limit reached.', 429)
    }
    let request = data.approvals.find(item => item.actor === actor && item.operation === operation &&
      item.fingerprint === detail.fingerprint)
    if (!request) {
      if (data.approvals.length >= 4096) throw new DaemonError('Too many authorization requests.', 429)
      const createdAt = Date.now()
      if (createdAt >= subject.expiresAt) forbidden()
      request = { id: randomUUID(), actor, operation, fingerprint: detail.fingerprint,
        createdAt, expiresAt: subject.expiresAt, decision: 'pending' }
      data.approvals.push(request)
    }
    const { id, decision } = request
    if (decision === 'pending') {
      this.record(data, { ...detail, id, outcome: 'pending' })
      throw new DaemonError('Owner approval pending. Request ' + id + '.', 403)
    }
    if (decision === 'deny') {
      this.record(data, { ...detail, id, outcome: 'blocked' })
      forbidden()
    }
    if (!commit) return
    for (const item of limits) item.remainingRuns = item.remainingRuns! - 1
    if (decision === 'once') data.approvals.splice(data.approvals.indexOf(request), 1)
    this.record(data, { ...detail, id, outcome: 'allowed' })
  }
}
