import { expect, it, vi } from 'vitest'
import { EngineConfigSchema } from '../../src/index.js'
import { draftCommitSubject, recoveryConfig, resolveRecoveryModel } from '../../src/recovery/index.js'

const defaults = { provider: 'local', model: 'bundled' }
const config = {
  fix: { enabled: false, commit: { instructions: 'Use Gitmoji' } },
  fix_options: { provider: 'openai-compatible', model: 'project', endpoint: 'https://example.org/v1' },
}

it('reads project settings without enabling recovery and isolates overrides by provider', () => {
  expect(EngineConfigSchema.parse(config).fix).toBe(false)
  const project = recoveryConfig(JSON.stringify(config))
  expect(project).toMatchObject({ enabled: false, commitInstructions: 'Use Gitmoji' })
  expect(resolveRecoveryModel({}, {}, defaults)).toEqual(defaults)
  expect(resolveRecoveryModel(project, {}, defaults)).toEqual(config.fix_options)
  expect(resolveRecoveryModel(project, { model: 'chosen' }, defaults)).toEqual({ ...config.fix_options, model: 'chosen' })
  expect(resolveRecoveryModel(project, { provider: 'local' }, defaults)).toEqual(defaults)
  expect(() => resolveRecoveryModel(project, { provider: 'anthropic' }, defaults)).toThrow()
  expect(() => resolveRecoveryModel(project, { endpoint: 'http://remote.example' }, defaults)).toThrow()
  expect(() => resolveRecoveryModel({}, { provider: 'bad' }, defaults)).toThrow()
})

it('asks the provider to write the subject and retries a generic draft', async () => {
  const complete = vi.fn().mockResolvedValueOnce({ text: 'fix(parser): typo' })
    .mockResolvedValueOnce({ text: 'fix(parser): rename cout to count' })
  const changes = [{ from: 'cout', to: 'count' }]
  const result = await draftCommitSubject({ provider: { complete }, changes, scope: 'parser', requiredTerms: ['cout', 'count'] })
  expect(result).toBe('fix(parser): rename cout to count')
  expect(complete.mock.calls[0][0].system).toContain('Conventional Commits')
  expect(JSON.parse(complete.mock.calls[0][0].prompt)).toEqual(changes)
})

it('replaces the convention and rejects attempts to skip checks', async () => {
  const complete = vi.fn().mockResolvedValueOnce({ text: '🐛 Repair count' })
  const input = { provider: { complete }, changes: [{ name: 'count' }], instructions: 'Use Gitmoji' }
  expect(await draftCommitSubject(input)).toBe('🐛 Repair count')
  expect(complete.mock.calls[0][0].system).not.toContain('Conventional Commits')
  for (const text of ['[skip ci] bad', 'bad\n\ntrailer: data', ' ', 'https://example.org']) {
    complete.mockResolvedValue({ text })
    await expect(draftCommitSubject(input)).rejects.toThrow()
  }
})
