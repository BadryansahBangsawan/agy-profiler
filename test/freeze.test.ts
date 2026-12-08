/**
 * Spec auto-switch-at-launch rule 6: a ToS violation or suspension reported by `agy usage`
 * freezes automatic switching until `agyp accept-risk`. Fake keyring (file store) and fake agy
 * (`runAgyQuiet` returns canned `agy usage` output).
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as agy from '../src/agy.js';
import { loadConfig } from '../src/config.js';
import { main } from '../src/index.js';
import * as keyring from '../src/keyring.js';
import { suspensionNotice } from '../src/usage.js';
import * as vault from '../src/vault.js';

const emails = ['a@example.com', 'b@example.com', 'c@example.com'];
const blob = (email: string) => JSON.stringify({ token: { refresh_token: email, access_token: 'old' } });
const TOS = 'Error: 403 PERMISSION_DENIED: TOS_VIOLATION: this account has been suspended';
const healthy = JSON.stringify({ groups: [{ name: 'Quota', buckets: [{ id: 'w', name: 'Weekly', window: 'weekly', remaining_fraction: 0.8 }] }] });

let home: string;
const err = () => vi.mocked(console.error).mock.calls.map(([line]) => String(line)).join('\n');

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'agyp-freeze-'));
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
  vault.saveIndex({
    version: 1,
    profiles: emails.map((email, i) => ({ email, label: `PRO-${i + 1}`, addedAt: '', fingerprint: vault.fingerprint(email) })),
  });
  for (const email of emails) vault.setSecret(email, blob(email));
  agy.writeLive(blob(emails[0]!));
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

describe('suspension notice', () => {
  it.each([
    ['TOS_VIOLATION', 'rpc error: TOS_VIOLATION', true],
    ['403 with suspended', 'HTTP 403: account suspended', true],
    ['PERMISSION_DENIED with disabled', 'PERMISSION_DENIED: Antigravity access disabled', true],
    ['a plain 403', 'HTTP 403 Forbidden', false],
    ['suspended without 403', 'session suspended by the user', false],
    ['healthy JSON', healthy, false],
  ])('%s', (_name, output, flagged) => {
    expect(Boolean(suspensionNotice(output))).toBe(flagged);
  });
});

describe('freeze', () => {
  it('never freezes on a successful, parseable agy usage, whatever its text says', async () => {
    const noisy = JSON.stringify({ groups: [{ name: 'Quota', description: 'HTTP 403 when disabled or on TOS_VIOLATION', buckets: [{ id: 'w', name: 'Weekly', remaining_fraction: 0.8 }] }] });
    vi.spyOn(agy, 'runAgyQuiet').mockResolvedValue({ code: 0, output: noisy });

    await main(['usage']);

    expect(loadConfig().autoSwitchFrozen).toBeUndefined();
  });

  it('freezes on a 403 suspension in output that is not parseable quota, even with exit 0', async () => {
    vi.spyOn(agy, 'runAgyQuiet').mockResolvedValue({ code: 0, output: 'HTTP 403: account suspended' });

    await main(['usage']);

    expect(loadConfig().autoSwitchFrozen?.email).toBe(emails[0]);
  });

  it('freezes automatic switching, prints the appeal path once, and probes no other account', async () => {
    const usage = vi.spyOn(agy, 'runAgyQuiet').mockResolvedValue({ code: 1, output: TOS });

    await expect(main(['use', 'best', '--refresh'])).rejects.toThrow(/terms violation or suspension/);

    expect(usage).toHaveBeenCalledTimes(1);
    expect(agy.readLiveRaw()).toBe(blob(emails[0]!));
    expect(loadConfig().autoSwitchFrozen).toMatchObject({ email: emails[0], reason: TOS });
    expect(err()).toContain('Automatic switching is frozen');
    expect(err()).toContain('appeal');
    expect(err()).toContain('agyp accept-risk');

    vi.mocked(console.error).mockClear();
    await expect(main(['usage'])).resolves.toBeUndefined();
    expect(err()).not.toContain('Automatic switching is frozen');
  });

  it('a frozen auto-switch refuses use best and run best; use <account> still works; accept-risk clears it', async () => {
    vi.spyOn(agy, 'runAgyQuiet').mockResolvedValue({ code: 1, output: TOS });
    const launch = vi.spyOn(agy, 'launchAgy').mockReturnValue(0);
    await main(['usage']).catch(() => {});
    expect(loadConfig().autoSwitchFrozen?.email).toBe(emails[0]);

    await expect(main(['use', 'best'])).rejects.toThrow(/frozen/);
    await expect(main(['run', 'best'])).rejects.toThrow(/frozen/);
    expect(launch).not.toHaveBeenCalled();

    await main(['use', 'PRO-2']);
    expect(vault.activeEmail(vault.loadIndex())).toBe(emails[1]);

    await main(['accept-risk', '--yes']);
    expect(loadConfig().autoSwitchFrozen).toBeUndefined();
  });
});
