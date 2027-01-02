import { describe, expect, it } from 'vitest';
import { CHANNEL_GAIN_MAX, CHANNEL_GAIN_MIN, clampChannelGain, derivationKey, displayedBarScale, dragChannelGain, meaningfulChannelGain, stepChannelGain } from '../src/app/channels';

describe('per-channel scale arithmetic', () => {
  it('steps one channel by the same factor as the shared gain', () => {
    // By hand: 1 * 1.5 = 1.5, and 1 / 1.5 = 0.666...
    expect(stepChannelGain(1, true)).toBe(1.5);
    expect(stepChannelGain(1, false)).toBeCloseTo(2 / 3, 12);
    expect(stepChannelGain(2, true)).toBe(3);
    expect(stepChannelGain(2, false)).toBeCloseTo(4 / 3, 12);
  });

  it('uses 24 px of upward dragging for one larger step', () => {
    // By hand: 2 * 1.5 = 3; 48 px down is two divisions, 2 / (1.5 * 1.5) = 0.888...
    expect(dragChannelGain(2, -24)).toBe(3);
    expect(dragChannelGain(2, 48)).toBeCloseTo(8 / 9, 12);
    expect(dragChannelGain(1, 0)).toBe(1);
  });

  it('clamps to the shared gain limits', () => {
    expect(clampChannelGain(0)).toBe(CHANNEL_GAIN_MIN);
    expect(clampChannelGain(1000)).toBe(CHANNEL_GAIN_MAX);
    expect(clampChannelGain(Number.NaN)).toBe(1);
    expect(stepChannelGain(CHANNEL_GAIN_MAX, true)).toBe(CHANNEL_GAIN_MAX);
    expect(stepChannelGain(CHANNEL_GAIN_MIN, false)).toBe(CHANNEL_GAIN_MIN);
  });

  it('divides the base scale by both gains for the written bar value', () => {
    // By hand: 60 / (2 * 1.5) = 20.
    expect(displayedBarScale(60, 2, 1.5)).toBe(20);
    expect(displayedBarScale(60, 1, 1)).toBe(60);
  });

  it('treats a multiplier close to one as no per-row adjustment', () => {
    expect(meaningfulChannelGain(1)).toBe(1);
    expect(meaningfulChannelGain(1 + 1e-10)).toBe(1);
    expect(meaningfulChannelGain(1.5)).toBe(1.5);
  });

  it('keeps derivation keys stable across reference changes but distinct across bipolar rows', () => {
    const base = { label: 'C3', unit: 'uV', sampleRate: 100, plus: 2, minus: null as number | 'average' | null };
    expect(derivationKey(base)).toBe(derivationKey({ ...base }));
    expect(derivationKey(base)).toBe(derivationKey({ ...base, label: 'C3-Avg', minus: 'average' }));
    expect(derivationKey(base)).not.toBe(derivationKey({ ...base, label: 'C3-P3', minus: 3 }));
    expect(derivationKey(base)).not.toBe(derivationKey({ ...base, plus: 3 }));
  });
});
