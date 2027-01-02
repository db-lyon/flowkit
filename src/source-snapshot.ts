import { randomUUID } from 'node:crypto';
import { constants, type Stats } from 'node:fs';
import { lstat, mkdir, open, rename, unlink } from 'node:fs/promises';
import { dirname, isAbsolute, join } from 'node:path';

export const maxSnapshotBytes = 64 * 1024 * 1024;

function privateToUser(info: Stats): boolean {
  return !process.getuid || (info.uid === process.getuid() && !(info.mode & 0o077));
}

async function check(file: string, create: boolean) {
  if (!isAbsolute(file)) throw new Error('Use an absolute snapshot path');
  const directory = dirname(file);
  if (create) await mkdir(directory, { recursive: true, mode: 0o700 });
  const parent = await lstat(directory);
  if (!parent.isDirectory() || !privateToUser(parent)) throw new Error('Use a private snapshot directory');
  const info = await lstat(file).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (info && (!info.isFile() || info.nlink !== 1 || !privateToUser(info))) {
    throw new Error('Use a private regular file for the snapshot');
  }
  return info;
}

export async function readSnapshot(file: string): Promise<unknown> {
  try {
    const info = await check(file, false);
    if (!info || info.size > maxSnapshotBytes) return;
    const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    try {
      const actual = await handle.stat();
      if (actual.dev !== info.dev || actual.ino !== info.ino || actual.size !== info.size || !privateToUser(actual)) return;
      const bytes = Buffer.alloc(info.size + 1);
      const { bytesRead } = await handle.read(bytes);
      if (bytesRead === info.size) return JSON.parse(bytes.toString('utf8', 0, bytesRead));
    } finally {
      await handle.close();
    }
  } catch (error) {
    if (!(error instanceof SyntaxError) && (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

export async function writeSnapshot(file: string, data: unknown): Promise<void> {
  const json = JSON.stringify(data);
  if (Buffer.byteLength(json) > maxSnapshotBytes) throw new Error('Source snapshot exceeds 64 MiB');
  await check(file, true);
  const temp = join(dirname(file), randomUUID() + '.tmp');
  const handle = await open(temp, 'wx', 0o600);
  try {
    try {
      await handle.writeFile(json);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(temp, file);
  } finally {
    await unlink(temp).catch(error => {
      if (error.code !== 'ENOENT') throw error;
    });
  }
}
