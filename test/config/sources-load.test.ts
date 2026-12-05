import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { loadSources, loadSourcesWith, MAX_SOURCE_DEPTH } from '../../src/config/sources.js';
import { defaultSpawn, type SpawnFn } from '../../src/config/sources-fetch.js';
import { EngineConfigSchema } from '../../src/config/schema.js';
import type { LoadedSource, SourceProfile } from '../../src/config/sources-types.js';
import type { Logger } from '../../src/logger.js';

const M = 'pipeline.yml';

let tmp: string;
beforeEach(() => {
  // Inside the project root: vitest will not import modules from os.tmpdir().
  const root = path.resolve('node_modules', '.cache');
  fs.mkdirSync(root, { recursive: true });
  tmp = fs.mkdtempSync(path.join(root, 'flowkit-sources-load-'));
});
afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

function write(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
}

/** A git repo with `files`, committed and tagged `v1`. Returns its file URL. */
function makeRepo(dir: string, files: Record<string, string>): string {
  for (const [rel, text] of Object.entries(files)) write(path.join(dir, rel), text);
  git(dir, 'init', '-q');
  git(dir, 'add', '.');
  git(dir, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'init');
  git(dir, 'tag', 'v1');
  return pathToFileURL(dir).href;
}

function config(raw: unknown) {
  return EngineConfigSchema.parse(raw);
}

function readLock(): Record<string, { commit: string }> {
  return JSON.parse(fs.readFileSync(path.join(tmp, 'flowkit-sources.lock'), 'utf8')).sources;
}

const REWRITE_YML = `
tasks:
  greet:
    class_path: tasks.Greet
    options:
      file: \${path.data/in.txt}
      dotted: \${path.cfg.v2.yml}
      hostfile: \${path.host:notes.txt}
      hostroot: \${path.host}
      nested: \${path.util:x.txt}
      env: \${env.HOME}
  old:
    class_path: shell
    deprecated: true
    replaced_by: greet
flows:
  hello:
    replaced_by: hello2
    steps:
      1:
        task: greet
      2:
        task: util:deploy
        options:
          said: \${steps.greet.message}
          first: \${steps.1.message}
          whole: \${steps.3}
          other: \${steps.util:deploy.x}
        when: \${steps.greet.ok}
      3:
        flow: inner
        options:
          greet:
            who: x
      4:
        task: None
    on_failure:
      - task: greet
agents:
  helper:
    tools:
      - task: greet
      - flow: hello
      - agent: other
        name: other_agent
`;

describe('identity rewrite', () => {
  it('prefixes every name inside a source, always', async () => {
    write(path.join(tmp, 'lib', M), REWRITE_YML);
    const { config: c } = await loadSources(config({ sources: { lib: { path: 'lib' } } }), {
      configDir: tmp,
      filename: M,
    });

    expect(Object.keys(c.tasks)).toEqual(['lib:greet', 'lib:old']);
    expect(c.tasks['lib:greet']!.class_path).toBe('lib:tasks.Greet');
    expect(c.tasks['lib:greet']!.options).toEqual({
      file: '${path.lib:data/in.txt}',
      dotted: '${path.lib:cfg.v2.yml}',
      hostfile: '${path.host:notes.txt}',
      hostroot: '${path.host}',
      nested: '${path.lib:util:x.txt}',
      env: '${env.HOME}',
    });
    expect(c.tasks['lib:old']).toMatchObject({ class_path: 'lib:shell', replaced_by: 'lib:greet' });

    const flow = c.flows['lib:hello']!;
    expect(flow.replaced_by).toBe('lib:hello2');
    expect(flow.steps['1']!.task).toBe('lib:greet');
    expect(flow.steps['2']!.task).toBe('lib:util:deploy');
    expect(flow.steps['2']!.options).toEqual({
      said: '${steps.lib:greet.message}',
      first: '${steps.1.message}',
      whole: '${steps.3}',
      other: '${steps.lib:util:deploy.x}',
    });
    expect(flow.steps['2']!.when).toBe('${steps.lib:greet.ok}');
    expect(flow.steps['3']).toMatchObject({ flow: 'lib:inner', options: { 'lib:greet': { who: 'x' } } });
    expect(flow.steps['4']!.task).toBe('None');
    expect(flow.on_failure![0]!.task).toBe('lib:greet');

    expect(c.agents['lib:helper']!.tools).toEqual([
      { task: 'lib:greet' },
      { flow: 'lib:hello' },
      { agent: 'lib:other', name: 'other_agent' },
    ]);
  });
});

describe('nesting', () => {
  it('loads nested sources as chained names, rewritten with the full chain', async () => {
    write(path.join(tmp, 'lib', M), 'sources:\n  util:\n    path: util\ntasks:\n  a:\n    class_path: tasks.A\n');
    write(
      path.join(tmp, 'lib', 'util', M),
      'tasks:\n  deploy:\n    class_path: tasks.Deploy\nflows:\n  ship:\n    steps:\n      1:\n        task: deploy\n',
    );
    const loaded = await loadSources(config({ sources: { lib: { path: 'lib' } } }), { configDir: tmp, filename: M });

    expect(Object.keys(loaded.sources)).toEqual(['lib', 'lib:util']);
    expect(loaded.sources['lib:util']).toMatchObject({
      chain: ['lib', 'util'],
      root: path.join(tmp, 'lib', 'util'),
      boundary: path.join(tmp, 'lib', 'util'),
    });
    expect(loaded.config.tasks['lib:util:deploy']!.class_path).toBe('lib:util:tasks.Deploy');
    expect(loaded.config.flows['lib:util:ship']!.steps['1']!.task).toBe('lib:util:deploy');
    expect(loaded.config.tasks['lib:a']).toBeDefined();
  });

  describe('a source overriding its nested source', () => {
    beforeEach(() => {
      write(path.join(tmp, 'lib', 'util', M), 'tasks:\n  deploy:\n    class_path: tasks.Deploy\n    options:\n      env: dev\n      region: eu\n');
    });
    const libYml = (entries: string) => write(path.join(tmp, 'lib', M), `sources:\n  util:\n    path: util\n${entries}`);
    const load = (tasks: Record<string, unknown> = {}) =>
      loadSources(config({ sources: { lib: { path: 'lib' } }, tasks }), { configDir: tmp, filename: M });

    it('deep-merges over the nested entry in the parent scope, under the host override', async () => {
      libYml('tasks:\n  util:deploy:\n    options:\n      env: prod\n      out: ${path.out}\n');
      const loaded = await load();
      expect(loaded.config.tasks['lib:util:deploy']).toEqual({
        class_path: 'lib:util:tasks.Deploy',
        options: { env: 'prod', region: 'eu', out: '${path.lib:out}' },
      });
      expect(Object.keys(loaded.config.tasks)).toEqual(['lib:util:deploy']);

      const hosted = await load({ 'lib:util:deploy': { options: { env: 'host' } } });
      expect(hosted.config.tasks['lib:util:deploy']!.options).toMatchObject({ env: 'host', region: 'eu' });
    });

    it('errors when the nested source lacks the name, listing the closest names', async () => {
      libYml('tasks:\n  util:deplyo:\n    options: {}\n');
      await expect(load()).rejects.toThrow(
        'Source "lib:util" (path util): source "lib" overrides task "lib:util:deplyo", but the source defines no task "deplyo". Closest: lib:util:deploy',
      );
    });

    it('may not override an agent', async () => {
      libYml('agents:\n  util:helper: {}\n');
      await expect(load()).rejects.toThrow(/source "lib" cannot override agent "lib:util:helper"/);
    });
  });

  it('rejects a nested path outside its parent source', async () => {
    write(path.join(tmp, 'lib', M), 'sources:\n  sib:\n    path: ../sib\n');
    write(path.join(tmp, 'sib', M), '{}\n');
    await expect(
      loadSources(config({ sources: { lib: { path: 'lib' } } }), { configDir: tmp, filename: M }),
    ).rejects.toThrow(/Source "lib:sib" \(path \.\.\/sib\): path \.\.\/sib is outside its parent source/);
  });

  it('errors on a cycle, naming the chain', async () => {
    write(path.join(tmp, 'lib', M), 'sources:\n  self:\n    path: .\n');
    await expect(
      loadSources(config({ sources: { lib: { path: 'lib' } } }), { configDir: tmp, filename: M }),
    ).rejects.toThrow('Source "lib:self" (path .): sources form a cycle: lib → lib:self');
  });

  it('errors on a cycle between git repos', async () => {
    const a = path.join(tmp, 'a');
    const b = path.join(tmp, 'b');
    const aUrl = pathToFileURL(a).href;
    makeRepo(b, { [M]: `sources:\n  a:\n    git: ${aUrl}\n` });
    makeRepo(a, { [M]: `sources:\n  b:\n    git: ${pathToFileURL(b).href}\n    tag: v1\n` });
    await expect(
      loadSources(config({ sources: { a: { git: aUrl, tag: 'v1' } } }), { configDir: tmp, filename: M }),
    ).rejects.toThrow(/Source "a:b:a" \(.*\): sources form a cycle: a → a:b → a:b:a/);
  }, 30_000);

  it(`allows ${MAX_SOURCE_DEPTH} levels and rejects deeper`, async () => {
    const nest = (levels: number) => {
      const base = path.join(tmp, `d${levels}`);
      let dir = base;
      for (let i = 1; i <= levels; i++) {
        write(path.join(dir, M), i < levels ? 'sources:\n  n:\n    path: n\n' : 'tasks:\n  leaf:\n    class_path: x\n');
        dir = path.join(dir, 'n');
      }
      return config({ sources: { n: { path: `d${levels}` } } });
    };
    const ok = await loadSources(nest(MAX_SOURCE_DEPTH), { configDir: tmp, filename: M });
    expect(ok.config.tasks[`${Array(MAX_SOURCE_DEPTH).fill('n').join(':')}:leaf`]).toBeDefined();

    await expect(loadSources(nest(MAX_SOURCE_DEPTH + 1), { configDir: tmp, filename: M })).rejects.toThrow(
      `sources nest deeper than 8: ${Array(9).fill('n').join(' → ')}`,
    );
  });

  it('fetches the same repo at the same commit once', async () => {
    const url = makeRepo(path.join(tmp, 'repo'), { [M]: 'tasks:\n  t:\n    class_path: x\n' });
    let fetches = 0;
    let lsRemotes = 0;
    const spawn: SpawnFn = (cmd, args, opts) => {
      if (args.includes('fetch')) fetches++;
      if (args.includes('ls-remote')) lsRemotes++;
      return defaultSpawn(cmd, args, opts);
    };
    const loaded = await loadSourcesWith(
      config({ sources: { one: { git: url, tag: 'v1' }, two: { git: url, tag: 'v1' } } }),
      { configDir: tmp, filename: M },
      { spawn },
    );
    expect(fetches).toBe(1);
    expect(lsRemotes).toBe(1);
    expect(loaded.sources.one!.boundary).toBe(loaded.sources.two!.boundary);
    expect(loaded.config.tasks['one:t']).toBeDefined();
    expect(loaded.config.tasks['two:t']).toBeDefined();
    expect(Object.keys(readLock())).toEqual(['one', 'two']);
  });

  it('locks nested git sources under their chain', async () => {
    const url = makeRepo(path.join(tmp, 'repo'), { [M]: '{}\n' });
    write(path.join(tmp, 'lib', M), `sources:\n  dep:\n    git: ${url}\n    tag: v1\n`);
    await loadSources(config({ sources: { lib: { path: 'lib' } } }), { configDir: tmp, filename: M });
    expect(Object.keys(readLock())).toEqual(['lib:dep']);
  });
});

describe('local sources', () => {
  it('replace a committed source, warn, and leave its lockfile entry alone', async () => {
    const url = makeRepo(path.join(tmp, 'repo'), { [M]: 'tasks:\n  t:\n    class_path: remote\n' });
    write(path.join(tmp, 'checkout', M), 'tasks:\n  t:\n    class_path: local\n');
    const committed = config({ sources: { shared: { git: url, tag: 'v1' } } });
    await loadSources(committed, { configDir: tmp, filename: M });
    const before = fs.readFileSync(path.join(tmp, 'flowkit-sources.lock'), 'utf8');

    const warn = vi.fn();
    const logger = { warn, info() {}, debug() {}, error() {}, child: () => logger } as Logger;
    const loaded = await loadSources(committed, {
      configDir: tmp,
      filename: M,
      localSources: { shared: { path: 'checkout' } },
      logger,
    });

    const text = 'shared: using local path checkout instead of locked v1';
    expect(loaded.warnings).toEqual([text]);
    expect(warn).toHaveBeenCalledWith(text);
    expect(loaded.config.tasks['shared:t']!.class_path).toBe('shared:local');
    expect(loaded.sources.shared!.origin).toEqual({ kind: 'local', path: 'checkout' });
    expect(fs.readFileSync(path.join(tmp, 'flowkit-sources.lock'), 'utf8')).toBe(before);
  });

  it('names the locked commit when there is no tag', async () => {
    const repo = path.join(tmp, 'repo');
    const url = makeRepo(repo, { [M]: '{}\n' });
    const sha = git(repo, 'rev-parse', 'HEAD');
    write(path.join(tmp, 'checkout', M), '{}\n');
    const committed = config({ sources: { shared: { git: url } } });
    await loadSources(committed, { configDir: tmp, filename: M });
    const loaded = await loadSources(committed, {
      configDir: tmp,
      filename: M,
      localSources: { shared: { path: 'checkout' } },
    });
    expect(loaded.warnings).toEqual([`shared: using local path checkout instead of locked ${sha}`]);
  });

  it('never write nested git sources to the lockfile', async () => {
    const url = makeRepo(path.join(tmp, 'repo'), { [M]: '{}\n' });
    write(path.join(tmp, 'checkout', M), `sources:\n  dep:\n    git: ${url}\n    tag: v1\n`);
    const loaded = await loadSources(config({}), {
      configDir: tmp,
      filename: M,
      localSources: { mine: { path: 'checkout' } },
    });
    expect(loaded.sources['mine:dep']).toBeDefined();
    expect(fs.existsSync(path.join(tmp, 'flowkit-sources.lock'))).toBe(false);
  });

  it('only take path sources with valid names', async () => {
    const opts = (localSources: Record<string, unknown>) => ({
      configDir: tmp,
      filename: M,
      localSources: localSources as Record<string, { path: string }>,
    });
    await expect(loadSources(config({}), opts({ x: { git: 'u' } }))).rejects.toThrow(/must be a path source/);
    await expect(loadSources(config({}), opts({ host: { path: 'a' } }))).rejects.toThrow(/invalid source name "host".*reserved/);
    await expect(loadSources(config({}), opts({ 'a:b': { path: 'a' } }))).rejects.toThrow(/invalid source name "a:b"/);
  });
});

describe('host sources', () => {
  it('load without a lockfile entry; their nested git sources are locked under their name', async () => {
    const url = makeRepo(path.join(tmp, 'repo'), { [M]: 'tasks:\n  gen:\n    class_path: tasks.Gen\n' });
    write(path.join(tmp, 'pkg', 'ue-mcp.plugin.yml'), `sources:\n  lib:\n    git: ${url}\n    tag: v1\ntasks:\n  go:\n    class_path: tasks.Go\n`);
    const loaded = await loadSources(config({}), {
      configDir: tmp,
      filename: M,
      hostSources: { tripo: { path: path.join(tmp, 'pkg'), manifest: 'ue-mcp.plugin.yml' } },
    });
    expect(loaded.sources.tripo!.origin).toEqual({ kind: 'host', path: path.join(tmp, 'pkg') });
    expect(loaded.config.tasks['tripo:go']!.class_path).toBe('tripo:tasks.Go');
    expect(loaded.config.tasks['tripo:lib:gen']!.class_path).toBe('tripo:lib:tasks.Gen');
    expect(Object.keys(readLock())).toEqual(['tripo:lib']);
  });

  it('may not share a name with a sources: entry', async () => {
    write(path.join(tmp, 'a', M), '{}\n');
    await expect(
      loadSources(config({ sources: { a: { path: 'a' } } }), {
        configDir: tmp,
        filename: M,
        hostSources: { a: { path: 'a' } },
      }),
    ).rejects.toThrow('Host source "a" has the same name as an entry under sources:');
  });

  it('are replaced by a local source of the same name, with a warning', async () => {
    write(path.join(tmp, 'pkg', M), 'tasks:\n  t:\n    class_path: pkg\n');
    write(path.join(tmp, 'checkout', M), 'tasks:\n  t:\n    class_path: local\n');
    const loaded = await loadSources(config({}), {
      configDir: tmp,
      filename: M,
      hostSources: { tripo: { path: 'pkg' } },
      localSources: { tripo: { path: 'checkout' } },
    });
    expect(loaded.warnings).toEqual(['tripo: using local path checkout instead of host source pkg']);
    expect(loaded.config.tasks['tripo:t']!.class_path).toBe('tripo:local');
    expect(loaded.sources.tripo!.origin).toEqual({ kind: 'local', path: 'checkout' });
  });

  it('keep their nested lockfile entries while a local source replaces them', async () => {
    const url = makeRepo(path.join(tmp, 'repo'), { [M]: '{}\n' });
    write(path.join(tmp, 'pkg', M), `sources:\n  lib:\n    git: ${url}\n    tag: v1\n`);
    write(path.join(tmp, 'checkout', M), '{}\n');
    await loadSources(config({}), { configDir: tmp, filename: M, hostSources: { tripo: { path: 'pkg' } } });
    expect(Object.keys(readLock())).toEqual(['tripo:lib']);

    await loadSources(config({}), {
      configDir: tmp,
      filename: M,
      hostSources: { tripo: { path: 'pkg' } },
      localSources: { tripo: { path: 'checkout' } },
    });
    expect(Object.keys(readLock())).toEqual(['tripo:lib']);
  });

  it('validate names', async () => {
    await expect(
      loadSources(config({}), { configDir: tmp, filename: M, hostSources: { host: { path: 'a' } } }),
    ).rejects.toThrow(/hostSources: invalid source name "host"/);
  });
});

describe('profile', () => {
  it('runs section handlers, warns about unhandled keys and calls onSourceReady once per source', async () => {
    write(path.join(tmp, 'lib', 'ue.yml'), 'skills_dir: skills\ninject:\n  probe: { task: inspect }\nplugins: []\n');
    write(path.join(tmp, 'lib', 'skills', 'a.md'), '# a\n');
    const ready: string[] = [];
    let seen: unknown;
    const profile: SourceProfile = {
      manifest: 'ue.yml',
      sections: {
        skills_dir: () => ({ entries: {} }),
        inject: (entries, source) => {
          seen = entries;
          const file = source.file('skills/a.md');
          return {
            entries: { [`${source.name}:probe`]: { file } },
            aliases: { 'level.probe': `${source.name}:inspect` },
            warnings: ['dropped one'],
          };
        },
      },
      onSourceReady: (s) => void ready.push(s.name),
    };
    const loaded = await loadSources(config({ sources: { lib: { path: 'lib' } } }), { configDir: tmp, profile });

    expect(seen).toEqual({ probe: { task: 'inspect' } });
    expect(loaded.sections.inject).toEqual({ 'lib:probe': { file: path.join(tmp, 'lib', 'skills', 'a.md') } });
    expect(loaded.aliases).toEqual({ 'level.probe': 'lib:inspect' });
    expect(loaded.warnings).toEqual(['lib: dropped one', 'lib: ignoring manifest key "plugins" (no handler)']);
    expect(ready).toEqual(['lib']);
  });

  it('uses profile.parse and names the source when it throws', async () => {
    write(path.join(tmp, 'lib', M), 'tasks:\n  a: {}\n');
    const parse = vi.fn((raw: unknown) => ({ config: raw as Record<string, unknown>, warnings: ['salvaged'] }));
    const loaded = await loadSources(config({ sources: { lib: { path: 'lib' } } }), {
      configDir: tmp,
      filename: M,
      profile: { parse },
    });
    expect(parse).toHaveBeenCalledOnce();
    expect(loaded.warnings).toEqual(['lib: salvaged']);

    await expect(
      loadSources(config({ sources: { lib: { path: 'lib' } } }), {
        configDir: tmp,
        filename: M,
        profile: {
          parse: () => {
            throw new Error('bad unit');
          },
        },
      }),
    ).rejects.toThrow('Source "lib" (path lib): bad unit');
  });

  it('fails an invalid manifest with the default parser, naming the source', async () => {
    write(path.join(tmp, 'lib', M), 'tasks:\n  a:\n    class_path: 3\n');
    await expect(
      loadSources(config({ sources: { lib: { path: 'lib' } } }), { configDir: tmp, filename: M }),
    ).rejects.toThrow(/Source "lib" \(path lib\): invalid manifest .*\n {2}- tasks\.a\.class_path/);
  });

  it('errors when no manifest name is known', async () => {
    fs.mkdirSync(path.join(tmp, 'lib'));
    await expect(loadSources(config({ sources: { lib: { path: 'lib' } } }), { configDir: tmp })).rejects.toThrow(
      /Source "lib" \(path lib\): no manifest name/,
    );
  });

  it('a source manifest key overrides the default name and sets the root', async () => {
    write(path.join(tmp, 'lib', 'tools', 'ci', 'flow.yml'), 'tasks:\n  a:\n    class_path: x\n');
    const loaded = await loadSources(
      config({ sources: { lib: { path: 'lib', manifest: 'tools/ci/flow.yml' } } }),
      { configDir: tmp, filename: M },
    );
    expect(loaded.sources.lib).toMatchObject({
      root: path.join(tmp, 'lib', 'tools', 'ci'),
      boundary: path.join(tmp, 'lib'),
    });
  });
});

describe('boundary', () => {
  async function loadLib(): Promise<LoadedSource> {
    write(path.join(tmp, 'lib', M), '{}\n');
    const loaded = await loadSources(config({ sources: { lib: { path: 'lib' } } }), { configDir: tmp, filename: M });
    return loaded.sources.lib!;
  }

  it('source.file resolves under the root and rejects .. escapes', async () => {
    const lib = await loadLib();
    expect(lib.file('scripts/a.sh')).toBe(path.join(tmp, 'lib', 'scripts', 'a.sh'));
    expect(() => lib.file('../secret.txt')).toThrow(/Source "lib" \(path lib\): "\.\.\/secret\.txt" resolves outside the source/);
  });

  it('source.file rejects a symlink that leads outside', async () => {
    write(path.join(tmp, 'outside', 'secret.txt'), 'x');
    const lib = await loadLib();
    fs.symlinkSync(path.join(tmp, 'outside'), path.join(tmp, 'lib', 'link'), 'junction');
    expect(() => lib.file('link/secret.txt')).toThrow(/resolves outside the source/);
  });

  it('rejects a manifest outside the source', async () => {
    write(path.join(tmp, 'lib', M), '{}\n');
    write(path.join(tmp, 'other.yml'), '{}\n');
    await expect(
      loadSources(config({ sources: { lib: { path: 'lib', manifest: '../other.yml' } } }), { configDir: tmp }),
    ).rejects.toThrow(/manifest \.\.\/other\.yml is outside the source/);
  });
});

describe('overrides', () => {
  beforeEach(() => {
    write(
      path.join(tmp, 'studio', M),
      'sources:\n  lib:\n    path: lib\ntasks:\n  bake:\n    class_path: tasks.Bake\n    options:\n      quality: low\n      out: ${path.out}\n  build:\n    class_path: x\n',
    );
    write(path.join(tmp, 'studio', 'lib', M), 'tasks:\n  deploy:\n    class_path: tasks.Deploy\n');
  });

  it('deep-merge a host entry over the source task, keeping host values in host scope', async () => {
    const loaded = await loadSources(
      config({
        sources: { studio: { path: 'studio' } },
        tasks: {
          'studio:bake': { options: { quality: 'high', log: '${path.logs/bake.txt}', lib: '${path.studio:x}' } },
          'studio:lib:deploy': { options: { env: 'prod' } },
          'build:prod': { class_path: 'host.Build' },
        },
      }),
      { configDir: tmp, filename: M },
    );
    expect(loaded.config.tasks['studio:bake']).toEqual({
      class_path: 'studio:tasks.Bake',
      options: {
        quality: 'high',
        out: '${path.studio:out}',
        log: '${path.host:logs/bake.txt}',
        lib: '${path.studio:x}',
      },
    });
    expect(loaded.config.tasks['studio:lib:deploy']!.options).toEqual({ env: 'prod' });
    // `build` is not a declared source, so `build:prod` is a plain name.
    expect(loaded.config.tasks['build:prod']).toEqual({ class_path: 'host.Build', options: {} });
  });

  it('are not allowed for agents', async () => {
    await expect(
      loadSources(config({ sources: { studio: { path: 'studio' } }, agents: { 'studio:helper': {} } }), {
        configDir: tmp,
        filename: M,
      }),
    ).rejects.toThrow(/cannot override agent "studio:helper"/);
  });

  it('error when the source lacks the name, listing the closest names', async () => {
    const run = (tasks: Record<string, unknown>) =>
      loadSources(config({ sources: { studio: { path: 'studio' } }, tasks }), { configDir: tmp, filename: M });
    await expect(run({ 'studio:bkae': { options: {} } })).rejects.toThrow(
      'Source "studio" (path studio): the host config overrides task "studio:bkae", but the source defines no task "bkae". Closest: studio:bake, studio:build',
    );
    await expect(run({ 'studio:lib:deplyo': {} })).rejects.toThrow(
      /Source "studio:lib" \(path lib\): .* defines no task "deplyo"\. Closest: studio:lib:deploy/,
    );
  });
});

describe('aliases', () => {
  const aliasProfile = (aliases: Record<string, Record<string, string>>, extra: Partial<SourceProfile> = {}) => {
    const profile: SourceProfile = {
      ...extra,
      sections: {
        inject: (_entries, source) => ({ entries: {}, aliases: aliases[source.name] ?? {} }),
      },
    };
    return profile;
  };
  beforeEach(() => {
    write(path.join(tmp, 'a', M), 'inject: {}\ntasks:\n  t:\n    class_path: x\n');
    write(path.join(tmp, 'b', M), 'inject: {}\n');
  });
  const cfg = (tasks: Record<string, unknown> = {}) =>
    config({ sources: { a: { path: 'a' }, b: { path: 'b' } }, tasks });

  it('error when two sources register the same alias', async () => {
    await expect(
      loadSources(cfg(), { configDir: tmp, filename: M, profile: aliasProfile({ a: { x: 'a:t' }, b: { x: 'b:t' } }) }),
    ).rejects.toThrow('Source "b" (path b): alias "x" (for b:t) matches an alias from source "a"');
  });

  it('error when an alias matches a host config name or a registered task', async () => {
    await expect(
      loadSources(cfg({ deploy: { class_path: 'd' } }), {
        configDir: tmp,
        filename: M,
        profile: aliasProfile({ a: { deploy: 'a:t' } }),
      }),
    ).rejects.toThrow(/alias "deploy" \(for a:t\) matches a config name/);
    await expect(
      loadSources(cfg(), {
        configDir: tmp,
        filename: M,
        registeredTasks: ['shell'],
        profile: aliasProfile({ a: { shell: 'a:t' } }),
      }),
    ).rejects.toThrow(/alias "shell" \(for a:t\) matches a task registered in code/);
  });

  it('keep the first with a warning when the profile opts into first-wins', async () => {
    const loaded = await loadSources(cfg(), {
      configDir: tmp,
      filename: M,
      profile: aliasProfile({ a: { x: 'a:t' }, b: { x: 'b:t' } }, { aliasConflicts: 'first-wins' }),
    });
    expect(loaded.aliases).toEqual({ x: 'a:t' });
    expect(loaded.warnings).toEqual(['b: alias "x" (for b:t) matches an alias from source "a"; keeping the earlier name']);
  });
});

describe('lockfile and cache', () => {
  it('a config without sources touches nothing', async () => {
    const c = config({ tasks: { a: { class_path: 'x' } } });
    const loaded = await loadSources(c, { configDir: tmp, filename: M });
    expect(loaded.config).toBe(c);
    expect(fs.readdirSync(tmp)).toEqual([]);
  });

  it('defaults the cache to <configDir>/.flowkit/sources', async () => {
    const url = makeRepo(path.join(tmp, 'repo'), { [M]: '{}\n' });
    const loaded = await loadSources(config({ sources: { r: { git: url, tag: 'v1' } } }), { configDir: tmp, filename: M });
    expect(path.dirname(loaded.sources.r!.boundary)).toBe(path.join(tmp, '.flowkit', 'sources'));
    expect(loaded.sources.r!.commit).toBe(readLock().r!.commit);
  });

  it('frozen fails on a missing entry and writes nothing', async () => {
    const url = makeRepo(path.join(tmp, 'repo'), { [M]: '{}\n' });
    await expect(
      loadSources(config({ sources: { r: { git: url, tag: 'v1' } } }), { configDir: tmp, filename: M, lock: 'frozen' }),
    ).rejects.toThrow(/Source "r" .*lock is frozen and it has no lockfile entry/);
    expect(fs.existsSync(path.join(tmp, 'flowkit-sources.lock'))).toBe(false);
  });

  it('drops entries for removed sources', async () => {
    const url = makeRepo(path.join(tmp, 'repo'), { [M]: '{}\n' });
    write(path.join(tmp, 'p', M), '{}\n');
    await loadSources(config({ sources: { r: { git: url, tag: 'v1' } } }), { configDir: tmp, filename: M });
    expect(Object.keys(readLock())).toEqual(['r']);
    await loadSources(config({ sources: { p: { path: 'p' } } }), { configDir: tmp, filename: M });
    expect(readLock()).toEqual({});
  });

  it('drops the last source\'s entries and cache when every source is removed', async () => {
    const url = makeRepo(path.join(tmp, 'repo'), { [M]: '{}\n' });
    const first = await loadSources(config({ sources: { r: { git: url, tag: 'v1' } } }), {
      configDir: tmp,
      filename: M,
    });
    const cached = first.sources.r!.boundary;
    expect(Object.keys(readLock())).toEqual(['r']);
    // Age the cached commit past the prune window.
    const old = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000);
    fs.utimesSync(cached, old, old);

    const c = config({ tasks: { a: { class_path: 'x' } } });
    const loaded = await loadSources(c, { configDir: tmp, filename: M });
    expect(loaded.config).toBe(c);
    expect(readLock()).toEqual({});
    expect(fs.existsSync(cached)).toBe(false);
  });

  it('a config without sources and no lockfile creates no file or .flowkit folder', async () => {
    write(path.join(tmp, M), 'tasks: {}\n');
    const before = fs.readdirSync(tmp).sort();
    await loadSources(config({}), { configDir: tmp, filename: M });
    expect(fs.readdirSync(tmp).sort()).toEqual(before);
    expect(fs.existsSync(path.join(tmp, '.flowkit'))).toBe(false);
  });
});

describe('name lookups', () => {
  it('a source named like an Object.prototype member is not mistaken for another entry', async () => {
    write(path.join(tmp, 'c', M), 'tasks:\n  t:\n    class_path: shell\n');
    write(path.join(tmp, 'd', M), 'tasks:\n  t:\n    class_path: shell\n');
    const loaded = await loadSources(config({ sources: { constructor: { path: 'c' } } }), {
      configDir: tmp,
      filename: M,
      localSources: { toString: { path: 'd' } },
      hostSources: { hasOwnProperty: { path: 'd' } },
    });
    expect(loaded.config.tasks['constructor:t']!.class_path).toBe('constructor:shell');
    expect(loaded.config.tasks['toString:t']!.class_path).toBe('toString:shell');
    expect(loaded.config.tasks['hasOwnProperty:t']!.class_path).toBe('hasOwnProperty:shell');
    expect(loaded.warnings).toEqual([]);
  });
});
