# agyp threat model

Written for 0.7.0 (2026-12-08); the ToS table is updated for 0.8.0 (2026-12-08) and the live credential's location for 0.8.1 (2026-12-16). Sources for every external fact are in
[research.md](research.md). The audit behind it was a source-only security review
(quick profile: one hunter wave, one coverage critic, one verifier per candidate) of
commit c7269da; it is a partial pass, not complete coverage.

## Assets

| Asset | Where it lives | Why it matters |
| --- | --- | --- |
| Refresh token of every saved account | OS keyring, service `agy-profiler`, account = email; fallback `~/.agy-profiler/secrets/<hex(email)>` (0600) only when the keyring refuses | Long-lived; whoever holds it uses that account's Antigravity entitlement until the owner revokes it |
| The live agy credential | OS keyring `gemini` / `antigravity` or `antigravity-unified` (agy 1.5.30+); `~/.gemini/antigravity-cli/antigravity-oauth-token[-unified]` only as agy's own fallback | The account agy runs as |
| Swap backups | Keyring accounts `agy-profiler:_switch` (during a quota check) and `_pending` (during a login) | A copy of the previous live credential |
| Vault index | `~/.agy-profiler/profiles.json` (0600): emails, labels, 16-hex fingerprints | Personal data, not a credential |
| Encrypted backups | Any file the owner names with `agyp backup` (0600) | Every refresh token, encrypted with the owner's passphrase |
| Release binaries | GitHub Releases | Code that handles every token |

## Actors

| Actor | What agyp does about it |
| --- | --- |
| Other OS users on the same machine | Vault files are 0600 in a 0700 folder; keychain items are per user. Out of reach. |
| Malware running as the owner | Out of scope for any CLI: it can run `/usr/bin/security`, which the keychain items trust, and read every file the owner can. The defence is not running it. |
| A stolen disk or a copied or backed-up home folder | The login keychain is encrypted with the owner's password. Since 0.7.0 agyp leaves no plaintext copy of the live token when the keyring works, and `doctor` names any plaintext fallback file. FileVault and encrypted backups cover the rest. |
| A planted executable (an untrusted folder the owner runs agyp from, a relative PATH entry) | Since 0.7.0 every helper starts by absolute path; agy, `secret-tool` and Chrome on Linux are found only in absolute PATH entries. |
| A compromised dependency or GitHub Action | Zero runtime dependencies; lockfile with integrity hashes, `npm ci`, `npm audit` and `npm audit signatures` in CI; actions pinned to commit SHAs; release binaries carry SLSA build provenance. |
| Someone who can replace release assets | `gh attestation verify` checks a signature that is not stored with the asset. The `.sha256` next to the binary only detects a broken download. |
| A shared screen or terminal recording | No command prints a token; backup passphrases are not echoed. `list`, `status` and the overview do show account emails. |
| Another local tool that writes agy's slot (e.g. OneBridge `ob-agy`) | Not an attacker, but a source of crossed accounts: tokens are attributed only by exact fingerprint, and a quota check refuses a token it did not install. |
| Google's anti-abuse systems | Not an attacker: the terms are the rule. See the ToS table below. |

## Entry points

- Command-line arguments (owner).
- Owner-writable files: `profiles.json`, `config.json`, `usage_stats.json`, `models.json`.
- Environment: `AGYP_HOME`, `GEMINI_CLI_DATA_DIR`, `PATH`, `AGY_CLI_FORCE_FILE_TOKEN_STORAGE`, `AGYP_ACCEPT_RISK`, `DEBUG`.
- Child processes and their output: keyring helpers, `ps`/`tasklist`, `agy usage --json`, `agy models`.
- Backup files given to `agyp restore`.
- The release workflow and the binaries it publishes.

## Audit checklist, before and after 0.7.0

| # | Hypothesis | Before (0.6.1) | 0.7.0 | Evidence |
| --- | --- | --- | --- | --- |
| 1 | A token passes on a command line (`ps`) | Disproved: writes go over stdin (`security -i`, `secret-tool store`, PowerShell stdin); reads return on stdout pipes | Same; helper stdout never reaches an error message | `src/keyring.ts`; `test/keyring_helpers.test.ts` |
| 2 | Secrets on disk outside the keyring | **Confirmed (low):** the live token file was written on every switch even with a working keyring; the vault fallback was silent | Fixed: file only when the keyring fails or file storage is forced, stale copy removed; fallback warns; `doctor` names plaintext files | `test/security.test.ts` "the live credential at rest", "plaintext fallbacks are visible" |
| 2 | Temp files, caches, logs, `--json`, crash output | Clean: atomic writes with random temp names that are removed on failure; caches hold quota only; agyp writes no logs; `--json` shows fingerprints only; `DEBUG` stacks hold no values | Same | Audit checks, `src/fsutil.ts` |
| 2 | Browser session after login | Sign-in opens in a Chrome guest window (`--guest`), which keeps no cookies once closed; agyp stores nothing from it | Same | `src/browser.ts` |
| 3 | PATH or shim hijack | **Needs validation on Windows:** helpers and agy started by bare name (cwd searched first on Windows); a relative PATH entry won on every platform (`which agy` returned a planted copy) | Fixed: absolute paths everywhere | `test/keyring_helpers.test.ts`, `test/security.test.ts` "the agy executable"; not run on Windows |
| 4 | Integrity: atomic writes, a lock, restore on failure | Atomic writes, O_EXCL lock and `_switch` restore held. **Confirmed (low):** a quota check could save an unsaved account's token over the probed profile | Fixed: install verified, only the installed fingerprint is saved | `test/security.test.ts` "quota checks never save an unknown account" |
| 5 | Recovery after a wiped keyring, a migrated Mac, a leaked token | No backup existed | `agyp backup` / `agyp restore` (scrypt + AES-256-GCM); token-leak procedure in SECURITY.md | `test/backup.test.ts` |
| 6 | Release integrity | **Needs validation:** tag-pinned actions with a workflow-wide write token; checksum from the same origin; codesign failure ignored | Fixed in the workflow: SHA pins, read-only build, separate publish job, provenance attestation, tag = version check, audit gate, fatal codesign, x64 run under Rosetta. `agyp update` updates agy only and installs nothing of its own. Notarization parked | `.github/workflows/macos-release.yml`; first attested release v0.7.0 |
| 7 | Guards | `--force` does not bypass the running-agy check (only `--ignore-running-agy`); `remove` deleted at once | `remove` asks, or needs `--yes`; `disable` is undone by `enable` (disabling the active account switches to another first) | `test/security.test.ts` "destructive commands confirm" |
| 8 | Privacy in the public repo | No emails or tokens in tracked files or history; fixtures use example.com; `HANDOFF.md` is local and excluded from git | Same | Audit grep of all commits |
| 9 | ToS risk | See below | Less switching, rate-limited full checks, one-time acknowledgement | `test/tos.test.ts` |

## ToS risk by behaviour

Terms: [Google Antigravity Additional Terms](https://antigravity.google/terms), sections 6(a)-(c).
Risk is the chance that the behaviour breaks the terms or triggers anti-abuse action.

| Behaviour | What the terms say | Risk | What agyp does |
| --- | --- | --- | --- |
| Stores agy's OAuth credential blob and moves it into agy's slot | 6(a) bans using credentials "(such as OAuth tokens)" in third-party software outside the official runtime. agyp never sends the token anywhere; the official runtime uses it. | Medium (gray area) | Unchanged, disclosed, accepted once by the owner |
| Reads quota through `agy usage --json` | Headless CLI use of the unmodified runtime is permitted | Low | Others cached 30 min instead of 5 |
| Installs other accounts briefly to read their quota (`usage --all`, `usage --refresh`, `use best --refresh`, `refresh`) | Not addressed; anti-abuse may read it as rotation | High | A live check of every account at most once per 30 min, with a warning; longer cache so `use best` reuses it |
| Switches to another account when the active one runs out (`use best`, `run best`) | One person, several accounts: not addressed by the terms; secondary reports say concurrent use looks like pooling | High | Only on the owner's command; sticky (switches only at the reserve); stays inside the label group; refuses while agy runs |
| Switch offered when agy is opened on an account at the reserve (launch check, 0.8.0) | Closest to the "automated account rotation" forum replies reject | High | One `[y/N]` per switch; same group only; cached quota only, no live probe of other accounts; capped at the group's eligible accounts minus one per 5 h; blocked while another agy or the Antigravity app runs or AI credits are on; never mid-session |
| Free trial accounts in automatic rotation | Google ToS: no fake accounts, no bypassing protective measures; trials have eligibility criteria | High | `agyp manual` keeps them out of every automatic pick; a recommendation, not enforced (the owner keeps trials auto-eligible and accepts the risk) |
| Continuing after a suspension signal | One appeal per account (forum moderator) | High | A failed `agy usage` reporting a ToS violation or suspension freezes every automatic pick until the owner runs `agyp accept-risk` |
| Background or scheduled switching | n/a | n/a | None exists: no timer, daemon or launch agent (checked in source) |
| Several people using one set of accounts | 6(c) bans sharing or pooling entitlements across users | Violation | Not supported; the notice says own accounts only |
| Modifies agy or proxies its model | 6(b) | None | agyp starts the unmodified agy; the browser shim only picks the browser for sign-in |

Every real switch is logged locally in `switch_log.jsonl` (0600, never sent) so the owner sees the pattern. Sources for the 0.8.0 rows are in [research.md §4](research.md#4-google-antigravity-terms).

Out of scope and not built: anything that would hide multi-account use from Google
(client or device fingerprint changes, IP or proxy rotation, human-like random timing,
header or user-agent masking, rate-limit evasion). None of it came up as a fix.

## Parked items

| Item | Why parked |
| --- | --- |
| Windows `CredDelete` failure still reports success | Needs a PowerShell change that cannot be tested on this Mac |
| `recoverPending` can restore `_switch` while agy runs; `_pending`/`_switch` copies of a removed account stay | Low; belongs to the `run`/`autorun` lock window that the audit deferred |
| A quota check of the active account still saves an unknown live token as that account | Changing it needs a decision on agy's own re-login flow |
| `requireIdle` treats a failing `ps` as "agy not running" | Low now that `ps` runs from `/bin/ps` |
| Browser shim files are reused without checking their content | Exploiting it needs write access to the 0700 vault |
| Notarization and GitHub immutable releases | A paid Apple Developer ID and a repository setting: owner decisions |
| Deferred audit units: `run`/`autorun` while the lock is released; `adopt` binding a typed email to the live token | Quick profile; a later audit run should cover them |
