import { serveWorker } from '../../dist/daemon/worker.js'

serveWorker(async (input, ctx) => {
  if (input === 'exit') process.exit(0)
  if (input === 'throw') throw new Error('private detail')
  if (input === 'malformed') { process.send({ label: 12 }); return }
  if (input === 'block') {
    ctx.emit('busy')
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20000)
    return
  }
  ctx.label('running')
  await Promise.all([ctx.checkpoint(), ctx.checkpoint()])
  ctx.emit('observed', {
    id: ctx.id, actor: ctx.actor, binding: ctx.binding,
    env: process.env.WORKER_ALLOWED, secret: process.env.WORKER_SECRET,
    private: process.argv.includes(input), pid: process.pid,
  })
  if (input === 'fail') ctx.fail()
})
