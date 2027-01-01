# Delegated daemon sessions

Set `access(method, input)` on `startProjectDaemon` to enable delegation. Classify each delegated host request as `read`, `plan`, `execute` or `control`. Treat unknown operations as `control`. Keep classification free of side effects. The daemon checks authority before host execution.

```ts
const owner = await connectProjectDaemon(options)
const worker = await owner.authority<{ id: string, token: string }>({
  kind: 'issue', mode: 'execute', ttlMs: 60_000,
})
const client = await connectProjectDaemon({ ...options, sessionToken: worker.token })
```

Deliver the token through a private channel. Session clients use separate discovery metadata and cannot start or replace the daemon. Keep the owner’s credentials and state outside the reach of untrusted processes. Programs with full access to the owner’s operating system account can act as the owner.

Every mode can read shared project run history and follow events. Keep those records safe for all observers. Plan mode also permits operations the host classifies as planning. Execute mode adds approval requests. Only the owner can control runs, shut down the daemon, review the audit log or decide a request. Delegates can issue child sessions with equal or narrower access. Children expire with their parent at the latest.

Return a public `operation` label and a `binding` for resolved targets and revisions. Flowkit binds the grant to the actor, operation, daemon version, method, binding and encoded input. Never put credentials or raw arguments in the label. For `start` and `invoke`, check `ctx.binding` against the target before work and call `ctx.assertActive?.()` before sensitive effects. Honor the cancellation signal. Inspection receives only input and must have no side effects.

When execution needs consent, the daemon returns a pending request ID. The owner can call `authority({ kind: 'pending' })` and then `authority({ kind: 'decide', id, decision: 'once' })`. The worker resubmits the same request. Approval alone never starts work.

Pending entries show the actor, public operation and fingerprint. Raw arguments and targets stay private. Before granting consent, compare the fingerprint with a trusted preview. For background work, the owner can call `authority({ kind: 'preview', input })` with the intended start request.

| Decision | Lifetime |
|---|---|
| `once` | One matching admission |
| `session` | Matching admissions until daemon restart or client expiry |
| `persistent` | Matching admissions across restarts until client expiry |
| `deny` | Blocks the matching request until client expiry |

Revocation invalidates outstanding grants and descendants. It stops active streams and signals running work to cancel. Already accepted external changes may finish. Pending requests survive restart. Interrupted execution stacks cannot resume automatically. The daemon keeps the latest 1,000 audit events in private project state.

## Limit executions

Set `maxRuns` when issuing an execute session. Each admission with the `execute` effect spends one run from every capped session in its ancestry. The daemon saves the counters and consumes a one-time approval in the same write. Failure or cancellation after admission still counts. Pending requests, busy worktrees and lease conflicts cost nothing. Use `client.authority({ kind: 'budget' })` to read the effective `remainingRuns`. A null value means no limit.

## Reserve a resource

For a session-enabled daemon, set `resources: () => ['workspace']` or derive exact keys from the method and input. The daemon claims all keys before starting work and releases them together after execution stops. Owner runs follow the same rules.

```ts
const replacement = await owner.authority<{ id: string, token: string }>({
  kind: 'issue', mode: 'execute', ttlMs: 60_000,
})
const lease = await owner.authority<{ id: string }>({
  kind: 'reserve', resource: 'workspace', actor: worker.id, ttlMs: 60_000,
})
const next = await owner.authority<{ id: string }>({
  kind: 'transfer', id: lease.id, actor: replacement.id,
})
await owner.authority({ kind: 'release', id: next.id })
```

Only the owner can reserve resources, transfer or release idle reservations, or inspect them with `{ kind: 'leases' }`. Transfer preserves expiry and replaces the ID. Reservations belong to one daemon and end on expiry, revocation or restart. They grant no permission to execute.

## Run a trusted worker

Import `runWorker` and `serveWorker` from `@db-lyon/flowkit/daemon`. Call `await runWorker(entryURL, input, ctx, { cwd, env, timeoutMs })` in the host. Register one handler with `serveWorker` in the entry module. Pass only required environment variables. Inside the handler, call `await ctx.checkpoint()` before each sensitive effect to recheck authority with the parent. Use `ctx.emit` for public events. Cancellation or timeout stops the child process. The child still has the operating system permissions of its account.
