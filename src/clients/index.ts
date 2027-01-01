import { applyEdits, modify, parse, visit, type ParseError } from 'jsonc-parser'
import { parse as readToml, stringify } from 'smol-toml'
import { isDeepStrictEqual } from 'node:util'

export const projectClients = {
  codex: { label: 'Codex', path: '.codex/config.toml', key: 'mcp_servers' },
  claude: { label: 'Claude Code', path: '.mcp.json', key: 'mcpServers' },
  cursor: { label: 'Cursor', path: '.cursor/mcp.json', key: 'mcpServers' },
  vscode: { label: 'VS Code', path: '.vscode/mcp.json', key: 'servers' },
} as const

export type ClientId = keyof typeof projectClients
export type Registration = { name: string; command: string; args: string[] }
type Config = Record<string, unknown>
const record = (v: unknown): v is Config => !!v && typeof v === 'object' && !Array.isArray(v)

function decode(client: ClientId, text: string) {
  const errors: ParseError[] = []
  const keys: Set<string>[] = []
  let duplicate = false
  if (client !== 'codex') visit(text, {
    onObjectBegin: () => { keys.push(new Set()) },
    onObjectProperty(name) {
      const names = keys.at(-1)!
      if (names.has(name)) duplicate = true
      names.add(name)
    },
    onObjectEnd: () => { keys.pop() },
  })
  const result: unknown = client === 'codex' ? readToml(text) : parse(text, errors, { allowTrailingComma: true })
  if (!record(result) || errors.length || duplicate) throw new Error('Check client configuration.')
  return result
}

/** Inspect a project's stdio registration without executing or echoing any configured command. */
export function inspectClient(client: ClientId, text: string | null, server: Registration) {
  const { key, path } = projectClients[client]
  const source = text ?? (client === 'codex' ? '' : '{}')
  const config = decode(client, source)
  const raw = Object.hasOwn(config, key) ? config[key] : {}
  if (!record(raw)) throw new Error('Check ' + path)
  const entries = raw
  const { name, command, args } = server
  if (!/^[a-zA-Z0-9_-]+$/.test(name)) throw new Error('Invalid server name.')
  const standard = { command, args, ...(client === 'vscode' && { type: 'stdio' }) }
  const managed = { ...standard, args: [...args, '--client', client] }
  const aliases = Object.keys(entries).filter(k => k !== name)
  const duplicate = aliases.some(k => {
    const value = entries[k]
    return record(value) && value.command === command && Array.isArray(value.args) && value.args[0] === args[0]
  })
  const rawEntry = entries[name]
  const entry = record(rawEntry) ? { ...rawEntry } : rawEntry
  const state = duplicate ? 'duplicate' : !Object.hasOwn(entries, name) ? 'absent'
    : isDeepStrictEqual(entry, managed) ? 'managed'
    : isDeepStrictEqual(entry, standard) ? 'existing' : 'conflict'

  function change(remove: boolean): string | null {
    if (remove ? state !== 'managed' : state !== 'absent') return text
    const eol = source.includes('\r\n') ? '\r\n' : '\n'
    const block = stringify({ [key]: { [name]: managed } }).trimEnd().replaceAll('\n', eol) + eol
    if (client === 'codex') {
      if (remove) {
        const at = source.indexOf(block)
        if (at < 0 || at !== source.lastIndexOf(block)) throw new Error('Client configuration changed. Review ' + path)
        const next = source.slice(0, at) + source.slice(at + block.length)
        const remaining = { ...entries }
        delete remaining[name]
        const actual = decode(client, next)
        const expected = { ...config, [key]: remaining }
        if (!Object.hasOwn(actual, key) && !Object.keys(remaining).length) delete expected[key]
        if (JSON.stringify(actual) !== JSON.stringify(expected)) throw new Error('Client configuration changed. Review ' + path)
        return next || null
      }
      const next = source + (source && !source.endsWith('\n') ? eol : '') + block
      if (inspectClient(client, next, server).state !== 'managed') throw new Error('Check ' + path)
      return next
    }
    const generated = JSON.stringify({ [key]: { [name]: managed } }, null, 2) + '\n'
    if (text === null) return generated
    if (remove && source === generated) return null
    const next = applyEdits(source, modify(source, [key, name], remove ? undefined : managed, {
      formattingOptions: { tabSize: 2, insertSpaces: true, eol },
    }))
    const actual = decode(client, next)
    const expected = { ...entries, [name]: managed } as Config
    if (remove) delete expected[name]
    if (!isDeepStrictEqual(actual, { ...config, [key]: expected })) throw new Error('Check ' + path)
    return next
  }
  return { state, aliases, change }
}
