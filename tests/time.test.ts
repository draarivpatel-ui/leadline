import { describe, expect, it } from 'vitest';
import { fmtBytes, fmtDuration, hms } from '../src/app/time';

describe('times on the page', () => {
  it('carries a rounded second into the minute and the hour', () => {
    expect([59.96, 119.97, 3599.99].map(hms)).toEqual(['0:01:00.0', '0:02:00.0', '1:00:00.0']);
    expect([59.999, 119.7].map(fmtDuration)).toEqual(['1 min', '2 min']);
  });

  it('keeps every other time as it was', () => {
    expect([0, 9, 24600, 12.34, 59.94, -5].map(hms)).toEqual(['0:00:00', '0:00:09', '6:50:00', '0:00:12.3', '0:00:59.9', '−0:00:05']);
    expect([0.5, 30, 59.99, 60, 90, 150.4].map(fmtDuration)).toEqual(['0.5 s', '30 s', '59.99 s', '1 min', '1 min 30 s', '2 min 30 s']);
  });

  it('formats small file sizes in B or KB and carries into MB without 1024.0 KB', () => {
    expect([0, 512, 1023, 1024, 18432, 1048575, 1048576, 2621440].map(fmtBytes)).toEqual([
      '0 B',
      '512 B',
      '1023 B',
      '1.0 KB',
      '18.0 KB',
      '1.0 MB',
      '1.0 MB',
      '2.5 MB',
    ]);
  });
});
