import * as fs from 'node:fs';
import * as path from 'node:path';
import * as nodeModule from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { initialize as hookInitialize, resolve as hookResolve } from './import-hook-loader.js';

/**
 * Lazy, once-per-process registration of the resolve hook that answers
 * `@db-lyon/flowkit` imports from source files with the running copy (see
 * `import-hook-loader.ts`). Needs `module.register` (Node 20.6+); on older
 * Node, or when run from TypeScript source with no built loader beside it,
 * it does nothing.
 */

const CAPACITY = 256 * 1024;
const boundaries = new Set<string>();
let shared: SharedArrayBuffer | undefined;
let attempted = false;
let warned = false;
let failure: string | undefined;

function ownPackage(): { name: string; root: string; exports: Record<string, unknown> } | undefined {
  try {
    const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
    const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
    if (typeof pkg.name !== 'string' || typeof pkg.exports !== 'object' || !pkg.exports) return undefined;
    return { name: pkg.name, root, exports: pkg.exports };
  } catch {
    return undefined;
  }
}

/** Specifier to file URL for every export of this copy of flowkit. */
function exportTargets(): Record<string, string> | undefined {
  const pkg = ownPackage();
  if (!pkg) return undefined;
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(pkg.exports)) {
    const file =
      typeof value === 'string'
        ? value
        : value && typeof value === 'object'
          ? ((value as Record<string, unknown>).import ?? (value as Record<string, unknown>).default)
          : undefined;
    if (typeof file !== 'string') continue;
    const specifier = key === '.' ? pkg.name : `${pkg.name}${key.slice(1)}`;
    out[specifier] = pathToFileURL(path.resolve(pkg.root, file)).href;
  }
  return out;
}

/**
 * Make `@db-lyon/flowkit` imports from files under `folders` resolve to this
 * copy. Registers the hook on the first call; later calls add folders.
 * Returns whether the hook is active.
 */
export function useSourceImportHook(folders: Iterable<string>): boolean {
  // Node's resolver reports real paths in `parentURL`, so a boundary behind a
  // symlink, junction or 8.3 short name is stored under both spellings.
  const next = new Set(boundaries);
  for (const f of folders) {
    const abs = path.resolve(f);
    next.add(abs);
    // Node's ESM resolver uses the JS realpath, which follows links but keeps
    // 8.3 short names (C:\Users\RUNNER~1); the native one expands them.
    for (const real of [fs.realpathSync, fs.realpathSync.native]) {
      try {
        next.add(real(abs));
      } catch {
        // Not on disk (yet): the plain path is all there is.
      }
    }
  }
  if (next.size === 0) return false;
  const added = next.size !== boundaries.size;

  if (!attempted) {
    attempted = true;
    try {
      const loader = new URL('./import-hook-loader.js', import.meta.url);
      const specifiers = exportTargets();
      const mod = nodeModule as {
        register?: typeof nodeModule.register;
        registerHooks?: (hooks: { resolve: typeof hookResolve }) => unknown;
      };
      if (!specifiers || !fs.existsSync(fileURLToPath(loader))) {
        failure = 'the loader file is missing next to the flowkit build';
        return warnOff();
      }
      const buffer = new SharedArrayBuffer(8 + CAPACITY);
      publish(buffer, next);
      const data = { specifiers, shared: buffer };
      // FLOWKIT_IMPORT_HOOK=register forces the `register` path, so tests can cover Node 20.6-22.14 behaviour.
      const legacy = process.env.FLOWKIT_IMPORT_HOOK === 'register';
      if (typeof mod.registerHooks === 'function' && !legacy) {
        // In-thread and synchronous (Node 22.15+, 23.5+); `register` is deprecated there.
        hookInitialize(data);
        mod.registerHooks({ resolve: hookResolve });
      } else if (typeof mod.register === 'function') {
        mod.register(loader, { parentURL: import.meta.url, data });
      } else {
        failure = `this Node (${process.version}) has neither module.registerHooks nor module.register`;
        return warnOff();
      }
      next.forEach((b) => boundaries.add(b));
      shared = buffer;
      return true;
    } catch (err) {
      failure = err instanceof Error ? err.message : String(err);
      return warnOff();
    }
  }
  if (shared && added) {
    try {
      publish(shared, next);
      next.forEach((b) => boundaries.add(b));
    } catch (err) {
      failure = err instanceof Error ? err.message : String(err);
      return warnOff();
    }
  }
  return shared !== undefined;
}

/**
 * Why the hook is not answering `@db-lyon/flowkit` for source files, or
 * undefined while it is (or was never needed).
 */
export function importHookFailure(): string | undefined {
  return shared === undefined || failure !== undefined ? failure : undefined;
}

/** The warning text and the hint added to source load errors. */
export const IMPORT_HOOK_HINT =
  'flowkit could not register its import hook, so a source file that imports "@db-lyon/flowkit" ' +
  'may resolve to a different copy of flowkit (for example one in the host\'s node_modules) and its ' +
  'task classes will not be recognised as BaseTask';

function warnOff(): false {
  // Running from TypeScript source (a test runner) has no built loader: stay quiet.
  if (!warned && !import.meta.url.endsWith('.ts')) {
    warned = true;
    process.emitWarning(`${IMPORT_HOOK_HINT}. Reason: ${failure}`, {
      code: 'FLOWKIT_IMPORT_HOOK_OFF',
    });
  }
  return false;
}

/** Write the boundary list into the shared buffer the hook reads (seqlock). */
function publish(buffer: SharedArrayBuffer, folders: Set<string>): void {
  const json = new TextEncoder().encode(
    JSON.stringify([...folders].map((b) => pathToFileURL(b).href)),
  );
  if (json.length > CAPACITY) {
    throw new Error(`Too many source boundaries for the import hook (${json.length} bytes)`);
  }
  const header = new Int32Array(buffer, 0, 2);
  const version = Atomics.load(header, 0);
  Atomics.store(header, 0, version + 1);
  new Uint8Array(buffer, 8).set(json);
  Atomics.store(header, 1, json.length);
  Atomics.store(header, 0, version + 2);
}
