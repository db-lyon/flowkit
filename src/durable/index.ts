import { isDeepStrictEqual } from 'node:util'
import {
  createSession, defineDoc, defineEntry, type ConversationId, type Cursor, type EntryId,
  type JsonObject, type Session, type Tx,
} from '@earendil-works/pi-durable'
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node'
import { NOOP_TELEMETRY_CONTEXT } from '@earendil-works/pi-telemetry'

export type { JsonObject }

export type DurableTurn = {
  sessionId: string
  turnId: string
  state: 'intent' | 'accepted' | 'done'
  input: JsonObject
  jobId: string | null
  output: JsonObject | null
}

type Index = { sessions: Record<string, ConversationId>; pending: Record<string, EntryId> }
const context: Parameters<Session['close']>[0] = {
  telemetry: NOOP_TELEMETRY_CONTEXT,
  abortSignal: undefined,
  value: () => undefined,
  toString: () => 'flowkit',
}
const index = defineDoc<Index>({
  kind: 'flowkit.sessions', scope: 'session', version: 1,
  initial: () => ({ sessions: {}, pending: {} }),
  checkpointWhen: (_value, _ops, info) => info.deltasSinceBase >= 64,
})
const entry = defineEntry<DurableTurn>('flowkit.turn')

function key(id: string) {
  if (!id.trim()) throw new Error('An ID cannot be empty')
  return 'id:' + id
}

async function read(tx: Tx, id: EntryId | undefined) {
  const row = id && await tx.entry(entry, id)
  if (!row) throw new Error('Missing turn entry')
  return row.data
}

/** Open one owner per SQLite database. Every transition commits before its promise resolves. */
export class DurableSessions {
  private constructor(private readonly session: Session) {}

  static async open(path: string): Promise<DurableSessions> {
    return new DurableSessions(createSession(await openNodeSqliteStorage(path)))
  }

  close(): Promise<void> {
    return this.session.close(context)
  }

  /** Only the caller receiving created=true may start external work. */
  begin(sessionId: string, turnId: string, input: JsonObject, jobId?: string): Promise<{ created: boolean; turn: DurableTurn }> {
    return this.session.commit(async tx => {
      const doc = await tx.doc(index)
      const name = key(sessionId)
      const requestId = key(turnId)
      const known = doc.sessions[name]
      const existing = known && await tx.submissionByRequest(known, requestId)
      if (existing) {
        const turn = await read(tx, existing.answer ?? doc.pending[existing.id])
        if (!isDeepStrictEqual(turn.input, input)) throw new Error('Turn ID already belongs to a different input')
        return { created: false, turn }
      }
      const conversationId = known ?? (await tx.createConversation({ ownership: { kind: 'ownerless' } })).id
      if (!known) doc.sessions[name] = conversationId
      if (jobId !== undefined && !jobId.trim()) throw new Error('A job ID cannot be empty')
      const turn: DurableTurn = {
        sessionId, turnId, input, state: jobId ? 'accepted' : 'intent', jobId: jobId ?? null, output: null,
      }
      const row = await tx.appendEntry(entry, conversationId, { data: turn })
      const submission = await tx.createSubmission({ conversationId, requestId, type: 'input', status: 'placed', entry: row.id })
      doc.pending[submission.id] = row.id
      return { created: true, turn: row.data }
    }, context)
  }

  handoff(sessionId: string, turnId: string, jobId: string): Promise<DurableTurn> {
    return this.transition(sessionId, turnId, turn => {
      if (turn.jobId === jobId) return turn
      if (turn.state !== 'intent' || !jobId.trim()) throw new Error('Cannot assign this job to the turn')
      return { ...turn, state: 'accepted', jobId }
    })
  }

  finish(sessionId: string, turnId: string, output: JsonObject): Promise<DurableTurn> {
    return this.transition(sessionId, turnId, turn => {
      if (turn.state !== 'done') return { ...turn, state: 'done', output }
      if (!isDeepStrictEqual(turn.output, output)) throw new Error('Turn already has a different result')
      return turn
    })
  }

  private transition(sessionId: string, turnId: string, change: (turn: DurableTurn) => DurableTurn) {
    return this.session.commit(async tx => {
      const doc = await tx.doc(index)
      const conversationId = doc.sessions[key(sessionId)]
      const submission = conversationId && await tx.submissionByRequest(conversationId, key(turnId))
      if (!submission) throw new Error('Unknown turn')
      const current = await read(tx, submission.answer ?? doc.pending[submission.id])
      const next = change(current)
      if (next === current) return current
      const row = await tx.appendEntry(entry, conversationId, { data: next })
      if (next.state === 'done') {
        tx.settleSubmission(submission.id, { status: 'done', answer: row.id })
        delete doc.pending[submission.id]
      } else {
        doc.pending[submission.id] = row.id
      }
      return row.data
    }, context)
  }

  pending(): Promise<DurableTurn[]> {
    return this.session.commit(async tx => {
      const doc = await tx.doc(index)
      const turns = []
      for (const id of Object.values(doc.pending)) turns.push(await read(tx, id))
      return turns
    }, context)
  }

  history(sessionId: string): Promise<DurableTurn[]> {
    return this.session.commit(async tx => {
      const conversationId = (await tx.doc(index)).sessions[key(sessionId)]
      if (!conversationId) return []
      const turns = new Map<string, DurableTurn>()
      let cursor: Cursor | undefined
      do {
        const page = await tx.scanEntries({ conversationId, order: 'ascending' }, 100, cursor)
        for (const row of page.items) if (entry.is(row)) turns.set(row.data.turnId, row.data)
        cursor = page.next
      } while (cursor)
      return [...turns.values()]
    }, context)
  }
}
