import { randomUUID } from 'node:crypto'
import { readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DaemonError, type DaemonOptions, type Decision, type RunContext, type RunEvent, type RunSnapshot } from './types.js'

type RecordFile = { run: RunSnapshot; events: RunEvent[] }
type Pending = { resolve(answer: Decision): void; timer: NodeJS.Timeout }
type Active = { record: RecordFile; abort: AbortController; pending?: Pending; done?: Promise<void> }

const now = () => new Date().toISOString()
const live = new Set(['running', 'waiting', 'cancelling'])
const limit = 50

/** The input and the live stack never enter the journal. A process crash cannot authorize replay. */
export class ProjectRuns {
  private readonly records = new Map<string, RecordFile>()
  private active?: Active
  private readonly subscribers = new Map<string, Set<() => void>>()

  subscribe(id: string, listener: () => void) {
    const listeners = this.subscribers.get(id) ?? new Set()
    this.subscribers.set(id, listeners)
    listeners.add(listener)
    return () => {
      listeners.delete(listener)
      if (!listeners.size) this.subscribers.delete(id)
    }
  }

  private changed(id: string) {
    for (const listener of this.subscribers.get(id) ?? []) {
      try { listener() } catch { /* An observer cannot prevent a run from advancing. */ }
    }
  }

  constructor(private directory: string, private options: DaemonOptions) {
    for (const file of readdirSync(directory)) {
      if (!/^[a-f0-9-]{36}\.json$/.test(file)) continue
      const record: RecordFile = JSON.parse(readFileSync(join(directory, file), 'utf8'))
      if (record.run.id + '.json' !== file) throw new Error('Invalid run record.')
      this.records.set(record.run.id, record)
      if (live.has(record.run.state)) {
        delete record.run.request
        record.run.state = 'interrupted'
        this.append(record, 'interrupted')
      }
    }
    this.prune()
  }

  get busy() { return !!this.active }

  private prune() {
    for (const run of this.list().filter(r => !live.has(r.state)).slice(limit)) {
      unlinkSync(join(this.directory, run.id + '.json'))
      this.records.delete(run.id)
    }
  }

  private append(record: RecordFile, type: string, detail?: unknown) {
    const { run, events } = record
    const time = now()
    const serialized = JSON.stringify({ seq: run.cursor + 1, time, type, detail })
    if (Buffer.byteLength(serialized) > 32768) throw new DaemonError('Run event exceeds 32 KiB.')
    const event: RunEvent = JSON.parse(serialized)
    const next = { run: { ...run, updatedAt: time, cursor: event.seq }, events: [...events.slice(-511), event] }
    const target = join(this.directory, run.id + '.json')
    const temp = target + '.' + randomUUID() + '.tmp'
    try {
      writeFileSync(temp, JSON.stringify(next), { flag: 'wx', mode: 0o600 })
      renameSync(temp, target)
    } catch {
      try { unlinkSync(temp) } catch { /* no temp file */ }
      throw new DaemonError('Cannot save run history.', 500)
    }
    Object.assign(run, next.run)
    record.events = next.events
    this.changed(run.id)
  }

  list() {
    return Array.from(this.records.values(), r => r.run).sort((a, b) => b.createdAt.localeCompare(a.createdAt))
  }

  private record(id: string) {
    const record = this.records.get(id)
    if (!record) throw new DaemonError('Unknown run.', 404)
    return record
  }

  get(id: string) { return this.record(id).run }

  events(id: string, after: number) {
    const { run, events } = this.record(id)
    if (!Number.isSafeInteger(after) || after < 0 || after > run.cursor) throw new DaemonError('Invalid event cursor.', 400)
    if (after && after < events[0].seq - 1) throw new DaemonError('Event history expired. Read the current run and restart at cursor 0.', 410)
    return events.filter(event => event.seq > after)
  }

  /** Attached clients see private results. Other clients see the same redacted history as detached runs. */
  async invoke<T>(work: (ctx: RunContext) => Promise<T>, signal?: AbortSignal, actor?: string, claim?: (id: string) => () => void): Promise<T> {
    signal?.throwIfAborted()
    let outcome: { result: T } | { error: unknown } | undefined
    const run = this.start(undefined, async (_, ctx) => {
      try { outcome = { result: await work(ctx) } }
      catch (error) { outcome = { error }; throw error }
    }, actor, claim)
    const cancel = () => this.cancel(run.id)
    signal?.addEventListener('abort', cancel, { once: true })
    try {
      await this.active!.done
      if (!outcome) throw new DaemonError('Invocation interrupted.')
      if ('error' in outcome) throw outcome.error
      if (run.state === 'cancelled') throw new DaemonError('Run cancelled.')
      return outcome.result
    } finally { signal?.removeEventListener('abort', cancel) }
  }

  start(input: unknown, execute = this.options.execute, actor?: string, claim?: (id: string) => () => void) {
    if (this.active) throw new DaemonError('Worktree already running ' + this.active.record.run.id)
    const id = randomUUID()
    const time = now()
    const run: RunSnapshot = { id, state: 'running', createdAt: time, updatedAt: time, cursor: 0, ...actor && { actor } }
    const record: RecordFile = { run, events: [] }
    const release = claim?.(id)
    try { this.append(record, 'started') }
    catch (error) { release?.(); throw error }
    this.records.set(id, record)
    const active: Active = { record, abort: new AbortController() }
    this.active = active
    active.done = Promise.resolve().then(() => this.execute(active, input, execute)).finally(release)
    return run
  }

  private async execute(active: Active, input: unknown, execute: DaemonOptions['execute']) {
    const { record, abort } = active
    const { run } = record
    let success = false
    try {
      abort.signal.throwIfAborted()
      let failed = false
      await execute(input, {
        fail: () => { failed = true },
        id: run.id, signal: abort.signal,
        emit: (type, detail) => {
          if (this.active === active) this.append(record, type, detail)
        },
        label: value => {
          if (this.active !== active) return
          run.label = value.slice(0, 256)
          this.append(record, 'label', run.label)
        },
        ask: detail => this.ask(active, detail),
      })
      success = !failed && !active.pending
    } catch {
      // Raw errors can contain secrets. Hosts emit safe diagnostics explicitly.
    } finally {
      this.release(active, 'stop')
      run.state = abort.signal.aborted ? 'cancelled' : success ? 'succeeded' : 'failed'
      this.active = undefined
      try {
        this.append(record, run.state)
        this.prune()
      } catch {
        run.state = 'failed'
        this.changed(run.id)
        // A restart treats the last persisted, unfinished record as interrupted.
      }
    }
  }

  private async ask(active: Active, detail: unknown): Promise<Decision> {
    if (this.active !== active || active.abort.signal.aborted) return 'stop'
    if (active.pending) throw new DaemonError('A decision is already pending.')
    const { run } = active.record
    const request = JSON.parse(JSON.stringify({ id: randomUUID(), detail }))
    run.state = 'waiting'
    run.request = request
    try { this.append(active.record, 'waiting', request) }
    catch (error) {
      run.state = 'running'
      delete run.request
      throw error
    }
    return new Promise(resolve => {
      const timer = setTimeout(() => {
        this.release(active, 'stop')
        try { this.append(active.record, 'expired') }
        catch { active.abort.abort() }
      }, this.options.decisionMs ?? 1_800_000)
      active.pending = { resolve, timer }
    })
  }

  private release(active: Active, decision: Decision) {
    if (!active.pending) return
    const { timer, resolve } = active.pending
    clearTimeout(timer)
    delete active.pending
    delete active.record.run.request
    active.record.run.state = 'running'
    resolve(decision)
  }

  decide(id: string, request: string, decision: Decision) {
    const run = this.get(id)
    if (!this.active || run.state !== 'waiting' || !run.request || run.request.id !== request)
      throw new DaemonError('No matching pending request. Refresh the run.')
    if (decision !== 'retry' && decision !== 'stop') throw new DaemonError('Expected retry or stop.', 400)
    this.append(this.active.record, 'decision', { id: request, decision })
    this.release(this.active, decision)
    return run
  }

  cancel(id: string) {
    const run = this.get(id)
    const active = this.active
    if (active?.record.run === run && !active.abort.signal.aborted) {
      this.release(active, 'stop')
      run.state = 'cancelling'
      active.abort.abort()
      this.append(active.record, run.state)
    }
    return run
  }

  async close() {
    if (this.active) {
      this.cancel(this.active.record.run.id)
      await this.active.done
    }
  }
}
