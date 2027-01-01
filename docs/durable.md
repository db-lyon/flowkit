# Resume a delegated job after a restart

Use `DurableSessions` when your application sends work to another service and needs to remember which jobs it already submitted. Flowkit stores turns in Pi Durable’s SQLite database. Your application submits jobs and checks their status.

The optional `@db-lyon/flowkit/durable` entry point requires Node.js 22.19.0 or later and these two packages.

```sh
npm install @earendil-works/pi-durable@1.5.2 @earendil-works/pi-telemetry@1.5.2
```

Open the database in one process. Use a private directory and keep credentials out of turn inputs and outputs. Choose a stable ID for each turn within a session. Only the caller that receives `created: true` should submit work.

If your application already assigned a job ID, pass it as the fourth argument to `begin` to save it in the same transaction. A duplicate request returns the original job ID. If the service assigns the ID, use `handoff` as shown below.

```ts
import { DurableSessions } from '@db-lyon/flowkit/durable'

async function validate(
  submit: () => Promise<string>,
  check: (jobId: string) => Promise<{ passed: boolean } | undefined>,
) {
  const sessions = await DurableSessions.open('sessions.sqlite')
  try {
    const sessionId = 'validator'
    const turnId = 'check-42'
    const { created, turn } = await sessions.begin(sessionId, turnId, {
      parent: { sessionId: 'release', turnId: 'build-42' },
    })
    if (turn.state === 'done') return turn.output

    let jobId = turn.jobId
    if (created) {
      jobId = await submit()
      await sessions.handoff(sessionId, turnId, jobId)
    }
    if (!jobId) throw new Error('Check whether the service accepted this job.')

    const result = await check(jobId)
    if (result) await sessions.finish(sessionId, turnId, result)
    return result
  } finally {
    await sessions.close()
  }
}
```

In this example, `check` returns `undefined` while the job runs. Calling `validate` again checks the saved job ID. The `parent` field links the delegated turn to the run that requested it. Your application defines that link.

On startup, call `pending()` to find unfinished turns across sessions. For an `accepted` turn, check its job ID. An `intent` means the service might have accepted the request before the application saved the ID. Reconcile it with the service before attempting another submission. If you find the job, record its ID with `handoff`.

`history(sessionId)` returns each turn’s latest state in the order the turns began. Reusing a turn ID with different input, replacing a job ID or changing a finished result raises an error.
