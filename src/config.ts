/**
 * User settings stored next to the profile index.
 *
 * `minRemaining` is the reserve an account must keep before auto-switch uses it.
 * A profile is usable only while its lowest live bucket is above this percentage.
 */
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { UserError } from './args.js';
import { vaultDir } from './vault.js';

export const DEFAULT_MIN_REMAINING = 5;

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
  mkdirSync(vaultDir(), { recursive: true, mode: 0o700 });
  writeFileSync(configPath(), `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
  chmodSync(configPath(), 0o600);
}

export function parseMinRemaining(raw: string): number {
  const value = Number(raw.trim().replace(/%$/, ''));
  if (!Number.isFinite(value) || value < 0 || value > 100) {
    throw new UserError('min: expected a percentage between 0 and 100 (for example `agyp min 5`)');
  }
  return Math.round(value * 10) / 10;
}
