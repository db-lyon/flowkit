import { expect, it, vi } from 'vitest'
import { z } from 'zod'
import { resolveSettings, setting, patchSettings } from '../../src/settings/resolve.js'
import { TaskRegistry } from '../../src/task/registry.js'

const sources = ['user', 'project']
const rules = {
  route: setting({ sources, description: 'Model', schema: z.string(), default: 'base' }),
  budget: setting({ sources, description: 'Requests', schema: z.int().positive(), default: 100, restriction: n => -n }),
  access: setting({ sources: ['user'], description: 'Writes', schema: z.boolean(), default: false }),
}

it('explains precedence and limits independently of input order', () => {
  const user = { route: 'one', budget: 5 }
  const project = { route: 'two', budget: 20 }
  const resolved = resolveSettings(rules, { project, user })
  expect(resolved.route).toMatchObject({ value: 'two', source: 'project', ignored: ['user'] })
  expect(resolved.budget).toMatchObject({ value: 5, source: 'user', ignored: ['project'] })
  expect(resolved.access.source).toBe('default')
  const reset = patchSettings(rules, 'project', project, { route: null })
  expect(resolveSettings(rules, { user, project: reset }).route.value).toBe('one')
  expect(project.route).toBe('two')
})

it('rejects hidden invalid fields and unsupported sources without echoing input', () => {
  expect(() => resolveSettings(rules, { project: { access: true } })).toThrow(/Unsupported/)
  expect(() => resolveSettings(rules, { user: { budget: 'secret' }, project: { budget: 2 } })).toThrow(/^Invalid setting budget$/)
  expect(() => patchSettings(rules, 'user', {}, { constructor: null })).toThrow(/Unsupported/)
  expect(() => patchSettings(rules, 'user', {}, { budget: 0 })).toThrow()
})

it('authorizes aliases before loading project code', async () => {
  const beforeDynamic = vi.fn(async () => { throw new Error('blocked') })
  const registry = new TaskRegistry({ aliases: { alias: 'custom.Task' }, beforeDynamic })
  await expect(registry.resolve('alias')).rejects.toThrow('blocked')
  expect(beforeDynamic).toHaveBeenCalledWith('custom.Task')
})
