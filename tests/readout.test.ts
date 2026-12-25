import { expect, it } from 'vitest';
import { fmtVal } from '../src/app/readout';

it('distinguishes an EEG signal in volts from zero and a recording gap', () => {
  expect(fmtVal(0.000025, 'V')).toBe('0.000025 V');
  expect(fmtVal(-0.0015, 'mV')).toBe('−0.0015 mV');
  expect(fmtVal(0, 'V')).toBe('0.00 V');
  expect(fmtVal(NaN, 'V')).toBe('');
});
