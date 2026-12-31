# Recover from a failed check

Use `recover` to ask a model why a check failed. Your app supplies the evidence and decides whether the model may propose a repair. Start with diagnosis. You can add a patch policy and an independent verifier once you know which files the model may see and which checks must pass.

## Resume a failed task

In Flowkit 0.28, rename `recovery` to `heal` in project, flow and task YAML. Replace `mode: off` with `enabled: false`. Since `enabled: true` now defaults to repair, set `heal.mode` to `analyze` explicitly to preserve diagnosis-only behavior. The SDK still uses `FlowRunnerConfig.recovery` for the host callback.

Task recovery is off by default. This project allows repairs except in the `publish` flow, where the host can only diagnose failures.

```yaml
heal:
  enabled: true
flows:
  publish:
    heal: { mode: analyze }
    steps:
      1: { task: upload }
```

Either mode enables recovery. Each task inherits its flow's settings, and each flow inherits from its parent flow or the project. A more specific setting takes precedence, except that `max_attempts` can only lower an inherited limit. The host can override the enabled flag or mode for a single run through `recovery.override`.

Supply `recovery.onFailure` to handle a failure after ordinary retries run out. The callback receives the error and resolved options. Remove secrets before sharing them with a model. Return `'retry'` only after verifying that the task can safely run again. In repair mode, Flowkit retries that task and continues the flow on success. Return `'stop'` to keep the failure. Ignored failures, hook steps and cancelled tasks skip the callback.

## Diagnose a failure

This example uses a local server that implements OpenAI Chat Completions. Replace `local-model` with a model served there. The adapter appends `/chat/completions` to the base URL.

```ts
import { createModelProvider } from '@db-lyon/flowkit'
import { recover, recoveryConfig } from '@db-lyon/flowkit/recovery'

const provider = createModelProvider({
  adapter: 'openai-compatible',
  endpoint: 'http://127.0.0.1:8080/v1',
  model: 'local-model',
  maxRequests: 6,
  timeoutMs: 120_000,
})
const evidence = [
  { id: 'E1', check: 'pytest', test: 'test_parse.py::test_empty_input' },
  { id: 'E2', exception: 'IndexError', path: 'src/parse.py', line: 17 },
]
const result = await recover({
  config: recoveryConfig('heal: { mode: analyze }'),
  provider,
  evidence,
})
console.log(result.summary, result.evidence, result.next)
```

Flowkit sends the supplied evidence to the provider. Select and bound the fields in your app before calling `recover`. Omit secrets, raw logs and private test data. The diagnosis must cite at least one ID from the input. Check the explanation against those facts before acting on `next`, which is either `propose` or `escalate`.

For hosted models, choose `openai` or `anthropic`, supply `model` and `apiKey`, and omit `endpoint`. Compatible servers require HTTPS except on loopback. The adapters reject redirects and tool calls. They limit each request and response to 1 MiB. You can supply your own [LLMProvider](ai-agents.md) instead.

All agents sharing one provider share its request allowance and deadline from construction. Attempts count even when transport fails or a response needs schema correction. Read `provider.requests` for the total. Each `recover` call defaults to twenty minutes and allows one request per diagnosis step and per proposal step across all configured attempts, with a minimum allowance of six requests. Pass `maxRequests` to set an independent limit. The first limit reached applies.

## Configure a review step

Pass trusted YAML text to `recoveryConfig`. This example asks a second agent to review the diagnosis. The reviewer receives the original input and the prior answer. Its answer becomes the diagnosis.

```yaml
heal:
  mode: analyze
  diagnose: review_failure
agents:
  reviewer:
    system: Escalate if the evidence leaves more than one plausible cause.
flows:
  review_failure:
    steps:
      1: { task: diagnose }
      2: { task: reviewer }
```

The default flows are `ci_diagnose` and `ci_propose`. To replace the proposal flow, set `heal.propose` to its name. Each selected flow accepts steps numbered 1 through 6 with a single `task` field. A custom agent supplies only `system` text. Recovery runs with `TaskRegistry({ registeredOnly: true })` and cannot load task classes from the project. Keep provider settings and the manifest under the host's control.

## Accept a patch for review

Passing a `repair` host authorizes Flowkit to send its context to the provider even if you omit `mode`. For diagnosis alone, omit the host or set `mode: analyze`.

The host below authorizes one Python file at a pinned Git commit. Its caller supplies a content check that must approve both the original and edited file. The model receives the **whole file**. Line numbers identify the failure and use one-based inclusive ranges for edits.

```ts
import type { RepairHost } from '@db-lyon/flowkit/recovery'
import { makePatch, readExcerpts, type PatchPolicy } from '@db-lyon/flowkit/patch'

function reviewHost(
  checkout: string,
  head: string,
  allowContent: PatchPolicy['allowContent'],
): RepairHost {
  const path = 'src/parse.py'
  const policy: PatchPolicy = {
    allowPath: candidate => candidate === path,
    allowContent,
    maxFiles: 1,
    maxBytes: 16_384,
    maxChangedLines: 20,
  }
  let excerpts: Awaited<ReturnType<typeof readExcerpts>>
  return {
    async context() {
      excerpts = await readExcerpts(checkout, head, [{ path, line: 17 }], policy)
      return { head, excerpts }
    },
    patch(proposal) {
      return makePatch(head, excerpts, proposal, policy)
    },
  }
}
```

Use a fresh host per run. The checkout's HEAD must match the full commit SHA. The patch budget counts removed and added lines. Without `verify`, an accepted proposal returns `outcome: 'unverified'` and a unified diff in `patch`. The example leaves the working tree untouched.

For automatic verification, implement `verify(proposal, signal)`. Flowkit first passes `undefined` to reproduce the original failure. Test each proposal against the same original tree in isolation, without credentials. Honor cancellation and return only check IDs safe to share with the provider on the next attempt.

| Verifier result | What happens next |
|---|---|
| `{ kind: 'failed', failures: [...] }` | A further attempt requires fewer distinct failures and no new failures. |
| `{ kind: 'passed', checks: [...] }` | A candidate passes when the host reports at least one successful check. The host must enforce the entire required suite. |
| `{ kind: 'blocked' }` | Recovery stops. Use this when the checks cannot run safely. |

The default `heal.max_attempts` is three. Set it to any positive safe integer, such as `1` for a single proposal or `4` for up to four. Each proposal consumes a model request. Pass `recoveryRequestBudget(config)` from `@db-lyon/flowkit/recovery` as `maxRequests` in `createModelProvider` to match the default allowance in `recover`. A repeated diff stops the loop before verification. If you run checks in separate jobs, use `nextRound(history, limits, evaluate)` from the root package to decide whether another attempt is allowed. Your host persists the results and supplies the remaining allowances.

## Replay a proposed preflight rule

Compare a proposed rule with the current rule on historical cases, then inspect the holdout results separately. Reserve the holdout cases before designing the rule. Each set needs passing and failing cases with IDs unique across both sets.

```ts
import { replay } from '@db-lyon/flowkit/recovery'

const report = replay({
  history: [
    { id: 'a', outcome: 'failed', input: '' },
    { id: 'b', outcome: 'passed', input: 'abc' },
  ],
  holdout: [
    { id: 'c', outcome: 'failed', input: '  ' },
    { id: 'd', outcome: 'passed', input: ' abc ' },
  ],
  baseline: text => text.length === 0,
  proposed: text => text.trim().length === 0,
  maxCases: 4,
  timeoutMs: 1000,
})
console.log(report.holdout)
```

Each rule returns `true` to block an input. The proposed rule catches the whitespace failure in the holdout without blocking the passing control. A regression is a newly blocked pass or a failure the baseline caught and the proposed rule missed.

Replay makes no model requests. It reports evaluations and elapsed time for each set. Use trusted synchronous predicates and structured-cloneable inputs. The deadline and optional abort signal are checked between evaluations and cannot interrupt a running predicate.
