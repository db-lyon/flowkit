import { expect, it, vi } from 'vitest'
import { BaseTask, TaskRegistry } from '../../src/index.js'
import { ExtensionServices, RegistrationStack } from '../../src/daemon/index.js'
import { guardContextBase, GuardRegistry, GuardsSchema, readOnlyGuard, runGuarded, SessionAccess, StepApprovals } from '../../src/guard/index.js'

it('revokes services and watches by owner and isolates failing watchers', () => {
  const report = vi.fn(), watch = vi.fn()
  const services = new ExtensionServices(report)
  const provider = services.forOwner('provider')
  const observer = services.forOwner('observer')
  const revoke = provider.provide('model', 1)
  provider.watch('model', () => { throw new Error() })
  observer.watch('model', watch)
  expect(() => observer.provide('model', 2)).toThrow(/provider/)
  services.revokeOwner('provider')
  observer.provide('model', 2)
  revoke()
  expect(observer.get('model')).toBe(2)
  expect(watch.mock.calls).toEqual([[1], [undefined], [2]])
  expect(report).toHaveBeenCalledOnce()
})

it('restores the last live provider on disposal', () => {
  const providers = new RegistrationStack<number>()
  providers.register(1)
  const middle = providers.register(2)
  const last = providers.register(3)
  middle()
  expect(providers.current).toBe(3)
  last()
  expect(providers.current).toBe(1)
})

it('blocks mutations before side effects and checks the current access mode each time', async () => {
  const access = new SessionAccess('read-only')
  const before = vi.fn()
  const registry = new GuardRegistry().register({ name: 'write', before }).register(readOnlyGuard({
    readOnly: () => access.mode === 'read-only', mutates: () => true, deny: () => new Error('denied'),
  }))
  const run = () => runGuarded(guardContextBase(), registry, async () => true)
  await expect(run()).rejects.toThrow('denied')
  expect(before).not.toHaveBeenCalled()
  access.set('read-write')
  await expect(run()).resolves.toBe(true)
  expect(GuardsSchema.safeParse({ empty: {} }).success).toBe(false)
  expect(GuardsSchema.parse({ write: { before: { class_path: 'Task' } } }).write.scope).toBe('all')
})

it('checks approver lifetime and isolates options while allowing rollback', async () => {
  const invoke = vi.fn()
  class Task extends BaseTask {
    get taskName() { return 'Task' }
    async execute() { invoke(this.options); return { success: true } }
  }
  const approvals = new StepApprovals()
  const registry = approvals.guard(new TaskRegistry().register('Task', Task), { approver: 'host', token: 'key' }, 'id', 'name')
  const run = async () => (await registry.create('Task', {}, { value: 1 })).run()
  expect((await run()).success).toBe(false)
  const revoke = approvals.register('host', async () => { revoke(); return { allow: true } })
  expect((await run()).success).toBe(false)
  expect(invoke).not.toHaveBeenCalled()
  approvals.register('host', async request => { request.options.value = 2; return { allow: true } })
  expect((await run()).success).toBe(true)
  expect(invoke).toHaveBeenCalledWith({ value: 1 })
  approvals.register('host', async () => ({ allow: false }))
  expect((await run()).success).toBe(false)
  expect((await (await registry.create('Task', { executionPhase: 'rollback' }, {})).run()).success).toBe(true)
})
