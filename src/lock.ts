/**
 * One agyp command at a time may touch the live agy credential or the saved ones.
 *
 * The lock is `<vault>/.lock`, created with O_EXCL and holding the owner's pid. A lock whose
 * pid is gone (crash, kill -9, closed terminal) is stale and is taken over. Read-only commands
 * never wait for it; they only skip crash recovery while another command holds it, because
 * that command's `_switch` backup is in flight, not abandoned.
 */
import { randomBytes } from 'node:crypto';
import { closeSync, openSync, readFileSync, rmSync, statSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { BusyError } from './args.js';
import { ensurePrivateDir } from './fsutil.js';
import { humanDuration } from './render.js';
import { vaultDir } from './vault.js';

interface LockInfo {
  pid: number;
  token: string;
  command: string;
  startedAt: string;
}

/** An unreadable lock younger than this may still be being written by its creator. */
const UNREADABLE_GRACE_MS = 5_000;

export function lockPath(): string {
  return join(vaultDir(), '.lock');
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function readLock(): LockInfo | null {
  try {
    const parsed = JSON.parse(readFileSync(lockPath(), 'utf8')) as Partial<LockInfo>;
    if (typeof parsed.pid !== 'number') return null;
    return {
      pid: parsed.pid,
      token: typeof parsed.token === 'string' ? parsed.token : '',
      command: typeof parsed.command === 'string' ? parsed.command : 'an agyp command',
      startedAt: typeof parsed.startedAt === 'string' ? parsed.startedAt : '',
    };
  } catch {
    return null;
  }
}

/** The live holder of the lock, or null when there is none or it is stale. */
export function lockHolder(now = Date.now()): LockInfo | null {
  let mtime: number;
  try {
    mtime = statSync(lockPath()).mtimeMs;
  } catch {
    return null;
  }
  const info = readLock();
  if (info) return pidAlive(info.pid) ? info : null;
  return now - mtime < UNREADABLE_GRACE_MS ? { pid: 0, token: '', command: 'an agyp command', startedAt: '' } : null;
}

/** Take the lock, or return null when a live owner holds it. Returns the release function. */
export function tryLock(command: string): (() => void) | null {
  ensurePrivateDir(vaultDir());
  const token = randomBytes(8).toString('hex');
  const payload = JSON.stringify({ pid: process.pid, token, command, startedAt: new Date().toISOString() });
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(lockPath(), 'wx', 0o600);
      try {
        writeSync(fd, payload);
      } finally {
        closeSync(fd);
      }
      return () => {
        if (readLock()?.token === token) rmSync(lockPath(), { force: true });
      };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
      if (lockHolder()) return null;
      rmSync(lockPath(), { force: true }); // stale: its owner is gone
    }
  }
  return null;
}

/** Message for a refused command, ending with the command to run again. */
export function busyError(retry: string, now = Date.now()): BusyError {
  const holder = lockHolder(now);
  const since = holder?.startedAt ? Date.parse(holder.startedAt) : NaN;
  const detail = holder
    ? ` (${holder.command}${holder.pid ? `, pid ${holder.pid}` : ''}${Number.isFinite(since) ? `, started ${humanDuration(now - since)} ago` : ''})`
    : '';
  return new BusyError(`another agyp command is running${detail}. Wait for it to finish, then run: ${retry}`);
}

/** Run `fn` holding the lock; refuse at once when another command holds it. */
export async function withLock<T>(command: string, retry: string, fn: () => Promise<T> | T): Promise<T> {
  const release = tryLock(command);
  if (!release) throw busyError(retry);
  try {
    return await fn();
  } finally {
    release();
  }
}
