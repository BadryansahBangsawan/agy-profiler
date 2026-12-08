/**
 * Bare `agyp`: who is active, every account's last known quota, and the one command that
 * fits now. Read-only: it never runs agy or touches a credential, so it is safe while agy runs.
 */
import * as agy from './agy.js';
import { loadConfig } from './config.js';
import { bold, cyan, dim, formatAge, formatReset, green, red, yellow } from './render.js';
import { loadUsageCache } from './stats.js';
import { usageScore } from './usage.js';
import { activeEmail, labelGroup, loadIndex, type ProfileMeta } from './vault.js';

const SWITCH = 'agyp use best --refresh';

export interface NextStepInput {
  profiles: number;
  /** none: agy is signed out; unknown: signed in with a credential agyp has not saved. */
  live: 'none' | 'unknown' | 'known';
  /** Name to show for the active account (label, else email). */
  active?: string;
  /** Lowest bucket of the active account from the cache; undefined when never checked. */
  activeFraction?: number;
  reservePercent: number;
  /** Running agy processes. */
  running: number;
  /**
   * Set when every enabled account in the active account's group is cached at or under the
   * reserve with its reset still ahead, so `use best` would refuse. group null: ungrouped.
   */
  groupOut?: { group: string | null; earliest: string; other?: string };
  /**
   * Set when the active account is manual-only and its group has no other enabled account that
   * auto-switch may pick, so `use best` would refuse. `other`: an account in another group.
   */
  manualOnly?: { other?: string };
  /**
   * Set while automatic switching is frozen (agy reported a ToS violation or suspension), so
   * `use best` would refuse. account: the frozen one; other: an account to pick by hand.
   */
  frozen?: { account: string; other?: string };
}

/** The single next command for the current state, as one line. */
export function nextStep(s: NextStepInput): string {
  if (s.profiles === 0) {
    return s.live === 'none'
      ? 'add your first account: agyp login <label> --email <address>'
      : 'save the account agy uses now: agyp adopt <label> --email <address>';
  }
  if (s.live === 'unknown') return 'agy uses an account agyp has not saved. Save it: agyp adopt <label> --email <address>';
  if (s.live === 'none') return 'agy is signed out. Pick an account: agyp use <account>';
  const closeFirst = s.running > 0 ? `Close agy (${s.running} running), then run: ` : 'Run: ';
  if (s.activeFraction === undefined) {
    return s.running > 0
      ? `quota of ${s.active} is not known yet. ${closeFirst}agyp usage`
      : `check the quota of ${s.active}: agyp usage`;
  }
  if (s.frozen) {
    const frozen = `automatic switching is frozen (${s.frozen.account} reported a terms violation or suspension); after checking that account: agyp accept-risk`;
    if (s.activeFraction > s.reservePercent / 100) return `nothing to do: start agy as usual. Note: ${frozen}`;
    if (!s.frozen.other) return `${s.active} is out of quota and ${frozen}`;
    const close = s.running > 0 ? `close agy (${s.running} running), then run: ` : '';
    return `${s.active} is out of quota and ${frozen}. Or pick one by hand: ${close}agyp use ${s.frozen.other}`;
  }
  if (s.activeFraction <= s.reservePercent / 100) {
    if (s.manualOnly) {
      const head = `${s.active} is out of quota and manual-only; auto-switch never picks a manual account.`;
      if (!s.manualOnly.other) return `${head} Wait for its reset, then check again: agyp`;
      const close = s.running > 0 ? `close agy (${s.running} running), then run: ` : '';
      return `${head} Pick one by hand: ${close}agyp use ${s.manualOnly.other}`;
    }
    const out = s.groupOut;
    if (!out) return `${s.active} is out of quota. ${closeFirst}${SWITCH}`;
    const head =
      `${out.group ? `every ${out.group} account` : 'every account'} is at or under the ` +
      `${s.reservePercent}% reserve; earliest: ${out.earliest}.`;
    if (!out.other) return `${head} Wait for it, then check again: agyp`;
    const close = s.running > 0 ? `close agy (${s.running} running), then run: ` : '';
    return `${head} Wait for it, or switch group by hand: ${close}agyp use ${out.other}`;
  }
  return `nothing to do: start agy as usual. When it runs out of quota: ${SWITCH}`;
}

const name = (p: ProfileMeta) => p.label ?? p.email;
const pct = (fraction: number) => `${Math.round(fraction * 100)}%`;

export function cmdOverview(): void {
  const index = loadIndex();
  const live = agy.readLiveRaw();
  const activeAddress = activeEmail(index);
  const active = index.profiles.find((p) => p.email === activeAddress);
  const cache = loadUsageCache();
  const { minRemaining, autoSwitchFrozen } = loadConfig();
  const running = agy.agyRunning() ? agy.runningAgy().length || 1 : 0;
  const now = Date.now();

  const known = (email: string) => {
    const snapshot = cache.snapshots[email];
    if (!snapshot) return undefined;
    const fetched = Date.parse(cache.fetchedAt[email] ?? cache.lastUpdated);
    const score = usageScore(snapshot, now);
    return { score, ageMs: Number.isFinite(fetched) ? now - fetched : undefined };
  };

  const reserve = minRemaining / 100;
  const enabled = index.profiles.filter((p) => !p.disabled);
  const group = active ? labelGroup(active.label) : null;
  const inGroup = group ? enabled.filter((p) => labelGroup(p.label) === group) : enabled;
  // The accounts `use best` may move to: manual-only ones are never picked.
  const pool = inGroup.filter((p) => !p.manual);
  const others = enabled.filter((p) => !inGroup.includes(p));
  const otherWithQuota = (): ProfileMeta | undefined =>
    others
      .map((profile) => ({ profile, fraction: known(profile.email)?.score?.fraction }))
      .filter((entry): entry is { profile: ProfileMeta; fraction: number } => entry.fraction !== undefined && entry.fraction > reserve)
      .sort((a, b) => b.fraction - a.fraction)[0]?.profile ?? others.find((profile) => !known(profile.email)?.score);
  const manualOnly = (): NextStepInput['manualOnly'] => {
    if (!active?.manual || pool.some((p) => p.email !== active.email)) return undefined;
    const other = otherWithQuota();
    return { other: other ? name(other) : undefined };
  };
  const frozen = (): NextStepInput['frozen'] => {
    if (!autoSwitchFrozen || !active) return undefined;
    const account = index.profiles.find((p) => p.email === autoSwitchFrozen.email);
    const candidates = enabled.filter((p) => p.email !== active.email && p.email !== autoSwitchFrozen.email);
    const other =
      candidates
        .map((profile) => ({ profile, fraction: known(profile.email)?.score?.fraction }))
        .filter((entry): entry is { profile: ProfileMeta; fraction: number } => entry.fraction !== undefined && entry.fraction > reserve)
        .sort((a, b) => b.fraction - a.fraction)[0]?.profile ?? candidates.find((profile) => !known(profile.email)?.score);
    return { account: account ? name(account) : autoSwitchFrozen.email, other: other ? name(other) : undefined };
  };
  const groupOut = (): NextStepInput['groupOut'] => {
    if (!active) return undefined;
    let earliest: { profile: ProfileMeta; ms: number } | undefined;
    for (const profile of pool) {
      const score = known(profile.email)?.score;
      // Unknown quota, quota left, or a reset already passed: a live `use best` may still switch.
      if (!score || score.fraction > reserve || score.resetMs === undefined || score.resetMs <= 0) return undefined;
      if (!earliest || score.resetMs < earliest.ms) earliest = { profile, ms: score.resetMs };
    }
    if (!earliest) return undefined;
    const other = otherWithQuota();
    return {
      group,
      earliest: `${name(earliest.profile)} ${formatReset(earliest.ms, now)}`,
      other: other ? name(other) : undefined,
    };
  };

  if (active) {
    console.log(`${green('active')}  ${bold(cyan(name(active)))}  ${active.label ? active.email : ''}`.trimEnd());
  } else if (live) {
    console.log(`${yellow('active')}  ${yellow('an account agyp has not saved')}`);
  } else {
    console.log(`${red('active')}  ${red('none (agy is signed out)')}`);
  }

  if (index.profiles.length > 0) {
    const width = Math.max(...index.profiles.map((p) => name(p).length), 7);
    const emailWidth = Math.max(...index.profiles.map((p) => (p.label ? p.email.length : 0)), 5);
    console.log(dim(`\n  ${'ACCOUNT'.padEnd(width)}  ${'EMAIL'.padEnd(emailWidth)}  LOWEST  CHECKED`));
    for (const profile of index.profiles) {
      const marker = profile.email === activeAddress ? green('●') : dim('○');
      const info = known(profile.email);
      const fraction = info?.score?.fraction;
      const low = fraction === undefined ? '—' : pct(fraction);
      const tint = fraction === undefined ? dim : fraction <= minRemaining / 100 ? red : (s: string) => s;
      const age = info?.ageMs === undefined ? 'never' : `${formatAge(info.ageMs).replace(/ old$/, '')} ago`;
      const reset =
        fraction !== undefined && fraction <= minRemaining / 100 && info?.score?.resetMs !== undefined
          ? `  ${formatReset(info.score.resetMs, now)}`
          : '';
      const off = `${profile.disabled ? ' [disabled]' : ''}${profile.manual ? ' [manual]' : ''}`;
      console.log(
        `${marker} ${name(profile).padEnd(width)}  ${(profile.label ? profile.email : '').padEnd(emailWidth)}  ` +
          `${tint(low.padStart(6))}  ${dim(age)}${dim(reset)}${dim(off)}`,
      );
    }
  }

  const agyState = running > 0 ? yellow(`agy is running (${running} process${running === 1 ? '' : 'es'})`) : 'agy is not running';
  console.log(dim(`\nreserve ${minRemaining}% · `) + agyState + dim(' · quota from cache; live: agyp usage'));
  console.log(
    `\nnext: ${nextStep({
      profiles: index.profiles.length,
      live: !live ? 'none' : active ? 'known' : 'unknown',
      active: active ? name(active) : undefined,
      activeFraction: active ? known(active.email)?.score?.fraction : undefined,
      reservePercent: minRemaining,
      running,
      groupOut: groupOut(),
      manualOnly: manualOnly(),
      frozen: frozen(),
    })}`,
  );
}
