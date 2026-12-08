/**
 * Quota data from the official `agy usage --json` command.
 *
 * The Antigravity terms ban using its OAuth credentials directly in third-party
 * software (section 6(a)) and ban pooling or reselling entitlements across users
 * (6(c)); automated rotation is also an anti-abuse risk. This module therefore
 * never reads a refresh token: it runs the unmodified `agy` CLI and maps the
 * JSON it prints. Quota checks are slower than the old direct Cloud Code calls,
 * which is why callers cache the result.
 */
import { runAgyQuiet } from './agy.js';
import { CredentialError } from './args.js';
import { untilReset } from './render.js';

export interface ModelQuota {
  label: string;
  /** Every model id that shares this label; they share one quota pool. */
  modelIds: string[];
  remainingPercentage?: number;
  isExhausted: boolean;
  resetTime?: string;
  timeUntilResetMs?: number;
  groupName?: string;
}

export interface QuotaBucket {
  bucketId: string;
  displayName: string;
  window?: string;
  remainingFraction?: number;
  resetTime?: string;
  timeUntilResetMs?: number;
  description?: string;
  disabled?: boolean;
}

export interface QuotaGroup {
  displayName: string;
  description?: string;
  buckets: QuotaBucket[];
}

export interface PromptCredits {
  available: number;
  monthly: number;
  remainingPercentage: number;
}

export interface Snapshot {
  email: string;
  planType?: string;
  promptCredits?: PromptCredits;
  models: ModelQuota[];
  quotaGroups?: QuotaGroup[];
  defaultModelId?: string;
  /** Where the data came from; legacy cached snapshots omit it. */
  source?: 'agy-usage' | 'legacy';
  fetchedAt?: string;
}

interface RawBucket {
  id?: unknown;
  name?: unknown;
  description?: unknown;
  window?: unknown;
  remaining_fraction?: unknown;
  reset_time?: unknown;
}

interface RawGroup {
  name?: unknown;
  description?: unknown;
  buckets?: unknown;
}

interface RawUsage {
  command?: { data?: { groups?: unknown } };
  data?: { groups?: unknown };
  groups?: unknown;
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

/**
 * Proto3 JSON omits zero values, so a spent bucket usually arrives with only a
 * future reset time. A bucket with neither field is unmetered.
 */
export function fractionOf(
  q: { remainingFraction?: unknown; remaining_fraction?: unknown; resetTime?: unknown; reset_time?: unknown },
  now = Date.now(),
): number | undefined {
  const fraction =
    typeof q.remainingFraction === 'number'
      ? q.remainingFraction
      : typeof q.remaining_fraction === 'number'
        ? q.remaining_fraction
        : undefined;
  if (fraction !== undefined) return fraction;
  const reset = text(q.resetTime) ?? text(q.reset_time);
  if (reset && Date.parse(reset) > now) return 0;
  return undefined;
}

/** `agy usage --json` can be preceded/followed by log chatter; find its object. */
function extractJson(output: string): RawUsage {
  for (let start = output.indexOf('{'); start !== -1; start = output.indexOf('{', start + 1)) {
    for (let end = output.lastIndexOf('}'); end > start; end = output.lastIndexOf('}', end - 1)) {
      try {
        return JSON.parse(output.slice(start, end + 1)) as RawUsage;
      } catch {
        // Try a smaller span, then the next opening brace.
      }
    }
  }
  throw new Error('agy usage did not print JSON');
}

/** Map the official command's JSON into the shape the renderer/stats use. */
export function parseAgyUsage(output: string, email: string, now = Date.now()): Snapshot {
  const raw = extractJson(output);
  const data = raw.command?.data ?? raw.data ?? raw;
  const rawGroups = Array.isArray(data.groups) ? (data.groups as RawGroup[]) : [];
  const groups: QuotaGroup[] = [];

  for (const rawGroup of rawGroups) {
    const rawBuckets = Array.isArray(rawGroup.buckets) ? (rawGroup.buckets as RawBucket[]) : [];
    const buckets: QuotaBucket[] = [];

    for (const rawBucket of rawBuckets) {
      const resetTime = text(rawBucket.reset_time);
      const resetMs = resetTime ? Date.parse(resetTime) : NaN;
      const remainingFraction = fractionOf(
        { remaining_fraction: rawBucket.remaining_fraction, reset_time: resetTime },
        now,
      );
      const timeUntilResetMs = Number.isFinite(resetMs) && resetMs > now ? resetMs - now : undefined;

      buckets.push({
        bucketId: text(rawBucket.id) ?? text(rawBucket.name) ?? 'quota-bucket',
        displayName: text(rawBucket.name) ?? text(rawBucket.id) ?? 'Quota Limit',
        window: text(rawBucket.window),
        remainingFraction,
        resetTime: timeUntilResetMs !== undefined ? resetTime : undefined,
        timeUntilResetMs,
        description: text(rawBucket.description),
      });
    }

    groups.push({
      displayName: text(rawGroup.name) ?? 'Quota Group',
      description: text(rawGroup.description),
      buckets,
    });
  }

  return {
    email,
    models: [],
    quotaGroups: groups.length > 0 ? groups : undefined,
    source: 'agy-usage',
    fetchedAt: new Date(now).toISOString(),
  };
}

/** `agy usage` said the account broke the terms or is suspended; automatic switching must stop. */
export class AccountSuspendedError extends CredentialError {
  constructor(
    readonly email: string,
    readonly reason: string,
  ) {
    super(`${email}: agy usage reports a terms violation or suspension: ${reason}`);
  }
}

/**
 * The line of a failed `agy usage` run that reports a ToS violation or a suspension, if any:
 * `TOS_VIOLATION`, or `403`/`PERMISSION_DENIED` together with suspend/disabled/violation.
 * Callers pass only failed output; a successful, parseable result never freezes anything.
 */
export function suspensionNotice(output: string): string | undefined {
  const flagged = (text: string) =>
    text.includes('TOS_VIOLATION') || (/\b403\b|PERMISSION_DENIED/.test(text) && /suspend|disabled|violation/i.test(text));
  if (!flagged(output)) return undefined;
  const lines = output.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const line = lines.find(flagged) ?? lines.find((l) => /TOS_VIOLATION|403|PERMISSION_DENIED|suspend|disabled|violation/i.test(l)) ?? 'TOS_VIOLATION';
  return line.length > 200 ? `${line.slice(0, 199)}…` : line;
}

/** Run the official CLI for the currently installed account. */
export async function fetchAgyUsage(email: string): Promise<Snapshot> {
  const { code, output } = await runAgyQuiet(['usage', '--json']);
  let failure: string | undefined;
  if (code === 0) {
    try {
      const snapshot = parseAgyUsage(output, email);
      if (snapshot.quotaGroups?.length) return snapshot;
      failure = 'agy usage returned no quota groups';
    } catch (err) {
      failure = err instanceof Error ? err.message : String(err);
    }
  }
  const notice = suspensionNotice(output);
  if (notice) throw new AccountSuspendedError(email, notice);
  if (failure) throw new Error(failure);
  const reason =
    output
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
      .pop() ?? `agy usage exited ${code}`;
  throw new Error(reason);
}

export interface UsageScore {
  /** Lowest live bucket; the account can run the current setup while this is > 0. */
  fraction: number;
  resetMs?: number;
  window?: string;
  group?: string;
}

/**
 * The binding bucket across every group. A group without a fraction is
 * unmetered and does not constrain the score.
 */
export function usageScore(snapshot: Snapshot, now = Date.now()): UsageScore | undefined {
  let worst: { fraction: number; bucket: QuotaBucket; group: QuotaGroup } | undefined;

  for (const group of snapshot.quotaGroups ?? []) {
    for (const bucket of group.buckets) {
      if (bucket.disabled || bucket.remainingFraction === undefined) continue;
      if (!worst || bucket.remainingFraction < worst.fraction) {
        worst = { fraction: bucket.remainingFraction, bucket, group };
      }
    }
  }

  if (worst) {
    const model = snapshot.models.find((entry) => entry.groupName === worst?.group.displayName);
    return {
      fraction: worst.fraction,
      resetMs:
        untilReset(worst.bucket.resetTime, worst.bucket.timeUntilResetMs, now) ??
        untilReset(model?.resetTime, model?.timeUntilResetMs, now),
      window: worst.bucket.window,
      group: worst.group.displayName,
    };
  }

  // Snapshots cached by older versions carry per-model quotas instead.
  const models = snapshot.models.filter((model) => model.remainingPercentage !== undefined);
  if (models.length > 0) {
    const min = models.reduce((a, b) => ((a.remainingPercentage ?? 1) <= (b.remainingPercentage ?? 1) ? a : b));
    return {
      fraction: min.remainingPercentage ?? 0,
      resetMs: untilReset(min.resetTime, min.timeUntilResetMs, now),
      group: min.groupName,
    };
  }

  if ((snapshot.quotaGroups?.length ?? 0) > 0) return { fraction: 1 };
  return undefined;
}
