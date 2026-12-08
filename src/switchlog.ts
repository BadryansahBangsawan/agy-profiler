/**
 * A local record of every real change of the live agy account: one JSON line per switch in
 * `<vault>/switch_log.jsonl` (0600). It shows the owner how often accounts change and feeds the
 * rolling cap of automatic switches at launch. Temporary quota probes are not switches and are
 * never logged. Nothing here is sent anywhere.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { writePrivateFile } from './fsutil.js';
import { vaultDir } from './vault.js';

export type SwitchTrigger = 'launch' | 'use' | 'use-best' | 'run' | 'run-best' | 'disable' | 'login';

export interface SwitchEntry {
  at: string;
  /** Email of the account agy used before; absent when agy was signed out or unsaved. */
  from?: string;
  to: string;
  trigger: SwitchTrigger;
  /** Lowest quota bucket in percent, when known at the time of the switch. */
  fromScore?: number;
  toScore?: number;
}

/** The file keeps at most this many lines; older ones are dropped on append. */
export const SWITCH_LOG_LIMIT = 500;

const TRIGGERS = new Set<string>(['launch', 'use', 'use-best', 'run', 'run-best', 'disable', 'login']);

export function switchLogPath(): string {
  return join(vaultDir(), 'switch_log.jsonl');
}

function parseEntry(line: string): SwitchEntry | null {
  try {
    const value = JSON.parse(line) as Partial<SwitchEntry>;
    if (typeof value.at !== 'string' || Number.isNaN(Date.parse(value.at))) return null;
    if (typeof value.to !== 'string' || typeof value.trigger !== 'string' || !TRIGGERS.has(value.trigger)) return null;
    return {
      at: value.at,
      ...(typeof value.from === 'string' ? { from: value.from } : {}),
      to: value.to,
      trigger: value.trigger,
      ...(typeof value.fromScore === 'number' ? { fromScore: value.fromScore } : {}),
      ...(typeof value.toScore === 'number' ? { toScore: value.toScore } : {}),
    };
  } catch {
    return null;
  }
}

/** Every readable entry, oldest first. A missing or damaged file reads as empty lines skipped. */
export function readSwitchLog(): SwitchEntry[] {
  let text: string;
  try {
    text = readFileSync(switchLogPath(), 'utf8');
  } catch {
    return [];
  }
  return text
    .split('\n')
    .filter((line) => line.trim())
    .map(parseEntry)
    .filter((entry): entry is SwitchEntry => entry !== null);
}

/** Append one switch, keeping the file bounded. A no-op when the account did not change. */
export function appendSwitch(entry: Omit<SwitchEntry, 'at'> & { at?: string }): void {
  if (entry.from === entry.to) return;
  const full: SwitchEntry = {
    at: entry.at ?? new Date().toISOString(),
    ...(entry.from ? { from: entry.from } : {}),
    to: entry.to,
    trigger: entry.trigger,
    ...(entry.fromScore !== undefined ? { fromScore: entry.fromScore } : {}),
    ...(entry.toScore !== undefined ? { toScore: entry.toScore } : {}),
  };
  const lines = [...readSwitchLog(), full].slice(-SWITCH_LOG_LIMIT).map((line) => JSON.stringify(line));
  writePrivateFile(switchLogPath(), `${lines.join('\n')}\n`);
}

/** Automatic switches at launch in the window ending at `now`. */
export function recentLaunchSwitches(entries: SwitchEntry[], windowMs: number, now = Date.now()): number {
  return entries.filter((entry) => entry.trigger === 'launch' && now - Date.parse(entry.at) < windowMs && Date.parse(entry.at) <= now).length;
}
