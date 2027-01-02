import { afterEach, expect, it, vi } from 'vitest';
import { ollamaEmbedder, semanticSearch } from '../src/source-vectors.js';
import { OllamaError, ollamaModelDigest } from '../src/source-ollama.js';

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

it('requests embeddings only from loopback and disables redirects and truncation', async () => {
  const send = vi.fn()
    .mockResolvedValueOnce(Response.json({ model: 'example:latest', embeddings: [[1, 0]] }))
    .mockResolvedValueOnce(Response.json({ model: 'example', embeddings: [[0, 1], [1, 0]] }));
  vi.stubGlobal('fetch', send);
  const hits = await semanticSearch(['price', 'renewal'], 'expiry', item => [item], 1, { embed: ollamaEmbedder('example') });
  expect(hits).toEqual([{ item: 'renewal', score: 1 }]);
  expect(send).toHaveBeenCalledTimes(2);
  for (const [url, init] of send.mock.calls) {
    expect(url).toBe('http://127.0.0.1:11434/api/embed');
    expect(init).toMatchObject({ method: 'POST', redirect: 'error', credentials: 'omit' });
    expect(init.signal).toBeInstanceOf(AbortSignal);
    expect(JSON.parse(init.body)).toMatchObject({ model: 'example', truncate: false });
  }
  expect(JSON.parse(send.mock.calls[1][1].body).input).toEqual(['price', 'renewal']);
});

it('refuses remote and malformed model names and cancelled requests before fetch', async () => {
  const send = vi.fn();
  vi.stubGlobal('fetch', send);
  for (const name of ['', 'model:cloud', 'model-Cloud', 'remote-model', 'host/model', 'https://host', 'x y', 'x:a:b']) {
    expect(() => ollamaEmbedder(name)).toThrow(/local Ollama/);
  }
  const control = new AbortController();
  control.abort();
  await expect(ollamaEmbedder('my-model:1.2')(['query'], control.signal)).rejects.toBe(control.signal.reason);
  expect(send).not.toHaveBeenCalled();
});

it('fails without leaking server text, following redirects or downloading a missing model', async () => {
  const responses = [
    new Response('private text', { status: 404 }), Response.redirect('https://invalid.example/', 307),
    new Response('private text'), Response.json({ embeddings: [[0]] }), Response.json({ embeddings: [[1], [2]] }),
    Response.json({ model: 'other', embeddings: [[1]] }), new Response(new Uint8Array(8 * 1024 * 1024 + 1)),
  ];
  const send = vi.fn();
  vi.stubGlobal('fetch', send);
  for (const response of responses) {
    send.mockResolvedValueOnce(response);
    const failure = expect(ollamaEmbedder('example')(['query'])).rejects;
    await failure.toBeInstanceOf(OllamaError);
    await failure.not.toThrow(/private text|invalid\.example/);
  }
  expect(send).toHaveBeenCalledTimes(responses.length);
});

it('allows extra time for the first embedding and distinguishes timeouts from connection failures', async () => {
  const timeout = vi.spyOn(AbortSignal, 'timeout');
  const send = vi.fn().mockResolvedValueOnce(Response.json({ embeddings: [[1]] }))
    .mockRejectedValue(new Error('private text'));
  vi.stubGlobal('fetch', send);
  const embed = ollamaEmbedder('model');
  await embed(['q']);
  await expect(embed(['doc'])).rejects.toMatchObject({ code: 'unavailable' });
  expect(timeout.mock.calls).toEqual([[180_000], [60_000]]);
  timeout.mockReturnValueOnce(AbortSignal.abort());
  await expect(embed(['doc'])).rejects.toMatchObject({ code: 'timeout' });
});

it('looks up the requested tag on loopback, accepting only the current local model digest', async () => {
  const digest = 'abc12345'.repeat(8);
  const models = [
    { name: 'example:1', digest: 'f'.repeat(64) },
    { name: 'example:latest', digest },
  ];
  const send = vi.fn().mockResolvedValueOnce(Response.json({ models }))
    .mockResolvedValueOnce(Response.json({ models }))
    .mockResolvedValueOnce(Response.json({ models }));
  vi.stubGlobal('fetch', send);
  expect(await ollamaModelDigest('example')).toBe(digest);
  expect(await ollamaModelDigest('example:1')).toBe('f'.repeat(64));
  await expect(ollamaModelDigest('other')).rejects.toMatchObject({ code: 'missing' });
  expect(send).toHaveBeenCalledWith('http://127.0.0.1:11434/api/tags',
    expect.objectContaining({ method: 'GET', redirect: 'error', credentials: 'omit' }));
});

it('rejects ambiguous or malformed digests, remote aliases and cancellation', async () => {
  const item = { name: 'example', digest: 'a'.repeat(64) };
  const send = vi.fn();
  vi.stubGlobal('fetch', send);
  for (const models of [[item, item], [{ ...item, digest: 'bad' }], [{ ...item, remote_host: 'https://example.org' }]]) {
    send.mockResolvedValueOnce(Response.json({ models }));
    await expect(ollamaModelDigest('example')).rejects.toBeInstanceOf(OllamaError);
  }
  await expect(ollamaModelDigest('example', AbortSignal.abort())).rejects.toMatchObject({ name: 'AbortError' });
  expect(send).toHaveBeenCalledTimes(3);
});
