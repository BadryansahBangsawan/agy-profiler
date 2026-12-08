/**
 * The launch check of plain `agyp run` (spec docs/specs/auto-switch-at-launch.md): when the owner
 * opens agy on an account at or below the reserve, offer one switch to the best account of the
 * same label group. This module is the pure policy: which launches qualify, how cached quota of
 * an inactive account is read, which candidate wins, and the rolling cap. `index.ts` does the I/O.
 */
import { formatAge, formatReset } from './render.js';
import type { SwitchEntry } from './switchlog.js';
import { usageScore, type Snapshot } from './usage.js';
import type { ProfileMeta } from './vault.js';

/** agy flags that make a run non-interactive (print mode, help, version). */
const NON_INTERACTIVE = ['-p', '--print', '--prompt', '-h', '--help', '--version'];

/**
 * True when agy will open an interactive session in a terminal: stdin and stdout are terminals,
 * the first agy argument is a flag (not a subcommand such as `usage`), and no print/help/version flag.
 */
export function isInteractiveLaunch(agyArgs: string[], tty: { stdin: boolean; stdout: boolean }): boolean {
  if (!tty.stdin || !tty.stdout) return false;
  if (agyArgs.length > 0 && !agyArgs[0]!.startsWith('-')) return false;
  return !agyArgs.some((arg) => NON_INTERACTIVE.some((flag) => arg === flag || (flag.startsWith('--') && arg.startsWith(`${flag}=`))));
}

/**
 * The lowest bucket of a cached snapshot as it must be now, at least. An inactive account only
 * gains quota, so the cached value is a lower bound, and a bucket whose reset time has passed
 * has refilled (100%). Undefined when the snapshot holds no quota at all.
 */
export function estimatedFraction(snapshot: Snapshot, now = Date.now()): number | undefined {
  const passed = (resetTime: string | undefined) => {
    const at = resetTime ? Date.parse(resetTime) : NaN;
    return Number.isFinite(at) && at <= now;
  };
  const refilled: Snapshot = {
    ...snapshot,
    quotaGroups: snapshot.quotaGroups?.map((group) => ({
      ...group,
      buckets: group.buckets.map((bucket) =>
        passed(bucket.resetTime) ? { ...bucket, remainingFraction: 1, resetTime: undefined, timeUntilResetMs: undefined } : bucket,
      ),
    })),
    models: snapshot.models.map((model) =>
      passed(model.resetTime) ? { ...model, remainingPercentage: 1, isExhausted: false, resetTime: undefined, timeUntilResetMs: undefined } : model,
    ),
  };
  return usageScore(refilled, now)?.fraction;
}

export interface LaunchCandidate {
  profile: ProfileMeta;
  /** Last cached snapshot, of any age; absent when the account was never checked. */
  snapshot?: Snapshot;
  /** When that snapshot was fetched (epoch ms); undefined when unknown. */
  fetchedAt?: number;
  /** When the account was last active (last use or last switch away), epoch ms. */
  lastActiveAt?: number;
}

export interface LaunchPick {
  profile: ProfileMeta;
  /** Estimated lowest bucket; undefined for an account with no quota data. */
  fraction?: number;
  ageMs?: number;
}

/**
 * The account to offer: the highest estimated quota above the reserve; an account with no data
 * at all only as a last resort. Ties go to the label (or email) that sorts first.
 */
export function pickLaunchCandidate(candidates: LaunchCandidate[], reserveFraction: number, now = Date.now()): LaunchPick | undefined {
  const name = (profile: ProfileMeta) => profile.label ?? profile.email;
  const known: LaunchPick[] = [];
  const unknown: LaunchPick[] = [];
  for (const { profile, snapshot, fetchedAt, lastActiveAt } of candidates) {
    // A cached score is a lower bound only if the account was not used after it was fetched.
    const usedSince = lastActiveAt !== undefined && (fetchedAt === undefined || lastActiveAt > fetchedAt);
    const fraction = snapshot && !usedSince ? estimatedFraction(snapshot, now) : undefined;
    const ageMs = fetchedAt === undefined ? undefined : Math.max(0, now - fetchedAt);
    if (fraction === undefined) unknown.push({ profile });
    else if (fraction > reserveFraction) known.push({ profile, fraction, ageMs });
  }
  known.sort((a, b) => b.fraction! - a.fraction! || name(a.profile).localeCompare(name(b.profile)));
  unknown.sort((a, b) => name(a.profile).localeCompare(name(b.profile)));
  return known[0] ?? unknown[0];
}

/** Rolling window of the automatic-switch cap. */
export const CAP_WINDOW_MS = 5 * 3_600_000;

/** Automatic switches allowed per window: one fewer than the auto-eligible accounts in the group. */
export function launchSwitchLimit(eligibleInGroup: number): number {
  return Math.max(0, eligibleInGroup - 1);
}

/** Automatic switches at launch in the last window, into one of `group` (emails) when given. */
export function recentLaunchSwitches(entries: SwitchEntry[], group?: ReadonlySet<string>, now = Date.now()): number {
  return entries.filter((entry) => {
    const at = Date.parse(entry.at);
    return entry.trigger === 'launch' && (!group || group.has(entry.to)) && at <= now && now - at < CAP_WINDOW_MS;
  }).length;
}

const pct = (fraction: number) => `${Math.round(fraction * 100)}%`;

export const OFFICIAL_OPTIONS = 'Official options: AI credits overages ("useG1Credits": true in agy settings) or a plan upgrade.';

/** "PRO-3 is at 4% (resets in 2h 5m (...))". */
export function describeActive(name: string, fraction: number, resetMs: number | undefined, now = Date.now()): string {
  return `${name} is at ${pct(fraction)}${resetMs !== undefined && resetMs > 0 ? ` (${formatReset(resetMs, now)})` : ''}`;
}

/** The one [y/N] question of the launch check. */
export function switchQuestion(active: string, pick: LaunchPick, toName: string): string {
  const quota =
    pick.fraction === undefined
      ? 'no quota data yet'
      : `${pct(pick.fraction)} or more, ${pick.ageMs !== undefined ? `data ${formatAge(pick.ageMs)}` : 'age unknown'}`;
  return `${active}. Switch to ${toName} (${quota})?`;
}

/** The line printed when agy starts without a switch although the active account is low. */
export function noSwitchLine(active: string, reason: string, earliest: string | undefined): string {
  return `agyp: ${active}; ${reason}.${earliest ? ` Earliest reset: ${earliest}.` : ''} ${OFFICIAL_OPTIONS}`;
}
