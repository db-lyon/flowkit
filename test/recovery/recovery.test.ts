import { describe, expect, it, vi } from 'vitest'
import { recover, recoveryConfig, type RepairHost } from '../../src/recovery/index.js'
import { EngineConfigSchema, findUnknownKeys, type LLMProvider } from '../../src/index.js'

const evidence = [{ id: 'E1', test: 'test_counts.py::test_empty' }]
const answer = { summary: 'An empty list broke the count.', evidence: ['E1'], next: 'propose' }
const candidate = (replacement: string) => ({ head: 'a', edits: [{ path: 'app.py', firstLine: 2, lastLine: 2, originalBlob: 'b', replacement }] })
function replies(...responses: unknown[]) {
  const calls: string[] = []
  const provider: LLMProvider = {
    async complete(req) {
      calls.push(JSON.stringify(req.messages))
      return { text: JSON.stringify(responses.shift()) ?? '{}' }
    },
  }
  return { provider, calls }
}
function host(verify?: RepairHost['verify']): RepairHost {
  return { context: async () => ({ head: 'a' }), patch: data => JSON.stringify(data), verify }
}

describe('recovery', () => {
  it('accepts fix in strict engine manifests and still catches typos', () => {
    const config = { fix: true, fix_options: { apply: 'commit', max_attempts: 3 } }
    expect(findUnknownKeys(EngineConfigSchema, config)).toEqual([])
    expect(EngineConfigSchema.parse(config)).toMatchObject(config)
    expect(EngineConfigSchema.safeParse({ fix_options: { aply: 'commit' } }).success).toBe(false)
  })
  it.each([
    { recovery: { enabled: true } },
    { fix: { enabled: true, commit: { instructions: '' } } },
    { fix: 'true' },
    { fix_options: { enabled: true } },
    { fix_options: { mode: 'analyze' } },
    { flows: { check: { steps: {}, fix_options: { apply: 'commit' } } } },
    { tasks: { check: { fix_options: { diagnose: 'check' } } } },
    { flows: { check: { steps: {}, recovery: {} } } },
    { tasks: { check: { recovery: {} } } },
    { heal: { mode: 'off' } },
    { tasks: { check: { heal: { mode: 'off' } } } },
    { flows: { check: { steps: {}, heal: { mode: 'off' } } } },
  ])('rejects legacy settings in both manifest readers: %j', input => {
    expect(EngineConfigSchema.safeParse(input).success).toBe(false)
    expect(() => recoveryConfig(JSON.stringify(input))).toThrow()
  })
  it('requires opt-in and clears repair authorization when disabled', () => {
    expect(recoveryConfig().mode).toBeUndefined()
    expect(recoveryConfig('fix_options: { apply: commit }').mode).toBeUndefined()
    expect(recoveryConfig('fix: true')).toMatchObject({ enabled: true, mode: 'repair' })
    expect(recoveryConfig('fix: false\nfix_options: { apply: commit }')).toMatchObject({ enabled: false, mode: undefined })
  })
  it('requires explicit commit mode and bounds recovery attempts', () => {
    expect(recoveryConfig().apply).toBe('artifact')
    expect(recoveryConfig('fix: true\nfix_options: { apply: commit, max_attempts: 3 }'))
      .toMatchObject({ mode: 'repair', apply: 'commit', max_attempts: 3 })
    expect(() => recoveryConfig('fix_options: { apply: merge }')).toThrow()
    expect(recoveryConfig().max_attempts).toBe(3)
    expect(recoveryConfig('fix_options: { max_attempts: 1000000 }').max_attempts).toBe(1_000_000)
    for (const value of [-1, 0, 1.5, 2 ** 53]) {
      expect(() => recoveryConfig(`fix_options: { max_attempts: ${value} }`)).toThrow()
    }
  })
  it('allows a proposal to take over a minute within the recovery deadline', async () => {
    vi.useFakeTimers()
    try {
      let calls = 0
      const provider: LLMProvider = {
        async complete() {
          if (++calls === 1) return { text: JSON.stringify(answer) }
          await new Promise(resolve => setTimeout(resolve, 75_000))
          return { text: JSON.stringify(candidate('fixed')) }
        },
      }
      const result = expect(recover({ evidence, provider, repair: host(), timeoutMs: 120_000 }))
        .resolves.toMatchObject({ outcome: 'unverified', requests: 2 })
      await vi.advanceTimersByTimeAsync(76_000)
      await result
    } finally {
      vi.useRealTimers()
    }
  })
  it('runs multiple agents from a trusted manifest and passes the previous result', async () => {
    const config = recoveryConfig(`
fix_options: { diagnose: investigate }
agents:
  specialist: { system: Diagnose pytest failures. }
  reviewer: { system: Check the proposed reason. }
flows:
  investigate:
    steps:
      1: { task: specialist }
      2: { task: reviewer }
`)
    const { provider, calls } = replies(answer, { ...answer, next: 'escalate' })
    expect(await recover({ evidence, provider, config })).toMatchObject({ outcome: 'diagnosed', requests: 2, next: 'escalate' })
    expect(calls[1]).toContain('An empty list')
  })
  it('allows the last configured proposal beyond six requests and respects explicit provider budgets', async () => {
    const config = recoveryConfig('fix_options: { max_attempts: 8 }')
    for (const maxRequests of [undefined, 4]) {
      const failures = Array.from({ length: 8 }, (_, i) => String(i))
      const { provider } = replies(answer, ...failures.map(candidate))
      const repair = host(async data => {
        if (data) failures.pop()
        return failures.length ? { kind: 'failed', failures: [...failures] } : { kind: 'passed', checks: ['pytest'] }
      })
      const result = await recover({ evidence, config, provider, repair, ...(maxRequests && { maxRequests }) })
      expect(result.requests).toBe(maxRequests ?? 9)
      expect(result.outcome).toBe(maxRequests ? 'limit' : 'passed')
    }
  })
  it('keeps both rounds and uses independent pytest outcomes', async () => {
    const { provider, calls } = replies(answer, candidate('first'), candidate('second'))
    let i = 0
    const repair = host(async () => ++i === 3 ? { kind: 'passed', checks: ['pytest'] }
      : { kind: 'failed', failures: i === 1 ? ['empty', 'missing'] : ['empty'] })
    const result = await recover({ evidence, provider, repair })
    expect(result).toMatchObject({ outcome: 'passed', requests: 3, patch: JSON.stringify(candidate('second')) })
    expect(result.attempts).toHaveLength(2)
    expect(calls[2]).toContain('first')
  })
  it('requires a reproduced failure and stops repeated patches or stalled checks', async () => {
    const same = candidate('same')
    for (const outcome of ['repeated', 'stalled', 'blocked']) {
      let runs = 0
      const repair = host(async data => {
        runs++
        if (outcome === 'blocked') return { kind: 'passed', checks: ['pytest'] }
        return { kind: 'failed', failures: data && outcome === 'repeated' ? ['a'] : ['a', 'b'] }
      })
      const result = await recover({ evidence, ...replies(answer, same, same), repair })
      expect(result.outcome).toBe(outcome)
      expect(result.patch).toBeUndefined()
      expect(runs).toBe(outcome === 'blocked' ? 1 : 2)
    }
  })
  it('never treats a proposed patch as verified', async () => {
    const result = await recover({ evidence, ...replies(answer, candidate('fixed')), repair: host() })
    expect(result.outcome).toBe('unverified')
  })
  it('enforces citations, cancellation, malformed answer and global request limits', async () => {
    await expect(recover({ evidence, ...replies({ ...answer, evidence: ['unknown'] }) })).rejects.toThrow(/cite/)
    const stub = replies({}, {}, {})
    await expect(recover({ ...stub, evidence, maxRequests: 2 })).rejects.toThrow()
    expect(stub.calls).toHaveLength(2)
    await expect(recover({ ...stub, evidence, signal: AbortSignal.abort() })).rejects.toThrow()
    expect(stub.calls).toHaveLength(2)
    expect((await recover({ evidence, ...replies(answer), maxRequests: 1, repair: host() })).outcome).toBe('limit')
  })
  it.each(['fix_options: { max_attempts: 0 }', 'fix_options: { diagnose: typo }',
    'tasks: { diagnose: { class_path: Shell } }', 'agents: { diagnose: { system: Hi, tools: [{task: shell}] } }',
    'flows: { ci_diagnose: { steps: { 1: { task: shell } } } }'])('rejects unsafe settings %s', text => {
    expect(() => recoveryConfig(text)).toThrow()
  })
})
