import type { ClientCallbacks, InvocationCallbacks } from './rpc.js'
import type { AccessEffect } from './authority.js'
export type RunState = 'running' | 'waiting' | 'cancelling' | 'cancelled' | 'succeeded' | 'failed' | 'interrupted'
export type Decision = 'retry' | 'stop'

export interface RunSnapshot {
  actor?: string
  id: string
  state: RunState
  createdAt: string
  updatedAt: string
  cursor: number
  request?: { id: string; detail: unknown }
  label?: string
}

export interface RunEvent {
  seq: number
  time: string
  type: string
  detail?: unknown
}

/** Only publish details safe for all clients of this worktree and its local history. */
export interface RunContext {
  binding?: string
  actor?: string
  /** Recheck the live identity before a sensitive effect. */
  assertActive?(): void
  id: string
  signal: AbortSignal
  fail(): void
  emit(type: string, detail?: unknown): void
  ask(detail: unknown): Promise<Decision>
  label(value: string): void
}

interface Project {
  root: string
  directory: string
  version: string
}

export interface DaemonOptions extends Project {
  /** Exact resource names claimed for the full lifetime of a session-enabled run. */
  resources?(method: 'start' | 'invoke', input: unknown): readonly string[]
  /** Opt into delegated sessions. Unclassified host operations remain owner-only. */
  access?(method: 'inspect' | 'start' | 'invoke', input: unknown): Promise<AccessRequest> | AccessRequest
  execute(input: unknown, ctx: RunContext): Promise<void>
  /** An already accepted idempotency key returns its original run, including after a restart. */
  lookup?(input: unknown): Promise<string | undefined>
  inspect?(input: unknown): Promise<unknown>
  invoke?(input: unknown, ctx: RunContext, callbacks: InvocationCallbacks): Promise<unknown>
  initialize?(directory: string, signal: AbortSignal): void
  idleMs?: number
  decisionMs?: number
}

export interface ConnectOptions extends Project {
  sessionToken?: string
  launch?: { command: string; args: string[] }
  replaceIdle?: boolean
  startupMs?: number
}

export interface DaemonClient {
  authority<T = unknown>(command: unknown): Promise<T>
  inspect<T>(input: unknown): Promise<T>
  invoke<T>(input: unknown, callbacks?: ClientCallbacks, signal?: AbortSignal): Promise<T>
  start(input: unknown): Promise<RunSnapshot>
  list(): Promise<RunSnapshot[]>
  get(id: string): Promise<RunSnapshot>
  events(id: string, after?: number): Promise<RunEvent[]>
  /** Replay retained events and follow the run until it ends. Aborting detaches this reader only. */
  stream(id: string, after?: number, signal?: AbortSignal): AsyncIterableIterator<RunEvent>
  decide(id: string, requestId: string, decision: Decision): Promise<RunSnapshot>
  cancel(id: string): Promise<RunSnapshot>
  shutdown(): Promise<void>
}

export class DaemonError extends Error {
  constructor(message: string, readonly status = 409) { super(message) }
}

export interface AccessRequest {
  effect: AccessEffect
  operation: string
  /** Include resolved target, policy and content revisions when relevant. */
  binding?: string
}
