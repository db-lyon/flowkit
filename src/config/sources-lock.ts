import * as fs from 'node:fs';
import * as path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import type { SourceDefinition } from './schema.js';
import type { LockMode, SourceProfile } from './sources-types.js';
import { describeSource, SourceFetchError } from './sources-fetch.js';

export const DEFAULT_LOCKFILE = 'flowkit-sources.lock';
const LOCK_VERSION = 1;

/** One lockfile entry: the commit a git or github source resolved to. */
export interface LockEntry {
  /** Lowercase 40-character SHA. */
  commit: string;
  /** Hash of the fetch fields (URL, pin, manifest) the commit was resolved from. */
  fetch: string;
  /** Where it came from, for readable diffs. Not used for matching. */
  origin: string;
  /** The pin as written. Not used for matching. */
  pin: string;
}

/** Absolute lockfile path: next to the host config. */
export function lockfilePath(configDir: string, profile?: Pick<SourceProfile, 'lockfile'>): string {
  return path.join(configDir, profile?.lockfile ?? DEFAULT_LOCKFILE);
}

/**
 * Hash of the fields that decide where a source's code comes from. Changing
 * any of them makes a lockfile entry stale. Stable across key order, and
 * independent of any injected GitHub base URL.
 */
export function fetchHash(def: SourceDefinition): string {
  const fields = {
    kind: def.github !== undefined ? 'github' : 'git',
    url: def.github ?? def.git ?? null,
    ref: def.ref ?? null,
    branch: def.branch ?? null,
    tag: def.tag ?? null,
    commit: def.commit?.toLowerCase() ?? null,
    release: def.release ?? null,
    manifest: def.manifest ?? null,
  };
  return createHash('sha256').update(JSON.stringify(fields)).digest('hex').slice(0, 16);
}

export type LockState = 'current' | 'stale' | 'missing';

/** The lockfile's contents, read once and written at most once per load. */
export class Lockfile {
  private readonly entries = new Map<string, LockEntry>();
  private dirty = false;

  constructor(readonly file: string) {}

  /** Read a lockfile; a missing file is an empty lockfile, a corrupt one an error. */
  static read(file: string): Lockfile {
    const lock = new Lockfile(file);
    let text: string;
    try {
      text = fs.readFileSync(file, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return lock;
      throw err;
    }
    const bad = (why: string) => new Error(`Lockfile ${file} is not valid: ${why}`);
    let data: unknown;
    try {
      data = JSON.parse(text);
    } catch (err) {
      throw bad(err instanceof Error ? err.message : String(err));
    }
    const sources = (data as { sources?: unknown } | null)?.sources;
    if (!sources || typeof sources !== 'object') throw bad('missing "sources"');
    for (const [chain, raw] of Object.entries(sources)) {
      const e = raw as Partial<LockEntry>;
      if (typeof e?.commit !== 'string' || !/^[0-9a-f]{40}$/i.test(e.commit) || typeof e.fetch !== 'string') {
        throw bad(`entry "${chain}" needs a 40-character commit and a fetch hash`);
      }
      lock.entries.set(chain, {
        commit: e.commit.toLowerCase(),
        fetch: e.fetch,
        origin: typeof e.origin === 'string' ? e.origin : '',
        pin: typeof e.pin === 'string' ? e.pin : '',
      });
    }
    return lock;
  }

  /** The entry for `chain` if it exists, with whether it matches the current fetch fields. */
  inspect(chain: string[], def: SourceDefinition): { state: LockState; entry?: LockEntry } {
    const entry = this.entries.get(chain.join(':'));
    if (!entry) return { state: 'missing' };
    return { state: entry.fetch === fetchHash(def) ? 'current' : 'stale', entry };
  }

  /** Record what `chain` resolved to. Marks the file dirty only when something changed. */
  record(chain: string[], def: SourceDefinition, commit: string, githubBase?: string): void {
    const key = chain.join(':');
    const next: LockEntry = {
      commit: commit.toLowerCase(),
      fetch: fetchHash(def),
      origin: describeOrigin(chain, def, githubBase),
      pin: pinOf(def),
    };
    const prev = this.entries.get(key);
    if (prev && prev.commit === next.commit && prev.fetch === next.fetch && prev.origin === next.origin && prev.pin === next.pin) {
      return;
    }
    this.entries.set(key, next);
    this.dirty = true;
  }

  /**
   * Drop entries whose chain is not in `live` (a source that was removed).
   * Pass every chain the config still declares, including ones a local
   * override replaced, so the committed entry survives.
   */
  retainOnly(live: Iterable<string[]>): void {
    const keep = new Set([...live].map((c) => c.join(':')));
    for (const key of [...this.entries.keys()]) {
      if (!keep.has(key)) {
        this.entries.delete(key);
        this.dirty = true;
      }
    }
  }

  /** Every commit any entry refers to: the cache pruner keeps these. */
  commits(): Set<string> {
    return new Set([...this.entries.values()].map((e) => e.commit));
  }

  get chains(): string[] {
    return [...this.entries.keys()].sort();
  }

  get isDirty(): boolean {
    return this.dirty;
  }

  /** Stable JSON: sorted chains, fixed field order, trailing newline. */
  serialize(): string {
    const sources: Record<string, LockEntry> = {};
    for (const key of [...this.entries.keys()].sort()) {
      const e = this.entries.get(key)!;
      sources[key] = { commit: e.commit, fetch: e.fetch, origin: e.origin, pin: e.pin };
    }
    return `${JSON.stringify({ version: LOCK_VERSION, sources }, null, 2)}\n`;
  }

  /** Write through a temporary file and a rename. Does nothing when nothing changed. */
  write(): boolean {
    if (!this.dirty) return false;
    const tmp = `${this.file}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`;
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    try {
      fs.writeFileSync(tmp, this.serialize());
      fs.renameSync(tmp, this.file);
    } catch (err) {
      fs.rmSync(tmp, { force: true });
      throw err;
    }
    this.dirty = false;
    return true;
  }
}

function pinOf(def: SourceDefinition): string {
  if (def.commit) return `commit ${def.commit.toLowerCase()}`;
  if (def.tag) return `tag ${def.tag}`;
  if (def.branch) return `branch ${def.branch}`;
  if (def.ref) return `ref ${def.ref}`;
  if (def.release) return `release ${def.release}`;
  return 'default branch';
}

function describeOrigin(chain: string[], def: SourceDefinition, githubBase?: string): string {
  // describeSource is `Source "x" (<origin>, <pin>)`; the lockfile wants the origin alone.
  const text = describeSource(chain, def, githubBase);
  const open = text.indexOf(' (');
  const close = text.lastIndexOf(', ');
  return text.slice(open + 2, close);
}

/** What a load should do for one source under the current lock mode. */
export interface LockPlan {
  /** Fetch this commit instead of resolving the pin. Unset: resolve it. */
  commit?: string;
}

/**
 * Decide, for one git or github source, whether to use its locked commit.
 *
 * - `auto`: use a current entry; a missing or stale one is resolved.
 * - `refresh`: always resolve.
 * - `frozen`: use a current entry; anything else is an error naming the source.
 */
export function planLock(
  mode: LockMode,
  lock: Lockfile,
  chain: string[],
  def: SourceDefinition,
  githubBase?: string,
): LockPlan {
  if (mode === 'refresh') return {};
  const { state, entry } = lock.inspect(chain, def);
  if (state === 'current') return { commit: entry!.commit };
  if (mode === 'auto') return {};
  const why =
    state === 'missing'
      ? 'it has no lockfile entry'
      : 'its entry is stale because the source definition changed since it was locked';
  throw new SourceFetchError(
    `${describeSource(chain, def, githubBase)}: lock is frozen and ${why}. ` +
      `Run the host's sources update command and commit ${path.basename(lock.file)}.`,
    'unknown',
  );
}
