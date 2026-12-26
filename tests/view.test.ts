import { expect, it } from 'vitest';
import { displayedView, markInView } from '../src/app/view';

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
