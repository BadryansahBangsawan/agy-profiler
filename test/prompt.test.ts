/**
 * The [y/N] question of the launch check: only an explicit yes switches; EOF (Ctrl-D) is a no.
 */
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { confirm } from '../src/prompt.js';

afterEach(() => vi.restoreAllMocks());

describe('confirm', () => {
  it('yes is yes', async () => {
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const input = new PassThrough();
    const answer = confirm('Switch?', input);
    input.write('y\n');
    expect(await answer).toBe(true);
  });

  it('EOF (Ctrl-D) at the question counts as no', async () => {
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const input = new PassThrough();
    const answer = confirm('Switch?', input);
    input.end();
    expect(await answer).toBe(false);
  });
});
