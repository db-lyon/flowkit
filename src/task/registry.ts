import * as path from 'node:path';
import * as fs from 'node:fs';
import { pathToFileURL } from 'node:url';
import {
  type BaseTask,
  extendsBaseTask,
  resolveTaskContext,
  type TaskContext,
  type TaskContextInput,
} from './base-task.js';
import type { TaskDefinition, OptionSpecs, OutputSpecs } from '../config/schema.js';
import { resolveTaskDefinition } from './task-resolution.js';
import { applyOptionDefaults, mergeOptionSpecs, taskClassMetadata } from './options-schema.js';
import {
  describeSourceAddress,
  fallbackOf,
  resolveName,
  scriptExtension,
  sourceScope,
  type SourceAddress,
} from './names.js';
import { shellScriptTask } from './shell-task.js';
import { resolvePathReference } from './paths.js';
import { IMPORT_HOOK_HINT, importHookFailure, useSourceImportHook } from './import-hook.js';

export type TaskConstructor = new (
  ctx: TaskContext,
  options: Record<string, unknown>,
) => BaseTask;

/**
 * Everything known about one task, for a host's `describe`, `list` or docs.
 * Field names follow the YAML keys so a description can be printed as config.
 */
export interface TaskDescription {
  /** The name asked about: a configured task name, a registered name or a class path. */
  name: string;
  /** What the name resolves to in the registry. */
  class_path: string;
  /** The definition's description, else the class's static `description`. */
  description?: string;
  group?: string;
  /**
   * Default options a run starts from: schema defaults, then the definition's
   * `options`. Uninterpolated, so `${...}` references show as written.
   */
  options: Record<string, unknown>;
  /** The class's static `optionsSchema` refined by the definition's `options_schema`. */
  options_schema?: OptionSpecs;
  /** The class's static `outputs` refined by the definition's `outputs`. */
  outputs?: OutputSpecs;
  idempotent?: boolean;
  reversible?: boolean;
  /** The definition's `deprecated`, else the class's static one. */
  deprecated?: boolean | string;
  /** The definition's `replaced_by`, else the class's static `replacedBy`. */
  replaced_by?: string;
  /**
   * Set when the class path is a source's name for a task the host registered
   * in code (`A:shell` → `shell`): the registered name it falls back to.
   */
  fallback?: string;
}

/** Candidate files for a class path under a source root; see `SourceProfile.classPathCandidates`. */
export type ClassPathCandidates = (classPath: string, root: string) => string[];

type SourceContextFor = (source: SourceAddress) => Record<string, unknown> | undefined;

const EMPTY_CONTEXT: Readonly<Record<string, unknown>> = Object.freeze({});

export interface TaskRegistryOptions {
  /** Authorize project code before resolving it, including on cache hits. */
  beforeDynamic?: (name: string) => void | Promise<void>;
  /** Resolve only registered names and class paths, including aliases to them. */
  registeredOnly?: boolean;
  /**
   * The directory a dotted `class_path` is resolved against when it is not
   * registered. Usually the folder of the config file that names it. Defaults
   * to `process.cwd()`, read at lookup time.
   */
  baseDir?: string;
  /**
   * Sources a `<source>:<target>` is resolved in, keyed by chain (`studio`,
   * `studio:lib`): usually `loadSources(...).sources`. See `resolve`.
   */
  sources?: Record<string, SourceAddress>;
  /** Alias name to identity, usually `loadSources(...).aliases`. */
  aliases?: Record<string, string>;
  /**
   * Candidate files for a class path in a source, usually the profile's
   * `classPathCandidates`. Default: `<p>.ts`, `<p>.js`, `<p>/index.ts`,
   * `<p>/index.js` under the source root.
   */
  classPathCandidates?: ClassPathCandidates;
  /**
   * The host config's folder, for `${path.host}` and the host's `${path.x}`.
   * `useSources` takes it from `loadSources(...).hostDir`.
   */
  hostDir?: string;
}

export class TaskRegistry {
  private classPathMap = new Map<string, TaskConstructor>();
  private nameMap = new Map<string, TaskConstructor>();
  private dynamicCache = new Map<string, TaskConstructor>();
  /** Where unregistered class paths are looked up; undefined means the cwd. */
  readonly baseDir: string | undefined;
  private sourceMap: Record<string, SourceAddress>;
  private aliasMap: Record<string, string>;
  private candidatesFor: ClassPathCandidates | undefined;
  private contextForSource: SourceContextFor | undefined;
  private scopeContextCache = new Map<string, Record<string, unknown>>();
  private hostFolder: string | undefined;
  private readonly registeredOnly: boolean;
  private readonly beforeDynamic: TaskRegistryOptions['beforeDynamic'];

  constructor(options: TaskRegistryOptions = {}) {
    this.beforeDynamic = options.beforeDynamic;
    this.registeredOnly = options.registeredOnly ?? false;
    this.baseDir = options.baseDir;
    this.hostFolder = options.hostDir;
    this.sourceMap = options.sources ?? {};
    this.aliasMap = options.aliases ?? {};
    this.candidatesFor = options.classPathCandidates;
    if (!this.registeredOnly) useSourceImportHook(Object.values(this.sourceMap).map((s) => s.boundary ?? s.root));
  }

  /**
   * Address the sources `loadSources` returned: their roots for class paths and
   * files, and their aliases. Pass the profile to use its `classPathCandidates`
   * and `contextFor` (see `scopeContext`). Replaces any sources and aliases set
   * before.
   */
  useSources<S extends SourceAddress>(
    loaded: { sources: Record<string, S>; aliases?: Record<string, string>; hostDir?: string },
    profile?: {
      classPathCandidates?: ClassPathCandidates;
      contextFor?: (source: S) => Record<string, unknown> | undefined;
    },
  ): this {
    this.sourceMap = loaded.sources;
    this.aliasMap = loaded.aliases ?? {};
    if (loaded.hostDir !== undefined) this.hostFolder = loaded.hostDir;
    if (profile?.classPathCandidates) this.candidatesFor = profile.classPathCandidates;
    if (profile?.contextFor) this.contextForSource = profile.contextFor as SourceContextFor;
    this.dynamicCache.clear();
    this.scopeContextCache.clear();
    if (!this.registeredOnly) useSourceImportHook(Object.values(loaded.sources).map((s) => s.boundary ?? s.root));
    return this;
  }

  /**
   * The values a task running in `scope` gets on its `TaskContext`: the
   * profile's `contextFor(source)`, then `projectDir`, the source's root. Empty
   * for the host scope (`''`) and for a scope that is not a declared source.
   * `contextFor` is called once per source and remembered until the next
   * `useSources`.
   */
  scopeContext(scope: string | undefined): Readonly<Record<string, unknown>> {
    if (!scope) return EMPTY_CONTEXT;
    const src = this.sourceMap[scope];
    if (!src) return EMPTY_CONTEXT;
    let values = this.scopeContextCache.get(scope);
    if (!values) {
      values = { ...this.contextForSource?.(src), projectDir: src.root };
      this.scopeContextCache.set(scope, values);
    }
    return values;
  }

  /** The host config's folder, when known (`hostDir` option or `useSources`). */
  get hostDir(): string | undefined {
    return this.hostFolder;
  }

  /**
   * Resolve the text after `path.` in a `${path...}` reference to an absolute,
   * boundary-checked path. `scope` is the reference scope the text was written
   * in; `hostDir` overrides the registry's host folder.
   */
  resolvePath(ref: string, scope?: string, hostDir?: string): string {
    return resolvePathReference(ref, scope, {
      hostDir: hostDir ?? this.hostFolder,
      sources: this.sourceMap,
    });
  }

  /** The sources this registry addresses, keyed by chain. */
  get sources(): Readonly<Record<string, SourceAddress>> {
    return this.sourceMap;
  }

  /** Alias name to identity. */
  get aliases(): Readonly<Record<string, string>> {
    return this.aliasMap;
  }

  /**
   * Qualify a name from code with the scope it runs in, then follow an alias:
   * inside scope `A`, `deploy` is `A:deploy`. With no scope (the host), only
   * the alias is followed, so a host caller may use an identity or an alias.
   */
  resolveName(name: string, scope?: string): string {
    return resolveName(name, scope, this.aliasMap);
  }

  /**
   * The source scope work named `name` runs in: the longest source chain the
   * name (or the identity its alias points to) starts with, or `''` for the host.
   */
  scopeOf(name: string): string {
    return sourceScope(this.resolveName(name), Object.keys(this.sourceMap));
  }

  /**
   * The task registered in code a source-qualified name falls back to
   * (`A:shell` → `shell`), or undefined when the name is not a fallback.
   */
  fallbackFor(name: string): string | undefined {
    if (this.registeredOnly) return undefined;
    if (this.classPathMap.has(name) || this.nameMap.has(name)) return undefined;
    return fallbackOf(name, Object.keys(this.sourceMap), (n) => this.nameMap.has(n))?.task;
  }

  /** Register a task by short name (e.g. `'deploy'`). */
  register(name: string, ctor: TaskConstructor): this {
    this.nameMap.set(name, ctor);
    return this;
  }

  /** Register a task by class path (e.g. `'my.tasks.Deploy'`). */
  registerClassPath(classPath: string, ctor: TaskConstructor): this {
    this.classPathMap.set(classPath, ctor);
    return this;
  }

  /** Bulk-register by short name. */
  registerAll(entries: Record<string, TaskConstructor>): this {
    for (const [name, ctor] of Object.entries(entries)) {
      this.nameMap.set(name, ctor);
    }
    return this;
  }

  /** Bulk-register by class path. */
  registerClassPaths(entries: Record<string, TaskConstructor>): this {
    for (const [classPath, ctor] of Object.entries(entries)) {
      this.classPathMap.set(classPath, ctor);
    }
    return this;
  }

  /**
   * Resolve a task constructor by name or class path.
   *
   * A name or class path registered exactly as written wins. A name under a
   * source (`A:target`, the longest matching chain) resolves in that source:
   *
   * 1. a file, if the target ends in `.ts`, `.js` or `.mjs`, loaded as a task
   *    class from under the source root; a `.sh` file runs as `bash <file>`
   *    through `ShellTask` (see `shellScriptTask`);
   * 2. a task the host registered in code by name (`register`), such as
   *    `shell`;
   * 3. a class path in the source, through `classPathCandidates` (`/` and `.`
   *    are equivalent).
   *
   * A source's class path never falls back to the host's class paths or files:
   * the error names the source and the candidates tried. Anything else is a
   * host class path, loaded from `baseDir`.
   *
   * A name that is not registered but is an alias (see `aliases`) resolves as
   * the identity it points to.
   */
  async resolve(classPathOrName: string): Promise<TaskConstructor> {
    const builtin =
      this.classPathMap.get(classPathOrName) ?? this.nameMap.get(classPathOrName);
    if (builtin) return builtin;

    const name = Object.hasOwn(this.aliasMap, classPathOrName)
      ? this.aliasMap[classPathOrName]!
      : classPathOrName;
    if (name !== classPathOrName) {
      const target = this.classPathMap.get(name) ?? this.nameMap.get(name);
      if (target) return target;
    }

    if (this.registeredOnly) throw new Error('Task is not registered.');
    const source = sourceScope(name, Object.keys(this.sourceMap));
    if (source) {
      const target = name.slice(source.length + 1);
      const registered = !scriptExtension(target) && this.nameMap.get(target);
      if (registered) return registered;
    }
    await this.beforeDynamic?.(name);
    if (source) return this.resolveInSource(name, source);

    return this.loadDynamic(name);
  }

  private async resolveInSource(name: string, source: string): Promise<TaskConstructor> {
    const cached = this.dynamicCache.get(name);
    if (cached) return cached;
    const src = this.sourceMap[source]!;
    const label = describeSourceAddress(source, src);
    const target = name.slice(source.length + 1);

    const ext = scriptExtension(target);
    if (ext) {
      const file = this.fileIn(src, target, label);
      if (!fs.existsSync(file)) {
        throw new Error(`${label}: cannot resolve task "${name}": no file ${file}`);
      }
      if (ext === '.sh') {
        const ctor = shellScriptTask(file, `${label}: task "${name}"`);
        this.dynamicCache.set(name, ctor);
        return ctor;
      }
      return this.loadInSource(label, name, file, path.basename(target, ext));
    }

    const classPath = target.replace(/\./g, '/');
    const candidates = (this.candidatesFor ?? defaultCandidates)(classPath, src.root).map((c) =>
      path.resolve(src.root, c),
    );
    const found = candidates.find((c) => fs.existsSync(c));
    if (found) {
      return this.loadInSource(label, name, this.fileIn(src, path.relative(src.root, found), label));
    }

    const other = path.extname(target);
    if (other && fs.existsSync(path.resolve(src.root, target))) {
      throw new Error(
        `${label}: "${target}" is a ${other} file; only .ts, .js, .mjs and .sh files run as tasks. ` +
          `Run it with \`task: shell\` and an explicit command, e.g. ` +
          `\`command: <program> \${path.${source}:${target}}\``,
      );
    }
    throw new Error(
      `${label}: cannot resolve task "${name}": no task "${target}" is registered in code, ` +
        `and no class file was found in the source. Searched:\n` +
        candidates.map((c) => `  - ${c}`).join('\n'),
    );
  }

  /** Load a class file found in a source; any failure names the source. */
  private async loadInSource(
    label: string,
    name: string,
    file: string,
    exportName?: string,
  ): Promise<TaskConstructor> {
    try {
      return await this.loadDynamic(name, file, exportName);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const reason = importHookFailure();
      const hint =
        reason !== undefined &&
        (msg.includes('@db-lyon/flowkit') || msg.includes('does not extend BaseTask'))
          ? `\n  Hint: ${IMPORT_HOOK_HINT}. Reason: ${reason}`
          : '';
      throw new Error(`${label}: cannot load task "${name}": ${msg}${hint}`, { cause: err });
    }
  }

  /** `relPath` under a source root, boundary-checked when the source can check it. */
  private fileIn(src: SourceAddress, relPath: string, label: string): string {
    if (!src.file) return path.resolve(src.root, relPath);
    try {
      return src.file(relPath);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(msg.startsWith('Source "') ? msg : `${label}: ${msg}`);
    }
  }

  /**
   * Resolve + instantiate in one call.
   *
   * The phase is resolved *before* construction, not left to `BaseTask`, so a
   * host-authored constructor that reads `ctx.executionPhase` before calling
   * `super()` sees the same value the task will. `resolveTaskContext` is a
   * no-op when the caller already supplied a phase, which is every path through
   * `FlowRunner`.
   */
  async create(
    classPathOrName: string,
    ctx: TaskContextInput,
    options: Record<string, unknown>,
  ): Promise<BaseTask> {
    const TaskClass = await this.resolve(classPathOrName);
    return new TaskClass(resolveTaskContext(ctx), options);
  }

  /**
   * Wrap an existing registered task with a decorator class.
   *
   * The `wrapper` factory receives the original constructor and must return
   * a new constructor — typically a subclass that calls `super.execute()`.
   * Multiple wraps compose: each layer sees the previously wrapped version
   * as its `Original`.
   *
   * ```ts
   * registry.wrap('asset.list', (Original) => {
   *   return class extends Original {
   *     get taskName() { return 'asset.list:filtered'; }
   *     async execute() {
   *       const result = await super.execute();
   *       // post-process result …
   *       return result;
   *     }
   *   };
   * });
   * ```
   */
  wrap(name: string, wrapper: (Original: TaskConstructor) => TaskConstructor): this {
    const original = this.nameMap.get(name) ?? this.classPathMap.get(name);
    if (!original) {
      throw new Error(
        `Cannot wrap task "${name}" — not found in registry. ` +
          `Registered: ${this.listRegistered().join(', ')}`,
      );
    }
    const wrapped = wrapper(original);
    // Always write to nameMap so subsequent resolve() finds it
    this.nameMap.set(name, wrapped);
    return this;
  }

  /**
   * Describe a task: resolve its class (loading it if needed) and fold the
   * class's static metadata together with its configured definition.
   *
   * Pass the configured task definitions (`config.tasks`) to include them;
   * without, only the class is described. `FlowRunner.describeTask` passes the
   * runner's own.
   */
  async describe(
    name: string,
    taskDefinitions?: Record<string, TaskDefinition>,
  ): Promise<TaskDescription> {
    const identity = this.resolveName(name);
    const def = taskDefinitions?.[identity];
    const { classPath, options } = resolveTaskDefinition(identity, taskDefinitions);
    const meta = taskClassMetadata(await this.resolve(classPath));
    const optionsSchema = mergeOptionSpecs(meta.optionsSchema, def?.options_schema);
    const outputs =
      meta.outputs || def?.outputs ? { ...(meta.outputs ?? {}), ...(def?.outputs ?? {}) } : undefined;
    const out: TaskDescription = {
      name,
      class_path: classPath,
      options: applyOptionDefaults(optionsSchema, { ...options }),
    };
    const description = def?.description ?? meta.description;
    if (description !== undefined) out.description = description;
    if (def?.group !== undefined) out.group = def.group;
    if (optionsSchema) out.options_schema = optionsSchema;
    if (outputs) out.outputs = outputs;
    if (def?.idempotent !== undefined) out.idempotent = def.idempotent;
    if (def?.reversible !== undefined) out.reversible = def.reversible;
    const deprecated = def?.deprecated ?? meta.deprecated;
    if (deprecated) out.deprecated = deprecated;
    const replacedBy = def?.replaced_by ?? meta.replacedBy;
    if (replacedBy !== undefined) out.replaced_by = replacedBy;
    const fallback = this.fallbackFor(classPath);
    if (fallback !== undefined) out.fallback = fallback;
    return out;
  }

  /** Return all registered names and class paths. */
  listRegistered(): string[] {
    return [...new Set([...this.nameMap.keys(), ...this.classPathMap.keys()])];
  }

  /**
   * Names registered with `register`, `registerAll` or `wrap`: the tasks a
   * source name may fall back to (see `findSourceFallbacks`).
   */
  registeredNames(): string[] {
    return [...this.nameMap.keys()];
  }

  // ---------------------------------------------------------------------------
  // Dynamic loading — class_path treated as a dotted file path
  // ---------------------------------------------------------------------------

  private async loadDynamic(
    classPath: string,
    knownPath?: string,
    exportName?: string,
  ): Promise<TaskConstructor> {
    const cached = this.dynamicCache.get(classPath);
    if (cached) return cached;

    const candidates = knownPath ? [knownPath] : this.classPathToCandidates(classPath);
    let resolvedPath: string | null = null;

    for (const candidate of candidates) {
      if (fs.existsSync(candidate)) {
        resolvedPath = candidate;
        break;
      }
    }

    if (!resolvedPath) {
      throw new Error(
        `Cannot resolve task "${classPath}". Searched:\n` +
          candidates.map((c) => `  - ${c}`).join('\n'),
      );
    }

    const mod = await import(pathToFileURL(resolvedPath).href);

    const baseName = exportName ?? path.basename(classPath.replace(/^.*:/, '').replace(/\./g, '/'));
    const TaskClass = mod.default ?? mod[baseName];

    if (!TaskClass) {
      throw new Error(
        `Module "${resolvedPath}" does not export a default class or a named export ` +
          `matching "${baseName}"`,
      );
    }

    if (!extendsBaseTask(TaskClass)) {
      throw new Error(`Task class from "${resolvedPath}" does not extend BaseTask`);
    }

    this.dynamicCache.set(classPath, TaskClass as TaskConstructor);
    return TaskClass as TaskConstructor;
  }

  private classPathToCandidates(classPath: string): string[] {
    return defaultCandidates(classPath.replace(/\./g, '/'), this.baseDir ?? process.cwd());
  }
}

/** `<p>.ts`, `<p>.js`, `<p>/index.ts`, `<p>/index.js` under `root`. */
function defaultCandidates(classPath: string, root: string): string[] {
  return [
    path.resolve(root, `${classPath}.ts`),
    path.resolve(root, `${classPath}.js`),
    path.resolve(root, `${classPath}/index.ts`),
    path.resolve(root, `${classPath}/index.js`),
  ];
}
