import { afterEach, expect, it, vi } from 'vitest';
import { ollamaEmbedder, semanticSearch } from '../src/source-vectors.js';

afterEach(() => { vi.unstubAllGlobals(); });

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
    await expect(ollamaEmbedder('example')(['query'])).rejects.toThrow(/^Could not get embeddings\.[^.]*\.$/);
  }
  expect(send).toHaveBeenCalledTimes(responses.length);
});
