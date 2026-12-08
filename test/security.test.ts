/**
 * Regression tests for the security hardening in 0.7.0. Each test failed on 0.6.1.
 * Fake keyring (an in-memory map or a file store) and fake agy; the real keyring and
 * the real agy are never touched.
 */
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as agy from '../src/agy.js';
import { main } from '../src/index.js';
import * as keyring from '../src/keyring.js';
import type { Snapshot } from '../src/usage.js';
import * as vault from '../src/vault.js';

const emails = ['a@example.com', 'b@example.com', 'c@example.com'];
const blob = (email: string) => JSON.stringify({ token: { refresh_token: email, access_token: 'old' }, extra: 1 });
const quota = (email: string, fraction = 0): Snapshot => ({
  email,
  models: [],
  quotaGroups: [
    {
      displayName: 'Quota',
      buckets: [{ bucketId: 'weekly', displayName: 'Weekly', window: 'weekly', remainingFraction: fraction }],
    },
  ],
});

let home: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'agyp-sec-'));
  vi.stubEnv('AGYP_HOME', home);
  vi.stubEnv('GEMINI_CLI_DATA_DIR', home);
  vi.stubEnv('NO_COLOR', '1');
  vi.spyOn(agy, 'agyRunning').mockReturnValue(false);
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

/** A working OS keyring, backed by a map. */
function workingKeyring(): Map<string, string> {
  const store = new Map<string, string>();
  vi.stubEnv('AGY_CLI_FORCE_FILE_TOKEN_STORAGE', '');
  vi.spyOn(keyring, 'get').mockImplementation((service, account) => store.get(`${service}/${account}`) ?? null);
  vi.spyOn(keyring, 'set').mockImplementation((service, account, secret) => {
    store.set(`${service}/${account}`, secret);
  });
  vi.spyOn(keyring, 'del').mockImplementation((service, account) => {
    store.delete(`${service}/${account}`);
  });
  vi.spyOn(keyring, 'backendAvailable').mockReturnValue({ ok: true, detail: 'test keyring' });
  return store;
}

/** No usable keyring: agy and agyp both fall back to files. */
function fileStore(): void {
  vi.stubEnv('AGY_CLI_FORCE_FILE_TOKEN_STORAGE', '1');
  vi.spyOn(keyring, 'get').mockReturnValue(null);
  vi.spyOn(keyring, 'set').mockImplementation(() => { throw new Error('test file store'); });
  vi.spyOn(keyring, 'del').mockImplementation(() => { throw new Error('test file store'); });
}

function seed(labels: string[] = ['PRO-1', 'PRO-2', 'PRO-3']): void {
  vault.saveIndex({
    version: 1,
    profiles: emails.map((email, i) => ({ email, addedAt: '', fingerprint: vault.fingerprint(email), label: labels[i] })),
  });
  for (const email of emails) vault.setSecret(email, blob(email));
  agy.writeLive(blob(emails[0]!));
}

describe('the live credential at rest', () => {
  it('keeps no plaintext copy of the live credential when the keyring holds it', () => {
    const store = workingKeyring();

    agy.writeLive(blob(emails[1]!));

    expect(store.get(`${agy.AGY_SERVICE}/${agy.AGY_ACCOUNT}`)).toBe(blob(emails[1]!));
    expect(existsSync(agy.liveTokenFilePath())).toBe(false);
    expect(agy.readLiveRaw()).toBe(blob(emails[1]!));
  });

  it('removes a plaintext copy left by an older agyp once the keyring holds the live credential', () => {
    workingKeyring();
    writeFileSync(agy.liveTokenFilePath(), blob(emails[0]!), { mode: 0o600 });

    agy.writeLive(blob(emails[1]!));

    expect(existsSync(agy.liveTokenFilePath())).toBe(false);
    expect(agy.readLiveRaw()).toBe(blob(emails[1]!));
  });

  it('still writes the token file when the keyring is unavailable or agy is forced to file storage', () => {
    fileStore();

    agy.writeLive(blob(emails[2]!));

    expect(readFileSync(agy.liveTokenFilePath(), 'utf8')).toBe(blob(emails[2]!));
    expect(agy.readLiveRaw()).toBe(blob(emails[2]!));
  });
});

describe('the agy executable', () => {
  it('is found only in absolute PATH entries, never through a relative one', () => {
    const base = mkdtempSync(join(tmpdir(), 'agyp-path-'));
    const [planted, real] = [join(base, 'planted'), join(base, 'real')];
    for (const dir of [planted, real]) {
      mkdirSync(dir);
      writeFileSync(join(dir, 'agy'), '#!/bin/sh\nexit 0\n');
      chmodSync(join(dir, 'agy'), 0o755);
    }
    // A relative entry resolves against the working folder; on Windows the folder may sit
    // on another drive than the checkout, so work from the temp folder itself.
    const cwd = process.cwd();
    process.chdir(base);
    vi.stubEnv('PATH', ['planted', real, '/usr/bin', '/bin'].join(delimiter));
    try {
      expect(agy.agyPath()).toBe(join(real, 'agy'));
    } finally {
      process.chdir(cwd);
      rmSync(base, { recursive: true, force: true });
    }
  });
});

describe('quota checks never save an unknown account under the probed profile', () => {
  it('keeps the probed profile secret when an unsaved account lands in the live slot mid-check', async () => {
    fileStore();
    seed();
    vi.spyOn(vault, 'snapshotFor').mockImplementation(async ({ email }) => {
      // Another tool signs a fourth, never-saved account into agy while agyp probes b@.
      if (email === emails[1]) agy.writeLive(blob('unsaved@example.com'));
      return quota(email, email === emails[0] ? 0 : 0.5);
    });

    await main(['use', 'best', '--refresh']).catch(() => {});

    expect(vault.getSecret(emails[1]!)).toBe(blob(emails[1]!));
    expect(vault.loadIndex().profiles.find((p) => p.email === emails[1])?.fingerprint).toBe(vault.fingerprint(emails[1]!));
  });

  it('does not attribute the live slot to the probed profile when installing it silently failed', async () => {
    fileStore();
    seed();
    agy.writeLive(blob('unsaved@example.com'));
    const realWriteLive = agy.writeLive;
    vi.spyOn(agy, 'writeLive').mockImplementation((raw) => {
      if (raw === blob(emails[1]!)) return; // the install of b@ did not take
      realWriteLive(raw);
    });
    vi.spyOn(vault, 'snapshotFor').mockImplementation(async ({ email }) => quota(email, 0.5));

    await main(['usage', 'PRO-2', '--refresh']).catch(() => {});

    expect(vault.getSecret(emails[1]!)).toBe(blob(emails[1]!));
  });
});

describe('plaintext fallbacks are visible', () => {
  it('warns once when a saved credential has to fall back to an owner-only file', () => {
    fileStore();

    vault.setSecret(emails[0]!, blob(emails[0]!));
    vault.setSecret(emails[1]!, blob(emails[1]!));

    const warnings = vi.mocked(console.error).mock.calls.map(([line]) => String(line)).filter((line) => /plaintext/.test(line));
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain(vault.secretsDir());
  });

  it('doctor names plaintext credential files left next to a working keyring', async () => {
    workingKeyring();
    mkdirSync(vault.secretsDir(), { recursive: true });
    writeFileSync(join(vault.secretsDir(), 'stale'), blob(emails[0]!), { mode: 0o600 });
    writeFileSync(agy.liveTokenFilePath(), blob(emails[0]!), { mode: 0o600 });

    await main(['doctor']);

    const out = vi.mocked(console.log).mock.calls.map(([line]) => String(line)).join('\n');
    expect(out).toMatch(/1 saved credential\(s\) stored as plaintext files/);
    expect(out).toContain(agy.liveTokenFilePath());
  });
});

describe('destructive commands confirm', () => {
  it('remove refuses without a terminal or --yes and keeps the account', async () => {
    fileStore();
    seed();

    const err = await main(['remove', 'PRO-2']).catch((e: unknown) => e);

    expect(String(err)).toContain('agyp remove PRO-2 --yes');
    expect(vault.getSecret(emails[1]!)).toBe(blob(emails[1]!));
    expect(vault.loadIndex().profiles.map((p) => p.email)).toContain(emails[1]);
  });

  it('remove --yes deletes the account and its credential', async () => {
    fileStore();
    seed();

    await main(['remove', 'PRO-2', '--yes']);

    expect(vault.getSecret(emails[1]!)).toBeNull();
    expect(vault.loadIndex().profiles.map((p) => p.email)).not.toContain(emails[1]);
  });
});
