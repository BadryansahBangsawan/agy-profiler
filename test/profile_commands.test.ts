import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as agy from '../src/agy.js';
import { main } from '../src/index.js';
import * as keyring from '../src/keyring.js';
import type { Snapshot } from '../src/usage.js';
import * as vault from '../src/vault.js';

describe('saved account commands', () => {
  let home: string;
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

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'agyp-commands-'));
    vi.stubEnv('AGYP_HOME', home);
    vi.stubEnv('GEMINI_CLI_DATA_DIR', home);
    vi.stubEnv('AGY_CLI_FORCE_FILE_TOKEN_STORAGE', '1');
    vi.spyOn(keyring, 'get').mockReturnValue(null);
    vi.spyOn(keyring, 'set').mockImplementation(() => { throw new Error('test file store'); });
    vi.spyOn(keyring, 'del').mockImplementation(() => { throw new Error('test file store'); });
    vi.spyOn(agy, 'agyRunning').mockReturnValue(false);
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vault.saveIndex({ version: 1, profiles: emails.map((email) => ({
      email, addedAt: '', fingerprint: vault.fingerprint(email),
    })) });
    for (const email of emails) vault.setSecret(email, blob(email));
    agy.writeLive(blob(emails[0]!));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    rmSync(home, { recursive: true, force: true });
  });

  it('switches an active account to a usable alternative and still fetches disabled usage', async () => {
    const usage = vi.spyOn(vault, 'snapshotFor').mockImplementation(async ({ email }) =>
      quota(email, email === emails[1] ? 0.5 : 0),
    );

    await main(['disable', '3']);
    await main(['disable', '1']);
    expect(usage.mock.calls.map(([profile]) => profile.email)).toEqual([emails[1]]);
    expect(vault.activeEmail(vault.loadIndex())).toBe(emails[1]);

    usage.mockClear();
    await main(['use', 'best', '--refresh']);
    expect(usage.mock.calls.map(([profile]) => profile.email)).toEqual([emails[1]]);
    await expect(main(['use', '1'])).rejects.toThrow(/disabled/);
    await expect(main(['run', '1'])).rejects.toThrow(/disabled/);

    usage.mockClear();
    await main(['usage', '--all', '--json']);
    expect(usage.mock.calls.map(([profile]) => profile.email)).toEqual(emails);
    const all = JSON.parse(vi.mocked(console.log).mock.lastCall![0]);
    expect(all.map((profile: { disabled: boolean }) => profile.disabled)).toEqual([true, false, true]);

    await main(['usage', '1']);
    expect(vi.mocked(console.log).mock.lastCall![0]).toContain('[disabled]');

    await main(['stats', '--json']);
    expect(JSON.parse(vi.mocked(console.log).mock.lastCall![0]).stats.totalProfiles).toBe(1);

    await expect(main(['disable', '2'])).rejects.toThrow(/enabled/);
    expect(vault.resolve(vault.loadIndex(), '2').disabled).toBeFalsy();

    await main(['enable', '3']);
    await main(['use', '3']);
    expect(vault.activeEmail(vault.loadIndex())).toBe(emails[2]);
  });

  it('stays on a cached healthy active account without another quota call', async () => {
    const usage = vi.spyOn(vault, 'snapshotFor').mockResolvedValue(quota(emails[0]!, 0.5));
    await main(['usage', '--json']);
    usage.mockClear();

    await main(['use', 'best']);
    expect(usage).not.toHaveBeenCalled();
    expect(vault.activeEmail(vault.loadIndex())).toBe(emails[0]);
  });

  it('auto-switches only inside the active profile label group', async () => {
    vault.saveIndex({
      version: 1,
      profiles: [
        { email: emails[0]!, addedAt: '', fingerprint: vault.fingerprint(emails[0]!), label: 'TRIAL-1' },
        { email: emails[1]!, addedAt: '', fingerprint: vault.fingerprint(emails[1]!), label: 'PRO-1' },
        { email: emails[2]!, addedAt: '', fingerprint: vault.fingerprint(emails[2]!), label: 'TRIAL-2' },
      ],
    });
    agy.writeLive(blob(emails[0]!));

    const usage = vi.spyOn(vault, 'snapshotFor').mockImplementation(async ({ email }) =>
      quota(email, email === emails[0] ? 0 : email === emails[1] ? 1 : 0.2),
    );

    await main(['use', 'best', '--refresh']);

    expect(vault.activeEmail(vault.loadIndex())).toBe(emails[2]);
    expect(usage.mock.calls.map(([profile]) => profile.email)).not.toContain(emails[1]);
  });

  it('replaces a disabled active profile only from its label group', async () => {
    vault.saveIndex({
      version: 1,
      profiles: [
        { email: emails[0]!, addedAt: '', fingerprint: vault.fingerprint(emails[0]!), label: 'TRIAL-1' },
        { email: emails[1]!, addedAt: '', fingerprint: vault.fingerprint(emails[1]!), label: 'PRO-1' },
        { email: emails[2]!, addedAt: '', fingerprint: vault.fingerprint(emails[2]!), label: 'TRIAL-2' },
      ],
    });
    agy.writeLive(blob(emails[0]!));

    const usage = vi.spyOn(vault, 'snapshotFor').mockImplementation(async ({ email }) => quota(email, 0.5));

    await main(['disable', '1']);

    expect(vault.activeEmail(vault.loadIndex())).toBe(emails[2]);
    expect(usage.mock.calls.map(([profile]) => profile.email)).not.toContain(emails[1]);
  });

  it('keeps an exhausted grouped account rather than leaving its group', async () => {
    vault.saveIndex({
      version: 1,
      profiles: [
        { email: emails[0]!, addedAt: '', fingerprint: vault.fingerprint(emails[0]!), label: 'PRO-1' },
        { email: emails[1]!, addedAt: '', fingerprint: vault.fingerprint(emails[1]!), label: 'TRIAL-1' },
      ],
    });
    agy.writeLive(blob(emails[0]!));

    const usage = vi.spyOn(vault, 'snapshotFor').mockImplementation(async ({ email }) =>
      quota(email, email === emails[0] ? 0 : 1),
    );

    await expect(main(['use', 'best', '--refresh'])).rejects.toMatchObject({ exitCode: 3 });

    expect(vault.activeEmail(vault.loadIndex())).toBe(emails[0]);
    expect(usage.mock.calls.map(([profile]) => profile.email)).not.toContain(emails[1]);
  });

  it('refuses to disable the last account in a group instead of crossing groups', async () => {
    vault.saveIndex({
      version: 1,
      profiles: [
        { email: emails[0]!, addedAt: '', fingerprint: vault.fingerprint(emails[0]!), label: 'PRO-1' },
        { email: emails[1]!, addedAt: '', fingerprint: vault.fingerprint(emails[1]!), label: 'TRIAL-1' },
      ],
    });
    agy.writeLive(blob(emails[0]!));
    vi.spyOn(vault, 'snapshotFor').mockImplementation(async ({ email }) => quota(email, 0.5));

    await expect(main(['disable', '1'])).rejects.toThrow(/group PRO/);
    expect(vault.resolve(vault.loadIndex(), '1').disabled).toBeFalsy();
    expect(vault.activeEmail(vault.loadIndex())).toBe(emails[0]);
    expect(agy.readLiveRaw()).toBe(blob(emails[0]!));
  });

  it('stores a global auto-switch reserve', async () => {
    const printed = () => vi.mocked(console.log).mock.calls.map(([line]) => String(line)).join('\n');

    await main(['min']);
    expect(printed()).toContain('min remaining: 5%');

    await main(['min', '12.5%']);
    expect(vi.mocked(console.log).mock.lastCall![0]).toContain('12.5%');

    await main(['min']);
    expect(printed()).toContain('min remaining: 12.5%');

    await expect(main(['min', '150'])).rejects.toThrow(/between 0 and 100/);
  });

  it('stays put when no account in the group is above the reserve', async () => {
    vault.saveIndex({
      version: 1,
      profiles: [
        { email: emails[0]!, addedAt: '', fingerprint: vault.fingerprint(emails[0]!), label: 'TRIAL-1' },
        { email: emails[1]!, addedAt: '', fingerprint: vault.fingerprint(emails[1]!), label: 'TRIAL-2' },
        { email: emails[2]!, addedAt: '', fingerprint: vault.fingerprint(emails[2]!), label: 'PRO-1' },
      ],
    });
    agy.writeLive(blob(emails[0]!));

    const usage = vi.spyOn(vault, 'snapshotFor').mockImplementation(async ({ email }) =>
      quota(email, email === emails[0] ? 0.02 : email === emails[1] ? 0.05 : 1),
    );

    await expect(main(['use', 'best', '--refresh'])).rejects.toThrow('no TRIAL account above 5% remaining');

    expect(vault.activeEmail(vault.loadIndex())).toBe(emails[0]);
    expect(agy.readLiveRaw()).toBe(blob(emails[0]!));
    expect(usage.mock.calls.map(([profile]) => profile.email)).not.toContain(emails[2]);
  });

  it('respects a configured higher reserve', async () => {
    vault.saveIndex({
      version: 1,
      profiles: [
        { email: emails[0]!, addedAt: '', fingerprint: vault.fingerprint(emails[0]!), label: 'TRIAL-1' },
        { email: emails[1]!, addedAt: '', fingerprint: vault.fingerprint(emails[1]!), label: 'TRIAL-2' },
      ],
    });
    agy.writeLive(blob(emails[0]!));
    vi.spyOn(vault, 'snapshotFor').mockImplementation(async ({ email }) =>
      quota(email, email === emails[0] ? 0.4 : 0.6),
    );

    await main(['min', '50']);
    await main(['use', 'best', '--refresh']);

    expect(vault.activeEmail(vault.loadIndex())).toBe(emails[1]);
  });

  it('does not launch agy when no account is above the reserve', async () => {
    vault.saveIndex({
      version: 1,
      profiles: [
        { email: emails[0]!, addedAt: '', fingerprint: vault.fingerprint(emails[0]!), label: 'TRIAL-1' },
        { email: emails[1]!, addedAt: '', fingerprint: vault.fingerprint(emails[1]!), label: 'TRIAL-2' },
      ],
    });
    agy.writeLive(blob(emails[0]!));
    vi.spyOn(vault, 'snapshotFor').mockImplementation(async ({ email }) => quota(email, 0.01));
    const launch = vi.spyOn(agy, 'launchAgy').mockReturnValue(0);

    await expect(main(['run', 'best', '--refresh'])).rejects.toThrow(/agy not launched/);

    expect(launch).not.toHaveBeenCalled();
    expect(agy.readLiveRaw()).toBe(blob(emails[0]!));
  });

  it('adopts an unknown live credential with a supplied email and no fetch', async () => {
    agy.writeLive(blob('new@example.com'));
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);

    await main(['adopt', '--email', 'new@example.com', '--label', 'new']);
    const adopted = vault.resolve(vault.loadIndex(), 'new@example.com');
    expect(adopted.label).toBe('new');
    expect(agy.readLiveRaw()).toBe(blob('new@example.com'));
    expect(fetch).not.toHaveBeenCalled();
  });

  it('restores a credential left by an interrupted quota switch', async () => {
    vault.setSecret(vault.SWITCH_BACKUP_ACCOUNT, blob(emails[0]!));
    agy.writeLive(blob(emails[1]!));

    await main(['list']);
    expect(agy.readLiveRaw()).toBe(blob(emails[0]!));
    expect(vault.getSecret(vault.SWITCH_BACKUP_ACCOUNT)).toBeNull();
  });

  it('keeps the current account available when replacement quota cannot be read', async () => {
    vi.spyOn(vault, 'snapshotFor').mockRejectedValue(new Error('offline'));
    await expect(main(['disable', '1'])).rejects.toThrow(/quota/);
    expect(agy.readLiveRaw()).toBe(blob(emails[0]!));
    expect(vault.resolve(vault.loadIndex(), '1').disabled).toBeFalsy();
  });

  it('refuses auto-switch when the live credential is not a saved profile', async () => {
    agy.writeLive(blob('unknown@example.com'));
    await expect(main(['use', 'best'])).rejects.toThrow(/not a saved profile/);
    expect(agy.readLiveRaw()).toBe(blob('unknown@example.com'));
  });

  it('restores the previous credential when a new sign-in cannot be named', async () => {
    const original = blob(emails[0]!);
    vi.spyOn(agy, 'launchAgy').mockImplementation(() => {
      agy.writeLive(blob('new@example.com'));
      return 0;
    });

    await expect(main(['login', 'new', '--default-browser'])).rejects.toThrow(/--email/);
    expect(agy.readLiveRaw()).toBe(original);
    expect(vault.getSecret(vault.PENDING_ACCOUNT)).toBeNull();
  });

  it('restores the previous credential when the new token is malformed', async () => {
    const original = blob(emails[0]!);
    vi.spyOn(agy, 'launchAgy').mockImplementation(() => {
      agy.writeLive('not-json');
      return 0;
    });

    await expect(main(['login', '--email', 'new@example.com', '--default-browser'])).rejects.toThrow(/not JSON/);
    expect(agy.readLiveRaw()).toBe(original);
    expect(vault.getSecret(vault.PENDING_ACCOUNT)).toBeNull();
  });

  it('restores the previous credential when the new label is invalid', async () => {
    const original = blob(emails[0]!);
    vi.spyOn(agy, 'launchAgy').mockImplementation(() => {
      agy.writeLive(blob('new@example.com'));
      return 0;
    });

    await expect(main(['login', 'list', '--email', 'new@example.com', '--default-browser'])).rejects.toThrow(
      /command name/,
    );
    expect(agy.readLiveRaw()).toBe(original);
    expect(vault.getSecret(vault.PENDING_ACCOUNT)).toBeNull();
  });

  it('saves a new sign-in under --email without any token lookup', async () => {
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    vi.spyOn(agy, 'launchAgy').mockImplementation(() => {
      agy.writeLive(blob('new@example.com'));
      return 0;
    });

    await main(['login', 'new', '--email', 'new@example.com', '--default-browser']);
    expect(vault.resolve(vault.loadIndex(), 'new@example.com').email).toBe('new@example.com');
    expect(agy.readLiveRaw()).toBe(blob('new@example.com'));
    expect(vault.getSecret(vault.PENDING_ACCOUNT)).toBeNull();
    expect(fetch).not.toHaveBeenCalled();
  });

  it('refreshes the active account through official usage', async () => {
    const usage = vi.spyOn(vault, 'snapshotFor').mockResolvedValue(quota(emails[0]!, 0.5));
    await main(['refresh']);
    expect(usage).toHaveBeenCalledWith(expect.objectContaining({ email: emails[0] }));
    expect(vault.activeEmail(vault.loadIndex())).toBe(emails[0]);
    expect(agy.readLiveRaw()).toBe(blob(emails[0]!));
  });

  it('refreshes a disabled account without switching to it permanently', async () => {
    await main(['disable', '2']);
    const usage = vi.spyOn(vault, 'snapshotFor').mockResolvedValue(quota(emails[1]!, 0.4));

    await main(['refresh', '2']);
    expect(usage).toHaveBeenCalledWith(expect.objectContaining({ email: emails[1] }));
    expect(agy.readLiveRaw()).toBe(blob(emails[0]!));
    expect(vault.resolve(vault.loadIndex(), '2').disabled).toBe(true);
  });

  it('restores the live credential when refreshing a disabled account fails', async () => {
    await main(['disable', '2']);
    vi.spyOn(vault, 'snapshotFor').mockRejectedValue(new Error('offline'));

    await expect(main(['refresh', '2'])).rejects.toThrow(/offline/);
    expect(agy.readLiveRaw()).toBe(blob(emails[0]!));
    expect(vault.getSecret(vault.SWITCH_BACKUP_ACCOUNT)).toBeNull();
  });
});
