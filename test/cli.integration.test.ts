import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as { version: string };

function run(file: string, args: string[]): string {
  const home = mkdtempSync(join(tmpdir(), 'agyp-integration-'));
  try {
    return execFileSync(file, args, {
      cwd: ROOT,
      encoding: 'utf8',
      timeout: 30_000,
      env: { ...process.env, HOME: home, USERPROFILE: home, AGYP_VERSION: '' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

function expectWorks(file: string, prefix: string[] = []): void {
  expect(run(file, [...prefix, '--version']).trim()).toBe(`agyp ${pkg.version}`);

  const doctor = run(file, [...prefix, 'doctor']);
  expect(doctor).toMatch(/keyring:|storage:/);
  expect(doctor).toContain('agy binary:');
  expect(doctor).toContain('vault:');
  expect(doctor).toContain('min remaining:');
  expect(doctor).toContain('secrets stored');
}

const distEntry = join(ROOT, 'dist', 'index.js');
const macBinary = join(ROOT, 'dist', 'macos', `agyp-darwin-${process.arch}`);

describe('built CLI', () => {
  it.skipIf(!existsSync(distEntry))('prints its version and passes doctor', () => {
    expectWorks(process.execPath, [distEntry]);
  });
});

describe('compiled macOS binary', () => {
  it.skipIf(process.platform !== 'darwin' || !existsSync(macBinary))(
    'prints its version and passes doctor',
    () => {
      expectWorks(macBinary);
    },
  );
});
