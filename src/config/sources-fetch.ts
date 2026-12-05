import * as fs from 'node:fs';
import * as path from 'node:path';
import { randomBytes } from 'node:crypto';
import { execFile } from 'node:child_process';
import type { SourceDefinition } from './schema.js';

/** Why a fetch failed, where git's or the API's output allows telling. */
export type SourceFetchErrorKind = 'auth' | 'not-found' | 'network' | 'unknown';

/** A source could not be resolved or fetched. The message names the chain, origin and pin. */
export class SourceFetchError extends Error {
  readonly kind: SourceFetchErrorKind;
  constructor(message: string, kind: SourceFetchErrorKind) {
    super(message);
    this.name = 'SourceFetchError';
    this.kind = kind;
  }
}

/**
 * Environment variables. Spelled out rather than `NodeJS.ProcessEnv` so the
 * published declarations do not need `@types/node`.
 */
export type Env = Record<string, string | undefined>;

/** Runs a command. Injectable so tests can inspect argv and env. */
export type SpawnFn = (
  command: string,
  args: string[],
  options: { cwd?: string; env: Env },
) => Promise<{ stdout: string; stderr: string }>;

export const defaultSpawn: SpawnFn = (command, args, options) =>
  new Promise((resolve, reject) => {
    execFile(
      command,
      args,
      { cwd: options.cwd, env: options.env, maxBuffer: 64 * 1024 * 1024, windowsHide: true },
      (err, stdout, stderr) => {
        if (err) {
          const e = err as Error & { stderr?: string; stdout?: string };
          e.stderr = stderr;
          e.stdout = stdout;
          reject(e);
        } else {
          resolve({ stdout, stderr });
        }
      },
    );
  });

export const DEFAULT_GITHUB_API = 'https://api.github.com';
export const DEFAULT_GITHUB_BASE = 'https://github.com';

/** Cached commit folders unused for this long, and not in the lockfile, are deleted. */
export const CACHE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

export interface FetchContext {
  /** Where commit folders are kept: `<configDir>/.flowkit/sources` by default. */
  cacheDir: string;
  /** Runs `git` and `gh`. Default: `execFile`. */
  spawn?: SpawnFn;
  /** Default: global `fetch`. */
  fetch?: typeof fetch;
  /** GitHub REST API base. Default `https://api.github.com`. */
  githubApi?: string;
  /** Where `github: owner/repo` is cloned from. Default `https://github.com`. */
  githubBase?: string;
  /** Default: `process.env`. */
  env?: Env;
}

export interface ResolvedSource {
  /** Absolute folder of the fetched repo (the boundary). */
  dir: string;
  /** Lowercase 40-character SHA. */
  commit: string;
}

const SHA_RE = /^[0-9a-f]{40}$/i;

/** The git URL a `git` or `github` definition fetches from. */
export function sourceUrl(def: SourceDefinition, githubBase = DEFAULT_GITHUB_BASE): string {
  if (def.git !== undefined) return def.git;
  const gh = def.github!;
  return /^[\w.-]+\/[\w.-]+$/.test(gh)
    ? `${githubBase.replace(/\/+$/, '')}/${gh.replace(/\.git$/, '')}.git`
    : gh;
}

/** The pin as written, e.g. `tag v1`, `release latest`; `default branch` when unpinned. */
export function describePin(def: SourceDefinition): string {
  if (def.commit) return `commit ${def.commit.toLowerCase()}`;
  if (def.tag) return `tag ${def.tag}`;
  if (def.branch) return `branch ${def.branch}`;
  if (def.ref) return `ref ${def.ref}`;
  if (def.release) return `release ${def.release}`;
  return 'default branch';
}

/** `Source "studio:lib" (https://... , tag v1)`: the prefix of every source error. */
export function describeSource(chain: string[], def: SourceDefinition, githubBase?: string): string {
  const origin = def.path !== undefined ? def.path : sourceUrl(def, githubBase);
  return `Source "${chain.join(':')}" (${stripUrlCredentials(origin)}, ${describePin(def)})`;
}

function stripUrlCredentials(text: string): string {
  return text.replace(/(\/\/)[^/@\s]+@/g, '$1');
}

// ---------------------------------------------------------------------------
// Auth
// ---------------------------------------------------------------------------

const tokens = new WeakMap<FetchContext, Promise<string | undefined>>();

/** `GITHUB_TOKEN`, else `gh auth token` when `gh` is installed. Looked up once per context. */
export function getToken(ctx: FetchContext): Promise<string | undefined> {
  let p = tokens.get(ctx);
  if (!p) {
    p = (async () => {
      const env = ctx.env ?? process.env;
      const fromEnv = env.GITHUB_TOKEN?.trim();
      if (fromEnv) return fromEnv;
      try {
        const { stdout } = await (ctx.spawn ?? defaultSpawn)('gh', ['auth', 'token'], { env });
        return stdout.trim() || undefined;
      } catch {
        return undefined;
      }
    })();
    tokens.set(ctx, p);
  }
  return p;
}

function basicHeader(token: string): string {
  return `Authorization: Basic ${Buffer.from(`x-access-token:${token}`).toString('base64')}`;
}

/** Remove the token (and its encoded forms) and any URL credentials from text. */
export function redact(text: string, token: string | undefined): string {
  let out = text;
  if (token) {
    const b64 = Buffer.from(`x-access-token:${token}`).toString('base64');
    for (const secret of [b64, token]) out = out.split(secret).join('***');
  }
  out = out.replace(/(Authorization:\s*)\S+(\s+\S+)?/gi, '$1***');
  return stripUrlCredentials(out);
}

function isGithubHost(url: string): boolean {
  try {
    return new URL(url).hostname.toLowerCase() === 'github.com';
  } catch {
    return false;
  }
}

/**
 * Variables git exports to hooks that point at a repository. A host running
 * flowkit from a git hook would otherwise have git act on its own repo.
 */
const GIT_REPO_VARS = new Set([
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_COMMON_DIR',
  'GIT_NAMESPACE',
  'GIT_PREFIX',
]);

async function gitEnv(ctx: FetchContext, url: string): Promise<Env> {
  const env: Env = { ...(ctx.env ?? process.env), GIT_TERMINAL_PROMPT: '0' };
  // Case-insensitive: Windows variable names are.
  for (const name of Object.keys(env)) {
    if (GIT_REPO_VARS.has(name.toUpperCase())) delete env[name];
  }
  // The cache usually sits inside the host's work tree. Stop repository
  // discovery at the cache's parent so git never reads the host repo's local
  // config (an actions/checkout Authorization header, insteadOf rules, ...).
  const parent = path.dirname(path.resolve(ctx.cacheDir));
  let ceiling = parent;
  try {
    ceiling = fs.realpathSync(parent);
  } catch {
    // Not created yet; the plain path is the best we have.
  }
  const existing = env.GIT_CEILING_DIRECTORIES;
  env.GIT_CEILING_DIRECTORIES = existing ? `${ceiling}${path.delimiter}${existing}` : ceiling;
  const token = await getToken(ctx);
  // The header goes only to github.com, so a token never reaches another git host.
  if (token && isGithubHost(url)) {
    const n = Number.parseInt(env.GIT_CONFIG_COUNT ?? '', 10) || 0;
    env[`GIT_CONFIG_KEY_${n}`] = 'http.extraHeader';
    env[`GIT_CONFIG_VALUE_${n}`] = basicHeader(token);
    env.GIT_CONFIG_COUNT = String(n + 1);
  }
  return env;
}

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

/** Classify git's stderr. Order matters: auth hints beat the generic "not found". */
export function classifyGitError(text: string): SourceFetchErrorKind {
  if (
    /authentication failed|could not read (username|password)|permission denied|access denied|invalid (username|credentials)|\b40[13]\b|terminal prompts disabled|requires authentication/i.test(
      text,
    )
  ) {
    return 'auth';
  }
  if (
    /not found|does not exist|couldn't find remote ref|could not find remote|no such (file|remote)|\b404\b|not our ref|unknown revision|invalid reference/i.test(
      text,
    )
  ) {
    return 'not-found';
  }
  if (
    /could not resolve host|unable to access|connection (refused|reset|timed out)|timed out|network is unreachable|ssl|tls|early eof|unable to connect|failed to connect/i.test(
      text,
    )
  ) {
    return 'network';
  }
  return 'unknown';
}

class Failure {
  constructor(
    private readonly label: string,
    private readonly token: string | undefined,
  ) {}
  error(what: string, detail: string, kind: SourceFetchErrorKind): SourceFetchError {
    const k = kind === 'unknown' ? '' : `${kind} failure: `;
    const body = redact(detail, this.token).trim();
    return new SourceFetchError(`${this.label}: ${what}: ${k}${body}`.trim(), kind);
  }
}

async function runGit(
  ctx: FetchContext,
  fail: Failure,
  what: string,
  url: string,
  args: string[],
  cwd?: string,
): Promise<string> {
  const env = await gitEnv(ctx, url);
  try {
    const { stdout } = await (ctx.spawn ?? defaultSpawn)('git', args, { cwd, env });
    return stdout;
  } catch (err) {
    const e = err as NodeJS.ErrnoException & { stderr?: string };
    if (e.code === 'ENOENT') throw fail.error(what, 'git is not installed or not on PATH', 'unknown');
    const detail = `${e.stderr ?? ''}\n${e.message}`;
    throw fail.error(what, e.stderr?.trim() || e.message, classifyGitError(detail));
  }
}

// ---------------------------------------------------------------------------
// Resolving a pin to a commit
// ---------------------------------------------------------------------------

function githubRepo(def: SourceDefinition): string | undefined {
  const gh = def.github;
  if (gh === undefined) return undefined;
  if (/^[\w.-]+\/[\w.-]+$/.test(gh)) return gh.replace(/\.git$/, '');
  const m = /^(?:https?:\/\/|git@)github\.com[/:]([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/i.exec(gh);
  return m?.[1];
}

interface Release {
  tag_name: string;
  prerelease?: boolean;
  draft?: boolean;
  published_at?: string | null;
  created_at?: string;
}

/** Pick a release tag per `release:`. Exported for tests. */
export function selectRelease(releases: Release[], which: 'latest' | 'latest_beta' | 'previous'): string | undefined {
  const time = (r: Release) => Date.parse(r.published_at ?? r.created_at ?? '') || 0;
  const sorted = releases.filter((r) => !r.draft).sort((a, b) => time(b) - time(a));
  const stable = sorted.filter((r) => !r.prerelease);
  if (which === 'latest') return stable[0]?.tag_name;
  if (which === 'latest_beta') return sorted[0]?.tag_name;
  return stable[1]?.tag_name;
}

async function releaseTag(
  def: SourceDefinition,
  ctx: FetchContext,
  fail: Failure,
  token: string | undefined,
): Promise<string> {
  const repo = githubRepo(def);
  if (!repo) {
    throw fail.error('release lookup', 'release needs a github.com repository', 'unknown');
  }
  const base = (ctx.githubApi ?? DEFAULT_GITHUB_API).replace(/\/+$/, '');
  const headers: Record<string, string> = {
    Accept: 'application/vnd.github+json',
    'User-Agent': 'flowkit',
    'X-GitHub-Api-Version': '2022-11-28',
  };
  if (token) headers.Authorization = `Bearer ${token}`;
  let res: Response;
  try {
    res = await (ctx.fetch ?? fetch)(`${base}/repos/${repo}/releases?per_page=100`, { headers });
  } catch (err) {
    throw fail.error('release lookup', err instanceof Error ? err.message : String(err), 'network');
  }
  if (!res.ok) {
    const kind: SourceFetchErrorKind =
      res.status === 401 || res.status === 403 ? 'auth' : res.status === 404 ? 'not-found' : 'unknown';
    const hint = kind === 'not-found' && !token ? ' (a private repository also answers 404 without a token)' : '';
    throw fail.error('release lookup', `GitHub API answered ${res.status} ${res.statusText}${hint}`, kind);
  }
  let releases: Release[];
  try {
    releases = (await res.json()) as Release[];
  } catch (err) {
    throw fail.error(
      'release lookup',
      `GitHub API answered with malformed JSON: ${err instanceof Error ? err.message : String(err)}`,
      'unknown',
    );
  }
  const tag = selectRelease(Array.isArray(releases) ? releases : [], def.release!);
  if (!tag) throw fail.error('release lookup', `no release matches "${def.release}"`, 'not-found');
  return tag;
}

function parseLsRemote(out: string): Map<string, string> {
  const refs = new Map<string, string>();
  for (const line of out.split(/\r?\n/)) {
    const [sha, ref] = line.split('\t');
    if (sha && ref && SHA_RE.test(sha)) refs.set(ref, sha.toLowerCase());
  }
  return refs;
}

/**
 * Resolve a definition's pin to a commit without fetching it. A `commit` pin
 * needs no network. `release` asks the GitHub API, then resolves its tag.
 */
export async function resolveCommit(
  def: SourceDefinition,
  chain: string[],
  ctx: FetchContext,
): Promise<string> {
  if (def.commit) return def.commit.toLowerCase();
  if (def.ref && SHA_RE.test(def.ref)) return def.ref.toLowerCase();

  const token = await getToken(ctx);
  const fail = new Failure(describeSource(chain, def, ctx.githubBase), token);
  const url = sourceUrl(def, ctx.githubBase);

  let patterns: string[];
  let preferred: string[];
  if (def.release) {
    const tag = await releaseTag(def, ctx, fail, token);
    patterns = [`refs/tags/${tag}`, `refs/tags/${tag}^{}`];
    preferred = [`refs/tags/${tag}^{}`, `refs/tags/${tag}`];
  } else if (def.tag) {
    patterns = [`refs/tags/${def.tag}`, `refs/tags/${def.tag}^{}`];
    preferred = [`refs/tags/${def.tag}^{}`, `refs/tags/${def.tag}`];
  } else if (def.branch) {
    patterns = [`refs/heads/${def.branch}`];
    preferred = patterns;
  } else if (def.ref) {
    const r = def.ref;
    patterns = [r, `${r}^{}`];
    preferred = [`${r}^{}`, r];
  } else {
    patterns = ['HEAD'];
    preferred = patterns;
  }

  // Run in the cache folder, not the process cwd: a checkout's .git/config
  // (GitHub Actions) can carry its own Authorization header.
  const what0 = 'could not resolve a commit';
  fsStep(fail, what0, () => fs.mkdirSync(ctx.cacheDir, { recursive: true }));
  const out = await runGit(ctx, fail, what0, url, ['ls-remote', url, ...patterns], ctx.cacheDir);
  const refs = parseLsRemote(out);
  for (const name of preferred) {
    const sha = refs.get(name);
    if (sha) return sha;
  }
  if (def.ref) {
    // ls-remote matches by suffix. Accept only `refs/<kind>/<ref>` (one
    // segment between), so `v1` never matches `refs/heads/team/v1`.
    const r = def.ref;
    const names = new Set<string>();
    for (const full of refs.keys()) {
      const base = full.replace(/\^\{\}$/, '');
      if (base.startsWith('refs/') && base.split('/').slice(2).join('/') === r && base.split('/').length === 2 + r.split('/').length) {
        names.add(base);
      }
    }
    if (names.size > 1) {
      throw fail.error(
        what0,
        `ref "${r}" is ambiguous; it matches ${[...names].sort().join(', ')}. Use the full ref name.`,
        'unknown',
      );
    }
    if (names.size === 1) {
      const base = [...names][0]!;
      const sha = refs.get(`${base}^{}`) ?? refs.get(base);
      if (sha) return sha;
    }
  }
  const what = def.release ? `release tag of "${def.release}"` : describePin(def);
  throw fail.error('could not resolve a commit', `${what} was not found in the remote`, 'not-found');
}

// ---------------------------------------------------------------------------
// Fetching a commit into the cache
// ---------------------------------------------------------------------------

/** Mark a cache folder as used now, so pruning leaves it alone. */
export function touchCommitDir(dir: string, now = new Date()): void {
  try {
    fs.utimesSync(dir, now, now);
  } catch {
    // A folder pruned by another process just fetches again next time.
  }
}

/** Run a filesystem step, turning a raw fs error into a source error. */
function fsStep(fail: Failure, what: string, fn: () => void): void {
  try {
    fn();
  } catch (err) {
    throw fail.error(what, `filesystem error: ${(err as Error).message}`, 'unknown');
  }
}

function tempName(): string {
  return `.tmp-${process.pid}-${randomBytes(4).toString('hex')}`;
}

/**
 * Make sure `<cacheDir>/<commit>` exists, fetching with `--depth 1` into a
 * temporary folder and renaming it into place. If another process got there
 * first, the temporary copy is discarded. `hintRef` is tried when the server
 * refuses to serve a bare SHA.
 */
export async function fetchCommit(
  def: SourceDefinition,
  chain: string[],
  commit: string,
  ctx: FetchContext,
  hintRef?: string,
): Promise<string> {
  commit = commit.toLowerCase();
  const target = path.join(ctx.cacheDir, commit);
  if (fs.existsSync(target)) {
    touchCommitDir(target);
    return target;
  }

  const token = await getToken(ctx);
  const fail = new Failure(describeSource(chain, def, ctx.githubBase), token);
  const url = sourceUrl(def, ctx.githubBase);
  const what = `could not fetch ${commit.slice(0, 12)}`;

  const tmp = path.join(ctx.cacheDir, tempName());
  fsStep(fail, what, () => {
    fs.mkdirSync(ctx.cacheDir, { recursive: true });
    fs.mkdirSync(tmp);
  });
  try {
    await runGit(ctx, fail, what, url, ['init', '-q'], tmp);
    try {
      await runGit(ctx, fail, what, url, ['fetch', '-q', '--depth', '1', url, commit], tmp);
    } catch (err) {
      if (!hintRef || (err as SourceFetchError).kind === 'auth' || (err as SourceFetchError).kind === 'network') {
        throw err;
      }
      await runGit(ctx, fail, what, url, ['fetch', '-q', '--depth', '1', url, hintRef], tmp);
      const head = (await runGit(ctx, fail, what, url, ['rev-parse', 'FETCH_HEAD^{commit}'], tmp)).trim().toLowerCase();
      if (head !== commit) {
        throw fail.error(what, `${hintRef} moved to ${head.slice(0, 12)} while fetching`, 'unknown');
      }
    }
    await runGit(ctx, fail, what, url, ['-c', 'advice.detachedHead=false', '-c', 'core.longpaths=true', 'checkout', '-q', 'FETCH_HEAD'], tmp);
    fsStep(fail, what, () => fs.rmSync(path.join(tmp, '.git'), { recursive: true, force: true, maxRetries: 3 }));
    try {
      fs.renameSync(tmp, target);
    } catch (err) {
      if (!fs.existsSync(target)) {
        throw fail.error(what, `could not move the fetched copy into the cache: ${(err as Error).message}`, 'unknown');
      }
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  } catch (err) {
    fs.rmSync(tmp, { recursive: true, force: true });
    throw err;
  }
  touchCommitDir(target);
  return target;
}

/**
 * Resolve a git or github definition to a folder holding its commit.
 * Pass `lockedCommit` to skip resolution (no network when it is cached).
 */
export async function resolveSource(
  def: SourceDefinition,
  chain: string[],
  ctx: FetchContext,
  lockedCommit?: string,
): Promise<ResolvedSource> {
  if (def.path !== undefined) throw new Error('resolveSource is for git and github sources');
  const commit = lockedCommit?.toLowerCase() ?? (await resolveCommit(def, chain, ctx));
  const hint = def.tag ? `refs/tags/${def.tag}` : def.branch ? `refs/heads/${def.branch}` : def.ref;
  const dir = await fetchCommit(def, chain, commit, ctx, hint);
  return { dir, commit };
}

// ---------------------------------------------------------------------------
// Pruning
// ---------------------------------------------------------------------------

export interface PruneOptions {
  maxAgeMs?: number;
  now?: number;
}

/**
 * Delete cached commit folders that are not in `keep` and have not been used
 * for 7 days, plus abandoned temporary folders older than a day. Returns the
 * names removed. Anything else in the folder is left alone.
 */
export function pruneCache(cacheDir: string, keep: Iterable<string>, options: PruneOptions = {}): string[] {
  const maxAge = options.maxAgeMs ?? CACHE_MAX_AGE_MS;
  const now = options.now ?? Date.now();
  const keepSet = new Set([...keep].map((c) => c.toLowerCase()));
  const removed: string[] = [];
  let names: string[];
  try {
    names = fs.readdirSync(cacheDir);
  } catch {
    return removed;
  }
  for (const name of names) {
    const isCommit = SHA_RE.test(name);
    const isTemp = name.startsWith('.tmp-');
    if (!isCommit && !isTemp) continue;
    if (isCommit && keepSet.has(name.toLowerCase())) continue;
    const full = path.join(cacheDir, name);
    try {
      // A leftover from an interrupted delete is garbage whatever its age.
      if (!name.startsWith('.tmp-del-')) {
        const age = now - fs.statSync(full).mtimeMs;
        if (age < (isTemp ? Math.min(maxAge, 24 * 60 * 60 * 1000) : maxAge)) continue;
      }
      let doomed = full;
      if (isCommit) {
        // Rename first: an interrupted delete then leaves `.tmp-del-*`, never a
        // half-deleted `<sha>/` that fetchCommit would trust.
        doomed = path.join(cacheDir, `.tmp-del-${randomBytes(4).toString('hex')}`);
        fs.renameSync(full, doomed);
        removed.push(name);
      }
      fs.rmSync(doomed, { recursive: true, force: true, maxRetries: 3 });
      if (!isCommit) removed.push(name);
    } catch {
      // Another process may be using or removing it; try again next load.
    }
  }
  return removed;
}
