/**
 * Absolute paths for every program agyp starts. A bare name would be resolved
 * through PATH, and on Windows through the current directory first, so a file
 * planted in a folder the owner runs agyp from could receive credentials on stdin.
 */
import { statSync } from 'node:fs';
import { delimiter, isAbsolute, join, win32 } from 'node:path';

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/** First `name` in an absolute PATH entry. Relative and empty entries (the current directory) are skipped. */
export function findOnPath(name: string): string | null {
  const names = process.platform === 'win32' ? [`${name}.exe`, name] : [name];
  for (const dir of (process.env.PATH ?? process.env.Path ?? '').split(delimiter)) {
    if (!dir || !isAbsolute(dir)) continue;
    for (const candidate of names) {
      const path = join(dir, candidate);
      if (isFile(path)) return path;
    }
  }
  return null;
}

function windowsSystem32(...parts: string[]): string {
  return win32.join(process.env.SystemRoot || process.env.SYSTEMROOT || 'C:\\Windows', 'System32', ...parts);
}

/** Windows PowerShell 5.1, which every supported Windows ships. */
export function powershellPath(): string {
  return windowsSystem32('WindowsPowerShell', 'v1.0', 'powershell.exe');
}

export function tasklistPath(): string {
  return windowsSystem32('tasklist.exe');
}

/** macOS keychain CLI. */
export const SECURITY_PATH = '/usr/bin/security';

export function psPath(): string {
  return ['/bin/ps', '/usr/bin/ps'].find(isFile) ?? '/bin/ps';
}
