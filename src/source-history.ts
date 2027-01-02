import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import { lstat, mkdir, mkdtemp, open, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, win32 } from 'node:path';
import { promisify } from 'node:util';

const execute = promisify(execFile);
export type SourceCommit = { id: string; date: string; subject: string };

async function copyBoundary(path: string, dir: string, hash: RegExp) {
  const info = await lstat(path).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (!info) return;
  if (!info.isFile() || info.size > 1024 * 1024) throw new Error('Invalid shallow history');
  const source = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const data = Buffer.alloc(info.size + 1);
    const { bytesRead } = await source.read(data);
    const ids = data.toString('utf8', 0, bytesRead).replace(/\r?\n$/, '').split(/\r?\n/);
    if (bytesRead !== info.size || !ids.every(id => hash.test(id))) throw new Error('Invalid shallow history');
    await writeFile(join(dir, 'shallow'), ids.join('\n') + '\n');
  } finally {
    await source.close();
  }
}

/** Read a bounded history of literal paths, including files in linked worktrees. */
export async function gitFileHistory(
  root: string, path: string | readonly string[], limit: number, signal?: AbortSignal,
): Promise<SourceCommit[]> {
  signal?.throwIfAborted();
  if (!Number.isSafeInteger(limit) || limit < 1) return [];
  const paths = typeof path === 'string' ? [path] : path;
  if (!paths.length) return [];
  if (paths.some(file => !file || win32.parse(file).root || /[\0\r\n]/.test(file)
    || file.split(/[\\/]/).some(part => !part || part === '.' || part === '..'))) {
    throw new Error('Expected a project-relative file path');
  }
  const env = {
    PATH: process.env.PATH, SystemRoot: process.env.SystemRoot,
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_NO_REPLACE_OBJECTS: '1',
    GIT_ALLOW_PROTOCOL: '', GIT_NO_LAZY_FETCH: '1', GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0',
  };
  const options = { signal, timeout: 5000, windowsHide: true, maxBuffer: 1024 * 1024 };
  // Resolve linked worktrees with Git. Run log against only the object database,
  // keeping repository config, hooks and refs out of the history reader.
  const metadata = await execute('git', [
    '--no-pager', '-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null',
    'rev-parse', '--show-prefix', '--show-object-format', '--path-format=absolute',
    '--git-path', 'objects', '--verify', 'HEAD',
  ], { ...options, cwd: root, env });
  const [prefix, format, objects, head, tail, extra] = metadata.stdout.split(/\r?\n/);
  const hash = format === 'sha256' ? /^[0-9a-f]{64}$/ : /^[0-9a-f]{40}$/;
  if ((format !== 'sha1' && format !== 'sha256') || !objects || !isAbsolute(objects)
    || !hash.test(head) || tail !== '' || extra !== undefined) throw new Error('Invalid Git repository metadata');
  const dir = await mkdtemp(join(tmpdir(), 'flowkit-history-'));
  try {
    await mkdir(join(dir, 'refs'));
    await copyBoundary(join(dirname(objects), 'shallow'), dir, hash);
    await writeFile(join(dir, 'HEAD'), head + '\n');
    if (format === 'sha256') {
      await writeFile(join(dir, 'config'), '[core]\nrepositoryformatversion = 1\n[extensions]\nobjectFormat = sha256\n');
    }
    const { stdout } = await execute('git', [
      '--no-pager', '--literal-pathspecs', 'log', '--no-patch', '--no-show-signature', '--no-notes',
      '--no-ext-diff', '--no-textconv', '--no-renames', '--no-color', '--no-decorate',
      '--max-count=' + Math.min(101, limit), '-z', '--format=%H%x00%cI%x00%s', 'HEAD', '--',
      ...paths.map(file => prefix + (process.platform === 'win32' ? file.replaceAll('\\', '/') : file)),
    ], { ...options, cwd: dir, env: { ...env, GIT_DIR: dir, GIT_OBJECT_DIRECTORY: objects } });
    const parts = stdout.split('\0');
    const commits: SourceCommit[] = [];
    if (parts.pop() !== '' || parts.length % 3) throw new Error('Invalid Git history');
    for (let i = 0; i < parts.length; i += 3) {
      const [id, date, subject] = parts.slice(i, i + 3);
      if (!hash.test(id) || !Number.isFinite(Date.parse(date))) throw new Error('Invalid Git commit');
      commits.push({ id, date, subject });
    }
    return commits;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
