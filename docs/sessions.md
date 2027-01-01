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
