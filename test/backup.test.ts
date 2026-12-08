/**
 * Encrypted backup and restore of saved accounts. Fake keyring (an in-memory map)
 * and a stubbed passphrase prompt; the real keyring and agy are never touched.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as agy from '../src/agy.js';
import { main } from '../src/index.js';
import * as keyring from '../src/keyring.js';
import * as prompt from '../src/prompt.js';
import * as vault from '../src/vault.js';

const emails = ['a@example.com', 'b@example.com', 'c@example.com'];
const blob = (email: string) => JSON.stringify({ token: { refresh_token: `refresh-${email}`, access_token: 'old' }, extra: 1 });
const PASS = 'correct horse battery staple';

let home: string;
let store: Map<string, string>;
let file: string;

function seed(): void {
  vault.saveIndex({
    version: 1,
    profiles: emails.map((email, i) => ({ email, addedAt: '2026-01-01T00:00:00.000Z', fingerprint: vault.fingerprint(`refresh-${email}`), label: `PRO-${i + 1}` })),
  });
  for (const email of emails) vault.setSecret(email, blob(email));
  agy.writeLive(blob(emails[0]!));
}

/** Answers the passphrase prompts in order. */
function typed(...answers: string[]): void {
  const queue = [...answers];
  vi.spyOn(prompt, 'readPassphrase').mockImplementation(async () => {
    const next = queue.shift();
    if (next === undefined) throw new Error('unexpected passphrase prompt');
    return next;
  });
}

function wipeVault(): void {
  for (const email of emails) vault.delSecret(email);
  vault.saveIndex({ version: 1, profiles: [] });
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'agyp-backup-'));
  file = join(home, 'accounts.agyp-backup');
  store = new Map();
  vi.stubEnv('AGYP_HOME', join(home, 'vault'));
  vi.stubEnv('GEMINI_CLI_DATA_DIR', join(home, 'agy'));
  vi.stubEnv('AGY_CLI_FORCE_FILE_TOKEN_STORAGE', '');
  vi.stubEnv('NO_COLOR', '1');
  vi.spyOn(keyring, 'get').mockImplementation((service, account) => store.get(`${service}/${account}`) ?? null);
  vi.spyOn(keyring, 'set').mockImplementation((service, account, secret) => {
    store.set(`${service}/${account}`, secret);
  });
  vi.spyOn(keyring, 'del').mockImplementation((service, account) => {
    store.delete(`${service}/${account}`);
  });
  vi.spyOn(agy, 'agyRunning').mockReturnValue(false);
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  seed();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

describe('agyp backup and restore', () => {
  it('restores every saved account and its credential from an encrypted backup', async () => {
    typed(PASS, PASS, PASS);
    await main(['backup', file]);
    wipeVault();

    await main(['restore', file]);

    for (const email of emails) expect(vault.getSecret(email)).toBe(blob(email));
    const restored = vault.loadIndex().profiles;
    expect(restored.map((p) => [p.email, p.label, p.fingerprint])).toEqual(
      emails.map((email, i) => [email, `PRO-${i + 1}`, vault.fingerprint(`refresh-${email}`)]),
    );
  });

  it('writes an owner-only file with no token or email in readable form', async () => {
    typed(PASS, PASS);

    await main(['backup', file]);

    const text = readFileSync(file, 'utf8');
    for (const email of emails) {
      expect(text).not.toContain(email);
      expect(text).not.toContain(`refresh-${email}`);
    }
    if (process.platform !== 'win32') expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  it('refuses to overwrite an existing file', async () => {
    writeFileSync(file, 'keep me');
    typed(PASS, PASS);

    await expect(main(['backup', file])).rejects.toThrow(/already exists/);
    expect(readFileSync(file, 'utf8')).toBe('keep me');
  });

  it('refuses a short passphrase or two that differ, and writes nothing', async () => {
    typed('short', PASS, `${PASS}!`);
    await expect(main(['backup', file])).rejects.toThrow(/at least 12/);
    await expect(main(['backup', file])).rejects.toThrow(/differ/);
    expect(existsSync(file)).toBe(false);
  });

  it('rejects a wrong passphrase or a modified file and changes nothing', async () => {
    typed(PASS, PASS, 'wrong passphrase here', PASS);
    await main(['backup', file]);
    wipeVault();

    await expect(main(['restore', file])).rejects.toThrow(/wrong passphrase or damaged backup/);
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as { data: string };
    const data = Buffer.from(parsed.data, 'base64');
    data[0] = data[0]! ^ 1;
    writeFileSync(file, JSON.stringify({ ...parsed, data: data.toString('base64') }));
    await expect(main(['restore', file])).rejects.toThrow(/wrong passphrase or damaged backup/);

    expect(vault.loadIndex().profiles).toEqual([]);
    for (const email of emails) expect(vault.getSecret(email)).toBeNull();
  });

  it('never changes the live account', async () => {
    typed(PASS, PASS, PASS);
    await main(['backup', file]);
    agy.writeLive(blob('other@example.com'));

    await main(['restore', file]);

    expect(agy.readLiveRaw()).toBe(blob('other@example.com'));
  });

  it('keeps a different saved credential unless --replace is given', async () => {
    typed(PASS, PASS, PASS, PASS);
    await main(['backup', file]);
    const newer = JSON.stringify({ token: { refresh_token: 'refresh-newer', access_token: 'x' } });
    vault.setSecret(emails[1]!, newer);
    const index = vault.loadIndex();
    vault.saveIndex(vault.upsert(index, { ...index.profiles.find((p) => p.email === emails[1])!, fingerprint: vault.fingerprint('refresh-newer') }));

    await main(['restore', file]);
    expect(vault.getSecret(emails[1]!)).toBe(newer);

    await main(['restore', file, '--replace']);
    expect(vault.getSecret(emails[1]!)).toBe(blob(emails[1]!));
  });
});
