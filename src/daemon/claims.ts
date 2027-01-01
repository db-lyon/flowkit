import { randomUUID } from 'node:crypto'
import { MAX_LEASE_TTL_SECONDS } from './leases.js'
import { DaemonError } from './types.js'

export interface Reservation {
  id: string
  resource: string
  actor: string
  expiresAt: number
}

export interface RunClaim {
  resource: string
  actor: string
  runId: string
}

function validate(resource: string) {
  if (typeof resource !== 'string' || !/^[A-Za-z][A-Za-z0-9._:/-]{0,255}$/.test(resource))
    throw new DaemonError('Invalid resource name.', 400)
}

/** One registry per daemon. Only owner commands may change reservations. */
export class SessionClaims {
  private readonly reservations = new Map<string, Reservation>()
  private readonly runs = new Map<string, RunClaim>()

  constructor(private readonly canExecute: (actor: string) => boolean, private readonly now = Date.now) {}

  private eligible(actor: string) {
    return actor === 'owner' || this.canExecute(actor)
  }

  private requireExecutor(actor: string) {
    if (!this.eligible(actor)) throw new DaemonError('Choose an active session with execute access.', 403)
  }

  private current(resource: string) {
    const item = this.reservations.get(resource)
    if (item && (item.expiresAt <= this.now() || !this.eligible(item.actor))) {
      this.reservations.delete(resource)
      return undefined
    }
    return item
  }

  private idle(resource: string) {
    if (this.runs.has(resource)) throw new DaemonError('A run is using ' + resource + '.', 409)
  }

  private available(resource: string, actor?: string) {
    validate(resource)
    this.idle(resource)
    const item = this.current(resource)
    if (item && item.actor !== actor) throw new DaemonError(resource + ' is already reserved.', 409)
  }

  private lookup(id: string) {
    for (const item of this.reservations.values()) {
      if (item.id !== id) continue
      if (!this.current(item.resource)) break
      this.idle(item.resource)
      return item
    }
    throw new DaemonError('Reservation expired or changed. Refresh the list.', 409)
  }

  reserve(resource: string, actor: string, ttlMs: number): Reservation {
    this.requireExecutor(actor)
    this.available(resource)
    if (!Number.isSafeInteger(ttlMs) || ttlMs < 1 || ttlMs > MAX_LEASE_TTL_SECONDS * 1000)
      throw new DaemonError('Choose a reservation duration of up to 24 hours.', 400)
    if (this.reservations.size >= 1024 && this.list().reservations.length >= 1024)
      throw new DaemonError('Too many reservations.', 429)
    const item = { id: randomUUID(), resource, actor, expiresAt: this.now() + ttlMs }
    this.reservations.set(resource, item)
    return { ...item }
  }

  transfer(id: string, actor: string): Reservation {
    this.requireExecutor(actor)
    const item = { ...this.lookup(id), actor, id: randomUUID() }
    this.reservations.set(item.resource, item)
    return { ...item }
  }

  release(id: string): Reservation {
    const item = this.lookup(id)
    this.reservations.delete(item.resource)
    return item
  }

  /** Admission authorizes the operation. Hold the claim until work stops, even on revocation. */
  claim(actor: string, runId: string, resources: readonly string[]): () => void {
    const unique = [...new Set(resources)]
    for (const resource of unique) this.available(resource, actor)
    const claims = unique.map(resource => ({ resource, actor, runId }))
    for (const item of claims) this.runs.set(item.resource, item)
    return () => {
      for (const item of claims) {
        if (this.runs.get(item.resource) === item) this.runs.delete(item.resource)
      }
    }
  }

  list(): { reservations: Reservation[]; runs: RunClaim[] } {
    const reservations: Reservation[] = []
    for (const resource of this.reservations.keys()) {
      const item = this.current(resource)
      if (item) reservations.push({ ...item })
    }
    return { reservations, runs: [...this.runs.values()].map(item => ({ ...item })) }
  }
}
