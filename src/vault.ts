/**
 * Profile storage.
 *
 * Two halves, deliberately split:
 *   - secrets  -> OS keyring, service `agy-profiler`, account = the email
 *   - metadata -> ~/.agy-profiler/profiles.json (no secrets, safe to read/back up)
 *
 * The index carries a *fingerprint* of each profile's refresh token so we can
 * answer "which profile is agy currently logged in as?" with a single keyring
 * read instead of decrypting every profile.
 */
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { parseBlob, readLiveRaw, writeLive } from './agy.js';
import { CredentialError, UsageError, UserError } from './args.js';
import { writePrivateFile } from './fsutil.js';
import { fetchAgyUsage, type Snapshot } from './usage.js';
import * as keyring from './keyring.js';
import { ALL_COMMAND_NAMES, COMMAND_ALIASES, findBestMatch, formatSuggestion } from './suggest.js';

export const VAULT_SERVICE = 'agy-profiler';
/** Holds the outgoing credential while `agyp login` runs, so a crash can't lose it. */
export const PENDING_ACCOUNT = '_pending';
/** Holds the live credential while a read-only quota check temporarily installs another profile. */
export const SWITCH_BACKUP_ACCOUNT = '_switch';

export interface ProfileMeta {
  email: string;
  label?: string;
  disabled?: boolean;
  /** Manual-only: `use best`, `run best`, `disable` and the launch check never pick it; `use <account>` still does. */
  manual?: boolean;
  /** sha256(refresh_token) truncated; identity check without exposing the token. */
  fingerprint: string;
  addedAt: string;
  lastUsed?: string;
}

export interface VaultIndex {
  version: 1;
  /** Email of the profile we last installed into agy's keyring entry. */
  active?: string;
  profiles: ProfileMeta[];
}

export function vaultDir(): string {
  return process.env.AGYP_HOME || join(homedir(), '.agy-profiler');
}

export function secretsDir(): string {
  return join(vaultDir(), 'secrets');
}

export function indexPath(): string {
  return join(vaultDir(), 'profiles.json');
}

export function fingerprint(refreshToken: string): string {
  return createHash('sha256').update(refreshToken).digest('hex').slice(0, 16);
}

export function loadIndex(): VaultIndex {
  const path = indexPath();
  if (!existsSync(path)) return { version: 1, profiles: [] };
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as VaultIndex;
    if (!Array.isArray(parsed.profiles)) throw new Error('bad shape');
    const profiles = parsed.profiles
      .filter(
        (profile): profile is ProfileMeta =>
          Boolean(profile) &&
          typeof profile === 'object' &&
          typeof profile.email === 'string' &&
          typeof profile.fingerprint === 'string',
      )
      .map(({ manual, ...profile }) => (manual === true ? { ...profile, manual } : profile));
    return {
      version: 1,
      active: typeof parsed.active === 'string' ? parsed.active : undefined,
      profiles,
    };
  } catch {
    throw new UserError(`${path} is corrupt. Move it away to start over (secrets live in the keyring, not this file): mv ${path} ${path}.bad`);
  }
}

export function saveIndex(index: VaultIndex): void {
  writePrivateFile(indexPath(), JSON.stringify(index, null, 2) + '\n');
}

function encodeAccount(account: string): string {
  return Buffer.from(account, 'utf8').toString('hex');
}

export function getSecret(email: string): string | null {
  try {
    const val = keyring.get(VAULT_SERVICE, email);
    if (val !== null) return val;
  } catch {
    // Keyring unavailable, fall back to file store
  }
  const file = join(secretsDir(), encodeAccount(email));
  if (existsSync(file)) {
    try {
      return readFileSync(file, 'utf8');
    } catch {
      return null;
    }
  }
  return null;
}

/** Vault folders already warned about a plaintext fallback in this process. */
const warnedPlaintext = new Set<string>();

/** Saved credentials stored as owner-only files because the keyring refused them. */
export function plaintextSecretCount(): number {
  try {
    return readdirSync(secretsDir()).length;
  } catch {
    return 0;
  }
}

export function setSecret(email: string, raw: string): void {
  let keyringSuccess = false;
  try {
    keyring.set(VAULT_SERVICE, email, raw);
    keyringSuccess = true;
  } catch {
    // Keyring unavailable, fall back to file store
  }
  if (!keyringSuccess) {
    // A partially working keyring can still hold the old token; getSecret reads
    // that before the file, so remove it or the fallback write is invisible.
    try {
      keyring.del(VAULT_SERVICE, email);
    } catch {
      // Keyring is unavailable; the file is the only copy.
    }
    writePrivateFile(join(secretsDir(), encodeAccount(email)), raw);
    if (!warnedPlaintext.has(secretsDir())) {
      warnedPlaintext.add(secretsDir());
      console.error(
        `warning: the OS keyring refused a credential, so agyp saved it as an owner-only plaintext file in ${secretsDir()}. ` +
          'Fix the keyring (agyp doctor); the file moves into it the next time agyp saves that account.',
      );
    }
  } else {
    const file = join(secretsDir(), encodeAccount(email));
    if (existsSync(file)) {
      try {
        rmSync(file, { force: true });
      } catch {
        // ignore
      }
    }
  }
}

export function delSecret(email: string): void {
  try {
    keyring.del(VAULT_SERVICE, email);
  } catch {
    // Ignore keyring failure
  }
  const file = join(secretsDir(), encodeAccount(email));
  if (existsSync(file)) {
    try {
      rmSync(file, { force: true });
    } catch {
      // Ignore
    }
  }
}

/** Auto-switch group from a label like `TRIAL-1` or `PRO-4`; null means ungrouped. */
export function labelGroup(label?: string): string | null {
  if (!label) return null;
  const match = /^(.*)-\d+$/.exec(label.trim());
  return match ? match[1]!.toUpperCase() : null;
}

export function activeEmail(index: VaultIndex): string | null {
  const raw = readLiveRaw();
  if (!raw) return null;
  try {
    const print = fingerprint(parseBlob(raw).token.refresh_token);
    return index.profiles.find((p) => p.fingerprint === print)?.email ?? null;
  } catch {
    return null;
  }
}

export function install(index: VaultIndex, profile: ProfileMeta): VaultIndex {
  requireEnabled(profile);
  const raw = getSecret(profile.email);
  if (!raw) {
    throw new CredentialError(
      `no saved credential for ${profile.email}; its keyring entry is missing. Sign in again: agyp login --email ${profile.email}`,
    );
  }
  writeLive(raw);
  if (readLiveRaw() !== raw) throw new CredentialError('could not verify the installed credential. Check the keyring: agyp doctor');
  const print = fingerprint(parseBlob(raw).token.refresh_token);
  return {
    ...upsert(index, { ...profile, fingerprint: print, lastUsed: new Date().toISOString() }),
    active: profile.email,
  };
}

export function requireEnabled(profile: ProfileMeta): void {
  if (profile.disabled) throw new UsageError(`${profile.email} is disabled. Enable it first: agyp enable ${profile.label ?? profile.email}`);
}

export function validateLabel(label: string, currentEmail?: string, index?: VaultIndex): string {
  const trimmed = label.trim();
  if (/^\d+$/.test(trimmed)) {
    throw new UsageError('labels cannot be numbers only (numbers pick by list position). Use a name, e.g.: PRO-4');
  }
  // Labels are typed as targets (`agyp use work`, `agyp work login`), so keep them shell- and parser-safe.
  if (!/^[a-z0-9][a-z0-9._-]{0,31}$/i.test(trimmed)) {
    throw new UsageError('labels must be 1-32 characters: letters, digits, ".", "_" or "-", starting with a letter or digit, e.g.: PRO-4');
  }
  const lower = trimmed.toLowerCase();
  if (lower === 'auto' || lower === 'best' || ALL_COMMAND_NAMES.includes(lower) || Object.hasOwn(COMMAND_ALIASES, lower)) {
    throw new UsageError(`"${trimmed}" is a command name and cannot be used as a label. Pick another, e.g.: PRO-4`);
  }
  if (index) {
    const duplicate = index.profiles.find(
      (p) => p.email !== currentEmail && p.label?.toLowerCase() === trimmed.toLowerCase(),
    );
    if (duplicate) {
      throw new UsageError(`label "${trimmed}" is already used by ${duplicate.email}. See the labels: agyp list`);
    }
  }
  return trimmed;
}

export async function snapshotFor(profile: ProfileMeta): Promise<Snapshot> {
  return fetchAgyUsage(profile.email);
}

/**
 * Resolve a user-supplied target to a profile: exact email, 1-based list index,
 * label, or unambiguous email prefix.
 */
export function resolve(index: VaultIndex, target: string): ProfileMeta {
  const trimmed = target.trim();
  const byEmail = index.profiles.find((p) => p.email === trimmed);
  if (byEmail) return byEmail;

  if (/^\d+$/.test(trimmed)) {
    const at = index.profiles[Number(trimmed) - 1];
    if (!at) throw new UsageError(`no account #${trimmed} (you have ${index.profiles.length}). See them: agyp list`);
    return at;
  }

  const lower = trimmed.toLowerCase();
  const matches = index.profiles.filter(
    (p) => p.label?.toLowerCase() === lower || p.email.toLowerCase().startsWith(lower),
  );
  if (matches.length === 1) return matches[0]!;
  if (matches.length > 1) {
    throw new UsageError(
      `"${trimmed}" matches ${matches.map((m) => m.label ?? m.email).join(', ')}. Use a label or list number (see them: agyp list)`,
    );
  }
  const candidates: string[] = [];
  for (const p of index.profiles) {
    candidates.push(p.email);
    if (p.label) candidates.push(p.label);
  }
  const bestMatch = findBestMatch(trimmed, candidates);
  const suggestion = formatSuggestion(trimmed, bestMatch);
  throw new UsageError(`no account matching "${trimmed}"${suggestion}. See your accounts: agyp list`);
}

export function upsert(index: VaultIndex, meta: ProfileMeta): VaultIndex {
  const rest = index.profiles.filter((p) => p.email !== meta.email);
  return { ...index, profiles: [...rest, meta].sort((a, b) => a.email.localeCompare(b.email)) };
}

export function pickDefault(index: VaultIndex): ProfileMeta {
  const active = activeEmail(index);
  const chosen = index.profiles.find((p) => p.email === active) ?? index.profiles[0];
  if (!chosen) throw new UsageError('no saved accounts yet. Save the one agy uses now: agyp adopt <label> --email <address>');
  return chosen;
}
