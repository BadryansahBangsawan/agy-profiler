/**
 * Spec docs/specs/auto-switch-at-launch.md: the launch check of plain `agyp run`.
 * Fake keyring (file store), fake agy (`launchAgy`, process list, `snapshotFor`), stubbed
 * terminal and [y/N] answer. The real keyring, vault and agy are never touched.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as agy from '../src/agy.js';
import { loadConfig, saveConfig } from '../src/config.js';
import { main } from '../src/index.js';
import { estimatedFraction, isInteractiveLaunch, pickLaunchCandidate } from '../src/launch.js';
import * as keyring from '../src/keyring.js';
import * as prompt from '../src/prompt.js';
import { recordUsageSnapshots } from '../src/stats.js';
import { tryLock } from '../src/lock.js';
import { appendSwitch, readSwitchLog } from '../src/switchlog.js';
import { usageCachePath } from '../src/stats.js';
import type { Snapshot } from '../src/usage.js';
import * as vault from '../src/vault.js';

const H = 3_600_000;
const emails = ['a@example.com', 'b@example.com', 'c@example.com', 'd@example.com'];
const labels = ['PRO-1', 'PRO-2', 'PRO-3', 'TRIAL-1'];
const [A, B, C, D] = emails as [string, string, string, string];
const blob = (email: string) => JSON.stringify({ token: { refresh_token: email, access_token: 'old' } });
const quota = (email: string, fraction: number, resetTime?: string): Snapshot => ({
  email,
  models: [],
  quotaGroups: [{ displayName: 'Quota', buckets: [{ bucketId: 'w', displayName: 'Weekly', window: 'weekly', remainingFraction: fraction, resetTime }] }],
});
const inHours = (hours: number) => new Date(Date.now() + hours * H + 30_000).toISOString();

let home: string;
let confirm: ReturnType<typeof vi.fn>;
let launch: ReturnType<typeof vi.fn>;
let liveAtLaunch: string | null;
const err = () => vi.mocked(console.error).mock.calls.map(([line]) => String(line)).join('\n');
const questions = () => confirm.mock.calls.map(([q]) => String(q));
const active = () => vault.activeEmail(vault.loadIndex());
const ttyDescriptors = {
  stdin: Object.getOwnPropertyDescriptor(process.stdin, 'isTTY'),
  stdout: Object.getOwnPropertyDescriptor(process.stdout, 'isTTY'),
};

function setTty(stdin: boolean, stdout = stdin): void {
  Object.defineProperty(process.stdin, 'isTTY', { value: stdin, configurable: true });
  Object.defineProperty(process.stdout, 'isTTY', { value: stdout, configurable: true });
}

/** Quota cached for the active account just now and for the others `othersAgeH` hours ago. */
function cache(activeFraction: number, others: Snapshot[], othersAgeH = 3, activeReset?: string): void {
  recordUsageSnapshots(others, new Date(Date.now() - othersAgeH * H));
  recordUsageSnapshots([quota(A, activeFraction, activeReset)]);
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'agyp-launch-'));
  vi.stubEnv('AGYP_HOME', home);
  vi.stubEnv('GEMINI_CLI_DATA_DIR', home);
  vi.stubEnv('AGY_CLI_FORCE_FILE_TOKEN_STORAGE', '1');
  vi.stubEnv('NO_COLOR', '1');
  vi.spyOn(keyring, 'get').mockReturnValue(null);
  vi.spyOn(keyring, 'set').mockImplementation(() => { throw new Error('test file store'); });
  vi.spyOn(keyring, 'del').mockImplementation(() => { throw new Error('test file store'); });
  vi.spyOn(agy, 'agyRunning').mockReturnValue(false);
  vi.spyOn(agy, 'runningAgy').mockReturnValue([]);
  vi.spyOn(agy, 'antigravityAppRunning').mockReturnValue(false);
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
  liveAtLaunch = null;
  launch = vi.spyOn(agy, 'launchAgy').mockImplementation(() => {
    liveAtLaunch = agy.readLiveRaw();
    return 0;
  }) as unknown as ReturnType<typeof vi.fn>;
  confirm = vi.spyOn(prompt, 'confirm').mockResolvedValue(true) as unknown as ReturnType<typeof vi.fn>;
  vi.spyOn(vault, 'snapshotFor').mockRejectedValue(new Error('no live check expected in this test'));
  setTty(true);
  vault.saveIndex({
    version: 1,
    profiles: emails.map((email, i) => ({ email, label: labels[i], addedAt: '', fingerprint: vault.fingerprint(email) })),
  });
  for (const email of emails) vault.setSecret(email, blob(email));
  agy.writeLive(blob(A));
});

afterEach(() => {
  for (const [stream, descriptor] of [[process.stdin, ttyDescriptors.stdin], [process.stdout, ttyDescriptors.stdout]] as const) {
    if (descriptor) Object.defineProperty(stream, 'isTTY', descriptor);
    else delete (stream as { isTTY?: boolean }).isTTY;
  }
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

describe('rule 1: entry point', () => {
  it.each([
    [[]],
    [['--', '-i', 'fix the tests']],
    [['--', '--continue']],
    [['--', '-r', 'abc']],
    [['--', '--conversation', 'abc']],
  ])('agyp run %j in a terminal runs the launch check', async (argv) => {
    cache(0.04, [quota(B, 0.6)]);

    await main(['run', ...argv]);

    expect(questions()).toHaveLength(1);
    expect(launch.mock.calls[0]![0]).toEqual(argv.slice(1));
  });

  it.each([
    ['a subcommand', ['--', 'usage']],
    ['-p', ['--', '-p', 'hi']],
    ['--print', ['--', '--print']],
    ['--prompt=', ['--', '--prompt=hi']],
    ['-h', ['--', '-h']],
    ['--help', ['--', '--help']],
    ['--version', ['--', '--version']],
  ])('%s starts agy untouched', async (_name, argv) => {
    cache(0.04, [quota(B, 0.6)]);

    await main(['run', ...argv]);

    expect(confirm).not.toHaveBeenCalled();
    expect(active()).toBe(A);
    expect(launch).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['stdin', false, true],
    ['stdout', true, false],
  ])('no terminal on %s: agy starts untouched', async (_name, stdin, stdout) => {
    setTty(stdin, stdout);
    cache(0.04, [quota(B, 0.6)]);

    await main(['run']);

    expect(confirm).not.toHaveBeenCalled();
    expect(active()).toBe(A);
    expect(launch).toHaveBeenCalledTimes(1);
  });

  it('run <account> and run best keep their behaviour: no question', async () => {
    cache(0.04, [quota(B, 0.6)]);
    vi.mocked(vault.snapshotFor).mockImplementation(async ({ email }) => quota(email, email === A ? 0.04 : 0.6));

    await main(['run', 'PRO-3']);
    expect(active()).toBe(C);
    await main(['run', 'best', '--refresh']);

    expect(confirm).not.toHaveBeenCalled();
    expect(launch).toHaveBeenCalledTimes(2);
  });

  it('pure check: interactive only with two terminals and no print/help/version or subcommand', () => {
    const both = { stdin: true, stdout: true };
    expect(isInteractiveLaunch([], both)).toBe(true);
    expect(isInteractiveLaunch(['--model', 'x'], both)).toBe(true);
    expect(isInteractiveLaunch(['models'], both)).toBe(false);
    expect(isInteractiveLaunch(['--print=x'], both)).toBe(false);
    expect(isInteractiveLaunch([], { stdin: true, stdout: false })).toBe(false);
  });
});

describe('rule 2: quota of the active account only', () => {
  it('uses the 1-minute cache without any live check', async () => {
    cache(0.5, []);

    await main(['run']);

    expect(vault.snapshotFor).not.toHaveBeenCalled();
    expect(confirm).not.toHaveBeenCalled();
  });

  it('without a cache: one live agy usage of the active account, never of another', async () => {
    recordUsageSnapshots([quota(B, 0.6)], new Date(Date.now() - 2 * H));
    vi.mocked(vault.snapshotFor).mockImplementation(async ({ email }) => quota(email, 0.02));

    await main(['run']);

    expect(vi.mocked(vault.snapshotFor).mock.calls.map(([profile]) => profile.email)).toEqual([A]);
    expect(questions()[0]).toMatch(/PRO-1 is at 2%/);
  });

  it('while another agy runs and nothing is cached: no live check, no switch, agy starts', async () => {
    vi.mocked(agy.agyRunning).mockReturnValue(true);
    recordUsageSnapshots([quota(B, 0.6)]);
    recordUsageSnapshots([quota(A, 0.02)], new Date(Date.now() - 5 * 60_000));

    await main(['run']);

    expect(vault.snapshotFor).not.toHaveBeenCalled();
    expect(confirm).not.toHaveBeenCalled();
    expect(active()).toBe(A);
    expect(launch).toHaveBeenCalledTimes(1);
  });
});

describe('rule 3: choice', () => {
  it('above the reserve: agy starts, nothing extra is printed', async () => {
    cache(0.06, [quota(B, 1)]);

    await main(['run']);

    expect(confirm).not.toHaveBeenCalled();
    expect(err()).not.toMatch(/agyp:|Switch/);
    expect(liveAtLaunch).toBe(blob(A));
  });

  it('at the reserve: one question naming both accounts, quota and data age; yes switches, logs, then starts agy', async () => {
    cache(0.04, [quota(B, 0.62), quota(C, 0.3), quota(D, 1)], 3, inHours(2));

    await main(['run']);

    expect(questions()).toHaveLength(1);
    expect(questions()[0]).toMatch(/^PRO-1 is at 4% \(resets in 2h 0m .*\)\. Switch to PRO-2 \(62% or more, data 3h 0m old\)\?$/);
    expect(active()).toBe(B);
    expect(liveAtLaunch).toBe(blob(B));
    expect(readSwitchLog()).toMatchObject([{ from: A, to: B, trigger: 'launch', fromScore: 4, toScore: 62 }]);
  });

  it('a cached bucket whose reset has passed counts as refilled', async () => {
    const past = new Date(Date.now() - H).toISOString();
    cache(0.01, [quota(B, 0.3), quota(C, 0, past)]);

    await main(['run']);

    expect(questions()[0]).toMatch(/Switch to PRO-3 \(100% or more/);
    expect(active()).toBe(C);
  });

  it('an account with no data is a last resort, after any known account above the reserve', async () => {
    cache(0.01, [quota(C, 0.03)]);
    await main(['run']);
    expect(questions()[0]).toMatch(/Switch to PRO-2 \(no quota data yet\)\?/);

    agy.writeLive(blob(A));
    confirm.mockClear();
    cache(0.01, [quota(C, 0.5)]);
    await main(['run']);
    expect(questions()[0]).toMatch(/Switch to PRO-3 \(50% or more/);
  });

  it('no: stays, prints the earliest reset and the official options, starts agy', async () => {
    confirm.mockResolvedValue(false);
    cache(0.04, [quota(B, 0.62), quota(C, 0, inHours(1))], 3, inHours(5));

    await main(['run']);

    expect(active()).toBe(A);
    expect(liveAtLaunch).toBe(blob(A));
    expect(err()).toMatch(/staying on PRO-1\. Earliest reset: PRO-3 resets in 1h 0m/);
    expect(err()).toContain('AI credits overages ("useG1Credits": true in agy settings) or a plan upgrade');
    expect(readSwitchLog()).toEqual([]);
  });

  it('no candidate in the group: no question, the reason and options, agy starts; another group is never offered', async () => {
    cache(0.04, [quota(B, 0.05), quota(C, 0.01), quota(D, 1)]);

    await main(['run']);

    expect(confirm).not.toHaveBeenCalled();
    expect(err()).toMatch(/no other PRO account above the 5% reserve/);
    expect(err()).toContain('plan upgrade');
    expect(liveAtLaunch).toBe(blob(A));
  });

  it('asks for the risk acknowledgement only when a switch is about to happen', async () => {
    vi.stubEnv('AGYP_ACCEPT_RISK', '');
    cache(0.5, []);
    await main(['run']);
    expect(confirm).not.toHaveBeenCalled();
    expect(launch).toHaveBeenCalledTimes(1);

    cache(0.04, [quota(B, 0.6)]);
    await main(['run']);
    expect(questions()).toEqual([expect.stringMatching(/Switch to PRO-2/), 'Accept this and continue?']);
    expect(loadConfig().riskAcceptedAt).toBeDefined();
    expect(active()).toBe(B);
  });

  it('a refused risk acknowledgement starts agy on the current account', async () => {
    vi.stubEnv('AGYP_ACCEPT_RISK', '');
    confirm.mockImplementation(async (q: string) => !q.startsWith('Accept'));
    cache(0.04, [quota(B, 0.6)]);

    await main(['run']);

    expect(active()).toBe(A);
    expect(liveAtLaunch).toBe(blob(A));
  });
});

describe('rule 4: no switch when', () => {
  const blocked = async (reason: RegExp) => {
    cache(0.04, [quota(B, 0.6)]);
    await main(['run']);
    expect(confirm).not.toHaveBeenCalled();
    expect(vault.snapshotFor).not.toHaveBeenCalled();
    expect(active()).toBe(A);
    expect(liveAtLaunch).toBe(blob(A));
    expect(err()).toMatch(reason);
  };

  it('another agy runs', async () => {
    vi.mocked(agy.agyRunning).mockReturnValue(true);
    await blocked(/another agy is running/);
  });

  it('the Antigravity app runs', async () => {
    vi.mocked(agy.antigravityAppRunning).mockReturnValue(true);
    await blocked(/the Antigravity app is running/);
  });

  it('useG1Credits is on in agy settings.json', async () => {
    writeFileSync(join(home, 'settings.json'), JSON.stringify({ useG1Credits: true }));
    await blocked(/AI credits overages are on/);
  });

  it('auto-switch is frozen', async () => {
    saveConfig({ ...loadConfig(), autoSwitchFrozen: { at: new Date().toISOString(), email: C, reason: 'TOS_VIOLATION' } });
    await blocked(/automatic switching is frozen/);
  });

  it('the active account is manual-only', async () => {
    await main(['manual', 'PRO-1']);
    await blocked(/PRO-1 is manual-only/);
  });

  it('the rolling cap is reached: (auto-eligible accounts in the group - 1) per 5 hours', async () => {
    // PRO-1..3 are eligible: two automatic switches per 5 hours.
    appendSwitch({ at: new Date(Date.now() - 4 * H).toISOString(), from: B, to: A, trigger: 'launch' });
    appendSwitch({ at: new Date(Date.now() - 1 * H).toISOString(), from: C, to: A, trigger: 'launch' });
    appendSwitch({ at: new Date(Date.now() - 1 * H).toISOString(), from: B, to: A, trigger: 'use' });
    await blocked(/2 automatic switches in the last 5 h \(limit 2\)/);
  });

  it('the cap counts only the last 5 hours', async () => {
    appendSwitch({ at: new Date(Date.now() - 6 * H).toISOString(), from: B, to: A, trigger: 'launch' });
    appendSwitch({ at: new Date(Date.now() - 1 * H).toISOString(), from: C, to: A, trigger: 'launch' });
    cache(0.04, [quota(B, 0.6)]);

    await main(['run']);

    expect(active()).toBe(B);
  });

  it('a blocked launch never waits for a live agy usage', async () => {
    writeFileSync(join(home, 'settings.json'), JSON.stringify({ useG1Credits: true }));
    vi.mocked(vault.snapshotFor).mockImplementation(async ({ email }) => quota(email, 0.02));

    await main(['run']);

    expect(vault.snapshotFor).not.toHaveBeenCalled();
    expect(launch).toHaveBeenCalledTimes(1);
  });

  it('a useG1Credits that is not true at the top level does not block', async () => {
    writeFileSync(join(home, 'settings.json'), JSON.stringify({ nested: { useG1Credits: true }, useG1Credits: 'yes' }));
    cache(0.04, [quota(B, 0.6)]);

    await main(['run']);

    expect(active()).toBe(B);
  });
});

describe('rules 5 and 6 at launch', () => {
  it('never offers a manual-only account', async () => {
    await main(['manual', 'PRO-2']);
    cache(0.04, [quota(B, 1), quota(C, 0.4)]);

    await main(['run']);

    expect(questions()[0]).toMatch(/Switch to PRO-3/);
  });
});

describe('pure policy', () => {
  it('estimates a cached score as a lower bound that refills after its reset', () => {
    const now = Date.parse('2026-12-08T10:00:00Z');
    expect(estimatedFraction(quota(B, 0.2, '2026-12-08T11:00:00Z'), now)).toBe(0.2);
    expect(estimatedFraction(quota(B, 0.2, '2026-12-08T09:00:00Z'), now)).toBe(1);
  });

  it('ranks known accounts above the reserve first, then accounts with no data', () => {
    const profile = (email: string, label: string) => ({ email, label, addedAt: '', fingerprint: email });
    const pick = pickLaunchCandidate(
      [
        { profile: profile(B, 'PRO-2') },
        { profile: profile(C, 'PRO-3'), snapshot: quota(C, 0.04) },
        { profile: profile(D, 'PRO-4'), snapshot: quota(D, 0.2) },
      ],
      0.05,
    );
    expect(pick?.profile.email).toBe(D);
  });
});

describe('agy environment checks', () => {
  it('recognises the Antigravity desktop app in a process list', () => {
    expect(agy.antigravityAppIn('/sbin/launchd\n/Applications/Antigravity.app/Contents/MacOS/Electron\n')).toBe(true);
    expect(agy.antigravityAppIn('/usr/local/bin/agy\n/Applications/Antigravity.app/Contents/Resources/helper\n')).toBe(false);
  });

  it('reads useG1Credits from the agy data dir', () => {
    expect(agy.g1CreditsOn()).toBe(false);
    writeFileSync(join(home, 'settings.json'), JSON.stringify({ useG1Credits: true }));
    expect(agy.g1CreditsOn()).toBe(true);
  });
});

describe('review round', () => {
  it.each([
    ['the vault lock is busy', () => tryLock('another agyp command')],
    ['the candidate credential is missing', () => { vault.delSecret(B); return null; }],
  ])('a failed switch after yes still starts agy on the current account: %s', async (_name, during) => {
    let release: (() => void) | null = null;
    confirm.mockImplementation(async () => {
      release = during();
      return true;
    });
    launch.mockImplementation(() => {
      liveAtLaunch = agy.readLiveRaw();
      (release as (() => void) | null)?.();
      return 0;
    });
    cache(0.04, [quota(B, 0.6)]);

    await main(['run']);

    expect(launch).toHaveBeenCalledTimes(1);
    expect(liveAtLaunch).toBe(blob(A));
    expect(err()).toMatch(/not switched: .*; starting agy on PRO-1/);
    expect(readSwitchLog()).toEqual([]);
  });

  it.each([
    ['frozen', () => saveConfig({ ...loadConfig(), autoSwitchFrozen: { at: new Date().toISOString(), email: C, reason: 'TOS_VIOLATION' } }), /frozen/],
    ['active marked manual', () => {
      const index = vault.loadIndex();
      vault.saveIndex(vault.upsert(index, { ...vault.resolve(index, 'PRO-1'), manual: true }));
    }, /manual-only/],
    ['another agy started', () => vi.mocked(agy.agyRunning).mockReturnValue(true), /another agy/],
    ['the Antigravity app started', () => vi.mocked(agy.antigravityAppRunning).mockReturnValue(true), /Antigravity app/],
    ['useG1Credits turned on', () => writeFileSync(join(home, 'settings.json'), JSON.stringify({ useG1Credits: true })), /AI credits overages/],
    ['the cap was reached', () => {
      appendSwitch({ at: new Date(Date.now() - H).toISOString(), from: B, to: A, trigger: 'launch' });
      appendSwitch({ at: new Date(Date.now() - H).toISOString(), from: C, to: A, trigger: 'launch' });
    }, /automatic switches/],
  ])('every blocker is checked again after yes: %s', async (_name, during, reason) => {
    confirm.mockImplementation(async () => {
      during();
      return true;
    });
    cache(0.04, [quota(B, 0.6)]);

    await main(['run']);

    expect(active()).toBe(A);
    expect(liveAtLaunch).toBe(blob(A));
    expect(err()).toMatch(reason);
    expect(readSwitchLog().filter((entry) => entry.trigger === 'launch' && entry.to === B)).toEqual([]);
  });

  it('a snapshot taken before the account was last used is no data (lastUsed)', async () => {
    cache(0.04, [quota(B, 0.8), quota(C, 0.4)]);
    const index = vault.loadIndex();
    vault.saveIndex(vault.upsert(index, { ...vault.resolve(index, 'PRO-2'), lastUsed: new Date(Date.now() - H).toISOString() }));

    await main(['run']);

    expect(questions()[0]).toMatch(/Switch to PRO-3 \(40% or more/);
  });

  it('a snapshot taken before the account was last switched away from is no data (switch log)', async () => {
    cache(0.04, [quota(B, 0.8)]);
    appendSwitch({ at: new Date(Date.now() - 6 * H).toISOString(), from: A, to: B, trigger: 'use' });
    appendSwitch({ at: new Date(Date.now() - H).toISOString(), from: B, to: A, trigger: 'use' });

    await main(['run']);

    expect(questions()[0]).toMatch(/Switch to PRO-2 \(no quota data yet\)/);
  });

  it('the data age comes from the account\'s own fetch time, else "age unknown"', async () => {
    cache(0.04, [quota(B, 0.62)]);
    const file = JSON.parse(readFileSync(usageCachePath(), 'utf8'));
    delete file.fetchedAt[B];
    file.lastUpdated = new Date().toISOString();
    writeFileSync(usageCachePath(), JSON.stringify(file));

    await main(['run']);

    expect(questions()[0]).toMatch(/Switch to PRO-2 \(62% or more, age unknown\)\?$/);
  });

  it('the cap counts only automatic switches into the active group', async () => {
    appendSwitch({ at: new Date(Date.now() - H).toISOString(), from: A, to: D, trigger: 'launch' });
    appendSwitch({ at: new Date(Date.now() - H).toISOString(), from: A, to: D, trigger: 'launch' });
    cache(0.04, [quota(B, 0.6)]);

    await main(['run']);

    expect(active()).toBe(B);
  });

  it('the cap limit counts only eligible accounts with a saved credential', async () => {
    vault.delSecret(C); // PRO-1 and PRO-2 left: one automatic switch per 5 hours
    appendSwitch({ at: new Date(Date.now() - H).toISOString(), from: B, to: A, trigger: 'launch' });
    cache(0.04, [quota(B, 0.6)]);

    await main(['run']);

    expect(active()).toBe(A);
    expect(err()).toMatch(/1 automatic switch in the last 5 h \(limit 1\)/);
  });

  it('Ctrl-D at the question is a no: agy starts on the current account', async () => {
    confirm.mockResolvedValue(false);
    cache(0.04, [quota(B, 0.6)]);

    await main(['run']);

    expect(liveAtLaunch).toBe(blob(A));
  });
});
