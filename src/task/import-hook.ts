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

function boundaryUrls(): string[] {
  return [...boundaries].map((b) => pathToFileURL(b).href);
}

/**
 * Make `@db-lyon/flowkit` imports from files under `folders` resolve to this
 * copy. Registers the hook on the first call; later calls add folders.
 * Returns whether the hook is active.
 */
export function useSourceImportHook(folders: Iterable<string>): boolean {
  let added = false;
  for (const f of folders) {
    const abs = path.resolve(f);
    if (!boundaries.has(abs)) {
      boundaries.add(abs);
      added = true;
    }
  }
  if (boundaries.size === 0) return false;

  if (!attempted) {
    attempted = true;
    try {
      const loader = new URL('./import-hook-loader.js', import.meta.url);
      const specifiers = exportTargets();
      const mod = nodeModule as {
        register?: typeof nodeModule.register;
        registerHooks?: (hooks: { resolve: typeof hookResolve }) => unknown;
      };
      if (!specifiers || !fs.existsSync(fileURLToPath(loader))) return false;
      const buffer = new SharedArrayBuffer(8 + CAPACITY);
      publish(buffer);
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
        return false;
      }
      shared = buffer;
      return true;
    } catch {
      return false;
    }
  }
  if (shared && added) publish(shared);
  return shared !== undefined;
}

/** Write the boundary list into the shared buffer the hook reads (seqlock). */
function publish(buffer: SharedArrayBuffer): void {
  const json = new TextEncoder().encode(JSON.stringify(boundaryUrls()));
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
