import type { TaskRegistry } from '../task/registry.js'
import type { TaskResult } from '../task/base-task.js'

export interface FlowStepApprovalRequest {
  runId: string
  flowName: string
  task: string
  phase: string
  options: Record<string, unknown>
  token: string
}
export type FlowStepDecision = { allow: true } | { allow: false; reason?: string }
export type FlowStepApprover = (request: FlowStepApprovalRequest) => Promise<FlowStepDecision>

export interface FlowStepApprovalSpec {
  approver: string;
  token: string;
}

/** The spec in a run request body, or null when it has none; a malformed one throws. */
export function parseStepApproval(raw: unknown): FlowStepApprovalSpec | null {
  if (raw === undefined || raw === null) return null;
  const r = raw as { approver?: unknown; token?: unknown };
  if (typeof raw !== "object" || typeof r.approver !== "string" || !r.approver || typeof r.token !== "string") {
    throw new Error("stepApproval must be { approver: string, token: string }");
  }
  return { approver: r.approver, token: r.token };
}


const refused = (message: string): TaskResult => ({ success: false, error: new Error(message) })

/** Keep approvers scoped to one host. Rollback can undo changes even after approval is revoked. */
export class StepApprovals {
  private readonly approvers = new Map<string, { approve: FlowStepApprover }>()

  register(owner: string, approve: FlowStepApprover) {
    const entry = { approve }
    this.approvers.set(owner, entry)
    return () => {
      if (this.approvers.get(owner) === entry) this.approvers.delete(owner)
    }
  }

  guard(registry: TaskRegistry, spec: FlowStepApprovalSpec, runId: string, flowName: string): TaskRegistry {
    const create: TaskRegistry['create'] = async (name, ctx, options) => {
      const task = await registry.create(name, ctx, options)
      const phase = ctx.executionPhase ?? 'task'
      if (phase === 'rollback') return task
      const original = task.run.bind(task)
      task.run = async () => {
        const entry = this.approvers.get(spec.approver)
        if (!entry) return refused(`Step ${name} needs approval from ${spec.approver}, which is not loaded, so it did not run.`)
        try {
          const decision = await entry.approve({ runId, flowName, task: name, phase, options: structuredClone(options), token: spec.token })
          if (decision?.allow !== true) return refused(decision?.reason ?? `Step ${name} was declined, so it did not run.`)
          if (this.approvers.get(spec.approver) !== entry) return refused(`Step ${name} approval expired.`)
        } catch (e) {
          return refused(`Step ${name} could not be approved, so it did not run: ${e instanceof Error ? e.message : String(e)}`)
        }
        return original()
      }
      return task
    }
    return new Proxy(registry, {
      get(target, prop) {
        if (prop === 'create') return create
        const value = Reflect.get(target, prop, target)
        return typeof value === 'function' ? value.bind(target) : value
      },
    })
  }
}
