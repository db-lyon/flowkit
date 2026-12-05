/**
 * Resolve hook for `module.register`; runs on Node's loader thread. Keep it
 * free of imports from the rest of flowkit: it ships as its own file.
 *
 * It answers `@db-lyon/flowkit` and its subpath exports with the running
 * copy's files, but only for a parent file inside a source boundary. Every
 * other specifier goes to `nextResolve`.
 *
 * Boundaries live in a shared buffer the main thread rewrites when more
 * sources load, so a source loaded a moment ago is already honoured by the
 * next import (a message port would arrive too late). Layout: Int32 version
 * (odd while a write is in progress), Int32 byte length, then JSON bytes.
 */

interface HookData {
  /** Specifier (`@db-lyon/flowkit`, `@db-lyon/flowkit/task`) to file URL. */
  specifiers: Record<string, string>;
  /** Shared buffer holding the boundary folders as a JSON array of file URLs. */
  shared: SharedArrayBuffer;
}

type Context = { parentURL?: string };
type Next = (specifier: string, context: Context) => unknown;

const isWindows = typeof process !== 'undefined' && process.platform === 'win32';
const fold = (s: string): string => (isWindows ? s.toLowerCase() : s);

let specifiers: Record<string, string> = {};
let header: Int32Array | undefined;
let bytes: Uint8Array | undefined;
let seenVersion = -1;
let prefixes: string[] = [];

function refresh(): void {
  if (!header || !bytes) return;
  for (let attempt = 0; attempt < 100; attempt++) {
    const before = Atomics.load(header, 0);
    if (before === seenVersion) return;
    if (before % 2 === 1) continue;
    const length = Atomics.load(header, 1);
    const copy = bytes.slice(0, length);
    if (Atomics.load(header, 0) !== before) continue;
    const list = JSON.parse(new TextDecoder().decode(copy)) as string[];
    prefixes = list.map((b) => fold(b.endsWith('/') ? b : `${b}/`));
    seenVersion = before;
    return;
  }
}

export function initialize(data: HookData): void {
  specifiers = data.specifiers;
  header = new Int32Array(data.shared, 0, 2);
  bytes = new Uint8Array(data.shared, 8);
  refresh();
}

export function resolve(specifier: string, context: Context, nextResolve: Next): unknown {
  const target = specifiers[specifier];
  const parent = context.parentURL;
  if (target !== undefined && parent !== undefined) {
    refresh();
    const p = fold(parent);
    if (prefixes.some((prefix) => p.startsWith(prefix))) {
      return { url: target, shortCircuit: true };
    }
  }
  return nextResolve(specifier, context);
}
