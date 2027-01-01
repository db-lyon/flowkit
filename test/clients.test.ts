import { describe, expect, it } from 'vitest'
import { inspectClient, type ClientId } from '../src/clients/index.js'

const server = { name: 'test', command: 'demo', args: ['mcp'] }

describe('project MCP configuration', () => {
  for (const kind of ['codex','claude','cursor','vscode'] as ClientId[]) {
    const inspect = (input: string | null) => inspectClient(kind,input,server)
    it('round trips managed ' + kind + ' entries without claiming existing ones', () => {
      const created = inspect(null).change(false)
      expect(inspect(created).state).toBe('managed')
      expect(inspect(created).change(false)).toBe(created)
      expect(inspect(created).change(true)).toBeNull()
      const original = kind === 'codex' ? '# keep\n[a]\nfoo="bar"\n' : '{\n  // keep\n  "a":{"foo":"bar"},\n}'
      const updated = inspect(original).change(false)!
      expect(updated).toContain('keep')
      expect(inspect(updated).change(true)).toContain('bar')
      const edited = updated.replace('demo', 'alternate')
      expect(inspect(edited).state).toBe('conflict')
      expect(inspect(edited).change(true)).toBe(edited)
    })
  }
  it('detects aliases, duplicate keys and malformed object shapes', () => {
    expect(inspectClient('cursor','{"mcpServers":{"other":{"command":"demo","args":["mcp"]}}}',server).state).toBe('duplicate')
    for (const raw of ['[]','{"mcpServers":5}', '{"a":1,"a":2}', '{?..}'])
      expect(()=>inspectClient('claude',raw,server)).toThrow()
  })
})
