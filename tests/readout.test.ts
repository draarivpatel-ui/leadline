import { expect, it } from 'vitest';
import { fmtVal, fmtRate } from '../src/app/readout';

it('distinguishes an EEG signal in volts from zero and a recording gap', () => {
  expect(fmtVal(0.000025, 'V')).toBe('0.000025 V');
  expect(fmtVal(-0.0015, 'mV')).toBe('−0.0015 mV');
  expect(fmtVal(0, 'V')).toBe('0.00 V');
  expect(fmtVal(NaN, 'V')).toBe('');
});

it('shows noise around zero as zero, and never an exponent', () => {
  expect(fmtVal(1e-9, 'µV')).toBe('0.00 µV');
  expect(fmtVal(-0.001, 'µV')).toBe('0.00 µV');
  expect(fmtVal(-1e-9, 'V')).toBe('0.00 V');
  expect(fmtVal(-0.0000025, 'V')).toBe('−0.0000025 V');
  expect(fmtVal(5e-7, 'V')).toBe('0.0000005 V');
  expect(fmtVal(0.0999, 'mV')).toBe('0.100 mV');
  expect(fmtVal(0.05, 'µV')).toBe('0.05 µV');
  expect(fmtVal(0.1, 'mV')).toBe('0.10 mV');
  expect(fmtVal(-0, 'V')).toBe('0.00 V');
});

it('keeps the fallback decimals for a unit spelled like an object property', () => {
  // toString and valueOf fit the 8-byte unit field and sit on Object.prototype, so a plain object lookup
  // reads them as functions and the decimals become NaN instead of the fallback two.
  expect(fmtVal(0.05, 'toString')).toBe('0.05 toString');
  expect(fmtVal(0.05, 'valueOf')).toBe('0.05 valueOf');
});

it('writes sample rates without endless digits', () => {
  // ResMed stores a checksum once in each record of 60 s; ds003574 of OpenNeuro has 1000 samples in 0.888 s.
  expect([1 / 60, 1000 / 0.888, 256, 0.5, 16384].map(fmtRate)).toEqual(['0.0166667 Hz', '1126.13 Hz', '256 Hz', '0.5 Hz', '16384 Hz']);
});

it('uses the same precision for every spelling of a voltage unit', () => {
  for (const unit of ['V', 'Volts', 'volt', 'v']) expect(fmtVal(0.00004, unit)).toBe(`0.000040 ${unit}`);
  for (const unit of ['mV', 'millivol']) expect(fmtVal(0.004, unit)).toBe(`0.0040 ${unit}`);
});
