/**
 * Quota usage statistics.
 *
 * Persists and aggregates official `agy usage` snapshots across accounts. The
 * official output has no plan or prompt-credit fields; legacy cached snapshots
 * may still carry them and are rendered when present.
 */
import { existsSync, readFileSync } from 'node:fs';
import { writePrivateFile } from './fsutil.js';
import { join } from 'node:path';
import { loadConfig } from './config.js';
import { usageScore, type ModelQuota, type Snapshot } from './usage.js';
import { bar, bold, cyan, dim, formatAge, formatReset, green, red, yellow } from './render.js';
import { getSecret, loadIndex, vaultDir } from './vault.js';

export interface UsageCacheFile {
  version: 1;
  lastUpdated: string;
  snapshots: Record<string, Snapshot>;
  /** Per-account fetch time; absent in caches written by older versions. */
  fetchedAt: Record<string, string>;
}

export function usageCachePath(): string {
  return join(vaultDir(), 'usage_stats.json');
}

export function loadUsageCache(): UsageCacheFile {
  const path = usageCachePath();
  const defaultCache: UsageCacheFile = {
    version: 1,
    lastUpdated: new Date().toISOString(),
    snapshots: {},
    fetchedAt: {},
  };

  if (!existsSync(path)) return defaultCache;

  try {
    const raw = readFileSync(path, 'utf8');
    const parsed = JSON.parse(raw) as Partial<UsageCacheFile>;
    const snapshots =
      parsed.snapshots && typeof parsed.snapshots === 'object' && !Array.isArray(parsed.snapshots)
        ? Object.fromEntries(
            Object.entries(parsed.snapshots).filter(
              ([, value]) => value && typeof value === 'object' && typeof (value as Snapshot).email === 'string',
            ),
          )
        : {};
    const fetchedAt =
      parsed.fetchedAt && typeof parsed.fetchedAt === 'object' && !Array.isArray(parsed.fetchedAt)
        ? parsed.fetchedAt
        : {};
    return {
      version: 1,
      lastUpdated: typeof parsed.lastUpdated === 'string' ? parsed.lastUpdated : defaultCache.lastUpdated,
      snapshots,
      fetchedAt,
    };
  } catch {
    return defaultCache;
  }
}

export function recordUsageSnapshot(snapshot: Snapshot, at = new Date()): void {
  recordUsageSnapshots([snapshot], at);
}

export function recordUsageSnapshots(snapshots: Snapshot[], at = new Date()): void {
  if (snapshots.length === 0) return;
  const cache = loadUsageCache();
  const stamp = at.toISOString();
  cache.lastUpdated = stamp;
  for (const snap of snapshots) {
    cache.snapshots[snap.email] = snap;
    cache.fetchedAt[snap.email] = stamp;
  }

  try {
    writePrivateFile(usageCachePath(), JSON.stringify(cache, null, 2) + '\n');
  } catch {
    // Non-fatal if cache saving fails
  }
}

/** A cached snapshot and its age, or null when it is missing/older than `maxAgeMs`. */
export function cachedSnapshot(
  email: string,
  maxAgeMs: number,
  now = Date.now(),
): { snapshot: Snapshot; ageMs: number } | null {
  const cache = loadUsageCache();
  const snapshot = cache.snapshots[email];
  if (!snapshot) return null;
  const fetchedAt = Date.parse(cache.fetchedAt[email] ?? cache.lastUpdated);
  if (!Number.isFinite(fetchedAt)) return null;
  const ageMs = now - fetchedAt;
  return ageMs < 0 || ageMs > maxAgeMs ? null : { snapshot, ageMs };
}

export function removeUsageSnapshot(email: string): void {
  const cache = loadUsageCache();
  if (cache.snapshots[email]) {
    delete cache.snapshots[email];
    delete cache.fetchedAt[email];
    cache.lastUpdated = new Date().toISOString();
    try {
      writePrivateFile(usageCachePath(), JSON.stringify(cache, null, 2) + '\n');
    } catch {
      // Non-fatal
    }
  }
}

export function clearUsageCache(): void {
  const cache: UsageCacheFile = {
    version: 1,
    lastUpdated: new Date().toISOString(),
    snapshots: {},
    fetchedAt: {},
  };
  try {
    writePrivateFile(usageCachePath(), JSON.stringify(cache, null, 2) + '\n');
  } catch {
    /* ignore */
  }
}

export interface PlanStatistics {
  totalProfiles: number;
  plans: Record<string, number>;
  totalAvailableCredits: number;
  totalMonthlyCredits: number;
  modelStats: Record<string, { totalRemainingFrac: number; count: number; exhaustedCount: number }>;
  bestProfileForUse?: { email: string; avgQuotaPercentage: number; agentPool?: AgentPool };
}

export interface AgentPool {
  name: string;
  /** Lowest live bucket (weekly or 5h), already folded in by usageScore. */
  fraction: number;
  /** Window of the bucket that binds, e.g. "weekly" or "5h". */
  window?: string;
  timeUntilResetMs?: number;
}

export interface HealthiestProfileResult {
  email: string;
  avgQuotaPercentage: number;
  exhaustedCount: number;
  totalBuckets: number;
  /** Lowest live bucket across every quota group. */
  agentPool?: AgentPool;
  /** Average remaining across buckets outside the binding group. */
  otherFraction: number;
}

const fracOf = (m: ModelQuota): number => m.remainingPercentage ?? (m.isExhausted ? 0 : 1);

function bucketFractions(snapshot: Snapshot): number[] {
  return (snapshot.quotaGroups ?? []).flatMap((group) =>
    group.buckets
      .filter((bucket) => !bucket.disabled && bucket.remainingFraction !== undefined)
      .map((bucket) => bucket.remainingFraction as number),
  );
}

export function rankProfileHealth(snapshot: Snapshot): HealthiestProfileResult {
  const score = usageScore(snapshot);
  const grouped = bucketFractions(snapshot);
  const all = grouped.length > 0 ? grouped : snapshot.models.map(fracOf);
  const average = (values: number[]) => (values.length > 0 ? values.reduce((sum, value) => sum + value, 0) / values.length : 0);
  const avg = average(all);
  const groupedOthers =
    score?.group && (snapshot.quotaGroups?.length ?? 0) > 0
      ? (snapshot.quotaGroups ?? [])
          .filter((group) => group.displayName !== score.group)
          .flatMap((group) =>
            group.buckets
              .filter((bucket) => !bucket.disabled && bucket.remainingFraction !== undefined)
              .map((bucket) => bucket.remainingFraction as number),
          )
      : all;
  const modelOthers = snapshot.models
    .filter((model) => (model.groupName ?? model.label) !== score?.group)
    .map(fracOf);
  const others = groupedOthers.length > 0 ? groupedOthers : modelOthers.length > 0 ? modelOthers : all;

  return {
    email: snapshot.email,
    avgQuotaPercentage: Math.round(avg * 100),
    exhaustedCount: all.filter((fraction) => fraction <= 0).length,
    totalBuckets: all.length,
    agentPool: score
      ? {
          name: score.group ?? 'Quota',
          fraction: score.fraction,
          window: score.window,
          timeUntilResetMs: score.resetMs,
        }
      : undefined,
    otherFraction: average(others),
  };
}

/**
 * Best account = most left in its lowest live bucket. With `sticky`, the active
 * account stays selected while it has any capacity; switching is only for an
 * exhausted account, which keeps rotation (and its abuse signal) rare.
 */
export function findHealthiestProfile(
  snapshots: Snapshot[],
  activeEmail?: string | null,
  sticky = false,
): HealthiestProfileResult | null {
  if (snapshots.length === 0) return null;

  const primary = (r: HealthiestProfileResult) => r.agentPool?.fraction ?? r.otherFraction;
  const ranked = snapshots.map(rankProfileHealth);

  ranked.sort((a, b) => {
    if (primary(b) !== primary(a)) return primary(b) - primary(a);
    if (primary(a) === 0) {
      const resetA = a.agentPool?.timeUntilResetMs ?? Infinity;
      const resetB = b.agentPool?.timeUntilResetMs ?? Infinity;
      if (resetA !== resetB) return resetA - resetB;
    }
    if (b.otherFraction !== a.otherFraction) return b.otherFraction - a.otherFraction;
    // On a full tie, stay on the active account rather than switching for nothing.
    if (activeEmail) {
      if (a.email === activeEmail) return -1;
      if (b.email === activeEmail) return 1;
    }
    return a.email.localeCompare(b.email);
  });

  if (sticky && activeEmail) {
    const current = ranked.find((result) => result.email === activeEmail);
    if (current && primary(current) > 0) return current;
  }

  return ranked[0] ?? null;
}

export function calculatePlanStats(
  snapshots: Snapshot[],
  minRemaining?: number,
  /** Manual-only accounts: counted in the averages, never recommended. */
  manual: ReadonlySet<string> = new Set(),
): PlanStatistics {
  const plans: Record<string, number> = {};
  let totalAvailableCredits = 0;
  let totalMonthlyCredits = 0;
  const modelStats: Record<string, { totalRemainingFrac: number; count: number; exhaustedCount: number }> = {};

  for (const snap of snapshots) {
    const plan = snap.planType || 'Unknown';
    plans[plan] = (plans[plan] ?? 0) + 1;

    if (snap.promptCredits) {
      totalAvailableCredits += snap.promptCredits.available;
      totalMonthlyCredits += snap.promptCredits.monthly;
    }

    const add = (key: string, frac: number) => {
      const entry = modelStats[key] || { totalRemainingFrac: 0, count: 0, exhaustedCount: 0 };
      entry.totalRemainingFrac += frac;
      entry.count += 1;
      if (frac <= 0) entry.exhaustedCount += 1;
      modelStats[key] = entry;
    };
    // Pooled models share their group's buckets: one row per pool window, not per model.
    // Paused buckets (the 5h window once the weekly one is spent) are skipped.
    for (const g of snap.quotaGroups ?? []) {
      for (const b of g.buckets) {
        // An unmetered bucket has no fraction; counting it as zero marks it exhausted.
        if (b.disabled || b.remainingFraction === undefined) continue;
        add(`${g.displayName} · ${b.window ?? b.displayName}`, b.remainingFraction);
      }
    }
    for (const m of snap.models) if (!m.groupName) add(m.label, fracOf(m));
  }

  const recommendable = snapshots.filter((snapshot) => !manual.has(snapshot.email));
  const eligible = minRemaining === undefined
    ? recommendable
    : recommendable.filter((snapshot) => (usageScore(snapshot)?.fraction ?? 0) > minRemaining / 100);
  const best = findHealthiestProfile(eligible);

  return {
    totalProfiles: snapshots.length,
    plans,
    totalAvailableCredits,
    totalMonthlyCredits,
    modelStats,
    bestProfileForUse: best ? { email: best.email, avgQuotaPercentage: best.avgQuotaPercentage, agentPool: best.agentPool } : undefined,
  };
}

export function cmdStats(json: boolean, reset: boolean): void {
  if (reset) {
    clearUsageCache();
    console.log(`${green('cleared')} cached usage statistics`);
    return;
  }

  const index = loadIndex();
  const cache = loadUsageCache();
  const knownEmails = new Set(
    index.profiles.filter((p) => !p.disabled && getSecret(p.email)).map((p) => p.email),
  );
  const snapshots = Object.values(cache.snapshots).filter((s) => knownEmails.has(s.email));
  const manual = new Set(index.profiles.filter((p) => p.manual).map((p) => p.email));

  if (json) {
    const stats = calculatePlanStats(snapshots, loadConfig().minRemaining, manual);
    console.log(JSON.stringify({ lastUpdated: cache.lastUpdated, stats, cachedSnapshots: snapshots }, null, 2));
    return;
  }

  if (snapshots.length === 0) {
    console.log(dim('no quota cached yet. Read it: agyp usage'));
    return;
  }

  const stats = calculatePlanStats(snapshots, loadConfig().minRemaining, manual);

  console.log(bold('agyp usage & plan statistics'));
  console.log(dim(`  based on data for ${snapshots.length} account(s), updated ${cache.lastUpdated.slice(0, 10)}\n`));

  console.log(bold('Subscription Plans'));
  for (const [plan, count] of Object.entries(stats.plans)) {
    console.log(`  ${cyan(plan.padEnd(20))} ${yellow(String(count).padStart(2))} profile(s)`);
  }

  if (stats.totalMonthlyCredits > 0) {
    const frac = stats.totalAvailableCredits / stats.totalMonthlyCredits;
    const pct = `${Math.round(frac * 100)}%`.padStart(4);
    console.log(bold('\nPrompt Credits (Combined)'));
    console.log(
      `  ${'Prompt credits'.padEnd(34)} ${bar(frac, 15)} ${pct} (${stats.totalAvailableCredits} / ${stats.totalMonthlyCredits} available)`,
    );
  }

  console.log(bold('\nQuota Pools (Average Across Accounts)'));
  for (const [model, data] of Object.entries(stats.modelStats).sort((a, b) => a[0].localeCompare(b[0]))) {
    const avgFrac = data.count > 0 ? data.totalRemainingFrac / data.count : 0;
    const exhaustedStr = data.exhaustedCount > 0 ? red(` (${data.exhaustedCount} exhausted)`) : '';
    const name = model.length > 32 ? model.slice(0, 31) + '…' : model;
    const pct = `${Math.round(avgFrac * 100)}%`.padStart(4);
    console.log(`  ${name.padEnd(34)} ${bar(avgFrac, 15)} ${pct} avg${exhaustedStr}`);
  }

  if (stats.bestProfileForUse) {
    console.log(bold('\nRecommended Profile'));
    const { email, agentPool: pool, avgQuotaPercentage } = stats.bestProfileForUse;
    const why = pool
      ? `${pool.name} ${Math.round(pool.fraction * 100)}%${pool.fraction < 1 && pool.window ? ` ${pool.window}` : ''}, the pool agy uses`
      : `${avgQuotaPercentage}% average capacity`;
    const fetched = Date.parse(cache.fetchedAt[email] ?? cache.lastUpdated);
    const age = Number.isFinite(fetched) ? `; data ${formatAge(Date.now() - fetched)}, refresh with: agyp usage` : '';
    console.log(`  ${green('●')} ${bold(email)} ${dim(`(${why}${age})`)}`);
  }
}

export function printActiveProfile(
  profile: { email: string; label?: string },
  healthiest: HealthiestProfileResult,
  cachedAgeMs?: number,
): void {
  const labelStr = profile.label ? cyan(` (${profile.label})`) : '';
  const pct = (f: number) => `${Math.round(f * 100)}%`;
  const pool = healthiest.agentPool;
  const poolStr = pool
    ? `${pool.name} ${pct(pool.fraction)}` +
      (pool.fraction < 1 && pool.window ? ` ${pool.window}` : '') +
      (pool.fraction < 1 && pool.timeUntilResetMs !== undefined ? `, ${formatReset(pool.timeUntilResetMs)}` : '')
    : `${healthiest.avgQuotaPercentage}% capacity`;
  const metricsStr = dim(`[${poolStr} · others ${pct(healthiest.otherFraction)}]`);
  console.log(`${green('active')} ${bold(profile.email)}${labelStr} ${metricsStr}`);
  if (cachedAgeMs !== undefined) {
    console.log(dim(`  decided on quota from cache, ${formatAge(cachedAgeMs)}; add --refresh for live data`));
  }
}
