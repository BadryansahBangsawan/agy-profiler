# Security research for agyp

Research done on 2026-12-08 before the 0.7.0 hardening. Each section lists what the
sources say, then what agyp does with it. Official documentation comes first; secondary
sources are marked as such and were not treated as fact on their own.

## 1. OS keyrings driven from a CLI

### macOS Keychain (`security`)

- `security add-generic-password ... -w <password>` puts the secret on the command line,
  where any local process can read it from the process table (`ps`). `security -i` reads
  commands from standard input instead, so the secret never appears in argv. Reference:
  [`security(1)` on ss64](https://ss64.com/mac/security.html); the argv exposure is described in
  [this note on keychain passwords in shell scripts](https://gist.github.com/scoutman57/c775492b445f4ccdc4b80014216ea543).
- `find-generic-password -w` prints only the secret to standard output, which agyp reads
  through a pipe.
- An item that `security` creates trusts `/usr/bin/security` in its access-control list, so
  any process running as the same user can read it by calling that binary. `-A` would allow
  every application without a prompt and is described as insecure; `-T <app>` adds trusted
  applications. The Keychain protects against other OS users and against a copied disk (the
  login keychain is encrypted with the user's password); it does not protect against malware
  that already runs as the owner. ([ss64](https://ss64.com/mac/security.html))
- zalando/go-keyring, which `agy` and other Go CLIs use, takes the same approach: it pipes
  `add-generic-password` to `security -i` and hex-encodes the secret with a `go-keyring-encoded:`
  prefix. ([keyring_darwin.go](https://github.com/zalando/go-keyring/blob/master/keyring_darwin.go))

**agyp:** writes with `security -i` over stdin, hex-encoded with the go-keyring prefix, never
with `-A`. Reads use `-w`. Nothing secret is in argv (audit check, `src/keyring.ts`).

### Linux Secret Service (`secret-tool`)

- `secret-tool store` reads the secret from standard input; `lookup` prints it to standard
  output. ([secret-tool(1), Arch man page](https://man.archlinux.org/man/core/libsecret/secret-tool.1.en),
  [mankier](https://www.mankier.com/1/secret-tool))

**agyp:** pipes the secret on stdin.

### Windows Credential Manager

- A generic credential written with `CredWrite` and `Persist = CRED_PERSIST_LOCAL_MACHINE` (2)
  survives logoff and is readable by the same user's other logon sessions on that machine;
  the blob is protected with DPAPI per user.
  ([CREDENTIALW](https://learn.microsoft.com/en-us/windows/win32/api/wincred/ns-wincred-credentialw))
- Child-process lookup: libuv, which Node uses, searches the **current directory before PATH**
  for a bare executable name on Windows
  ([libuv `src/win/process.c` search_path comment](https://git.stg.centos.org/source-git/libuv/blob/70c8fc7806dbdffcd346418faa460e9adc0fdecd/f/src/win/process.c)).
  Windows itself lets `NoDefaultCurrentDirectoryInExePath` remove the current directory from
  the search ([NeedCurrentDirectoryForExePathW](https://learn.microsoft.com/windows/win32/api/processenv/nf-processenv-needcurrentdirectoryforexepathw)),
  but no source found shows libuv honouring it. Since CVE-2024-27980, Node refuses to spawn
  `.cmd`/`.bat` files without `shell: true`
  ([nodejs/node#52554](https://github.com/nodejs/node/issues/52554)), so a planted `.exe` is
  the realistic case.

**agyp:** the secret goes to PowerShell on stdin (base64), never in argv or the environment.
Until 0.7.0 PowerShell was started by bare name; 0.7.0 starts every helper by absolute path
(`%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe`, `/usr/bin/security`) so the
current directory and PATH cannot substitute it. This was not tested on a Windows machine.

## 2. OAuth refresh tokens held by a CLI

- Google: "Store tokens securely at rest and never transmit them in plain text"; use the
  platform's secure store (Keychain Services on Apple platforms, Credential Locker on
  Windows); "Revoke tokens as soon as they are no longer needed and delete them permanently
  from your systems".
  ([OAuth 2.0 best practices](https://developers.google.com/identity/protocols/oauth2/resources/best-practices))
- A native app's client secret is not confidential (RFC 8252 §8.5); refresh tokens for public
  clients must be sender-constrained or rotated (RFC 9700 §2.2.2). Google's installed-app flow
  returns a refresh token on the first code exchange; a refresh returns a new access token,
  and the `refresh_token` field is documented as returned only on the initial exchange
  ([OAuth for desktop apps](https://developers.google.com/identity/protocols/oauth2/native-app),
  [OpenID Connect reference](https://developers.google.com/identity/openid-connect/reference)).
  agyp therefore treats a different refresh token after a quota check as a different account,
  not as a rotation (see the finding on `persistLiveFor`).
- Keep secrets in memory only as long as needed; never write them to logs, temp files or error
  messages ([OWASP Secrets Management Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/Secrets_Management_Cheat_Sheet.html)).
- Revocation by the account owner: Google Account → Security → "Your connections to
  third-party apps & services" (or [myaccount.google.com/connections](https://myaccount.google.com/connections)),
  select the app, "Delete all connections" / "Remove access", confirm.
  ([Manage connections between your Google Account and third parties](https://support.google.com/accounts/answer/13533235))
- When a refresh token stops working: the user revoked access; it was unused for six months;
  the user changed the password "and the refresh token contains Gmail scopes" (so a password
  change alone does not revoke an Antigravity token); more than 100 live refresh tokens for
  one account and client, where a new one "automatically invalidates the oldest refresh token
  without warning". ([Using OAuth 2.0, "Refresh token expiration"](https://developers.google.com/identity/protocols/oauth2))
  For agyp this means: revoke, don't just change the password, after a leak; an account left
  unused for six months needs a new login; a backup holds tokens that later expire.

**agyp:** tokens live in the OS keyring; no command prints a token (only a 16-hex
fingerprint); errors never include the blob; no temp files (writes are atomic 0600 files
with a random temp name in the same folder). The remaining plaintext copies, the live token
file and the file fallback, are handled in 0.7.0 (see the threat model). Shell history holds
only emails and labels, never tokens. agyp does not keep crash dumps; a Node or Bun crash
prints a stack trace without variable values.

### How agy itself stores its credential (local observation, agy 1.5.x on macOS)

- The agy binary contains a composite token storage (keyring first, file fallback): symbols
  `compositeTokenStorage.loadFromKeyring`, `fallbackSaveTokenToFile`, `mirrorUpdateToFileToken`,
  `healKeyringTokenFromFile`, `forceFileFromEnv`, and the variable
  `AGY_CLI_FORCE_FILE_TOKEN_STORAGE`.
- agy's own logs on the owner's Mac show `ChainedAuth: authenticated via keyring (effective:
  keyring)` on every run, so agy reads the keyring entry, not the file, when the keyring works.
- agy may still mirror an update into an existing token file. agyp 0.7.0 removes the file
  when the keyring write succeeds; if agy recreates it, that copy is agy's, and `agyp doctor`
  reports it.

### The unified sign-in slot (agy 1.5.30+, added for 0.8.1)

Google's changelog and docs do not describe this storage; it is observed behaviour, and the
sources are other open-source tools that tested the released agy:

- [aisw PR 317](https://github.com/burakdede/aisw/pull/317): slot selection by marker,
  version and `AGY_UNIFIED_LOGIN`, reproduced with agy 1.5.29 and 1.5.30 on macOS and Linux.
- [orca PR 67122](https://github.com/stablyai/orca/pull/67122): disassembly and live checks of
  1.5.30; the marker alone decides, even when the other slot holds a credential; the keyring
  marker is in `~/.gemini`, the file-storage marker is next to the token files.
- [caam PR 2](https://github.com/khdegraaf/coding_agent_account_manager/pull/2): the same slot
  choice from the blob's `unified` field, checked live with 1.5.31 on macOS.
- [magpie issue 10326](https://github.com/yetone/magpie/issues/10326): blob shape, and a refresh
  with the older OAuth client failing with `unauthorized_client`.

Local observation (macOS, agy 1.5.31, 2026-12-16): without the marker agy signed in from
`antigravity`; after a new Google sign-in the keychain held `antigravity-unified` and the
marker existed. agyp 0.8.0 read only `antigravity`, so `agyp login` reported "no new sign-in
detected" and put the previous account back. When agy changes its storage again, compare the
keychain entry names (never their values) before and after a sign-in.

## 3. Supply chain for an unsigned macOS binary

- Pin actions to a full-length commit SHA; tags can be moved. Give `GITHUB_TOKEN` the least
  permission per job.
  ([Security hardening for GitHub Actions](https://docs.github.com/en/actions/security-for-github-actions/security-guides/security-hardening-for-github-actions))
- Artifact attestations: `actions/attest` (successor of `actions/attest-build-provenance`) with
  `id-token: write`, `attestations: write`, `contents: read`; users verify with
  `gh attestation verify <file> -R <owner>/<repo>`.
  ([Using artifact attestations](https://docs.github.com/en/actions/how-tos/secure-your-work/use-artifact-attestations/use-artifact-attestations),
  [actions/attest-build-provenance](https://github.com/actions/attest-build-provenance))
- Immutable releases lock a release's assets and tag once published; create the release as a
  draft, attach assets, then publish. It is a repository setting, off by default.
  ([Immutable releases](https://docs.github.com/en/code-security/concepts/supply-chain-security/immutable-releases),
  [Preventing changes to your releases](https://docs.github.com/en/code-security/how-tos/secure-your-supply-chain/establish-provenance-and-integrity/prevent-release-changes))
- `npm ci` installs exactly the lockfile and fails on a mismatch; `npm audit` reports known
  vulnerabilities and `npm audit signatures` checks registry signatures.
  ([npm ci](https://docs.npmjs.com/cli/v10/commands/npm-ci), [npm audit](https://docs.npmjs.com/cli/v10/commands/npm-audit))
- Code signing: Gatekeeper trusts software signed with a Developer ID certificate and
  notarized by Apple; notarization needs the hardened runtime (`codesign --options runtime
  --timestamp`) and `notarytool`. A bare Mach-O cannot be stapled, so Gatekeeper checks it
  online. ([Developer ID](https://developer.apple.com/developer-id/),
  [Notarizing macOS software](https://developer.apple.com/documentation/security/notarizing-macos-software-before-distribution),
  [Bun: codesign a single-file executable](https://bun.com/docs/guides/runtime/codesign-macos-executable),
  [Apple forum: Gatekeeper and command-line tools](https://developer.apple.com/forums/thread/757647))
  A Developer ID costs a paid Apple Developer membership; that is an owner decision.

**agyp 0.7.0:** actions pinned to SHAs; read-only build job and a separate publish job with
`contents: write`; build provenance attestation; `npm audit` gate; codesign failure stops the
build; the tag must match `package.json`. Notarization and immutable releases are parked for
the owner (paid membership; repository setting).

## 4. Google Antigravity terms

Source: [Google Antigravity Additional Terms](https://antigravity.google/terms) (the page shows
no last-updated date; news reports date the current text to 1 December 2026:
[sulat.com](https://news.sulat.com/2026/12/01/antigravity-terms-update/),
[Android Authority](https://androidauthority.com/google-antigravity-terms-changes-account-ban-3741555),
[InfoWorld](https://infoworld.com/article/4255695/google-limits-antigravity-bans-to-the-coding-tool-spells-out-banned-agent-setups)).

- 6(a): no use of Antigravity entitlements or credentials "(such as OAuth tokens)" in
  third-party software "outside the official Antigravity runtime".
- 6(b): no "modifying or bypassing the Antigravity runtime", no use of the harness as a raw
  model proxy.
- 6(c): no "sharing, pooling, or reselling individual entitlements across multiple users".
- Permitted: the unmodified harness through a third-party UI or ACP, calling it as a tool or
  subagent, headless CLI use, custom agents, MCP servers, skills, hooks and plugins.
- Enforcement: a violation "may result in suspension of your Antigravity access with an
  appeal path for re-enablement" and "will have no impact on your broader Google account".
- The terms say nothing about one person holding several accounts or switching between them.

Secondary, not verified against an official Google statement: forum replies attributed to
Google support say several accounts used **concurrently** on one host look like pooling or
rotation to automated anti-abuse systems, while one person signing out of one paid account
and into another through the official sign-in flow is acceptable; users report suspensions
after rapid switching. ([flaviocopes.com](https://flaviocopes.com/google-ai-account-bans/),
[yage.ai](https://yage.ai/share/google-antigravity-ban-boundary-en-20261204.md),
[Google AI forum thread](https://discuss.ai.google.dev/t/account-suspended-403-tos-on-antigravity-gemini-cli-appeal-submitted-seeking-escalation/141157))

What this means for agyp, behaviour by behaviour, is in the ToS table of the
[threat model](threat-model.md#tos-risk-by-behaviour). The direction taken in 0.7.0 is to do
less: fewer live quota probes, a slower `usage --all`, no switching without a command, and a
one-time acknowledgement of the risk. Anything that would hide multi-account use from Google
(fingerprint or client spoofing, IP rotation, human-like timing jitter, header masking) is out
of scope and was not built.

### Switching at launch (0.8.0)

Further forum replies, none from a flagged Google employee: a moderator (July 2026) wrote that
"switching between two active, paid accounts to manage token usage is not considered a
violation" and warned against secondary accounts from a "discounted or shared pool"
([forum 174378](https://discuss.ai.google.dev/t/is-switching-google-antigravity-accounts-a-tos-violation/174378)).
Google-voiced replies without a staff flag accept manual switching between paid accounts
"without automated account-rotation scripts"
([forum 190436](https://discuss.ai.google.dev/t/google-antigravity-using-two-separate-paid-google-ai-pro-accounts/190436))
and call an orchestrator that rotates Pro accounts "to bypass quota limits" a violation
([forum 185460](https://discuss.ai.google.dev/t/one-person-several-paid-google-ai-pro-accounts-may-a-local-orchestrator-use-them-with-the-official-agy-cli/185460)).
Two later requests for a ruling on manual switching (30 November and 5 December 2026) have
no answer.

Free trials carry more risk: the general [Google Terms of Service](https://policies.google.com/terms?hl=en)
forbid "creating fake accounts" and "bypassing our systems or protective measures", the
[Google One terms](https://one.google.com/terms-of-service?hl=en) set "eligibility criteria" for
trials, and other providers limit one person to one free account
([GitHub ToS](https://docs.github.com/en/site-policy/github-terms/github-terms-of-service)).

So the launch check offers a switch only with one `[y/N]` per switch, inside the account's
group, from cached quota, under a per-group cap; free trial accounts can be marked manual-only; and a
suspension signal freezes every automatic pick. The official ways to get more quota (AI credit
overages with `"useG1Credits": true`, or a plan upgrade) are named when no account is left.
