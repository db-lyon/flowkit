# Self-hosted dispatch

Use a gateway to start approved runs on a machine that already has the project and its credentials. The [project daemon](daemon.md) stays on loopback. The gateway opens a separate HTTPS listener only when the host calls `startRemoteGateway`. It binds to `127.0.0.1` by default.

The caller sends a project name, host version, full Git commit ID, turn ID and operation names. Provision the checkout, dependencies and service credentials on the host. Keep source, tokens and customer data out of operation names. The gateway accepts no source archive, credentials for the target service, task options or client callbacks.

## Configure the host

Use a private network and mutual TLS 1.3. Give each caller a separate client certificate. On the host, install the server certificate and private key, the CA that signs client certificates and a trusted copy of each approved client certificate. On the client, trust the CA that signs the server certificate. Its hostname or IP address must match the server certificate.

The example assumes a local daemon client named `client` and a host function `readCleanCommit`. That function must reject dirty or unavailable checkouts and return the full lowercase commit ID. Use a separate, immutable worktree for each project. The gateway checks the host revision immediately before dispatch. **The daemon must verify the pinned revision and target again before writes.** A dispatch check alone cannot protect a checkout that changes during execution.

```ts
import { X509Certificate } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { startRemoteGateway } from '@db-lyon/flowkit/daemon'

const peer = new X509Certificate(readFileSync('/etc/example/ci.crt'))
const gateway = await startRemoteGateway({
  directory: '/var/lib/example/dispatch',
  port: 8443,
  tls: {
    ca: readFileSync('/etc/example/client-ca.crt'),
    cert: readFileSync('/etc/example/server.crt'),
    key: readFileSync('/etc/example/server.key'),
  },
  peers: [{
    id: 'ci', fingerprint256: peer.fingerprint256, project: 'catalog',
    scopes: ['start', 'observe', 'cancel'],
  }],
  projects: {
    catalog: {
      client, version: '1', revision: readCleanCommit,
      prepare(input, identity) {
        if (input.kind !== 'flow' || input.name !== 'validate' || input.target !== 'test') {
          throw new Error('Unapproved operation')
        }
        return { flow: 'validate', target: 'test', revision: identity.revision, peer: identity.peer }
      },
    },
  },
})
```

Set `host` to the intended private interface address for access from another machine. The listener checks the caller’s certificate chain, then matches its SHA-256 fingerprint to the named project. Keep the peer list and allowed operations in trusted host configuration. Reject unapproved requests in `prepare` before any side effects. The returned object becomes the local daemon’s input.

| Scope | Access within the named project |
| --- | --- |
| `start` | Submit an approved run and receive its ID and status. |
| `observe` | List, inspect and read events for runs dispatched through this gateway. |
| `cancel` | Cancel a dispatched run by ID, including one another peer started. |

All calls require the configured version. An observer can still check a run after the checkout changes. Peers see lifecycle states, timestamps and sequence numbers. Custom events appear as `progress`. Labels, event details, decision requests and results stay on the host. Use a local client for pending decisions. Call `await gateway.close()` to stop accepting connections. Dispatched work continues on the host.

## Submit and observe

Use an explicit HTTPS origin. The example connects on the same machine. For a remote client, use the private hostname covered by the server certificate. Save a UUID for the turn in your job record **before** submitting it. Reuse it for duplicate delivery of that job.

```ts
import { readFileSync } from 'node:fs'
import { connectRemoteProject } from '@db-lyon/flowkit/daemon'

const remote = connectRemoteProject({
  url: 'https://127.0.0.1:8443',
  project: 'catalog',
  version: '1',
  revision: job.commit,
  tls: {
    ca: readFileSync('/etc/example/server-ca.crt'),
    cert: readFileSync('/etc/example/ci.crt'),
    key: readFileSync('/etc/example/ci.key'),
  },
})
const run = await remote.start({
  turnId: job.turnId, kind: 'flow', name: 'validate', target: 'test',
})
const events = await remote.events(run.id, 0)
console.log(await remote.get(run.id), events)
```

Pass the last event’s `seq` as the next cursor. If the cursor expires, read the current state and restart at zero. Use `remote.list()` to find recent runs or `remote.cancel(run.id)` to request cancellation. Check any effects already accepted by external services.

## Recover a lost response

The gateway keeps receipts in `remote-turns` under its private directory. Keep this directory outside the checkout and preserve it across restarts. A turn ID belongs to one project. Repeating the same request with the same peer certificate and turn ID returns the existing run while it remains in the daemon’s history. Changing the request or peer with that ID fails.

If submission is uncertain, check the host’s run history and external effects before creating a new turn. A receipt without a confirmed run ID blocks resubmission. The client never follows redirects, retries automatically or falls back to a local run.
