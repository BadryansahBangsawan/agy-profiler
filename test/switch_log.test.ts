/**
 * Spec auto-switch-at-launch rule 7: every real change of the live account appends one line
 * to switch_log.jsonl, and `agyp log` shows the last 20. Fake keyring (file store) and fake agy.
 */
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as agy from '../src/agy.js';
import { main } from '../src/index.js';
import * as keyring from '../src/keyring.js';
import { SWITCH_LOG_LIMIT, appendSwitch, readSwitchLog, switchLogPath } from '../src/switchlog.js';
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

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'agyp-log-'));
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

describe('switch log', () => {
  it('records use, use best, run <account>, run best and disable, each once, in an owner-only file', async () => {
    vi.spyOn(vault, 'snapshotFor').mockImplementation(async ({ email }) => quota(email, email === emails[1] ? 0 : 0.6));
    vi.spyOn(agy, 'launchAgy').mockReturnValue(0);
    vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);

    await main(['use', 'PRO-2']);
    await main(['use', 'best', '--refresh']);
    await main(['run', 'PRO-2']);
    await main(['run', 'best', '--refresh']);
    await main(['disable', 'PRO-1']);

    const log = readSwitchLog();
    expect(log.map((entry) => [entry.trigger, entry.from, entry.to])).toEqual([
      ['use', emails[0], emails[1]],
      ['use-best', emails[1], emails[0]],
      ['run', emails[0], emails[1]],
      ['run-best', emails[1], emails[0]],
      ['disable', emails[0], emails[2]],
    ]);
    expect(log[1]!.toScore).toBe(60);
    if (process.platform !== 'win32') expect(statSync(switchLogPath()).mode & 0o777).toBe(0o600);
  });

  it('a temporary quota probe and a pick of the account already active are not switches', async () => {
    vi.spyOn(vault, 'snapshotFor').mockImplementation(async ({ email }) => quota(email, 0.5));

    await main(['usage', 'PRO-2']);
    await main(['use', 'PRO-1']);

    expect(readSwitchLog()).toEqual([]);
  });

  it('records a login that makes a new account active', async () => {
    vi.spyOn(agy, 'launchAgy').mockImplementation(() => {
      agy.writeLive(blob('new@example.com'));
      return 0;
    });

    await main(['login', 'new', '--email', 'new@example.com', '--default-browser']);

    expect(readSwitchLog().map((entry) => [entry.trigger, entry.from, entry.to])).toEqual([['login', emails[0], 'new@example.com']]);
  });

  it('agyp log shows the last 20 with labels, and --json the entries', async () => {
    for (let i = 0; i < 25; i++) appendSwitch({ at: new Date(Date.UTC(2026, 11, 8, 0, i)).toISOString(), from: emails[0], to: i % 2 ? emails[1] : 'gone@example.com', trigger: 'use' });

    await main(['log']);
    const lines = out().trim().split('\n');
    expect(lines).toHaveLength(20);
    expect(lines[0]).toMatch(/use\s+PRO-1 -> PRO-2/);
    expect(out()).toContain('PRO-1 -> gone@example.com');

    vi.mocked(console.log).mockClear();
    await main(['log', '--json']);
    const json = JSON.parse(out()) as { at: string }[];
    expect(json).toHaveLength(20);
    expect(json[19]!.at).toBe(new Date(Date.UTC(2026, 11, 8, 0, 24)).toISOString());
  });

  it('keeps the file bounded', () => {
    for (let i = 0; i < SWITCH_LOG_LIMIT + 5; i++) appendSwitch({ from: emails[0], to: emails[1], trigger: 'use' });

    expect(readFileSync(switchLogPath(), 'utf8').trim().split('\n')).toHaveLength(SWITCH_LOG_LIMIT);
  });
});
