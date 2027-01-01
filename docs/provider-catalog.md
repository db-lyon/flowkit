# Provider catalogs

Use `discoverProviderTools` to collect a provider’s tools in order. Your adapter fetches each page. Pass the same abort signal to the adapter so cancellation also stops the network request.

```ts
import { discoverProviderTools, providerToolDigest } from '@db-lyon/flowkit';

const tools = await discoverProviderTools(
  cursor => client.listTools({ cursor }, { signal }),
  signal,
);
const digests = new Map(tools.map(tool => [tool.name, providerToolDigest(tool)]));
```

The first cursor is `undefined`. Return `{ tools, nextCursor }` from the adapter and omit `nextCursor` on the last page. You get the original objects, including any extra fields. Discovery rejects the entire list on cancellation, a malformed page, a repeated cursor or tool name, or more than 100 pages or 10,000 tools.

Tool names accept 1 to 128 ASCII letters, digits, periods, underscores or hyphens. Supply an input schema with `type: "object"` and the same root type for an optional output schema. Flowkit checks the schema shape. Your host must validate the arguments and authorize each call.

`providerToolDigest` returns a lowercase SHA-256 hex string covering the name, description, input and output schemas and annotations. It ignores other top-level fields and object key order. Array order matters. Compare the digest with a reviewed copy before dispatch. If it changes, review the new contract and its permissions.
