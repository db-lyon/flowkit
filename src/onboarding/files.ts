import { chmod, link, lstat, mkdir, mkdtemp, readFile, realpath, rename, rmdir, unlink, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';

/** UTF-8 text at a relative path. Null denotes an absent file. */
export type FileChange = { path: string; before: string | null; after: string | null };
type Target = FileChange & { file: string };
type Update = { target: Target; temp: string; moved: boolean; installed: boolean };

function plan(root: string, changes: readonly FileChange[]): Target[] {
  const files = new Set<string>();
  const folders = new Set<string>();
  return changes.map(({ path, before, after }) => {
    const parts = path.split(/[\\/]/);
    if (parts.some(p => !p || /[<>:"|?*\x00-\x1f]|[. ]$/.test(p) || /^(?:\.git|git~\d+)$/i.test(p)
      || /^(?:con|aux|nul|prn|conin\$|conout\$|com[0-9¹²³]|lpt[0-9¹²³])(?:\.|$)/i.test(p))) {
      throw new Error('Expected a safe path relative to the project folder.');
    }
    const key = parts.join('/').normalize().toLowerCase();
    if (files.has(key) || folders.has(key)) throw new Error('Overlapping paths in the file plan.');
    files.add(key);
    for (let i = key.indexOf('/'); i !== -1; i = key.indexOf('/', i + 1)) {
      const prefix = key.slice(0, i);
      if (files.has(prefix)) throw new Error('Overlapping paths in the file plan.');
      folders.add(prefix);
    }
    for (const text of [before, after]) {
      if (text !== null && (typeof text !== 'string' || Buffer.from(text).toString() !== text)) {
        throw new Error('Expected UTF-8 text or null.');
      }
    }
    return { path, file: join(root, ...parts), before, after };
  });
}

function stat(file: string) {
  return lstat(file).catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return undefined;
  });
}

async function check(file: string, expected: string | null) {
  const info = await stat(file);
  if (expected === null && !info) return;
  if (!info?.isFile() || expected === null || info.size !== Buffer.byteLength(expected)
      || !(await readFile(file)).equals(Buffer.from(expected))) {
    throw new Error('File changed since planning. Review the plan again.');
  }
  return info;
}

async function parents(root: string, target: Target, created?: string[]) {
  let folder = root;
  for (const part of target.path.split(/[\\/]/).slice(0, -1)) {
    folder = join(folder, part);
    const info = await stat(folder);
    if (!info) {
      if (!created) return;
      await mkdir(folder);
      created.push(folder);
    } else if (!info.isDirectory()) throw new Error('The plan crosses a link or a file.');
  }
}

async function install(target: Target, updates: Update[], signal?: AbortSignal) {
  const { file, before, after } = target;
  const temp = await mkdtemp(join(dirname(file), '.onboarding-'));
  const update: Update = { target, temp, moved: false, installed: false };
  updates.push(update);
  const staged = join(temp, 'staged');
  const backup = join(temp, 'original');
  if (after !== null) await writeFile(staged, after, { flag: 'wx', mode: 0o600 });
  const info = await check(file, before);
  if (info && after !== null) await chmod(staged, info.mode & 0o777);
  if (info) {
    // Make sure this filesystem supports exclusive restoration before moving any original.
    const probe = join(temp, 'probe');
    await link(file, probe);
    await unlink(probe);
  }
  signal?.throwIfAborted();
  if (before !== null) {
    await rename(file, backup);
    update.moved = true;
    // A concurrent edit must survive even if it arrived between checking and moving.
    await check(backup, before);
  }
  if (after !== null) {
    // A hard link publishes complete data and fails if another writer has claimed the path.
    await link(staged, file);
    update.installed = true;
  }
}

async function rollback({ target: { file, after }, temp, installed, moved }: Update) {
  if (installed) {
    const info = await check(file, after);
    const staged = await lstat(join(temp, 'staged'));
    if (!info || info.dev !== staged.dev || info.ino !== staged.ino) throw new Error('Concurrent edit during rollback.');
    await unlink(file);
  }
  if (moved) await link(join(temp, 'original'), file);
}

async function discard({ temp, moved, target }: Update) {
  if (target.after !== null && await stat(join(temp, 'staged'))) await unlink(join(temp, 'staged'));
  if (moved) await unlink(join(temp, 'original'));
  await rmdir(temp);
}

/**
 * Check the complete plan before writing. Dry runs validate and return the same changed paths.
 * The project root must already exist. Failed writes restore earlier files in reverse order.
 * If another writer prevents restoration, the original stays in the reported backup directory.
 */
export async function applyFilePlan(directory: string, changes: readonly FileChange[],
  options: { dryRun?: boolean; signal?: AbortSignal } = {}): Promise<string[]> {
  const { dryRun, signal } = options;
  signal?.throwIfAborted();
  const path = resolve(directory);
  if (!(await lstat(path)).isDirectory()) throw new Error('Expected a project directory without links.');
  const root = await realpath(path);
  const targets = plan(root, changes);
  for (const target of targets) {
    await parents(root, target);
    await check(target.file, target.before);
    signal?.throwIfAborted();
  }
  const pending = targets.filter(t => t.before !== t.after);
  if (!dryRun) await commit(root, pending, signal);
  return pending.map(t => t.path);
}

async function commit(root: string, targets: Target[], signal?: AbortSignal) {
  const created: string[] = [];
  const updates: Update[] = [];
  try {
    for (const target of targets) {
      signal?.throwIfAborted();
      await parents(root, target, created);
      await install(target, updates, signal);
    }
    signal?.throwIfAborted();
  } catch (error) {
    const failures: Error[] = [];
    for (const update of updates.reverse()) {
      try {
        await rollback(update);
        await discard(update);
      } catch {
        failures.push(new Error('Check the backup directory ' + update.temp));
      }
    }
    for (const dir of created.reverse()) {
      try { await rmdir(dir); } catch { /* Leave any new files in place. */ }
    }
    if (failures.length) throw new AggregateError([error, ...failures], 'Could not restore every file.');
    throw error;
  }
  for (const update of updates) await discard(update);
}
