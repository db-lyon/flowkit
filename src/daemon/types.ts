export type RunState = 'running' | 'waiting' | 'cancelling' | 'cancelled' | 'succeeded' | 'failed' | 'interrupted'
export type Decision = 'retry' | 'stop'

export interface RunSnapshot {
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
  id: string
  signal: AbortSignal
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
  execute(input: unknown, ctx: RunContext): Promise<void>
  idleMs?: number
  decisionMs?: number
}

export interface ConnectOptions extends Project {
  launch?: { command: string; args: string[] }
  startupMs?: number
}

export interface DaemonClient {
  start(input: unknown): Promise<RunSnapshot>
  list(): Promise<RunSnapshot[]>
  get(id: string): Promise<RunSnapshot>
  events(id: string, after?: number): Promise<RunEvent[]>
  decide(id: string, requestId: string, decision: Decision): Promise<RunSnapshot>
  cancel(id: string): Promise<RunSnapshot>
  shutdown(): Promise<void>
}

export class DaemonError extends Error {
  constructor(message: string, readonly status = 409) { super(message) }
}
