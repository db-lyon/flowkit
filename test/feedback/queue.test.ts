import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { FeedbackQueue, prepareFeedback, type FeedbackReport } from '../../src/feedback/index.js'

let root: string
let project: string
let destination: string
let store: FeedbackQueue
const input: FeedbackReport = { kind: 'failure', title: 'Checkout failed', body: 'Please improve the message.' }
function open() {
  return new FeedbackQueue(join(root, 'private'), project, raw => ({ destination, report: prepareFeedback(raw, ['Sample']) }))
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'feedback-'))
  project = mkdtempSync(join(root, 'project-'))
  destination = 'https://example.test/reports'
  store = open()
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

it('defaults off and never writes the original text to disk', () => {
  expect(store.mode()).toBe('off')
  expect(() => store.add(input)).toThrow(/off/)
  store.setMode('defer')
  const sample = { ...input, title: 'Sample failed', body: 'Email me@example.test\nAuthorization: Bearer demoValue' }
  const preview = store.preview(sample)
  expect(store.list()).toEqual([])
  const { id } = store.add(sample)
  expect(open().review(id).report).toEqual(preview.report)
  const dir = join(root, 'private', 'projects')
  expect(readFileSync(join(dir, readdirSync(dir)[0]!), 'utf8')).not.toMatch(/Sample|me@example|demoValue/)
  expect(readdirSync(project)).toEqual([])
})

it('binds approval to the report, private queue revision and trusted destination', () => {
  store.setMode('defer')
  const { id } = store.add(input)
  const first = store.review(id)
  const other = open().add({ ...input, kind: 'workaround' })
  expect(() => store.claim(id, first.revision)).toThrow()
  const current = store.review(id)
  expect(() => store.claim(other.id, current.revision)).toThrow()
  destination += '/changed'
  expect(() => store.claim(id, current.revision)).toThrow(/destination/)
  destination = current.destination
  store.claim(id, current.revision)
  expect(() => open().claim(id, current.revision)).toThrow()
  expect(() => open().claim(id, store.review(id).revision)).toThrow()
  store.setMode('off')
  expect(() => open().review(other.id)).toThrow(/off/)
  store.discard(other.id)
  expect(store.list()).toHaveLength(1)
})

it('rejects control characters, unsafe markup, paths, extra fields and privileged content', () => {
  for (const body of ['\x1b[31mhidden', 'private\u202e.txt', 'https://example.test', 'privileged memo',
    'C:\\private\\log', '/home/demo/file', '[secret](link)', '@team', '-----BEGIN PRIVATE KEY-----'])
    expect(() => prepareFeedback({ ...input, body })).toThrow()
  expect(() => prepareFeedback(Object.assign({ token: 'hidden' }, input))).toThrow()
})
