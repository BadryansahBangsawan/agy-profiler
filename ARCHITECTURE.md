# Architecture

Architectural reference and technical specifications for the agyp CLI.

## What `agy` actually stores

This is the finding the whole tool rests on, so it is worth stating precisely.

`agy` is a Go binary that uses **exactly one** credential at a time, from the OS keyring:

| Platform | Location |
| --- | --- |
| Windows | Credential Manager, generic credential, target `gemini:antigravity` |
| Linux | Secret Service (libsecret), attributes `service=gemini`, `username=antigravity` |
| macOS | Keychain generic password, `-s gemini -a antigravity` |

The value is UTF-8 JSON:

```json
{
  "token": {
    "access_token": "ya29...",
    "token_type": "Bearer",
    "refresh_token": "1//0g...",
    "expiry": "2026-08-10T11:15:02.55+05:30"
  },
  "auth_method": "consumer"
}
```

Since 1.5.30 a Google sign-in is a *unified* session by default: the blob also carries `"unified": true`, and agy keeps it in a second slot. An empty marker file selects the slot, and agy ignores a credential in the other one:

| Slot | Keyring account | Token file in `~/.gemini/antigravity-cli/` | Selected when |
| --- | --- | --- | --- |
| Older | `antigravity` | `antigravity-oauth-token` | the marker is absent, or `AGY_UNIFIED_LOGIN` is off |
| Unified | `antigravity-unified` | `antigravity-oauth-token-unified` | the marker is present |

The marker is `~/.gemini/antigravity-unified-session` for the keyring and `~/.gemini/antigravity-cli/antigravity-oauth-token-unified-session` when agy bypasses the keyring. The two kinds of token belong to different OAuth clients, so `agy.ts` never moves a token to the other slot: `writeLive` picks the slot from the blob's own `unified` field, writes it, then sets or removes the marker. Saved accounts of both kinds therefore coexist without a migration. `readLiveRaw` reads only the selected slot; a credential left in the other one is not signed in, is never saved, and may be overwritten by a switch or removed by `agyp login`, which empties both slots so agy asks for a sign-in. agy 1.5.27 to 1.5.29 used the unified slot only with `AGY_UNIFIED_LOGIN=1`; agyp does not check the version, so use a current agy.

That is the complete account identity. Everything else under `~/.gemini/` (including `antigravity-cli/settings.json`, conversation history, skills, plugins, MCP config, and trusted workspaces) is account-independent and shared.

When the OS keyring daemon is unavailable (such as headless Linux, SSH, or WSL environments without D-Bus Secret Service), `agy` falls back to storing the token in the slot's token file. `agyp` reads the OS keyring first and falls back to this file. A switch writes the keyring entry and removes the file when the keyring accepted the write; it writes the file only when the keyring refuses or `AGY_CLI_FORCE_FILE_TOKEN_STORAGE` is set. agy itself reads the keyring first, so a stale file copy would be a plaintext token with no purpose. `agyp doctor` reports a file that is still there.

Two architectural principles follow:

1. **A profile switch updates the live keyring entry** (or the token file when there is no working keyring). No file shuffling, no `%APPDATA%` redirection, and no per-profile home directories are required.
2. **Exactly one credential is active.** Two accounts cannot be active simultaneously under one operating system user account. Parallel sessions require separate OS user accounts.

`%APPDATA%/antigravity-usage/` is unrelated; it belongs to the third-party `antigravity-usage` package and is neither read nor modified by `agyp`.

## Layout

```
src/
  index.ts     command dispatch and workflows (the single policy layer)
  overview.ts  bare `agyp`: status table and the one next command (`nextStep`)
  help.ts      task-first CLI help text and per-command pages
  stats.ts     aggregate usage statistics across accounts and plans
  suggest.ts   did-you-mean suggestions, old command names and their new names
  lock.ts      exclusive vault lock (`<vault>/.lock`) for commands that switch or write
  fsutil.ts    atomic private file writes (temp file + rename, 0600 in a 0700 dir)
  config.ts    reserve setting and the quota cache durations (one source for help and README)
  agy.ts       live credential management, process detection, launching agy
  vault.ts     profile storage: keyring for secrets, JSON index for metadata
  keyring.ts   platform-specific storage: Credential Manager, libsecret, Keychain
  usage.ts     official `agy usage --json` parser, quota score, no OAuth calls
  catalog.ts   tracks model lineups to detect catalog changes
  browser.ts   routes OAuth authentication to a Chrome guest window
  render.ts    terminal output rendering
  args.ts      argument parsing, exit codes (`EXIT`) and the error classes that carry them
  syspath.ts   absolute paths for helpers: PATH lookup over absolute entries only, Windows System32 tools
  backup.ts    passphrase-encrypted backup format (scrypt + AES-256-GCM)
  prompt.ts    hidden passphrase input and the [y/N] question (EOF counts as no)
  launch.ts    launch-check policy: interactive launch, cached-quota estimate, candidate, cap
  switchlog.ts local log of real account switches (switch_log.jsonl) and its reader
```

Dependency direction is strictly one-way: `index` → components, `vault`/`agy` → `keyring`. No component below `index.ts` prints output or decides policy.

## Storage Split

Secrets are stored in the OS keyring under service `agy-profiler`, with one entry per email address.
Metadata is stored in `~/.agy-profiler/profiles.json` (mode 0600 in a 0700 directory):

```json
{
  "version": 1,
  "active": "user@example.com",
  "profiles": [
    {
      "email": "user@example.com",
      "label": "personal",
      "fingerprint": "3f9a1c...",
      "addedAt": "2026-07-17T06:47:05.522Z",
      "lastUsed": "2026-08-10T04:55:03.555Z"
    }
  ]
}
```

Reusing the keyring for the vault (rather than encrypting a file manually) eliminates DPAPI-vs-libsecret splits and key management overhead. When the keyring refuses a write, `setSecret()` falls back to an owner-only file in `~/.agy-profiler/secrets/`, prints a warning once per run, and `agyp doctor` counts those files (`plaintextSecretCount()`); the next save with a working keyring moves the secret back and deletes the file.

`fingerprint` represents `sha256(refresh_token)` truncated to 16 hexadecimal characters. It resolves which profile is currently live from a single keyring read, without retrieving secrets for every profile.

Every vault file (`profiles.json`, `config.json`, `usage_stats.json`, `models.json`, file-fallback secrets) is written through `fsutil.writePrivateFile`: a temporary file created with `O_EXCL` and mode 0600, then renamed over the target, so a crash leaves either the old or the new file. The vault directory is tightened to 0700. `agy`'s own file-fallback credential is written atomically too, without changing its directory's mode.

The index is otherwise reproducible: deleting it and running `agyp adopt --email <address>` reconstructs metadata for the active profile. Secrets in the OS keyring remain authoritative. `agy` does not expose the account address, so `adopt`/`login` take it from `--email` or an interactive prompt rather than calling userinfo.

## The Sync-Back Invariant

**Before the live credential is replaced, it must be saved back into the profile that owns it.**

OAuth tokens rotate during usage. `agy` refreshes its access token during active sessions and persists the update to the live keyring entry. Switching accounts without capturing this update would allow profile credentials to become stale, eventually invalidating refresh tokens.

`syncBack()` in `src/index.ts` executes before every profile switch and after every `agyp run`:

1. Read the live credential. If no credential exists, take no action.
2. Fingerprint the refresh token. If it matches a saved profile, update that profile's secret immediately without network calls.
3. If no fingerprint matches, warn with the fingerprint prefix and leave the credential untouched. `agyp` no longer calls `refresh` + `userinfo` to identify it; that direct token use is exactly what the Antigravity terms prohibit.

For a quota check, the caller already knows which profile is installed, so `persistLiveFor()` writes the live token back to that profile. No identity lookup is needed. It refuses to save (CredentialError) when the live fingerprint now belongs to a different saved profile, which means another tool swapped the live slot during the check. For an inactive profile installed for the check, `checkProfileUsage()` first confirms that the live slot holds exactly the installed credential, then passes its fingerprint as `expectedPrint`: Google returns a refresh token only on the initial code exchange, not on a refresh, so a different token after the check is a different account (another tool or a `/login`), and it is not saved.

A live credential that matches no profile is never overwritten: `requireKnownLive()` makes `use`, `run <account>`, `login`, `use best` and `run best` refuse with the `agyp adopt` command that saves it first.

Step 3 remains critical for safety: a user who runs `/login` inside `agy` with a different account must not have that token silently written under the old profile. The unknown credential is reported instead.

## Login Capture

`agy` has no standalone login subcommand; authentication occurs during interactive sessions. `agyp login` operates as follows:

1. Execute `syncBack()`, then copy the current credential to keyring entry `agy-profiler:_pending`.
2. Delete the live entry so `agy` starts unauthenticated and prompts for login.
3. Launch `agy` attached to the terminal. The user authenticates and exits.
4. Read the new credential, take the account address from `--email` (or an interactive prompt), and persist it as a profile.
5. Delete the temporary `_pending` backup.

If the process is interrupted, `recoverPending()` (invoked at the beginning of commands that take the vault lock; read-only commands run it only when no lock is held) restores the previous credential. Storing the backup in the keyring guarantees resilience even if the terminal process is abruptly terminated. A failed or unnamed sign-in also restores the previous credential instead of leaving `agy` on an unusable token.

## Browser Isolation During Sign-In

Sign-in initiates a Google OAuth web page. By default, this opens in the system browser, where an existing account session may already be signed in. That creates session conflicts in both directions: OAuth automatically selects the pre-existing account, and the newly added account remains signed in to the default browser.

`agy` delegates URL opening to standard platform handlers (`rundll32 url.dll,FileProtocolHandler <url>` on Windows; `xdg-open` or `open` on Unix systems), resolved via `PATH`. `agyp` intercepts this transparently:

1. `guestBrowserEnv()` generates a temporary directory containing an executable shim named after the platform handler (`rundll32.cmd` on Windows, shell scripts on Unix).
2. The shim launches `chrome --guest <url>`.
3. The temporary directory is prepended to `PATH` for the child `agy` process only.

Guest mode provides complete session isolation: a guest window shares no cookies with default profiles and leaves no residue upon exit. `--default-browser` bypasses the shim. If Chrome or Chromium is not detected, `agyp` emits a warning and falls back to default browser behavior.

On Linux, browsers are found by `findOnPath()` (absolute `PATH` entries only) in order: `google-chrome`, `google-chrome-stable`, `chromium`, `chromium-browser`. Chromium is fully supported because `--guest` is a standard Chromium flag, and standard Linux package managers place a wrapper on `PATH`. On macOS, `agyp` uses `/Applications/Google Chrome.app/Contents/MacOS/Google Chrome` and shims the `open` command; if Chrome is absent, sign-in falls back to the default browser.

Two known edge cases:
- Non-standard browser install locations fall back to the default browser.
- The Windows shim executes as a batch file (`.cmd`), passing URLs through `cmd.exe` escaping. Modern Go toolchains escape `&` characters correctly; `--default-browser` serves as an escape hatch for older binaries.

## Process Gating During Execution

A running `agy` process maintains its active token in memory and rewrites the keyring entry upon refresh. Switching profiles while `agy` is running allows the active process to overwrite the newly activated profile. `runningAgy()` lists processes whose executable basename is `agy` (`ps -Ao pid=,tty=,comm=` on Unix, `tasklist` on Windows); `agyp`, OneBridge, and tools that only mention agy in their arguments do not match, and `agy --bg-updater` is skipped. `requireIdle()` gates `use`, `use best`, `login`, `run <account>`, `run best`, `refresh`, `update`, `disable` of the active account, and live `agy usage` checks. Its refusal (exit 4) lists every process with its terminal and ends with the command to retry. Only the explicit `--ignore-running-agy` overrides it; `--force` is refused with a note. `agyp usage` falls back to cached snapshots while `agy` is running.

The Antigravity editor runs no `agy` executable and is not detected.

## Vault Lock

Commands that change the vault or the live credential run inside `withLock()` (`src/lock.ts`). The lock is `<vault>/.lock`, created with `O_EXCL` and holding `{pid, token, command, startedAt}`. A lock whose pid is dead, or that is unreadable and older than five seconds, is stale and taken over; this also covers the `.lock` left by 0.3.0. A second switching command exits 6 (`BusyError`) with the holder and the command to retry. `run`/`run best` hold the lock for the switch, release it while `agy` runs, and try it again for the write-back; if it is busy then, they warn instead of writing.

A quota check that installs another profile registers `onInterrupt()` handlers, so SIGINT, SIGTERM and SIGHUP put the original credential back before exiting (130, 143, 129). A hard kill is covered by `_switch` and `recoverPending()`.

## Exit Codes

`EXIT` in `src/args.ts` is the only source: 0 ok, 1 error, 2 usage (`UsageError`), 3 no account above the reserve (`NoUsableProfileError`), 4 `agy` running (`AgyRunningError`), 5 credential (`CredentialError`), 6 busy (`BusyError`). `main()` exits with the error's `exitCode`. `agyp run` exits with `agy`'s code, or 128 + signal number when `agy` was killed.

## Quota Resolution

`agyp` runs the official, unmodified command:

```bash
agy usage --json
```

The quota path does not send an OAuth token to Google, call `oauth2.googleapis.com`, or call Cloud Code endpoints. The JSON shape is:

```json
{
  "command": {
    "data": {
      "groups": [
        {
          "name": "Gemini Models",
          "description": "Models within this group: ...",
          "buckets": [
            {
              "id": "gemini-weekly",
              "name": "Weekly Limit Remaining",
              "window": "weekly",
              "remaining_fraction": 0.74,
              "reset_time": "2026-12-12T06:05:14Z"
            }
          ]
        }
      ]
    }
  }
}
```

`usage.ts` maps that into `QuotaGroup[]`/`QuotaBucket[]` for rendering and ranking:

- **Omitted fraction**: proto3 JSON drops zero values, so a bucket with a future `reset_time` and no `remaining_fraction` is zero. A past or missing reset has no countdown.
- **No per-model data**: the official command prints groups and buckets only. `agyp` therefore scores an account by its lowest live bucket across all groups (the binding constraint). The active account is kept while that score stays above the global reserve (`agyp min`, 5% default); it switches only when the score falls to the reserve or below.
- **Group scope and trigger**: candidates are restricted to enabled profiles in the active profile's label group. A label ending in `-<number>` groups by the prefix (`TRIAL-1` → `TRIAL`); a label without that suffix selects from every profile. Selection runs only when `use best`/`run best` is invoked (or when the active profile is disabled); there is no background monitor, and a running `agy` blocks the switch. If no candidate is above the reserve, `use best` stays put and `run best` does not launch; both exit 3 and name the earliest reset.
- **Cache**: the active profile uses a one-minute cache; other profiles use a 30-minute cached snapshot (`ACTIVE_CACHE_MS`, `OTHERS_CACHE_MS` in `config.ts`; help and README quote `cachePhrase()`, and a test checks both). `--refresh` bypasses the cache, `--all` checks every profile live. A live check of every profile runs at most once per `ALL_CHECK_INTERVAL_MS` (30 min, recorded as `lastAllCheckAt` in `config.json`); inside that window `usage --all` warns and shows cached quota, because each check installs another account and Google may read frequent switching as rotation. A selection made on cached data reports the age of its oldest snapshot.
- **Reset times**: `untilReset()` counts from the absolute `resetTime`, so cached snapshots do not show a stale countdown; `formatReset()` adds the local time with zone, and a reset in the past reads "reset passed".
- **Temporary installs**: `agy usage` reads the single live credential, so checking an inactive profile installs its secret, runs the command, saves any rotated token back to that profile, and restores the previous live credential. The previous credential is also stored as keyring account `agy-profiler:_switch`; if the process is killed mid-check, the next command restores it before doing anything else.
- **Risk acknowledgement**: every command that swaps the live credential (`use`, `run <account>`, `run best`, `login`, `refresh`, `disable`, and `usage` with an account, `--all` or `--refresh`) first calls `requireRiskAccepted()`; plain `run` calls it only when the launch check is about to switch. It passes once `riskAcceptedAt` is in `config.json` (set by `agyp accept-risk` or the first interactive prompt) or `AGYP_ACCEPT_RISK=1` is set, and otherwise refuses outside a terminal.
- **Process gating**: a live check requires `agy` to be idle (or `--ignore-running-agy`), because `agy usage` itself can refresh and rewrite the keyring entry.
- **Rendering**: quota groups and buckets are rendered directly. The official output has no plan name, prompt-credit totals, or per-model breakdown; `--models` is accepted for compatibility but has no new data to show.


## Model Catalog Drift

Antigravity adds, renames, and retires models over time. The design guarantees resilience without maintenance: no model ID or display name is hardcoded in the codebase. `agyp usage` renders whatever `agy usage` reports, allowing changes to appear immediately.

`catalog.ts` provides visibility into changes:
- It maintains the last-seen `modelId -> displayName` map per account in `~/.agy-profiler/models.json`.
- It computes diffs when lineups change.
- Stable identity is established via **model ID**, not display name. Rebrands (such as updating `gemini-3.1-pro-high` display text) are tracked as renames rather than simultaneous additions and deletions.

`agyp update` executes `agy update` and displays catalog diffs. `agyp usage` does not evaluate catalog drift; it renders whatever `agy usage` reports.

## Extension Guidelines

- **Adding a command**: Add a branch in `main()` and implement the corresponding handler function. Any command altering the live credential must run inside `locked()` (vault lock plus `recoverPending()`), execute `syncBack()` first, call `requireKnownLive()` before replacing the live credential, and enforce `requireIdle(guard)`. Errors throw a `UserError` subclass whose message ends with the exact command to run next. Old names go in `COMMAND_ALIASES`/`renamedCommand()` in `suggest.ts`, not in the help.
- **Do not add direct Google calls**: quota comes from the official `agy` CLI and identity comes from the user (`--email`), not from Google. A new feature that reads an OAuth token or calls `oauth2.googleapis.com`/Cloud Code would violate Antigravity section 6(a).
- **Adding platform support**: Implement platform-specific branches in `keyring.ts` (`get`, `set`, `del`, `backendName()`).
- **Usage tracking**: `agyp usage --json` and `agyp stats --json` provide programmatic access for external metrics collection or scheduled logging.
- **Automation**: `list`, `status`, `usage`, and `stats` all support the `--json` flag for integration into custom scripts.

## Launch Check

Plain `agyp run` (the target of `alias agy='agyp run --'`) runs the launch check when `isInteractiveLaunch()` holds: stdin and stdout are terminals, the first agy argument is not a subcommand, and there is no `-p`/`--print`/`--prompt`, `-h`/`--help` or `--version`. Otherwise it behaves as before.

1. Under the vault lock: `recoverPending()`, `syncBack()`, then `decideLaunch()`. `launchBlocker()` checks, cheapest first: `autoSwitchFrozen` in config, a manual-only active account, a running agy, the Antigravity desktop app (`/Antigravity.app/Contents/MacOS/` in `ps -Axo comm=`, macOS only), `useG1Credits` in agy's `settings.json`, and the rolling cap.
2. The active account's quota comes from the one-minute cache, or one live `checkProfileUsage()` of the active account when nothing blocks. A blocked launch never waits for a live check. Other accounts are never checked live: `estimatedFraction()` treats a cached snapshot of an inactive account as a lower bound and a bucket past its reset time as refilled; an account used after its snapshot (its `lastUsed` or the last log entry that left it) counts as no data and ranks last.
3. The lock is released for the `[y/N]` question (`prompt.confirm`). After `y`, `switchAtLaunch()` runs `requireRiskAccepted()` (declining it starts agy on the current account), takes the lock again, re-checks that the active account is unchanged and every blocker, then installs the account like `use <account>` and logs it. Any `UserError` there (busy vault, missing or unverifiable credential) is a warning and agy starts on the current account.
4. `launchAndSyncBack()` starts agy and saves its token back on exit, as for every `run`.

The cap (`launchSwitchLimit`, `recentLaunchSwitches`) allows the auto-eligible accounts of the group that have a saved credential, minus one, `launch` switches into that group per five hours, counted from `switch_log.jsonl`.

`ProfileMeta.manual` marks an account that no automatic pick uses (`use best`, `run best`, `disable`'s replacement, the launch check, the stats recommendation); `use <account>` ignores it. `autoSwitchFrozen: { at, email, reason }` is set when a failed `agy usage` run reports `TOS_VIOLATION`, or a 403/`PERMISSION_DENIED` with a suspension word; while it is set every automatic pick refuses and the overview suggests `agyp accept-risk`, which clears it. Every real change of the live account appends `{ at, from, to, trigger, fromScore, toScore }` to `switch_log.jsonl` (0600, last 500 lines); quota probes are not logged.

## Backup and Restore

`agyp backup <file>` collects `{createdAt, profiles, secrets}` and encrypts it with `backup.ts`: scrypt (N=2^17, r=8, p=1) derives a 256-bit key from the passphrase, AES-256-GCM encrypts the JSON, and the header (format, version, KDF parameters, cipher name and IV) is the additional authenticated data, so a changed header fails like a wrong passphrase. Decryption accepts only N between 2^14 and 2^18 with r=8 and p=1, so a crafted file cannot demand unbounded memory. The file is created with `wx` and mode 0600 and never overwrites an existing file. The passphrase is read without echo (`prompt.ts`), at least 12 characters, typed twice.

`agyp restore <file>` validates every email and token blob, then for each account: skips it when another saved profile already holds that fingerprint; keeps a different credential already saved for the same email unless `--replace`; drops a label that another profile uses. It never writes the live slot.

Both run under the vault lock.

## Executables and Helpers

Every helper starts by absolute path: `/usr/bin/security` on macOS, `/bin/ps` (or `/usr/bin/ps`), and on Windows `%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe` and `%SystemRoot%\System32\tasklist.exe`. Tools without a fixed home (`agy`, `secret-tool`, Chrome on Linux) are found by `findOnPath()`, which ignores empty and relative `PATH` entries, so neither the current folder nor a relative entry can plant a binary. On Windows, a bare name would make libuv search the current folder first. Keyring service and account names with control characters are refused before any helper starts, and helper errors are built from stderr only, never from stdout, which can hold a secret.

## Distribution

`npm run build:macos` uses Bun's `--compile` to emit two standalone Mach-O binaries: `dist/macos/agyp-darwin-arm64` and `dist/macos/agyp-darwin-x64`. Each is ad-hoc signed (`codesign --sign -`) and accompanied by a SHA-256 file. The binaries embed Bun's runtime; they still spawn the system `agy` binary and call the macOS `security` command for Keychain access.

The `macOS binaries` GitHub workflow runs on `macos-15` with a read-only token: it checks that the tag matches `package.json`, runs `npm ci`, `npm audit --audit-level=high`, `npm audit signatures`, the typecheck and tests, builds both binaries (a failed `codesign` stops the build), runs `npm run test:integration`, runs the x64 binary under Rosetta, and on tags records a signed build-provenance attestation for both binaries (`actions/attest`). A separate publish job, the only one with `contents: write`, attaches them to the release. Every action is pinned to a commit SHA, and Dependabot proposes updates. It is packaging only: normal `npm` installs still run the compiled `dist/index.js` under Node.js.

## Testing Strategy

The test suite (`npm test`) validates core business logic: argument parsing, target resolution, fingerprint generation, credential blob parsing, official `agy usage` JSON parsing, quota scoring/ranking, sticky selection, cache behavior, temporary switch restore, and output formatting. Security tests cover the live credential at rest, probe attribution, helper paths and keyring argument checks (`test/security.test.ts`, `test/keyring_helpers.test.ts`), encrypted backup and restore (`test/backup.test.ts`), and the switching limits (`test/tos.test.ts`). Keyring operations use a file fallback in tests; no Google network call is made. `test/setup.ts` points `AGYP_HOME` and `GEMINI_CLI_DATA_DIR` at a temporary folder for every test file, so no test can write the real `~/.agy-profiler` or the live `agy` token file. It also sets `AGYP_ACCEPT_RISK=1`; `test/tos.test.ts` removes it to test the prompt.

`npm run test:integration` runs `test/cli.integration.test.ts` after a build. It executes the built `dist/index.js` and, on macOS, the compiled binary for the host architecture with an isolated `HOME`; each must print the package version and complete `doctor`. Linux CI runs this after `npm run build`, and the macOS release workflow runs it after `npm run build:macos`.
