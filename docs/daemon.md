# Project daemons

Use a project daemon when a task must keep running after a terminal or MCP client disconnects. One process owns the worktree and its active run. Clients connect over authenticated loopback HTTP. Every client with access to the discovery file can control the run.

## Start the host

Run this entry point in a dedicated Node process. Keep the discovery directory private and outside the checkout. Supply the same directory, project root and host version to clients.

```ts
import { homedir } from 'node:os'
import { join } from 'node:path'
import { startProjectDaemon } from '@db-lyon/flowkit/daemon'

const project = {
  root: process.cwd(),
  directory: join(homedir(), '.example', 'daemons'),
  version: '1',
}

const daemon = await startProjectDaemon({
  ...project,
  async execute(input, ctx) {
    if (input !== 'review') throw new Error('Unknown operation')
    ctx.label('review')
    ctx.emit('review_requested')
    if (await ctx.ask({ file: 'example.txt' }) === 'stop') throw new Error('Declined')
    ctx.signal.throwIfAborted()
    ctx.emit('reviewed')
  },
})
await daemon.closed
```

For a flow, pass the abort signal to the runner. Its recovery handler can return `ctx.ask({ task, path })` to wait for a decision at the failed step. Check the flow result and throw on failure. Returning normally marks the run successful.

## Connect a client

Use the same `project` settings. Set `launch` to start the host on demand. Omit it to connect only to a running process.

```ts
import { connectProjectDaemon } from '@db-lyon/flowkit/daemon'

const client = await connectProjectDaemon({
  ...project,
  launch: { command: process.execPath, args: ['/absolute/path/to/host.js'] },
})
const { id } = await client.start('review')
console.log(id)
```

A second client can find the run with `client.list()`. Read `client.get(id)` for current state and `client.events(id, after)` for changes since the last sequence number. When a request is pending, pass its ID to `client.decide(id, request.id, 'retry')` or decline with `'stop'`. Each request accepts one decision. If a connection drops during a change, check the run before repeating it.

| Condition | Behavior |
|---|---|
| Client disconnect | The live task and pending decision stay in the host. |
| No decision for 30 minutes | The host receives `stop`. Set `decisionMs` to change the timeout. |
| Cancellation | `client.cancel(id)` aborts the signal and resolves a pending request with `stop`. The host must stop its work. |
| Process crash | On restart, unfinished runs become `interrupted`. Inspect external effects before starting again. |
| Host version changed | Clients can inspect existing work. Finish or cancel it and call `client.shutdown()` before starting the new host. |
| Idle for 30 minutes | The daemon closes. Set `idleMs` to change the interval. |

The journal retains 50 completed runs and the last 512 events per run. If a cursor expires, read the current snapshot and restart at zero. Labels, events and requests persist on disk. Keep them safe to share. Flowkit omits start input and uncaught exceptions. Each event must fit in 32 KiB.

## Foreground calls and event streams

Use `client.invoke(input, callbacks, signal)` to keep the terminal attached to a run. The host supplies `invoke(input, ctx, callbacks)` alongside `execute`. Both paths share admission, cancellation and history. Use `callbacks.notify('progress', data)` for updates and `await callbacks.call('approve', request)` for a decision. Require an explicit approval before writing. A disconnected client can no longer answer.

Other clients can inspect the run while it executes. Private arguments, callback messages and return values stay off the event stream. Call `ctx.fail()` when a structured result represents a failure that the client still needs to receive.

```ts
for await (const event of client.stream(id, lastSequence, signal)) {
  console.log(event.type)
  lastSequence = event.seq
}
```

The stream ends at a terminal state. Aborting a stream stops observation. Aborting an invocation asks the host to cancel its run. After a disconnect, use `get` or `list` before submitting more work. A host can implement `lookup(input)` to return the run ID for a duplicate request. Use `inspect(input)` for host-defined reads that must remain available while a run is active.

Set `replaceIdle: true` with a launch command to replace a mismatched host after its work finishes. Active hosts refuse shutdown. A caller must reconnect after the active run finishes.

For [self-hosted dispatch](remote.md), expose only approved operations through a separate gateway. [Pi Durable sessions](durable.md) let the host associate a delegated turn with its original job across restarts.

## Host integrations

Hosts with an existing protocol can use `listenLoopback`, discovery files, startup locks, token checks and `EventLog` directly. They own route authorization and shutdown. Keep this transport on the local machine.

- Use `ExtensionServices.forOwner(name)` to publish and watch services. Call `revokeOwner(name)` on unload or failed activation. A `RegistrationStack` restores the previous provider on disposal.
- Use `apiVersionsOverlap` to check supported ranges before activation.
- Share one `ResourceLeaseRegistry` per runtime. Choose a scope and a resource key, acquire before mutation and release on completion or session exit. Leases expire in memory and cannot coordinate independent processes.
- Import `GuardsSchema`, `SessionAccess`, `readOnlyGuard` and `StepApprovals` from `@db-lyon/flowkit/guard`. The host classifies effects and supplies trusted approvers. Treat unknown effects as writes. [Guards](guards.md) describes dispatch order.
