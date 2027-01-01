import { createHash } from 'node:crypto';

/** The contract fields covered by providerToolDigest. Hosts may retain additional metadata. */
export interface ProviderTool {
  name: string;
  description?: string;
  inputSchema: object;
  outputSchema?: object;
  annotations?: object;
}

export interface ProviderToolPage<T extends ProviderTool> {
  tools: readonly T[];
  nextCursor?: string;
}

const maxPages = 100;
const maxTools = 10_000;

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
}

function schema(value: unknown): boolean {
  if (!record(value) || value.type !== 'object') return false;
  const { properties, required } = value;
  return (properties === undefined || (record(properties)
    && Object.values(properties).every(item => record(item) || typeof item === 'boolean')))
    && (required === undefined || (Array.isArray(required)
      && required.every(item => typeof item === 'string') && new Set(required).size === required.length));
}

// Sort object keys recursively. Array order is part of the published contract.
function canonical(value: unknown, depth = 0): string {
  if (depth > 100) throw new TypeError('Provider tool metadata exceeds 100 levels');
  if (value === null || typeof value === 'boolean' || typeof value === 'string'
    || (typeof value === 'number' && Number.isFinite(value))) return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + Array.from(value, item => canonical(item, depth + 1)).join(',') + ']';
  if (!record(value)) throw new TypeError('Expected JSON in provider tool metadata');
  return '{' + Object.keys(value).sort().map(key =>
    JSON.stringify(key) + ':' + canonical(value[key], depth + 1)).join(',') + '}';
}

function contract(tool: ProviderTool): string {
  if (!record(tool) || typeof tool.name !== 'string' || !/^[a-zA-Z0-9_.-]{1,128}$/.test(tool.name)) {
    throw new TypeError('Invalid provider tool name');
  }
  const { name, description, inputSchema, outputSchema, annotations } = tool;
  if (!schema(inputSchema)) throw new TypeError('Invalid provider tool inputSchema');
  if (outputSchema !== undefined && !schema(outputSchema)) throw new TypeError('Invalid provider tool outputSchema');
  if (description !== undefined && typeof description !== 'string') throw new TypeError('Invalid provider tool description');
  if (annotations !== undefined && !record(annotations)) throw new TypeError('Invalid provider tool annotations');
  return canonical({
    name, inputSchema,
    ...(description === undefined ? {} : { description }),
    ...(outputSchema === undefined ? {} : { outputSchema }),
    ...(annotations === undefined ? {} : { annotations }),
  });
}

/** SHA-256 of the advertised contract. A match does not authorize execution. */
export function providerToolDigest<T extends ProviderTool>(tool: T): string {
  return createHash('sha256').update(contract(tool)).digest('hex');
}

async function readPage<T extends ProviderTool>(
  list: (cursor?: string) => Promise<ProviderToolPage<T>>,
  cursor: string | undefined,
  signal?: AbortSignal,
): Promise<ProviderToolPage<T>> {
  if (!signal) return list(cursor);
  signal.throwIfAborted();
  const pending = list(cursor);
  let abort: () => void;
  const cancelled = new Promise<never>((_, reject) => {
    abort = () => reject(signal.reason);
    if (signal.aborted) abort();
    else signal.addEventListener('abort', abort, { once: true });
  });
  try {
    return await Promise.race([cancelled, pending]);
  } finally {
    signal.removeEventListener('abort', abort!);
  }
}

/** Return the original tools in provider order, or reject the entire listing. */
export async function discoverProviderTools<T extends ProviderTool>(
  list: (cursor?: string) => Promise<ProviderToolPage<T>>,
  signal?: AbortSignal,
): Promise<T[]> {
  const names = new Set<string>();
  const cursors = new Set<string>();
  const result: T[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < maxPages; page++) {
    const response = await readPage(list, cursor, signal);
    signal?.throwIfAborted();
    if (!record(response) || !Array.isArray(response.tools)) throw new TypeError('Invalid provider tool page');
    if (result.length + response.tools.length > maxTools) throw new Error('Provider catalog exceeds 10000 tools');
    for (const tool of response.tools) {
      contract(tool);
      if (names.has(tool.name)) throw new Error('Duplicate provider tool name');
      names.add(tool.name);
      result.push(tool);
    }
    cursor = response.nextCursor;
    if (cursor === undefined) return result;
    if (typeof cursor !== 'string' || !cursor.trim()) throw new TypeError('Invalid provider tool cursor');
    if (cursors.has(cursor)) throw new Error('Provider tool cursor cycle');
    cursors.add(cursor);
  }
  throw new Error('Provider catalog exceeds 100 pages');
}
