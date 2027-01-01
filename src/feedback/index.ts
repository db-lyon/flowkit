import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { createInterface } from 'node:readline/promises'
import { z } from 'zod'
import { SettingsStore } from '../settings/store.js'

export type FeedbackMode = 'off' | 'defer'
const report = z.strictObject({
  kind: z.enum(['missing-tool', 'workaround', 'failure']),
  plugin: z.string().max(180).regex(/^(?:@[a-z0-9-]+\/)?[a-z0-9][a-z0-9._-]*$/).optional(),
  title: z.string().trim().min(1).max(140),
  body: z.string().trim().min(1).max(2000),
})
export type FeedbackReport = z.infer<typeof report>
const draft = z.strictObject({
  id: z.uuid(), createdAt: z.int().nonnegative(), destination: z.string().min(1).max(512),
  report, status: z.enum(['queued', 'claimed']),
})
const queue = z.strictObject({
  mode: z.enum(['off', 'defer']).default('off'),
  drafts: z.array(draft).max(100).default([]),
})
export type FeedbackDraft = z.infer<typeof draft>
export type FeedbackPreview = Pick<FeedbackDraft, 'report' | 'destination'>
export type FeedbackReview = FeedbackDraft & { revision: string }

export class FeedbackError extends Error {}

/** No flag, callback from a daemon, or data piped to a CLI may supply consent. */
export async function confirmFeedback(destination: string, payload: string): Promise<boolean> {
  const { stdin, stderr } = process
  if (!stdin.isTTY || !stderr.isTTY) throw new FeedbackError('Review feedback in an interactive terminal.')
  const code = randomBytes(4).toString('hex')
  const terminal = createInterface({ input: stdin, output: stderr })
  try {
    const answer = await terminal.question('This report may be public.\n' + JSON.stringify(destination) +
      '\n' + payload + '\nType ' + code + ' to send this report. Press Enter to cancel. ')
    return answer === code
  } finally { terminal.close() }
}

// Reject structured data and control characters before any terminal display.
// Scrubbing helps with accidental disclosure. It cannot establish whether prose is public.
function prose(value: string, names: readonly string[]) {
  let text = value.normalize('NFKC').replace(/\r\n/g, '\n')
  if (/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(text.replaceAll('\n', '')) ||
    /[<>[\]{}\\\x60]|:\/\/|(?:^|\s)\/\S|(?:^|\s)~\/|-----BEGIN|\b(?:confidential|privileged|non-public|internal only)\b/i.test(text))
    throw new FeedbackError('Use plain public text without private material, links, paths or code.')
  text = text
    .replace(/\b(?:authorization|cookie|set-cookie|x-api-key|password|passwd|secret|token|api[_-]?key|access[_-]?token|client[_-]?secret)\s*[:=].*/gi, '(credential removed)')
    .replace(/\b(?:bearer|basic)\s+\S+|\b(?:gh[pousr]_|github_pat_|AKIA|sk-|xox[baprs]-|eyJ)[\w./+=-]+/gi, '(credential removed)')
    .replace(/\S+@\S+|(?:\+?\d[\d(). -]{6,}\d)|\b(?:\d{1,3}\.){3}\d{1,3}\b/g, '(contact removed)')
    .replace(/[A-Za-z0-9_+-]{24,}/g, '(identifier removed)')
  for (const name of names) {
    if (name.length < 2) continue
    const literal = name.normalize('NFKC').replace(/[.*+?^$()|[\]{}\\]/g, '\\$&')
    text = text.replace(new RegExp('(?<![\\p{L}\\d])' + literal + '(?![\\p{L}\\d])', 'giu'), '(name removed)')
  }
  if (/[@#]|(?:^|\s)\w+:\/|(?:^|\s)\.\.?\//.test(text)) throw new FeedbackError('Remove mentions, references and paths.')
  return text
}

export function prepareFeedback(input: FeedbackReport, names: readonly string[] = []): FeedbackReport {
  const parsed = report.safeParse(input)
  if (!parsed.success || /[\r\n]/.test(parsed.data.title)) throw new FeedbackError('Invalid feedback report.')
  const { title, body } = parsed.data
  const result = report.safeParse({ ...parsed.data, title: prose(title, names), body: prose(body, names) })
  if (!result.success) throw new FeedbackError('Shorten the report.')
  return result.data
}

/** The host owns the destination and applies product-specific privacy checks on every review. */
export class FeedbackQueue {
  private readonly store: SettingsStore

  constructor(directory: string, project: string, private readonly prepare: (input: FeedbackReport) => FeedbackPreview) {
    this.store = new SettingsStore(directory, project)
  }

  private read() {
    const { revision, values } = this.store.read('project')
    const parsed = queue.safeParse(values)
    if (!parsed.success || new Set(parsed.data.drafts.map(item => item.id)).size !== parsed.data.drafts.length)
      throw new FeedbackError('Invalid feedback queue.')
    return { revision, data: parsed.data }
  }

  mode() { return this.read().data.mode }

  setMode(mode: FeedbackMode) {
    if (mode !== 'off' && mode !== 'defer') throw new FeedbackError('Choose off or defer.')
    const { data, revision } = this.read()
    this.store.write('project', revision, { ...data, mode })
  }

  private enabled() {
    const snapshot = this.read()
    if (snapshot.data.mode === 'off') throw new FeedbackError('Feedback is off.')
    return snapshot
  }

  preview(input: FeedbackReport) {
    this.enabled()
    return this.prepare(input)
  }

  add(input: FeedbackReport) {
    const { data, revision } = this.enabled()
    if (data.drafts.length >= 100) throw new FeedbackError('Discard a report before adding another.')
    const item = draft.parse({ ...this.prepare(input), id: randomUUID(), createdAt: Date.now(), status: 'queued' })
    data.drafts.push(item)
    this.store.write('project', revision, data)
    return item
  }

  list() {
    return this.read().data.drafts.map(({ id, createdAt, status, report }) => ({ id, createdAt, status, kind: report.kind }))
  }

  discard(id: string) {
    const { data, revision } = this.read()
    const index = data.drafts.findIndex(item => item.id === id)
    if (index === -1) throw new FeedbackError('Unknown feedback report.')
    data.drafts.splice(index, 1)
    this.store.write('project', revision, data)
  }

  private inspect(id: string) {
    const { data, revision } = this.enabled()
    const item = data.drafts.find(row => row.id === id)
    if (!item) throw new FeedbackError('Unknown feedback report.')
    const { destination, report } = this.prepare(item.report)
    if (destination !== item.destination || JSON.stringify(report) !== JSON.stringify(item.report))
      throw new FeedbackError('Feedback rules or destination changed. Prepare a new report.')
    const binding = createHash('sha256').update(JSON.stringify([revision, item])).digest('hex')
    return { data, revision, item, binding }
  }

  review(id: string): FeedbackReview {
    const { item, binding } = this.inspect(id)
    return { ...item, revision: binding }
  }

  /** Consume permission before sending. Never retry an ambiguous transport failure automatically. */
  claim(id: string, approvedRevision: string): FeedbackDraft {
    const { data, revision, item, binding } = this.inspect(id)
    if (item.status !== 'queued' || approvedRevision !== binding)
      throw new FeedbackError('Report changed or already claimed. Review the queue.')
    item.status = 'claimed'
    this.store.write('project', revision, data)
    return item
  }
}
