# Search source files and trace dependencies

Give `SourceIndex` a complete map of paths to file contents on each update. It calls your parser for new or changed files, reuses items from unchanged paths and drops missing paths. If parsing throws, the previous snapshot stays available. Build a new index when you change parsers or restart the process.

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

## Find affected components

Map each key to the keys it uses. Set the depth to 1 for direct dependents, or increase it to follow longer chains. Each dependent appears once, nearest first. A cycle never adds the starting key to the results.

```ts
const edges = new Map([
  ['sendReceipt', ['receiptTemplate']],
  ['checkout', ['sendReceipt']],
]);
dependentKeys('receiptTemplate', edges, 2); // ['sendReceipt', 'checkout']
```
