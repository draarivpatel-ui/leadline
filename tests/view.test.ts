import { describe, expect, it } from 'vitest';
import { displayedView, markInView, pageStart } from '../src/app/view';

it('keeps the clock and cursor on the drawn samples while a pan and zoom are pending', () => {
  const win = { start: 10, duration: 30, channels: [], elapsedMs: 1 };
  const state = { start: 20, span: 5, win };
  const view = displayedView(state);
  expect(view.start).toBe(10);
  expect(view.start + view.duration / 2).toBe(25);
  expect(displayedView({ ...state, win: null })).toEqual({ start: 20, duration: 5 });
});

it('counts a mark as in view while any of its length is', () => {
  const view = { start: 10, duration: 10 };
  const at = (onset: number, duration: number | null) => markInView({ onset, duration }, view);
  expect(at(8, 5)).toBe(true);
  expect(at(5, 30)).toBe(true);
  expect(at(19, 5)).toBe(true);
  expect(at(8, 2)).toBe(false);
  expect(at(20, 5)).toBe(false);
  for (const none of [null, 0]) {
    expect(at(10, none)).toBe(true);
    expect(at(9.9, none)).toBe(false);
    expect(at(20, none)).toBe(false);
  }
});

describe('whole-page starts', () => {
  const duration = 240;
  it.each([10, 20, 30])('never skips signal on a %i s grid', (grid) => {
    for (let span = 5; span <= 120; span++) {
      const last = duration - span;
      for (let start = 0; start <= last; start++) {
        const end = start + span;
        const forward = pageStart(start, span, 1, grid, duration);
        expect(forward).toBeLessThanOrEqual(end + 1e-9);
        if (start < last) expect(forward).toBeGreaterThan(start);

        const backward = pageStart(start, span, -1, grid, duration);
        expect(backward + span).toBeGreaterThanOrEqual(start - 1e-9);
        if (start > 0) expect(backward).toBeLessThan(start);

        if (span % grid === 0) {
          const gridLines = Array.from({ length: Math.floor(last / grid) + 1 }, (_, k) => k * grid);
          if (gridLines.some((line) => line > start && line <= end)) expect(forward % grid).toBe(0);
          if (gridLines.some((line) => line < start && line + span >= start)) expect(backward % grid).toBe(0);
        }
      }
    }
  });

  it('keeps the old examples contiguous and on epoch lines', () => {
    expect(pageStart(18, 30, 1, 30, 240)).toBe(30);
    expect(pageStart(30, 30, 1, 30, 75)).toBe(45);
    expect(pageStart(31, 30, -1, 30, 240)).toBe(30);
    expect(pageStart(1, 30, -1, 30, 240)).toBe(0);
    expect(pageStart(18, 30, 1, 0, 240)).toBe(48);
  });

  it('moves a whole page from a start that is a rounding error beside an epoch line', () => {
    expect(pageStart(30.000000000000004, 30, -1, 30, 240)).toBe(0);
    expect(pageStart(29.999999999999996, 30, 1, 30, 240)).toBe(60);
  });
});
