# Security Policy

## Reporting Security Issues

Because `agyp` manages credentials and interfaces with OS keyrings (Windows Credential Manager, Linux Secret Service, and macOS Keychain), reports of potential vulnerabilities are taken seriously.

`agyp` does not send Antigravity OAuth tokens to Google; quota comes from the official `agy usage --json` command. The highest-risk surfaces are the OS keyring, temporary credential switching, and parsing the official JSON output.

If you discover a security vulnerability, please **do not open a public issue**. Use the "Report a vulnerability" button under the **Security** tab of the repository, or open a minimal issue asking for a private reporting channel without including exploit details.

Please provide:
- A description of the issue and potential impact
- Detailed steps or code to reproduce the vulnerability
- Any proposed remediation, if available

You will receive an acknowledgment within 48 hours, followed by updates on the fix and release timeline.
