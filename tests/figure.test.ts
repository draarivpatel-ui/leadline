import { describe, expect, it } from 'vitest';
import { FIGURE_SCALE, figureTooLarge, MAX_FIGURE_SIDE } from '../src/app/figure';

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
