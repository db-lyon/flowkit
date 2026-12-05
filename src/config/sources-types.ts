import type { EngineConfig } from './schema.js';
import type { Logger } from '../logger.js';

/** Where a loaded source came from. */
export type SourceOrigin =
  /** A `path` entry in a committed `sources:` key. */
  | { kind: 'path'; path: string }
  /** A `git` or `github` entry, fetched into the cache. */
  | { kind: 'git'; url: string; pin?: string }
  /** A `path` entry from a machine-local layer (`localSources`). */
  | { kind: 'local'; path: string }
  /** Created in code through `hostSources`. */
  | { kind: 'host'; path: string };

/**
 * One loaded source. Passed to profile hooks, so it carries everything a host
 * needs to read the source's files.
 */
export interface LoadedSource {
  /** Chain of source names from the host: `['studio', 'lib']` for `studio:lib`. */
  chain: string[];
  /** The identity prefix: the chain joined with `:`. */
  name: string;
  /** Absolute folder that holds the manifest. Names, class paths and paths resolve from here. */
  root: string;
  /** Absolute folder of the whole fetched repo or folder. No path may resolve outside it. */
  boundary: string;
  /** Absolute path of the manifest file that was read. */
  manifestPath: string;
  origin: SourceOrigin;
  /** The commit a git source resolved to. Unset for path, local and host sources. */
  commit?: string;
  /**
   * Resolve `relPath` under the root, checking the boundary by real path.
   * Throws when the result is outside the boundary.
   */
  file(relPath: string): string;
}

/** A source created in code by the host, such as an installed plugin package. */
export interface HostSourceDefinition {
  /** Folder of the source. Absolute, or relative to `configDir`. */
  path: string;
  /** Manifest path relative to `path`. Defaults to the profile's manifest name. */
  manifest?: string;
}

/** What a section handler returns for a source's entries under its key. */
export interface SectionResult {
  /** The entries, namespaced by the handler. */
  entries: Record<string, unknown>;
  /** Alias name to identity, registered globally. */
  aliases?: Record<string, string>;
  warnings?: string[];
}

/** Handles one top-level manifest key beyond `tasks`, `flows` and `agents`. */
export type SectionHandler = (
  entries: unknown,
  source: LoadedSource,
) => SectionResult | Promise<SectionResult>;

/** Result of `SourceProfile.parse`. */
export interface ParsedManifest {
  config: Partial<EngineConfig> & Record<string, unknown>;
  warnings?: string[];
}

/** Host hooks for `loadSources`. Every field is optional. */
export interface SourceProfile {
  /** Manifest filename at the top of a source. Default: the host's own config filename. */
  manifest?: string;
  /** Lockfile name next to the host config. Default: `flowkit-sources.lock`. */
  lockfile?: string;
  /**
   * Parse a source's raw manifest. Default: parse with the host schema; any
   * error fails the source, naming it.
   */
  parse?: (raw: unknown, source: LoadedSource) => ParsedManifest;
  /**
   * File candidates for a class path under a source root. Default: `<p>.ts`,
   * `<p>.js`, `<p>/index.ts`, `<p>/index.js`.
   */
  classPathCandidates?: (classPath: string, root: string) => string[];
  /** Handlers for manifest keys other than `tasks`, `flows` and `agents`. */
  sections?: Record<string, SectionHandler>;
  /** Called on every load for each source, so it must be idempotent. */
  onSourceReady?: (source: LoadedSource) => void | Promise<void>;
  /** Values merged into the `TaskContext` of every task that runs in that source. */
  contextFor?: (source: LoadedSource) => Record<string, unknown> | undefined;
  /**
   * What happens when an alias matches another alias, a config name or a task
   * registered in code. `error` (default) fails the load; `first-wins` keeps
   * the earlier name and drops the later alias with a warning.
   */
  aliasConflicts?: 'error' | 'first-wins';
}

/** How `loadSources` treats the lockfile. */
export type LockMode = 'auto' | 'refresh' | 'frozen';

export interface LoadSourcesOptions {
  /** Folder of the host config; `path` sources and the lockfile resolve against it. */
  configDir: string;
  profile?: SourceProfile;
  /** Sources created in code, keyed by name. No fetching, no lockfile entry. */
  hostSources?: Record<string, HostSourceDefinition>;
  /** `sources:` from machine-local layers. Only `path` sources are allowed. */
  localSources?: Record<string, { path: string; manifest?: string }>;
  /** Default `auto`. */
  lock?: LockMode;
  /** Where fetched sources are kept. Default: `<configDir>/.flowkit/sources`. */
  cacheDir?: string;
  /**
   * The host config's filename. A source's manifest defaults to
   * `profile.manifest`, then this.
   */
  filename?: string;
  /**
   * Names of tasks the host registers in code (e.g. `registry.listRegistered()`).
   * An alias matching one is a conflict.
   */
  registeredTasks?: Iterable<string>;
  /** Receives each warning as it is also added to `LoadedSources.warnings`. */
  logger?: Logger;
}

/** The result of `loadSources`. */
export interface LoadedSources<T = unknown> {
  /** The host config with every source's entries merged in under their identities. */
  config: T;
  /** Every loaded source, nested ones included, keyed by identity prefix (`studio:lib`). */
  sources: Record<string, LoadedSource>;
  /** Alias name to identity. */
  aliases: Record<string, string>;
  /**
   * What `profile.sections` handlers returned, by manifest key, with every
   * source's entries merged into one map.
   */
  sections: Record<string, Record<string, unknown>>;
  /** Non-fatal problems, each naming its source. */
  warnings: string[];
  /**
   * Absolute folder of the host config (`configDir`). `${path.host}` and the
   * bare `${path.x}` of the host config resolve against it;
   * `TaskRegistry.useSources` carries it to the runner.
   */
  hostDir?: string;
}
