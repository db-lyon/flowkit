/**
 * Reference resolution for configured option values. Shared infrastructure —
 * the flow layer resolves step options with it, the task layer resolves a
 * called task's configured defaults with it.
 *
 * Option values may contain `${<namespace>.<path>}` references:
 *
 *   ${steps.<id>.<path>}  → value from a previously completed step
 *   ${error.<path>}       → error info, only inside on_failure / finally hooks
 *   ${<ns>.<path>}        → value from a host-supplied namespace in `namespaces`
 *                           (e.g. ${project.package.namespace}, ${org.username},
 *                           ${env.HOME}) — the resolver is namespace-extensible,
 *                           symmetric with the pluggable `conditionEvaluator`.
 *
 * `path` is reserved and parsed whole: `${path.x}`, `${path.B:x}`, `${path.host:x}`
 * resolve to absolute, boundary-checked files through `ReferenceContext.paths`
 * (see `resolvePathReference`).
 *
 * For `steps`, `<id>` is a step number ("3") or a task name ("level.place_actor");
 * task names match the most recently completed step with that name, longest-prefix
 * wins. A reference filling the entire string yields the raw value (preserving
 * object/array/number types); embedded references are stringified. A reference to
 * an UNREGISTERED namespace is left untouched (so non-reference `${...}` survives).
 */

export interface ReferenceableStep {
  stepNumber: number;
  name: string;
  result?: { data?: unknown };
}

export interface ReferenceContext {
  steps: ReferenceableStep[];
  /** Present inside on_failure / finally hooks. */
  error?: { message: string; name: string; stack?: string; step?: string };
  /** Host-supplied reference namespaces, e.g. { project, org, env }. */
  namespaces?: Record<string, unknown>;
  /**
   * The source chain the work runs in (`studio`, `studio:lib`); absent in the
   * host's scope. Names that come from code (`ctx.step` targets,
   * `BaseTask.resolve()` and `call()`, `RollbackRecord.taskName`) are
   * qualified with it; see `TaskRegistry.resolveName`.
   */
  scope?: string;
  /**
   * Resolves the text after `path.` in `${path.<ref>}` for work in `scope`
   * (see `resolvePathReference`). `FlowRunner` sets it. Without it, a
   * `${path...}` reference throws, because nothing says which folder it is
   * relative to.
   */
  paths?: (ref: string, scope: string | undefined) => string;
}

/** Returned by resolveRef when the namespace is unregistered — leave the text literal. */
const LITERAL = Symbol('literal');

const WHOLE_VALUE = /^\$\{(\w+)\.([^}]+)\}$/;
const EMBEDDED = /\$\{(\w+)\.([^}]+)\}/g;

export function resolveReferences<T>(value: T, ctx: ReferenceContext): T {
  if (value == null) return value;
  if (typeof value === 'string') return resolveString(value, ctx) as T;
  if (Array.isArray(value)) {
    return value.map((v) => resolveReferences(v, ctx)) as unknown as T;
  }
  if (typeof value === 'object') {
    // Configuration is represented by plain objects. Preserve runtime values
    // (AbortSignal, Date, class instances, etc.) by identity: recursively
    // copying them can discard non-enumerable state and methods.
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) return value;
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = resolveReferences(v, ctx);
    }
    return out as T;
  }
  return value;
}

/**
 * Resolve only `${path...}` references, leaving every other `${...}` as
 * written. Code-written call options are runtime data (see `resolveTaskCall`),
 * but a path in them is still relative to the scope of the code that wrote it,
 * not the callee's. Left as written when `ctx` has no path resolver.
 */
export function resolvePathReferences<T>(value: T, ctx: ReferenceContext | undefined): T {
  const paths = ctx?.paths;
  if (!paths) return value;
  // Code is not rewritten by the loader, so qualify a chain the way the loader
  // would: `B:x` written in scope `A` is `A:B:x`; `host` is never prefixed.
  const scope = ctx.scope;
  const one = (ref: string): string =>
    paths(scope && ref.includes(':') && !/^host(:|$)/.test(ref) ? `${scope}:${ref}` : ref, scope);
  const walk = (v: unknown): unknown => {
    if (typeof v === 'string') {
      const whole = v.match(WHOLE_VALUE);
      if (whole && whole[1] === 'path') return one(whole[2]!);
      return v.replace(EMBEDDED, (m, ns: string, ref: string) => (ns === 'path' ? one(ref) : m));
    }
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === 'object') {
      const proto = Object.getPrototypeOf(v);
      if (proto !== Object.prototype && proto !== null) return v;
      return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x)]));
    }
    return v;
  };
  return walk(value) as T;
}

function resolveString(str: string, ctx: ReferenceContext): unknown {
  const whole = str.match(WHOLE_VALUE);
  if (whole) {
    const v = resolveRef(whole[1]!, whole[2]!, ctx);
    return v === LITERAL ? str : v;
  }

  if (!str.includes('${')) return str;

  return str.replace(EMBEDDED, (match, ns: string, ref: string) => {
    const v = resolveRef(ns, ref, ctx);
    if (v === LITERAL) return match; // unregistered namespace — leave untouched
    if (v == null) return '';
    if (typeof v === 'object') return JSON.stringify(v);
    return String(v);
  });
}

function resolveRef(namespace: string, ref: string, ctx: ReferenceContext): unknown {
  if (namespace === 'error') {
    if (!ctx.error) {
      throw new Error(
        `\${error.${ref}} referenced outside on_failure/finally — error context not available`,
      );
    }
    return getPath(ctx.error, ref.split('.'));
  }

  // Reserved: `path` is parsed whole (dots and `/` in file names, `:` in the
  // source chain), never as a dotted path into a host namespace.
  if (namespace === 'path') {
    if (!ctx.paths) {
      throw new Error(
        `\${path.${ref}}: no path resolver is configured. Run through FlowRunner, and pass ` +
          '`hostDir` (or use `registry.useSources(await loadSources(...))`) so the host config folder is known.',
      );
    }
    return ctx.paths(ref, ctx.scope);
  }

  if (namespace === 'steps') {
    const segments = ref.split('.');
    for (let i = segments.length; i >= 1; i--) {
      const idCandidate = segments.slice(0, i).join('.');
      const match = findStep(idCandidate, ctx.steps);
      if (match) return getPath(match.result?.data, segments.slice(i));
    }
    throw new Error(
      `Unresolvable step reference: \${steps.${ref}} — no completed step matches "${segments[0]}"`,
    );
  }

  // Host-supplied namespace (project / org / env / ...). Missing path → undefined.
  if (ctx.namespaces && Object.hasOwn(ctx.namespaces, namespace)) {
    return getPath(ctx.namespaces[namespace], ref.split('.'));
  }

  // Unregistered namespace — not a reference we own; leave it literal.
  return LITERAL;
}

function findStep(id: string, steps: ReferenceableStep[]): ReferenceableStep | undefined {
  if (/^\d+$/.test(id)) {
    return steps.find((s) => String(s.stepNumber) === id);
  }
  for (let i = steps.length - 1; i >= 0; i--) {
    if (steps[i]!.name === id) return steps[i];
  }
  return undefined;
}

function getPath(obj: unknown, segments: string[]): unknown {
  let cur: unknown = obj;
  for (const seg of segments) {
    if (cur == null || typeof cur !== 'object' || !Object.hasOwn(cur, seg)) return undefined;
    cur = (cur as Record<string, unknown>)[seg];
  }
  return cur;
}
