/** Arithmetic and identity for per-row display adjustments. No view state lives here. */
export const CHANNEL_GAIN_MIN = 1 / 16;
export const CHANNEL_GAIN_MAX = 64;
export const CHANNEL_GAIN_STEP = 1.5;
/** Vertical pointer movement that multiplies or divides one row's gain by the keyboard step. */
export const CHANNEL_DRAG_PX_PER_STEP = 24;
const SAME_AS_ONE = 1e-9;

export function clampChannelGain(gain: number): number {
  if (!Number.isFinite(gain)) return 1;
  return Math.min(CHANNEL_GAIN_MAX, Math.max(CHANNEL_GAIN_MIN, gain));
}

/** One keyboard step larger or smaller, clamped to the same range as the shared gain. */
export function stepChannelGain(gain: number, larger: boolean): number {
  return clampChannelGain(larger ? gain * CHANNEL_GAIN_STEP : gain / CHANNEL_GAIN_STEP);
}

/** Dragging up makes a row larger, dragging down smaller. One row height of movement is usually close to one step. */
export function dragChannelGain(startGain: number, deltaY: number): number {
  return clampChannelGain(startGain * Math.pow(CHANNEL_GAIN_STEP, -deltaY / CHANNEL_DRAG_PX_PER_STEP));
}

/** The signal amount represented by the half-row scale bar after the shared and per-row gains. */
export function displayedBarScale(scale: number, sharedGain: number, channelGain: number): number {
  return scale / (sharedGain * channelGain);
}

/** Multipliers close enough to one are the shared scale again, so no empty adjustment is kept. */
export function meaningfulChannelGain(gain: number): number {
  return Math.abs(gain - 1) <= SAME_AS_ONE ? 1 : gain;
}

/**
 * Identity of one derivation for view-only marks. The reference is left out so the same electrode keeps its
 * adjustment between As recorded and Average reference; bipolar rows have their own labels.
 */
export function derivationKey(d: { label: string; unit: string; sampleRate: number; plus: number; minus?: number | 'average' | null }): string {
  // Referential and average rows of one signal share a key. A bipolar row is one pair, so its label stays in the key:
  // several pairs can have the same active electrode.
  const pair = typeof d.minus === 'number' ? d.label : '';
  return [d.plus, pair, d.unit, d.sampleRate].map((v) => String(v).replaceAll('\\', '\\\\').replaceAll('\n', '\\n')).join('\n');
}
