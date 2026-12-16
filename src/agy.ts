/**
 * Everything that touches the live `agy` CLI: its single credential entry,
 * whether it is currently running, and launching it.
 *
 * `agy` uses one auth blob at a time, under keyring service `gemini`. Nothing
 * else about it is per-account: settings, history, skills, MCP config, and
 * trusted workspaces are all shared. Swapping that blob is therefore the whole
 * of "switching profiles".
 *
 * The blob sits in one of two slots. agy 1.5.30+ signs in with a "unified" Google
 * session (`"unified": true` in the blob) and keeps it apart from older sign-ins.
 * An empty marker file tells agy which slot to load; it never looks in the other one:
 *
 *   marker absent   account `antigravity`,          file `antigravity-oauth-token`
 *   marker present  account `antigravity-unified`,  file `antigravity-oauth-token-unified`
 *
 * The two kinds of token belong to different OAuth clients, so each blob always goes
 * back to the slot it came from, and the marker follows it. Google does not document
 * this; sources and the checks to repeat are in docs/security/research.md.
 */
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { constants as osConstants, homedir } from 'node:os';
import { join } from 'node:path';
import { CredentialError } from './args.js';
import { writeFileAtomic } from './fsutil.js';
import * as keyring from './keyring.js';
import { findOnPath, powershellPath, psPath, tasklistPath } from './syspath.js';

export const AGY_SERVICE = 'gemini';
export const AGY_ACCOUNT = 'antigravity';
/** Keyring account of a unified Google sign-in (the default since agy 1.5.30). */
export const AGY_UNIFIED_ACCOUNT = 'antigravity-unified';

/** agy's data directory: `GEMINI_CLI_DATA_DIR`, else `~/.gemini/antigravity-cli`. */
export function agyDataDir(): string {
  return process.env.GEMINI_CLI_DATA_DIR || join(homedir(), '.gemini', 'antigravity-cli');
}

/** agy's fallback token file, for the older or the unified sign-in. */
export function liveTokenFilePath(unified = false): string {
  return join(agyDataDir(), unified ? 'antigravity-oauth-token-unified' : 'antigravity-oauth-token');
}

/** Marker agy reads before the keyring; always in the home folder, whatever the data directory is. */
function keyringMarkerPath(): string {
  return join(homedir(), '.gemini', 'antigravity-unified-session');
}

/** Marker agy reads before the token files when it bypasses the keyring. */
function fileMarkerPath(): string {
  return join(agyDataDir(), 'antigravity-oauth-token-unified-session');
}

/** `AGY_UNIFIED_LOGIN`: unified sign-in is on unless set to something other than true, 1 or on. */
function unifiedLoginOn(): boolean {
  return ['', 'true', '1', 'on'].includes((process.env.AGY_UNIFIED_LOGIN ?? '').trim().toLowerCase());
}

/** Create or remove a marker. A failure is not reported here: callers read the live credential back. */
function setMarker(path: string, present: boolean): void {
  try {
    if (present) writeFileAtomic(path, '');
    else rmSync(path, { force: true });
  } catch {
    // See above.
  }
}

/** True when agy's own settings turn on AI credits overages (`"useG1Credits": true` at the top level). */
export function g1CreditsOn(): boolean {
  try {
    const settings = JSON.parse(readFileSync(join(agyDataDir(), 'settings.json'), 'utf8')) as unknown;
    return typeof settings === 'object' && settings !== null && (settings as { useG1Credits?: unknown }).useG1Credits === true;
  } catch {
    return false;
  }
}

/** True when `ps -Axo comm=` output lists the Antigravity desktop app's executable (macOS). */
export function antigravityAppIn(psOutput: string): boolean {
  return psOutput.split('\n').some((line) => line.includes('/Antigravity.app/Contents/MacOS/'));
}

/**
 * The Antigravity desktop app shares the account with agy, so switching under it would move
 * the app too. Checked on macOS only; other platforms report false.
 */
export function antigravityAppRunning(): boolean {
  if (process.platform !== 'darwin') return false;
  const list = spawnSync(psPath(), ['-Axo', 'comm='], { encoding: 'utf8' });
  return list.status === 0 && antigravityAppIn(list.stdout);
}

/** Shape of the blob `agy` writes. `expiry` is RFC3339 with offset. */
export interface AgyBlob {
  token: {
    access_token: string;
    token_type: string;
    refresh_token: string;
    expiry: string;
  };
  auth_method: string;
  /** Set by agy on a unified Google sign-in; decides the slot the blob belongs to. */
  unified?: boolean;
}

export function parseBlob(raw: string): AgyBlob {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error('credential blob is not JSON; agy may have changed its storage format');
  }
  if (!isAgyBlob(parsed)) {
    throw new Error('credential blob is missing token.refresh_token (unexpected agy format)');
  }
  return parsed;
}

export function isAgyBlob(value: unknown): value is AgyBlob {
  if (typeof value !== 'object' || value === null) return false;
  const token = (value as { token?: unknown }).token;
  if (typeof token !== 'object' || token === null) return false;
  const refresh = (token as { refresh_token?: unknown }).refresh_token;
  return typeof refresh === 'string' && refresh.length > 0;
}

/** Read the credential `agy` is currently authenticated with. */
export function readLive(): AgyBlob | null {
  const raw = readLiveRaw();
  return raw === null ? null : parseBlob(raw);
}

/** agy >= 1.5.18 skips the keyring entirely when this is set, so the keyring copy may be stale. */
export function forceFileStorage(): boolean {
  const v = process.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE?.trim().toLowerCase();
  return Boolean(v) && v !== '0' && v !== 'false';
}

/** The credential agy would load now. A credential in the other slot is ignored, as agy does. */
export function readLiveRaw(): string | null {
  const forced = forceFileStorage();
  const keyringUnified = unifiedLoginOn() && existsSync(keyringMarkerPath());
  if (!forced) {
    try {
      const raw = keyring.get(AGY_SERVICE, keyringUnified ? AGY_UNIFIED_ACCOUNT : AGY_ACCOUNT);
      if (raw) return raw;
    } catch {
      // Keyring unavailable; fallback to file
    }
  }
  const fileUnified = (!forced && keyringUnified) || (unifiedLoginOn() && existsSync(fileMarkerPath()));
  const tokenPath = liveTokenFilePath(fileUnified);
  if (existsSync(tokenPath)) {
    try {
      return readFileSync(tokenPath, 'utf8');
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * Install a credential in the slot it belongs to and point agy's marker at that slot; the
 * other slot is left as it is. When the keyring holds the credential (and agy is not forced
 * to file storage) no plaintext copy stays on disk: agy reads the keyring first, and a token
 * file left by an older agyp is removed. The file is written only as the fallback agy itself
 * uses. Callers verify with readLiveRaw().
 */
export function writeLive(raw: string): void {
  const unified = parseBlob(raw).unified === true; // also refuses anything agy could not read back
  if (unified && !unifiedLoginOn()) {
    throw new CredentialError(
      "this account uses agy's unified Google sign-in, which AGY_UNIFIED_LOGIN turns off in this shell, so agy would ignore it. " +
        'Turn it on again, then retry: unset AGY_UNIFIED_LOGIN',
    );
  }
  const forced = forceFileStorage();
  let inKeyring = false;
  try {
    keyring.set(AGY_SERVICE, unified ? AGY_UNIFIED_ACCOUNT : AGY_ACCOUNT, raw);
    inKeyring = true;
  } catch {
    // Keyring unavailable; the file fallback is written below
  }
  // The marker moves only after the credential is in place, so an interruption never selects an empty slot.
  if (inKeyring && !forced) {
    setMarker(keyringMarkerPath(), unified);
    removeTokenFiles();
    return;
  }
  try {
    writeFileAtomic(liveTokenFilePath(unified), raw);
  } catch {
    // Best-effort file fallback
  }
  setMarker(fileMarkerPath(), unified);
  if (inKeyring || !forced) setMarker(keyringMarkerPath(), unified);
}

/** Sign agy out: both slots and both markers, because a credential left in either could sign it in again. */
export function clearLive(): void {
  for (const account of [AGY_ACCOUNT, AGY_UNIFIED_ACCOUNT]) {
    try {
      keyring.del(AGY_SERVICE, account);
    } catch {
      // Ignore keyring failure
    }
  }
  removeTokenFiles();
  setMarker(keyringMarkerPath(), false);
}

/** Remove agy's fallback token files and their marker. */
function removeTokenFiles(): void {
  for (const path of [liveTokenFilePath(), liveTokenFilePath(true), fileMarkerPath()]) {
    try {
      rmSync(path, { force: true });
    } catch {
      // A stale copy we cannot remove; doctor reports it
    }
  }
}

/**
 * A running `agy` holds its token in memory and rewrites the keyring entry when
 * it refreshes. Swapping underneath it would let the old account's token
 * overwrite the profile we just activated. Callers must therefore refuse to switch
 * while it runs.
 */
export function agyRunning(): boolean {
  return runningAgy().length > 0;
}

/** The agy processes that hold a credential (every agy except the background updater). */
export function runningAgy(): AgyProcess[] {
  return agyProcesses().filter((proc) => !isBgUpdater(proc.args));
}

/**
 * agy downloads and swaps in new versions from a detached `--bg-updater` child.
 * It holds no token, so it must not block switching; however, it does hold agy's
 * update lock, so `agy update` fails with "update already in progress" until it exits.
 */
export function agyUpdating(): boolean {
  return agyProcesses().some((proc) => isBgUpdater(proc.args));
}

export function isBgUpdater(commandLine: string): boolean {
  return /\s--bg-updater\b/.test(commandLine);
}

export interface AgyProcess {
  pid: number;
  /** Terminal it runs in (e.g. a Herdr pane); undefined when detached. */
  tty?: string;
  args: string;
}

/** Every running agy process. */
function agyProcesses(): AgyProcess[] {
  if (process.platform === 'win32') {
    // Fast path: if tasklist finds no agy.exe, return [] instantly (~30ms)
    // without spawning powershell.exe (~600ms).
    const quick = spawnSync(tasklistPath(), ['/FI', 'IMAGENAME eq agy.exe', '/NH'], {
      encoding: 'utf8',
      windowsHide: true,
    });
    if (quick.status === 0 && !quick.stdout.toLowerCase().includes('agy.exe')) {
      return [];
    }

    const r = spawnSync(
      powershellPath(),
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', `Get-CimInstance Win32_Process -Filter "Name='agy.exe'" | ForEach-Object { "$($_.ProcessId) $($_.CommandLine)" }`],
      { encoding: 'utf8', windowsHide: true },
    );
    if (r.status !== 0) return [];
    return r.stdout
      .split(/\r?\n/)
      .map((line) => /^(\d+) (.*)$/.exec(line.trim()))
      .filter((m): m is RegExpExecArray => Boolean(m))
      .map((m) => ({ pid: Number(m[1]), args: m[2]! }));
  }
  // Match on the executable (comm), not the argument text: a path with spaces still counts,
  // and `agyp`, `onebridge` or `vim agy.ts` never do.
  const list = spawnSync(psPath(), ['-Ao', 'pid=,tty=,comm='], { encoding: 'utf8' });
  if (list.status !== 0) return [];
  const found = agyPidsIn(list.stdout);
  if (found.length === 0) return [];
  const argsOf = new Map<number, string>();
  const detail = spawnSync(psPath(), ['-o', 'pid=,args=', '-p', found.map((p) => p.pid).join(',')], { encoding: 'utf8' });
  for (const line of detail.stdout?.split('\n') ?? []) {
    const m = /^\s*(\d+)\s+(.*)$/.exec(line);
    if (m) argsOf.set(Number(m[1]), m[2]!.trim());
  }
  return found.map((p) => ({ ...p, args: argsOf.get(p.pid) ?? 'agy' }));
}

/** Pids (and terminals) of agy executables in `ps -Ao pid=,tty=,comm=` output. */
export function agyPidsIn(psOutput: string): { pid: number; tty?: string }[] {
  const found: { pid: number; tty?: string }[] = [];
  for (const line of psOutput.split('\n')) {
    const m = /^\s*(\d+)\s+(\S+)\s+(.+?)\s*$/.exec(line);
    if (!m) continue;
    const exe = m[3]!.split('/').pop();
    if (exe !== 'agy') continue;
    found.push({ pid: Number(m[1]), tty: m[2] === '??' || m[2] === '?' ? undefined : m[2] });
  }
  return found;
}

/** Absolute path of agy from an absolute PATH entry; never the current directory. */
export function agyPath(): string | null {
  return findOnPath('agy');
}

function requireAgyPath(): string {
  const exe = agyPath();
  if (!exe) throw new Error('could not launch agy: agy not found on PATH. Install it, then check: agyp doctor');
  return exe;
}

/** Installed agy version, e.g. "1.1.11". `agy --version` prints it and exits non-zero. */
export function agyVersion(): string | null {
  const exe = agyPath();
  if (!exe) return null;
  const r = spawnSync(exe, ['--version'], {
    encoding: 'utf8',
    windowsHide: true,
  });
  const first = `${r.stdout ?? ''}${r.stderr ?? ''}`.trim().split(/\r?\n/)[0]?.trim() ?? '';
  return /^\d+\.\d+/.test(first) ? first : null;
}

/**
 * What a carriage-return-redrawn line actually reads as once it settles: the
 * text after the last `\r`. Empty when the line held nothing but whitespace.
 */
export function finalFrame(raw: string): string {
  const line = (raw.split('\r').pop() ?? '').trimEnd();
  return line.trim() ? line : '';
}

/**
 * Run `agy` with its output captured instead of inherited, so our spinner owns
 * the terminal line while agy's real messages still get through. Async because
 * a spinner cannot tick through `spawnSync`.
 *
 * `onLine` only sees completed lines, and only what survives the last `\r` on
 * one; agy redraws its own spinner in place, so those frames collapse into the
 * final text and never reach the terminal.
 */
export function runAgyQuiet(
  args: string[],
  onLine?: (line: string) => void,
): Promise<{ code: number; output: string }> {
  return new Promise((resolve, reject) => {
    const exe = requireAgyPath();
    const child = spawn(exe, args, { windowsHide: true });
    let output = '';
    let buffer = '';

    const emit = (raw: string) => {
      const line = finalFrame(raw);
      if (line) onLine?.(line);
    };
    const collect = (d: Buffer) => {
      output += d.toString();
      buffer += d.toString();
      const parts = buffer.split('\n');
      buffer = parts.pop() ?? '';
      for (const part of parts) emit(part);
    };

    child.stdout.on('data', collect);
    child.stderr.on('data', collect);
    child.on('error', (e) => reject(new Error(`could not launch agy: ${e.message}`)));
    child.on('close', (code) => {
      if (buffer) emit(buffer);
      resolve({ code: code ?? 0, output });
    });
  });
}

/** Run `agy` attached to this terminal. Returns its exit code; 128 + signal when it was killed. */
export function launchAgy(args: string[], env?: NodeJS.ProcessEnv): number {
  const exe = requireAgyPath();
  const r = spawnSync(exe, args, { stdio: 'inherit', env });
  if (r.error) throw new Error(`could not launch agy: ${r.error.message}`);
  if (r.status !== null) return r.status;
  const signal = r.signal ? osConstants.signals[r.signal] : undefined;
  return signal ? 128 + signal : 1;
}
