#!/usr/bin/env node
/**
 * agyp: multi-account profile manager for the Antigravity (`agy`) CLI.
 *
 * See ARCHITECTURE.md for why this works the way it does. The short version:
 * `agy` keeps exactly one credential in the OS keyring, so a profile switch is
 * "swap that entry", and everything else in this file exists to make sure the
 * swap never loses or crosses tokens between accounts.
 */
import { existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { resolve as resolvePath } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { pathToFileURL } from 'node:url';
import * as agy from './agy.js';
import { AgyRunningError, CredentialError, EXIT, UsageError, UserError, parseArgs } from './args.js';
import { guestBrowserEnv } from './browser.js';
import { describeDiff, loadCatalog, parseAgyModels, removeCatalog, trackCatalog } from './catalog.js';
import { ACTIVE_CACHE_MS, ALL_CHECK_INTERVAL_MS, OTHERS_CACHE_MS, configPath, loadConfig, parseMinRemaining, saveConfig } from './config.js';
import { decryptBackup, encryptBackup } from './backup.js';
import { COMMAND_HELP, HELP, HELP_TOPIC } from './help.js';
import * as prompt from './prompt.js';
import * as keyring from './keyring.js';
import {
  describeActive, isInteractiveLaunch, launchSwitchLimit, noSwitchLine, pickLaunchCandidate, recentLaunchSwitches,
  switchQuestion, type LaunchPick,
} from './launch.js';
import { tryLock, withLock } from './lock.js';
import { bold, cyan, dim, formatAge, formatReset, green, humanDuration, red, renderSnapshot, spinner, yellow } from './render.js';
import { cmdOverview } from './overview.js';
import {
  cachedSnapshot, cmdStats, findHealthiestProfile, loadUsageCache, printActiveProfile, recordUsageSnapshot, removeUsageSnapshot,
  type HealthiestProfileResult,
} from './stats.js';
import { ALL_COMMAND_NAMES, COMMAND_ALIASES, findBestMatch, formatSuggestion, renamedCommand } from './suggest.js';
import { appendSwitch, readSwitchLog, type SwitchTrigger } from './switchlog.js';
import { AccountSuspendedError, usageScore, type Snapshot } from './usage.js';
import {
  PENDING_ACCOUNT, SWITCH_BACKUP_ACCOUNT, VAULT_SERVICE, activeEmail, delSecret, fingerprint,
  getSecret, indexPath, install, labelGroup, loadIndex, pickDefault, resolve, saveIndex,
  plaintextSecretCount, requireEnabled, secretsDir, setSecret, snapshotFor, upsert, validateLabel,
  type ProfileMeta, type VaultIndex,
} from './vault.js';

export { validateLabel } from './vault.js';

const now = () => new Date().toISOString();

function warn(message: string): void {
  console.error(`${yellow('warning')} ${message}`);
}

function info(message: string): void {
  console.error(dim(message));
}

/** Percent of a quota fraction, for the switch log. */
const percent = (fraction: number | undefined) => (fraction === undefined ? undefined : Math.round(fraction * 100));

/** Record a real change of the live account. The log is a record, so a write failure only warns. */
function logSwitch(
  from: string | null | undefined,
  to: string,
  trigger: SwitchTrigger,
  scores: { fromScore?: number; toScore?: number } = {},
): void {
  try {
    appendSwitch({ from: from ?? undefined, to, trigger, ...scores });
  } catch (err) {
    warn(`could not write the switch log: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/**
 * Persist the live credential back into whichever profile owns it, so token
 * refreshes (and mid-session re-logins) are never lost when we switch away.
 *
 * Identification is fingerprint-only now: the terms ban using the Antigravity
 * OAuth token against Google endpoints outside the runtime, so an unknown token
 * is reported instead of being resolved through userinfo.
 */
async function syncBack(index: VaultIndex): Promise<VaultIndex> {
  const raw = agy.readLiveRaw();
  if (!raw) return index;

  let blob: agy.AgyBlob;
  try {
    blob = agy.parseBlob(raw);
  } catch {
    warn('agy has a credential this tool cannot parse; leaving it alone');
    return index;
  }

  const print = fingerprint(blob.token.refresh_token);
  const byFingerprint = index.profiles.find((p) => p.fingerprint === print);
  if (byFingerprint) {
    setSecret(byFingerprint.email, raw);
    return { ...upsert(index, { ...byFingerprint, lastUsed: now() }), active: byFingerprint.email };
  }

  warn(
    `agy holds a credential that is not a saved profile (fingerprint ${print.slice(0, 8)}…); left untouched. ` +
      'Save it: agyp adopt <label> --email <address>',
  );
  return index;
}

/** Write a credential back and confirm agy would load it. */
function restoreLive(raw: string): boolean {
  try {
    agy.writeLive(raw);
  } catch {
    return false; // the caller keeps its backup and says so
  }
  return agy.readLiveRaw() === raw;
}

/** Undo a login or a read-only quota switch that was interrupted mid-flight. */
function recoverPending(): void {
  const switchBackup = getSecret(SWITCH_BACKUP_ACCOUNT);
  if (switchBackup) {
    if (restoreLive(switchBackup)) delSecret(SWITCH_BACKUP_ACCOUNT);
    else warn('could not restore the credential saved before an interrupted quota check; it is kept in the `_switch` backup. Check: agyp doctor');
  }

  const pending = getSecret(PENDING_ACCOUNT);
  if (!pending) return;
  if (agy.readLiveRaw()) return; // a login completed; the stale backup is harmless
  if (restoreLive(pending)) delSecret(PENDING_ACCOUNT);
  else warn('could not restore the credential saved before an interrupted login; it is kept in the `_pending` backup. Check: agyp doctor');
}

/** How a command treats a running agy, and what to tell the user to run after a refusal. */
interface Guard {
  /** `--ignore-running-agy`: the one explicit way past the running-agy check. */
  ignoreRunning: boolean;
  /** `--force` was given; it no longer skips the running-agy check, so the refusal says so. */
  forceUsed: boolean;
  /** The command line to repeat once agy is closed. */
  retry: string;
}

function describeProcesses(procs: agy.AgyProcess[]): string {
  if (procs.length === 0) return '';
  const where = procs.map((p) => `pid ${p.pid} ${p.tty ? `on ${p.tty}` : 'in the background'}`).join(', ');
  return ` (${procs.length} process${procs.length === 1 ? '' : 'es'}: ${where})`;
}

/** Refuse to touch the live credential while agy runs: it would write its own token back over ours. */
function requireIdle(guard: Guard): void {
  if (guard.ignoreRunning || !agy.agyRunning()) return;
  let procs: agy.AgyProcess[] = [];
  try {
    procs = agy.runningAgy();
  } catch {
    // The list is only for the message.
  }
  const forceNote = guard.forceUsed
    ? '\n--force no longer skips this check. If agy is really closed and agyp is wrong, add --ignore-running-agy.'
    : '';
  throw new AgyRunningError(
    `agy is running${describeProcesses(procs)}. A running agy writes its own credential back, which would undo this.` +
      `${forceNote}\nClose every agy window and pane (conversations are kept: agy --conversation <id>), then run: ${guard.retry}`,
  );
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function validEmail(value: string): string {
  const trimmed = value.trim();
  if (!EMAIL_RE.test(trimmed)) throw new UsageError(`"${trimmed}" is not a valid email address, e.g.: --email you@example.com`);
  return trimmed;
}

/** Ask for the account identity; safe mode has no token-based way to read it. */
async function promptEmail(what: string): Promise<string> {
  if (!process.stdin.isTTY) {
    throw new UsageError(`${what}: agy does not expose the account address. Add it to the command: --email <address>`);
  }
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  try {
    return validEmail(await rl.question(`${what}: `));
  } finally {
    rl.close();
  }
}

async function resolveEmail(
  supplied: string | undefined,
  print: string,
  index: VaultIndex,
  what: string,
): Promise<string> {
  if (supplied) return validEmail(supplied);
  const byFingerprint = index.profiles.find((profile) => profile.fingerprint === print);
  if (byFingerprint) return byFingerprint.email;
  return promptEmail(what);
}

// ---------------------------------------------------------------- commands

async function cmdAdopt(label: string | undefined, emailArg: string | undefined): Promise<void> {
  const raw = agy.readLiveRaw();
  if (!raw) throw new CredentialError('agy is not signed in to an account. Add one instead: agyp login <label> --email <address>');

  const blob = agy.parseBlob(raw);
  const print = fingerprint(blob.token.refresh_token);
  const index = loadIndex();
  const email = await resolveEmail(emailArg, print, index, 'Email for this profile');

  const byFingerprint = index.profiles.find((profile) => profile.fingerprint === print);
  if (byFingerprint && byFingerprint.email !== email) {
    throw new UsageError(
      `this credential is already saved as ${byFingerprint.email}. Save it under that address: agyp adopt --email ${byFingerprint.email}`,
    );
  }

  const validLabel = label ? validateLabel(label, email, index) : undefined;
  const existing = index.profiles.find((p) => p.email === email);
  setSecret(email, raw);
  const meta: ProfileMeta = {
    ...existing,
    email,
    label: validLabel ?? existing?.label,
    fingerprint: print,
    addedAt: existing?.addedAt ?? now(),
    lastUsed: now(),
  };
  saveIndex({ ...upsert(index, meta), active: email });
  console.log(`${green('saved')} ${bold(email)}${validLabel ? dim(` (${validLabel})`) : ''}`);
}

/**
 * Sign-in browser. Guest Chrome by default so the OAuth page neither picks up
 * nor leaves behind a session in your normal browser; `--default-browser` opts
 * back out, and we fall back to it silently-ish if Chrome is not installed.
 */
function browserEnv(useDefault: boolean): NodeJS.ProcessEnv | undefined {
  if (useDefault) return undefined;
  const env = guestBrowserEnv();
  if (!env) {
    warn('Chrome was not found; sign-in will open in your default browser.');
    return undefined;
  }
  info('Sign-in opens in a Chrome guest window (isolated from your normal profile).');
  return env;
}

async function cmdLogin(
  label: string | undefined,
  emailArg: string | undefined,
  guard: Guard,
  defaultBrowser: boolean,
  agyArgs: string[],
): Promise<void> {
  requireIdle(guard);
  const stopSync = spinner('syncing current credential');
  let index: VaultIndex;
  try {
    index = await syncBack(loadIndex());
  } finally {
    stopSync();
  }
  requireKnownLive(index);

  const previous = agy.readLiveRaw();
  const previousEmail = activeEmail(index);
  if (previous) setSecret(PENDING_ACCOUNT, previous); // crash-safe: recoverPending() puts it back
  // Also with no previous account: a leftover in the slot agy is not using must not sign it in.
  agy.clearLive();
  // Clearing first drops a sign-in that could not be saved, whichever slot agy put it in.
  const putBack = () => {
    agy.clearLive();
    if (previous && !restoreLive(previous)) {
      throw new CredentialError('could not restore the previous account; it is kept in the `_pending` backup and the next agyp command restores it. Check: agyp doctor');
    }
    delSecret(PENDING_ACCOUNT);
  };

  info('Starting agy with no credential. Sign in, then exit agy to finish adding the profile.');
  try {
    agy.launchAgy(agyArgs, browserEnv(defaultBrowser));
  } catch (err) {
    putBack();
    throw err;
  }

  const fresh = agy.readLiveRaw();
  if (!fresh || fresh === previous) {
    putBack();
    throw new UserError(
      `no new sign-in detected${previous ? '; your previous account is still active' : ''}. Try again: agyp login <label> --email <address>\n` +
        'If you did sign in, this agy version may store sign-ins in a new place; look for an agyp update.',
    );
  }

  try {
    const print = fingerprint(agy.parseBlob(fresh).token.refresh_token);
    const email = await resolveEmail(emailArg, print, index, 'Email for the new account');
    const byFingerprint = index.profiles.find((p) => p.fingerprint === print);
    if (byFingerprint && byFingerprint.email !== email) {
      throw new UsageError(
        `this credential is already saved as ${byFingerprint.email}. Sign in again under that address: agyp login --email ${byFingerprint.email}`,
      );
    }

    const validLabel = label ? validateLabel(label, email, index) : undefined;
    const existing = index.profiles.find((p) => p.email === email);
    setSecret(email, fresh);
    const finalLabel = validLabel ?? existing?.label;
    index = upsert(index, {
      ...existing,
      email,
      label: finalLabel,
      fingerprint: print,
      addedAt: existing?.addedAt ?? now(),
      lastUsed: now(),
    });
    if (existing?.disabled) putBack();
    saveIndex({ ...index, active: existing?.disabled ? activeEmail(index) ?? undefined : email });
    delSecret(PENDING_ACCOUNT);
    if (!existing?.disabled) logSwitch(previousEmail, email, 'login');
    console.log(`${green(existing ? 're-authenticated' : 'added')} ${bold(email)}${finalLabel ? dim(` (${finalLabel})`) : ''}`);
  } catch (err) {
    // The sign-in worked but saving did not (bad label, collision, I/O).
    // Put the previous credential back instead of leaving agy on a token we
    // could not store.
    putBack();
    throw err;
  }
}

function cmdList(json: boolean): void {
  const stop = spinner('loading profiles');
  let index: VaultIndex;
  let active: string | null;
  try {
    index = loadIndex();
    active = activeEmail(index);
  } finally {
    stop();
  }

  if (json) {
    const profiles = index.profiles.map((profile) => ({ ...profile, manual: Boolean(profile.manual) }));
    console.log(JSON.stringify({ active, profiles }, null, 2));
    return;
  }
  if (index.profiles.length === 0) {
    console.log(dim('no saved accounts yet. Save the one agy uses now: agyp adopt <label> --email <address>'));
    return;
  }
  index.profiles.forEach((profile, i) => {
    const marker = profile.email === active ? green('●') : dim('○');
    const label = profile.label ? cyan(` ${profile.label}`) : '';
    const used = profile.lastUsed ? dim(`  last used ${profile.lastUsed.slice(0, 10)}`) : '';
    const disabled = profile.disabled ? dim(' [disabled]') : '';
    const manual = profile.manual ? dim(' [manual]') : '';
    console.log(`${marker} ${String(i + 1).padStart(2)}. ${profile.email.padEnd(30)}${label}${disabled}${manual}${used}`);
  });
  if (!active) warn('agy is not signed in as any saved account. Pick one: agyp use <account>  (or save the current one: agyp adopt <label> --email <address>)');
}

async function cmdUse(target: string, guard: Guard): Promise<void> {
  requireIdle(guard);
  const stop = spinner('syncing credential');
  let index: VaultIndex;
  try {
    index = await syncBack(loadIndex());
  } finally {
    stop();
  }
  const profile = resolve(index, target);
  requireKnownLive(index);
  const from = activeEmail(index);
  saveIndex(install(index, profile));
  logSwitch(from, profile.email, 'use');
  console.log(`${green('active')} ${bold(profile.email)}`);
}

async function cmdRun(
  target: string | undefined,
  guard: Guard,
  defaultBrowser: boolean,
  agyArgs: string[],
  retry: string,
): Promise<never> {
  const tty = { stdin: Boolean(process.stdin.isTTY), stdout: Boolean(process.stdout.isTTY) };
  if (!target && isInteractiveLaunch(agyArgs, tty)) return cmdLaunch(defaultBrowser, agyArgs, retry);
  await withLock('run', retry, async () => {
    recoverPending();
    const stop = spinner('syncing credential');
    let index: VaultIndex;
    try {
      index = await syncBack(loadIndex());
    } finally {
      stop();
    }
    if (target) {
      requireIdle(guard);
      const profile = resolve(index, target);
      requireKnownLive(index);
      const from = activeEmail(index);
      index = install(index, profile);
      saveIndex(index);
      logSwitch(from, profile.email, 'run');
      info(`running as ${profile.email}`);
    } else {
      const active = activeEmail(index);
      if (active) requireEnabled(resolve(index, active));
    }
  });
  return launchAndSyncBack(agyArgs, defaultBrowser);
}

type LaunchDecision =
  | { kind: 'start' }
  | { kind: 'stay'; line: string }
  | { kind: 'offer'; from: ProfileMeta; fromFraction: number; to: LaunchPick; question: string; declined: string };

/**
 * Plain `agyp run` in an interactive terminal: start agy, but first offer one switch when the
 * active account is at or below the reserve (spec docs/specs/auto-switch-at-launch.md). Nothing
 * switches without a yes; every reason not to switch leaves the account as it is.
 */
async function cmdLaunch(defaultBrowser: boolean, agyArgs: string[], retry: string): Promise<never> {
  let decision: LaunchDecision = { kind: 'start' };
  await withLock('run', retry, async () => {
    recoverPending();
    const stop = spinner('syncing credential');
    let index: VaultIndex;
    try {
      index = await syncBack(loadIndex());
    } finally {
      stop();
    }
    const active = activeEmail(index);
    if (!active) return;
    requireEnabled(resolve(index, active));
    decision = await decideLaunch(index, savedProfile(index, active));
  });

  const chosen = decision as LaunchDecision;
  if (chosen.kind === 'stay') info(chosen.line);
  if (chosen.kind === 'offer') {
    if (await prompt.confirm(chosen.question)) {
      try {
        await switchAtLaunch(chosen, retry);
      } catch (err) {
        // A busy vault, a missing or unverifiable credential: agy still starts, on whatever is live now.
        if (!(err instanceof UserError)) throw err;
        warn(`not switched: ${err.message}; starting agy on ${liveName(chosen.from)}`);
      }
    } else {
      info(chosen.declined);
    }
  }
  return launchAndSyncBack(agyArgs, defaultBrowser);
}

/** Name of the account agy will start on now (label, else email); `fallback` when it cannot be read. */
function liveName(fallback: ProfileMeta): string {
  try {
    const index = loadIndex();
    const email = activeEmail(index);
    if (!email) return 'an account agyp has not saved (check: agyp status)';
    return index.profiles.find((profile) => profile.email === email)?.label ?? email;
  } catch {
    return fallback.label ?? fallback.email;
  }
}

/** The active account's label group: every enabled member, and those the launch check may pick. */
interface LaunchGroup {
  group: string | null;
  inGroup: ProfileMeta[];
  /** Enabled, not manual-only, with a saved credential (the active account included). */
  eligible: ProfileMeta[];
}

function launchGroup(index: VaultIndex, active: ProfileMeta): LaunchGroup {
  const group = labelGroup(active.label);
  const enabled = index.profiles.filter((profile) => !profile.disabled);
  const inGroup = group ? enabled.filter((profile) => labelGroup(profile.label) === group) : enabled;
  const eligible = inGroup.filter((profile) => !profile.manual && getSecret(profile.email));
  return { group, inGroup, eligible };
}

/** Why the launch check may not switch now, cheapest checks first; undefined when it may. */
function launchBlocker(active: ProfileMeta, { inGroup, eligible }: LaunchGroup): string | undefined {
  const name = active.label ?? active.email;
  const frozen = loadConfig().autoSwitchFrozen;
  if (frozen) return `not switching: automatic switching is frozen (${frozen.email}); after checking, resume with agyp accept-risk`;
  if (active.manual) return `not switching: ${name} is manual-only (agyp manual ${name} --off to change)`;
  if (agy.agyRunning()) return 'not switching: another agy is running';
  if (agy.antigravityAppRunning()) return 'not switching: the Antigravity app is running';
  if (agy.g1CreditsOn()) return 'not switching: AI credits overages are on ("useG1Credits" in agy settings)';
  const limit = launchSwitchLimit(eligible.length);
  const recent = recentLaunchSwitches(readSwitchLog(), new Set(inGroup.map((profile) => profile.email)));
  if (recent >= limit) return `not switching: ${recent} automatic switch${recent === 1 ? '' : 'es'} in the last 5 h (limit ${limit})`;
  return undefined;
}

async function decideLaunch(index: VaultIndex, active: ProfileMeta): Promise<LaunchDecision> {
  const name = (profile: ProfileMeta) => profile.label ?? profile.email;
  const nowMs = Date.now();
  const { minRemaining } = loadConfig();
  const reserve = minRemaining / 100;
  const members = launchGroup(index, active);
  const { group, inGroup, eligible } = members;
  const blocker = launchBlocker(active, members);

  // Quota of the active account only: the 1-minute cache, else one live check when nothing blocks
  // a switch (a blocked launch never waits for agy usage). Other accounts are never checked live.
  let snapshot: Snapshot | undefined = cachedSnapshot(active.email, ACTIVE_CACHE_MS, nowMs)?.snapshot;
  if (!snapshot && !blocker) {
    try {
      const stop = spinner(`checking quota of ${name(active)}`);
      try {
        snapshot = await checkProfileUsage(index, active, {
          guard: { ignoreRunning: false, forceUsed: false, retry: 'agyp run' },
          refresh: true,
          allowCache: false,
        });
      } finally {
        stop();
      }
    } catch (err) {
      warn(`could not read quota for ${active.email}, starting agy without the check: ${err instanceof Error ? err.message : String(err)}`);
      return { kind: 'start' };
    }
  }
  const score = snapshot ? usageScore(snapshot, nowMs) : undefined;
  if (!score || score.fraction > reserve) return { kind: 'start' };

  const cache = loadUsageCache();
  const log = readSwitchLog();
  const time = (value: string | undefined) => {
    const ms = value ? Date.parse(value) : NaN;
    return Number.isFinite(ms) ? ms : undefined;
  };
  // When the account was last active: its last use, or the last switch away from it.
  const lastActiveAt = (profile: ProfileMeta) => {
    const times = [time(profile.lastUsed), ...log.filter((entry) => entry.from === profile.email).map((entry) => time(entry.at))];
    const known = times.filter((ms): ms is number => ms !== undefined);
    return known.length > 0 ? Math.max(...known) : undefined;
  };
  let earliest: { profile: ProfileMeta; ms: number } | undefined;
  for (const profile of inGroup) {
    const cached = profile.email === active.email ? snapshot : cache.snapshots[profile.email];
    const ms = cached ? usageScore(cached, nowMs)?.resetMs : undefined;
    if (ms !== undefined && ms > 0 && (!earliest || ms < earliest.ms)) earliest = { profile, ms };
  }
  const earliestText = earliest ? `${name(earliest.profile)} ${formatReset(earliest.ms, nowMs)}` : undefined;
  const head = describeActive(name(active), score.fraction, score.resetMs, nowMs);
  if (blocker) return { kind: 'stay', line: noSwitchLine(head, blocker, earliestText) };

  const frozenEmail = loadConfig().autoSwitchFrozen?.email;
  const candidates = eligible
    .filter((profile) => profile.email !== active.email && profile.email !== frozenEmail && getSecret(profile.email))
    .map((profile) => {
      const snapshot = cache.snapshots[profile.email];
      // The account's own fetch time only; the cache-wide lastUpdated says nothing about it.
      return { profile, snapshot, fetchedAt: time(cache.fetchedAt[profile.email] ?? snapshot?.fetchedAt), lastActiveAt: lastActiveAt(profile) };
    });
  const pick = pickLaunchCandidate(candidates, reserve, nowMs);
  if (!pick) {
    const scope = group ? `${group} ` : '';
    return { kind: 'stay', line: noSwitchLine(head, `no other ${scope}account above the ${minRemaining}% reserve`, earliestText) };
  }
  return {
    kind: 'offer',
    from: active,
    fromFraction: score.fraction,
    to: pick,
    question: switchQuestion(head, pick, name(pick.profile)),
    declined: noSwitchLine(head, `staying on ${name(active)}`, earliestText),
  };
}

/** The yes of the launch check: switch exactly like `use <account>`, then log it. */
async function switchAtLaunch(offer: Extract<LaunchDecision, { kind: 'offer' }>, retry: string): Promise<void> {
  try {
    await requireRiskAccepted();
  } catch (err) {
    if (!(err instanceof UsageError)) throw err;
    info(`${err.message}; starting agy on ${offer.from.label ?? offer.from.email}`);
    return;
  }
  await withLock('run: switch at launch', retry, async () => {
    recoverPending();
    let index = await syncBack(loadIndex());
    saveIndex(index);
    requireKnownLive(index);
    if (activeEmail(index) !== offer.from.email) {
      warn('the active account changed meanwhile; not switching');
      return;
    }
    // The question was open outside the lock: every rule-4 condition may have changed meanwhile.
    const current = savedProfile(index, offer.from.email);
    const blocker = launchBlocker(current, launchGroup(index, current));
    if (blocker) {
      warn(`${blocker}; starting agy on ${current.label ?? current.email}`);
      return;
    }
    index = install(index, savedProfile(index, offer.to.profile.email));
    saveIndex(index);
    logSwitch(offer.from.email, offer.to.profile.email, 'launch', {
      fromScore: percent(offer.fromFraction),
      toScore: percent(offer.to.fraction),
    });
    info(`switched to ${offer.to.profile.label ?? offer.to.profile.email}`);
  });
}

/**
 * Start agy attached to this terminal (the vault lock is not held while it runs), then save
 * the token it may have refreshed into the profile that owns it, and exit with agy's code.
 * If agy needs a fresh sign-in mid-session, that page gets the same guest window as `login`.
 */
async function launchAndSyncBack(agyArgs: string[], defaultBrowser: boolean): Promise<never> {
  const code = agy.launchAgy(agyArgs, defaultBrowser ? undefined : (guestBrowserEnv() ?? undefined));
  const release = tryLock('run: save the session token');
  if (!release) {
    warn('another agyp command is running, so the token agy used was not saved now; the next agyp switch saves it first.');
    return process.exit(code);
  }
  const stopBack = spinner('syncing profile updates');
  try {
    saveIndex(await syncBack(loadIndex()));
  } finally {
    stopBack();
    release();
  }
  process.exit(code);
}


interface CheckUsageOptions {
  guard: Guard;
  refresh?: boolean;
  allowCache?: boolean;
  maxAgeMs?: number;
}

/**
 * Save the live credential into a profile we know owned it: the caller just ran
 * `agy usage` while that profile was the only installed account, so this keeps the
 * access token agy refreshed. `expectedPrint` is the fingerprint of the credential the
 * caller installed for a temporary check; any other refresh token in the live slot
 * then belongs to someone else (Google returns no new refresh token on refresh), so it
 * is never saved under this profile.
 */
function persistLiveFor(index: VaultIndex, email: string, markActive: boolean, expectedPrint?: string): VaultIndex {
  const live = agy.readLiveRaw();
  if (!live) return index;

  let print: string;
  try {
    print = fingerprint(agy.parseBlob(live).token.refresh_token);
  } catch {
    throw new CredentialError(`agy's credential became unreadable while checking ${email}; nothing was saved. Check: agyp doctor`);
  }
  // The live slot must still hold this account (or its rotated token). If it now holds
  // another saved account, something switched underneath us: saving it here would cross tokens.
  const holder = index.profiles.find((profile) => profile.fingerprint === print);
  if (holder && holder.email !== email) {
    throw new CredentialError(
      `the live agy account changed to ${holder.email} while checking ${email}; nothing was saved. ` +
        'Another tool may be switching accounts. Check: agyp status',
    );
  }
  if (expectedPrint !== undefined && print !== expectedPrint) {
    throw new CredentialError(
      `the live agy credential changed to an account agyp has not saved while checking ${email}; nothing was saved. ` +
        'Another tool may be switching accounts. Check: agyp status',
    );
  }
  setSecret(email, live);

  const saved = index.profiles.find((profile) => profile.email === email);
  if (!saved) return index;
  return {
    ...upsert(index, { ...saved, fingerprint: print, lastUsed: markActive ? now() : saved.lastUsed }),
    active: markActive ? email : index.active,
  };
}

/**
 * Read one profile's quota through `agy usage`. The active profile is queried in
 * place. Any other profile is installed temporarily, checked, and swapped back;
 * the previous live credential is kept in `_switch` so an interrupted process
 * can restore it on the next command.
 */
/** A snapshot, and its age when it came from the cache instead of a live `agy usage`. */
type CheckedSnapshot = Snapshot & { cachedAgeMs?: number };

/** Age of the oldest cached snapshot in a decision, or undefined when every one was live. */
function oldestCacheAge(snapshots: CheckedSnapshot[]): number | undefined {
  const ages = snapshots.map((snapshot) => snapshot.cachedAgeMs).filter((age): age is number => age !== undefined);
  return ages.length > 0 ? Math.max(...ages) : undefined;
}

function cacheNote(ageMs: number | undefined): string {
  return ageMs === undefined ? '' : ` (quota from cache, ${formatAge(ageMs)}; add --refresh for live data)`;
}

/**
 * Run `agy usage` for the installed account. A ToS violation or suspension in its output
 * freezes automatic switching (recorded once, printed once) before the error goes on.
 */
async function liveSnapshot(profile: ProfileMeta): Promise<Snapshot> {
  try {
    return await snapshotFor(profile);
  } catch (err) {
    if (err instanceof AccountSuspendedError) freezeAutoSwitch(err.email, err.reason);
    throw err;
  }
}

function freezeAutoSwitch(email: string, reason: string): void {
  const config = loadConfig();
  if (config.autoSwitchFrozen) return; // already frozen and already told
  saveConfig({ ...config, autoSwitchFrozen: { at: now(), email, reason } });
  console.error(
    `${red('frozen')} ${bold(email)}: agy usage reports a terms violation or suspension (${reason}).\n` +
      '  Automatic switching is frozen: agyp will not pick or switch accounts on its own.\n' +
      "  To appeal, use Antigravity's appeal form (see the message agy shows).\n" +
      '  After checking the account, resume automatic switching: agyp accept-risk',
  );
}

/** While frozen, nothing picks an account automatically; picking one by hand still works. */
function requireNotFrozen(): void {
  const frozen = loadConfig().autoSwitchFrozen;
  if (!frozen) return;
  throw new UserError(
    `automatic switching is frozen since ${frozen.at.slice(0, 10)}: agy usage reported a terms violation or suspension ` +
      `for ${frozen.email} (${frozen.reason}).\nCheck that account, then resume: agyp accept-risk. ` +
      'Meanwhile pick an account by hand: agyp use <account>',
  );
}

async function checkProfileUsage(
  index: VaultIndex,
  profile: ProfileMeta,
  opts: CheckUsageOptions,
): Promise<CheckedSnapshot> {
  const active = activeEmail(index);
  const isActive = active === profile.email;

  if (opts.allowCache !== false && !opts.refresh) {
    const cached = cachedSnapshot(profile.email, opts.maxAgeMs ?? OTHERS_CACHE_MS);
    if (cached && getSecret(profile.email) && (!isActive || (usageScore(cached.snapshot)?.fraction ?? 0) > 0)) {
      return { ...cached.snapshot, cachedAgeMs: cached.ageMs };
    }
  }

  requireIdle(opts.guard);

  if (isActive) {
    const snapshot = await liveSnapshot(profile);
    saveIndex(persistLiveFor(loadIndex(), profile.email, true));
    recordUsageSnapshot(snapshot);
    return snapshot;
  }

  const raw = getSecret(profile.email);
  if (!raw) throw new CredentialError(`no saved credential for ${profile.email}. Sign in again: agyp login --email ${profile.email}`);

  // A previous check may have failed to restore its original credential. Put
  // that back before we overwrite `_switch` with a new backup.
  const staleBackup = getSecret(SWITCH_BACKUP_ACCOUNT);
  if (staleBackup) {
    if (!restoreLive(staleBackup)) {
      throw new CredentialError('could not restore the credential saved before a previous quota check; it is kept in the `_switch` backup. Run: agyp doctor');
    }
    delSecret(SWITCH_BACKUP_ACCOUNT);
  }

  const original = agy.readLiveRaw();
  if (original) setSecret(SWITCH_BACKUP_ACCOUNT, original);

  const putBack = (): boolean => {
    if (!original) {
      agy.clearLive();
      return true;
    }
    if (!restoreLive(original)) return false;
    delSecret(SWITCH_BACKUP_ACCOUNT);
    return true;
  };
  // Ctrl+C or a closed pane must not leave the probed account active until the next agyp run.
  const stopGuard = onInterrupt(putBack);
  try {
    agy.writeLive(raw);
    if (agy.readLiveRaw() !== raw) {
      throw new CredentialError(`could not install ${profile.email} for the quota check; nothing was saved. Check the keyring: agyp doctor`);
    }
    const snapshot = await liveSnapshot(profile);
    saveIndex(persistLiveFor(loadIndex(), profile.email, false, fingerprint(agy.parseBlob(raw).token.refresh_token)));
    recordUsageSnapshot(snapshot);
    return snapshot;
  } finally {
    stopGuard();
    if (!putBack()) {
      throw new CredentialError('could not restore the previous live credential; it is kept in the `_switch` backup. Run: agyp doctor');
    }
  }
}

/** Run `restore` and exit when the user interrupts; returns the function that removes the guard. */
function onInterrupt(restore: () => boolean): () => void {
  const codes: [NodeJS.Signals, number][] = [['SIGINT', 130], ['SIGTERM', 143], ['SIGHUP', 129]];
  const handlers = codes.map(([signal, code]) => {
    const handler = () => {
      try {
        restore();
      } catch {
        // `_switch` still holds the original; the next agyp command restores it.
      }
      process.exit(code);
    };
    process.on(signal, handler);
    return [signal, handler] as const;
  });
  return () => {
    for (const [signal, handler] of handlers) process.off(signal, handler);
  };
}

interface SelectionOptions {
  guard: Guard;
  sticky: boolean;
  refresh?: boolean;
  excludeEmail?: string;
}

/** Raised when every candidate in the active label group is at or below the reserve. */
class NoUsableProfileError extends UserError {
  override readonly exitCode: number = EXIT.noUsableAccount;
  constructor(
    readonly group: string | null,
    readonly minRemaining: number,
    readonly snapshots: CheckedSnapshot[],
    outcome = 'staying on the current account',
    readonly note = '',
  ) {
    super(
      `${noUsableMessage(group, minRemaining, snapshots)}; ${outcome}.${note}\n` +
        'Wait for the reset, or pick an account by hand (any group): agyp use <account>',
    );
  }

  /** The same refusal for `run best`, which must say that agy was not started. */
  notLaunched(): NoUsableProfileError {
    return new NoUsableProfileError(this.group, this.minRemaining, this.snapshots, 'agy not launched', this.note);
  }
}

function noUsableMessage(group: string | null, minRemaining: number, snapshots: CheckedSnapshot[]): string {
  const scope = group ? `${group} ` : '';
  let earliest: { email: string; ms: number } | undefined;
  for (const snapshot of snapshots) {
    const reset = usageScore(snapshot)?.resetMs;
    if (reset === undefined || reset <= 0) continue;
    if (!earliest || reset < earliest.ms) earliest = { email: snapshot.email, ms: reset };
  }
  const reset = earliest ? `; earliest: ${earliest.email} ${formatReset(earliest.ms)}` : '';
  return `no ${scope}account above ${minRemaining}% remaining${reset}${cacheNote(oldestCacheAge(snapshots))}`;
}

async function resolveHealthiestProfile(
  index: VaultIndex,
  opts: SelectionOptions,
): Promise<Selection> {
  if (index.profiles.length === 0) {
    throw new UsageError('no saved accounts yet. Save the one agy uses now: agyp adopt <label> --email <address>');
  }
  requireNotFrozen();

  const enabled = index.profiles.filter((profile) => !profile.disabled && profile.email !== opts.excludeEmail);
  if (!enabled.length) throw new UsageError('no enabled accounts. Enable one first: agyp enable <account>');

  const active = activeEmail(index);
  const liveProfile = active ? index.profiles.find((profile) => profile.email === active) : undefined;
  const activeProfile = active ? enabled.find((profile) => profile.email === active) : undefined;
  const group = labelGroup(liveProfile?.label);
  const grouped = group ? enabled.filter((profile) => labelGroup(profile.label) === group) : enabled;
  // Manual-only accounts are never picked; the active one may still be kept while it has quota.
  const pool = grouped.filter((profile) => !profile.manual || profile.email === activeProfile?.email);
  if (!pool.length) {
    throw new UsageError(`no other enabled account in group ${group}. Enable one first: agyp enable <account>`);
  }
  const { minRemaining } = loadConfig();
  const minFraction = minRemaining / 100;
  const snapshots: CheckedSnapshot[] = [];
  const seen = new Set<string>();
  const add = (snapshot: CheckedSnapshot) => {
    if (seen.has(snapshot.email)) return;
    snapshots.push(snapshot);
    seen.add(snapshot.email);
  };

  if (activeProfile) {
    try {
      const snapshot = await checkProfileUsage(index, activeProfile, {
        guard: opts.guard,
        refresh: opts.refresh,
        allowCache: !opts.refresh,
        maxAgeMs: ACTIVE_CACHE_MS,
      });
      add(snapshot);

      // Sticky: keep the current account while its lowest bucket stays above the reserve.
      if (opts.sticky && (usageScore(snapshot)?.fraction ?? 0) > minFraction) {
        const healthiest = findHealthiestProfile(snapshots, active, true);
        if (healthiest) return { profile: activeProfile, healthiest, cachedAgeMs: oldestCacheAge(snapshots) };
      }
    } catch (err) {
      if (err instanceof AccountSuspendedError) throw err;
      warn(`could not read quota for ${activeProfile.email}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  for (const profile of pool) {
    if (profile.email === activeProfile?.email) continue;
    try {
      add(
        await checkProfileUsage(index, profile, {
          guard: opts.guard,
          refresh: opts.refresh,
          allowCache: !opts.refresh,
        }),
      );
    } catch (err) {
      if (err instanceof AccountSuspendedError) throw err;
      warn(`could not read quota for ${profile.email}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  if (snapshots.length === 0) {
    throw new UserError('could not read quota for any account. Check that agy itself works: agy usage');
  }

  if (getSecret(SWITCH_BACKUP_ACCOUNT)) {
    throw new CredentialError('could not restore the previous live credential; it is kept in the `_switch` backup. Run: agyp doctor');
  }

  const usable = snapshots.filter((snapshot) => (usageScore(snapshot)?.fraction ?? 0) > minFraction);
  if (!usable.length) {
    const note = liveProfile?.manual
      ? `\n${liveProfile.label ?? liveProfile.email} is manual-only (agyp manual), so best never picks it.`
      : '';
    throw new NoUsableProfileError(group, minRemaining, snapshots, undefined, note);
  }
  const healthiest = findHealthiestProfile(usable, active, opts.sticky);
  if (!healthiest) throw new UserError('no healthy account found. See every account: agyp');
  return { profile: savedProfile(index, healthiest.email), healthiest, cachedAgeMs: oldestCacheAge(snapshots) };
}

interface Selection {
  profile: ProfileMeta;
  healthiest: HealthiestProfileResult;
  /** Set when the decision used cached quota: the age of the oldest snapshot involved. */
  cachedAgeMs?: number;
}

function savedProfile(index: VaultIndex, email: string): ProfileMeta {
  const profile = index.profiles.find((entry) => entry.email === email);
  if (!profile) throw new UsageError(`${email} is no longer a saved account. See them: agyp list`);
  return profile;
}

/** Refuse to replace a live credential agyp has not saved: switching away would lose it for good. */
function requireKnownLive(index: VaultIndex): void {
  if (agy.readLiveRaw() && !activeEmail(index)) {
    throw new CredentialError(
      'agy is signed in with a credential that is not a saved profile; switching now would lose it.\n' +
        'Save it first, then switch: agyp adopt <label> --email <address>',
    );
  }
}

async function cmdAutoUse(guard: Guard, refresh: boolean): Promise<void> {
  requireIdle(guard);
  const stopSync = spinner('syncing credential');
  let index: VaultIndex;
  try {
    index = await syncBack(loadIndex());
    saveIndex(index);
  } finally {
    stopSync();
  }
  requireKnownLive(index);

  let selected: Selection;
  try {
    selected = await resolveHealthiestProfile(index, { guard, sticky: true, refresh });
  } catch (err) {
    // Exit 3, so `agyp use best && agy` does not start agy on an exhausted account.
    throw err;
  }
  const { profile, healthiest, cachedAgeMs } = selected;
  const latest = loadIndex();
  requireIdle(guard);
  const from = activeEmail(latest);
  saveIndex(install(latest, savedProfile(latest, profile.email)));
  logSwitch(from, profile.email, 'use-best', { toScore: percent(healthiest.agentPool?.fraction) });
  printActiveProfile(profile, healthiest, cachedAgeMs);
}

async function cmdAvailability(target: string, disabled: boolean, guard: Guard): Promise<void> {
  let index = loadIndex();
  const email = resolve(index, target).email;
  if (disabled) {
    const synced = await syncBack(index);
    if (synced !== index) saveIndex(synced);
    index = synced;
  }
  let next = upsert(index, { ...savedProfile(index, email), disabled });
  let activated: string | undefined;
  let replacementFraction: number | undefined;
  if (disabled && activeEmail(index) === email) {
    requireIdle(guard);
    if (!next.profiles.some((p) => !p.disabled)) {
      throw new UsageError('this is the last enabled account. Enable another first: agyp enable <account>');
    }
    const expected = savedProfile(index, email).fingerprint;
    const replacement = await resolveHealthiestProfile(next, {
      guard,
      sticky: false,
      excludeEmail: email,
    });
    requireIdle(guard);
    let livePrint: string | undefined;
    try {
      const live = agy.readLiveRaw();
      if (live) livePrint = fingerprint(agy.parseBlob(live).token.refresh_token);
    } catch {
      // Unreadable live credential counts as a change.
    }
    if (livePrint !== expected) throw new CredentialError(`the active account changed meanwhile. Run again: agyp disable ${email}`);
    index = loadIndex();
    next = upsert(index, { ...savedProfile(index, email), disabled });
    next = install(next, savedProfile(next, replacement.profile.email));
    activated = replacement.profile.email;
    replacementFraction = replacement.healthiest.agentPool?.fraction;
  }
  saveIndex(next);
  if (activated) logSwitch(email, activated, 'disable', { toScore: percent(replacementFraction) });
  console.log(`${disabled ? 'disabled' : 'enabled'} ${email}`);
  if (activated) console.log(`active ${activated}`);
}

async function cmdRefresh(target: string | undefined, guard: Guard): Promise<void> {
  const before = loadIndex();
  const index = await syncBack(before);
  if (index !== before) saveIndex(index);
  const active = activeEmail(index);
  const selected = target ?? active;
  if (!selected) throw new UsageError('no active saved account. Name one: agyp refresh <account>');
  const profile = resolve(index, selected);

  const stop = spinner(`refreshing ${profile.email}`);
  try {
    // `agy usage` uses the live credential, which makes agy refresh it if needed.
    await checkProfileUsage(index, profile, { guard, refresh: true, allowCache: false });
  } finally {
    stop();
  }
  console.log(`refreshed ${profile.email}`);
}

async function cmdAutoRun(
  guard: Guard,
  refresh: boolean,
  defaultBrowser: boolean,
  agyArgs: string[],
  retry: string,
): Promise<never> {
  await withLock('run best', retry, async () => {
    recoverPending();
    const stopSync = spinner('syncing credential');
    let index: VaultIndex;
    try {
      index = await syncBack(loadIndex());
      saveIndex(index);
    } finally {
      stopSync();
    }

    requireKnownLive(index);
    requireIdle(guard);
    let selected: Selection;
    try {
      selected = await resolveHealthiestProfile(index, { guard, sticky: true, refresh });
    } catch (err) {
      if (err instanceof NoUsableProfileError) throw err.notLaunched();
      throw err;
    }
    const { profile, healthiest, cachedAgeMs } = selected;
    const latest = loadIndex();
    requireIdle(guard);
    const from = activeEmail(latest);
    saveIndex(install(latest, savedProfile(latest, profile.email)));
    logSwitch(from, profile.email, 'run-best', { toScore: percent(healthiest.agentPool?.fraction) });
    printActiveProfile(profile, healthiest, cachedAgeMs);
  });
  return launchAndSyncBack(agyArgs, defaultBrowser);
}

async function cmdUsage(
  target: string | undefined,
  json: boolean,
  showModels: boolean,
  guard: Guard,
  refresh: boolean,
  allFlag: boolean,
): Promise<void> {
  const index = loadIndex();
  if (index.profiles.length === 0) {
    throw new UsageError('no saved accounts yet. Save the one agy uses now: agyp adopt <label> --email <address>');
  }

  const active = activeEmail(index);
  const targetProfile = target ? resolve(index, target) : undefined;
  const targets = targetProfile ? [targetProfile] : index.profiles;

  // A live check of every account installs each one in turn. Keep that rare.
  if (!targetProfile && (allFlag || refresh) && index.profiles.length > 1) {
    const last = loadConfig().lastAllCheckAt;
    const waitMs = last ? Date.parse(last) + ALL_CHECK_INTERVAL_MS - Date.now() : 0;
    if (waitMs > 0) {
      warn(
        `every account was checked live ${formatAge(Date.now() - Date.parse(last!))}; to keep account switching rare, ` +
          `next live check of every account in ${humanDuration(waitMs)}. The others show cached quota.`,
      );
      allFlag = false;
      refresh = false;
    } else {
      warn('checking every account live installs each one in turn; Google may read frequent switching as account rotation (README: "Terms and risk"). Use it sparingly.');
      if (!agy.agyRunning() || guard.ignoreRunning) saveConfig({ ...loadConfig(), lastAllCheckAt: now() });
    }
  }
  const liveFor = (profile: ProfileMeta) => Boolean(targetProfile) || allFlag || refresh || profile.email === active;

  const stop = spinner(
    targetProfile ? `checking ${targetProfile.email}` : `checking ${targets.length} account(s)`,
  );
  const snapshots: (Snapshot & { disabled: boolean; cached?: boolean; error?: string })[] = [];
  const running = agy.agyRunning();
  const forceLive = Boolean(targetProfile) || allFlag || refresh;

  try {
    for (const profile of targets) {
      const disabled = Boolean(profile.disabled);
      try {
        let snapshot: CheckedSnapshot;
        let cached = false;
        const live = liveFor(profile);
        const cacheOnly = live && running && !guard.ignoreRunning && !refresh;

        if (cacheOnly) {
          const hit = cachedSnapshot(profile.email, OTHERS_CACHE_MS);
          if (!hit) {
            const reason = 'agy is running and there is no recent cached quota. Close agy, then run: agyp usage';
            snapshots.push({ email: profile.email, models: [], disabled, error: reason });
            if (!json) console.log(`${bold(profile.email)}${disabled ? dim(' [disabled]') : ''}\n  ${red(reason)}`);
            continue;
          }
          snapshot = { ...hit.snapshot, cachedAgeMs: hit.ageMs };
          cached = true;
        } else if (live) {
          snapshot = await checkProfileUsage(index, profile, {
            guard,
            refresh: forceLive,
            allowCache: !forceLive,
            maxAgeMs: ACTIVE_CACHE_MS,
          });
        } else {
          const hit = cachedSnapshot(profile.email, OTHERS_CACHE_MS);
          if (!hit) {
            const reason = `no quota cached in the last ${OTHERS_CACHE_MS / 60_000} min. Check it live: agyp usage ${profile.label ?? profile.email}`;
            snapshots.push({ email: profile.email, models: [], disabled, error: reason });
            if (!json) console.log(`${bold(profile.email)}${disabled ? dim(' [disabled]') : ''}\n  ${red(reason)}`);
            continue;
          }
          snapshot = { ...hit.snapshot, cachedAgeMs: hit.ageMs };
          cached = true;
        }

        const { cachedAgeMs, ...plain } = snapshot;
        let ageMs = cachedAgeMs;
        if (plain.fetchedAt) {
          const fetched = Date.parse(plain.fetchedAt);
          if (Number.isFinite(fetched) && Date.now() - fetched > 5_000) {
            cached = true;
            ageMs ??= Date.now() - fetched;
          }
        }
        if (ageMs !== undefined) cached = true;
        snapshot = plain;

        snapshots.push({ ...snapshot, disabled, ...(cached ? { cached: true } : {}) });
        if (!json) {
          if (cached) console.log(dim(`${profile.email} (cached${ageMs !== undefined ? `, ${formatAge(ageMs)}` : ''})`));
          console.log(renderSnapshot(snapshot, showModels, disabled) + '\n');
        }
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        snapshots.push({ email: profile.email, models: [], disabled, error: reason });
        if (!json) console.log(`${bold(profile.email)}${disabled ? dim(' [disabled]') : ''}\n  ${red(reason)}`);
      }
    }
  } finally {
    stop();
  }

  if (json) console.log(JSON.stringify(targetProfile ? (snapshots[0] ?? null) : snapshots, null, 2));
}

/**
 * Update agy, then say what moved. The quota view adapts to renames and removals
 * on its own; this command ensures model modifications are visible rather than silent.
 */
async function cmdUpdate(checkOnly: boolean, guard: Guard): Promise<void> {
  const index = loadIndex();
  const profile = pickDefault(index);

  if (!checkOnly) {
    requireIdle(guard);
    const before = agy.agyVersion();
    if (agy.agyUpdating()) {
      // fixed 1s poll with a 5-minute ceiling; agy exposes no progress hook.
      const stopWait = spinner('agy is already updating itself in the background; waiting');
      const deadline = Date.now() + 5 * 60_000;
      try {
        while (agy.agyUpdating()) {
          if (Date.now() > deadline) throw new UserError('agy background update is still running after 5 minutes. Try again later: agyp update');
          await new Promise((r) => setTimeout(r, 1000));
        }
      } finally {
        stopWait();
      }
    }
    const stopUpdate = spinner(`updating agy ${before ?? ''}`.trimEnd());
    const { code, output } = await agy
      .runAgyQuiet(['update'], (line) => stopUpdate.log(dim(line)))
      .finally(stopUpdate);
    if (code !== 0) throw new UserError(`agy update exited ${code}\n${output.trim()}`);
    const after = agy.agyVersion();
    console.log(
      after && before && after !== before
        ? `${green('updated')} agy ${before} -> ${after}`
        : `agy ${after ?? 'unknown'} ${dim('(already current)')}`,
    );
  }

  // The lineup is whatever agy's own picker offers, read from the binary we just installed.
  const stop = spinner('checking model lineup');
  const { code, output } = await agy.runAgyQuiet(['models']).finally(stop);
  const lineup = parseAgyModels(output);
  const count = Object.keys(lineup).length;
  if (count === 0) {
    const reason = output.split(/\r?\n/).map(agy.finalFrame).filter(Boolean).pop() ?? `agy models exited ${code}`;
    throw new UserError(`could not read the model lineup from agy: ${reason}`);
  }
  const owner = activeEmail(index) ?? profile.email;
  const firstSighting = loadCatalog(owner) === null;
  const changed = trackCatalog(owner, lineup);
  if (!changed) {
    const what = firstSighting ? 'baseline recorded' : 'no changes';
    console.log(dim(`models: ${what} for ${owner} (${count} available)`));
    return;
  }
  console.log(bold('\nmodel changes:'));
  for (const line of describeDiff(changed)) {
    const tint = line.startsWith('+') ? green : line.startsWith('-') ? red : yellow;
    console.log('  ' + tint(line));
  }
  console.log(dim('\nNo action needed; quota tracks whatever `agy usage` reports.'));
}

async function cmdStatus(json: boolean): Promise<void> {
  const index = loadIndex();
  const raw = agy.readLiveRaw();
  const active = activeEmail(index);

  let expiry: string | undefined;
  let fingerprintPrefix: string | undefined;
  if (raw) {
    try {
      const blob = agy.parseBlob(raw);
      expiry = blob.token.expiry;
      fingerprintPrefix = fingerprint(blob.token.refresh_token).slice(0, 8);
    } catch {
      /* reported below as unparseable */
    }
  }

  if (json) {
    console.log(
      JSON.stringify(
        {
          signedIn: Boolean(raw),
          activeProfile: active,
          unknownFingerprint: active ? undefined : fingerprintPrefix,
          accessTokenExpiry: expiry,
          profiles: index.profiles.length,
        },
        null,
        2,
      ),
    );
    return;
  }

  if (!raw) {
    console.log(`agy: ${red('not signed in')}`);
  } else if (active) {
    console.log(`agy: ${green('signed in')} as ${bold(active)}`);
  } else {
    console.log(
      `agy: ${yellow('signed in')} as an unrecognised credential` +
        (fingerprintPrefix ? ` ${dim(`(fingerprint ${fingerprintPrefix}…)`)}` : '') +
        ` ${dim('(not a saved account; save it: agyp adopt <label> --email <address>)')}`,
    );
  }
  if (expiry) {
    const ms = new Date(expiry).getTime() - Date.now();
    console.log(dim(`  access token ${ms > 0 ? 'valid' : 'expired'}; agy refreshes it automatically`));
  }
  console.log(dim(`  ${index.profiles.length} profile(s), index at ${indexPath()}`));
}

async function cmdRemove(target: string, yes: boolean): Promise<void> {
  if (!yes) {
    const { email } = resolve(loadIndex(), target);
    if (!process.stdin.isTTY) {
      throw new UsageError(`remove deletes ${email} and its saved credential, and cannot be undone. Confirm: agyp remove ${target} --yes`);
    }
    if (!(await prompt.confirm(`Remove ${email} and its saved credential? This cannot be undone.`))) {
      console.log(`kept ${email}`);
      return;
    }
  }
  const stop = spinner(`removing profile ${target}`);
  let profileEmail = '';
  try {
    const index = loadIndex();
    const profile = resolve(index, target);
    profileEmail = profile.email;
    if (activeEmail(index) === profile.email) {
      warn(`${profile.email} is the account agy is currently using; it stays signed in until you switch or log out`);
    }
    delSecret(profile.email);
    removeCatalog(profile.email);
    removeUsageSnapshot(profile.email);
    saveIndex({
      ...index,
      active: index.active === profile.email ? undefined : index.active,
      profiles: index.profiles.filter((p) => p.email !== profile.email),
    });
  } finally {
    stop();
  }
  console.log(`${green('removed')} ${profileEmail}`);
}

const RISK_NOTICE = `agyp switches agy between your accounts by swapping the credential agy stores.
Google's Antigravity terms forbid using its OAuth credentials in third-party software
(6(a)) and sharing or pooling entitlements across users (6(c)), and say nothing about
one person switching accounts. Google's anti-abuse systems may read frequent switching
as account rotation and suspend Antigravity access. Use only your own accounts, switch
when one runs out, and keep switching rare. Details: README "Terms and risk".`;

/** Commands that swap agy's credential run only after the owner accepted the risk once. */
async function requireRiskAccepted(): Promise<void> {
  if (loadConfig().riskAcceptedAt || process.env.AGYP_ACCEPT_RISK === '1') return;
  if (!process.stdin.isTTY) {
    throw new UsageError(`${RISK_NOTICE}\n\nThis command switches accounts. Read the above once, then accept it in a terminal: agyp accept-risk`);
  }
  console.error(RISK_NOTICE);
  if (!(await prompt.confirm('Accept this and continue?'))) throw new UsageError('not accepted; nothing was changed');
  saveConfig({ ...loadConfig(), riskAcceptedAt: now() });
}

async function cmdAcceptRisk(yes: boolean): Promise<void> {
  console.log(RISK_NOTICE);
  if (!yes) {
    if (!process.stdin.isTTY) throw new UsageError('accept-risk: confirm in a terminal, or add --yes');
    if (!(await prompt.confirm('Accept this?'))) {
      console.log('not accepted; switching commands stay blocked');
      return;
    }
  }
  const { autoSwitchFrozen: frozen, ...config } = loadConfig();
  saveConfig({ ...config, riskAcceptedAt: now() });
  console.log(`${green('accepted')} (once; recorded in ${configPath()})`);
  if (frozen) console.log(`automatic switching resumed (it was frozen for ${frozen.email} since ${frozen.at.slice(0, 10)})`);
}

/** Write every saved account and its credential to a new passphrase-encrypted file. */
async function cmdBackup(file: string): Promise<void> {
  const index = loadIndex();
  if (index.profiles.length === 0) throw new UsageError('no saved accounts to back up yet');
  const target = resolvePath(file);
  if (existsSync(target)) throw new UsageError(`${file} already exists; name a new file so no backup is overwritten`);

  const secrets: Record<string, string> = {};
  for (const profile of index.profiles) {
    const raw = getSecret(profile.email);
    if (raw) secrets[profile.email] = raw;
    else warn(`${profile.email} has no saved credential and is left out`);
  }
  const passphrase = await prompt.readPassphrase('Passphrase for the backup (12+ characters): ');
  if (passphrase.length < 12) throw new UsageError('use a passphrase of at least 12 characters; nothing was written');
  if ((await prompt.readPassphrase('Type it again: ')) !== passphrase) {
    throw new UsageError('the two passphrases differ; nothing was written');
  }
  const profiles = index.profiles.filter((profile) => secrets[profile.email]);
  writeFileSync(target, encryptBackup({ createdAt: now(), profiles, secrets }, passphrase), { mode: 0o600, flag: 'wx' });
  console.log(`${green('saved')} ${profiles.length} account(s) to ${target}, encrypted.`);
  console.log(dim('  Keep the passphrase somewhere safe: without it this backup cannot be opened.'));
}

/** Put accounts from a backup back into the vault. The live agy account is never touched. */
async function cmdRestore(file: string, replace: boolean): Promise<void> {
  let text: string;
  try {
    text = readFileSync(resolvePath(file), 'utf8');
  } catch {
    throw new UsageError(`cannot read ${file}`);
  }
  const payload = decryptBackup(text, await prompt.readPassphrase('Passphrase of the backup: '));

  let index = loadIndex();
  const restored: string[] = [];
  for (const saved of payload.profiles) {
    const email = validEmail(String(saved.email));
    const raw = payload.secrets[email];
    if (typeof raw !== 'string') {
      warn(`${email}: no credential in the backup, skipped`);
      continue;
    }
    const print = fingerprint(agy.parseBlob(raw).token.refresh_token);
    const holder = index.profiles.find((profile) => profile.fingerprint === print && profile.email !== email);
    if (holder) {
      warn(`${email}: its credential is already saved as ${holder.email}, skipped`);
      continue;
    }
    const existing = index.profiles.find((profile) => profile.email === email);
    if (existing && existing.fingerprint !== print && !replace) {
      warn(`${email}: a different credential is saved now and was kept. To use the backup's: agyp restore ${file} --replace`);
      continue;
    }
    let label = existing?.label;
    if (!existing && saved.label) {
      try {
        label = validateLabel(saved.label, email, index);
      } catch {
        warn(`${email}: label "${saved.label}" is taken, restored without a label`);
      }
    }
    setSecret(email, raw);
    index = upsert(index, {
      ...(existing ?? { email, addedAt: typeof saved.addedAt === 'string' ? saved.addedAt : now() }),
      fingerprint: print,
      ...(label ? { label } : {}),
      ...(!existing && saved.disabled ? { disabled: true } : {}),
      ...(!existing && saved.manual === true ? { manual: true } : {}),
    });
    restored.push(email);
  }
  saveIndex(index);
  console.log(`${green('restored')} ${restored.length} of ${payload.profiles.length} account(s) from ${file}`);
}

export function cmdLabel(target: string, newLabel: string | undefined, clear: boolean): void {
  const index = loadIndex();
  const profile = resolve(index, target);

  if (clear) {
    if (!profile.label) {
      console.log(dim(`${profile.email} has no label to clear`));
      return;
    }
    const updated = { ...profile, label: undefined };
    saveIndex(upsert(index, updated));
    console.log(`${green('cleared label')} for ${bold(profile.email)}`);
    return;
  }

  if (newLabel !== undefined && newLabel !== '') {
    const valid = validateLabel(newLabel, profile.email, index);
    const updated = { ...profile, label: valid };
    saveIndex(upsert(index, updated));
    console.log(`${green('labeled')} ${bold(profile.email)} as ${cyan(valid)}`);
    return;
  }

  if (profile.label) {
    console.log(`${bold(profile.email)} is labeled ${cyan(profile.label)}`);
  } else {
    console.log(`${bold(profile.email)} has no label`);
  }
}

/** Mark an account manual-only, or clear the mark. No credential changes. */
function cmdManual(target: string, off: boolean): void {
  const index = loadIndex();
  const profile = resolve(index, target);
  const name = profile.label ?? profile.email;
  const { manual: _, ...rest } = profile;
  saveIndex(upsert(index, off ? rest : { ...rest, manual: true }));
  console.log(
    off
      ? `${green('auto')} ${bold(name)}: use best, run best and the launch check may pick it again`
      : `${green('manual')} ${bold(name)}: only agyp use ${name} picks it; use best, run best and the launch check never do`,
  );
}

/** The last 20 account switches, with labels where the account is still saved. */
function cmdLog(json: boolean): void {
  const entries = readSwitchLog().slice(-20);
  if (json) {
    console.log(JSON.stringify(entries, null, 2));
    return;
  }
  if (entries.length === 0) {
    console.log(dim('no account switches recorded yet'));
    return;
  }
  const index = loadIndex();
  const name = (email: string | undefined) =>
    email ? (index.profiles.find((profile) => profile.email === email)?.label ?? email) : 'none';
  const stamp = new Intl.DateTimeFormat('en-GB', {
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  });
  for (const entry of entries) {
    const scores =
      entry.fromScore !== undefined || entry.toScore !== undefined
        ? dim(`  (${entry.fromScore ?? '?'}% -> ${entry.toScore ?? '?'}%)`)
        : '';
    console.log(`${stamp.format(Date.parse(entry.at))}  ${entry.trigger.padEnd(8)}  ${name(entry.from)} -> ${name(entry.to)}${scores}`);
  }
}

function cmdMin(value?: string): void {
  if (value === undefined) {
    const { minRemaining } = loadConfig();
    console.log(`min remaining: ${minRemaining}%`);
    console.log(dim(`  config: ${configPath()}`));
    return;
  }
  const minRemaining = parseMinRemaining(value);
  saveConfig({ ...loadConfig(), minRemaining });
  console.log(`min remaining set to ${minRemaining}%`);
}

function cmdDoctor(): void {
  const stop = spinner('running health checks');
  stop();
  const backend = keyring.backendAvailable();
  const line = (ok: boolean, text: string) => console.log(`${ok ? green('ok  ') : red('fail')} ${text}`);

  if (backend.ok) {
    line(true, `keyring: ${keyring.backendName()}`);
  } else {
    line(true, `storage: file storage fallback (${backend.detail})`);
  }

  const path = agy.agyPath();
  line(Boolean(path), `agy binary: ${path ?? 'not found on PATH'}`);

  const major = Number(process.versions.node.split('.')[0]);
  line(major >= 20, `node ${process.versions.node}${major >= 20 ? '' : ' (need >= 20.12, see package.json engines)'}`);

  try {
    const index = loadIndex();
    line(true, `vault: ${index.profiles.length} profile(s) at ${indexPath()}`);
    const orphans = index.profiles.filter((p) => !getSecret(p.email));
    if (orphans.length > 0) {
      line(false, `keyring entries missing for: ${orphans.map((o) => o.email).join(', ')}. Sign in again: agyp login --email <address>`);
    }
  } catch (err) {
    line(false, err instanceof Error ? err.message : String(err));
  }

  const { minRemaining } = loadConfig();
  line(true, `min remaining: ${minRemaining}% at ${configPath()}`);

  const isRunning = agy.agyRunning();
  line(!isRunning, isRunning ? 'agy is running: switching is blocked' : 'agy is not running');

  const staleSwitch = getSecret(SWITCH_BACKUP_ACCOUNT);
  line(!staleSwitch, staleSwitch ? 'stale quota-switch backup present; the next command restores it' : 'no stale quota-switch backup');

  const plaintext = plaintextSecretCount();
  if (backend.ok && plaintext > 0) {
    line(false, `${plaintext} saved credential(s) stored as plaintext files in ${secretsDir()} although the keyring works; they move into the keyring the next time agyp saves them`);
  }
  for (const liveFile of [agy.liveTokenFilePath(), agy.liveTokenFilePath(true)]) {
    if (!backend.ok || agy.forceFileStorage() || !existsSync(liveFile)) continue;
    line(false, `agy's credential also sits in a plaintext file: ${liveFile}. The next agyp switch removes it; agy itself reads the keyring`);
  }

  if (backend.ok) {
    console.log(dim(`  secrets stored under keyring service "${VAULT_SERVICE}"`));
  } else {
    console.log(dim(`  secrets stored in ${secretsDir()}`));
  }
}

// ---------------------------------------------------------------- entrypoint

export async function main(argv = process.argv.slice(2)): Promise<void> {
  const { command, positional, flags, options, passthrough } = parseArgs(argv);
  const primaryCommand = COMMAND_ALIASES[command] ?? command;

  if (flags.has('version') || command === '-v' || command === 'version') {
    let version = process.env.AGYP_VERSION;
    if (!version) {
      const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string };
      version = pkg.version;
    }
    console.log(`agyp ${version}`);
    return;
  }

  const renamed = renamedCommand(command, positional[0], flags);
  if (renamed) console.error(dim(`note: "${renamed.old}" is now "${renamed.now}" (the old name keeps working)`));

  if (flags.has('help') || command === 'help') {
    const topic = command === 'help' ? positional[0]?.toLowerCase() : command || undefined;
    const resolvedTopic = topic ? (HELP_TOPIC[topic] ?? COMMAND_ALIASES[topic] ?? topic) : undefined;
    if (resolvedTopic && COMMAND_HELP[resolvedTopic]) {
      console.log(COMMAND_HELP[resolvedTopic]);
    } else {
      console.log(HELP);
    }
    return;
  }

  const defaultBrowser = flags.has('default-browser');
  const retry = retryCommand(argv);
  const guard: Guard = { ignoreRunning: flags.has('ignore-running-agy'), forceUsed: flags.has('force'), retry };
  const json = flags.has('json');
  const refresh = flags.has('refresh');
  const label = options.get('label');
  const email = options.get('email');
  const target = positional[0];

  const locked = <T>(name: string, fn: () => Promise<T> | T) =>
    withLock(name, retry, () => {
      recoverPending();
      return fn();
    });
  // Read-only commands repair an interrupted swap only when no other agyp command owns it.
  const readOnly = <T>(fn: () => Promise<T> | T, recover = true) => {
    if (recover) recoverIfIdle();
    return fn();
  };

  // Plain `run` asks for the risk acknowledgement only when its launch check is about to switch.
  const switches =
    ['login', 'disable', 'refresh', 'use', 'auto', 'autorun'].includes(primaryCommand) ||
    (primaryCommand === 'run' && (Boolean(target) || flags.has('auto') || flags.has('best'))) ||
    (primaryCommand === 'usage' && (flags.has('all') || refresh || Boolean(target)));
  if (switches) await requireRiskAccepted();

  switch (primaryCommand) {
    case 'accept-risk':
      return cmdAcceptRisk(flags.has('yes'));
    case 'adopt':
      return locked('adopt', () => cmdAdopt(label, email));
    case 'login':
      return locked('login', () => cmdLogin(label, email, guard, defaultBrowser, passthrough));
    case 'list':
      return readOnly(() => cmdList(json));
    case 'enable':
    case 'disable':
      if (!target) throw new UsageError(`${primaryCommand}: which account? Name it: agyp ${primaryCommand} <account>  (see them: agyp list)`);
      return locked(primaryCommand, () => cmdAvailability(target, primaryCommand === 'disable', guard));
    case 'refresh':
      return locked('refresh', () => cmdRefresh(target, guard));
    case 'use':
      if (flags.has('auto') || flags.has('best') || target === 'auto' || target === 'best') {
        return locked('use best', () => cmdAutoUse(guard, refresh));
      }
      if (!target) {
        throw new UsageError('use: which account? Name it (agyp use <label>, see agyp list) or let agyp choose: agyp use best --refresh');
      }
      return locked('use', () => cmdUse(target, guard));
    case 'run':
      if (flags.has('auto') || flags.has('best') || target === 'auto' || target === 'best') {
        return cmdAutoRun(guard, refresh, defaultBrowser, passthrough, retry);
      }
      return cmdRun(target, guard, defaultBrowser, passthrough, retry);
    case 'auto':
      if (target === 'run') return cmdAutoRun(guard, refresh, defaultBrowser, passthrough, retry);
      return locked('use best', () => cmdAutoUse(guard, refresh));
    case 'autorun':
      return cmdAutoRun(guard, refresh, defaultBrowser, passthrough, retry);
    case 'usage':
      return locked('usage', () =>
        cmdUsage(flags.has('all') ? undefined : target, json, flags.has('models'), guard, refresh, flags.has('all')),
      );
    case 'update':
      return readOnly(() => cmdUpdate(flags.has('check'), guard));
    case 'status':
      return readOnly(() => cmdStatus(json));
    case 'label':
      if (!target) throw new UsageError('label: which account? Name it: agyp label <account> <new-label>  (see them: agyp list)');
      return locked('label', () => cmdLabel(target, positional[1], flags.has('clear')));
    case 'min':
      return readOnly(() => cmdMin(target));
    case 'log':
      return readOnly(() => cmdLog(json));
    case 'manual':
      if (!target) throw new UsageError('manual: which account? Name it: agyp manual <account> [--off]  (see them: agyp list)');
      return locked('manual', () => cmdManual(target, flags.has('off')));
    case 'backup':
      if (!target) throw new UsageError('backup: where to? Name a new file: agyp backup <file>');
      return locked('backup', () => cmdBackup(target));
    case 'restore':
      if (!target) throw new UsageError('restore: from which file? agyp restore <file>');
      return locked('restore', () => cmdRestore(target, flags.has('replace')));
    case 'remove':
      if (!target) throw new UsageError('remove: which account? Name it: agyp remove <account>  (see them: agyp list)');
      return locked('remove', () => cmdRemove(target, flags.has('yes')));
    case 'doctor':
      return readOnly(() => cmdDoctor(), false);
    case 'stats':
      return readOnly(() => cmdStats(json, flags.has('reset') || flags.has('clear')));
    case '':
      return readOnly(() => cmdOverview());
    default: {
      const bestMatch = findBestMatch(command, ALL_COMMAND_NAMES);
      const suggestion = formatSuggestion(command, bestMatch);
      throw new UsageError(`unknown command "${command}"${suggestion}. See the commands: agyp help`);
    }
  }
}

/** Repair an interrupted swap or login, unless another agyp command owns the backups right now. */
function recoverIfIdle(): void {
  const release = tryLock('crash recovery');
  if (!release) return;
  try {
    recoverPending();
  } finally {
    release();
  }
}

/** The command line to repeat after a refusal: same arguments, without `--force`. */
export function retryCommand(argv: string[]): string {
  const quote = (arg: string) => (/^[\w@%+=:,./-]+$/.test(arg) ? arg : `'${arg.replace(/'/g, `'"'"'`)}'`);
  return ['agyp', ...argv.filter((arg) => arg !== '--force').map(quote)].join(' ');
}

if (
  process.env.AGYP_BUNDLED === '1' ||
  (process.argv[1] && pathToFileURL(realpathSync(process.argv[1])).href === import.meta.url)
) main().catch((err: unknown) => {
  const message = err instanceof Error ? err.message : String(err);
  console.error(`${red('error')} ${message}`);
  if (process.env.DEBUG && err instanceof Error && err.stack) {
    console.error(dim(err.stack));
  }
  process.exit(err instanceof UserError ? err.exitCode : EXIT.error);
});
