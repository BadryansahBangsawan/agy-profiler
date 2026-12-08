/**
 * Doing less that could read as account rotation: a one-time risk acknowledgement,
 * a rate-limited live check of every account, and a longer cache for the others.
 * Fake keyring (file store) and fake agy; the real keyring and agy are never touched.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as agy from '../src/agy.js';
import { main } from '../src/index.js';
import * as keyring from '../src/keyring.js';
import type { Snapshot } from '../src/usage.js';
import * as vault from '../src/vault.js';

const emails = ['a@example.com', 'b@example.com', 'c@example.com'];
const blob = (email: string) => JSON.stringify({ token: { refresh_token: email, access_token: 'old' }, extra: 1 });
const quota = (email: string, fraction: number): Snapshot => ({
  email,
  models: [],
  quotaGroups: [{ displayName: 'Quota', buckets: [{ bucketId: 'weekly', displayName: 'Weekly', window: 'weekly', remainingFraction: fraction }] }],
});

let home: string;
const warned = () => vi.mocked(console.error).mock.calls.map(([line]) => String(line)).join('\n');

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'agyp-tos-'));
  vi.stubEnv('AGYP_HOME', home);
  vi.stubEnv('GEMINI_CLI_DATA_DIR', home);
  vi.stubEnv('AGY_CLI_FORCE_FILE_TOKEN_STORAGE', '1');
  vi.stubEnv('NO_COLOR', '1');
  vi.spyOn(keyring, 'get').mockReturnValue(null);
  vi.spyOn(keyring, 'set').mockImplementation(() => { throw new Error('test file store'); });
  vi.spyOn(keyring, 'del').mockImplementation(() => { throw new Error('test file store'); });
  vi.spyOn(agy, 'agyRunning').mockReturnValue(false);
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vault.saveIndex({
    version: 1,
    profiles: emails.map((email, i) => ({ email, addedAt: '', fingerprint: vault.fingerprint(email), label: `PRO-${i + 1}` })),
  });
  for (const email of emails) vault.setSecret(email, blob(email));
  agy.writeLive(blob(emails[0]!));
  vault.saveIndex({ ...vault.loadIndex(), active: emails[0] });
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

describe('risk acknowledgement', () => {
  it('a switching command refuses until the risk is accepted once, then works', async () => {
    vi.stubEnv('AGYP_ACCEPT_RISK', '');

    const err = await main(['use', 'PRO-2']).catch((e: unknown) => e);
    expect(String(err)).toContain('agyp accept-risk');
    expect(agy.readLiveRaw()).toBe(blob(emails[0]!));

    await main(['accept-risk', '--yes']);
    await main(['use', 'PRO-2']);
    expect(agy.readLiveRaw()).toBe(blob(emails[1]!));
  });

  it('read-only commands never ask', async () => {
    vi.stubEnv('AGYP_ACCEPT_RISK', '');

    for (const command of [['list'], ['status'], ['stats'], ['doctor'], []]) await main(command);
  });
});

describe('checking every account live', () => {
  it('warns, and runs at most once per 30 minutes; in between the others come from the cache', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const t0 = Date.parse('2026-12-08T10:00:00Z');
    vi.setSystemTime(t0);
    const probed: string[] = [];
    vi.spyOn(vault, 'snapshotFor').mockImplementation(async ({ email }) => {
      probed.push(email);
      return quota(email, 0.5);
    });

    await main(['usage', '--all']);
    expect(probed.sort()).toEqual([...emails].sort());
    expect(warned()).toMatch(/rotation/);

    probed.length = 0;
    vi.setSystemTime(t0 + 10 * 60_000);
    await main(['usage', '--all']);
    expect(probed).toEqual([emails[0]]);
    expect(warned()).toMatch(/next live check of every account in 20m/);

    probed.length = 0;
    vi.setSystemTime(t0 + 31 * 60_000);
    await main(['usage', '--refresh']);
    expect(probed.sort()).toEqual([...emails].sort());
  });

  it('auto-switch uses quota of the other accounts cached 20 minutes ago instead of installing them again', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const t0 = Date.parse('2026-12-08T10:00:00Z');
    vi.setSystemTime(t0);
    vi.spyOn(vault, 'snapshotFor').mockImplementation(async ({ email }) => quota(email, email === emails[0] ? 0 : 0.5));
    await main(['usage', '--all']);
    const probe = vi.mocked(vault.snapshotFor);
    probe.mockClear();

    vi.setSystemTime(t0 + 20 * 60_000);
    await main(['use', 'best']);

    expect(probe.mock.calls.map(([profile]) => profile.email)).toEqual([emails[0]]);
    expect(vault.activeEmail(vault.loadIndex())).not.toBe(emails[0]);
  });
});
