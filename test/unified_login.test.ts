/**
 * agy 1.5.30+ keeps a "unified" Google sign-in in its own keyring entry
 * (`gemini` / `antigravity-unified`) and selects it with an empty marker file. agyp 0.8.0
 * knew only the older entry: a new sign-in was lost and a switch had no effect.
 * Fake keyring (an in-memory map or a file store) and a fake agy; nothing real is touched.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as agy from '../src/agy.js';
import { main } from '../src/index.js';
import * as keyring from '../src/keyring.js';
import type { Snapshot } from '../src/usage.js';
import * as vault from '../src/vault.js';

const LEGACY = 'gemini/antigravity';
const UNIFIED = 'gemini/antigravity-unified';
const OLD = 'old@example.com';
const OTHER = 'other@example.com';
const NEW = 'new@example.com';

const legacy = (email: string) => JSON.stringify({ token: { refresh_token: email, access_token: 'x' }, auth_method: 'consumer' });
const unified = (email: string) =>
  JSON.stringify({ token: { refresh_token: `u-${email}`, access_token: 'x' }, auth_method: 'consumer', unified: true });

let home: string;
let data: string;
let store: Map<string, string>;
let out: string[];
const marker = () => join(home, '.gemini', 'antigravity-unified-session');
const fileMarker = () => join(data, 'antigravity-oauth-token-unified-session');

/** What agy 1.5.30+ itself would load: the marker picks the entry, the other one is ignored. */
const agyLoads = () => store.get(existsSync(marker()) ? UNIFIED : LEGACY);

/** A Google sign-in inside agy 1.5.30+: its own entry, the marker, and the older entry removed. */
function agySignsIn(email: string): void {
  store.set(UNIFIED, unified(email));
  store.delete(LEGACY);
  mkdirSync(dirname(marker()), { recursive: true });
  writeFileSync(marker(), '');
}

function save(email: string, label: string, raw: string): void {
  const index = vault.loadIndex();
  vault.setSecret(email, raw);
  const print = vault.fingerprint(agy.parseBlob(raw).token.refresh_token);
  vault.saveIndex(vault.upsert(index, { email, label, addedAt: '', fingerprint: print }));
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'agyp-unified-'));
  data = join(home, '.gemini', 'antigravity-cli');
  vi.stubEnv('HOME', home);
  vi.stubEnv('USERPROFILE', home);
  vi.stubEnv('AGYP_HOME', join(home, 'vault'));
  vi.stubEnv('GEMINI_CLI_DATA_DIR', '');
  vi.stubEnv('AGY_CLI_FORCE_FILE_TOKEN_STORAGE', '');
  vi.stubEnv('AGY_UNIFIED_LOGIN', '');
  vi.stubEnv('NO_COLOR', '1');
  store = new Map();
  vi.spyOn(keyring, 'get').mockImplementation((service, account) => store.get(`${service}/${account}`) ?? null);
  vi.spyOn(keyring, 'set').mockImplementation((service, account, secret) => {
    store.set(`${service}/${account}`, secret);
  });
  vi.spyOn(keyring, 'del').mockImplementation((service, account) => {
    store.delete(`${service}/${account}`);
  });
  vi.spyOn(keyring, 'backendAvailable').mockReturnValue({ ok: true, detail: 'test keyring' });
  vi.spyOn(agy, 'agyRunning').mockReturnValue(false);
  out = [];
  const capture = (...args: unknown[]) => void out.push(args.join(' '));
  vi.spyOn(console, 'log').mockImplementation(capture);
  vi.spyOn(console, 'error').mockImplementation(capture);

  save(OLD, 'PRO-1', legacy(OLD));
  save(OTHER, 'PRO-2', legacy(OTHER));
  store.set(LEGACY, legacy(OLD));
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

describe('agyp login with a unified sign-in', () => {
  it('saves the account agy signed in to and leaves it active', async () => {
    vi.spyOn(agy, 'launchAgy').mockImplementation(() => {
      expect(agyLoads()).toBeUndefined(); // agy must start signed out, or it never asks
      agySignsIn(NEW);
      return 0;
    });

    await main(['login', 'TRIAL-2', '--email', NEW, '--default-browser']);

    expect(vault.resolve(vault.loadIndex(), 'TRIAL-2').email).toBe(NEW);
    expect(vault.getSecret(NEW)).toBe(unified(NEW));
    expect(vault.activeEmail(vault.loadIndex())).toBe(NEW);
    expect(agyLoads()).toBe(unified(NEW));
  });

  it('starts agy signed out when the previous account is a unified one', async () => {
    save(NEW, 'TRIAL-1', unified(NEW));
    agySignsIn(NEW);
    store.set(LEGACY, legacy(OLD)); // a leftover in the other entry must not sign agy in
    vi.spyOn(agy, 'launchAgy').mockImplementation(() => {
      expect(agyLoads()).toBeUndefined();
      expect(store.has(LEGACY)).toBe(false);
      return 0;
    });

    await expect(main(['login', 'TRIAL-2', '--email', 'x@example.com', '--default-browser'])).rejects.toThrow(/no new sign-in/);
    expect(agyLoads()).toBe(unified(NEW));
  });

  it('goes back to the previous account when the new sign-in cannot be saved', async () => {
    vi.spyOn(agy, 'launchAgy').mockImplementation(() => {
      agySignsIn(NEW);
      return 0;
    });

    await expect(main(['login', 'list', '--email', NEW, '--default-browser'])).rejects.toThrow(/command name/);
    expect(agyLoads()).toBe(legacy(OLD));
    expect(store.has(UNIFIED)).toBe(false);
  });

  it('accepts the address without --email', async () => {
    vi.spyOn(agy, 'launchAgy').mockImplementation(() => {
      agySignsIn(NEW);
      return 0;
    });

    await main(['login', 'TRIAL-2', NEW, '--default-browser']);
    expect(vault.resolve(vault.loadIndex(), 'TRIAL-2').email).toBe(NEW);
  });
});

describe('switching between older and unified sign-ins', () => {
  beforeEach(() => save(NEW, 'TRIAL-1', unified(NEW)));

  it('puts each account where agy looks for it', async () => {
    await main(['use', 'TRIAL-1']);
    expect(agyLoads()).toBe(unified(NEW));
    expect(vault.activeEmail(vault.loadIndex())).toBe(NEW);

    await main(['use', 'PRO-2']);
    expect(agyLoads()).toBe(legacy(OTHER));
    expect(vault.activeEmail(vault.loadIndex())).toBe(OTHER);
  });

  it('saves the token agy refreshed in the unified entry before switching away', async () => {
    await main(['use', 'TRIAL-1']);
    const refreshed = unified(NEW).replace('"x"', '"refreshed"');
    store.set(UNIFIED, refreshed);

    await main(['use', 'PRO-1']);
    expect(vault.getSecret(NEW)).toBe(refreshed);
    expect(vault.getSecret(OLD)).toBe(legacy(OLD));
  });

  it('checks quota across both kinds and restores the active one', async () => {
    await main(['use', 'TRIAL-1']);
    const seen: (string | undefined)[] = [];
    vi.spyOn(vault, 'snapshotFor').mockImplementation(async ({ email }): Promise<Snapshot> => {
      seen.push(agyLoads());
      return {
        email,
        models: [],
        quotaGroups: [{ displayName: 'Q', buckets: [{ bucketId: 'weekly', displayName: 'W', window: 'weekly', remainingFraction: 0.5 }] }],
      };
    });

    await main(['usage', '--all']);
    expect(seen.sort()).toEqual([legacy(OLD), legacy(OTHER), unified(NEW)].sort());
    expect(agyLoads()).toBe(unified(NEW));
  });

  it('refuses a unified account when AGY_UNIFIED_LOGIN turns that sign-in off, and changes nothing', async () => {
    vi.stubEnv('AGY_UNIFIED_LOGIN', '0');
    await expect(main(['use', 'TRIAL-1'])).rejects.toThrow(/AGY_UNIFIED_LOGIN/);
    expect(store.get(LEGACY)).toBe(legacy(OLD));
    expect(store.has(UNIFIED)).toBe(false);
    expect(existsSync(marker())).toBe(false);
  });
});

describe('a unified sign-in made outside agyp', () => {
  beforeEach(() => {
    agySignsIn(NEW);
    store.set(LEGACY, legacy(OLD)); // what agyp 0.8.0 left behind after a failed login
  });

  it('is not reported as the account in the older entry', async () => {
    await main(['status', '--json']);
    expect(JSON.parse(out.join('\n'))).toMatchObject({ signedIn: true, activeProfile: null });
  });

  it('is not lost by a switch, and adopt saves it without signing in again', async () => {
    await expect(main(['use', 'PRO-2'])).rejects.toThrow(/not a saved profile/);
    expect(agyLoads()).toBe(unified(NEW));

    await main(['adopt', 'TRIAL-2', '--email', NEW]);
    expect(vault.getSecret(NEW)).toBe(unified(NEW));
    expect(vault.getSecret(OLD)).toBe(legacy(OLD));
    expect(vault.activeEmail(vault.loadIndex())).toBe(NEW);
  });

  it('is ignored when AGY_UNIFIED_LOGIN is off, as agy does', () => {
    for (const off of ['0', 'false', 'off']) {
      vi.stubEnv('AGY_UNIFIED_LOGIN', off);
      expect(agy.readLiveRaw()).toBe(legacy(OLD));
    }
    vi.stubEnv('AGY_UNIFIED_LOGIN', 'true');
    expect(agy.readLiveRaw()).toBe(unified(NEW));
  });
});

describe('without a keyring', () => {
  beforeEach(() => {
    vi.stubEnv('AGY_CLI_FORCE_FILE_TOKEN_STORAGE', '1');
    vi.spyOn(keyring, 'get').mockReturnValue(null);
    vi.spyOn(keyring, 'set').mockImplementation(() => { throw new Error('test file store'); });
    vi.spyOn(keyring, 'del').mockImplementation(() => { throw new Error('test file store'); });
  });

  it('uses the unified token file and its own marker', () => {
    agy.writeLive(unified(NEW));
    expect(readFileSync(join(data, 'antigravity-oauth-token-unified'), 'utf8')).toBe(unified(NEW));
    expect(existsSync(fileMarker())).toBe(true);
    expect(agy.readLiveRaw()).toBe(unified(NEW));

    agy.writeLive(legacy(OLD));
    expect(existsSync(fileMarker())).toBe(false);
    expect(agy.readLiveRaw()).toBe(legacy(OLD));

    agy.clearLive();
    expect(agy.readLiveRaw()).toBeNull();
    expect(existsSync(join(data, 'antigravity-oauth-token-unified'))).toBe(false);
  });
});
