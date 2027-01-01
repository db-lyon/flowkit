import { z } from 'zod'
import { createHash } from 'node:crypto'
import { SessionAuthority } from './authority.js'
import { SessionClaims } from './claims.js'
import { encode } from './rpc.js'
import { DaemonError, type DaemonOptions, type RunContext } from './types.js'

const command = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('whoami') }),
  z.strictObject({ kind: z.literal('preview'), input: z.unknown() }),
  z.strictObject({ kind: z.literal('issue'), mode: z.enum(['read', 'plan', 'execute']), ttlMs: z.int().positive(), maxRuns: z.int().positive().optional() }),
  z.strictObject({ kind: z.literal('budget') }),
  z.strictObject({ kind: z.literal('leases') }),
  z.strictObject({ kind: z.literal('reserve'), resource: z.string(), actor: z.uuidv4(), ttlMs: z.int().positive() }),
  z.strictObject({ kind: z.literal('transfer'), id: z.uuidv4(), actor: z.uuidv4() }),
  z.strictObject({ kind: z.literal('release'), id: z.uuidv4() }),
  z.strictObject({ kind: z.literal('list') }),
  z.strictObject({ kind: z.literal('pending') }),
  z.strictObject({ kind: z.literal('audit') }),
  z.strictObject({ kind: z.literal('revoke'), id: z.uuid() }),
  z.strictObject({ kind: z.literal('decide'), id: z.uuid(), decision: z.enum(['once', 'session', 'persistent', 'deny']) }),
])

export class Admission {
  private readonly authority: SessionAuthority
  private readonly claims = new SessionClaims(actor => {
    try { return this.authority.whoami(actor).mode === 'execute' }
    catch (error) {
      if (error instanceof DaemonError && error.status === 403) return false
      throw error
    }
  })
  private readonly live = new Set<() => void>()

  constructor(directory: string, private options: DaemonOptions) {
    this.authority = new SessionAuthority(directory)
  }

  authenticate(header?: string) {
    if (!header?.startsWith('Bearer session.')) throw new DaemonError('Forbidden.', 403)
    return this.authority.authenticate(header.slice('Bearer session.'.length))
  }

  manage(actor: string, raw: unknown) {
    const result = command.safeParse(raw)
    if (!result.success) throw new DaemonError('Invalid session command.', 400)
    const input = result.data
    switch (input.kind) {
      case 'whoami': return this.authority.whoami(actor)
      case 'preview': {
        this.check(actor, 'preview', true)
        return this.preview(input.input)
      }
      case 'list': return this.authority.list(actor)
      case 'audit': return this.authority.audit(actor)
      case 'pending': return this.authority.pending(actor)
      case 'issue': return this.authority.issue(actor, input.mode, input.ttlMs, input.maxRuns)
      case 'budget': return this.authority.budget(actor)
      case 'leases':
        this.check(actor, input.kind, true)
        return this.claims.list()
      case 'reserve':
        this.check(actor, input.kind, true)
        return this.claims.reserve(input.resource, input.actor, input.ttlMs)
      case 'transfer':
        this.check(actor, input.kind, true)
        return this.claims.transfer(input.id, input.actor)
      case 'release':
        this.check(actor, input.kind, true)
        return this.claims.release(input.id)
      case 'decide': this.authority.decide(actor, input.id, input.decision); return null
      case 'revoke':
        this.authority.revoke(actor, input.id)
        for (const check of [...this.live]) check()
        return null
    }
  }

  check(actor: string, operation: string, control = false) {
    this.authority.check(actor, control ? 'control' : 'read', operation, operation)
  }

  private fingerprint(method: string, binding: string | undefined, input: unknown) {
    return JSON.stringify([this.options.version, method, binding, encode(input)])
  }

  private async preview(input: unknown) {
    const { effect, operation, binding } = await this.options.access!('start', input)
    const fingerprint = createHash('sha256').update(this.fingerprint('start', binding, input)).digest('hex')
    return { effect, operation, fingerprint }
  }

  async admit(actor: string, method: 'start' | 'inspect' | 'invoke', input: unknown) {
    const claim = (id: string) => {
      this.assert(actor)
      const resources = method === 'inspect' ? [] : this.options.resources?.(method, input) ?? []
      return resources.length ? this.claims.claim(actor, id, resources) : () => {}
    }
    if (actor === 'owner') {
      this.check(actor, method, method !== 'inspect')
      return { binding: undefined, claim }
    }
    const { effect, operation, binding } = await this.options.access!(method, input)
    const request = this.fingerprint(method, binding, input)
    const deferred = effect === 'execute' && method !== 'inspect'
    this.authority.check(actor, effect, operation, request, !deferred)
    return { binding, claim: (id: string) => {
      const release = claim(id)
      try {
        if (deferred) this.authority.check(actor, effect, operation, request)
        else this.assert(actor)
        return release
      } catch (error) { release(); throw error }
    } }
  }

  assert(actor: string) { this.authority.assertActive(actor) }

  follow(actor: string, stop: () => void) {
    if (actor === 'owner') return () => {}
    const check = () => {
      try { this.assert(actor) }
      catch { cleanup(); stop() }
    }
    const cleanup = () => {
      clearInterval(timer)
      this.live.delete(check)
    }
    const timer = setInterval(check, 250)
    timer.unref()
    this.live.add(check)
    check()
    return cleanup
  }

  async run<T>(actor: string, ctx: RunContext, cancel: () => void, work: (context: RunContext) => Promise<T>) {
    const cleanup = this.follow(actor, cancel)
    try {
      const assertActive = () => { ctx.signal.throwIfAborted(); this.assert(actor) }
      assertActive()
      const value = await work({ ...ctx, actor, assertActive })
      assertActive()
      return value
    } finally { cleanup() }
  }
}
