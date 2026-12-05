import * as fs from 'node:fs';
import * as path from 'node:path';
import { z } from 'zod';
import { deepMerge } from './deep-merge.js';
import { loadRawYaml } from './loader.js';
import {
  EngineConfigSchema,
  SourceDefinitionSchema,
  SourceNameSchema,
  type AgentDefinition,
  type AgentTool,
  type FlowDefinition,
  type FlowStep,
  type SourceDefinition,
  type TaskDefinition,
} from './schema.js';
import {
  describePin,
  describeSource,
  pruneCache,
  resolveSource,
  sourceUrl,
  type FetchContext,
  type ResolvedSource as FetchedSource,
} from './sources-fetch.js';
import { Lockfile, lockfilePath, planLock } from './sources-lock.js';
import type {
  LoadedSource,
  LoadedSources,
  LoadSourcesOptions,
  LockMode,
  ParsedManifest,
  SourceOrigin,
  SourceProfile,
} from './sources-types.js';
import { noopLogger, type Logger } from '../logger.js';

/** Separates a source namespace from a name: `npsp:deploy`. */
export const SOURCE_SEPARATOR = ':';

/** Sources may nest this deep: `a:b:c:d:e:f:g:h`. */
export const MAX_SOURCE_DEPTH = 8;

/** Split `npsp:deploy` into `['npsp', 'deploy']`; a plain name has no namespace. */
export function splitSourceName(name: string): [namespace: string | undefined, rest: string] {
  const i = name.indexOf(SOURCE_SEPARATOR);
  return i > 0 ? [name.slice(0, i), name.slice(i + 1)] : [undefined, name];
}

interface ConfigWithSources {
  tasks?: Record<string, TaskDefinition>;
  flows?: Record<string, FlowDefinition>;
  agents?: Record<string, AgentDefinition>;
  sources?: Record<string, SourceDefinition>;
}

/**
 * Load every source the host config declares (`sources:`), plus the host's
 * `localSources` and `hostSources`, and merge their tasks, flows and agents
 * into the config under their identities (`studio:bake`, `studio:lib:deploy`).
 *
 * Inside a source, every name is rewritten as an identity: task, flow and
 * agent names, step targets, class paths, agent tool references,
 * `replaced_by`, the option-override keys of `flow:` steps, `${steps.<name>}`
 * and `${path.x}` (`${path.host...}` is left alone). A host config entry named
 * with an identity deep-merges over the source's task or flow.
 *
 * A config with no sources, and no host or local sources, is returned as is;
 * if a lockfile is left from earlier sources, its entries and cache are pruned.
 */
export function loadSources<T extends ConfigWithSources>(
  config: T,
  options: LoadSourcesOptions,
): Promise<LoadedSources<T>> {
  return loadSourcesWith(config, options, {});
}

/**
 * `loadSources` with fetch hooks (spawn, GitHub base) for tests.
 * @internal
 */
export async function loadSourcesWith<T extends ConfigWithSources>(
  config: T,
  options: LoadSourcesOptions,
  fetch: Partial<Omit<FetchContext, 'cacheDir'>>,
): Promise<LoadedSources<T>> {
  const committed = config.sources ?? {};
  const host = options.hostSources ?? {};
  const local = options.localSources ?? {};
  if (Object.keys(committed).length + Object.keys(host).length + Object.keys(local).length === 0) {
    // The last source was removed: drop its lockfile entries and cache as
    // usual. A host that never used sources has no lockfile and sees no change.
    if (fs.existsSync(lockfilePath(path.resolve(options.configDir), options.profile ?? {}))) {
      new SourceLoader(options, fetch).finishLock();
    }
    return {
      config,
      sources: {},
      aliases: {},
      sections: {},
      warnings: [],
      hostDir: path.resolve(options.configDir),
    };
  }
  const loader = new SourceLoader(options, fetch);
  return loader.load(config);
}

// ---------------------------------------------------------------------------
// Loader
// ---------------------------------------------------------------------------

type Kind = 'committed' | 'local' | 'host';
type Section = 'tasks' | 'flows' | 'agents';
const SECTIONS: Section[] = ['tasks', 'flows', 'agents'];
/** Manifest keys flowkit handles itself. */
const ENGINE_KEYS = new Set<string>([...SECTIONS, 'sources']);

interface Pending {
  chain: string[];
  kind: Kind;
  def: SourceDefinition;
  /** Folder a `path` resolves against: the host config folder or the parent's root. */
  base: string;
  /** Nested sources must stay inside their parent's boundary. */
  parentBoundary?: string;
  /** Whether git sources under it use the lockfile (false anywhere under a local source). */
  locked: boolean;
  /** Real manifest paths of the ancestors, for cycle detection. */
  ancestors: { name: string; key: string }[];
}

const PathOnlySchema = z.strictObject({
  path: z.string().min(1),
  manifest: z.string().min(1).optional(),
});

const NestedSourcesSchema = z.record(SourceNameSchema, SourceDefinitionSchema);

class SourceLoader {
  private readonly profile: SourceProfile;
  private readonly configDir: string;
  private readonly mode: LockMode;
  private readonly ctx: FetchContext;
  private readonly logger: Logger;
  private readonly lockFile: string;
  private lock: Lockfile | undefined;

  private readonly warnings: string[] = [];
  private readonly sources: Record<string, LoadedSource> = {};
  private readonly labels = new Map<string, string>();
  private readonly entries: Record<Section, Record<string, unknown>> = { tasks: {}, flows: {}, agents: {} };
  /** Identity to the source name that defines it. */
  private readonly owners = new Map<string, string>();
  private readonly sections: Record<string, Record<string, unknown>> = {};
  private readonly sectionOwners = new Map<string, string>();
  private readonly aliasRegs: { alias: string; target: string; source: string }[] = [];
  private readonly fetched = new Map<string, FetchedSource>();
  /** Chains of locked git sources loaded this time. */
  private readonly liveChains: string[][] = [];
  /** Committed or host sources a local source replaced: their lockfile entries stay. */
  private readonly replaced: string[] = [];
  private readonly usedCommits = new Set<string>();

  constructor(
    private readonly options: LoadSourcesOptions,
    fetch: Partial<Omit<FetchContext, 'cacheDir'>>,
  ) {
    this.profile = options.profile ?? {};
    this.configDir = path.resolve(options.configDir);
    this.mode = options.lock ?? 'auto';
    this.logger = options.logger ?? noopLogger;
    this.lockFile = lockfilePath(this.configDir, this.profile);
    this.ctx = {
      ...fetch,
      cacheDir: options.cacheDir
        ? path.resolve(this.configDir, options.cacheDir)
        : path.join(this.configDir, '.flowkit', 'sources'),
    };
  }

  async load<T extends ConfigWithSources>(config: T): Promise<LoadedSources<T>> {
    const top = this.topLevel(config);
    for (const item of top) await this.loadOne(item);

    const declared = new Set(top.map((t) => t.chain[0]!));
    const merged: Record<Section, Record<string, unknown>> = {
      tasks: this.mergeSection('tasks', config.tasks ?? {}, declared),
      flows: this.mergeSection('flows', config.flows ?? {}, declared),
      agents: this.mergeSection('agents', config.agents ?? {}, declared),
    };
    const aliases = this.resolveAliases(merged);

    this.finishLock();

    for (const source of Object.values(this.sources)) {
      if (!this.profile.onSourceReady) break;
      await this.wrap(source.name, () => this.profile.onSourceReady!(source));
    }

    return {
      config: {
        ...config,
        tasks: merged.tasks as T['tasks'],
        flows: merged.flows as T['flows'],
        agents: merged.agents as T['agents'],
      },
      sources: this.sources,
      aliases,
      sections: this.sections,
      warnings: this.warnings,
      hostDir: this.configDir,
    };
  }

  // -- top level -------------------------------------------------------------

  private topLevel(config: ConfigWithSources): Pending[] {
    const committed = config.sources ?? {};
    const host = this.options.hostSources ?? {};
    const local = this.options.localSources ?? {};

    const checkName = (where: string, name: string) => {
      const r = SourceNameSchema.safeParse(name);
      if (!r.success) {
        throw new Error(`${where}: invalid source name "${name}": ${r.error.issues.map((i) => i.message).join('; ')}`);
      }
    };
    const pathOnly = (where: string, name: string, def: unknown) => {
      const r = PathOnlySchema.safeParse(def);
      if (!r.success) {
        throw new Error(
          `${where} "${name}" must be a path source ({ path, manifest? }): ` +
            r.error.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`).join('; '),
        );
      }
      return r.data;
    };

    const out: Pending[] = [];
    for (const [name, raw] of Object.entries(committed)) {
      checkName('sources', name);
      const parsed = SourceDefinitionSchema.safeParse(raw);
      if (!parsed.success) {
        throw new Error(
          `Source "${name}": invalid definition: ${parsed.error.issues.map((i) => i.message).join('; ')}`,
        );
      }
      if (Object.hasOwn(host, name)) {
        throw new Error(`Host source "${name}" has the same name as an entry under sources:`);
      }
      const override = Object.hasOwn(local, name) ? local[name] : undefined;
      if (override !== undefined) {
        checkName('localSources', name);
        const def = pathOnly('Local source', name, override);
        this.replaced.push(name);
        this.warn(`${name}: using local path ${def.path} instead of ${this.replacedLabel(name, parsed.data)}`);
        out.push(this.pending(name, 'local', def, false));
        continue;
      }
      out.push(this.pending(name, 'committed', parsed.data, true));
    }
    for (const [name, raw] of Object.entries(local)) {
      if (Object.hasOwn(committed, name)) continue;
      checkName('localSources', name);
      const def = pathOnly('Local source', name, raw);
      if (Object.hasOwn(host, name)) {
        // A local path replaces a host source on this machine, like a committed one.
        checkName('hostSources', name);
        const replaced = pathOnly('Host source', name, host[name]);
        this.replaced.push(name);
        this.warn(`${name}: using local path ${def.path} instead of host source ${replaced.path}`);
      }
      out.push(this.pending(name, 'local', def, false));
    }
    for (const [name, raw] of Object.entries(host)) {
      checkName('hostSources', name);
      const def = pathOnly('Host source', name, raw);
      if (Object.hasOwn(local, name)) continue;
      out.push(this.pending(name, 'host', def, true));
    }
    return out;
  }

  private pending(name: string, kind: Kind, def: SourceDefinition, locked: boolean): Pending {
    return { chain: [name], kind, def, base: this.configDir, locked, ancestors: [] };
  }

  /**
   * What a local source replaces, for the warning: `locked` plus the tag, else
   * the locked commit, else the pin as written; or the committed path.
   */
  private replacedLabel(name: string, def: SourceDefinition): string {
    if (def.path !== undefined) return `path ${def.path}`;
    if (def.tag) return `locked ${def.tag}`;
    if (def.commit) return `locked ${def.commit.toLowerCase()}`;
    const entry = this.getLock().inspect([name], def).entry;
    return `locked ${entry ? entry.commit : describePin(def)}`;
  }

  // -- one source --------------------------------------------------------------

  private async loadOne(item: Pending): Promise<void> {
    const { chain, def, kind } = item;
    const name = chain.join(SOURCE_SEPARATOR);
    const label = this.label(chain, def, kind);
    this.labels.set(name, label);
    if (chain.length > MAX_SOURCE_DEPTH) {
      throw new Error(`${label}: sources nest deeper than ${MAX_SOURCE_DEPTH}: ${chain.join(' → ')}`);
    }

    let boundary: string;
    let origin: SourceOrigin;
    let commit: string | undefined;
    if (def.path !== undefined) {
      boundary = path.resolve(item.base, def.path);
      if (item.parentBoundary !== undefined && !isInside(boundary, item.parentBoundary)) {
        throw new Error(`${label}: path ${def.path} is outside its parent source (${item.parentBoundary})`);
      }
      let stat: fs.Stats | undefined;
      try {
        stat = fs.statSync(boundary);
      } catch {
        stat = undefined;
      }
      if (!stat?.isDirectory()) throw new Error(`${label}: folder not found: ${boundary}`);
      origin =
        kind === 'local' && chain.length === 1
          ? { kind: 'local', path: def.path }
          : kind === 'host' && chain.length === 1
            ? { kind: 'host', path: boundary }
            : { kind: 'path', path: def.path };
    } else {
      const fetched = await this.fetch(chain, def, item.locked);
      boundary = fetched.dir;
      commit = fetched.commit;
      origin = { kind: 'git', url: sourceUrl(def, this.ctx.githubBase), pin: describePin(def) };
    }

    const manifestName = def.manifest ?? this.profile.manifest ?? this.options.filename;
    if (manifestName === undefined) {
      throw new Error(
        `${label}: no manifest name; set manifest on the source, profile.manifest or the filename option`,
      );
    }
    const manifestPath = path.resolve(boundary, manifestName);
    if (!isInside(manifestPath, boundary)) {
      throw new Error(`${label}: manifest ${manifestName} is outside the source (${boundary})`);
    }
    if (!fs.existsSync(manifestPath)) throw new Error(`${label}: no manifest at ${manifestPath}`);
    const root = path.dirname(manifestPath);

    const key = realpathLoose(manifestPath);
    const seen = item.ancestors.findIndex((a) => a.key === key);
    if (seen >= 0) {
      const names = [...item.ancestors.slice(seen).map((a) => a.name), name];
      throw new Error(`${label}: sources form a cycle: ${names.join(' → ')}`);
    }

    const source: LoadedSource = {
      chain,
      name,
      root,
      boundary,
      manifestPath,
      origin,
      ...(commit !== undefined && { commit }),
      file: (relPath: string) => {
        const abs = path.resolve(root, relPath);
        if (!isInside(abs, boundary)) {
          throw new Error(`${label}: "${relPath}" resolves outside the source (${boundary})`);
        }
        return abs;
      },
    };
    this.sources[name] = source;

    let raw: unknown;
    try {
      raw = loadRawYaml(manifestPath) ?? {};
    } catch (err) {
      throw new Error(`${label}: cannot read manifest ${manifestPath}: ${message(err)}`, { cause: err });
    }
    if (typeof raw !== 'object' || Array.isArray(raw)) {
      throw new Error(`${label}: manifest ${manifestPath} is not a mapping`);
    }
    const rawObj = raw as Record<string, unknown>;

    const parsed = this.profile.parse
      ? await this.wrap(name, () => this.profile.parse!(rawObj, source))
      : defaultParse(rawObj, label, manifestPath);
    for (const w of parsed.warnings ?? []) this.warn(`${name}: ${w}`);
    const cfg = parsed.config as Record<string, unknown>;

    const nestedRaw = 'sources' in cfg ? cfg.sources : rawObj.sources;
    const nested = NestedSourcesSchema.safeParse(nestedRaw ?? {});
    if (!nested.success) {
      throw new Error(
        `${label}: invalid sources: ` +
          nested.error.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`).join('; '),
      );
    }
    const children = new Set(Object.keys(nested.data));

    // Entries named with a nested source's identity (`B:x`) override it once it has loaded.
    const overrides: { section: Section; identity: string; def: unknown }[] = [];
    const rewriters = { tasks: rewriteTask, flows: rewriteFlow, agents: rewriteAgent } as const;
    for (const section of SECTIONS) {
      const own: Record<string, unknown> = {};
      for (const [entry, def] of Object.entries((cfg[section] ?? {}) as Record<string, unknown>)) {
        const [ns] = splitSourceName(entry);
        const rewritten = (rewriters[section] as (p: string, d: never) => unknown)(name, def as never);
        if (ns !== undefined && children.has(ns)) {
          overrides.push({ section, identity: `${name}${SOURCE_SEPARATOR}${entry}`, def: rewritten });
        } else {
          own[entry] = rewritten;
        }
      }
      this.addEntries(name, section, own);
    }

    for (const k of Object.keys(rawObj)) {
      if (ENGINE_KEYS.has(k)) continue;
      const handler = this.profile.sections?.[k];
      if (!handler) {
        this.warn(`${name}: ignoring manifest key "${k}" (no handler)`);
        continue;
      }
      const entries = k in cfg ? cfg[k] : rawObj[k];
      const result = await this.wrap(name, () => handler(entries, source));
      for (const w of result.warnings ?? []) this.warn(`${name}: ${w}`);
      const into = (this.sections[k] ??= {});
      for (const [entry, value] of Object.entries(result.entries ?? {})) {
        const ownerKey = `${k}\u0000${entry}`;
        const prev = this.sectionOwners.get(ownerKey);
        if (prev !== undefined) {
          throw new Error(`${label}: ${k} entry "${entry}" is also defined by source "${prev}"`);
        }
        this.sectionOwners.set(ownerKey, name);
        into[entry] = value;
      }
      for (const [alias, target] of Object.entries(result.aliases ?? {})) {
        this.aliasRegs.push({ alias, target, source: name });
      }
    }

    const ancestors = [...item.ancestors, { name, key }];
    for (const [childName, childDef] of Object.entries(nested.data)) {
      await this.loadOne({
        chain: [...chain, childName],
        kind,
        def: childDef,
        base: root,
        parentBoundary: boundary,
        locked: item.locked,
        ancestors,
      });
    }

    // The parent's values were rewritten in the parent's scope, as a host override keeps the host's.
    for (const { section, identity, def } of overrides) {
      this.checkOverride(section, identity, `source "${name}"`);
      this.entries[section][identity] = deepMerge(this.entries[section][identity], def);
    }
  }

  private async fetch(chain: string[], def: SourceDefinition, locked: boolean): Promise<FetchedSource> {
    let lockedCommit: string | undefined;
    if (locked) lockedCommit = planLock(this.mode, this.getLock(), chain, def, this.ctx.githubBase).commit;
    // Two sources at the same repo and pin, or the same commit, share one fetch.
    const memoKey = lockedCommit
      ? `commit:${lockedCommit}`
      : `pin:${sourceUrl(def, this.ctx.githubBase)}\u0000${describePin(def)}`;
    let r = this.fetched.get(memoKey);
    if (!r) {
      r = await resolveSource(def, chain, this.ctx, lockedCommit);
      this.fetched.set(memoKey, r);
      this.fetched.set(`commit:${r.commit}`, r);
    }
    this.usedCommits.add(r.commit);
    if (locked) {
      this.liveChains.push(chain);
      if (this.mode !== 'frozen') this.getLock().record(chain, def, r.commit, this.ctx.githubBase);
    }
    return r;
  }

  /** Add a source's own (already rewritten) entries under their identities. */
  private addEntries(name: string, section: Section, own: Record<string, unknown>): void {
    for (const [entry, def] of Object.entries(own)) {
      const identity = `${name}${SOURCE_SEPARATOR}${entry}`;
      this.entries[section][identity] = def;
      this.owners.set(`${section}\u0000${identity}`, name);
    }
  }

  // -- merge, aliases, lockfile ------------------------------------------------

  /**
   * Source entries first, then the host's. A host entry whose prefix is a
   * declared source must name an identity the source defines, and deep-merges
   * over it; anything else is a plain host name.
   */
  private mergeSection(
    section: Section,
    hostEntries: Record<string, unknown>,
    declared: Set<string>,
  ): Record<string, unknown> {
    const merged: Record<string, unknown> = { ...this.entries[section] };
    for (const [key, hostDef] of Object.entries(hostEntries)) {
      const [ns] = splitSourceName(key);
      // Everything the host writes, plain entries and overrides alike, keeps
      // its bare `${path.x}` meaning (the host's folder) wherever it runs.
      const written = hostPaths(hostDef);
      if (ns === undefined || !declared.has(ns)) {
        merged[key] = written;
        continue;
      }
      this.checkOverride(section, key, 'the host config');
      merged[key] = deepMerge(merged[key], written);
    }
    return merged;
  }

  /**
   * An entry named with a source's identity must name one that source
   * defines, and agents cannot be overridden. `by` is who wrote the entry.
   */
  private checkOverride(section: Section, identity: string, by: string): void {
    const owner = this.longestSource(identity);
    const label = this.labels.get(owner) ?? `Source "${owner}"`;
    const local = identity.slice(owner.length + 1);
    if (section === 'agents') {
      throw new Error(
        `${label}: ${by} cannot override agent "${identity}"; give the agent a name without a source prefix`,
      );
    }
    if (identity in this.entries[section]) return;
    const singular = section.slice(0, -1);
    const names = Object.keys(this.entries[section])
      .filter((id) => this.owners.get(`${section}\u0000${id}`) === owner)
      .map((id) => id.slice(owner.length + 1));
    const near = closest(local, names);
    throw new Error(
      `${label}: ${by} overrides ${singular} "${identity}", but the source defines no ${singular} "${local}". ` +
        (near.length ? `Closest: ${near.map((n) => `${owner}:${n}`).join(', ')}` : `It defines no ${section}.`),
    );
  }

  /** The longest loaded source name that prefixes `name`. */
  private longestSource(name: string): string {
    let best = '';
    for (const s of Object.keys(this.sources)) {
      if (name.startsWith(s + SOURCE_SEPARATOR) && s.length > best.length) best = s;
    }
    return best;
  }

  private resolveAliases(merged: Record<Section, Record<string, unknown>>): Record<string, string> {
    const firstWins = this.profile.aliasConflicts === 'first-wins';
    const names = new Set(SECTIONS.flatMap((s) => Object.keys(merged[s])));
    const registered = new Set(this.options.registeredTasks ?? []);
    const aliases: Record<string, string> = {};
    const from = new Map<string, string>();
    for (const { alias, target, source } of this.aliasRegs) {
      const clash =
        alias in aliases
          ? `an alias from source "${from.get(alias)}"`
          : names.has(alias)
            ? 'a config name'
            : registered.has(alias)
              ? 'a task registered in code'
              : undefined;
      if (clash) {
        const text = `alias "${alias}" (for ${target}) matches ${clash}`;
        if (firstWins) {
          this.warn(`${source}: ${text}; keeping the earlier name`);
          continue;
        }
        throw new Error(`${this.labels.get(source) ?? source}: ${text}`);
      }
      aliases[alias] = target;
      from.set(alias, source);
    }
    return aliases;
  }

  private getLock(): Lockfile {
    this.lock ??= Lockfile.read(this.lockFile);
    return this.lock;
  }

  /** Write the lockfile with only the entries still in use, and prune the cache. */
  finishLock(): void {
    const lock = this.lock ?? (fs.existsSync(this.lockFile) ? this.getLock() : undefined);
    if (lock && this.mode !== 'frozen') {
      const kept = lock.chains.filter((c) => this.replaced.some((r) => c === r || c.startsWith(r + SOURCE_SEPARATOR)));
      lock.retainOnly([...this.liveChains, ...kept.map((c) => c.split(SOURCE_SEPARATOR))]);
      lock.write();
    }
    pruneCache(this.ctx.cacheDir, [...(lock?.commits() ?? []), ...this.usedCommits]);
  }

  // -- helpers -----------------------------------------------------------------

  private label(chain: string[], def: SourceDefinition, kind: Kind): string {
    const name = chain.join(SOURCE_SEPARATOR);
    if (def.path === undefined) return describeSource(chain, def, this.ctx.githubBase);
    if (chain.length === 1 && kind === 'local') return `Source "${name}" (local path ${def.path})`;
    if (chain.length === 1 && kind === 'host') return `Source "${name}" (host source ${def.path})`;
    return `Source "${name}" (path ${def.path})`;
  }

  private warn(text: string): void {
    this.warnings.push(text);
    this.logger.warn(text);
  }

  /** Run a host hook, prefixing its error with the source. */
  private async wrap<R>(name: string, fn: () => R | Promise<R>): Promise<R> {
    try {
      return await fn();
    } catch (err) {
      throw new Error(`${this.labels.get(name) ?? name}: ${message(err)}`, { cause: err });
    }
  }
}

function defaultParse(raw: Record<string, unknown>, label: string, file: string): ParsedManifest {
  const r = EngineConfigSchema.safeParse(raw);
  if (!r.success) {
    const issues = r.error.issues.map((i) => `  - ${i.path.join('.') || '(root)'}: ${i.message}`);
    throw new Error(`${label}: invalid manifest ${file}:\n${issues.join('\n')}`);
  }
  return { config: r.data };
}

// ---------------------------------------------------------------------------
// Identity rewrite
// ---------------------------------------------------------------------------

function prefixed(prefix: string, name: string): string {
  return name === 'None' ? name : `${prefix}${SOURCE_SEPARATOR}${name}`;
}

/** `${steps.<name>` (not a step number). */
const STEP_REF = /\$\{steps\.(?!\d+[.}])/g;
/** `${path.<x>}`. */
const PATH_REF = /\$\{path\.([^}]+)\}/g;

function isHostPath(ref: string): boolean {
  return ref === 'host' || ref.startsWith(`host${SOURCE_SEPARATOR}`);
}

/** Rewrite `${steps.<name>...}` and `${path.x}` in every string under `value`. */
function rewriteRefs<V>(prefix: string, value: V): V {
  if (typeof value === 'string') {
    return value
      .replace(STEP_REF, () => `\${steps.${prefix}${SOURCE_SEPARATOR}`)
      .replace(PATH_REF, (m, ref: string) => (isHostPath(ref) ? m : `\${path.${prefix}${SOURCE_SEPARATOR}${ref}}`)) as V;
  }
  if (Array.isArray(value)) return value.map((v) => rewriteRefs(prefix, v)) as V;
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) out[k] = rewriteRefs(prefix, v);
    return out as V;
  }
  return value;
}

function rewriteTask(prefix: string, def: TaskDefinition): TaskDefinition {
  const out = rewriteRefs(prefix, def);
  if (out.class_path !== undefined) out.class_path = prefixed(prefix, out.class_path);
  if (out.replaced_by !== undefined) out.replaced_by = prefixed(prefix, out.replaced_by);
  return out;
}

function rewriteFlow(prefix: string, def: FlowDefinition): FlowDefinition {
  const out = rewriteRefs(prefix, def);
  if (out.steps) {
    const steps: Record<string, FlowStep> = {};
    for (const [k, step] of Object.entries(out.steps)) steps[k] = rewriteStep(prefix, step);
    out.steps = steps;
  }
  for (const hook of ['on_start', 'on_success', 'on_failure', 'finally'] as const) {
    if (out[hook]) out[hook] = out[hook].map((s) => rewriteStep(prefix, s));
  }
  if (out.replaced_by !== undefined) out.replaced_by = prefixed(prefix, out.replaced_by);
  return out;
}

function rewriteStep(prefix: string, step: FlowStep): FlowStep {
  const out: FlowStep = { ...step };
  if (step.task !== undefined) out.task = prefixed(prefix, step.task);
  if (step.flow !== undefined) out.flow = prefixed(prefix, step.flow);
  // A flow step's options are overrides keyed by the child flow's task names.
  if (step.flow !== undefined && step.flow !== 'None' && step.options) {
    const options: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(step.options)) options[prefixed(prefix, k)] = v;
    out.options = options;
  }
  return out;
}

function rewriteAgent(prefix: string, def: AgentDefinition): AgentDefinition {
  const out = rewriteRefs(prefix, def);
  if (out.tools) {
    out.tools = out.tools.map((t: AgentTool) => {
      const tool = { ...t };
      if (tool.task !== undefined) tool.task = prefixed(prefix, tool.task);
      if (tool.flow !== undefined) tool.flow = prefixed(prefix, tool.flow);
      if (tool.agent !== undefined) tool.agent = prefixed(prefix, tool.agent);
      return tool;
    });
  }
  return out;
}

/**
 * In a host override, a bare `${path.x}` means the host's folder. Write it as
 * `${path.host:x}` so it keeps that meaning when the entry runs in the source.
 * The same holds for everything else the host writes (plain entries, run params).
 * @internal
 */
export function hostPaths<V>(value: V): V {
  if (typeof value === 'string') {
    return value.replace(PATH_REF, (m, ref: string) => {
      if (isHostPath(ref)) return m;
      // A chain (`B:x`) is already addressed; only a bare `x` is the host's.
      if (ref.includes(SOURCE_SEPARATOR)) return m;
      return `\${path.host${SOURCE_SEPARATOR}${ref}}`;
    }) as V;
  }
  if (Array.isArray(value)) return value.map((v) => hostPaths(v)) as V;
  if (value && typeof value === 'object') {
    // Runtime values (AbortSignal, Date, class instances) pass by identity.
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) return value;
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) out[k] = hostPaths(v);
    return out as V;
  }
  return value;
}

// ---------------------------------------------------------------------------
// Paths and names
// ---------------------------------------------------------------------------

/**
 * The real path of `p`; for a path that does not exist yet, the real path of
 * its nearest existing ancestor with the rest appended.
 */
function realpathLoose(p: string): string {
  const rest: string[] = [];
  let cur = path.resolve(p);
  for (;;) {
    try {
      return path.join(fs.realpathSync.native(cur), ...rest.reverse());
    } catch {
      const parent = path.dirname(cur);
      if (parent === cur) return path.join(cur, ...rest.reverse());
      rest.push(path.basename(cur));
      cur = parent;
    }
  }
}

/**
 * Whether `p` is `dir` or inside it, comparing real paths so symlinks cannot escape.
 * @internal
 */
export function isInside(p: string, dir: string): boolean {
  const rel = path.relative(realpathLoose(dir), realpathLoose(p));
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Up to three names closest to `name` by edit distance. */
function closest(name: string, names: string[]): string[] {
  return names
    .map((n) => ({ n, d: editDistance(name, n) }))
    .sort((a, b) => a.d - b.d || a.n.localeCompare(b.n))
    .slice(0, 3)
    .map((x) => x.n);
}

function editDistance(a: string, b: string): number {
  const prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let diag = prev[0]!;
    prev[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const up = prev[j]!;
      prev[j] = Math.min(up + 1, prev[j - 1]! + 1, diag + (a[i - 1] === b[j - 1] ? 0 : 1));
      diag = up;
    }
  }
  return prev[b.length]!;
}
