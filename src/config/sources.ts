import * as fs from 'node:fs';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { deepMerge } from './deep-merge.js';
import { loadRawYaml } from './loader.js';
import {
  EngineConfigSchema,
  type FlowDefinition,
  type FlowStep,
  type SourceDefinition,
  type TaskDefinition,
} from './schema.js';

const run = promisify(execFile);

/** Separates a source namespace from a name: `npsp:deploy`. */
export const SOURCE_SEPARATOR = ':';

/** A source after fetching: where its files are and whether its code may load. */
export interface ResolvedSource {
  namespace: string;
  /** Absolute path to the source's root folder. */
  dir: string;
  /** Whether the registry may import task classes from `dir`. Draft: true for `path` sources only. */
  allowRemoteCode: boolean;
  /** The configured definition, as written. */
  definition: SourceDefinition;
}

/** Draft options; replaced by `LoadSourcesOptions` (sources-types.ts) in Task 3. */
interface DraftLoadSourcesOptions {
  /** Folder of the host config; `path` sources resolve against it. */
  configDir: string;
  /** Manifest filename a source is read from. */
  filename: string;
  /** Where fetched git sources are kept. Default: `<configDir>/.flowkit/sources`. */
  cacheDir?: string;
  /**
   * Fetch git sources again even when a copy is cached. A `commit` pin never
   * changes, so a cached copy is reused regardless.
   */
  refresh?: boolean;
}

interface DraftLoadedSources<T> {
  /** The host config with every source's tasks and flows merged in as `<ns>:<name>`. */
  config: T;
  /** Each source by namespace. Pass to `new TaskRegistry({ sources })`. */
  sources: Record<string, ResolvedSource>;
}

interface ConfigWithSources {
  tasks?: Record<string, TaskDefinition>;
  flows?: Record<string, FlowDefinition>;
  sources?: Record<string, SourceDefinition>;
}

/**
 * Fetch each entry under `sources:` and merge its tasks and flows into the
 * host config as `<ns>:<name>`.
 *
 * Within a source, every task and flow reference is namespaced too: a source
 * flow's `task: deploy` becomes `task: npsp:deploy`, its task's
 * `class_path: tasks.Deploy` becomes `npsp:tasks.Deploy` (which the registry
 * resolves inside the source's folder), and `${steps.deploy...}` becomes
 * `${steps.npsp:deploy...}`. A host entry with the same key is deep-merged on
 * top, so the host can change a source task's options without copying it.
 *
 * A source's own `sources:` are not followed.
 */
export async function loadSources<T extends ConfigWithSources>(
  config: T,
  options: DraftLoadSourcesOptions,
): Promise<DraftLoadedSources<T>> {
  const defs = config.sources ?? {};
  const sources: Record<string, ResolvedSource> = {};
  let tasks: Record<string, unknown> = {};
  let flows: Record<string, unknown> = {};

  for (const [ns, def] of Object.entries(defs)) {
    const dir = await materializeSource(ns, def, options);
    const file = path.join(dir, def.manifest ?? options.filename);
    if (!fs.existsSync(file)) {
      throw new Error(`Source "${ns}" has no config file: ${file}`);
    }
    const parsed = EngineConfigSchema.parse(loadRawYaml(file) ?? {});
    tasks = { ...tasks, ...namespaceTasks(ns, parsed.tasks) };
    flows = { ...flows, ...namespaceFlows(ns, parsed.flows) };
    sources[ns] = {
      namespace: ns,
      dir,
      allowRemoteCode: def.path !== undefined,
      definition: def,
    };
  }

  if (Object.keys(sources).length === 0) return { config, sources };

  return {
    config: {
      ...config,
      tasks: deepMerge(tasks, config.tasks) as T['tasks'],
      flows: deepMerge(flows, config.flows) as T['flows'],
    },
    sources,
  };
}

/** Split `npsp:deploy` into `['npsp', 'deploy']`; a plain name has no namespace. */
export function splitSourceName(name: string): [namespace: string | undefined, rest: string] {
  const i = name.indexOf(SOURCE_SEPARATOR);
  return i > 0 ? [name.slice(0, i), name.slice(i + 1)] : [undefined, name];
}

// ---------------------------------------------------------------------------
// Namespacing
// ---------------------------------------------------------------------------

function prefix(ns: string, name: string): string {
  if (name === 'None' || splitSourceName(name)[0] !== undefined) return name;
  return `${ns}${SOURCE_SEPARATOR}${name}`;
}

function namespaceTasks(
  ns: string,
  tasks: Record<string, TaskDefinition>,
): Record<string, TaskDefinition> {
  const out: Record<string, TaskDefinition> = {};
  for (const [name, def] of Object.entries(tasks)) {
    out[prefix(ns, name)] = def.class_path ? { ...def, class_path: prefix(ns, def.class_path) } : def;
  }
  return out;
}

function namespaceFlows(
  ns: string,
  flows: Record<string, FlowDefinition>,
): Record<string, FlowDefinition> {
  const out: Record<string, FlowDefinition> = {};
  for (const [name, def] of Object.entries(flows)) {
    const steps: Record<string, FlowStep> = {};
    for (const [key, step] of Object.entries(def.steps)) steps[key] = namespaceStep(ns, step);
    const hooks = (h: FlowStep[] | undefined) => h?.map((s) => namespaceStep(ns, s));
    out[prefix(ns, name)] = {
      ...def,
      steps,
      ...(def.on_start && { on_start: hooks(def.on_start) }),
      ...(def.on_success && { on_success: hooks(def.on_success) }),
      ...(def.on_failure && { on_failure: hooks(def.on_failure) }),
      ...(def.finally && { finally: hooks(def.finally) }),
      ...(def.checks && { checks: namespaceStepRefs(ns, def.checks) }),
      ...(def.replaced_by && { replaced_by: prefix(ns, def.replaced_by) }),
    };
  }
  return out;
}

function namespaceStep(ns: string, step: FlowStep): FlowStep {
  const out: FlowStep = { ...step };
  if (step.task) out.task = prefix(ns, step.task);
  if (step.flow) out.flow = prefix(ns, step.flow);
  if (step.options) out.options = namespaceStepRefs(ns, step.options);
  if (typeof step.when === 'string') out.when = namespaceStepRefs(ns, step.when);
  if (step.checks) out.checks = namespaceStepRefs(ns, step.checks);
  return out;
}

/**
 * `${steps.<task name>...}` names a step by its task, which is now
 * `<ns>:<task name>`. Step numbers and already-namespaced names are left alone.
 */
const STEP_REF = /\$\{steps\.(?!\d+[.}])(?![\w-]+:)/g;

function namespaceStepRefs<V>(ns: string, value: V): V {
  if (typeof value === 'string') {
    return value.replace(STEP_REF, `\${steps.${ns}${SOURCE_SEPARATOR}`) as V;
  }
  if (Array.isArray(value)) return value.map((v) => namespaceStepRefs(ns, v)) as V;
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) out[k] = namespaceStepRefs(ns, v);
    return out as V;
  }
  return value;
}

// ---------------------------------------------------------------------------
// Fetching
// ---------------------------------------------------------------------------

async function materializeSource(
  ns: string,
  def: SourceDefinition,
  options: DraftLoadSourcesOptions,
): Promise<string> {
  if (def.path !== undefined) {
    const dir = path.resolve(options.configDir, def.path);
    if (!fs.existsSync(dir)) throw new Error(`Source "${ns}" path does not exist: ${dir}`);
    return dir;
  }

  const url = def.github !== undefined ? githubUrl(def.github) : def.git!;
  const ref = def.commit ?? (def.tag && `refs/tags/${def.tag}`) ?? (def.branch && `refs/heads/${def.branch}`) ?? def.ref ?? 'HEAD';
  const cacheDir = options.cacheDir ?? path.join(options.configDir, '.flowkit', 'sources');
  const key = createHash('sha256').update(`${url}#${ref}`).digest('hex').slice(0, 12);
  const dir = path.join(cacheDir, ns, key);

  const cached = fs.existsSync(path.join(dir, '.git'));
  if (cached && (def.commit !== undefined || !options.refresh)) return dir;

  // Fetch into a sibling folder and swap it in, so a failed fetch never
  // leaves a half-written copy where the next run would trust it.
  const tmp = `${dir}.tmp-${process.pid}-${Date.now()}`;
  fs.mkdirSync(tmp, { recursive: true });
  try {
    await git(['init', '-q'], tmp);
    await git(['fetch', '-q', '--depth', '1', url, ref], tmp);
    await git(['-c', 'advice.detachedHead=false', 'checkout', '-q', 'FETCH_HEAD'], tmp);
  } catch (err) {
    fs.rmSync(tmp, { recursive: true, force: true });
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(`Source "${ns}": could not fetch ${ref} from ${url}\n${detail}`);
  }
  fs.rmSync(dir, { recursive: true, force: true });
  fs.renameSync(tmp, dir);
  return dir;
}

function githubUrl(spec: string): string {
  return /^[\w.-]+\/[\w.-]+$/.test(spec) ? `https://github.com/${spec}.git` : spec;
}

async function git(args: string[], cwd: string): Promise<void> {
  await run('git', args, { cwd, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } });
}
