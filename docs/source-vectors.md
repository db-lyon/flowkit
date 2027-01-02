# Search by meaning

Use `semanticSearch` when a query and a document might use different words for the same idea. For API names and spelling matches, try [keyword search](source-index.md).

The example requires a running Ollama service and an installed embedding model. Choose a model you trust to run locally. The service receives the query and the fields you select. A loopback address alone cannot guarantee what the service does with them.

```ts
import {
  ollamaEmbedder, ollamaModelDigest, rankHybrid, retrievalText, semanticSearch, SourceVectorCache,
} from '@db-lyon/flowkit';

const model = 'embeddinggemma';
const embed = ollamaEmbedder(model);
const cache = new SourceVectorCache();
const jobs = [
  { name: 'dispatch', description: 'Send a receipt after payment.' },
  { name: 'remind', description: 'Notify the customer before renewal.' },
];

const revision = 'ollama:' + await ollamaModelDigest(model);
const text = retrievalText(model);
const hits = await semanticSearch(jobs, text.query('proof of purchase'),
  job => [text.document(job.name, job.description)], 2, { embed, model: revision, cache });
```

`retrievalText` formats queries and documents for [EmbeddingGemma](https://huggingface.co/google/embeddinggemma-300m), including tagged versions. For other models it leaves the query unchanged and joins the title and body with a newline when both are present.

Each result contains the original `item` and a cosine similarity `score` from −1 to 1. Higher scores rank first. Ties keep input order. Even a weak match can appear in the results. Decide whether to apply a minimum score using examples from your application.

## Give exact names more weight

Use `rankHybrid` when people search for both names and descriptions. Put the identifier first in the field list. An exact match on that field takes priority. The function keeps the cosine `score` and returns a separate `rankScore` that includes word and phrase matches. Pass all candidates to the ranking step so an exact name can still win with a low similarity score.

```ts
const query = 'dispatch';
const candidates = await semanticSearch(jobs, text.query(query), job => [text.document(job.name, job.description)],
  jobs.length, { embed, model: revision, cache });
const best = rankHybrid(candidates, query, job => [job.name, job.description], 1);
```

## Reuse document embeddings

Keep one cache per project. Include the provider, model revision and any preprocessing choices in the `model` key when they can vary. Resolve the digest again after replacing a model under the same tag.

Each search embeds the query again. Flowkit trims the selected fields, joins nonempty values with newlines and embeds each distinct uncached text once. Only items in the current call can appear in results. The cache keeps document vectors and hashes in memory, evicting the least recently used entries at 128 MiB of vector data or 65,536 entries. Pass a byte limit to `new SourceVectorCache(bytes)` to change the memory budget.

## Resume after an interruption

Choose an absolute `cacheFile` path in a private directory outside the checkout. On Unix use mode `0700` for the directory and `0600` for the file. On Windows restrict access to your account. The snapshot contains normalized vectors and hashes of the model key and document text. It omits the text itself. Treat vectors as sensitive data.

```ts
await cache.load(cacheFile);
try {
  await semanticSearch(jobs, text.query(query), job => [text.document(job.name, job.description)], 2, {
    embed, model: revision, cache,
    onProgress({ completed, total, cached }) {
      console.log(completed + '/' + total + ' documents, ' + cached + ' cached');
    },
  });
} finally {
  await cache.save(cacheFile);
}
```

Loading replaces the in-memory cache. A missing file starts an empty cache. Saving writes the most recent vectors that fit in 64 MiB, with up to 65,536 dimensions per vector.

Progress counts distinct document texts. The first report includes existing hits before the first document batch. Each successful batch adds its vectors to the cache before the next report. For long searches, save periodically in an async `onProgress` callback. Flowkit waits for it before requesting the next batch.

## Connect an embedding provider

The Ollama adapter posts to [the embedding endpoint](https://docs.ollama.com/api/embed) at `http://127.0.0.1:11434/api/embed`. It refuses redirects, never downloads models and disables input truncation. The first request from each embedder allows 180 seconds for model startup. Later requests and model lookups at `/api/tags` time out after 60 seconds. Requests and responses are limited to 8 MiB each. Check `OllamaError.code` to distinguish a missing model from a timeout or an unavailable service.

To use another provider, supply an async `embed(texts, signal)` function. Return one finite, nonzero number vector per input in the same order. Use the same dimension for every vector. Document batches default to 16 texts. Set `batchSize` to adjust this and pass an `AbortSignal` as `signal` to cancel a search. Forward the signal to your provider so it can stop an active request.
