/**
 * Regression tests for the logic flaws fixed in 0.6.0. Each test failed on 0.5.1.
 * Fake keyring (file store) and fake agy (`snapshotFor`, `launchAgy`, process list); the
 * real keyring and the real agy are never touched.
 */
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as agy from '../src/agy.js';
import { main } from '../src/index.js';
import * as keyring from '../src/keyring.js';
import { renderSnapshot } from '../src/render.js';
import { recordUsageSnapshots } from '../src/stats.js';
import { saveConfig } from '../src/config.js';
import type { Snapshot } from '../src/usage.js';
import * as vault from '../src/vault.js';

const emails = ['a@example.com', 'b@example.com', 'c@example.com'];
const blob = (email: string) => JSON.stringify({ token: { refresh_token: email, access_token: 'old' }, extra: 1 });
const quota = (email: string, fraction = 0, resetTime?: string): Snapshot => ({
  email,
  models: [],
  quotaGroups: [
    {
      displayName: 'Quota',
      buckets: [
        {
          bucketId: 'weekly',
          displayName: 'Weekly',
          window: 'weekly',
          remainingFraction: fraction,
          ...(resetTime ? { resetTime, timeUntilResetMs: Date.parse(resetTime) - Date.now() } : {}),
        },
      ],
    },
  ],
});

let home: string;

function seed(labels: (string | undefined)[] = [undefined, undefined, undefined]): void {
  vault.saveIndex({
    version: 1,
    profiles: emails.map((email, i) => ({
      email,
      addedAt: '',
      fingerprint: vault.fingerprint(email),
      ...(labels[i] ? { label: labels[i] } : {}),
    })),
  });
  for (const email of emails) vault.setSecret(email, blob(email));
  agy.writeLive(blob(emails[0]!));
}

const printed = () => vi.mocked(console.log).mock.calls.map(([line]) => String(line)).join('\n');
const warned = () => vi.mocked(console.error).mock.calls.map(([line]) => String(line)).join('\n');

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'agyp-flaws-'));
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
  seed();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

describe('quota checks that install another account temporarily', () => {
  it('never saves one account token under another when a second agyp runs mid-check', async () => {
    seed(['PRO-1', 'PRO-2', 'PRO-3']);
    vi.spyOn(vault, 'snapshotFor').mockImplementation(async ({ email }) => {
      // The owner runs `agyp status` in another pane while `use best` probes b@.
      if (email === emails[1]) await main(['status']);
      return quota(email, email === emails[0] ? 0 : 0.5);
    });

    await main(['use', 'best', '--refresh']).catch(() => {});

    expect(vault.getSecret(emails[1]!)).toBe(blob(emails[1]!));
    expect(vault.getSecret(emails[0]!)).toBe(blob(emails[0]!));
  });

  it('refuses a second switching command while one is in progress, with the command to retry', async () => {
    seed(['PRO-1', 'PRO-2', 'PRO-3']);
    let second: unknown;
    vi.spyOn(vault, 'snapshotFor').mockImplementation(async ({ email }) => {
      if (email === emails[1]) second = await main(['use', '3']).catch((err: unknown) => err);
      return quota(email, email === emails[0] ? 0 : 0.5);
    });

    await main(['use', 'best', '--refresh']);

    expect(second).toBeInstanceOf(Error);
    expect(String(second)).toMatch(/another agyp command is running/);
    expect(String(second)).toContain('then run: agyp use 3');
    expect(vault.activeEmail(vault.loadIndex())).toBe(emails[1]);
  });

  it('does not save or record a probe when another tool swapped the live account mid-check', async () => {
    seed(['PRO-1', 'PRO-2', 'PRO-3']);
    vi.spyOn(vault, 'snapshotFor').mockImplementation(async ({ email }) => {
      // OneBridge's `onebridge agy` (no shared lock) installs c@ while agyp probes b@.
      if (email === emails[1]) agy.writeLive(blob(emails[2]!));
      return quota(email, email === emails[0] ? 0 : 0.5);
    });

    await main(['use', 'best', '--refresh']).catch(() => {});

    expect(vault.getSecret(emails[1]!)).toBe(blob(emails[1]!));
    expect(vault.getSecret(emails[2]!)).toBe(blob(emails[2]!));
    expect(vault.activeEmail(vault.loadIndex())).not.toBe(emails[1]);
  });

  it('puts the original account back as soon as Ctrl+C arrives during a probe', async () => {
    seed(['PRO-1', 'PRO-2', 'PRO-3']);
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    let liveAfterSignal: string | null = null;
    vi.spyOn(vault, 'snapshotFor').mockImplementation(async ({ email }) => {
      if (email === emails[1]) {
        process.emit('SIGINT');
        liveAfterSignal = agy.readLiveRaw();
      }
      return quota(email, email === emails[0] ? 0 : 0.5);
    });

    await main(['use', 'best', '--refresh']).catch(() => {});

    expect(liveAfterSignal).toBe(blob(emails[0]!));
    expect(exit).toHaveBeenCalledWith(130);
  });
});

describe('an unsaved live credential', () => {
  const unsaved = blob('unsaved@example.com');

  it.each([
    ['use', ['use', '2']],
    ['run <account>', ['run', '2']],
    ['login', ['login', 'new', '--email', 'new@example.com', '--default-browser']],
  ])('is never overwritten by %s; the refusal says how to save it', async (_name, argv) => {
    agy.writeLive(unsaved);
    const launch = vi.spyOn(agy, 'launchAgy').mockReturnValue(0);

    const err = await main(argv).catch((error: unknown) => error);

    expect(String(err)).toContain('agyp adopt <label> --email <address>');
    expect(agy.readLiveRaw()).toBe(unsaved);
    expect(launch).not.toHaveBeenCalled();
  });
});

describe('quota read from the cache', () => {
  const t0 = Date.parse('2026-12-08T00:00:00Z');
  const at = (ms: number) => new Date(t0 + ms).toISOString();
  const H = 3_600_000;

  beforeEach(() => {
    vi.stubEnv('TZ', 'Asia/Jayapura');
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(t0);
    seed(['TRIAL-1', 'TRIAL-2', 'PRO-1']);
  });

  it('counts the reset down from its real time, shown in local time with the zone', async () => {
    recordUsageSnapshots([quota(emails[1]!, 0, at(3 * H))], new Date(t0));
    vi.setSystemTime(t0 + 4 * 60_000);
    vi.spyOn(vault, 'snapshotFor').mockImplementation(async ({ email }) => quota(email, 0, at(5 * H)));

    const err = await main(['use', 'best']).catch((error: unknown) => error);

    const out = String(err);
    expect(out).toContain('2h 56m');
    expect(out).not.toContain('3h 0m');
    expect(out).toMatch(/12:00 GMT\+9/);
  });

  it('says a switch was decided on cached quota, and how old it was', async () => {
    recordUsageSnapshots([quota(emails[1]!, 0.5)], new Date(t0));
    vi.setSystemTime(t0 + 4 * 60_000);
    vi.spyOn(vault, 'snapshotFor').mockImplementation(async ({ email }) => quota(email, 0, at(5 * H)));

    await main(['use', 'best']);

    expect(vault.activeEmail(vault.loadIndex())).toBe(emails[1]);
    expect(printed()).toMatch(/from cache, 4m old/);
    expect(printed()).toContain('--refresh');
  });

  it('labels the stats recommendation with the age of its data', async () => {
    recordUsageSnapshots([quota(emails[1]!, 0.5)], new Date(t0));
    vi.setSystemTime(t0 + 2 * H);

    await main(['stats']);

    expect(printed()).toMatch(/2h 0m old/);
  });

  it('never counts down to a reset that already passed', () => {
    const stale = quota(emails[1]!, 0.2, at(1 * H));
    vi.setSystemTime(t0 + 2 * H);

    const out = renderSnapshot(stale);

    expect(out).not.toMatch(/resets in/);
    expect(out).toContain('reset passed');
  });
});

describe.skipIf(process.platform === 'win32')('files under the vault directory', () => {
  const mode = (path: string) => statSync(path).mode & 0o777;

  it('end up private (dir 0700, files 0600) even when they existed with looser modes', async () => {
    chmodSync(home, 0o755);
    for (const name of ['profiles.json', 'config.json', 'usage_stats.json']) {
      writeFileSync(join(home, name), name === 'profiles.json' ? readFileSync(join(home, name)) : '{}');
      chmodSync(join(home, name), 0o644);
    }
    vi.spyOn(vault, 'snapshotFor').mockImplementation(async ({ email }) => quota(email, 0.5));

    await main(['min', '7']);
    await main(['use', '2']);
    await main(['usage']);

    expect(mode(home)).toBe(0o700);
    for (const name of ['profiles.json', 'config.json', 'usage_stats.json']) expect(mode(join(home, name))).toBe(0o600);
  });

  it('are replaced whole or not at all: a failed write leaves the old file and says so', () => {
    saveConfig({ minRemaining: 5 });
    const index = readFileSync(join(home, 'profiles.json'), 'utf8');
    const config = readFileSync(join(home, 'config.json'), 'utf8');
    chmodSync(home, 0o500); // no new files can be created: the temp file write fails
    try {
      expect(() => vault.saveIndex({ version: 1, profiles: [] })).toThrow();
      expect(() => saveConfig({ minRemaining: 9 })).toThrow();
    } finally {
      chmodSync(home, 0o700);
    }
    expect(readFileSync(join(home, 'profiles.json'), 'utf8')).toBe(index);
    expect(readFileSync(join(home, 'config.json'), 'utf8')).toBe(config);
  });
});

describe('agy process detection', () => {
  it('finds agy by its executable name, also under a path with spaces, and nothing else', () => {
    const ps = [
      '  2387 ttys011  agy',
      '  2772 ??       /Volumes/My Disk/tools/agy',
      '  3001 ttys004  /Users/me/.local/bin/agyp',
      '  3002 ??       /Users/me/apps/onebridge/onebridge',
      '  3003 ttys005  vim',
      '  3004 ??       /Applications/Antigravity.app/Contents/MacOS/Electron',
      '',
    ].join('\n');

    expect(agy.agyPidsIn(ps)).toEqual([
      { pid: 2387, tty: 'ttys011' },
      { pid: 2772, tty: undefined },
    ]);
  });
});

describe('refusals', () => {
  const failure = async (argv: string[]) => {
    const err = (await main(argv).catch((error: unknown) => error)) as (Error & { exitCode?: number }) | undefined;
    expect(err).toBeInstanceOf(Error);
    return err!;
  };
  const lastLine = (err: Error) => err.message.trim().split('\n').pop()!;

  it('--force no longer switches under a running agy; the message names the processes and the retry', async () => {
    vi.mocked(agy.agyRunning).mockReturnValue(true);
    vi.spyOn(agy, 'runningAgy').mockReturnValue([
      { pid: 2387, tty: 'ttys011', args: 'agy' },
      { pid: 2772, args: 'agy -p review' },
    ]);

    const err = await failure(['use', '2', '--force']);

    expect(err.exitCode).toBe(4);
    expect(err.message).toContain('2 processes: pid 2387 on ttys011, pid 2772 in the background');
    expect(lastLine(err)).toContain('then run: agyp use 2');
    expect(err.message).toContain('--ignore-running-agy');
    expect(agy.readLiveRaw()).toBe(blob(emails[0]!));
  });

  it('switches under a running agy only with the explicit --ignore-running-agy', async () => {
    vi.mocked(agy.agyRunning).mockReturnValue(true);
    vi.spyOn(agy, 'runningAgy').mockReturnValue([{ pid: 1, args: 'agy' }]);

    await main(['use', '2', '--ignore-running-agy']);

    expect(vault.activeEmail(vault.loadIndex())).toBe(emails[1]);
  });

  it.each([
    ['unknown account', ['use', 'nobody'], 2, 'agyp list'],
    ['ambiguous account', ['use', 'x'], 2, 'agyp list'],
    ['missing account', ['use'], 2, 'agyp use best --refresh'],
    ['unknown command', ['swtich', '2'], 2, 'agyp help'],
    ['unsaved live credential', ['use', 'best'], 5, 'agyp adopt <label> --email <address>'],
  ])('%s: exit %i, ending with the command to run next', async (_name, argv, code, next) => {
    seed(['TRIAL-1', 'TRIAL-2', 'PRO-1']);
    if (argv[1] === 'best') agy.writeLive(blob('unsaved@example.com'));
    if (argv[1] === 'x') {
      const index = vault.loadIndex();
      vault.saveIndex({
        ...index,
        profiles: [...index.profiles, ...['x1@example.com', 'x2@example.com'].map((email) => ({ email, addedAt: '', fingerprint: email }))],
      });
    }

    const err = await failure(argv as string[]);

    expect(err.exitCode).toBe(code);
    expect(lastLine(err)).toContain(next);
  });

  it('use best exits 3 when no account is above the reserve, so `agyp use best && agy` does not start agy', async () => {
    seed(['TRIAL-1', 'TRIAL-2', 'PRO-1']);
    vi.spyOn(vault, 'snapshotFor').mockImplementation(async ({ email }) => quota(email, 0.01));

    const err = await failure(['use', 'best', '--refresh']);

    expect(err.exitCode).toBe(3);
    expect(err.message).toContain('no TRIAL account above 5% remaining');
    expect(lastLine(err)).toContain('agyp use <account>');
    expect(agy.readLiveRaw()).toBe(blob(emails[0]!));
  });
});

describe.skipIf(process.platform === 'win32')('agy session exit', () => {
  it('reports a killed agy as killed (128 + signal), not as a clean exit', () => {
    const bin = mkdtempSync(join(tmpdir(), 'agyp-fake-agy-'));
    writeFileSync(join(bin, 'agy'), '#!/bin/sh\nkill -TERM $$\n', { mode: 0o755 });
    vi.stubEnv('PATH', `${bin}:${process.env.PATH}`);
    try {
      expect(agy.launchAgy([])).toBe(143);
    } finally {
      rmSync(bin, { recursive: true, force: true });
    }
  });

  it('saves the token agy refreshed to the account that ran it, even when agy exits non-zero', async () => {
    const refreshed = JSON.stringify({ token: { refresh_token: emails[1], access_token: 'new' }, extra: 1 });
    vi.spyOn(agy, 'launchAgy').mockImplementation(() => {
      agy.writeLive(refreshed);
      return 1;
    });
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);

    await main(['run', '2']);

    expect(exit).toHaveBeenCalledWith(1);
    expect(vault.getSecret(emails[1]!)).toBe(refreshed);
    expect(vault.getSecret(emails[0]!)).toBe(blob(emails[0]!));
  });
});
