# Contributing to agyp

Thank you for considering contributing to `agyp`.

## Development Setup

### Prerequisites

- Node.js 20 (>=20.12) or higher
- The Antigravity (`agy`) CLI installed and on your system `PATH`
- On Linux (GUI): `libsecret-tools` or `libsecret` installed
- On macOS: built-in Keychain (`security`), no extra package needed
- Optional, for standalone macOS binaries: Bun 1.4 or newer

### Getting Started

1. Clone the repository:
   ```bash
   git clone https://github.com/BadryansahBangsawan/agy-profiler.git
   cd agy-profiler
   ```

2. Install dependencies:
   ```bash
   npm install
   ```

3. Build and test:
   ```bash
   npm run typecheck
   npm test
   npm run build
   npm run test:integration
   ```
   The integration check runs the built CLI and, on macOS, a compiled binary for the host architecture. Run it after `npm run build` or `npm run build:macos`.

4. Build standalone macOS binaries (optional, requires Bun):
   ```bash
   npm run build:macos
   ```

## Development Guidelines

- **Zero runtime dependencies**: `agyp` relies strictly on Node.js built-in modules (`node:child_process`, `node:fs`, `node:crypto`, `node:os`, `node:path`). Do not add external runtime dependencies to `dependencies`.
- **Strict TypeScript**: Keep strict TypeScript typing enabled without `any`.
- **Testing**: All new commands, options, and logic must have accompanying unit tests in `test/`. User-visible entrypoint changes must keep `test/cli.integration.test.ts` passing via `npm run test:integration` after a build. CI runs `npm audit`, typecheck, the unit suite and the build on Linux and Windows, and the built-CLI check on Linux; the macOS release workflow runs the arm64 binary through `--version` and `doctor` and the x64 binary through `--version` under Rosetta on `macos-15`. Workflow actions are pinned to commit SHAs: when you add or update one, pin the full SHA and put the version in a comment.
- **Cross-platform compatibility**: Ensure changes do not break on Windows or Linux.
- **Docs**: Update `README.md` for user-facing behavior, `ARCHITECTURE.md` for internals, and `SECURITY.md` for reporting or keyring changes.
