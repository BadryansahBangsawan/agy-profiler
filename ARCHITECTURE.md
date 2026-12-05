# Architecture

Architectural reference and technical specifications for the agyp CLI.

## What `agy` actually stores

This is the finding the whole tool rests on, so it is worth stating precisely.

`agy` is a Go binary that keeps **exactly one** credential, in the OS keyring:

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

That is the complete account identity. Everything else under `~/.gemini/` (including `antigravity-cli/settings.json`, conversation history, skills, plugins, MCP config, and trusted workspaces) is account-independent and shared.

When the OS keyring daemon is unavailable (such as headless Linux, SSH, or WSL environments without D-Bus Secret Service), `agy` falls back to storing the token in `~/.gemini/antigravity-cli/antigravity-oauth-token`. `agyp` checks the OS keyring first and falls back to this file, mirroring writes to both when switching profiles.

Two architectural principles follow:

1. **A profile switch updates the live keyring entry and token file.** No file shuffling, no `%APPDATA%` redirection, and no per-profile home directories are required.
2. **There is exactly one active slot.** Two accounts cannot be active simultaneously under one operating system user account. Parallel sessions require separate OS user accounts.

`%APPDATA%/antigravity-usage/` is unrelated; it belongs to the third-party `antigravity-usage` package and is neither read nor modified by `agyp`.

## Layout

```
src/
  index.ts     command dispatch and workflows (the single policy layer)
  help.ts      CLI help text and command descriptions
  stats.ts     aggregate usage statistics across accounts and plans
  spinner.ts   interactive loading spinner controller and demo
  suggest.ts   did-you-mean command and target suggestions
  agy.ts       live credential management, process detection, launching agy
  vault.ts     profile storage: keyring for secrets, JSON index for metadata
  keyring.ts   platform-specific storage: Credential Manager, libsecret, Keychain
  usage.ts     official `agy usage --json` parser, quota score, no OAuth calls
  catalog.ts   tracks model lineups to detect catalog changes
  browser.ts   routes OAuth authentication to a Chrome guest window
  render.ts    terminal output rendering
  args.ts      argument parsing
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

Reusing the keyring for the vault (rather than encrypting a file manually) eliminates DPAPI-vs-libsecret splits, key management overhead, and plaintext token storage on disk.

`fingerprint` represents `sha256(refresh_token)` truncated to 16 hexadecimal characters. It resolves which profile is currently live from a single keyring read, without retrieving secrets for every profile.

The index is otherwise reproducible: deleting it and running `agyp adopt --email <address>` reconstructs metadata for the active profile. Secrets in the OS keyring remain authoritative. `agy` does not expose the account address, so `adopt`/`login` take it from `--email` or an interactive prompt rather than calling userinfo.

## The Sync-Back Invariant

**Before the live credential is replaced, it must be saved back into the profile that owns it.**

OAuth tokens rotate during usage. `agy` refreshes its access token during active sessions and persists the update to the live keyring entry. Switching accounts without capturing this update would allow profile credentials to become stale, eventually invalidating refresh tokens.

`syncBack()` in `src/index.ts` executes before every profile switch and after every `agyp run`:

1. Read the live credential. If no credential exists, take no action.
2. Fingerprint the refresh token. If it matches a saved profile, update that profile's secret immediately without network calls.
3. If no fingerprint matches, warn with the fingerprint prefix and leave the credential untouched. `agyp` no longer calls `refresh` + `userinfo` to identify it; that direct token use is exactly what the Antigravity terms prohibit.

For a quota check, the caller already knows which profile is installed, so `persistLiveFor()` writes the live token back to that profile and updates its fingerprint even when the refresh token rotated. No identity lookup is needed.

Step 3 remains critical for safety: a user who runs `/login` inside `agy` with a different account must not have that token silently written under the old profile. The unknown credential is reported instead.

## Login Capture

`agy` has no standalone login subcommand; authentication occurs during interactive sessions. `agyp login` operates as follows:

1. Execute `syncBack()`, then copy the current credential to keyring entry `agy-profiler:_pending`.
2. Delete the live entry so `agy` starts unauthenticated and prompts for login.
3. Launch `agy` attached to the terminal. The user authenticates and exits.
4. Read the new credential, take the account address from `--email` (or an interactive prompt), and persist it as a profile.
5. Delete the temporary `_pending` backup.

If the process is interrupted, `recoverPending()` (invoked at the beginning of commands) restores the previous credential. Storing the backup in the keyring guarantees resilience even if the terminal process is abruptly terminated. A failed or unnamed sign-in also restores the previous credential instead of leaving `agy` on an unusable token.

## Browser Isolation During Sign-In

Sign-in initiates a Google OAuth web page. By default, this opens in the system browser, where an existing account session may already be signed in. That creates session conflicts in both directions: OAuth automatically selects the pre-existing account, and the newly added account remains signed in to the default browser.

`agy` delegates URL opening to standard platform handlers (`rundll32 url.dll,FileProtocolHandler <url>` on Windows; `xdg-open` or `open` on Unix systems), resolved via `PATH`. `agyp` intercepts this transparently:

1. `guestBrowserEnv()` generates a temporary directory containing an executable shim named after the platform handler (`rundll32.cmd` on Windows, shell scripts on Unix).
2. The shim launches `chrome --guest <url>`.
3. The temporary directory is prepended to `PATH` for the child `agy` process only.

Guest mode provides complete session isolation: a guest window shares no cookies with default profiles and leaves no residue upon exit. `--default-browser` bypasses the shim. If Chrome or Chromium is not detected, `agyp` emits a warning and falls back to default browser behavior.

On Linux, browsers are detected via `which` in order: `google-chrome`, `google-chrome-stable`, `chromium`, `chromium-browser`. Chromium is fully supported because `--guest` is a standard Chromium flag, and standard Linux package managers place a wrapper on `PATH`. On macOS, `agyp` uses `/Applications/Google Chrome.app/Contents/MacOS/Google Chrome` and shims the `open` command; if Chrome is absent, sign-in falls back to the default browser.

Two known edge cases:
- Non-standard browser install locations fall back to the default browser.
- The Windows shim executes as a batch file (`.cmd`), passing URLs through `cmd.exe` escaping. Modern Go toolchains escape `&` characters correctly; `--default-browser` serves as an escape hatch for older binaries.

## Process Gating During Execution

A running `agy` process maintains its active token in memory and rewrites the keyring entry upon refresh. Switching profiles while `agy` is running allows the active process to overwrite the newly activated profile. `agyRunning()` inspects active processes (`tasklist` on Windows, `pgrep`/`ps` on Unix) to gate `use`, `login`, targeted `run`, and live `agy usage` checks. The `--force` flag overrides this gate when needed; `agyp usage` falls back to cached snapshots while `agy` is running unless forced.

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
- **Group scope and trigger**: candidates are restricted to enabled profiles in the active profile's label group. A label ending in `-<number>` groups by the prefix (`TRIAL-1` → `TRIAL`); a label without that suffix selects from every profile. Selection runs only when `best`/`auto` is invoked (or when the active profile is disabled) — there is no background monitor — and a running `agy` blocks the switch. If no candidate is above the reserve, `auto`/`use best` stays put and `best` exits without launching.
- **Cache**: the active profile uses a one-minute cache; other profiles use a five-minute cached snapshot. `--refresh` bypasses the cache, `--all` checks every profile live.
- **Temporary installs**: `agy usage` reads the single live credential, so checking an inactive profile installs its secret, runs the command, saves any rotated token back to that profile, and restores the previous live credential. The previous credential is also stored as keyring account `agy-profiler:_switch`; if the process is killed mid-check, the next command restores it before doing anything else.
- **Process gating**: a live check requires `agy` to be idle (or `--force`), because `agy usage` itself can refresh and rewrite the keyring entry.
- **Rendering**: quota groups and buckets are rendered directly. The official output has no plan name, prompt-credit totals, or per-model breakdown; `--models` is accepted for compatibility but has no new data to show.


## Model Catalog Drift

Antigravity adds, renames, and retires models over time. The design guarantees resilience without maintenance: no model ID or display name is hardcoded in the codebase. `agyp usage` renders whatever `agy usage` reports, allowing changes to appear immediately.

`catalog.ts` provides visibility into changes:
- It maintains the last-seen `modelId -> displayName` map per account in `~/.agy-profiler/models.json`.
- It computes diffs when lineups change.
- Stable identity is established via **model ID**, not display name. Rebrands (such as updating `gemini-3.1-pro-high` display text) are tracked as renames rather than simultaneous additions and deletions.

`agyp update` executes `agy update` and displays catalog diffs. `agyp usage` does not evaluate catalog drift; it renders whatever `agy usage` reports.

## Extension Guidelines

- **Adding a command**: Add a branch in `main()` and implement the corresponding handler function. Any command altering the live credential must execute `syncBack()` first and enforce `requireIdle()` unless `--force` is provided.
- **Do not add direct Google calls**: quota comes from the official `agy` CLI and identity comes from the user (`--email`), not from Google. A new feature that reads an OAuth token or calls `oauth2.googleapis.com`/Cloud Code would violate Antigravity section 6(a).
- **Adding platform support**: Implement platform-specific branches in `keyring.ts` (`get`, `set`, `del`, `backendName()`).
- **Usage tracking**: `agyp usage --json` and `agyp stats --json` provide programmatic access for external metrics collection or scheduled logging.
- **Automation**: `list`, `status`, `usage`, and `stats` all support the `--json` flag for integration into custom scripts.

## Distribution

`npm run build:macos` uses Bun's `--compile` to emit two standalone Mach-O binaries: `dist/macos/agyp-darwin-arm64` and `dist/macos/agyp-darwin-x64`. Each is ad-hoc signed (`codesign --sign -`) and accompanied by a SHA-256 file. The binaries embed Bun's runtime; they still spawn the system `agy` binary and call the macOS `security` command for Keychain access.

The `macOS binaries` GitHub workflow runs the same script on `macos-15`, runs `npm run test:integration` against both compiled binaries, uploads the artifacts, and attaches them to `v*` releases. It is packaging only: normal `npm` installs still run the compiled `dist/index.js` under Node.js.

## Testing Strategy

The test suite (`npm test`) validates core business logic: argument parsing, target resolution, fingerprint generation, credential blob parsing, official `agy usage` JSON parsing, quota scoring/ranking, sticky selection, cache behavior, temporary switch restore, and output formatting. Keyring operations use a file fallback in tests; no Google network call is made.

`npm run test:integration` runs `test/cli.integration.test.ts` after a build. It executes the built `dist/index.js` and, on macOS, the compiled binary for the host architecture with an isolated `HOME`; each must print the package version and complete `doctor`. Linux CI runs this after `npm run build`, and the macOS release workflow runs it after `npm run build:macos`.
