/**
 * The command surface the owner reads: bare `agyp`, `agyp --help`, old names. Fake keyring
 * (file store) and fake agy only.
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as agy from '../src/agy.js';
import { cachePhrase, loadConfig, saveConfig } from '../src/config.js';
import { COMMAND_HELP, HELP } from '../src/help.js';
import { main } from '../src/index.js';
import * as keyring from '../src/keyring.js';
import { recordUsageSnapshots } from '../src/stats.js';
import { ALL_COMMAND_NAMES } from '../src/suggest.js';
import type { Snapshot } from '../src/usage.js';
import * as vault from '../src/vault.js';

const emails = ['a@example.com', 'b@example.com', 'c@example.com'];
const labels = ['PRO-1', 'PRO-2', 'TRIAL-1'];
const blob = (email: string) => JSON.stringify({ token: { refresh_token: email, access_token: 'old' } });
const quota = (email: string, fraction: number): Snapshot => ({
  email,
  models: [],
  quotaGroups: [{ displayName: 'Quota', buckets: [{ bucketId: 'w', displayName: 'Weekly', window: 'weekly', remainingFraction: fraction }] }],
});

let home: string;
const out = () => vi.mocked(console.log).mock.calls.map(([line]) => String(line)).join('\n');
const err = () => vi.mocked(console.error).mock.calls.map(([line]) => String(line)).join('\n');
const nextLine = () => out().trim().split('\n').pop()!;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'agyp-surface-'));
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

function seed(): void {
  vault.saveIndex({
    version: 1,
    profiles: emails.map((email, i) => ({ email, label: labels[i], addedAt: '', fingerprint: vault.fingerprint(email) })),
  });
  for (const email of emails) vault.setSecret(email, blob(email));
  agy.writeLive(blob(emails[0]!));
}

describe('bare agyp', () => {
  it('shows who is active, every account with its cached quota, and nothing to do while there is quota', async () => {
    seed();
    recordUsageSnapshots([quota(emails[0]!, 0.42), quota(emails[1]!, 0)]);

    await main([]);

    expect(out()).toMatch(/active\s+PRO-1\s+a@example\.com/);
    expect(out()).toMatch(/PRO-2\s+b@example\.com\s+0%/);
    expect(out()).toMatch(/TRIAL-1\s+c@example\.com\s+—/);
    expect(out()).toContain('reserve 5%');
    expect(nextLine()).toMatch(/^next: nothing to do/);
    expect(nextLine()).toContain('agyp use best --refresh');
  });

  it('when the active account is out of quota and agy is open: close agy, then the switch command', async () => {
    seed();
    recordUsageSnapshots([quota(emails[0]!, 0.03), quota(emails[1]!, 0.8)]);
    vi.mocked(agy.agyRunning).mockReturnValue(true);
    vi.mocked(agy.runningAgy).mockReturnValue([{ pid: 2387, tty: 'ttys011', args: 'agy' }, { pid: 2772, args: 'agy -p x' }]);

    await main([]);

    expect(out()).toContain('agy is running (2 processes)');
    expect(nextLine()).toBe('next: PRO-1 is out of quota. Close agy (2 running), then run: agyp use best --refresh');
  });

  it('when the whole group is out of quota: names the earliest reset and a manual pick in another group, not the switch that would refuse', async () => {
    seed();
    // +30 s keeps the rendered minutes stable however long the test takes to reach the render.
    const later = (hours: number) => new Date(Date.now() + hours * 3_600_000 + 30_000).toISOString();
    const empty = (email: string, resetTime: string): Snapshot => ({
      email,
      models: [],
      quotaGroups: [{ displayName: 'Quota', buckets: [{ bucketId: 'w', displayName: 'Weekly', window: 'weekly', remainingFraction: 0, resetTime }] }],
    });
    recordUsageSnapshots([empty(emails[0]!, later(30)), empty(emails[1]!, later(3))]);

    await main([]);

    expect(nextLine()).not.toContain('agyp use best');
    expect(nextLine()).toMatch(/^next: every PRO account is at or under the 5% reserve; earliest: PRO-2 resets in 3h 0m /);
    expect(nextLine()).toMatch(/Wait for it, or switch group by hand: agyp use TRIAL-1$/);
  });

  it('a group whose cached reset already passed still gets the live switch command', async () => {
    seed();
    const past = new Date(Date.now() - 60_000).toISOString();
    const empty = (email: string): Snapshot => ({
      email,
      models: [],
      quotaGroups: [{ displayName: 'Quota', buckets: [{ bucketId: 'w', displayName: 'Weekly', window: 'weekly', remainingFraction: 0, resetTime: past }] }],
    });
    recordUsageSnapshots([empty(emails[0]!), empty(emails[1]!)]);

    await main([]);

    expect(nextLine()).toBe('next: PRO-1 is out of quota. Run: agyp use best --refresh');
  });

  it.each([
    ['out of quota', 0.03],
    ['with quota', 0.6],
  ])('while auto-switch is frozen, %s: next never suggests use best, it names accept-risk or a pick by hand', async (_name, fraction) => {
    seed();
    saveConfig({ ...loadConfig(), autoSwitchFrozen: { at: new Date().toISOString(), email: emails[1]!, reason: 'TOS_VIOLATION' } });
    recordUsageSnapshots([quota(emails[0]!, fraction), quota(emails[2]!, 0.8)]);

    await main([]);

    expect(nextLine()).not.toContain('use best');
    expect(nextLine()).toContain('frozen');
    expect(nextLine()).toContain('agyp accept-risk');
    if (fraction < 0.05) expect(nextLine()).toContain('agyp use TRIAL-1');
  });

  it.each([
    ['no accounts, agy signed in', 'empty', 'agyp adopt <label> --email <address>'],
    ['no accounts, agy signed out', 'empty-signed-out', 'agyp login <label> --email <address>'],
    ['agy uses an unsaved account', 'unknown', 'agyp adopt <label> --email <address>'],
    ['agy signed out', 'signed-out', 'agyp use <account>'],
    ['active quota never checked', 'unchecked', 'agyp usage'],
  ])('%s: next names the one command', async (_name, state, command) => {
    if (state === 'empty') agy.writeLive(blob('x@example.com'));
    if (state === 'unknown' || state === 'signed-out' || state === 'unchecked') seed();
    if (state === 'unknown') agy.writeLive(blob('x@example.com'));
    if (state === 'signed-out') agy.clearLive();

    await main([]);

    expect(nextLine()).toMatch(/^next: /);
    expect(nextLine()).toContain(command);
  });
});

describe('agyp --help', () => {
  it('leads with the daily flows, one command each, and stays short', () => {
    const lines = HELP.split('\n');
    const everyday = HELP.indexOf('EVERYDAY');
    expect(everyday).toBeGreaterThan(-1);
    for (const command of ['agyp use best --refresh', 'agyp run best --refresh', 'agyp use <account>', 'agyp doctor', 'agyp adopt <label>']) {
      expect(HELP.indexOf(command)).toBeGreaterThan(everyday);
    }
    expect(HELP.indexOf('agyp use best --refresh')).toBeLessThan(HELP.indexOf('ACCOUNTS'));
    expect(lines.length).toBeLessThanOrEqual(45);
    expect(HELP).not.toMatch(/spinner|autorun|--force/);
  });

  it('lists manual and log, and the run help explains the launch check and that nothing switches in the background', async () => {
    expect(HELP).toContain('agyp manual <account>');
    expect(HELP).toContain('agyp log');
    expect(COMMAND_HELP.run).toMatch(/Launch check/);
    expect(COMMAND_HELP.run).toMatch(/Nothing switches\s+in the background/);
    for (const command of ['manual', 'log']) {
      expect(ALL_COMMAND_NAMES).toContain(command);
      vi.mocked(console.log).mockClear();
      await main([command, '--help']);
      expect(out()).toBe(COMMAND_HELP[command]);
    }
  });

  it('states the cache times from the one constant, and the README says the same', () => {
    const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8');
    expect(HELP).toContain(cachePhrase());
    expect(readme).toContain(cachePhrase());
  });
});

describe('old command names', () => {
  it.each([
    [['best', '--help'], 'agyp run best'],
    [['autorun', '--help'], 'agyp run best'],
    [['auto', '--help'], 'agyp use best'],
    [['switch', '--help'], 'agyp use'],
    [['quota', '--help'], 'agyp usage'],
  ])('%j still works and points to the new name', async (argv, now) => {
    await main(argv as string[]);
    expect(err()).toContain(`is now "${now}"`);
  });

  it('keep running the same command', async () => {
    seed();
    vi.spyOn(vault, 'snapshotFor').mockImplementation(async ({ email }) => quota(email, email === emails[0] ? 0 : 0.5));

    await main(['auto', '--refresh']);

    expect(vault.activeEmail(vault.loadIndex())).toBe(emails[1]);
    expect(err()).toContain('"agyp auto" is now "agyp use best"');
  });
});
