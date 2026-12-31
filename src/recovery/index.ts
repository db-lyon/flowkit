import { createHash } from 'node:crypto'
import { nextRound, type LLMProvider } from '../index.js'
import { cited, recoveryConfig, runRecoveryFlow, type Diagnosis } from './flows.js'

export { recoveryConfig, type Diagnosis }
export * from './replay.js'
export * from './model.js'

export type Verification =
  | { kind: 'passed', checks: string[] }
  | { kind: 'failed', failures: string[] }
  | { kind: 'blocked' }

export interface RepairHost {
  /** Return only the input the provider may see. Never run project code here. */
  context(diagnosis: Diagnosis): Promise<unknown>
  /** Enforce edit policy before any verification or publication. */
  patch(proposal: unknown): string
  /** Supply canonical contents when distinct edit sequences can produce the same tree. */
  identity?(proposal: unknown): string
  /** When supplied, reproduce the failure on the original and check each candidate independently. */
  verify?(proposal: unknown | undefined, signal: AbortSignal): Promise<Verification>
}

export type RecoveryResult = Diagnosis & {
  requests: number
  outcome: 'diagnosed' | 'unverified' | 'passed' | 'blocked' | 'limit' | 'repeated' | 'stalled' | 'declined'
  attempts: { digest: string, result: Verification }[]
  patch?: string
}

export type RecoveryOptions = {
  evidence: readonly { id: string }[]
  config?: ReturnType<typeof recoveryConfig>
  provider: LLMProvider
  repair?: RepairHost
  signal?: AbortSignal
  maxRequests?: number
  timeoutMs?: number
  /** Domain guidance supplied by the host. */
  instructions?: string
}

function progress(result: Verification, baseline: Verification) {
  if (result.kind === 'passed') return result.checks.length > 0 ? 'passed' : 'blocked'
  if (result.kind === 'blocked' || baseline.kind !== 'failed' || !result.failures.length) return 'blocked'
  const before = new Set(baseline.failures)
  const after = new Set(result.failures)
  return after.size < before.size && [...after].every(f => before.has(f)) ? 'progress' : 'stalled'
}

/** Allow one request per configured step, with the existing six-request minimum. */
export function recoveryRequestBudget(config: ReturnType<typeof recoveryConfig>) {
  const steps = config.diagnosis.length + config.proposal.length * config.max_attempts
  return Math.min(Number.MAX_SAFE_INTEGER, Math.max(6, steps))
}

/** One budget covers every flow, all agents and any structured-output corrections. */
export async function recover(options: RecoveryOptions): Promise<RecoveryResult> {
  const { config = recoveryConfig(), evidence, provider, maxRequests = recoveryRequestBudget(config), timeoutMs = 1200000 } = options
  if (config.enabled === false || !evidence.length || new Set(evidence.map(item => item.id)).size !== evidence.length ||
    !Number.isSafeInteger(maxRequests) || maxRequests < 1 || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2147483647) {
    throw new Error('Recovery requires enabled settings, unique evidence and a positive budget.')
  }
  const deadline = performance.now() + timeoutMs
  const signal = AbortSignal.any([AbortSignal.timeout(timeoutMs), ...options.signal ? [options.signal] : []])
  let requests = 0
  const llm: LLMProvider = {
    signal,
    async complete(request) {
      signal.throwIfAborted()
      if (requests >= maxRequests) throw new Error('Model request limit reached.')
      requests++
      const response = await provider.complete({ ...request, signal: request.signal ? AbortSignal.any([signal, request.signal]) : signal })
      signal.throwIfAborted()
      return response
    },
  }
  const input = { evidence, instructions: options.instructions }
  const diagnosis = cited(await runRecoveryFlow('diagnosis', config, llm, input, signal), { evidence })
  const attempts: RecoveryResult['attempts'] = []
  const finish = (outcome: RecoveryResult['outcome'], patch?: string): RecoveryResult => {
    signal.throwIfAborted()
    return { ...diagnosis, outcome, attempts, requests, ...patch && { patch } }
  }
  const host = options.repair
  if (!host || config.mode === 'analyze' || diagnosis.next !== 'propose') return finish('diagnosed')
  if (requests >= maxRequests) return finish('limit')
  const context = await host.context(diagnosis)
  signal.throwIfAborted()
  const baseline = await host.verify?.(undefined, signal)
  if (host.verify && (baseline?.kind !== 'failed' || !baseline.failures.length)) return finish('blocked')
  let previous: string | undefined
  for (;;) {
    signal.throwIfAborted()
    const decision = nextRound(attempts, {
      attemptsLeft: config.max_attempts - attempts.length, requestsLeft: maxRequests - requests, msLeft: deadline - performance.now(),
    }, (current, prior) => progress(current, prior ?? baseline ?? { kind: 'blocked' }))
    if (decision.action === 'stop') return finish(decision.reason, decision.reason === 'passed' ? previous : undefined)
    const candidate = await runRecoveryFlow('proposal', config, llm, { ...input, context, diagnosis, attempts, previous }, signal)
    if (candidate && typeof candidate === 'object' && 'edits' in candidate && Array.isArray(candidate.edits) &&
      !candidate.edits.length) return finish('declined')
    const patch = host.patch(candidate)
    if (!patch.trim()) return finish('blocked')
    const digest = createHash('sha256').update(host.identity?.(candidate) ?? patch).digest('hex')
    if (attempts.some(item => item.digest === digest)) return finish('repeated')
    if (!host.verify) return finish('unverified', patch)
    signal.throwIfAborted()
    attempts.push({ digest, result: await host.verify(candidate, signal) })
    previous = patch
  }
}
