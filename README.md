# agyp: Multi-Account Profile Manager for the Antigravity CLI

`agyp` provides multi-account profile management and quota inspection for the Google Antigravity (`agy`) command-line interface. `agy` keeps one active credential at a time; `agyp` stores profiles in the OS keyring, swaps them when you ask, and reads quota through the unmodified `agy usage --json` command. Inactive profiles are installed temporarily for a quota check and restored immediately.

Supported platforms: Windows, Linux, and macOS. Zero external runtime dependencies.

```
$ agyp
active  PRO-1  pro1@example.com

  ACCOUNT  EMAIL               LOWEST  CHECKED
● PRO-1    pro1@example.com        3%  3m ago  resets in 3h 6m (Tue 8 Dec at 20:46 GMT+9)
○ PRO-2    pro2@example.com       50%  3m ago
○ TRIAL-1  trial1@example.com      0%  3m ago  resets in 3h 6m (Tue 8 Dec at 20:45 GMT+9)

reserve 5% · agy is not running · quota from cache; live: agyp usage

next: PRO-1 is out of quota. Run: agyp use best --refresh

$ agyp usage PRO-2
pro2@example.com
  Gemini Models
    Weekly Limit Remaining           ██████████████░░░░░░   74%  resets in 6d 18h
    Five Hour Limit Remaining        ███████████████████░   96%  resets in 4h 3m
  Claude and GPT models
    Weekly Limit Remaining           ██████████░░░░░░░░░░   50%  resets in 6d 18h
    Five Hour Limit Remaining        ████████████████████  100%
```

## Key Capabilities

- **Instant Switching**: Switch active credentials in the OS keyring without modifying local configuration files or directories.
- **Official Quota Inspection**: Read quota with `agy usage --json`; no Antigravity OAuth token is sent to Google by `agyp`. Quota cache: the active account 1 min, others 30 min, and `--all` checks every profile by temporarily installing it (at most once per 30 min).
- **One Overview**: `agyp` with no arguments shows the active account, every account's lowest quota, whether `agy` is running, and the one command that fits next.
- **Sticky Auto-Switch**: `agyp use best` keeps the active account while its lowest quota bucket across all groups stays above the global reserve (`agyp min`, 5% by default). It only checks and switches to another account when the active one falls to the reserve or below, and stays inside the active profile's label group: `TRIAL-1` only moves to other `TRIAL-*` accounts, `PRO-1` only to other `PRO-*` accounts. Labels without a trailing number select from every profile. When no profile in the group is above the reserve, it stays put, prints the earliest reset, and exits with code 3; `agyp run best` then does not launch `agy`.
- **Launch Check**: with `alias agy='agyp run --'`, opening `agy` on an account at or below the reserve asks once `[y/N]` to move to the account with the most quota left in the same group, then starts `agy`. It uses cached quota only, never switches in the background, and has a cap. See [Auto-switch at launch](#auto-switch-at-launch).
- **Isolated Authentication**: Launch new logins in dedicated Chrome guest windows to prevent session collision with your system browser.
- **Credential Integrity**: Fingerprints match credentials to profiles without calling Google identity services; refreshed tokens are written back on session exit.
- **Process Safety**: Switching commands refuse while `agy` is running and list its processes; one vault lock lets only one switching command run at a time; an interrupted quota check (Ctrl+C, a crash) puts the original account back.
- **Model Drift Detection**: Track dynamic model catalog changes and notify you when models are added, renamed, or retired.
- **Encrypted Backup**: `agyp backup <file>` and `agyp restore <file>` keep a passphrase-encrypted copy of every saved account for a new Mac or a wiped keyring.

> **Terms notice:** Google's Antigravity terms prohibit using Antigravity OAuth credentials directly in third-party tools (section 6(a)) and prohibit sharing/pooling entitlements (6(c)). `agyp` no longer calls Google APIs directly; it runs the unmodified `agy` CLI. Automated account switching is still a ToS/anti-abuse risk, and the first switching command asks you to accept it once. See [Terms and risk](#terms-and-risk).

## Installation

### Prerequisites

- Node.js 20 (>=20.12) or higher
- The `agy` CLI installed and available on your system `PATH`

### Build and Install

```bash
git clone https://github.com/BadryansahBangsawan/agy-profiler.git
cd agy-profiler
npm install
npm run build
npm link
```

### Linux Keyring Configuration

On Linux with a graphical session, `agyp` integrates with standard Secret Service daemons (`gnome-keyring` or `kwallet`):

```bash
# Debian / Ubuntu
sudo apt install libsecret-tools

# Fedora / RHEL
sudo dnf install libsecret
```

On headless Linux environments, containers, or SSH sessions without D-Bus Secret Service, `agyp` falls back to secure file-based storage with `0600` permissions in `~/.agy-profiler/secrets/` and agy's own token file in `~/.gemini/antigravity-cli/`. Run `agyp doctor` to check the active storage backend.

### macOS Keychain

macOS uses the built-in Keychain through the `security` command; no extra package is needed. `agyp` reads and writes the same generic-password entries as `agy` (`-s gemini`, `-a antigravity` or `-a antigravity-unified`) and stores saved profiles under service `agy-profiler`. Chrome guest mode resolves `/Applications/Google Chrome.app/Contents/MacOS/Google Chrome` and shims `open`; if Chrome is missing, sign-in falls back to the default browser.

### macOS standalone binaries

Release builds publish standalone CLI binaries for both Mac architectures:

- Apple Silicon: `agyp-darwin-arm64`
- Intel: `agyp-darwin-x64`

Download them from [Releases](https://github.com/BadryansahBangsawan/agy-profiler/releases/latest), verify them, then `chmod +x` and put the binary on your `PATH`. These binaries bundle their own runtime and do not need Node.js.

From v0.7.0 each binary carries a signed build-provenance attestation that proves it was built by this repository's release workflow from the tagged commit. Verify it with the GitHub CLI before you run it; the `.sha256` file only detects a damaged download, because it comes from the same place as the binary:

```bash
gh attestation verify agyp-darwin-arm64 -R BadryansahBangsawan/agy-profiler
shasum -a 256 -c agyp-darwin-arm64.sha256
```

They are ad-hoc signed, not notarized. If Gatekeeper blocks one after you have verified it:

```bash
xattr -d com.apple.quarantine ./agyp-darwin-arm64
```

The npm package remains the source install and works on macOS, Linux, and Windows. Contributors can build the macOS binaries with `npm run build:macos` (requires Bun).

## Quick Start

```bash
# Save the account agy is signed in to now (agy does not expose the address)
agyp adopt PRO-1 --email you@example.com

# Add another account (sign-in opens in a Chrome guest window)
agyp login PRO-2 --email you.two@example.com

# Who is active, every account's quota, and the next command to run
agyp
```

`agyp help` lists every command by task; `agyp help <command>` explains one.

## Daily flows

| Situation | Command |
| --- | --- |
| See who is active and how much quota everyone has | `agyp` |
| Open `agy` and let agyp offer a switch when the account is at the reserve | `alias agy='agyp run --'` once in `~/.zshrc`, then open `agy` as usual and answer the `[y/N]` question |
| `agy` ran out of quota (agy started by you or a pane, e.g. Herdr) | close `agy`, then `agyp use best --refresh`, then start `agy` again |
| `agy` ran out of quota and you want `agy` started here | `agyp run best --refresh` |
| Pick an account by hand (any group, ignores the reserve) | `agyp use <account>` |
| Live quota of the active account | `agyp usage` |
| Save the account agy uses now / add another account | `agyp adopt <label> --email <address>` / `agyp login <label> --email <address>` |
| Check health | `agyp doctor` |

`<account>` is a label, a list number, an email, or the start of an email. Every refusal and error ends with the command to run next.

## Auto-switch reserve

`agyp min` sets one global reserve, 5% by default. An account's score is its **lowest live bucket across every quota group** (five-hour and weekly, Gemini and Claude/GPT). A single bucket at or below the reserve makes the account unusable for automatic switching, even if another group still has capacity.

Auto-switch keeps the active account while its score stays above the reserve. Otherwise it checks the other enabled profiles **in the same label group** and switches to the one with the highest score that is also above the reserve. Labels ending in `-<number>` form a group (`TRIAL-1` → `TRIAL`, `PRO-4` → `PRO`); a label without that suffix selects from every profile.

Auto-switch is evaluated only when you run `agyp use best` or `agyp run best`. It is not a background monitor and does not switch during a running `agy` session: `agy` must be closed first. The active account uses a one-minute cache and other accounts 30 minutes; `--refresh` forces a live check. A decision made on cached quota says so and how old the data was.

When no profile in the group qualifies, `agyp use best` keeps the current credential, prints the earliest reset in local time, and exits with code 3. `agyp run best` does the same without launching `agy`, so the last reserve is never spent automatically. A manual `agyp use <account>` still switches to any saved account regardless of group or quota.

### When the quota runs out

1. Run `agyp`. Its last line names the next command.
2. Close every `agy` process, including panes in a terminal multiplexer. Conversations are kept: reopen one with `agy --conversation <id>`.
3. Run `agyp use best --refresh`, then start `agy` again. Outside a multiplexer, `agyp run best --refresh` switches and starts `agy` in one step.
4. If it exits with code 3, every account in the group is at or below the reserve. Wait for the earliest reset it prints, or pick another group by hand with `agyp use <account>` (for example `agyp use TRIAL-1`).

## Backup, restore, and a leaked token

```bash
agyp backup ~/agyp-backup.json        # asks for a passphrase twice (12+ characters)
agyp restore ~/agyp-backup.json       # adds the saved accounts back to the keyring
```

The backup holds every saved account and its credential, encrypted with your passphrase (scrypt and AES-256-GCM); it refuses to overwrite an existing file. `restore` never touches the account `agy` is using, skips a credential another saved account already holds, and keeps a different credential already saved for the same email unless you add `--replace`. Tokens in an old backup stop working once you revoke them or an account sits unused for six months, so make a new backup after a re-login.

If a token leaks, revoke Antigravity's access at [myaccount.google.com/connections](https://myaccount.google.com/connections) for that account (changing the password is not enough), then `agyp remove <account> --yes` and `agyp login <label> --email <address>`. Details: [SECURITY.md](SECURITY.md#if-a-token-leaks).

## Auto-switch at launch

Add the alias once (zsh or bash):

```bash
alias agy='agyp run --'
```

Every interactive `agy` then goes through plain `agyp run`. When the active account's lowest quota bucket is above the reserve, `agy` starts and nothing is printed. At or below it, agyp asks once:

```text
PRO-3 is at 4% (resets in 2h 5m (Tue 8 Dec, 23:12 GMT+9)). Switch to PRO-1 (62% or more, data 3h 0m old)? [y/N]
```

`y` switches exactly like `agyp use PRO-1` and starts `agy`; anything else, Ctrl-D included, starts `agy` on the current account and prints the earliest reset and the official options (AI credits overages, a plan upgrade).

- **Quota.** The active account is read from the one-minute cache, or with one live `agy usage` of the active account. Other accounts are never checked live here: an inactive account only gains quota, so its cached value is a lower bound, and a bucket whose reset time has passed counts as refilled. An account that was used after its last snapshot counts as having no data and is offered only as a last resort.
- **No switch when** another `agy` or the Antigravity app runs, `"useG1Credits": true` is set in agy's `settings.json` (credits cover the overflow), automatic switching is frozen, the active account is manual-only, or the cap is reached: the eligible accounts in the group minus one automatic switches per five hours (two for three PRO accounts).
- **Manual-only accounts.** `agyp manual TRIAL-1` keeps an account out of every automatic pick (`use best`, `run best`, `disable`'s replacement, the launch check, the stats recommendation). `agyp use TRIAL-1` still works; `agyp list` shows `[manual]`; `agyp manual TRIAL-1 --off` undoes it. Free trial accounts belong here.
- **Freeze.** If a failed `agy usage` reports a ToS violation or a suspension, agyp freezes every automatic pick and prints the account and the appeal path once. Check the account, then `agyp accept-risk` resumes.
- **Log.** Every real change of the active account, manual or automatic, is one line in `~/.agy-profiler/switch_log.jsonl`; `agyp log` shows the last 20.
- Print mode (`-p`), `--help`, `--version`, agy subcommands and non-interactive runs start `agy` untouched. If the switch fails after `y` (busy vault, missing credential), `agy` still starts on the current account.

The risk acknowledgement is asked at the first switch, not at launch. The research behind these rules is summarised in [docs/security/threat-model.md](docs/security/threat-model.md#tos-risk-by-behaviour).

## Command Workflows: `use` vs `run`

- **`agyp use <account|best>`**: Updates the active credential in the OS keyring and exits. `agy` is not launched. The next `agy` you start (any terminal, pane or editor) uses this account until you switch again.
- **`agyp run [account|best] [-- args]`**: Switches (if an account or `best` is given) and starts `agy` attached to this terminal. Arguments after `--` go to `agy` unchanged. When `agy` exits, its refreshed token is saved back to the account that owns it and `agyp` exits with `agy`'s exit code (128 + signal number if `agy` was killed).

## Command Reference

| Command | Description |
| --- | --- |
| `agyp` | Overview: active account, every account's cached quota, whether `agy` runs, and the next command |
| `agyp use best [--refresh]` | Keep the active account while it is above the reserve, otherwise switch within its label group; exit 3 when none qualifies |
| `agyp use <account>` | Make a saved account active; ignores group and reserve |
| `agyp run best [--refresh] [-- args]` | `use best`, then start `agy`; `agy` is not started when none qualifies |
| `agyp run [-- args]` | Start `agy` on the active account with the launch check, and save its token back on exit |
| `agyp run <account> [-- args]` | Start `agy` as that account and save its token back on exit |
| `agyp usage [account] [--all] [--refresh]` | Quota through `agy usage --json`; default: active live (1 min cache), others cached. A live check of every account runs at most once per 30 min |
| `agyp doctor` | Health checks: keyring, `agy` on `PATH`, saved accounts, running `agy`, interrupted switch |
| `agyp adopt <label> --email <address>` | Save the account `agy` is signed in to now |
| `agyp login <label> --email <address> [-d]` | Start `agy` without a credential, sign in, and save the result |
| `agyp list [--json]` | Saved accounts, `●` marks the active one, `[manual]` the manual-only ones |
| `agyp label <account> [new-label \| --clear]` | Show, set, or clear a label |
| `agyp disable <account>` / `agyp enable <account>` | Keep an account out of auto-switch and stats, or back in. Disabling the active account switches to the best enabled one above the reserve first; refused when none qualifies |
| `agyp manual <account> [--off]` | Mark an account manual-only (never picked automatically), or clear the mark |
| `agyp log [--json]` | The last 20 account switches |
| `agyp remove <account> [--yes]` | Delete a saved account and its stored credential; asks first, or needs `--yes` outside a terminal |
| `agyp backup <file>` | Write every saved account to a new passphrase-encrypted file |
| `agyp restore <file> [--replace]` | Add the accounts from a backup to the keyring; `--replace` overwrites a different saved credential for the same email |
| `agyp accept-risk [--yes]` | Show the terms risk of switching and record that you accept it; the first switching command asks this once |
| `agyp min [percent]` | Show or set the global auto-switch reserve (default 5%) |
| `agyp stats [--json] [--reset]` | Cached quota summary and the recommended account above the reserve, with the age of its data |
| `agyp status [--json]` | Active account and token state |
| `agyp refresh [account]` | Let `agy` refresh an account's token through `agy usage`; an inactive account is installed briefly and swapped back |
| `agyp update [--check]` | Update the `agy` CLI and report model lineup changes |

**Old names keep working.** `best`, `autorun`, `auto-run` → `agyp run best`; `auto`, `use --auto` → `agyp use best`; and the old aliases (`switch`, `quota`, `ls`, `rename`, `rm`, `check`, `plan`, ...) run their command. Each prints a one-line note with the new name on stderr. They are not listed in `agyp help`.

### Target Resolution

A `<target>` argument specifies a profile using any of the following formats:
- Email address (e.g. `alex.work@example.com`)
- Friendly label (e.g. `work`)
- List number (e.g. `1` or `2`)
- Unique email prefix (e.g. `alex.work`)

Labels cannot consist entirely of numbers, as numeric arguments resolve to list positions.

### Options

- `--json`: Outputs structured JSON data for `list`, `usage`, `status`, and `stats`.
- `--all`: `usage` checks every saved profile live. Without it, the active profile uses a one-minute cache and the rest use 30 minutes. Each inactive check temporarily installs that account, so `--all` rotates the live credential through the list. To keep that rare, a live check of every account (`--all`, or `--refresh` without an account) runs at most once per 30 minutes; inside that window the others show cached quota and `agyp` says when the next live check is allowed.
- `--refresh`: `usage`, `use best` and `run best` bypass the quota cache.
- `--email <address>`: `adopt`/`login` account address, since `agy` does not expose it.
- `--ignore-running-agy`: Switch, update, or check quota live even though `agyp` sees a running `agy`. Use it only when `agyp` is wrong and `agy` is really closed. `--force` no longer bypasses this check; it is accepted, refused with the same message, and named in a note.
- `--default-browser`: Bypasses Chrome guest mode and opens authentication in your default system browser.
- `--yes`: Confirms `remove` and `accept-risk` without a prompt, for scripts.
- `--replace`: `restore` overwrites a different credential already saved for the same email.
- `AGYP_ACCEPT_RISK=1` (environment): counts as the one-time `agyp accept-risk`, for tools that run `agyp` without a terminal.

### Exit codes

| Code | Meaning |
| --- | --- |
| 0 | OK |
| 1 | Error |
| 2 | Bad command, option, or account name |
| 3 | No account above the reserve (`use best`, `run best`, `disable` of the active account) |
| 4 | `agy` is running; close it first |
| 5 | Credential problem (missing, unreadable, or an unsaved live credential that a switch would lose) |
| 6 | Another `agyp` command holds the vault lock |

`agyp run` exits with `agy`'s own exit code once `agy` has started. The `--json` output of `list`, `status`, `usage` and `stats` keeps its shape.

## Operational Architecture

### Browser Isolation During Sign-In

`agy` initiates authentication through standard Google web flows. Under normal browser settings, this flow automatically selects whichever account is currently signed in to your primary browser profile. `agyp login` (and re-authentication during `agyp run`) routes sign-in requests through a temporary Chrome guest window (`--guest`). This ensures cookies and active sessions remain completely isolated. If Google Chrome or Chromium is unavailable, `agyp` falls back to the system default browser.

### Credential Synchronization and Safety

When `agy` runs, it refreshes access tokens and writes updates directly to the OS keyring. To ensure refreshed credentials are never lost, `agyp` performs an automatic sync-back step before every profile switch and after every `agyp run`. Credentials are matched to profiles by the SHA-256 fingerprint of their refresh token; `agyp` never calls Google identity services to identify an unknown token. If a live token does not match a profile, it is reported and left alone: `use`, `run <account>`, `login` and auto-switch refuse to overwrite it until it is saved with `agyp adopt`. A quota check saves a refreshed token only if the live credential still belongs to the profile it checked.

### Process Concurrency Gating

Because an active `agy` session periodically rewrites its keyring entry upon token refresh, modifying credentials while `agy` is running would allow the existing process to overwrite the newly activated profile. `agyp` lists processes whose executable is named `agy` (not `agyp`, not other tools that mention agy in their arguments; `agy`'s own `--bg-updater` is ignored) and refuses to switch while one runs. The refusal lists each process and its terminal. Only `--ignore-running-agy` bypasses it. The Antigravity editor does not run an `agy` executable and is not detected.

Commands that change the vault or the live credential (`use`, `run`, `login`, `adopt`, `usage`, `refresh`, `label`, `enable`, `disable`, `remove`, `backup`, `restore`, `manual`) take an exclusive lock, `~/.agy-profiler/.lock`, holding the owner's pid. A second such command exits with code 6 and the command to retry; a lock whose process is gone is taken over. `agyp run` releases the lock while `agy` runs and takes it again to save the token back. Read-only commands do not wait for the lock.

### Quota Resolution and Grouping

`agyp usage` runs the unmodified `agy usage --json` command and maps `command.data.groups[].buckets[]` into quota pools with weekly and five-hour windows. The quota path does not read an OAuth token or call Cloud Code endpoints itself.

- The active profile uses a one-minute cache; other profiles use a 30-minute cached snapshot. Cached views and decisions say how old the data is. `--refresh` bypasses both. `--all` checks every profile live by installing it temporarily and swapping the previous credential back; the previous token is backed up in the keyring as `_switch` so an interrupted process can recover on the next command. Before it saves anything, the check confirms the credential it installed is the one agy holds, and it saves a refreshed token only for the account it installed.
- A bucket whose `remaining_fraction` is omitted but has a future `reset_time` is treated as zero (proto3 JSON drops zero values). Resets are counted from their absolute time, also for cached data, and shown with the local time and zone; a reset already passed reads "reset passed".
- Since the official output has no default-model ID, the binding score is the lowest live bucket across every group; `agyp use best`/`run best` keeps the active account while that score is above the global reserve and switches only when it falls to the reserve or below.


### Dynamic Model Catalog Tracking

Model availability and names evolve over time. `agyp` hardcodes no model identifiers or display names; quota views render whatever `agy usage` returns. The model lineup itself is read from `agy models`, because `agy` ships its picker catalog inside the binary and it changes with each `agy` release even when the service data does not. `agyp` stores the last observed lineup in `~/.agy-profiler/models.json` and reports additions, renames, and retirements after `agyp update` (or `agyp update --check`).

## Storage Architecture

| Data Item | Storage Location |
| --- | --- |
| Profile tokens | OS keyring (service `agy-profiler`), or file fallback in `~/.agy-profiler/secrets/` (0600) |
| Profile metadata | `~/.agy-profiler/profiles.json` (0600; emails, labels, fingerprints) |
| Settings | `~/.agy-profiler/config.json` (0600; `minRemaining` reserve, `riskAcceptedAt`, `lastAllCheckAt`, `autoSwitchFrozen`) |
| Quota usage cache | `~/.agy-profiler/usage_stats.json` (0600; snapshots and per-account fetch times) |
| Switch log | `~/.agy-profiler/switch_log.jsonl` (0600; time, from, to, trigger and quota of the last 500 switches; never sent anywhere) |
| Model catalog cache | `~/.agy-profiler/models.json` (0600) |
| Vault lock | `~/.agy-profiler/.lock` (0600; pid of the running switching command) |
| Temporary switch backup | OS keyring account `agy-profiler:_switch`, only while a quota check has another profile installed; `_pending` during a login |
| Live `agy` credential | OS keyring: `gemini:antigravity-unified` for a Google sign-in made with agy 1.5.30 or later (the empty file `~/.gemini/antigravity-unified-session` selects it), `gemini:antigravity` for an older one. `~/.gemini/antigravity-cli/antigravity-oauth-token[-unified]` only when the keyring refuses it or `AGY_CLI_FORCE_FILE_TOKEN_STORAGE` is set; a switch removes a stale copy |
| Backups | The file you name with `agyp backup` (0600, passphrase-encrypted) |

The file fallback for profile tokens is used only when the OS keyring refuses a write; `agyp` warns when that happens and `agyp doctor` counts the plaintext files, which move into the keyring the next time that account is saved. Every file `agyp` writes is written atomically (a temporary file renamed into place) with mode 0600, and `~/.agy-profiler` is kept at 0700. Files older versions left behind are harmless: 0.3.0's `safety_state.json` and `client_secrets.json` are not read by this version.

Accounts saved before agy 1.5.30 keep working next to newer ones: a switch puts each credential where agy looks for that kind, so no account has to sign in again. If you set `AGY_UNIFIED_LOGIN=0`, set it for `agy` and `agyp` alike; `agyp` then refuses to switch to a newer sign-in, because agy would ignore it.

Set the `AGYP_HOME` environment variable to override the default profile directory (`~/.agy-profiler`).

Settings, prompt history, skills, plugins, and workspace configuration reside in `~/.gemini/` and remain shared across all profiles.

## Terms and risk

The [Google Antigravity Additional Terms](https://antigravity.google/terms/) (current text dated by news reports to December 1, 2026; sources in [docs/security/research.md](docs/security/research.md#4-google-antigravity-terms)) prohibit:

- using Antigravity entitlements or credentials (such as OAuth tokens) directly in third-party software outside the official runtime (section 6(a));
- modifying or bypassing the runtime, or using the harness as a raw model proxy (6(b));
- sharing, pooling, or reselling individual entitlements across multiple users (6(c)).

`agyp` no longer sends an OAuth token to Google or calls Google endpoints itself: quota comes from the unmodified `agy usage --json` command. However, **automated account switching is still a ToS and anti-abuse risk**. Forum replies attributed to Google support (not an official statement) say several accounts used concurrently or rotated on one host look like account pooling to anti-abuse systems. The terms now limit a violation to suspension of Antigravity access with an appeal path, with no impact on the broader Google account, but a suspension still costs you the tool.

Safer setups, in order:

1. One Antigravity account plus AI Credit Overages or a Gemini API key for overflow. No switching.
2. A dedicated Google account for Antigravity, never your primary Gmail.
3. `agyp use best` only with sticky switching (the default): check the active account and switch only when it falls to the reserve. Avoid repeated manual rotation.
4. Manual sign-in through the official flow if you need a second account.

What `agyp` does to keep the risk down, by doing less:

- It switches only when you run a switching command, or when you open `agy` through the alias and answer `y`. There is no background monitor, timer, or scheduled switch, and no switch mid-session.
- Automatic picks at launch are capped (eligible accounts in the group minus one per five hours), never check other accounts live, skip manual-only accounts (keep free trials manual-only), and freeze on the first ToS-violation or suspension signal. Every switch is logged locally.
- `use best`/`run best` stay on the active account until it reaches the reserve, and stay inside its label group.
- Other accounts' quota is cached for 30 minutes, and a live check of every account (`usage --all`) runs at most once per 30 minutes, with a warning.
- The first switching command shows the risk and asks you to accept it once (`agyp accept-risk`; `AGYP_ACCEPT_RISK=1` for tools without a terminal).
- It does nothing to hide multi-account use from Google: no fingerprint or client spoofing, no IP or proxy rotation, no randomised timing.

The behaviour-by-behaviour risk table is in [docs/security/threat-model.md](docs/security/threat-model.md#tos-risk-by-behaviour).

`agyp` writes the OS keyring entry that `agy` reads; there is no supported multi-account interface in the runtime, so that local swap itself is a gray area. This project is not affiliated with or endorsed by Google.

## Development

```bash
# Type check TypeScript source
npm run typecheck

# Execute unit test suite
npm test

# Build distribution bundle
npm run build

# Check the built CLI and a compiled macOS binary when present
npm run test:integration
```

For complete technical specifications and internal mechanics, refer to [ARCHITECTURE.md](ARCHITECTURE.md).

## License

MIT. See [LICENSE](LICENSE). This project is not affiliated with or endorsed by Google. `agyp` runs the unmodified Antigravity CLI and does not send Antigravity OAuth tokens to Google.
