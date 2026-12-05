# agyp: Multi-Account Profile Manager for the Antigravity CLI

`agyp` provides multi-account profile management and quota inspection for the Google Antigravity (`agy`) command-line interface. `agy` keeps one active credential at a time; `agyp` stores profiles in the OS keyring, swaps them when you ask, and reads quota through the unmodified `agy usage --json` command. Inactive profiles are installed temporarily for a quota check and restored immediately.

Supported platforms: Windows, Linux, and macOS. Zero external runtime dependencies.

```
$ agyp list
●  1. alex.personal@gmail.com          personal  last used 2026-08-10
○  2. alex.work@gmail.com              work      last used 2026-08-09

$ agyp usage
alex.personal@gmail.com
  Gemini Models
    Weekly Limit Remaining           ██████████████░░░░░░   74%  resets in 6d 18h
    Five Hour Limit Remaining        ███████████████████░   96%  resets in 4h 3m
  Claude and GPT models
    Weekly Limit Remaining           ██████████░░░░░░░░░░   50%  resets in 6d 18h
    Five Hour Limit Remaining        ████████████████████  100%
```

## Key Capabilities

- **Instant Switching**: Switch active credentials in the OS keyring without modifying local configuration files or directories.
- **Official Quota Inspection**: Read quota with `agy usage --json`; no Antigravity OAuth token is sent to Google by `agyp`. The active profile uses a one-minute cache, other profiles use five minutes, and `--all` checks every profile by temporarily installing it.
- **Sticky Auto-Switch**: `agyp best`/`auto` keeps the active account while its lowest quota bucket across all groups stays above the global reserve (`agyp min`, 5% by default). It only checks and switches to another account when the active one falls to the reserve or below, and stays inside the active profile's label group: `TRIAL-1` only moves to other `TRIAL-*` accounts, `PRO-1` only to other `PRO-*` accounts. Labels without a trailing number select from every profile. When no profile in the group is above the reserve, `auto`/`use best` stays put and `best` exits without launching `agy`.
- **Isolated Authentication**: Launch new logins in dedicated Chrome guest windows to prevent session collision with your system browser.
- **Credential Integrity**: Fingerprints match credentials to profiles without calling Google identity services; refreshed tokens are written back on session exit.
- **Process Safety**: Prevent accidental credential collisions while `agy` is running.
- **Model Drift Detection**: Track dynamic model catalog changes and notify you when models are added, renamed, or retired.

> **Terms notice:** Google's Antigravity terms prohibit using Antigravity OAuth credentials directly in third-party tools (section 6(a)) and prohibit sharing/pooling entitlements (6(c)). `agyp` no longer calls Google APIs directly; it runs the unmodified `agy` CLI. Automated account switching is still a ToS/anti-abuse risk. See [Terms and risk](#terms-and-risk).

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

On headless Linux environments, containers, or SSH sessions without D-Bus Secret Service, `agyp` falls back to secure file-based storage with `0600` permissions in `~/.agy-profiler/secrets/` and `~/.gemini/antigravity-cli/antigravity-oauth-token`. Run `agyp doctor` to check the active storage backend.

### macOS Keychain

macOS uses the built-in Keychain through the `security` command; no extra package is needed. `agyp` reads and writes the same generic-password entry as `agy` (`-s gemini -a antigravity`) and stores saved profiles under service `agy-profiler`. Chrome guest mode resolves `/Applications/Google Chrome.app/Contents/MacOS/Google Chrome` and shims `open`; if Chrome is missing, sign-in falls back to the default browser.

### macOS standalone binaries

Release builds publish standalone CLI binaries for both Mac architectures:

- Apple Silicon: `agyp-darwin-arm64`
- Intel: `agyp-darwin-x64`

Download them from [Releases](https://github.com/BadryansahBangsawan/agy-profiler/releases/latest), verify the `.sha256`, then `chmod +x` and put the binary on your `PATH`. These binaries bundle their own runtime and do not need Node.js.

They are ad-hoc signed, not notarized. If Gatekeeper blocks one after you have verified its checksum:

```bash
shasum -a 256 -c agyp-darwin-arm64.sha256
xattr -d com.apple.quarantine ./agyp-darwin-arm64
```

The npm package remains the source install and works on macOS, Linux, and Windows. Contributors can build the macOS binaries with `npm run build:macos` (requires Bun).

## Quick Start

```bash
# Save the account currently signed in to agy
agyp adopt --label personal --email you@gmail.com

# Add a second account (authenticates through an isolated guest window)
agyp login --label work --email work@gmail.com
# Or specify label positionally (e.g. agyp login work or agyp work login)

# View all saved profiles and inspect the active account
agyp list

# Switch the default active profile
agyp use work

# Switch to a profile and launch agy immediately
agyp run personal

# Keep the active account while it still has quota, otherwise switch and launch
agyp best

# Or pick a usable account without launching agy
agyp use best

# Check quota; active uses a one-minute cache, other accounts use five minutes
agyp usage

# Check every account live (slow: each inactive profile is installed and swapped back)
agyp usage --all

# Check one account live
agyp usage work

# Show the global auto-switch reserve (default 5%)
agyp min

# Keep 10% in reserve before auto-switch moves to another account
agyp min 10
```

Run `agyp adopt` initially to capture your existing session without having to sign in again. `agy` does not expose the account address, so pass `--email` (or answer the interactive prompt).

## Auto-switch reserve

`agyp min` sets one global reserve, 5% by default. An account's score is its **lowest live bucket across every quota group** (five-hour and weekly, Gemini and Claude/GPT). A single bucket at or below the reserve makes the account unusable for automatic switching, even if another group still has capacity.

Auto-switch keeps the active account while its score stays above the reserve. Otherwise it checks the other enabled profiles **in the same label group** and switches to the one with the highest score that is also above the reserve. Labels ending in `-<number>` form a group (`TRIAL-1` → `TRIAL`, `PRO-4` → `PRO`); a label without that suffix selects from every profile.

Auto-switch is evaluated only when you run `agyp best`, `agyp autorun`, `agyp auto`, or `agyp use best`. It is not a background monitor and does not switch during a running `agy` session: `agy` must be closed first (or `--force` used, with the caveat below). The active account uses a one-minute cache and other accounts five minutes; `--refresh` forces a live check.

When no profile in the group qualifies, `agyp auto` and `agyp use best` keep the current credential and exit without switching. `agyp best`/`autorun` print the earliest reset and exit without launching `agy`, so the last reserve is never spent automatically. Explicit `agyp use <target>` still switches to any saved account regardless of group or quota.

### When the quota runs out

1. Check the active account and the recommendation: `agyp status` and `agyp stats`.
2. Close every `agy` process, including panes in a terminal multiplexer. `agyp doctor` must report `agy is not running`.
3. Refresh the active account's cached quota, then switch: `agyp usage` (active live, others cached), followed by `agyp use best`.
4. Reopen `agy`, or run `agyp best` if you are not managing the session yourself. `agyp use best` only swaps the stored credential; `agyp best` re-checks and launches `agy`.
5. If the group is exhausted, choose another group manually with `agyp use <label>` (for example `agyp use PRO-1`); automatic switching never crosses groups.
6. If every account is at or below the reserve, wait for the earliest reset shown by `agyp stats`. `agyp use <label>` still works if you deliberately want to spend the remainder.

## Command Workflows: `use` vs `run`

`agyp help use` displays workflow details at any time.

- **`agyp use <target>`**: Updates the active credential in the OS keyring and exits immediately. The `agy` CLI is not launched. Subsequent `agy` executions (from any terminal or editor) use this active profile until switched again.
- **`agyp run [target] [-- args]`**: Switches to the specified profile (if provided) and immediately starts `agy` in your current terminal session. Any arguments following `--` are forwarded to `agy`. Upon exit, any refreshed tokens are persisted back to the profile vault.

Recommendation: use `use` to configure your default background profile, and use `run` when starting an interactive coding session immediately.

## Command Reference

| Command | Description | Aliases |
| --- | --- | --- |
| `agyp adopt [label] [--email <address>]` | Save the current active `agy` sign-in as a saved profile | `save`, `capture`, `claim` |
| `agyp login [label] [--email <address>] [-d]` | Clear active credential, launch `agy` to sign in, and capture result | `add`, `signin`, `auth` |
| `agyp list [--json]` | List saved profiles with status indicator on the active account | `ls`, `show`, `all` |
| `agyp disable <target>` | Keep the account saved but exclude it from selection and stats. If active, switch to the best enabled alternative above the reserve; refuse when none qualifies. | |
| `agyp enable <target>` | Make the account eligible again. | |
| `agyp min [percent]` | Show or set the global auto-switch reserve (default 5%) | |
| `agyp refresh [target]` | Force a credential refresh by running `agy usage` for the target; inactive targets are installed temporarily and swapped back. | |
| `agyp use <target>` | Set a saved profile as the active account for `agy` | `switch`, `select`, `set` |
| `agyp run [target] [-- args]` | Switch profile and launch `agy`; passes trailing arguments to `agy` | `start`, `exec`, `launch` |
| `agyp best` / `agyp autorun` | Keep the active profile while it is above the reserve, otherwise switch within its label group and launch `agy`; exit without launching when none qualifies | `auto-run` |
| `agyp auto` / `agyp use best` | Keep the active profile while it is above the reserve, otherwise switch within its label group | `auto-use` |
| `agyp usage [target] [--all] [--refresh]` | Read quota through `agy usage`; default active 1m + cached others | `quota`, `credits`, `limits` |
| `agyp plan` / `agyp stats` | Cached quota statistics and account recommendation; the recommendation respects the auto-switch reserve | `statistics`, `metrics` |
| `agyp update [--check]` | Update the `agy` CLI and report model lineup modifications | `upgrade`, `sync-models` |
| `agyp status [--json]` | Show current authentication state, token expiration, and vault status | `info`, `st`, `whoami` |
| `agyp label <target> [name]` | Set, update, or clear (`--clear`) a profile's friendly label | `rename`, `tag`, `alias` |
| `agyp remove <target>` | Delete a profile and remove its credentials from the vault | `rm`, `delete`, `del`, `unlink` |
| `agyp doctor` | Run health checks on keyring, binary location, and storage backends | `check`, `health` |
| `agyp spinner [seconds]` | Run interactive terminal loading spinner diagnostic demo | `spin`, `loading` |

### Target Resolution

A `<target>` argument specifies a profile using any of the following formats:
- Email address (e.g. `alex.work@gmail.com`)
- Friendly label (e.g. `work`)
- List number (e.g. `1` or `2`)
- Unique email prefix (e.g. `alex.work`)

Labels cannot consist entirely of numbers, as numeric arguments resolve to list positions.

### Options

- `--json`: Outputs structured JSON data for `list`, `usage`, `status`, and `stats`.
- `--all`: `usage` checks every saved profile live. Without it, the active profile uses a one-minute cache and the rest use five minutes. Each inactive check temporarily installs that account, so `--all` rotates the live credential through the list; use it sparingly.
- `--refresh`: `usage`/`auto` bypass the quota cache.
- `--email <address>`: `adopt`/`login` account address, since `agy` does not expose it.
- `--force`: Proceeds with profile switching, updating, or a live quota check even if an `agy` process is running.
- `--default-browser`: Bypasses Chrome guest mode and opens authentication in your default system browser.

## Operational Architecture

### Browser Isolation During Sign-In

`agy` initiates authentication through standard Google web flows. Under normal browser settings, this flow automatically selects whichever account is currently signed in to your primary browser profile. `agyp login` (and re-authentication during `agyp run`) routes sign-in requests through a temporary Chrome guest window (`--guest`). This ensures cookies and active sessions remain completely isolated. If Google Chrome or Chromium is unavailable, `agyp` falls back to the system default browser.

### Credential Synchronization and Safety

When `agy` runs, it refreshes access tokens and writes updates directly to the OS keyring. To ensure refreshed credentials are never lost, `agyp` performs an automatic sync-back step before every profile switch and after every `agyp run`. Credentials are matched to profiles by the SHA-256 fingerprint of their refresh token; `agyp` never calls Google identity services to identify an unknown token. If a live token does not match a profile, it is reported and left alone.

### Process Concurrency Gating

Because an active `agy` session periodically rewrites its keyring entry upon token refresh, modifying credentials while `agy` is running would allow the existing process to overwrite the newly activated profile. `agyp` inspects running system processes and prevents switching while `agy` is active. Use `--force` if you intentionally wish to bypass this check.

### Quota Resolution and Grouping

`agyp usage` runs the unmodified `agy usage --json` command and maps `command.data.groups[].buckets[]` into quota pools with weekly and five-hour windows. The quota path does not read an OAuth token or call Cloud Code endpoints itself.

- The active profile uses a one-minute cache; other profiles use a five-minute cached snapshot. `--refresh` bypasses both. `--all` checks every profile live by installing it temporarily and swapping the previous credential back; the previous token is backed up in the keyring as `_switch` so an interrupted process can recover on the next command.
- A bucket whose `remaining_fraction` is omitted but has a future `reset_time` is treated as zero (proto3 JSON drops zero values). A past or missing reset has no countdown.
- Since the official output has no default-model ID, the binding score is the lowest live bucket across every group; `agyp auto`/`best` keeps the active account while that score is above the global reserve and switches only when it falls to the reserve or below.


### Dynamic Model Catalog Tracking

Model availability and names evolve over time. `agyp` hardcodes no model identifiers or display names; quota views render whatever `agy usage` returns. The model lineup itself is read from `agy models`, because `agy` ships its picker catalog inside the binary and it changes with each `agy` release even when the service data does not. `agyp` stores the last observed lineup in `~/.agy-profiler/models.json` and reports additions, renames, and retirements after `agyp update` (or `agyp update --check`).

## Storage Architecture

| Data Item | Storage Location |
| --- | --- |
| Profile tokens | OS keyring (service `agy-profiler`), or file fallback in `~/.agy-profiler/secrets/` (0600) |
| Profile metadata | `~/.agy-profiler/profiles.json` (0600; emails, labels, fingerprints) |
| Auto-switch settings | `~/.agy-profiler/config.json` (0600; `minRemaining` reserve) |
| Quota usage cache | `~/.agy-profiler/usage_stats.json` (0600; snapshots and per-account fetch times) |
| Model catalog cache | `~/.agy-profiler/models.json` (0600) |
| Temporary switch backup | OS keyring account `agy-profiler:_switch`, only while a quota check has another profile installed |
| Live `agy` credential | OS keyring (`gemini:antigravity`), or `~/.gemini/antigravity-cli/antigravity-oauth-token` |

Set the `AGYP_HOME` environment variable to override the default profile directory (`~/.agy-profiler`).

Settings, prompt history, skills, plugins, and workspace configuration reside in `~/.gemini/` and remain shared across all profiles.

## Terms and risk

The [Google Antigravity Additional Terms](https://antigravity.google/terms/) (updated December 1, 2026) prohibit:

- using Antigravity entitlements or credentials (such as OAuth tokens) directly in third-party software outside the official runtime (section 6(a));
- modifying or bypassing the runtime, or using the harness as a raw model proxy (6(b));
- sharing, pooling, or reselling individual entitlements across multiple users (6(c)).

`agyp` no longer sends an OAuth token to Google or calls Google endpoints itself: quota comes from the unmodified `agy usage --json` command. However, **automated account switching is still a ToS and anti-abuse risk**. Google support has warned that multi-account concurrency or rotation on one host can look identical to account pooling. The terms now limit a violation to suspension of Antigravity access with an appeal path, with no impact on the broader Google account, but a suspension still costs you the tool.

Safer setups, in order:

1. One Antigravity account plus AI Credit Overages or a Gemini API key for overflow. No switching.
2. A dedicated Google account for Antigravity, never your primary Gmail.
3. `agyp auto`/`best` only with sticky switching (the default): check the active account and switch only when it falls to the reserve. Avoid repeated manual rotation.
4. Manual sign-in through the official flow if you need a second account.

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
