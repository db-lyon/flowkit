import { z } from 'zod';

const endpoint = 'http://127.0.0.1:11434/api/';
const maxBytes = 8 * 1024 * 1024;
const errors = {
  timeout: 'The local Ollama request timed out. Check the model size and available memory.',
  unavailable: 'Could not reach Ollama. Check that the local service is running on port 11434.',
  missing: 'The selected model is unavailable. Check the installed models with ollama list.',
  model: 'Choose an installed local Ollama model by name and optional tag.',
  input: 'Provide nonempty text for each embedding.',
  response: 'Ollama returned an invalid response. Check the service and selected model.',
  size: 'Ollama data exceeded 8 MiB. Reduce the embedding batch size.',
};

export class OllamaError extends Error {
  constructor(readonly code: keyof typeof errors) {
    super(errors[code]);
    this.name = 'OllamaError';
  }
}

const responseSchema = z.object({
  model: z.string().optional(),
  embeddings: z.array(z.array(z.number()).min(1).max(65536)).min(1),
});

async function decode(response: Response): Promise<unknown> {
  if (!response.ok || response.redirected || !response.body || Number(response.headers.get('content-length')) > maxBytes) {
    await response.body?.cancel().catch(() => {});
    if (response.status === 404) throw new OllamaError('missing');
    if (Number(response.headers.get('content-length')) > maxBytes) throw new OllamaError('size');
    throw new OllamaError('response');
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let size = 0;
  let json = '';
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) throw new OllamaError('size');
      json += decoder.decode(value, { stream: true });
    }
  } catch (error) {
    await reader.cancel().catch(() => {});
    throw error;
  }
  return JSON.parse(json + decoder.decode());
}

function validate(model: string) {
  if (typeof model !== 'string' || model.length > 128 || !/^[\w][\w.-]*(?::[\w][\w.-]*)?$/.test(model)
    || /cloud|remote/i.test(model)) {
    throw new OllamaError('model');
  }
}

async function request(path: 'embed' | 'tags', init: RequestInit, signal?: AbortSignal, ms = 60_000) {
  signal?.throwIfAborted();
  const timeout = AbortSignal.timeout(ms);
  let response: Response | undefined;
  try {
    response = await fetch(endpoint + path, {
      ...init, redirect: 'error', credentials: 'omit',
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    const value = await decode(response);
    signal?.throwIfAborted();
    timeout.throwIfAborted();
    return value;
  } catch (error) {
    signal?.throwIfAborted();
    if (timeout.aborted) throw new OllamaError('timeout');
    if (error instanceof OllamaError) throw error;
    throw new OllamaError(response ? 'response' : 'unavailable');
  }
}

const listing = z.object({ models: z.array(z.object({
  name: z.string(), digest: z.string(), remote_host: z.string().optional(), remote_model: z.string().optional(),
})) });

function canonical(name: string) {
  return name.endsWith(':latest') ? name.slice(0, -7) : name;
}

/** Resolve a local tag to its current SHA-256 digest before reusing stored vectors. */
export async function ollamaModelDigest(model: string, signal?: AbortSignal): Promise<string> {
  validate(model);
  const result = listing.safeParse(await request('tags', { method: 'GET' }, signal));
  if (!result.success) throw new OllamaError('response');
  const matches = result.data.models.filter(item => canonical(item.name) === canonical(model));
  if (!matches.length) throw new OllamaError('missing');
  if (matches.length !== 1) throw new OllamaError('response');
  const item = matches[0];
  if (item.remote_host || item.remote_model) throw new OllamaError('model');
  const digest = item.digest.replace(/^sha256:/, '');
  if (!/^[a-f0-9]{64}$/i.test(digest)) throw new OllamaError('response');
  return digest.toLowerCase();
}

/** Use an installed model on the default loopback service. Never pull models or follow redirects. */
export function ollamaEmbedder(model: string): (texts: string[], signal?: AbortSignal) => Promise<number[][]> {
  validate(model);
  let first = true;
  return async (texts, signal) => {
    signal?.throwIfAborted();
    if (!texts.length || texts.some(text => typeof text !== 'string' || !text.trim())) {
      throw new OllamaError('input');
    }
    const body = JSON.stringify({ model, input: texts, truncate: false });
    if (Buffer.byteLength(body) > maxBytes) throw new OllamaError('size');
    const ms = first ? 180_000 : 60_000;
    first = false;
    const response = await request('embed', {
      method: 'POST', body, headers: { 'content-type': 'application/json', accept: 'application/json' },
    }, signal, ms);
    const result = responseSchema.safeParse(response);
    if (!result.success || (result.data.model && canonical(result.data.model) !== canonical(model))) throw new OllamaError('response');
    const vectors = result.data.embeddings;
    if (vectors.length !== texts.length || vectors.some(v => v.length !== vectors[0].length || !v.some(Boolean))) {
      throw new OllamaError('response');
    }
    return vectors;
  };
}
