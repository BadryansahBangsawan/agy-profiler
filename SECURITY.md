# Security Policy

## Reporting a vulnerability

`agyp` holds Google OAuth refresh tokens, so reports are taken seriously.

Please **do not open a public issue**. Use **Report a vulnerability** under the repository's
**Security** tab (GitHub private vulnerability reporting). Include:

- what an attacker can do, and what they need first (local account, a file they can write, ...);
- steps or code to reproduce it, with fake accounts and tokens only;
- a proposed fix, if you have one.

You will get an acknowledgement within 48 hours, then updates on the fix and release.
Only the latest release receives fixes.

## Threat model in short

Full version: [docs/security/threat-model.md](docs/security/threat-model.md); sources:
[docs/security/research.md](docs/security/research.md).

- **What is protected:** the refresh token of every saved account, agy's live credential, and
  the encrypted backups you make.
- **Where tokens live:** in the OS keyring (macOS Keychain, Linux Secret Service, Windows
  Credential Manager). `agyp` writes a token to a file only when the keyring refuses it; that
  file is owner-only (0600 in a 0700 folder), `agyp` prints a warning when it happens, and
  `agyp doctor` lists such files. `agyp` sends no token anywhere: quota comes from the official
  `agy usage --json`.
- **What is in reach:** other users on the machine, a copied or stolen disk, a planted
  executable in an untrusted folder or a relative `PATH` entry, a tampered release download.
  `agyp` starts every helper (`security`, `secret-tool`, PowerShell, `ps`, `tasklist`, agy) by
  absolute path.
- **What is out of reach:** malware already running as you. It can ask the keyring for the same
  items `agyp` can. Keep the machine clean and the disk encrypted (FileVault, BitLocker, LUKS).
- **Account risk:** switching accounts carries a terms risk with Google, which no code change
  removes. See README "Terms and risk".

## If a token leaks

A leaked refresh token works until you revoke it. Changing the Google password does not always
revoke OAuth tokens, so revoke the app's access directly:

1. Open [myaccount.google.com/connections](https://myaccount.google.com/connections) as the
   affected account, select the Antigravity entry, and remove its access
   ([Google help](https://support.google.com/accounts/answer/13533235)). This revokes every
   token Antigravity holds for that account, including the copies in agy and `agyp`.
2. Delete the dead credential from `agyp`: `agyp remove <account> --yes`
3. Sign in again and save the new token: `agyp login <label> --email <address>`
4. If the leak came from a backup file, delete that file and make a new backup (below).

If you do not know which account leaked, repeat the steps for each one. Also check
[myaccount.google.com/security](https://myaccount.google.com/security) for sign-ins you do not
recognise.

## Backups

`agyp backup <file>` writes every saved account into one file encrypted with a passphrase you
type (at least 12 characters; scrypt and AES-256-GCM). `agyp restore <file>` puts the accounts
back into the keyring without touching the account agy is using. Keep the file off shared
folders; anyone with the file and the passphrase holds every account. Make a new backup after
you add or re-login an account: tokens in an old backup stop working once Google expires or you
revoke them.

## Verifying a release binary

Release binaries from v0.7.0 carry a signed build-provenance attestation. Check it before you
run a downloaded binary:

```bash
gh attestation verify agyp-darwin-arm64 -R BadryansahBangsawan/agy-profiler
```

The `.sha256` file next to each binary only detects a damaged download: it comes from the same
place as the binary.
