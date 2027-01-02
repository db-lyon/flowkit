import { z } from 'zod';

const endpoint = 'http://127.0.0.1:11434/api/embed';
const maxBytes = 8 * 1024 * 1024;
const responseSchema = z.object({
  model: z.string().optional(),
  embeddings: z.array(z.array(z.number()).min(1).max(65536)).min(1),
});

async function decode(response: Response) {
  if (!response.ok || response.redirected || !response.body || Number(response.headers.get('content-length')) > maxBytes) {
    await response.body?.cancel();
    throw new Error();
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
      if (size > maxBytes) throw new Error();
      json += decoder.decode(value, { stream: true });
    }
  } catch (error) {
    await reader.cancel();
    throw error;
  }
  return responseSchema.parse(JSON.parse(json + decoder.decode()));
}

/** Use an installed model on the default loopback service. Never pull models or follow redirects. */
export function ollamaEmbedder(model: string): (texts: string[], signal?: AbortSignal) => Promise<number[][]> {
  if (typeof model !== 'string' || model.length > 128 || !/^[\w][\w.-]*(?::[\w][\w.-]*)?$/.test(model)
    || /cloud|remote/i.test(model)) {
    throw new Error('Choose an installed local Ollama model by name and optional tag.');
  }
  return async (texts, signal) => {
    signal?.throwIfAborted();
    if (!texts.length || texts.some(text => typeof text !== 'string' || !text.trim())) {
      throw new Error('Provide nonempty text for each embedding.');
    }
    const body = JSON.stringify({ model, input: texts, truncate: false });
    if (Buffer.byteLength(body) > maxBytes) throw new Error('Reduce the embedding batch size.');
    const timeout = AbortSignal.timeout(60_000);
    try {
      const response = await fetch(endpoint, {
        method: 'POST', body, redirect: 'error', credentials: 'omit',
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
        headers: { 'content-type': 'application/json', accept: 'application/json' },
      });
      const result = await decode(response);
      if (result.model && result.model !== model && result.model !== model + ':latest') throw new Error();
      const vectors = result.embeddings;
      if (vectors.length !== texts.length || vectors.some(v => v.length !== vectors[0].length || !v.some(Boolean))) {
        throw new Error();
      }
      signal?.throwIfAborted();
      return vectors;
    } catch {
      signal?.throwIfAborted();
      if (timeout.aborted) throw new Error('The local Ollama embedding request timed out.');
      throw new Error('Could not get embeddings. Check that Ollama is running and the selected model is installed locally.');
    }
  };
}
