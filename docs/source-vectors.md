# Search by meaning

Use `semanticSearch` when a query and a document might use different words for the same idea. For API names and spelling matches, try [keyword search](source-index.md).

The example requires a running Ollama service and an installed embedding model. Choose a model you trust to run locally. The service receives the query and the fields you select. A loopback address alone cannot guarantee what the service does with them.

```ts
import { ollamaEmbedder, semanticSearch, SourceVectorCache } from '@db-lyon/flowkit';

const model = 'embeddinggemma';
const embed = ollamaEmbedder(model);
const cache = new SourceVectorCache();
const jobs = [
  { name: 'dispatch', description: 'Send a receipt after payment.' },
  { name: 'remind', description: 'Notify the customer before renewal.' },
];

const hits = await semanticSearch(jobs, 'proof of purchase',
  job => [job.name, job.description], 2, { embed, model, cache });
```

Each result contains the original `item` and a cosine similarity `score` from −1 to 1. Higher scores rank first. Ties keep input order. Even a weak match can appear in the results. Decide whether to apply a minimum score using examples from your application.

## Reuse document embeddings

Keep one cache per project. Include the provider, model revision and any preprocessing choices in the `model` key when they can vary. Call `cache.clear()` if you replace a model under the same name.

Each search embeds the query again. Flowkit trims the selected fields, joins nonempty values with newlines and embeds each distinct uncached text once. Only items in the current call can appear in results. The cache keeps document vectors and hashes in memory, evicting the least recently used entries at 128 MiB of vector data or 65,536 entries. Pass a byte limit to `new SourceVectorCache(bytes)` to change the memory budget.

## Connect an embedding provider

The Ollama adapter posts to [the embedding endpoint](https://docs.ollama.com/api/embed) at `http://127.0.0.1:11434/api/embed`. It refuses redirects, never downloads models and disables input truncation. Each request times out after 60 seconds. Requests and responses are limited to 8 MiB each.

To use another provider, supply an async `embed(texts, signal)` function. Return one finite, nonzero number vector per input in the same order. Use the same dimension for every vector. Document batches default to 16 texts. Set `batchSize` to adjust this and pass an `AbortSignal` as `signal` to cancel a search. Forward the signal to your provider so it can stop an active request.
