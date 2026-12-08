/**
 * Bare `agyp`: who is active, every account's last known quota, and the one command that
 * fits now. Read-only: it never runs agy or touches a credential, so it is safe while agy runs.
 */
import * as agy from './agy.js';
import { loadConfig } from './config.js';
import { bold, cyan, dim, formatAge, formatReset, green, red, yellow } from './render.js';
import { loadUsageCache } from './stats.js';
import { usageScore } from './usage.js';
import { activeEmail, loadIndex, type ProfileMeta } from './vault.js';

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
  if (s.activeFraction <= s.reservePercent / 100) return `${s.active} is out of quota. ${closeFirst}${SWITCH}`;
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
  const { minRemaining } = loadConfig();
  const running = agy.agyRunning() ? agy.runningAgy().length || 1 : 0;
  const now = Date.now();

  const known = (email: string) => {
    const snapshot = cache.snapshots[email];
    if (!snapshot) return undefined;
    const fetched = Date.parse(cache.fetchedAt[email] ?? cache.lastUpdated);
    const score = usageScore(snapshot, now);
    return { score, ageMs: Number.isFinite(fetched) ? now - fetched : undefined };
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
      const off = profile.disabled ? ' [disabled]' : '';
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
    })}`,
  );
}
