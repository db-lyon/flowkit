import * as path from 'node:path';
import { isInside } from '../config/sources.js';
import type { SourceAddress } from './names.js';

/** The reference namespace flowkit owns: `${path.x}`, `${path.B:x}`, `${path.host:x}`. */
export const PATH_NAMESPACE = 'path';

/** The reserved first segment that names the host config's folder. */
export const HOST_PATH = 'host';

export interface PathResolverInput {
  /** The host config's folder; undefined when the host did not pass it. */
  hostDir: string | undefined;
  sources: Readonly<Record<string, SourceAddress>>;
}

/**
 * Resolve the text after `path.` in `${path.<ref>}` to an absolute path.
 *
 * `ref` is a chain of source names and a file, separated by `:`; the file is
 * the last segment and may hold dots and `/`. Chains are absolute identities,
 * because the loader has already written them that way: `${path.x}` inside
 * source `A` is `A:x`, and `${path.B:x}` is `A:B:x`. `host` (alone or as the
 * only chain element) means the host config's folder. A bare `x` has no chain,
 * so it is under the root of `scope`, or under the host folder in the host
 * scope.
 *
 * The result is checked by real path against the boundary of the source it
 * names (the host folder for the host), existing or not.
 */
export function resolvePathReference(
  ref: string,
  scope: string | undefined,
  input: PathResolverInput,
): string {
  const label = `\${path.${ref}}`;
  const parts = ref.split(':');
  const file = parts.pop() ?? '';
  let chain = parts.join(':');

  // `${path.host}`: the file part names the host itself.
  let target = file;
  if (parts.length === 0 && file === HOST_PATH) {
    chain = HOST_PATH;
    target = '';
  } else if (parts[0] === HOST_PATH && parts.length > 1) {
    throw new Error(`${label}: "host" must be the whole source chain (\${path.host:<file>})`);
  } else if (parts.length === 0) {
    chain = scope ?? '';
  }

  if (chain === '' || chain === HOST_PATH) {
    const hostDir = input.hostDir;
    if (!hostDir) {
      throw new Error(
        `${label}: the host config folder is not known. Pass \`hostDir\` to FlowRunner ` +
          `(or use \`registry.useSources(await loadSources(...))\`, which carries it).`,
      );
    }
    return within(path.resolve(hostDir, target), hostDir, label, `the host config folder (${hostDir})`);
  }

  const source = input.sources[chain];
  if (!source) {
    const known = Object.keys(input.sources);
    throw new Error(
      `${label}: unknown source "${chain}"` +
        (known.length ? ` (declared sources: ${known.join(', ')})` : ' (no sources are loaded)'),
    );
  }
  const boundary = source.boundary ?? source.root;
  return within(path.resolve(source.root, target), boundary, label, `source "${chain}" (${boundary})`);
}

function within(abs: string, boundary: string, label: string, where: string): string {
  if (!isInside(abs, boundary)) {
    throw new Error(`${label}: resolves outside ${where}`);
  }
  return abs;
}
