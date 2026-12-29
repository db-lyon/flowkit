import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { applyEdits, assertHead, makePatch, readExcerpts, readTree, type PatchPolicy } from '../../src/patch/index.js'

const path = 'lib/greet.py'
const other = 'lib/helper.py'
const policy: PatchPolicy = {
  allowPath: path => /^lib\/\w+\.py$/.test(path),
  allowContent: (_, text) => !text.includes('generated'),
  maxFiles: 2, maxBytes: 1024, maxChangedLines: 6,
}
let repo: string

function git(...args: string[]) {
  return execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim()
}

function commit(text = 'def greet():\n    return "hi"\n') {
  writeFileSync(join(repo, path), text)
  writeFileSync(join(repo, other), 'x = 1\n')
  git('add', 'lib')
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'Fixture')
  return git('rev-parse', 'HEAD')
}

beforeEach(() => {
  repo = mkdtempSync(join(tmpdir(), 'flowkit patch '))
  mkdirSync(join(repo, 'lib'))
  git('init', '-q', '--object-format=sha1')
  git('config', 'core.autocrlf', 'false')
})
afterEach(() => rmSync(repo, { recursive: true, force: true }))

it.each(['\r\n', '\n'])('reproduces the proposed contents with git apply for %j endings', async eol => {
  const head = commit(['def greet():', '    # draft', '    return "hi"'].join(eol))
  const excerpts = await readExcerpts(repo, head, [{ path, line: 3 }, { path }, { path: other }], policy)
  expect(excerpts).toHaveLength(2)
  const originalBlob = git('rev-parse', 'HEAD:' + path)
  const candidate = { head, edits: [
    { path, originalBlob, firstLine: 1, lastLine: 1, replacement: 'def greet(name):\n    # greet a user' },
    { path, originalBlob, firstLine: 2, lastLine: 2, replacement: '' },
    { path, originalBlob, firstLine: 3, lastLine: 3, replacement: '    return "Hello " + name\n' },
  ] }
  const files = applyEdits(excerpts, candidate, head, policy)
  const patch = makePatch(head, excerpts, candidate, policy)
  expect(git('status', '--porcelain')).toBe('')
  execFileSync('git', ['apply', '--index', '-'], { cwd: repo, input: patch })
  const expected = ['def greet(name):', '    # greet a user', '    return "Hello " + name'].join(eol)
  expect(files.get(path)).toBe(expected)
  expect(readFileSync(join(repo, path), 'utf8')).toBe(expected)
})

it('checks paths, content, aggregate limits and the current revision on immutable Git objects', async () => {
  const head = commit()
  writeFileSync(join(repo, path), 'generated')
  git('pack-refs', '--all')
  const tree = await readTree(repo, head, 'lib', policy)
  expect(tree.get(path)).toContain('def greet()')
  for (const change of [{ maxBytes: 12 }, { maxFiles: 1 }, { allowPath: () => false }, { allowContent: () => false }]) {
    await expect(readTree(repo, head, 'lib', { ...policy, ...change })).rejects.toThrow()
  }
  git('update-ref', '--no-deref', 'HEAD', head)
  await assertHead(repo, head)
  await expect(assertHead(repo, '0'.repeat(40))).rejects.toThrow()
  for (const name of ['../lib/greet.py', '/lib/greet.py', 'lib\\greet.py', 'lib/../lib/greet.py', '.git/config']) {
    await expect(readExcerpts(repo, head, [{ path: name }], { ...policy, allowPath: () => true })).rejects.toThrow()
  }
})

it('validates both sides of an edit and rejects extra fields and overlapping ranges', async () => {
  const head = commit()
  const excerpts = await readExcerpts(repo, head, [{ path }], policy)
  const edit = { path, originalBlob: excerpts[0].originalBlob, firstLine: 2, lastLine: 2, replacement: '    return 42' }
  for (const change of [
    { path: other }, { firstLine: 0 }, { lastLine: 3 }, { firstLine: 2.5 }, { originalBlob: head }, { extra: true },
    { replacement: 'generated' }, { replacement: '    return "hi"' }, { replacement: 'x\n'.repeat(6) },
    { replacement: 'x'.repeat(1024) }, { replacement: 'bad\0data' }, { replacement: '\ud800' },
  ]) expect(() => makePatch(head, excerpts, { head, edits: [{ ...edit, ...change }] }, policy)).toThrow()
  for (const candidate of [{ head, edits: [] }, { head, edits: [edit, edit] }, { head: 'f'.repeat(40), edits: [edit] }]) {
    expect(() => applyEdits(excerpts, candidate, head, policy)).toThrow()
  }
})
