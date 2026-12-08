/**
 * File writes for everything under the vault directory: private (0700 dir, 0600 file) and
 * atomic (temp file in the same directory, then rename), so a crash, a full disk or a
 * concurrent reader never sees half a file.
 */
import { randomBytes } from 'node:crypto';
import { chmodSync, mkdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';

/** Create the directory (0700) or tighten an existing one that is group/world accessible. */
export function ensurePrivateDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (process.platform === 'win32') return;
  try {
    if ((statSync(dir).mode & 0o077) !== 0) chmodSync(dir, 0o700);
  } catch {
    // Not ours to change (e.g. a shared parent); the files themselves stay 0600.
  }
}

/** Write a file in the vault directory: private directory, atomic 0600 file. */
export function writePrivateFile(path: string, data: string): void {
  ensurePrivateDir(dirname(path));
  writeFileAtomic(path, data);
}

/**
 * Replace `path` with `data` in one step (0600). Throws and leaves the old file untouched on
 * failure. Creates a missing directory as 0700 but never changes an existing one's mode.
 */
export function writeFileAtomic(path: string, data: string): void {
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = join(dir, `.${basename(path)}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`);
  try {
    writeFileSync(tmp, data, { mode: 0o600, flag: 'wx' });
    renameSync(tmp, path);
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
}
