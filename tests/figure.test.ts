import { describe, expect, it } from 'vitest';
import { FIGURE_SCALE, figureTooLarge, MAX_FIGURE_SIDE, traceAxisTicks } from '../src/app/figure';
import { clockTimeAt } from '../src/app/time';

describe('figure export size guard', () => {
  it('accepts ordinary and large laptop windows', () => {
    expect(figureTooLarge(1400, 800)).toBe(false);
    expect(figureTooLarge(2400, 1400)).toBe(false);
  });

  it('refuses a side above the conservative canvas limit', () => {
    expect(figureTooLarge(MAX_FIGURE_SIDE / FIGURE_SCALE + 1, 100)).toBe(true);
    expect(figureTooLarge(100, MAX_FIGURE_SIDE / FIGURE_SCALE + 1)).toBe(true);
  });

  it('refuses a bitmap whose memory use is too large even when both sides fit', () => {
    expect(figureTooLarge(3000, 3000)).toBe(true);
  });
});

describe('trace clock axis ticks', () => {
  it('keeps end labels for windows from one second to five minutes', () => {
    const startMs = Date.UTC(2022, 0, 1, 22, 0, 0);
    for (const duration of [1, 5, 30, 300]) {
      const ticks = traceAxisTicks(55, duration, 220, 1, startMs);
      expect(ticks.length).toBeGreaterThanOrEqual(2);
      expect(ticks[0]).toMatchObject({ t: 55, x: 0, end: 'start' });
      expect(ticks[ticks.length - 1]).toMatchObject({ t: 55 + duration, x: 220, end: 'end' });
      expect(ticks.every((tick) => tick.x >= 0 && tick.x <= 220)).toBe(true);
    }
  });

  it('writes the real clock time at grid lines across midnight', () => {
    const startMs = Date.UTC(2022, 0, 1, 23, 59, 58);
    const ticks = traceAxisTicks(0, 5, 600, 1, startMs);
    expect(ticks.find((tick) => tick.t === 2)?.text).toBe('00:00:00');
    expect(ticks.find((tick) => tick.t === 4)?.text).toBe('00:00:02');
  });

  it('keeps interior labels on numbered trace grid lines', () => {
    const startMs = Date.UTC(2022, 0, 1, 22, 0, 0);
    const ticks = traceAxisTicks(55, 30, 600, 1, startMs);
    const interior = ticks.filter((tick) => !tick.end);
    expect(interior.length).toBeGreaterThan(0);
    expect(interior.every((tick) => Math.abs(tick.t / 5 - Math.round(tick.t / 5)) < 1e-9)).toBe(true);
  });

  it('writes fractional window ends to the tenth of a second', () => {
    const ticks = traceAxisTicks(67.5, 5, 600, 1, Date.UTC(2022, 0, 1, 22, 0, 0));
    expect(ticks[0].text).toBe('22:01:07.5');
    expect(ticks[ticks.length - 1].text).toBe('22:01:12.5');
  });

  it('never names a later second than the clock of the page', () => {
    const startMs = Date.UTC(2022, 0, 1, 22, 0, 0);
    for (const [start, text] of [[55.99, '22:00:55.9'], [55.96, '22:00:55.9'], [55.04, '22:00:55.0'], [0.7, '22:00:00.7'], [8.2, '22:00:08.2'], [56, '22:00:56']] as const) {
      const [first] = traceAxisTicks(start, 5, 600, 1, startMs);
      expect(first.text).toBe(text);
      expect(first.text.startsWith(clockTimeAt(startMs, start))).toBe(true);
    }
  });

  it('still writes an axis when the grid is off', () => {
    const ticks = traceAxisTicks(55, 30, 600, 0, Date.UTC(2022, 0, 1, 22, 0, 0));
    expect(ticks.length).toBeGreaterThanOrEqual(2);
  });

  it('falls back to recording time when no clock start is usable', () => {
    const ticks = traceAxisTicks(55, 5, 600, 1, Number.NaN);
    expect(ticks[0].text).toBe('0:00:55');
    expect(ticks[ticks.length - 1].text).toBe('0:01:00');
  });
});
