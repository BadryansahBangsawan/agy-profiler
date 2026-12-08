/**
 * How keyring helpers are started. child_process is mocked: no real keychain,
 * Secret Service or PowerShell is ever run.
 */
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

const spawnSync = vi.hoisted(() => vi.fn());
vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:child_process')>()),
  spawnSync,
}));

import * as keyring from '../src/keyring.js';

const host = process.platform;
const dirs: string[] = [];

function onPlatform(platform: NodeJS.Platform): void {
  Object.defineProperty(process, 'platform', { value: platform, configurable: true });
}

/** A directory holding an executable file called `name`. */
function binDir(name: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'agyp-bin-'));
  dirs.push(dir);
  writeFileSync(join(dir, name), '#!/bin/sh\nexit 0\n');
  chmodSync(join(dir, name), 0o755);
  return dir;
}

const ok = (stdout = '') => ({ status: 0, stdout, stderr: '' });

afterEach(() => {
  onPlatform(host);
  spawnSync.mockReset();
  vi.unstubAllEnvs();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('keyring helpers are started by absolute path', () => {
  it('runs the macOS keychain tool from /usr/bin', () => {
    onPlatform('darwin');
    spawnSync.mockReturnValue(ok());

    keyring.set('agy-profiler', 'a@example.com', 'secret');
    keyring.get('agy-profiler', 'a@example.com');
    keyring.del('agy-profiler', 'a@example.com');

    expect(spawnSync.mock.calls.map((call) => call[0])).toEqual(['/usr/bin/security', '/usr/bin/security', '/usr/bin/security']);
  });

  it('runs Windows PowerShell from System32, never by bare name', () => {
    onPlatform('win32');
    vi.stubEnv('SystemRoot', 'C:\\Windows');
    spawnSync.mockReturnValue(ok('OK'));

    keyring.set('agy-profiler', 'a@example.com', 'secret');

    expect(spawnSync.mock.calls[0]?.[0]).toBe('C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
  });

  it('runs secret-tool only from an absolute PATH entry', () => {
    onPlatform('linux');
    const planted = binDir('secret-tool');
    const real = binDir('secret-tool');
    // Run from the planted folder so "." is a relative entry on every OS and drive layout.
    const cwd = process.cwd();
    process.chdir(planted);
    vi.stubEnv('PATH', ['.', real].join(delimiter));
    spawnSync.mockReturnValue(ok());

    try {
      keyring.set('agy-profiler', 'a@example.com', 'secret');
    } finally {
      process.chdir(cwd);
    }

    expect(spawnSync.mock.calls[0]?.[0]).toBe(join(real, 'secret-tool'));
  });
});

describe('keyring input and errors', () => {
  it('refuses a service or account with a control character before starting any helper', () => {
    onPlatform('darwin');

    expect(() => keyring.set('agy-profiler', 'a@example.com\ndelete-keychain login.keychain', 's')).toThrow(keyring.KeyringError);
    expect(() => keyring.get('agy-profiler\r', 'a@example.com')).toThrow(keyring.KeyringError);
    expect(() => keyring.del('agy-profiler', 'a@example.com\u0000')).toThrow(keyring.KeyringError);
    expect(spawnSync).not.toHaveBeenCalled();
  });

  it('reports a macOS keychain delete that failed, but not an item that was already gone', () => {
    onPlatform('darwin');
    spawnSync.mockReturnValueOnce({ status: 44, stdout: '', stderr: 'The specified item could not be found in the keychain.' });
    expect(() => keyring.del('agy-profiler', 'a@example.com')).not.toThrow();

    spawnSync.mockReturnValueOnce({ status: 1, stdout: '', stderr: 'User interaction is not allowed.' });
    expect(() => keyring.del('agy-profiler', 'a@example.com')).toThrow(/keychain delete failed/);
  });

  it('never copies helper standard output into an error message', () => {
    onPlatform('darwin');
    spawnSync.mockReturnValue({ status: 1, stdout: 'go-keyring-encoded:736563726574', stderr: '' });

    expect(() => keyring.set('agy-profiler', 'a@example.com', 'secret')).toThrow(keyring.KeyringError);
    expect(() => keyring.set('agy-profiler', 'a@example.com', 'secret')).not.toThrow(/go-keyring-encoded/);
  });
});
