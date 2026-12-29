import { createServer, type IncomingHttpHeaders, type ServerResponse } from 'node:http';
import { once } from 'node:events';
import { afterEach, expect, it, onTestFinished, vi } from 'vitest';
import { AgentTask, createModelProvider, runCompletion, type ModelProviderOptions } from '../../src/index.js';

const defaults = {
  adapter: 'openai-compatible', model: 'text', maxRequests: 3, timeoutMs: 5000,
} satisfies ModelProviderOptions;
const chat = (content: string) => JSON.stringify({ choices: [{ message: { content }, finish_reason: 'stop' }] });
const prompt = { prompt: 'Hello' };

async function local(reply: (response: ServerResponse, count: number) => void) {
  const calls: { path?: string; headers: IncomingHttpHeaders; body: unknown }[] = [];
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    calls.push({ path: req.url, headers: req.headers, body: JSON.parse(body) });
    reply(res, calls.length);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Expected TCP server.');
  const endpoint = 'http://127.0.0.1:' + address.port + '/v1';
  onTestFinished(() => { server.close(); server.closeAllConnections(); });
  return { endpoint, calls };
}

afterEach(() => vi.unstubAllGlobals());

it.each(['anthropic', 'openai'] as const)('uses the fixed %s protocol through a local HTTP transport', async adapter => {
  const anthropic = adapter === 'anthropic';
  const { endpoint, calls } = await local(res => res.end(JSON.stringify(anthropic ? {
    content: [{ type: 'text', text: 'OK' }], usage: { input_tokens: 11, output_tokens: 4 }, stop_reason: 'end_turn',
  } : {
    choices: [{ message: { content: 'OK' }, finish_reason: 'stop' }], usage: { prompt_tokens: 11, completion_tokens: 4 },
  })));
  const transport = globalThis.fetch;
  const urls: string[] = [];
  vi.stubGlobal('fetch', (url: string, init: RequestInit) => {
    urls.push(url);
    return transport(new URL(new URL(url).pathname, endpoint), init);
  });
  const provider = createModelProvider({ ...defaults, adapter, apiKey: 'secret' });
  expect(await provider.complete({ ...prompt, system: 'system', maxTokens: 50 })).toEqual({
    text: 'OK', usage: { inputTokens: 11, outputTokens: 4 }, finishReason: 'stop',
  });
  expect(urls).toEqual([anthropic ? 'https://api.anthropic.com/v1/messages' : 'https://api.openai.com/v1/chat/completions']);
  expect(calls[0]?.headers).toMatchObject(anthropic
    ? { 'anthropic-version': '2023-06-01', 'x-api-key': 'secret' } : { authorization: 'Bearer secret' });
  const user = { role: 'user', content: 'Hello' };
  expect(calls[0]?.body).toEqual(anthropic
    ? { model: 'text', system: 'system', messages: [user], max_tokens: 50 }
    : { model: 'text', messages: [{ role: 'system', content: 'system' }, user], max_completion_tokens: 50 });
});

it('rejects invalid profiles and unsupported capabilities before dispatch', async () => {
  for (const endpoint of [undefined, 'http://example.com', 'https://user:secret@example.com', 'https://example.org/?key=secret']) {
    expect(() => createModelProvider({ ...defaults, endpoint })).toThrow();
  }
  for (const adapter of ['openai', 'anthropic'] as const) {
    expect(() => createModelProvider({ ...defaults, adapter })).toThrow(/API key/);
    expect(() => createModelProvider({ ...defaults, adapter, apiKey: 'secret', endpoint: 'https://example.com' })).toThrow(/overridden/);
  }
  const provider = createModelProvider({ ...defaults, endpoint: 'http://127.0.0.1:1' });
  await expect(provider.complete({ ...prompt, model: 'other' })).rejects.toThrow(/overridden/);
  await expect(provider.complete({ ...prompt, toolChoice: 'required' })).rejects.toThrow(/tools/);
  await expect(provider.complete({ prompt: 'x'.repeat(1024 * 1024) })).rejects.toThrow(/1 MiB/);
  expect(provider.requests).toBe(0);
});

it('shares the request limit across agents, transport retries and schema correction', async () => {
  const { endpoint, calls } = await local((res, n) => {
    if (n === 1) res.writeHead(503).end();
    else res.end(chat(n === 2 ? 'bad' : '{"x":42}'));
  });
  const llm = createModelProvider({ ...defaults, endpoint });
  const run = () => new AgentTask({ llm }, { ...prompt, schema: { type: 'object' }, retryDelay: 0 }).run();
  const result = await run();
  expect(result.data?.parsed).toEqual({ x: 42 });
  expect(result.data?.usage).toBeUndefined();
  expect((await run()).error?.message).toContain('request limit');
  expect(llm.requests).toBe(3);
  expect(calls).toHaveLength(3);
  expect(calls[0]?.path).toBe('/v1/chat/completions');
  expect(calls[0]?.headers.authorization).toBeUndefined();
  expect(JSON.stringify(calls[2]?.body)).toContain('schema');
});

it('reserves requests before concurrent dispatch and refuses redirects', async () => {
  const { endpoint, calls } = await local(res => res.writeHead(307, { Location: '/other' }).end());
  const provider = createModelProvider({ ...defaults, endpoint, apiKey: 'secret', maxRequests: 1 });
  const outcomes = await Promise.allSettled([provider.complete(prompt), provider.complete(prompt)]);
  expect(outcomes.map(result => result.status)).toEqual(['rejected', 'rejected']);
  expect(calls).toHaveLength(1);
  expect(calls[0]?.headers.authorization).toBe('Bearer secret');
  expect(provider.requests).toBe(1);
});

it('caps streamed bytes and rejects invalid JSON without echoing the response', async () => {
  const { endpoint } = await local((res, n) => {
    if (n === 1) res.end('private-value');
    else if (n === 2) res.end('{}');
    else {
      res.write('x'.repeat(1024 * 1024));
      res.end('x');
    }
  });
  const provider = createModelProvider({ ...defaults, endpoint });
  await expect(provider.complete(prompt)).rejects.toThrow(/^Model response is not valid JSON\.$/);
  await expect(provider.complete(prompt)).rejects.toThrow(/Invalid text/);
  await expect(provider.complete(prompt)).rejects.toThrow(/1 MiB/);
  expect(provider.requests).toBe(3);
});

it('cancels an in-flight read and refuses later calls on the same provider', async () => {
  const controller = new AbortController();
  const { endpoint } = await local(res => {
    res.write('{');
    setTimeout(() => controller.abort(), 10);
  });
  const provider = createModelProvider({ ...defaults, endpoint, signal: controller.signal });
  await expect(provider.complete(prompt)).rejects.toThrow(/aborted/);
  await expect(provider.complete(prompt)).rejects.toThrow(/aborted/);
  expect(provider.requests).toBe(1);
});

it('uses one deadline through schema repair and retry delays', async () => {
  const { endpoint } = await local((res, n) => {
    if (n === 1) res.end(chat('invalid'));
    else res.writeHead(503).end();
  });
  const provider = createModelProvider({ ...defaults, endpoint, timeoutMs: 500 });
  await expect(runCompletion(provider, { ...prompt, schema: { type: 'object' } }, { retryDelay: 10000 }))
    .rejects.toThrow(/aborted|deadline/);
  await expect(provider.complete(prompt)).rejects.toThrow(/deadline/);
  expect(provider.requests).toBe(2);
}, 4000);
