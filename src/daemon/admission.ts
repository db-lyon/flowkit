import { z } from 'zod'
import { createHash } from 'node:crypto'
import { SessionAuthority } from './authority.js'
import { encode } from './rpc.js'
import { DaemonError, type DaemonOptions, type RunContext } from './types.js'

const command = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('whoami') }),
  z.strictObject({ kind: z.literal('preview'), input: z.unknown() }),
  z.strictObject({ kind: z.literal('issue'), mode: z.enum(['read', 'plan', 'execute']), ttlMs: z.int().positive() }),
  z.strictObject({ kind: z.literal('list') }),
  z.strictObject({ kind: z.literal('pending') }),
  z.strictObject({ kind: z.literal('audit') }),
  z.strictObject({ kind: z.literal('revoke'), id: z.uuid() }),
  z.strictObject({ kind: z.literal('decide'), id: z.uuid(), decision: z.enum(['once', 'session', 'persistent', 'deny']) }),
])

export class Admission {
  private readonly authority: SessionAuthority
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
      case 'issue': return this.authority.issue(actor, input.mode, input.ttlMs)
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
    if (actor === 'owner') {
      this.check(actor, method, method !== 'inspect')
      return undefined
    }
    const { effect, operation, binding } = await this.options.access!(method, input)
    const request = this.fingerprint(method, binding, input)
    this.authority.check(actor, effect, operation, request)
    return binding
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
