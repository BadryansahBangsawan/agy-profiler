import { cachePhrase, DEFAULT_MIN_REMAINING } from './config.js';
import { bold } from './render.js';

const RUNNING_AGY = `A running agy writes its own credential back, so switching commands refuse while it
  runs and list its processes. Close every agy window and pane first (conversations are kept:
  agy --conversation <id>). If agyp is wrong and agy is really closed: --ignore-running-agy.`;

export const HELP = `${bold('agyp')}: switch the Antigravity CLI (agy) between your saved accounts

${bold('EVERYDAY')}
  agyp                          Who is active, every account's quota, the next command to run
  agyp use best --refresh       agy ran out of quota: switch to the best account in the same
                                group (PRO stays PRO). Close agy first, then start agy as usual
  agyp run best --refresh       The same, then start agy right here (outside Herdr)
  agyp use <account>            Pick an account by hand; ignores group and reserve
  agyp usage                    Live quota of the active account (--all: every account, slow)
  agyp doctor                   Health check: keyring, agy, saved accounts, is agy running

${bold('ACCOUNTS')}
  agyp adopt <label> --email <address>   Save the account agy is signed in to now
  agyp login <label> --email <address>   Sign in to another account and save it
  agyp list                              Saved accounts (● = active)
  agyp label <account> <new-label>       Rename; labels like PRO-1, TRIAL-2 form groups
  agyp disable|enable <account>          Keep an account out of auto-switch, or back in
  agyp manual <account> [--off]          Manual-only: auto-switch never picks it (TRIAL-1)
  agyp remove <account>                  Delete a saved account and its credential
  agyp backup <file> / restore <file>    Passphrase-encrypted copy of every saved account

${bold('LESS OFTEN')}
  agyp min [percent]       Reserve every account keeps before auto-switch leaves it (default ${DEFAULT_MIN_REMAINING}%)
  agyp stats               Cached quota summary and recommended account
  agyp status              Active account and token state
  agyp run [account]       Start agy (plain run: asks once [y/N] to switch at the reserve)
  agyp log [--json]        The last 20 account switches
  agyp refresh [account]   Let agy refresh an account's token (through agy usage)
  agyp update              Update agy and report model changes
  agyp accept-risk         Read the terms risk of switching; asked once before the first switch

  <account> is a label, a list number, an email or the start of one.
  Quota cache: ${cachePhrase()}; --refresh skips it. --json works on
  list, status, usage and stats. agyp help <command> explains one command.
  Old names (best, auto, switch, quota, ...) still work and print their new name.

${bold('EXIT CODES')}
  0 ok · 1 error · 2 bad command or account name · 3 no account above the reserve
  4 agy is running · 5 credential problem · 6 another agyp command is busy
  run: agy's own exit code once agy has started
`;

const AUTO_SWITCH = `Auto-switch keeps the active account while its lowest quota bucket is above the
  reserve (${DEFAULT_MIN_REMAINING}% by default, see agyp min). Otherwise it picks the account with the most left
  inside the active account's group: a label like PRO-1 or TRIAL-2 groups by the text
  before the final number, case-insensitive; labels without a number pick from all.
  If no account in the group is above the reserve it stays put, prints the earliest
  reset, and exits 3. Quota cache: ${cachePhrase()}; --refresh reads it live.
  A decision made on cached quota says so and how old it was.`;

export const COMMAND_HELP: Record<string, string> = {
  use: `${bold('agyp use')} - Make an account agy's active account (agy is not started)

  agyp use best [--refresh]      Switch only if the active account is at the reserve
  agyp use <account>             Pick by hand: any group, ignores the reserve

  The next agy you start (any terminal or pane) runs as that account and stays there
  until you switch again. Nothing switches in the background.

  ${AUTO_SWITCH}

  ${RUNNING_AGY}`,

  run: `${bold('agyp run')} - Switch, then start agy attached to this terminal

  agyp run best [--refresh] [-- <agy args>]   Auto-pick as in "agyp use best", then start agy
  agyp run <account> [-- <agy args>]          Start agy as that account
  agyp run [-- <agy args>]                    Start agy on the active account, with the launch check

  Launch check (plain run, interactive agy in a terminal; alias agy='agyp run --'): when the
  active account is at or below the reserve, agyp asks once [y/N] to switch to the account with
  the most quota left in the same group (from cached quota; it never checks other accounts live).
  No, no candidate, another agy or the Antigravity app running, "useG1Credits" on, a frozen
  auto-switch, a manual-only active account, or the cap (accounts in the group - 1 automatic
  switches per 5 hours): agy starts on the current account and agyp prints the earliest reset.
  Print mode (-p), --help, --version and agy subcommands start agy untouched. Nothing switches
  in the background or mid-session.

  Everything after -- goes to agy unchanged. When agy exits, the token it used is saved
  back to the account that owns it, and agyp exits with agy's exit code. run best does not
  start agy when no account is above the reserve (exit 3). Sign-in pages open in a Chrome guest
  window; -d / --default-browser uses your normal browser.

  ${AUTO_SWITCH}

  ${RUNNING_AGY}`,

  usage: `${bold('agyp usage')} - Quota through the official "agy usage --json"

  agyp usage [account] [--all] [--refresh] [--json] [--models]

  Default: the active account live, the others from the cache. Quota cache:
  ${cachePhrase()}. Naming an account checks it live. --all checks every account live by installing each
  one briefly and putting the active one back (slow; it rotates the credential, so it runs
  at most once per 30 min; --refresh without an account does the same). While agy runs,
  usage shows cached data only.`,

  adopt: `${bold('agyp adopt')} - Save the account agy is signed in to now

  agyp adopt <label> --email <address>

  agy does not tell other tools the account address, so pass --email (or answer the
  prompt in a terminal). The label is how you name the account later (PRO-1, TRIAL-2).`,

  login: `${bold('agyp login')} - Sign in to another account and save it

  agyp login <label> --email <address> [-d] [-- <agy args>]

  Starts agy with no credential; sign in, then exit agy to finish. Your previous account
  is put back if anything fails. Sign-in opens in a Chrome guest window; -d uses your
  normal browser. Refuses while agy runs, or while agy holds an account agyp has not
  saved (save that first with agyp adopt).`,

  list: `${bold('agyp list')} - Saved accounts, ● marks the active one

  agyp list [--json]`,

  label: `${bold('agyp label')} - Show, set or clear an account's label

  agyp label <account>              Show it
  agyp label <account> <new-label>  Set or rename (also: agyp rename)
  agyp label <account> --clear      Remove it

  Labels are 1-32 letters, digits, ".", "_" or "-", not only digits, not a command name.
  PRO-1, PRO-2 ... form the group PRO for auto-switch.`,

  disable: `${bold('agyp disable')} - Keep an account saved but out of auto-switch

  agyp disable <account>

  Disabling the active account switches to the best account above the reserve in the
  same group first; if there is none, nothing changes. agyp enable <account> undoes it.`,

  enable: `${bold('agyp enable')} - Let a disabled account be used again

  agyp enable <account>`,

  remove: `${bold('agyp remove')} - Delete a saved account and its stored credential

  agyp remove <account> [--yes]

  Asks before deleting, because it cannot be undone (keep a copy: agyp backup). --yes
  skips the question and is required outside a terminal. Removing the active account
  leaves agy signed in to it until you switch.`,

  backup: `${bold('agyp backup')} - Save every account and its credential to an encrypted file

  agyp backup <file>

  Asks for a passphrase (12+ characters, typed twice, never echoed) and writes a new
  owner-only file; it never overwrites one. scrypt + AES-256-GCM encrypt everything,
  emails included. Without the passphrase the file cannot be opened. Keep it off
  shared disks; a backup holds working refresh tokens.`,

  restore: `${bold('agyp restore')} - Put accounts from a backup back

  agyp restore <file> [--replace]

  Adds the accounts that are missing and refreshes those saved with the same credential.
  An account saved now with a different credential is kept unless --replace is given.
  The account agy uses now is never changed.`,

  min: `${bold('agyp min')} - Show or set the auto-switch reserve

  agyp min          Show it
  agyp min 10       Set it (0-100, "10%" works too)

  An account is usable for auto-switch only while its lowest quota bucket is above this
  percentage. 0 uses accounts until they are empty. Stored in ~/.agy-profiler/config.json.`,

  stats: `${bold('agyp stats')} - Cached quota summary across enabled accounts

  agyp stats [--json] [--reset]

  Averages per quota pool and the recommended account (above the reserve), with the
  age of the data behind it. Refresh the data with agyp usage. --reset clears the cache.`,

  status: `${bold('agyp status')} - Active account and token state

  agyp status [--json]

  The --json shape is stable: signedIn, activeProfile, unknownFingerprint,
  accessTokenExpiry, profiles.`,

  doctor: `${bold('agyp doctor')} - Health check

  agyp doctor

  Keyring backend, agy on PATH, node version, saved accounts and their keyring entries,
  the reserve, running agy processes, and any interrupted switch waiting to be restored.`,

  refresh: `${bold('agyp refresh')} - Let agy refresh an account's token

  agyp refresh [account]

  Runs "agy usage" for the account (installing it briefly if it is not active) so agy
  refreshes its token, then saves it. ${RUNNING_AGY}`,

  manual: `${bold('agyp manual')} - Mark an account manual-only, or clear the mark

  agyp manual <account>         use best, run best, disable and the launch check never pick it
  agyp manual <account> --off   Let auto-switch pick it again

  agyp use <account> still picks it. agyp list shows [manual]. No credential changes.`,

  log: `${bold('agyp log')} - The last 20 account switches

  agyp log [--json]

  Every real change of the active account (use, use best, run, run best, disable, login,
  launch) is one line in ~/.agy-profiler/switch_log.jsonl: time, from, to, trigger, quota.
  Quota checks that install an account briefly are not switches. Nothing is sent anywhere.`,

  update: `${bold('agyp update')} - Update agy and report model lineup changes

  agyp update [--check]

  --check only compares the model lineup. Refuses while agy runs.`,
};

/** Help topic for a command typed under an old name. */
export const HELP_TOPIC: Record<string, string> = {
  best: 'run',
  pick: 'run',
  autorun: 'run',
  'auto-run': 'run',
  'run-auto': 'run',
  auto: 'use',
  'auto-use': 'use',
};
