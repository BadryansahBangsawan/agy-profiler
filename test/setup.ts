/**
 * Every test file starts with its own temporary vault and agy data dir, so a test that forgets
 * to isolate itself can never write the owner's real ~/.agy-profiler or live agy token file.
 * Tests that stub these variables themselves still override this default.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll } from 'vitest';

const root = mkdtempSync(join(tmpdir(), 'agyp-test-home-'));
process.env.AGYP_HOME = join(root, 'vault');
process.env.GEMINI_CLI_DATA_DIR = join(root, 'agy');
// agy's marker for its unified sign-in sits in the home folder (~/.gemini), whatever the data dir is.
process.env.HOME = root;
process.env.USERPROFILE = root;
delete process.env.AGY_UNIFIED_LOGIN;

afterAll(() => rmSync(root, { recursive: true, force: true }));

// The one-time risk acknowledgement is tested in tos.test.ts; every other test has accepted it.
process.env.AGYP_ACCEPT_RISK = '1';
