/**
 * Spec auto-switch-at-launch rule 5: manual-only accounts. Fake keyring (file store) and fake agy.
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as agy from '../src/agy.js';
import { decryptBackup } from '../src/backup.js';
import { main } from '../src/index.js';
import * as keyring from '../src/keyring.js';
import * as prompt from '../src/prompt.js';
import { recordUsageSnapshots } from '../src/stats.js';
import type { Snapshot } from '../src/usage.js';
import * as vault from '../src/vault.js';

const emails = ['a@example.com', 'b@example.com', 'c@example.com'];
const blob = (email: string) => JSON.stringify({ token: { refresh_token: email, access_token: 'old' } });
const quota = (email: string, fraction: number): Snapshot => ({
  email,
  models: [],
  quotaGroups: [{ displayName: 'Quota', buckets: [{ bucketId: 'w', displayName: 'Weekly', window: 'weekly', remainingFraction: fraction }] }],
});

let home: string;
const out = () => vi.mocked(console.log).mock.calls.map(([line]) => String(line)).join('\n');
const nextLine = () => out().trim().split('\n').pop()!;

function seed(labels: string[]): void {
  vault.saveIndex({
    version: 1,
    profiles: emails.map((email, i) => ({ email, label: labels[i], addedAt: '', fingerprint: vault.fingerprint(email) })),
  });
  for (const email of emails) vault.setSecret(email, blob(email));
  agy.writeLive(blob(emails[0]!));
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'agyp-manual-'));
  vi.stubEnv('AGYP_HOME', home);
  vi.stubEnv('GEMINI_CLI_DATA_DIR', home);
  vi.stubEnv('AGY_CLI_FORCE_FILE_TOKEN_STORAGE', '1');
  vi.stubEnv('NO_COLOR', '1');
  vi.spyOn(keyring, 'get').mockReturnValue(null);
  vi.spyOn(keyring, 'set').mockImplementation(() => { throw new Error('test file store'); });
  vi.spyOn(keyring, 'del').mockImplementation(() => { throw new Error('test file store'); });
  vi.spyOn(agy, 'agyRunning').mockReturnValue(false);
  vi.spyOn(agy, 'runningAgy').mockReturnValue([]);
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

describe('agyp manual', () => {
  it('sets and clears the mark without touching any credential; list shows it, list --json has the field', async () => {
    seed(['TRIAL-1', 'TRIAL-2', 'TRIAL-3']);
    const live = agy.readLiveRaw();

    await main(['manual', 'TRIAL-2']);
    expect(vault.resolve(vault.loadIndex(), 'TRIAL-2').manual).toBe(true);
    expect(agy.readLiveRaw()).toBe(live);

    await main(['list']);
    expect(out()).toMatch(/b@example\.com.*TRIAL-2.*\[manual\]/);
    vi.mocked(console.log).mockClear();
    await main(['list', '--json']);
    const listed = JSON.parse(out()) as { profiles: { email: string; manual: boolean }[] };
    expect(listed.profiles.map((p) => p.manual)).toEqual([false, true, false]);

    await main(['manual', 'TRIAL-2', '--off']);
    expect(vault.resolve(vault.loadIndex(), 'TRIAL-2').manual).toBeUndefined();
  });

  it('use best and run best never pick a manual account; use <account> still does', async () => {
    seed(['PRO-1', 'PRO-2', 'PRO-3']);
    await main(['manual', 'PRO-2']);
    vi.spyOn(vault, 'snapshotFor').mockImplementation(async ({ email }) =>
      quota(email, email === emails[1] ? 1 : email === emails[2] ? 0.3 : 0),
    );
    vi.spyOn(agy, 'launchAgy').mockReturnValue(0);
    vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);

    await main(['use', 'best', '--refresh']);
    expect(vault.activeEmail(vault.loadIndex())).toBe(emails[2]);

    agy.writeLive(blob(emails[0]!));
    await main(['run', 'best', '--refresh']);
    expect(vault.activeEmail(vault.loadIndex())).toBe(emails[2]);

    await main(['use', 'PRO-2']);
    expect(vault.activeEmail(vault.loadIndex())).toBe(emails[1]);
  });

  it('disable never picks a manual account as the replacement', async () => {
    seed(['PRO-1', 'PRO-2', 'PRO-3']);
    await main(['manual', 'PRO-2']);
    vi.spyOn(vault, 'snapshotFor').mockImplementation(async ({ email }) => quota(email, email === emails[1] ? 1 : 0.3));

    await main(['disable', 'PRO-1']);

    expect(vault.activeEmail(vault.loadIndex())).toBe(emails[2]);
  });

  it('when the active account is manual and use best finds nothing, the refusal names the mark and agyp use', async () => {
    seed(['TRIAL-1', 'TRIAL-2', 'PRO-1']);
    await main(['manual', 'TRIAL-1']);
    await main(['manual', 'TRIAL-2']);
    vi.spyOn(vault, 'snapshotFor').mockImplementation(async ({ email }) => quota(email, email === emails[0] ? 0 : 1));

    const err = await main(['use', 'best', '--refresh']).catch((e: unknown) => e);

    expect(String(err)).toMatch(/TRIAL-1 is manual-only/);
    expect(String(err)).toContain('agyp use <account>');
    expect(vault.activeEmail(vault.loadIndex())).toBe(emails[0]);
  });

  it('the stats recommendation never names a manual account', async () => {
    seed(['PRO-1', 'PRO-2', 'PRO-3']);
    await main(['manual', 'PRO-2']);
    recordUsageSnapshots([quota(emails[0]!, 0.2), quota(emails[1]!, 1), quota(emails[2]!, 0.3)]);
    vi.mocked(console.log).mockClear();

    await main(['stats', '--json']);

    expect(JSON.parse(out()).stats.bestProfileForUse.email).toBe(emails[2]);
  });

  it("the overview's next line never suggests use best when only manual accounts are left in the group", async () => {
    seed(['TRIAL-1', 'TRIAL-2', 'PRO-1']);
    await main(['manual', 'TRIAL-1']);
    await main(['manual', 'TRIAL-2']);
    recordUsageSnapshots([quota(emails[0]!, 0), quota(emails[1]!, 1), quota(emails[2]!, 0.9)]);
    vi.mocked(console.log).mockClear();

    await main([]);

    expect(out()).toMatch(/TRIAL-2.*\[manual\]/);
    expect(nextLine()).not.toContain('use best');
    expect(nextLine()).toMatch(/TRIAL-1 is out of quota and manual-only.*agyp use PRO-1$/);
  });

  it('survives a backup and restore round trip', async () => {
    seed(['TRIAL-1', 'TRIAL-2', 'PRO-1']);
    await main(['manual', 'TRIAL-2']);
    const file = join(home, 'b.agyp');
    vi.spyOn(prompt, 'readPassphrase').mockResolvedValue('correct horse battery');
    await main(['backup', file]);
    expect(decryptBackup(readFileSync(file, 'utf8'), 'correct horse battery').profiles[1]!.manual).toBe(true);

    vault.saveIndex({ version: 1, profiles: [] });
    await main(['restore', file]);

    expect(vault.resolve(vault.loadIndex(), 'TRIAL-2').manual).toBe(true);
    expect(vault.resolve(vault.loadIndex(), 'TRIAL-1').manual).toBeUndefined();
  });
});
