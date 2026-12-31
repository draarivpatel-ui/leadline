import { describe, expect, it } from 'vitest';
import { CSS_PX_PER_MM, fixedSensitivityScale, measurementMatches, microvoltsPerUnit, parseMeasurement, parseMeasurementLength, pxPerMm, speedWindowSeconds } from '../src/app/clinical';
import { heartChannelLabel, heartScaleLabel } from '../src/core/montage';

describe('clinical scale arithmetic', () => {
  it('converts only known voltage spellings to microvolts', () => {
    expect(microvoltsPerUnit('uV')).toBe(1);
    expect(microvoltsPerUnit('µV')).toBe(1);
    expect(microvoltsPerUnit('μV')).toBe(1);
    expect(microvoltsPerUnit('UV')).toBe(1);
    expect(microvoltsPerUnit('mV')).toBe(1000);
    expect(microvoltsPerUnit('mv')).toBe(1000);
    expect(microvoltsPerUnit('V')).toBe(1_000_000);
    expect(microvoltsPerUnit('v')).toBe(1_000_000);
    expect(microvoltsPerUnit('volts')).toBe(1_000_000);
    expect(microvoltsPerUnit('microV')).toBe(1);
    expect(microvoltsPerUnit('millivolt')).toBe(1000);
    // What the eight characters of an EDF or BDF header leave of the two words.
    expect(microvoltsPerUnit('microvol')).toBe(1);
    expect(microvoltsPerUnit('millivol')).toBe(1000);
    expect(microvoltsPerUnit('')).toBeNull();
    expect(microvoltsPerUnit('DegC')).toBeNull();
    expect(microvoltsPerUnit('Boolean')).toBeNull();
    expect(microvoltsPerUnit('MV')).toBeNull();
  });

  it('makes ten microvolts at ten microvolts per millimetre exactly one nominal millimetre', () => {
    const scale = fixedSensitivityScale(100, CSS_PX_PER_MM, 1, 10);
    expect((100 / 2 / scale) * 10).toBeCloseTo(CSS_PX_PER_MM, 10);
  });

  it('cancels row height and converts millivolts before scaling', () => {
    for (const rowH of [18, 37, 100, 513]) {
      const scale = fixedSensitivityScale(rowH, CSS_PX_PER_MM, 1000, 10);
      expect((rowH / 2 / scale) * 0.01).toBeCloseTo(CSS_PX_PER_MM, 10);
    }
  });

  it('computes the seconds across a width at a paper speed', () => {
    expect(speedWindowSeconds(CSS_PX_PER_MM * 300, CSS_PX_PER_MM, 30)).toBeCloseTo(10, 12);
    expect(speedWindowSeconds(CSS_PX_PER_MM * 300, CSS_PX_PER_MM, 15)).toBeCloseTo(20, 12);
  });

  it('uses nominal millimetres unless a valid measurement matches the device pixel ratio', () => {
    const m = { cssPx: CSS_PX_PER_MM * 100, mm: 90, dpr: 2 };
    expect(pxPerMm(null, 2)).toBe(CSS_PX_PER_MM);
    expect(pxPerMm(m, 2)).toBeCloseTo(CSS_PX_PER_MM / 0.9, 12);
    expect(measurementMatches(m, 2.005)).toBe(true);
    expect(measurementMatches(m, 1.5)).toBe(false);
    expect(pxPerMm(m, 1.5)).toBe(CSS_PX_PER_MM);
  });

  it('uses the filtering rule for heart labels, including corpus-numbered leads', () => {
    expect(heartChannelLabel('ECG')).toBe(true);
    expect(heartChannelLabel('ECGL')).toBe(false);
    expect(heartChannelLabel('EKG1-REF')).toBe(true);
    expect(heartChannelLabel('ECG EKG2')).toBe(true);
    expect(heartChannelLabel('Decg')).toBe(false);
    expect(heartChannelLabel('EEG C3-REF')).toBe(false);
    expect(heartChannelLabel('EEG EKG1-REF')).toBe(true);
    expect(heartChannelLabel('ECG1')).toBe(true);
    expect(heartChannelLabel('ecg lead ii')).toBe(true);
    expect(heartChannelLabel('PRECORDIAL')).toBe(false);
  });

  it('uses a wider scale-only heart exception without changing the filtering label rule', () => {
    for (const label of ['ECG', 'ECG EKG2', 'Pulse ECG', 'POL ECG', 'EEG ECG', 'ECG1', 'EKG1-REF', 'EEG EKG1-REF', 'ecg lead ii']) {
      expect(heartScaleLabel(label), label).toBe(true);
    }
    for (const label of ['ECGL', 'Decg', 'EEG C3-REF', 'PRECORDIAL', 'X ECG1']) {
      expect(heartScaleLabel(label), label).toBe(false);
    }
    expect(heartChannelLabel('Pulse ECG')).toBe(false);
    expect(heartChannelLabel('POL ECG')).toBe(false);
  });

  it('accepts decimal commas and an optional mm unit for a ruler measurement', () => {
    expect(parseMeasurementLength('50')).toBe(50);
    expect(parseMeasurementLength('50,5')).toBe(50.5);
    expect(parseMeasurementLength('50.5 mm')).toBe(50.5);
    expect(parseMeasurementLength('50mm')).toBe(50);
    expect(parseMeasurementLength('abc')).toBeNaN();
    expect(parseMeasurementLength('50 cm')).toBeNaN();
  });

  it('refuses missing, malformed and impossible measurements', () => {
    expect(parseMeasurement(null)).toBeNull();
    expect(parseMeasurement('not json')).toBeNull();
    expect(parseMeasurement('{"cssPx":0,"mm":50,"dpr":1}')).toBeNull();
    expect(parseMeasurement('{"cssPx":200,"mm":0,"dpr":1}')).toBeNull();
    expect(parseMeasurement('{"cssPx":200,"mm":50,"dpr":99}')).toBeNull();
    expect(parseMeasurement('{"cssPx":200,"mm":50,"dpr":1}')).toEqual({ cssPx: 200, mm: 50, dpr: 1 });
  });
});
