import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import {
  SourceFetchError,
  classifyGitError,
  defaultSpawn,
  pruneCache,
  resolveSource,
  selectRelease,
  sourceUrl,
  type FetchContext,
  type SpawnFn,
} from '../../src/config/sources-fetch.js';
import {
  Lockfile,
  fetchHash,
  lockfilePath,
  planLock,
  DEFAULT_LOCKFILE,
} from '../../src/config/sources-lock.js';
import type { SourceDefinition } from '../../src/config/schema.js';

const GIT_ID = ['-c', 'user.name=t', '-c', 'user.email=t@t'];

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
}

/** Commit `file` with `content` in `repo`; returns the new commit. */
function commit(repo: string, file: string, content: string): string {
  fs.mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
  fs.writeFileSync(path.join(repo, file), content);
  git(repo, 'add', '.');
  git(repo, ...GIT_ID, 'commit', '-qm', content);
  return git(repo, 'rev-parse', 'HEAD');
}

function makeRepo(dir: string): string {
  fs.mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-q', '-b', 'main');
  return dir;
}

const url = (p: string) => pathToFileURL(p).href;

let tmp: string;
let cacheDir: string;
let ctx: FetchContext;

beforeEach(() => {
  const root = path.resolve('node_modules', '.cache');
  fs.mkdirSync(root, { recursive: true });
  tmp = fs.mkdtempSync(path.join(root, 'flowkit-fetch-'));
  cacheDir = path.join(tmp, 'cache');
  ctx = { cacheDir, env: { ...process.env, GITHUB_TOKEN: '' } };
});
afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('resolveSource (git)', () => {
  it('fetches a tag, including an annotated one, into <cache>/<commit>', async () => {
    const repo = makeRepo(path.join(tmp, 'repo'));
    const c1 = commit(repo, 'flow.yml', 'one');
    git(repo, ...GIT_ID, 'tag', '-a', 'v1', '-m', 'v1');
    commit(repo, 'flow.yml', 'two');

    const r = await resolveSource({ git: url(repo), tag: 'v1' }, ['lib'], ctx);
    expect(r.commit).toBe(c1);
    expect(r.dir).toBe(path.join(cacheDir, c1));
    expect(fs.readFileSync(path.join(r.dir, 'flow.yml'), 'utf8')).toBe('one');
    expect(fs.existsSync(path.join(r.dir, '.git'))).toBe(false);
    expect(fs.readdirSync(cacheDir).filter((n) => n.startsWith('.tmp'))).toEqual([]);
  });

  it('fetches a branch, a ref, a commit and the default branch', async () => {
    const repo = makeRepo(path.join(tmp, 'repo'));
    const c1 = commit(repo, 'a.txt', 'one');
    git(repo, 'branch', 'dev');
    const c2 = commit(repo, 'a.txt', 'two');

    expect((await resolveSource({ git: url(repo), branch: 'dev' }, ['x'], ctx)).commit).toBe(c1);
    expect((await resolveSource({ git: url(repo), ref: 'refs/heads/dev' }, ['x'], ctx)).commit).toBe(c1);
    expect((await resolveSource({ git: url(repo), commit: c1 }, ['x'], ctx)).commit).toBe(c1);
    expect((await resolveSource({ git: url(repo) }, ['x'], ctx)).commit).toBe(c2);
  });

  it('normalizes an uppercase commit pin to lowercase', async () => {
    const repo = makeRepo(path.join(tmp, 'repo'));
    const c1 = commit(repo, 'a.txt', 'one');
    const r = await resolveSource({ git: url(repo), commit: c1.toUpperCase() }, ['x'], ctx);
    expect(r.commit).toBe(c1);
    expect(path.basename(r.dir)).toBe(c1);
  });

  it('uses a locked commit without asking the remote', async () => {
    const repo = makeRepo(path.join(tmp, 'repo'));
    const c1 = commit(repo, 'a.txt', 'one');
    const def: SourceDefinition = { git: url(repo), branch: 'main' };
    await resolveSource(def, ['x'], ctx);
    const calls: string[][] = [];
    const spy: SpawnFn = (cmd, args, o) => {
      calls.push(args);
      return defaultSpawn(cmd, args, o);
    };
    commit(repo, 'a.txt', 'two');
    const r = await resolveSource(def, ['x'], { ...ctx, spawn: spy }, c1);
    expect(r.commit).toBe(c1);
    expect(calls).toEqual([]);
  });

  it('discards its temporary copy when another process already placed the commit', async () => {
    const repo = makeRepo(path.join(tmp, 'repo'));
    const c1 = commit(repo, 'a.txt', 'one');
    const def: SourceDefinition = { git: url(repo), commit: c1 };
    // The other process wins after our fetch started: create the target during `checkout`.
    const racing: SpawnFn = async (cmd, args, o) => {
      const out = await defaultSpawn(cmd, args, o);
      if (args.includes('checkout')) {
        fs.mkdirSync(path.join(cacheDir, c1), { recursive: true });
        fs.writeFileSync(path.join(cacheDir, c1, 'winner'), 'x');
      }
      return out;
    };
    const r = await resolveSource(def, ['x'], { ...ctx, spawn: racing });
    expect(fs.existsSync(path.join(r.dir, 'winner'))).toBe(true);
    expect(fs.readdirSync(cacheDir)).toEqual([c1]);
  });

  it('names the source, origin and pin when the remote is missing', async () => {
    const def: SourceDefinition = { git: url(path.join(tmp, 'missing')), tag: 'v1' };
    const err = await resolveSource(def, ['studio', 'lib'], ctx).catch((e) => e);
    expect(err).toBeInstanceOf(SourceFetchError);
    expect(err.message).toContain('"studio:lib"');
    expect(err.message).toContain('missing');
    expect(err.message).toContain('tag v1');
  });

  it('reports a tag that does not exist as not-found', async () => {
    const repo = makeRepo(path.join(tmp, 'repo'));
    commit(repo, 'a.txt', 'one');
    const err = await resolveSource({ git: url(repo), tag: 'nope' }, ['x'], ctx).catch((e) => e);
    expect(err.kind).toBe('not-found');
    expect(err.message).toContain('tag nope');
  });
});

describe('ref resolution', () => {
  it('records the peeled commit for an annotated tag given as ref', async () => {
    const repo = makeRepo(path.join(tmp, 'repo'));
    const c1 = commit(repo, 'a.txt', 'one');
    git(repo, ...GIT_ID, 'tag', '-a', 'v1', '-m', 'v1');
    commit(repo, 'a.txt', 'two');
    const tagObject = git(repo, 'rev-parse', 'v1');
    expect(tagObject).not.toBe(c1);
    const r = await resolveSource({ git: url(repo), ref: 'v1' }, ['x'], ctx);
    expect(r.commit).toBe(c1);
  });

  it('errors when a short ref matches more than one ref', async () => {
    const repo = makeRepo(path.join(tmp, 'repo'));
    commit(repo, 'a.txt', 'one');
    git(repo, 'branch', 'v1');
    git(repo, 'tag', 'v1');
    const err = await resolveSource({ git: url(repo), ref: 'v1' }, ['studio'], ctx).catch((e) => e);
    expect(err).toBeInstanceOf(SourceFetchError);
    expect(err.message).toMatch(/ambiguous.*refs\/heads\/v1.*refs\/tags\/v1/);
    expect(err.message).toContain('"studio"');
    // The full name resolves.
    expect((await resolveSource({ git: url(repo), ref: 'refs/tags/v1' }, ['x'], ctx)).commit).toMatch(/^[0-9a-f]{40}$/);
  });

  it('does not match a ref nested deeper than refs/<kind>/', async () => {
    const repo = makeRepo(path.join(tmp, 'repo'));
    commit(repo, 'a.txt', 'one');
    git(repo, 'branch', 'team/v1');
    const err = await resolveSource({ git: url(repo), ref: 'v1' }, ['x'], ctx).catch((e) => e);
    expect(err.kind).toBe('not-found');
  });

  it('runs ls-remote in the cache folder, not the process cwd', async () => {
    const repo = makeRepo(path.join(tmp, 'repo'));
    commit(repo, 'a.txt', 'one');
    const cwds: Array<string | undefined> = [];
    const spy: SpawnFn = (cmd, args, o) => {
      if (cmd === 'git') cwds.push(o.cwd);
      return defaultSpawn(cmd, args, o);
    };
    await resolveSource({ git: url(repo) }, ['x'], { ...ctx, spawn: spy });
    expect(cwds.length).toBeGreaterThan(0);
    for (const c of cwds) expect(c && path.resolve(c).startsWith(path.resolve(cacheDir))).toBe(true);
  });
});

describe('host repository isolation', () => {
  it('ignores the local config of a git repo that contains the cache', async () => {
    const remote = makeRepo(path.join(tmp, 'remote'));
    const c1 = commit(remote, 'a.txt', 'one');
    // The host project is a git repo; the cache lives inside it, as by default.
    const host = makeRepo(path.join(tmp, 'host'));
    const hostCache = path.join(host, '.flowkit', 'sources');
    // A local rewrite that would send every fetch to a place with nothing.
    git(host, 'config', `url.${url(path.join(tmp, 'nowhere'))}/.insteadOf`, url(tmp) + '/');
    git(host, 'config', 'http.extraHeader', 'Authorization: Basic HOSTSECRET');
    expect(git(host, 'config', '--get-regexp', 'insteadof')).toContain('nowhere');

    const hctx: FetchContext = { ...ctx, cacheDir: hostCache };
    const def: SourceDefinition = { git: url(remote), branch: 'main' };
    const r = await resolveSource(def, ['x'], hctx);
    expect(r.commit).toBe(c1);
    expect(fs.readFileSync(path.join(r.dir, 'a.txt'), 'utf8')).toBe('one');
  });

  it('sets GIT_CEILING_DIRECTORIES to the cache parent on every git call', async () => {
    const remote = makeRepo(path.join(tmp, 'remote'));
    commit(remote, 'a.txt', 'one');
    const ceilings: Array<string | undefined> = [];
    const spy: SpawnFn = (cmd, args, o) => {
      if (cmd === 'git') ceilings.push(o.env.GIT_CEILING_DIRECTORIES);
      return defaultSpawn(cmd, args, o);
    };
    await resolveSource({ git: url(remote) }, ['x'], { ...ctx, spawn: spy });
    expect(ceilings.length).toBeGreaterThan(2);
    for (const c of ceilings) expect(path.resolve(c!)).toBe(fs.realpathSync(tmp));
  });

  it('drops the repository variables git exports to hooks', async () => {
    const repoVars = [
      'GIT_DIR',
      'GIT_WORK_TREE',
      'GIT_INDEX_FILE',
      'GIT_OBJECT_DIRECTORY',
      'GIT_ALTERNATE_OBJECT_DIRECTORIES',
      'GIT_COMMON_DIR',
      'GIT_NAMESPACE',
      'GIT_PREFIX',
    ];
    const envs: Array<Record<string, string | undefined>> = [];
    const spawn: SpawnFn = async (cmd, _args, o) => {
      if (cmd === 'git') envs.push(o.env);
      throw Object.assign(new Error('x'), { stderr: 'nope' });
    };
    const env: Record<string, string> = { GITHUB_TOKEN: '', KEEP_ME: 'yes', git_dir: '/lower/case' };
    for (const v of repoVars) env[v] = '/host/repo/.git';
    await resolveSource({ git: 'https://example.com/a/b.git' }, ['x'], { ...ctx, env, spawn }).catch(() => undefined);
    expect(envs.length).toBeGreaterThan(0);
    for (const v of [...repoVars, 'git_dir']) expect(Object.keys(envs[0]!)).not.toContain(v);
    expect(envs[0]!.KEEP_ME).toBe('yes');
    // The caller's environment is not modified.
    expect(env.GIT_DIR).toBe('/host/repo/.git');
  });
});

describe('sourceUrl', () => {
  it('does not double a trailing .git on github: owner/repo.git', () => {
    expect(sourceUrl({ github: 'acme/repo.git' })).toBe('https://github.com/acme/repo.git');
    expect(sourceUrl({ github: 'acme/repo' })).toBe('https://github.com/acme/repo.git');
    expect(sourceUrl({ github: 'acme/repo.js' }, 'https://gh.test/')).toBe('https://gh.test/acme/repo.js.git');
  });
});

describe('filesystem errors', () => {
  it('wrap a cache folder that cannot be created in a source error', async () => {
    const repo = makeRepo(path.join(tmp, 'repo'));
    const c1 = commit(repo, 'a.txt', 'one');
    const blocked = path.join(tmp, 'blocked');
    fs.writeFileSync(blocked, 'a file, not a folder');
    const bad: FetchContext = { ...ctx, cacheDir: path.join(blocked, 'cache') };

    for (const def of [{ git: url(repo), commit: c1 }, { git: url(repo), branch: 'main' }]) {
      const err = await resolveSource(def, ['studio', 'lib'], bad).catch((e) => e);
      expect(err).toBeInstanceOf(SourceFetchError);
      expect(err.message).toContain('"studio:lib"');
      expect(err.message).toContain('repo');
      expect(err.message).toContain('filesystem error');
    }
  });
});

describe('classifyGitError', () => {
  it('tells auth, not-found and network apart', () => {
    expect(classifyGitError("fatal: could not read Username for 'https://github.com': terminal prompts disabled")).toBe('auth');
    expect(classifyGitError('remote: Invalid username or password.\nfatal: Authentication failed for x')).toBe('auth');
    expect(classifyGitError("fatal: couldn't find remote ref refs/tags/v9")).toBe('not-found');
    expect(classifyGitError("fatal: repository 'https://github.com/a/b.git/' not found")).toBe('not-found');
    expect(classifyGitError('fatal: unable to access x: Could not resolve host: github.com')).toBe('network');
    expect(classifyGitError('boom')).toBe('unknown');
  });
});

describe('release', () => {
  const releases = [
    { tag_name: 'v3.0.0-beta', prerelease: true, published_at: '2026-03-01T00:00:00Z' },
    { tag_name: 'v2.1.0', prerelease: false, published_at: '2026-02-01T00:00:00Z' },
    { tag_name: 'v2.0.0', prerelease: false, published_at: '2026-01-01T00:00:00Z' },
    { tag_name: 'v9-draft', draft: true, published_at: '2026-04-01T00:00:00Z' },
  ];

  it('selects latest, latest_beta and previous', () => {
    expect(selectRelease(releases, 'latest')).toBe('v2.1.0');
    expect(selectRelease(releases, 'latest_beta')).toBe('v3.0.0-beta');
    expect(selectRelease(releases, 'previous')).toBe('v2.0.0');
    expect(selectRelease([releases[1]!], 'previous')).toBeUndefined();
  });

  it('asks the API and fetches the release tag', async () => {
    const base = path.join(tmp, 'gh');
    const repo = makeRepo(path.join(base, 'acme', 'repo.git'));
    const c1 = commit(repo, 'a.txt', 'one');
    git(repo, 'tag', 'v2.0.0');
    commit(repo, 'a.txt', 'two');
    git(repo, 'tag', 'v2.1.0');
    const requested: string[] = [];
    const stub = (async (input: string | URL | Request) => {
      requested.push(String(input));
      return new Response(JSON.stringify(releases), { status: 200 });
    }) as typeof fetch;
    const rctx: FetchContext = { ...ctx, fetch: stub, githubApi: 'http://api.test', githubBase: url(base) };

    const r = await resolveSource({ github: 'acme/repo', release: 'previous' }, ['x'], rctx);
    expect(r.commit).toBe(c1);
    expect(requested).toEqual(['http://api.test/repos/acme/repo/releases?per_page=100']);
  });

  it('classifies API failures and sends the token as a header', async () => {
    const seen: Array<Record<string, string>> = [];
    const stub = (async (_u: string, init: { headers: Record<string, string> }) => {
      seen.push(init.headers);
      return new Response('{}', { status: 404, statusText: 'Not Found' });
    }) as unknown as typeof fetch;
    const rctx: FetchContext = {
      ...ctx,
      env: { ...process.env, GITHUB_TOKEN: 'tok_SECRET' },
      fetch: stub,
      githubApi: 'http://api.test',
    };
    const err = await resolveSource({ github: 'acme/repo', release: 'latest' }, ['x'], rctx).catch((e) => e);
    expect(err.kind).toBe('not-found');
    expect(err.message).toContain('release latest');
    expect(err.message).not.toContain('tok_SECRET');
    expect(seen[0]!.Authorization).toBe('Bearer tok_SECRET');
  });

  it('wraps malformed release JSON in a source error naming chain, origin and pin', async () => {
    const stub = (async () => new Response('not json{', { status: 200 })) as typeof fetch;
    const rctx: FetchContext = { ...ctx, fetch: stub, githubApi: 'http://api.test' };
    const err = await resolveSource({ github: 'acme/repo', release: 'latest' }, ['lib', 'x'], rctx).catch((e) => e);
    expect(err).toBeInstanceOf(SourceFetchError);
    expect(err.message).toContain('Source "lib:x"');
    expect(err.message).toContain('https://github.com/acme/repo.git');
    expect(err.message).toContain('release latest');
    expect(err.message).toContain('malformed JSON');
  });

  it('rejects a release for a non-GitHub URL', async () => {
    const err = await resolveSource({ github: 'https://example.com/a/b.git', release: 'latest' }, ['x'], ctx).catch((e) => e);
    expect(err.message).toContain('github.com');
  });
});

describe('authentication', () => {
  const TOKEN = 'ghp_SuperSecretToken123';
  const b64 = Buffer.from(`x-access-token:${TOKEN}`).toString('base64');

  it('passes the token to git through the environment and strips it from errors', async () => {
    const calls: Array<{ args: string[]; env: NodeJS.ProcessEnv }> = [];
    const spawn: SpawnFn = async (_cmd, args, o) => {
      calls.push({ args, env: o.env });
      throw Object.assign(new Error('failed'), {
        stderr: `fatal: unable to access 'https://x-access-token:${TOKEN}@github.com/a/b.git/': ${b64} Authorization: Basic ${b64}\nAuthentication failed`,
      });
    };
    const err = await resolveSource(
      { git: 'https://github.com/a/b.git', branch: 'main' },
      ['x'],
      { ...ctx, env: { GITHUB_TOKEN: TOKEN }, spawn },
    ).catch((e) => e);

    expect(err.kind).toBe('auth');
    expect(err.message).not.toContain(TOKEN);
    expect(err.message).not.toContain(b64);
    expect(JSON.stringify(calls.map((c) => c.args))).not.toContain(TOKEN);
    expect(JSON.stringify(calls.map((c) => c.args))).not.toContain(b64);
    const env = calls[0]!.env;
    expect(env.GIT_CONFIG_COUNT).toBe('1');
    expect(env.GIT_CONFIG_KEY_0).toBe('http.extraHeader');
    expect(env.GIT_CONFIG_VALUE_0).toBe(`Authorization: Basic ${b64}`);
    expect(env.GIT_TERMINAL_PROMPT).toBe('0');
  });

  it('appends to an existing GIT_CONFIG_COUNT and skips non-GitHub hosts', async () => {
    const envs: NodeJS.ProcessEnv[] = [];
    const spawn: SpawnFn = async (_c, _a, o) => {
      envs.push(o.env);
      throw Object.assign(new Error('x'), { stderr: 'nope' });
    };
    await resolveSource({ git: 'https://github.com/a/b.git' }, ['x'], {
      ...ctx,
      env: { GITHUB_TOKEN: TOKEN, GIT_CONFIG_COUNT: '2' },
      spawn,
    }).catch(() => undefined);
    expect(envs[0]!.GIT_CONFIG_COUNT).toBe('3');
    expect(envs[0]!.GIT_CONFIG_KEY_2).toBe('http.extraHeader');

    envs.length = 0;
    await resolveSource({ git: 'https://example.com/a/b.git' }, ['x'], {
      ...ctx,
      env: { GITHUB_TOKEN: TOKEN },
      spawn,
    }).catch(() => undefined);
    expect(envs[0]!.GIT_CONFIG_KEY_0).toBeUndefined();
  });

  it('falls back to gh auth token', async () => {
    const calls: string[] = [];
    const envs: NodeJS.ProcessEnv[] = [];
    const spawn: SpawnFn = async (cmd, args, o) => {
      calls.push(`${cmd} ${args[0]}`);
      if (cmd === 'gh') return { stdout: `${TOKEN}\n`, stderr: '' };
      envs.push(o.env);
      throw Object.assign(new Error('x'), { stderr: 'nope' });
    };
    await resolveSource({ git: 'https://github.com/a/b.git' }, ['x'], { ...ctx, env: {}, spawn }).catch(() => undefined);
    expect(calls[0]).toBe('gh auth');
    expect(envs[0]!.GIT_CONFIG_VALUE_0).toContain(b64);
  });

  it('works without gh installed', async () => {
    const spawn: SpawnFn = async (cmd) => {
      throw Object.assign(new Error('x'), { code: cmd === 'gh' ? 'ENOENT' : undefined, stderr: 'nope' });
    };
    const err = await resolveSource({ git: 'https://github.com/a/b.git' }, ['x'], { ...ctx, env: {}, spawn }).catch((e) => e);
    expect(err).toBeInstanceOf(SourceFetchError);
  });
});

describe('pruneCache', () => {
  const DAY = 24 * 60 * 60 * 1000;
  const sha = (c: string) => c.repeat(40);

  function folder(name: string, ageDays: number, now: number): void {
    const dir = path.join(cacheDir, name);
    fs.mkdirSync(dir, { recursive: true });
    const t = new Date(now - ageDays * DAY);
    fs.utimesSync(dir, t, t);
  }

  it('deletes old unreferenced commits only', () => {
    const now = Date.now();
    folder(sha('a'), 10, now); // old, locked: kept
    folder(sha('b'), 10, now); // old, unreferenced: deleted
    folder(sha('c'), 2, now); // recent, unreferenced: kept
    folder('notes', 30, now); // not ours: kept
    folder('.tmp-1-abcd', 3, now); // abandoned temp: deleted
    folder('.tmp-2-abcd', 0, now); // live temp: kept

    const removed = pruneCache(cacheDir, [sha('A')], { now });
    expect(removed.sort()).toEqual(['.tmp-1-abcd', sha('b')].sort());
    expect(fs.readdirSync(cacheDir).sort()).toEqual([sha('a'), sha('c'), '.tmp-2-abcd', 'notes'].sort());
  });

  it('cleans a leftover .tmp-del-* of any age', () => {
    const now = Date.now();
    folder('.tmp-del-abcd1234', 0, now);
    expect(pruneCache(cacheDir, [], { now })).toEqual(['.tmp-del-abcd1234']);
    expect(fs.readdirSync(cacheDir)).toEqual([]);
  });

  it('renames a pruned folder away so it is never reused, and refetches in full', async () => {
    const repo = makeRepo(path.join(tmp, 'repo'));
    const c1 = commit(repo, 'a.txt', 'one');
    const def: SourceDefinition = { git: url(repo), commit: c1 };
    const r = await resolveSource(def, ['x'], ctx);
    const old = new Date(Date.now() - 30 * DAY);
    fs.utimesSync(r.dir, old, old);

    expect(pruneCache(cacheDir, [])).toEqual([c1]);
    expect(fs.readdirSync(cacheDir)).toEqual([]);

    const again = await resolveSource(def, ['x'], ctx);
    expect(fs.readFileSync(path.join(again.dir, 'a.txt'), 'utf8')).toBe('one');
  });

  it('is a no-op without a cache folder', () => {
    expect(pruneCache(path.join(tmp, 'nope'), [])).toEqual([]);
  });

  it('a fetch touches the folder it uses', async () => {
    const repo = makeRepo(path.join(tmp, 'repo'));
    const c1 = commit(repo, 'a.txt', 'one');
    const def: SourceDefinition = { git: url(repo), commit: c1 };
    const r = await resolveSource(def, ['x'], ctx);
    const old = new Date(Date.now() - 30 * DAY);
    fs.utimesSync(r.dir, old, old);
    await resolveSource(def, ['x'], ctx);
    expect(pruneCache(cacheDir, [])).toEqual([]);
  });
});

describe('Lockfile', () => {
  const SHA_A = 'a'.repeat(40);
  const SHA_B = 'b'.repeat(40);
  const def: SourceDefinition = { github: 'acme/lib', tag: 'v1' };

  it('names the file from the profile', () => {
    expect(path.basename(lockfilePath(tmp))).toBe(DEFAULT_LOCKFILE);
    expect(path.basename(lockfilePath(tmp, { lockfile: 'ue-mcp-sources.lock' }))).toBe('ue-mcp-sources.lock');
  });

  it('round-trips with stable key order and lowercase commits', () => {
    const file = path.join(tmp, DEFAULT_LOCKFILE);
    const lock = Lockfile.read(file);
    lock.record(['zeta'], def, SHA_B.toUpperCase());
    lock.record(['studio', 'lib'], { git: 'https://x/y.git', branch: 'main' }, SHA_A);
    expect(lock.write()).toBe(true);
    const text = fs.readFileSync(file, 'utf8');
    expect(text.indexOf('"studio:lib"')).toBeLessThan(text.indexOf('"zeta"'));
    expect(text).toContain(SHA_B);
    expect(text).not.toContain(SHA_B.toUpperCase());

    const again = Lockfile.read(file);
    expect(again.serialize()).toBe(text);
    expect(again.commits()).toEqual(new Set([SHA_A, SHA_B]));
    expect(again.write()).toBe(false);
    expect(fs.readdirSync(tmp).filter((n) => n.includes('.tmp-'))).toEqual([]);
  });

  it('rejects a corrupt lockfile', () => {
    const file = path.join(tmp, DEFAULT_LOCKFILE);
    fs.writeFileSync(file, '{ nope');
    expect(() => Lockfile.read(file)).toThrow(/not valid/);
    fs.writeFileSync(file, JSON.stringify({ sources: { a: { commit: 'x', fetch: 'y' } } }));
    expect(() => Lockfile.read(file)).toThrow(/entry "a"/);
  });

  it('goes stale when URL, pin or manifest change', () => {
    const lock = new Lockfile(path.join(tmp, 'l'));
    lock.record(['s'], def, SHA_A);
    expect(lock.inspect(['s'], def).state).toBe('current');
    expect(lock.inspect(['s'], { ...def, tag: 'v2' }).state).toBe('stale');
    expect(lock.inspect(['s'], { github: 'acme/other', tag: 'v1' }).state).toBe('stale');
    expect(lock.inspect(['s'], { ...def, manifest: 'm.yml' }).state).toBe('stale');
    expect(lock.inspect(['t'], def).state).toBe('missing');
    expect(fetchHash(def)).toBe(fetchHash({ tag: 'v1', github: 'acme/lib' }));
  });

  it('keys nested chains separately and retains only live chains', () => {
    const lock = new Lockfile(path.join(tmp, 'l'));
    lock.record(['studio', 'lib'], def, SHA_A);
    lock.record(['tripo', 'lib'], def, SHA_B);
    lock.retainOnly([['studio', 'lib']]);
    expect(lock.chains).toEqual(['studio:lib']);
  });

  it('does not mark dirty when a record is unchanged', () => {
    const lock = new Lockfile(path.join(tmp, 'l'));
    lock.record(['s'], def, SHA_A);
    lock.write();
    lock.record(['s'], def, SHA_A);
    expect(lock.isDirty).toBe(false);
    lock.record(['s'], def, SHA_B);
    expect(lock.isDirty).toBe(true);
  });
});

describe('planLock', () => {
  const SHA_A = 'a'.repeat(40);
  const def: SourceDefinition = { github: 'acme/lib', release: 'latest' };

  function lockWith(): Lockfile {
    const lock = new Lockfile(path.join(tmp, DEFAULT_LOCKFILE));
    lock.record(['studio'], def, SHA_A);
    return lock;
  }

  it('auto uses current entries and resolves missing or stale ones', () => {
    const lock = lockWith();
    expect(planLock('auto', lock, ['studio'], def)).toEqual({ commit: SHA_A });
    expect(planLock('auto', lock, ['other'], def)).toEqual({});
    expect(planLock('auto', lock, ['studio'], { github: 'acme/lib', release: 'previous' })).toEqual({});
  });

  it('refresh always resolves', () => {
    expect(planLock('refresh', lockWith(), ['studio'], def)).toEqual({});
  });

  it('frozen fails on missing and stale entries, naming the source', () => {
    const lock = lockWith();
    expect(planLock('frozen', lock, ['studio'], def)).toEqual({ commit: SHA_A });
    expect(() => planLock('frozen', lock, ['studio', 'lib'], def)).toThrow(
      /"studio:lib".*acme\/lib.*release latest.*no lockfile entry/,
    );
    expect(() => planLock('frozen', lock, ['studio'], { github: 'acme/lib', tag: 'v1' })).toThrow(
      /"studio".*tag v1.*stale/,
    );
  });

  it('auto picks up a moved branch only on refresh', async () => {
    const repo = makeRepo(path.join(tmp, 'repo'));
    const c1 = commit(repo, 'a.txt', 'one');
    const bdef: SourceDefinition = { git: url(repo), branch: 'main' };
    const lock = new Lockfile(path.join(tmp, DEFAULT_LOCKFILE));

    const first = await resolveSource(bdef, ['s'], ctx, planLock('auto', lock, ['s'], bdef).commit);
    lock.record(['s'], bdef, first.commit);
    expect(first.commit).toBe(c1);

    const c2 = commit(repo, 'a.txt', 'two');
    const auto = await resolveSource(bdef, ['s'], ctx, planLock('auto', lock, ['s'], bdef).commit);
    expect(auto.commit).toBe(c1);

    const refreshed = await resolveSource(bdef, ['s'], ctx, planLock('refresh', lock, ['s'], bdef).commit);
    expect(refreshed.commit).toBe(c2);
  });
});
