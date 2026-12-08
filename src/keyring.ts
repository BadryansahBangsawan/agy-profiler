/**
 * Cross-platform OS keyring access.
 *
 * Every secret this tool touches lives in the OS keyring when one is available: the live
 * `agy` credential and our saved profiles. Secrets reach the helper programs on stdin,
 * never in argv or the environment, and every helper is started by absolute path.
 * Without a keyring, callers fall back to owner-only files (see vault.ts and agy.ts).
 *
 * The (service, account) -> backend mapping matches how `agy` (Go, via
 * zalando/go-keyring) stores its own credential, so we can read and write the
 * exact same entry it does:
 *
 *   Windows  Credential Manager, generic credential, TargetName `service:account`
 *   Linux    Secret Service (libsecret), attributes {service, username}
 *   macOS    Keychain generic password, -s service -a account
 */
import { spawnSync, type SpawnSyncReturns } from 'node:child_process';
import { findOnPath, powershellPath, SECURITY_PATH } from './syspath.js';

export class KeyringError extends Error {}

/** PowerShell + inline C# P/Invoke. Windows has no CLI that can read a credential blob. */
const PS_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public class AgypCred {
  [DllImport("advapi32.dll", CharSet=CharSet.Unicode, SetLastError=true)] static extern bool CredReadW(string t, uint ty, uint f, out IntPtr c);
  [DllImport("advapi32.dll", CharSet=CharSet.Unicode, SetLastError=true)] static extern bool CredWriteW(ref CREDENTIAL c, uint f);
  [DllImport("advapi32.dll", CharSet=CharSet.Unicode, SetLastError=true)] static extern bool CredDeleteW(string t, uint ty, uint f);
  [DllImport("advapi32.dll")] static extern void CredFree(IntPtr b);
  [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)]
  public struct CREDENTIAL {
    public uint Flags; public uint Type; public string TargetName; public string Comment;
    public long LastWritten; public uint CredentialBlobSize; public IntPtr CredentialBlob;
    public uint Persist; public uint AttributeCount; public IntPtr Attributes;
    public string TargetAlias; public string UserName;
  }
  public static byte[] Read(string target) {
    IntPtr p;
    if (!CredReadW(target, 1, 0, out p)) return null;
    try {
      CREDENTIAL c = (CREDENTIAL)Marshal.PtrToStructure(p, typeof(CREDENTIAL));
      byte[] b = new byte[c.CredentialBlobSize];
      if (c.CredentialBlobSize > 0) Marshal.Copy(c.CredentialBlob, b, 0, (int)c.CredentialBlobSize);
      return b;
    } finally { CredFree(p); }
  }
  public static void Write(string target, string user, byte[] blob) {
    CREDENTIAL c = new CREDENTIAL();
    c.Type = 1; c.TargetName = target; c.UserName = user; c.Persist = 2;
    c.CredentialBlobSize = (uint)blob.Length;
    IntPtr h = Marshal.AllocHGlobal(blob.Length);
    try {
      Marshal.Copy(blob, 0, h, blob.Length);
      c.CredentialBlob = h;
      if (!CredWriteW(ref c, 0)) throw new Exception("CredWrite failed: " + Marshal.GetLastWin32Error());
    } finally { Marshal.FreeHGlobal(h); }
  }
  public static bool Delete(string target) { return CredDeleteW(target, 1, 0); }
}
"@
switch ($env:AGYP_ACTION) {
  'read' {
    $b = [AgypCred]::Read($env:AGYP_TARGET)
    if ($null -eq $b) { Write-Output 'NULL' } else { Write-Output ([Convert]::ToBase64String($b)) }
  }
  'write' {
    $in = [Console]::In.ReadToEnd().Trim()
    [AgypCred]::Write($env:AGYP_TARGET, $env:AGYP_USER, [Convert]::FromBase64String($in))
    Write-Output 'OK'
  }
  'delete' {
    $null = [AgypCred]::Delete($env:AGYP_TARGET)
    Write-Output 'OK'
  }
}
`;

/** Windows Credential Manager target name, same scheme go-keyring uses. */
export function winTarget(service: string, account: string): string {
  return `${service}:${account}`;
}

function fail(what: string, r: SpawnSyncReturns<string>): never {
  // Never stdout: on a read it is the secret, and a helper may echo its input.
  const detail = (r.stderr || r.error?.message || '').trim();
  throw new KeyringError(`${what}: ${detail || `exit ${r.status}`}`);
}

// ponytail: one PowerShell spawn per operation (~400ms of Add-Type). A CLI does a
// handful of these per run. Swap for a native module only if that ever matters.
function ps(action: 'read' | 'write' | 'delete', target: string, account: string, secret?: string) {
  return spawnSync(
    powershellPath(),
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', PS_SCRIPT],
    {
      input: secret === undefined ? '' : Buffer.from(secret, 'utf8').toString('base64'),
      env: { ...process.env, AGYP_ACTION: action, AGYP_TARGET: target, AGYP_USER: account },
      encoding: 'utf8',
      windowsHide: true,
      maxBuffer: 8 * 1024 * 1024,
    },
  );
}

function run(cmd: string, args: string[], input?: string) {
  return spawnSync(cmd, args, { input, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 });
}

function secretTool(): string {
  const path = findOnPath('secret-tool');
  if (!path) throw missingBackend('secret-tool');
  return path;
}

/** A newline in a name would start a new command in the line-based `security -i` input. */
function checkNames(service: string, account: string): void {
  if (/[\u0000-\u001f\u007f]/.test(service + account)) {
    throw new KeyringError('keyring service and account names must not contain control characters');
  }
}

function missingBackend(cmd: string): KeyringError {
  const hint =
    cmd === 'secret-tool'
      ? 'install libsecret-tools (Debian/Ubuntu: apt install libsecret-tools, Fedora: dnf install libsecret) and make sure a keyring daemon (gnome-keyring / kwallet) is running'
      : `${cmd} could not be started`;
  return new KeyringError(`keyring backend unavailable: ${hint}`);
}

export function get(service: string, account: string): string | null {
  checkNames(service, account);
  if (process.platform === 'win32') {
    const r = ps('read', winTarget(service, account), account);
    if (r.status !== 0) fail('credential read failed', r);
    const out = r.stdout.trim();
    return out === 'NULL' ? null : Buffer.from(out, 'base64').toString('utf8');
  }
  if (process.platform === 'darwin') {
    const r = run(SECURITY_PATH, ['find-generic-password', '-s', service, '-a', account, '-w']);
    if (r.error) throw missingBackend('security');
    if (r.status !== 0) return null; // 44 = not found
    return decodeGoKeyring(r.stdout.replace(/\n$/, ''));
  }
  const r = run(secretTool(), ['lookup', 'service', service, 'username', account]);
  if (r.error) throw missingBackend('secret-tool');
  if (r.status !== 0) {
    const err = (r.stderr || '').trim();
    if (err) throw new KeyringError(`secret-tool lookup failed: ${err}`);
    return null;
  }
  return r.stdout.replace(/\n$/, '');
}

export function set(service: string, account: string, secret: string): void {
  checkNames(service, account);
  if (secret.includes('\n')) throw new KeyringError('secret must be single-line');
  if (process.platform === 'win32') {
    const r = ps('write', winTarget(service, account), account, secret);
    if (r.status !== 0) fail('credential write failed', r);
    return;
  }
  if (process.platform === 'darwin') {
    // Same as go-keyring (what agy uses): hex-encode and feed `security -i` over
    // stdin, so the secret never shows up in `ps` and needs no quoting.
    const hex = GO_KEYRING_HEX + Buffer.from(secret, 'utf8').toString('hex');
    const r = run(SECURITY_PATH, ['-i'], `add-generic-password -U -s ${shQuote(service)} -a ${shQuote(account)} -w ${hex}\n`);
    if (r.error) throw missingBackend('security');
    if (r.status !== 0) fail('keychain write failed', r);
    return;
  }
  const r = run(
    secretTool(),
    ['store', '--label', `${service}:${account}`, 'service', service, 'username', account],
    `${secret}\n`,
  );
  if (r.error) throw missingBackend('secret-tool');
  if (r.status !== 0) fail('secret-tool store failed', r);
}

const GO_KEYRING_HEX = 'go-keyring-encoded:';
const GO_KEYRING_B64 = 'go-keyring-base64:';

/** Undo go-keyring's macOS encoding (hex now, base64 in older versions). Plain values pass through. */
export function decodeGoKeyring(value: string): string {
  if (value.startsWith(GO_KEYRING_HEX)) return Buffer.from(value.slice(GO_KEYRING_HEX.length), 'hex').toString('utf8');
  if (value.startsWith(GO_KEYRING_B64)) return Buffer.from(value.slice(GO_KEYRING_B64.length), 'base64').toString('utf8');
  return value;
}

function shQuote(s: string): string {
  return `'${s.replace(/'/g, `'"'"'`)}'`;
}

export function del(service: string, account: string): void {
  checkNames(service, account);
  if (process.platform === 'win32') {
    const r = ps('delete', winTarget(service, account), account);
    if (r.status !== 0) fail('credential delete failed', r);
    return;
  }
  if (process.platform === 'darwin') {
    const r = run(SECURITY_PATH, ['delete-generic-password', '-s', service, '-a', account]);
    if (r.error) throw missingBackend('security');
    // 44: the item was already gone. Anything else left the secret in the keychain.
    if (r.status !== 0 && r.status !== 44) fail('keychain delete failed', r);
    return;
  }
  const r = run(secretTool(), ['clear', 'service', service, 'username', account]);
  if (r.error) throw missingBackend('secret-tool');
  if (r.status !== 0) {
    const err = (r.stderr || '').trim();
    if (err) throw new KeyringError(`secret-tool clear failed: ${err}`);
  }
}

/** True when the platform's keyring backend is reachable. Used by `agyp doctor`. */
export function backendAvailable(): { ok: boolean; detail: string } {
  try {
    get('agy-profiler', '_probe');
    return { ok: true, detail: backendName() };
  } catch (err) {
    const raw = err instanceof Error ? err.message : String(err);
    if (raw.includes('org.freedesktop.secrets')) {
      return { ok: false, detail: 'Secret Service daemon not running' };
    }
    return { ok: false, detail: raw };
  }
}

export function backendName(): string {
  if (process.platform === 'win32') return 'Windows Credential Manager';
  if (process.platform === 'darwin') return 'macOS Keychain';
  return 'Secret Service (libsecret)';
}
