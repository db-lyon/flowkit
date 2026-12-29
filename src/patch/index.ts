import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { lstat, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { z } from 'zod'

export type Excerpt = { path: string; originalBlob: string; firstLine: number; lastLine: number; text: string }

export type SourcePolicy = {
  allowPath: (path: string) => boolean
  allowContent: (path: string, text: string) => boolean
  maxFiles: number
  maxBytes: number
}
export type PatchPolicy = SourcePolicy & { maxChangedLines: number }

const sha = z.string().regex(/^[a-f0-9]{40}$/)
const file = z.string().max(512).regex(/^[\w./-]+$/).refine(path =>
  path.split('/').every(part => /^[\w-][\w.-]*$/.test(part) && !part.endsWith('.')
    && !/^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(part)))
const line = z.int().positive()
const location = z.strictObject({ path: file, line: line.optional() })
const proposal = z.strictObject({
  head: sha,
  edits: z.array(z.strictObject({
    path: file, originalBlob: sha, firstLine: line, lastLine: line, replacement: z.string(),
  })).min(1),
})

function requireValid(ok: unknown): asserts ok {
  if (!ok) throw new Error('Source or edits failed the patch policy.')
}

function blob(text: string) {
  return createHash('sha1').update('blob ' + Buffer.byteLength(text) + '\0').update(text).digest('hex')
}

// Keep physical terminators so a final line without a newline survives a round trip.
function lines(text: string) {
  return text.match(/[^\n]*\n|[^\n]+$/g) ?? []
}

function validateText(text: string, path: string, policy: SourcePolicy) {
  requireValid(text.trim() && Buffer.byteLength(text) <= policy.maxBytes && Buffer.from(text).toString() === text
    && !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]|\r(?!\n)|[\u202a-\u202e\u2066-\u2069]/.test(text)
    && !(text.includes('\r\n') && /(?<!\r)\n/.test(text)))
  requireValid(policy.allowContent(path, text))
}

const execute = promisify(execFile)

export async function assertHead(source: string, head: string): Promise<void> {
  const dir = resolve(source, '.git')
  async function read(name: string, limit = 1024) {
    const path = join(dir, name)
    const stat = await lstat(path)
    requireValid(stat.isFile() && stat.size <= limit)
    return (await readFile(path, 'utf8')).trimEnd()
  }
  try {
    requireValid(sha.safeParse(head).success && (await lstat(dir)).isDirectory())
    const ref = await read('HEAD')
    if (ref === head) return
    requireValid(/^ref: refs\/heads\/[\w./-]+$/.test(ref) && !ref.includes('..'))
    const name = ref.slice(5)
    try {
      requireValid(await read(name) === head)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      requireValid((await read('packed-refs', 2 * 1024 * 1024)).split(/\r?\n/).includes(head + ' ' + name))
    }
  } catch {
    throw new Error('Check out the selected commit.')
  }
}

/** Use only the checkout's object database. Keep its config, refs, hooks and index out of Git discovery. */
async function readSources(source: string, head: string, policy: SourcePolicy, select: string[] | string) {
  await assertHead(source, head)
  const paths = Array.isArray(select) ? select : [select]
  const { maxBytes, maxFiles } = policy
  requireValid(Number.isSafeInteger(maxBytes) && maxBytes > 0 && Number.isSafeInteger(maxFiles))
  requireValid(paths.length && paths.length <= maxFiles && paths.every(path => file.safeParse(path).success))
  const objects = resolve(source, '.git', 'objects')
  const dir = await mkdtemp(join(tmpdir(), 'nimba-objects-'))
  try {
    requireValid((await lstat(objects)).isDirectory())
    await mkdir(join(dir, 'refs'))
    await writeFile(join(dir, 'HEAD'), head + '\n')
    const git = async (...args: string[]) => (await execute('git', args, {
      cwd: dir, encoding: 'buffer', maxBuffer: Math.max(maxBytes, maxFiles * 600), timeout: 5000, windowsHide: true,
      env: {
        PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, GIT_DIR: dir, GIT_OBJECT_DIRECTORY: objects,
        GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: join(dir, 'empty'), GIT_NO_REPLACE_OBJECTS: '1',
        GIT_NO_LAZY_FETCH: '1', GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0',
      },
    })).stdout
    requireValid((await git('cat-file', '-t', head)).toString().trim() === 'commit')
    const entries = (await git('ls-tree', '-rzl', head, '--', ...paths)).toString().split('\0').slice(0, -1)
    requireValid(entries.length && entries.length <= maxFiles && (!Array.isArray(select) || entries.length === paths.length))
    const files = new Map<string, string>()
    const seen = new Set<string>()
    let total = 0
    for (const entry of entries) {
      const match = /^100644 blob ([a-f0-9]{40}) +(\d+)\t(.+)$/.exec(entry)
      requireValid(match)
      const originalBlob = match[1]!
      const path = match[3]!
      total += Number(match[2])
      requireValid(total <= maxBytes && !seen.has(path.toLowerCase()))
      seen.add(path.toLowerCase())
      requireValid(Array.isArray(select) ? paths.includes(path) : path.startsWith(select + '/'))
      requireValid(file.safeParse(path).success && policy.allowPath(path))
      const bytes = await git('cat-file', 'blob', originalBlob)
      const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
      requireValid(bytes.length === Number(match[2]) && blob(text) === originalBlob)
      validateText(text, path, policy)
      files.set(path, text)
    }
    return files
  } catch {
    throw new Error('Could not read approved source at the selected commit.')
  } finally {
    await rm(dir, { force: true, recursive: true })
  }
}

/** Read the directory only if every file passes policy. */
export function readTree(source: string, head: string, directory: string, policy: SourcePolicy): Promise<Map<string, string>> {
  return readSources(source, head, policy, directory)
}

export async function readExcerpts(source: string, head: string, locations: { path: string; line?: number }[], policy: PatchPolicy): Promise<Excerpt[]> {
  const parsed = z.array(location).min(1).safeParse(locations)
  requireValid(parsed.success)
  const paths = [...new Set(parsed.data.map(item => item.path))].sort()
  requireValid(paths.every(path => policy.allowPath(path)))
  const files = await readSources(source, head, policy, paths)
  return [...files].map(([path, text]) => {
    const lastLine = lines(text).length
    requireValid(parsed.data.every(item => item.path !== path || !item.line || item.line <= lastLine))
    return { path, originalBlob: blob(text), firstLine: 1, lastLine, text }
  })
}

function render(head: string, excerpts: Excerpt[], candidate: unknown, policy: PatchPolicy) {
  const parsed = proposal.safeParse(candidate)
  requireValid(parsed.success && head === parsed.data.head && excerpts.length <= policy.maxFiles)
  const edits = parsed.data.edits
  requireValid(edits.length <= policy.maxChangedLines && new Set(excerpts.map(item => item.path.toLowerCase())).size === excerpts.length)
  requireValid(edits.reduce((sum, edit) => sum + Buffer.byteLength(edit.replacement), 0) <= policy.maxBytes)
  const files = new Map<string, string>()
  let changed = 0
  let patch = ''
  let total = 0
  for (const path of [...new Set(edits.map(edit => edit.path))].sort()) {
    const source = excerpts.find(item => item.path === path)
    requireValid(source && policy.allowPath(path) && source.firstLine === 1 && blob(source.text) === source.originalBlob)
    validateText(source.text, path, policy)
    const before = lines(source.text)
    requireValid(before.length === source.lastLine)
    const eol = source.text.includes('\r\n') ? '\r\n' : '\n'
    const after = [...before]
    const hunk = before.map(value => ' ' + value)
    let boundary = before.length + 1
    for (const edit of edits.filter(item => item.path === path).sort((a, b) => b.firstLine - a.firstLine)) {
      const { firstLine, lastLine, replacement } = edit
      requireValid(edit.originalBlob === source.originalBlob && firstLine <= lastLine && lastLine < boundary)
      boundary = firstLine
      const count = lastLine - firstLine + 1
      const added = lines(replacement.replaceAll('\r\n', '\n'))
      changed += count + added.length
      requireValid(changed <= policy.maxChangedLines)
      const removed = before.slice(firstLine - 1, lastLine)
      const newline = removed.at(-1)!.endsWith('\n')
      const inserted = added.map((value, i) => value.replace(/\n$/, '') + (i < added.length - 1 || newline ? eol : ''))
      requireValid(removed.join('') !== inserted.join(''))
      after.splice(firstLine - 1, count, ...inserted)
      hunk.splice(firstLine - 1, count, ...removed.map(value => '-' + value), ...inserted.map(value => '+' + value))
    }
    const text = after.join('')
    total += Buffer.byteLength(text)
    requireValid(total <= policy.maxBytes)
    validateText(text, path, policy)
    requireValid(text !== source.text && lines(text).length === after.length)
    files.set(path, text)
    patch += 'diff --git a/' + path + ' b/' + path + '\nindex ' + source.originalBlob + '..' + blob(text) + ' 100644\n'
      + '--- a/' + path + '\n+++ b/' + path + '\n@@ -1,' + before.length + ' +1,' + after.length + ' @@\n'
      + hunk.map(value => value.endsWith('\n') ? value : value + '\n\\ No newline at end of file\n').join('')
  }
  return { files, patch }
}

export function applyEdits(excerpts: Excerpt[], candidate: unknown, head: string, policy: PatchPolicy): Map<string, string> {
  return render(head, excerpts, candidate, policy).files
}

export function makePatch(head: string, excerpts: Excerpt[], candidate: unknown, policy: PatchPolicy): string {
  return render(head, excerpts, candidate, policy).patch
}
