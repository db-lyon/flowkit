# Search source files and trace dependencies

Give `SourceIndex` a complete map of paths to file contents on each update. It calls your parser for new or changed files, reuses items from unchanged paths and drops missing paths. If parsing throws, the previous snapshot stays available. Build a new index when you change parsers.

```ts
import { SourceIndex, searchSources, dependentKeys } from '@db-lyon/flowkit';

const index = new SourceIndex<{ path: string; name: string }>();
const files = new Map([['jobs.txt', 'sendReceipt\nsendReminder']]);
index.update(files, (path, text) => text.split('\n').map(name => ({ path, name })));
const hits = index.search('send receipt', job => [job.name], 5);
// [{ path: 'jobs.txt', name: 'sendReceipt' }]

const jobs = index.values().filter(job => job.path === 'jobs.txt');
const reminders = searchSources(jobs, 'remindr', job => [job.name], 5);
```

Search scans each item and keeps up to the requested number of matches. All query terms must match somewhere in the selected fields. Whole fields rank highest, followed by words, prefixes, substrings and spelling matches. Terms of four or more characters can differ by one insertion, deletion, substitution or adjacent swap. Ties keep input order. Use a positive integer limit. Empty queries return no matches.

## Reuse parsed files after a restart

Choose a private directory outside the checkout and a separate file for each project. Use an absolute path. On Unix, keep the directory at mode `0700` and the file at `0600`. On Windows restrict access to your account. The file contains paths, content hashes and the JSON items your parser returns. Keep source text and secrets out of those items.

```ts
const version = 'jobs-v1';
await index.load(cacheFile, version, (item, path) => {
  if (!item || typeof item !== 'object' || !('path' in item) || item.path !== path ||
      !('name' in item) || typeof item.name !== 'string') throw new Error('Invalid job');
  return { path, name: item.name };
});
index.update(files, (path, text) => text.split('\n').map(name => ({ path, name })));
await index.save(cacheFile, version);
```

Loading clears visible results. The next update checks each file’s content hash before reusing its items. Throw from the decoder to reparse a file. Change the version whenever parsing rules or settings change. A missing file, invalid JSON or version mismatch starts a fresh index. Saves replace the file atomically and accept up to 64 MiB. To use your own storage, call `snapshot(version)` and `restore(snapshot, version, decode)`.

## Find affected components

Map each key to the keys it uses. Set the depth to 1 for direct dependents, or increase it to follow longer chains. Each dependent appears once, nearest first. A cycle never adds the starting key to the results.

```ts
const edges = new Map([
  ['sendReceipt', ['receiptTemplate']],
  ['checkout', ['sendReceipt']],
]);
dependentKeys('receiptTemplate', edges, 2); // ['sendReceipt', 'checkout']
```

Use `stronglyConnectedComponents(edges)` to group keys that can reach each other. Every group of two or more contains a cycle. A group of one contains a cycle only if the key depends on itself.

## Inspect Git history

With Git installed, call `await gitFileHistory(root, ['jobs.txt', 'templates.txt'], 10, signal)`. Supply one path or a list of literal paths relative to the project root. The optional abort signal cancels the lookup. Each result contains a commit ID (`id`), ISO commit date (`date`) and `subject`. The lookup follows the current checkout’s history for those paths, stops at shallow clone boundaries and returns at most 101 commits. It does not follow renames.
