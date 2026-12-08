import { describe, expect, it } from 'vitest';
import { bar, humanDuration, renderSnapshot } from '../src/render.js';
import { fractionOf, parseAgyUsage, usageScore } from '../src/usage.js';

const NOW = Date.parse('2026-12-05T12:00:00Z');

const OFFICIAL_USAGE = {
  command: {
    name: 'usage',
    data: {
      description: 'Within each group, models share a weekly limit and a 5-hour limit.',
      groups: [
        {
          name: 'Gemini Models',
          description: 'Models within this group: Gemini 4 Neon, Gemini 4 Carbon',
          buckets: [
            {
              id: 'gemini-weekly',
              name: 'Weekly Limit Remaining',
              window: 'weekly',
              remaining_fraction: 0.5,
              reset_time: '2026-12-12T06:05:14Z',
            },
            {
              id: 'gemini-5h',
              name: 'Five Hour Limit Remaining',
              window: '5h',
              remaining_fraction: 1,
              reset_time: '1970-01-01T00:00:00Z',
            },
          ],
        },
        {
          name: 'Claude and GPT models',
          buckets: [
            {
              id: '3p-weekly',
              name: 'Weekly Limit Remaining',
              window: 'weekly',
              // proto3 JSON omits a zero fraction
              reset_time: '2026-12-12T06:09:49Z',
            },
            {
              id: '3p-5h',
              name: 'Five Hour Limit Remaining',
              window: '5h',
              remaining_fraction: 1,
              reset_time: '1970-01-01T00:00:00Z',
            },
          ],
        },
      ],
    },
  },
};

describe('official agy usage parsing', () => {
  it('maps groups, buckets, fractions and resets', () => {
    const snapshot = parseAgyUsage(JSON.stringify(OFFICIAL_USAGE), 'a@b.com', NOW);

    expect(snapshot.email).toBe('a@b.com');
    expect(snapshot.source).toBe('agy-usage');
    expect(snapshot.models).toEqual([]);
    expect(snapshot.quotaGroups).toHaveLength(2);

    const gemini = snapshot.quotaGroups![0]!;
    expect(gemini.displayName).toBe('Gemini Models');
    expect(gemini.buckets[0]).toMatchObject({
      bucketId: 'gemini-weekly',
      displayName: 'Weekly Limit Remaining',
      window: 'weekly',
      remainingFraction: 0.5,
      resetTime: '2026-12-12T06:05:14Z',
    });
    expect(gemini.buckets[0]!.timeUntilResetMs).toBe(Date.parse('2026-12-12T06:05:14Z') - NOW);
    // A full bucket with a 1970 reset is not given a fake countdown.
    expect(gemini.buckets[1]!.resetTime).toBeUndefined();
    expect(gemini.buckets[1]!.timeUntilResetMs).toBeUndefined();

    const claude = snapshot.quotaGroups![1]!;
    // An omitted fraction with a future reset is the proto3 encoding of zero.
    expect(claude.buckets[0]!.remainingFraction).toBe(0);
    expect(claude.buckets[0]!.resetTime).toBe('2026-12-12T06:09:49Z');
  });

  it('finds JSON even when agy prints log chatter around it', () => {
    const output = `checking quota...\n${JSON.stringify(OFFICIAL_USAGE)}\nready`;
    const snapshot = parseAgyUsage(output, 'a@b.com', NOW);
    expect(snapshot.quotaGroups).toHaveLength(2);
  });

  it('throws when the command printed no JSON', () => {
    expect(() => parseAgyUsage('not signed in', 'a@b.com', NOW)).toThrow(/did not print JSON/);
  });

  it('reports the lowest live bucket as the binding score', () => {
    const snapshot = parseAgyUsage(JSON.stringify(OFFICIAL_USAGE), 'a@b.com', NOW);
    expect(usageScore(snapshot, NOW)).toMatchObject({
      fraction: 0,
      group: 'Claude and GPT models',
      window: 'weekly',
      resetMs: Date.parse('2026-12-12T06:09:49Z') - NOW,
    });
  });

  it('treats a group with no fractions as unmetered', () => {
    const snapshot = parseAgyUsage(
      JSON.stringify({
        command: { data: { groups: [{ name: 'Unmetered', buckets: [{ id: 'u', name: 'No limit' }] }] } },
      }),
      'a@b.com',
      NOW,
    );
    expect(usageScore(snapshot)).toEqual({ fraction: 1 });
  });

  it('falls back to legacy per-model snapshots', () => {
    const snapshot = {
      email: 'a@b.com',
      models: [
        { label: 'Gemini', modelIds: ['g'], remainingPercentage: 0.3, isExhausted: false, timeUntilResetMs: 60_000 },
        { label: 'Claude', modelIds: ['c'], remainingPercentage: 0.8, isExhausted: false },
      ],
    };
    expect(usageScore(snapshot)).toMatchObject({ fraction: 0.3, resetMs: 60_000 });
  });

  it('parses fractions and treats reset-only buckets as zero', () => {
    expect(fractionOf({ remaining_fraction: 0.2 }, NOW)).toBe(0.2);
    expect(fractionOf({ reset_time: '2026-12-06T00:00:00Z' }, NOW)).toBe(0);
    expect(fractionOf({ reset_time: '2020-01-01T00:00:00Z' }, NOW)).toBeUndefined();
    expect(fractionOf({}, NOW)).toBeUndefined();
  });
});

describe('render helpers', () => {
  it('formats durations', () => {
    expect(humanDuration(0)).toBe('now');
    expect(humanDuration(30_000)).toBe('<1m');
    expect(humanDuration(45 * 60_000)).toBe('45m');
    expect(humanDuration(4 * 3_600_000 + 41 * 60_000)).toBe('4h 41m');
    expect(humanDuration(50 * 3_600_000)).toBe('2d 2h');
  });

  it('draws a fixed-width bar and clamps out-of-range input', () => {
    const strip = (s: string) => s.replace(/[^█░]/g, '');
    expect(strip(bar(0.5, 10))).toBe('█████░░░░░');
    expect(strip(bar(-1, 4))).toBe('░░░░');
    expect(strip(bar(2, 4))).toBe('████');
    expect(strip(bar(NaN, 10))).toBe('░░░░░░░░░░');
  });

  it('renders official quota groups', () => {
    const snapshot = parseAgyUsage(JSON.stringify(OFFICIAL_USAGE), 'user@gmail.com', NOW);
    const rendered = renderSnapshot(snapshot);

    expect(rendered).toContain('user@gmail.com');
    expect(rendered).toContain('Gemini Models');
    expect(rendered).toContain('Weekly Limit Remaining');
    expect(rendered).toContain('50%');
    expect(rendered).toContain('Claude and GPT models');
    expect(rendered).toContain('EXHAUSTED');
    expect(rendered).not.toContain('n/a');
  });
});
