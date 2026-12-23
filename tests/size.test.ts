import { describe, expect, it } from 'vitest';
import { formatFileSize } from '../src/app/size';

describe('file sizes on the page', () => {
  it('shows small files in KB', () => {
    expect([0, 512, 1024, 18432, 51200, 1048524].map(formatFileSize)).toEqual([
      '0.0 KB',
      '0.5 KB',
      '1.0 KB',
      '18.0 KB',
      '50.0 KB',
      '1023.9 KB',
    ]);
  });

  it('switches to MB at 1 MB and carries values that round up to 1024.0 KB', () => {
    expect([1048525, 1048575, 1048576, 1572864, 12582912].map(formatFileSize)).toEqual([
      '1.0 MB',
      '1.0 MB',
      '1.0 MB',
      '1.5 MB',
      '12.0 MB',
    ]);
  });
});
