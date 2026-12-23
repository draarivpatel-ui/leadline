import { describe, expect, it } from 'vitest';
import { fmtDuration, hms } from '../src/app/time';

describe('times on the page', () => {
  it('carries a rounded second into the minute and the hour', () => {
    expect([59.96, 119.97, 3599.99].map(hms)).toEqual(['0:01:00.0', '0:02:00.0', '1:00:00.0']);
    expect([59.999, 119.7].map(fmtDuration)).toEqual(['1 min', '2 min']);
  });

  it('keeps every other time as it was', () => {
    expect([0, 9, 24600, 12.34, 59.94, -5].map(hms)).toEqual(['0:00:00', '0:00:09', '6:50:00', '0:00:12.3', '0:00:59.9', '−0:00:05']);
    expect([0.5, 30, 59.99, 60, 90, 150.4].map(fmtDuration)).toEqual(['0.5 s', '30 s', '59.99 s', '1 min', '1 min 30 s', '2 min 30 s']);
  });
});
