import type { AgentDefinition, FlowDefinition, FlowStep, TaskDefinition } from '../config/schema.js';
import type { SourceOrigin } from '../config/sources-types.js';

/**
 * Names and addresses for tasks and flows that come from sources.
 *
 * After `loadSources`, every name in config is final: names inside source `A`
 * were written as identities (`A:deploy`), and names the host wrote mean host
 * names. Only names that come from code at run time (`ctx.step` targets,
 * `BaseTask.resolve()`/`call()`, `RollbackRecord.taskName`) are qualified with
 * the scope of the task that produced them, through `resolveName`.
 */

/** Separates a source chain from a name: `studio:lib:deploy`. */
const SEP = ':';

/** Targets with these extensions are files in the source, not class paths. */
const SCRIPT_EXTENSIONS = ['.ts', '.js', '.mjs', '.sh'] as const;

export type ScriptExtension = (typeof SCRIPT_EXTENSIONS)[number];

/** What a source needs to be addressed: its root, plus what error messages name. */
export interface SourceAddress {
  /** Absolute folder names, class paths and files resolve from. */
  root: string;
  /** Absolute folder no path may leave (`LoadedSource.boundary`). Defaults to `root`. */
  boundary?: string;
  origin?: SourceOrigin;
  commit?: string;
  /** Resolve a path under the root with the boundary check (`LoadedSource.file`). */
  file?(relPath: string): string;
}

/**
 * Qualify a name from code with the scope it was produced in, then follow an
 * alias. Inside scope `A`, every name gets `A:` in front, even one that already
 * contains a namespace; in the host scope (`''` or undefined) the name is used
 * as written. An alias registered for the qualified name resolves to its
 * identity.
 */
export function resolveName(
  name: string,
  scope?: string,
  aliases?: Readonly<Record<string, string>>,
): string {
  const qualified = scope ? `${scope}${SEP}${name}` : name;
  return aliases && Object.hasOwn(aliases, qualified) ? aliases[qualified]! : qualified;
}

/**
 * The source a name belongs to: the longest declared source chain it starts
 * with (`a:b` for `a:b:tasks.X`), or `''` for the host. A prefix that is not a
 * declared source is part of a plain name, so `build:prod` is a host name.
 */
export function sourceScope(name: string, sources: Iterable<string>): string {
  let best = '';
  for (const s of sources) {
    if (s.length > best.length && name.startsWith(`${s}${SEP}`)) best = s;
  }
  return best;
}

/** The script extension a target ends with, if any. */
export function scriptExtension(target: string): ScriptExtension | undefined {
  return SCRIPT_EXTENSIONS.find((ext) => target.endsWith(ext));
}

/**
 * `Source "a:b" (<origin>, <pin>)`: the prefix of a resolution error, naming
 * the chain, where the source came from and what it was pinned to.
 */
export function describeSourceAddress(name: string, source: SourceAddress): string {
  const o = source.origin;
  let where: string;
  if (!o) where = source.root;
  else if (o.kind === 'git') {
    const url = o.url.replace(/(\/\/)[^/@\s]+@/g, '$1');
    const at = source.commit ? ` at ${source.commit.slice(0, 12)}` : '';
    where = `${url}, ${o.pin ?? 'default branch'}${at}`;
  } else if (o.kind === 'local') where = `local path ${o.path}`;
  else if (o.kind === 'host') where = `host source ${o.path}`;
  else where = `path ${o.path}`;
  return `Source "${name}" (${where})`;
}

/** A name a source uses but does not define, served by a task the host registered in code. */
export interface SourceFallback {
  /** The name as written in config: `A:shell`. */
  name: string;
  /** The source chain that uses it: `A`. */
  source: string;
  /** The task registered in code it resolves to: `shell`. */
  task: string;
}

/** The parts of a loaded config `findSourceFallbacks` reads. */
export interface FallbackInput {
  config: {
    tasks?: Record<string, TaskDefinition>;
    flows?: Record<string, FlowDefinition>;
    agents?: Record<string, AgentDefinition>;
  };
  /** Loaded sources keyed by chain (`loadSources(...).sources`); only the keys are read. */
  sources: Readonly<Record<string, unknown>>;
  aliases?: Readonly<Record<string, string>>;
}

/**
 * The names sources use that fall back to a task the host registered in code,
 * such as `A:shell` → `shell` when source `A` defines no `shell`. Read from the
 * loaded config: every task's class path (its `class_path`, else its name) and
 * every step target and agent tool task that names no configured task, agent
 * or alias. A name with a script extension is a file, never a fallback, and a
 * name the host registered exactly as written is not a fallback either.
 *
 * `registeredTasks` are the names registered with `TaskRegistry.register` (see
 * `TaskRegistry.registeredNames`). Class paths registered with
 * `registerClassPath` are the host's own class paths and never serve a source.
 */
export function findSourceFallbacks(
  loaded: FallbackInput,
  registeredTasks: Iterable<string>,
): SourceFallback[] {
  const registered = new Set(registeredTasks);
  const sources = Object.keys(loaded.sources);
  if (sources.length === 0) return [];
  const tasks = loaded.config.tasks ?? {};
  const agents = loaded.config.agents ?? {};
  const aliases = loaded.aliases ?? {};
  const defined = (name: string) =>
    Object.hasOwn(tasks, name) || Object.hasOwn(agents, name) || Object.hasOwn(aliases, name);

  const out = new Map<string, SourceFallback>();
  const consider = (name: string) => {
    if (out.has(name) || registered.has(name)) return;
    const fb = fallbackOf(name, sources, (n) => registered.has(n));
    if (fb) out.set(name, fb);
  };

  for (const [name, def] of Object.entries(tasks)) consider(def.class_path ?? name);
  const target = (name: string | undefined) => {
    if (name && name !== 'None' && !defined(name)) consider(name);
  };
  const steps = (list: FlowStep[] | undefined) => list?.forEach((s) => target(s.task));
  for (const flow of Object.values(loaded.config.flows ?? {})) {
    steps(Object.values(flow.steps ?? {}));
    steps(flow.on_start);
    steps(flow.on_success);
    steps(flow.on_failure);
    steps(flow.finally);
  }
  for (const agent of Object.values(agents)) {
    for (const tool of agent.tools ?? []) target(tool.task);
  }
  return [...out.values()].sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * The fallback for one source-qualified name, or undefined: the name's source,
 * and the rest of the name when it is registered in code and is not a file.
 */
export function fallbackOf(
  name: string,
  sources: Iterable<string>,
  isRegistered: (name: string) => boolean,
): SourceFallback | undefined {
  const source = sourceScope(name, sources);
  if (!source) return undefined;
  const task = name.slice(source.length + SEP.length);
  if (scriptExtension(task) || !isRegistered(task)) return undefined;
  return { name, source, task };
}
