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

/** How long a cached quota snapshot counts as fresh. Help and README quote `cachePhrase()`. */
export const ACTIVE_CACHE_MS = 60_000;
export const OTHERS_CACHE_MS = 5 * 60_000;

export function cachePhrase(): string {
  return `the active account ${ACTIVE_CACHE_MS / 60_000} min, others ${OTHERS_CACHE_MS / 60_000} min`;
}

export interface Config {
  minRemaining: number;
}

export function configPath(): string {
  return join(vaultDir(), 'config.json');
}

function isValidPercent(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 100;
}

export function loadConfig(): Config {
  try {
    const raw = JSON.parse(readFileSync(configPath(), 'utf8')) as Partial<Config>;
    if (isValidPercent(raw.minRemaining)) return { minRemaining: raw.minRemaining };
  } catch {
    // Missing or unreadable config keeps the default.
  }
  return { minRemaining: DEFAULT_MIN_REMAINING };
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
