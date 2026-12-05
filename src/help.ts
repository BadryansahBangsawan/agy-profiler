import { bold } from './render.js';

export const USE_VS_RUN = `${bold('USE vs RUN')}
  ${bold('use')} only swaps the credential and exits. agy is not started; the next time you
  start agy yourself (from any terminal or the Antigravity editor), it launches
  as that account, and stays there until you switch again. It refuses to run
  while agy is open, because a running agy rewrites the credential on token
  refresh and would undo the swap.

  ${bold('run')} swaps (only if you name a target) and then launches agy right there,
  attached to your terminal. Everything after ${bold('--')} is handed to agy untouched.
  When agy exits, any token it refreshed is written back to that profile. With no
  target it launches agy as whoever is already active.

  Rule of thumb: ${bold('use')} to change the default account, ${bold('run')} to start a session now.
`;

export const HELP = `${bold('agyp')}: profile manager for the Antigravity CLI

${bold('USAGE')}
  agyp <command> [target] [options]

  A ${bold('target')} is an email, a list number, a label, or an email prefix.

${bold('COMMANDS')}
  adopt [label] [--email <address>]  Save current agy login as profile (aliases: save, capture, claim)
  login [label] [--email <address>]  Add a new account profile (aliases: add, signin, auth)
  list                            List saved profiles and active one (aliases: ls, show, all)
  disable <target>                Disable a profile and switch if it is active
  enable <target>                 Make a disabled profile available for use again
  refresh [target]                Force a credential refresh through \`agy usage\`
  use <target>                    Make a profile agy's active account (aliases: switch, select, set)
  run [target] [-- args]          Switch profile and launch agy CLI (aliases: start, exec, launch)
  auto                            Keep the active profile while it has capacity (aliases: auto-use)
  autorun [-- args]               Auto-select a usable profile and launch agy (aliases: best, pick, auto-run)
  usage [target]                  Show quota through the official \`agy usage\` (aliases: quota, credits, limits)
  update [--check]                Update agy CLI and check model lineup (aliases: upgrade, sync-models)
  status                          Show active profile and sync status (aliases: info, st, whoami)
  label <target> [name]           Set, update, or clear profile label (aliases: rename, tag, alias)
  min [percent]                   Show or set the auto-switch reserve (default 5%)
  remove <target>                 Delete a profile (aliases: rm, delete, del, unlink)
  doctor                          Check system health and diagnostics (aliases: check, health)
  stats                           Cached quota statistics across profiles (aliases: plan, statistics, metrics)
  spinner [seconds]               Show interactive loading spinner demo (aliases: spin, loading)

${USE_VS_RUN}
${bold('OPTIONS')}
  --all               usage: check every saved profile live (slow; default is active 1m + others 5m cache)
  --refresh           usage/auto: bypass the quota cache (active 1m, others 5m)
  --auto, --best      use/run: automatically pick a usable account
  --check             update: only report model changes, do not update agy
  --json              usage/list/status/stats: machine-readable output
  --label             adopt/login: a short name you can use as a target
  --email             adopt/login: the account address (needed when agy does not expose it)
  --clear             label: remove a profile's label
  --force             use/run/login/usage: proceed even if agy appears to be running
  -d, --default-browser login/run: sign in in your normal browser instead of a
                      Chrome guest window (aliases: --browser, --system-browser, --no-guest)
  -h, --help          This text, or \`agyp help <command>\` for command-specific help

${bold('EXAMPLES')}
  agyp adopt --label personal --email you@gmail.com   # save the current agy login
  agyp login --label work --email work@gmail.com      # add a second account
  agyp login pa --email pa@gmail.com                  # label and email together
  agyp label 1 hello               # label profile #1 as "hello"
  agyp label work personal         # rename label "work" to "personal"
  agyp label personal --clear      # remove label from personal profile
  agyp usage                       # active profile live, others from cache
  agyp usage --all                 # check every profile live (slow)
  agyp usage work                  # check one profile live
  agyp best                        # keep the active account if it still has quota
  agyp use best                    # switch only when the active account is exhausted
  agyp run best                    # auto-pick and launch agy immediately
  agyp run work                    # launch agy using work profile
  agyp spinner 6                   # run spinner for 6 seconds
`;

export const COMMAND_HELP: Record<string, string> = {
  disable: `agyp disable <target> [--force]
  Keeps the account saved and excluded from selection. Usage can still check it
  from a cached snapshot or when named explicitly.
  When disabling the active account, switches to the best remaining enabled account
  in the same label group (any profile when the label has no numeric suffix) that is
  above the auto-switch reserve. If none qualifies, the disable is refused and the
  account stays enabled. The switch must succeed for the change to take effect.`,
  enable: `agyp enable <target>
  Makes the saved account available to use, run, best, and stats again.`,
  refresh: `agyp refresh [target] [--force]
  Runs the official 'agy usage' command for the target so agy refreshes its
  credential if needed, then saves the rotated token. Defaults to the active
  account. An explicitly named disabled account is installed temporarily and
  swapped back. Close a running agy first.`,
  adopt: `${bold('agyp adopt')} - Save current agy sign-in as a profile

${bold('USAGE')}
  agyp adopt [label] [--email <address>]
  agyp <label> adopt

${bold('DESCRIPTION')}
  Captures the credential currently used by agy and saves it into the vault as a profile.
  agy does not expose the account address to third-party tools, so pass --email
  the first time (or answer the prompt in an interactive terminal).
  If a label is provided (either positionally or via --label), the short name can be used as a target in other agyp commands.

${bold('OPTIONS')}
  --label <name>    Set a friendly label for the captured profile.
  --email <address> Account address to store with the credential.
`,

  login: `${bold('agyp login')} - Add a new account profile

${bold('USAGE')}
  agyp login [label] [--email <address>] [--force] [-d] [--default-browser] [-- <agy args>]
  agyp <label> login [--email <address>] [--force] [-d] [--default-browser] [-- <agy args>]

${bold('DESCRIPTION')}
  Clears agy's live credential, launches agy so you can sign in to a new account,
  and captures the result as a new saved profile.
  A friendly label can be passed directly as a positional argument (e.g. 'agyp login pa' or 'agyp pa login') or via --label.
  Pass --email with the account address; without it, agyp prompts in an interactive terminal.

  By default, sign-in opens in an isolated Chrome guest window to avoid interference
  with your default browser profile.

${bold('OPTIONS')}
  --label <name>        Set a friendly label for the new profile.
  --email <address>     Account address to store with the new credential.
  --force               Proceed even if agy appears to be currently running.
  -d, --default-browser Open sign-in in your default system browser instead of Chrome guest window
                        (aliases: --browser, --system-browser, --no-guest).
`,

  list: `${bold('agyp list')} - List all saved profiles

${bold('USAGE')}
  agyp list [--json]
  agyp ls [--json]

${bold('DESCRIPTION')}
  Displays all saved profiles in the vault, indicating which profile agy is currently using,
  along with labels and last-used dates.

${bold('OPTIONS')}
  --json    Output machine-readable JSON format.
`,

  use: `${bold('agyp use')} - Switch agy's active account profile

${bold('USAGE')}
  agyp use <target> [--force]
  agyp use best [--force]
  agyp switch <target> [--force]

${bold('DESCRIPTION')}
  Swaps agy's live credential with the credential of the specified target profile.
  Target can be an email, 1-based list index, label, email prefix, or 'best' to auto-select.

${USE_VS_RUN}`,

  run: `${bold('agyp run')} - Switch profile and launch agy CLI

${bold('USAGE')}
  agyp run [target] [--force] [-d] [--default-browser] [-- <agy args>]
  agyp run best [--force] [-d] [--default-browser] [-- <agy args>]
  agyp start [target] [--force] [-d] [--default-browser] [-- <agy args>]

${bold('DESCRIPTION')}
  Switches to the target profile (if specified) and launches agy right in your terminal.
  Everything after '--' is passed directly to agy.

${USE_VS_RUN}`,

  auto: `${bold('agyp auto')} - Stay on the active profile while it has quota

${bold('USAGE')}
  agyp auto [--refresh] [--force]
  agyp use best [--refresh] [--force]
  agyp use --auto [--refresh] [--force]

${bold('DESCRIPTION')}
  Reads the active profile first through 'agy usage'. While its lowest live
  bucket stays above the global reserve (default 5%, see 'agyp min'), it stays there.
  It only checks and switches to another enabled profile when the active one falls
  to the reserve or below. Selection stays inside the
  active profile's label group: a label like 'TRIAL-1' or 'PRO-4' groups accounts by
  the text before the final number, so an exhausted TRIAL account never switches to
  a PRO account. Labels without a numeric suffix select from every profile.
  If no profile in that group is above the reserve, it stays on the active account
  and exits without switching.
  The active account's cache is valid for one minute; other accounts use five minutes.
  --refresh forces a live check.
`,

  autorun: `${bold('agyp autorun')} - Auto-select a usable profile and launch agy

${bold('USAGE')}
  agyp best [--refresh] [--force] [-d] [--default-browser] [-- <agy args>]
  agyp autorun [--refresh] [--force] [-d] [--default-browser] [-- <agy args>]
  agyp run best [--refresh] [--force] [-d] [--default-browser] [-- <agy args>]
  agyp best run [--refresh] [--force] [-d] [--default-browser] [-- <agy args>]
  agyp auto-run [--refresh] [--force] [-d] [--default-browser] [-- <agy args>]
  agyp run --auto [--refresh] [--force] [-d] [--default-browser] [-- <agy args>]

${bold('DESCRIPTION')}
  Keeps the active profile while its lowest bucket stays above the global reserve
  (default 5%, see 'agyp min'), otherwise checks the remaining enabled profiles in
  the same label group and installs the one with the most capacity above the reserve.
  If none is above the reserve, it prints the earliest reset and exits without
  launching agy. A label like 'TRIAL-1' or 'PRO-4' groups accounts by the text
  before the final number, so TRIAL accounts never switch to PRO accounts. Labels
  without a numeric suffix select from every profile. Then immediately launches
  the agy CLI attached to your terminal.
`,

  usage: `${bold('agyp usage')} - View quota through the official agy command

${bold('USAGE')}
  agyp usage [target] [--all] [--refresh] [--json]
  agyp quota [target] [--all] [--refresh] [--json]

${bold('DESCRIPTION')}
  Runs the unmodified 'agy usage --json' command instead of calling Google
  endpoints. By default the active profile uses a one-minute cache and other
  profiles use five minutes. Naming a target checks it live; --all checks every
  profile live (slow, because each inactive profile is installed and swapped
  back); --refresh bypasses the cache.
  --all temporarily rotates the live credential through each profile; run it
  sparingly if you care about anti-abuse signals.

${bold('OPTIONS')}
  --all      Check every saved profile live.
  --refresh  Bypass the quota cache.
  --json     Output machine-readable JSON snapshots.
`,

  update: `${bold('agyp update')} - Update agy CLI and check model lineup changes

${bold('USAGE')}
  agyp update [--check] [--force]

${bold('DESCRIPTION')}
  Updates the agy CLI binary and checks if the available model lineup has changed.

${bold('OPTIONS')}
  --check    Only check for model lineup changes without updating agy.
  --force    Proceed even if agy is currently running.
`,

  status: `${bold('agyp status')} - Show active profile and sync status

${bold('USAGE')}
  agyp status [--json]

${bold('DESCRIPTION')}
  Displays the signed-in account in agy, access token expiration, vault index path,
  and whether agy's live credential matches a saved profile.

${bold('OPTIONS')}
  --json    Output machine-readable JSON status format.
`,

  label: `${bold('agyp label')} - Set, rename, or clear a profile's label

${bold('USAGE')}
  agyp label <target> [new-label] [--clear]
  agyp rename <target> <new-label>

${bold('DESCRIPTION')}
  Sets, updates, or removes the friendly label for a profile (e.g. \`agyp label 1 hello\` labels account #1 as "hello").
  Target can be an email, 1-based list index, existing label, or email prefix.
  Note: labels cannot be numbers only (e.g. "123" is forbidden because digits resolve to list numbers).

${bold('OPTIONS')}
  --clear    Remove the label from the specified profile.
`,

  remove: `${bold('agyp remove')} - Delete a profile and its stored credentials

${bold('USAGE')}
  agyp remove <target>
  agyp rm <target>

${bold('DESCRIPTION')}
  Deletes a profile from the vault index and removes its credentials from the system keyring.
`,

  min: `${bold('agyp min')} - Show or set the auto-switch reserve

${bold('USAGE')}
  agyp min
  agyp min 5
  agyp min 10%

${bold('DESCRIPTION')}
  A profile is usable for auto-switch only while its lowest live quota bucket
  (weekly or five hour) stays above this percentage. The active account is kept
  while it is above the reserve; otherwise agyp switches to the best candidate in
  the same label group that is also above it. If no candidate qualifies, auto-switch
  stays put and autorun exits without launching agy.

  The default is 5%. Use 0 to use accounts until they are fully exhausted; when
  every account is at 0, auto-switch stops instead of picking one. The value is
  stored in ~/.agy-profiler/config.json.
`,

  doctor: `${bold('agyp doctor')} - Check system health and backend diagnostics

${bold('USAGE')}
  agyp doctor

${bold('DESCRIPTION')}
  Verifies OS keyring backend accessibility, agy binary presence on PATH,
  Node.js version requirements, vault index integrity, and process state.
`,

  stats: `${bold('agyp stats')} - View cached quota statistics

${bold('USAGE')}
  agyp stats [--json] [--reset]
  agyp plan [--json] [--reset]
  agyp statistics [--json] [--reset]

${bold('DESCRIPTION')}
  Displays cached quota statistics across enabled accounts: quota pools, average
  remaining capacity, exhausted buckets, and the recommended account. The
  recommendation only considers accounts above the 'agyp min' reserve. Run
  'agyp usage' first to refresh the cache. The official 'agy usage' output
  does not include plan names or prompt-credit totals.

${bold('OPTIONS')}
  --json     Output machine-readable JSON stats format.
  --reset    Clear cached usage statistics.
`,

  spinner: `${bold('agyp spinner')} - Show interactive loading spinner demo

${bold('USAGE')}
  agyp spinner [seconds]
  agyp spin [seconds]

${bold('DESCRIPTION')}
  Runs an interactive terminal spinner for the specified duration (default: 10s),
  switching between random status messages every 3 seconds.
`,
};
