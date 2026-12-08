/**
 * User settings stored next to the profile index.
 *
 * `minRemaining` is the reserve an account must keep before auto-switch uses it.
 * A profile is usable only while its lowest live bucket is above this percentage.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { UsageError } from './args.js';
import { writePrivateFile } from './fsutil.js';
import { vaultDir } from './vault.js';

export const DEFAULT_MIN_REMAINING = 5;

/**
 * How long a cached quota snapshot counts as fresh. Help and README quote `cachePhrase()`.
 * An account that is not active only loses quota while it is used, so its snapshot stays
 * right for long; a long cache means fewer temporary installs that look like rotation.
 */
export const ACTIVE_CACHE_MS = 60_000;
export const OTHERS_CACHE_MS = 30 * 60_000;

/** Least time between two live checks of every account (`usage --all` / `usage --refresh`). */
export const ALL_CHECK_INTERVAL_MS = 30 * 60_000;

export function cachePhrase(): string {
  return `the active account ${ACTIVE_CACHE_MS / 60_000} min, others ${OTHERS_CACHE_MS / 60_000} min`;
}

export interface Config {
  minRemaining: number;
  /** When the owner accepted the account-switching risk (see README "Terms and risk"). */
  riskAcceptedAt?: string;
  /** When every account was last checked live. */
  lastAllCheckAt?: string;
  /**
   * Set when `agy usage` reported a ToS violation or a suspension: automatic switching stops
   * until the owner checks the account and runs `agyp accept-risk`.
   */
  autoSwitchFrozen?: { at: string; email: string; reason: string };
}

export function configPath(): string {
  return join(vaultDir(), 'config.json');
}

function isValidPercent(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 100;
}

export function loadConfig(): Config {
  let raw: Partial<Config> = {};
  try {
    raw = JSON.parse(readFileSync(configPath(), 'utf8')) as Partial<Config>;
  } catch {
    // Missing or unreadable config keeps the defaults.
  }
  const time = (value: unknown) => (typeof value === 'string' && !Number.isNaN(Date.parse(value)) ? value : undefined);
  const riskAcceptedAt = time(raw.riskAcceptedAt);
  const lastAllCheckAt = time(raw.lastAllCheckAt);
  const frozen = raw.autoSwitchFrozen as Partial<NonNullable<Config['autoSwitchFrozen']>> | undefined;
  const frozenAt = time(frozen?.at);
  const autoSwitchFrozen =
    frozenAt && typeof frozen?.email === 'string' && typeof frozen.reason === 'string'
      ? { at: frozenAt, email: frozen.email, reason: frozen.reason }
      : undefined;
  return {
    minRemaining: isValidPercent(raw.minRemaining) ? raw.minRemaining : DEFAULT_MIN_REMAINING,
    ...(riskAcceptedAt ? { riskAcceptedAt } : {}),
    ...(lastAllCheckAt ? { lastAllCheckAt } : {}),
    ...(autoSwitchFrozen ? { autoSwitchFrozen } : {}),
  };
}

export function saveConfig(config: Config): void {
  writePrivateFile(configPath(), `${JSON.stringify(config, null, 2)}\n`);
}

export function parseMinRemaining(raw: string): number {
  const value = Number(raw.trim().replace(/%$/, ''));
  if (!Number.isFinite(value) || value < 0 || value > 100) {
    throw new UsageError('min: expected a percentage between 0 and 100, e.g.: agyp min 5');
  }
  return Math.round(value * 10) / 10;
}
