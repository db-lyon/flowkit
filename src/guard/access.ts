import type { Guard, GuardContext } from './types.js'

export const SESSION_ACCESS_MODES = ["read-write", "read-only"] as const;
export type SessionAccessMode = (typeof SESSION_ACCESS_MODES)[number];
export const DEFAULT_SESSION_ACCESS: SessionAccessMode = "read-write";

/** The mode named by `value`, or undefined when it names none. */
export function parseSessionAccessMode(value: unknown): SessionAccessMode | undefined {
  return SESSION_ACCESS_MODES.find((m) => m === value);
}

/** One session's mode, read per call so a change applies to the next call. */
export class SessionAccess {
  private current: SessionAccessMode;

  constructor(mode: SessionAccessMode = DEFAULT_SESSION_ACCESS) {
    this.current = mode;
  }

  get mode(): SessionAccessMode {
    return this.current;
  }

  /** Set the mode. True when it changed. */
  set(mode: SessionAccessMode): boolean {
    if (mode === this.current) return false;
    this.current = mode;
    return true;
  }
}


/** Run before any side-effecting guard. Hosts classify unknown effects as mutations. */
export function readOnlyGuard<C extends GuardContext, R = unknown>(policy: {
  readOnly(ctx: C): boolean
  mutates(ctx: C): boolean | Promise<boolean>
  deny(ctx: C): Error
}): Guard<C, R> {
  return {
    name: 'read-only',
    order: Number.MIN_SAFE_INTEGER,
    appliesTo: ctx => policy.readOnly(ctx) && policy.mutates(ctx),
    async before(ctx) { throw policy.deny(ctx) },
  }
}
