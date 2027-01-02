// What the trace view strokes, recorded by a stand-in for the canvas context.
import { expect, it, vi } from 'vitest';
import { drawDepth, drawTraces, specAxis, spectrogramImage, type Palette, type TraceScene } from '../src/app/render';
import { Engine } from '../src/core/engine';
import { annotationSignal, eegSignal, synthSource } from './synth';
import { buildHypnogram } from '../src/core/hypnogram';

it('erases the previous traces when no window is available on the same canvas', () => {
  const clearRect = vi.fn();
  const fillRect = vi.fn();
  const ctx = { clearRect, fillRect } as unknown as CanvasRenderingContext2D;
  drawTraces(ctx, { width: 700, rowH: 40, rows: 3, groupStarts: new Set() }, null, {} as Palette);
  expect(clearRect).toHaveBeenCalledWith(0, 0, 700, 120);
  expect(fillRect).not.toHaveBeenCalled();
});

it('shows distinct frequencies for a 1 Hz sleep channel', async () => {
  const signal = { label: 'Temp rectal', unit: 'DegC', spr: 1 };
  const e = await Engine.open(synthSource({ signals: [signal], recordCount: 60 }));
  const tile = await e.spectrogram({ derivation: 0, start: 0, duration: 60, segment: 0.5 });
  const axis = specAxis(tile);
  expect(axis.lo).toBe(tile.freqs[1]);
  expect(axis.frac(0.25)).toBeCloseTo(0.5);
  expect(axis.frac(0.5)).toBe(1);
});

it('starts the frequency axis of an ordinary channel at 0.5 Hz', async () => {
  const signal = { label: 'Fp1', unit: 'uV', spr: 100 };
  const e = await Engine.open(synthSource({ signals: [signal], recordCount: 60 }));
  const tile = await e.spectrogram({ derivation: 0, start: 0, duration: 60, segment: 4 });
  expect(tile.freqs[1]).toBeLessThan(0.5);
  expect(specAxis(tile).lo).toBe(0.5);
});

it('breaks the depth profile across missing epochs but connects adjacent ones', () => {
  const strokes: number[][] = [];
  let x = 0;
  const ctx = new Proxy({ canvas: { clientWidth: 120 } } as CanvasRenderingContext2D, {
    get: (target, key) => {
      if (key === 'canvas') return target.canvas;
      if (key === 'moveTo') return (next: number) => (x = next);
      if (key === 'lineTo') return (next: number) => {
        if (target.lineWidth === 1.5) strokes.push([x, next]);
        x = next;
      };
      return () => {};
    },
  });
  const hyp = buildHypnogram([
    { onset: 0, duration: 30, text: 'Sleep stage W' },
    { onset: 60, duration: 30, text: 'Sleep stage N2' },
    { onset: 90, duration: 14.999997, text: 'Sleep stage W' },
    { onset: 105, duration: 15, text: 'Sleep stage N2' }, // the same moment, rounded differently
  ]);
  drawDepth(ctx, 120, 50, 120, hyp, [], { start: 0, duration: 30 }, { depth: [] } as unknown as Palette);
  expect(strokes).not.toContainEqual([30, 60]);
  expect(strokes).toContainEqual([90, 90]);
  expect(strokes.some(([from, to]) => Math.abs(from - 105) < 0.001 && to === 105)).toBe(true);
});

function traceStrokes(scene: TraceScene) {
  const strokes: number[][] = [];
  let at = [0, 0];
  const ctx = new Proxy({} as CanvasRenderingContext2D, {
    get: (_, key) => {
      if (key === 'moveTo') return (x: number, y: number) => (at = [x, y]);
      if (key === 'lineTo') return (x: number, y: number) => (strokes.push([...at, x, y]), (at = [x, y]));
      return () => {};
    },
    set: () => true,
  });
  drawTraces(ctx, { width: 700, rowH: 40, rows: scene.channels.length, groupStarts: new Set() }, scene, {} as Palette);
  return strokes;
}

it('draws a sample that has a gap on both sides', () => {
  // Oximetry at one sample a second in one-second records with gaps between them.
  const data = Float32Array.of(95, NaN, NaN, 90, NaN, 96, 97);
  const scene: TraceScene = {
    start: 0, duration: 7, scales: [10], offsets: [95], gain: 1, grid: 0, annotations: [], cursorX: null, startMs: 0,
    channels: [{ label: 'SpO2', unit: '%', sampleRate: 1, kind: 'other', mode: 'raw', t0: 0, dt: 1, columns: 700, data, skippedFilters: [], noise: 0 }],
  };
  expect(traceStrokes(scene)).toEqual([[0, 20, 1, 20], [300, 30, 301, 30], [500, 18, 600, 16]]);
});

it('treats infinite raw samples as gaps, never as line ends', () => {
  const data = Float32Array.of(5, Infinity, 6, -Infinity, 7);
  const strokes = traceStrokes({
    start: 0, duration: 7, scales: [10], offsets: [5], gain: 1, grid: 0, annotations: [], cursorX: null, startMs: 0,
    channels: [{ label: 'Fp1', unit: 'uV', sampleRate: 1, kind: 'eeg', mode: 'raw', t0: 0, dt: 1, columns: 700, data, skippedFilters: [], noise: 0 }],
  });
  expect(strokes.every((seg) => seg.every(Number.isFinite))).toBe(true);
  expect(strokes).toEqual([[0, 20, 1, 20], [200, 22, 201, 22], [400, 24, 401, 24]]);
});

it('treats an infinite end of a minmax column as a gap', () => {
  const data = Float32Array.of(4, 6, -Infinity, Infinity, 5, 7);
  const strokes = traceStrokes({
    start: 0, duration: 3, scales: [10], offsets: [5], gain: 1, grid: 0, annotations: [], cursorX: null, startMs: 0,
    channels: [{ label: 'Fp1', unit: 'uV', sampleRate: 1, kind: 'eeg', mode: 'minmax', t0: 0, dt: 1, columns: 3, data, skippedFilters: [], noise: 0 }],
  });
  expect(strokes.every((seg) => seg.every(Number.isFinite))).toBe(true);
  expect(strokes).toHaveLength(2);
});

it('cuts a tall wave at its row, but not at a chosen sensitivity', () => {
  const rects = (fixed: boolean[] | undefined, tight?: boolean[]) => {
    const seen: number[][] = [];
    const ctx = new Proxy({} as CanvasRenderingContext2D, {
      get: (_, key) => (key === 'rect' ? (...box: number[]) => seen.push(box) : () => {}),
      set: () => true,
    });
    const channel = { label: 'Fp1', unit: 'uV', sampleRate: 1, kind: 'eeg' as const, mode: 'raw' as const, t0: 0, dt: 1, columns: 700, data: Float32Array.of(5, 500), skippedFilters: [], noise: 0 };
    drawTraces(ctx, { width: 700, rowH: 40, rows: 3, groupStarts: new Set() }, {
      start: 0, duration: 7, scales: [10, 10, 10], offsets: [0, 0, 0], gain: 1, grid: 0, annotations: [], cursorX: null, startMs: 0,
      channels: [channel, channel, channel], fixed, tight,
    }, {} as Palette);
    return seen;
  };
  expect(rects(undefined)[1]).toEqual([0, 28, 700, 64]);
  expect(rects([false, true, false])).toEqual([[0, -12, 700, 64], [0, 0, 700, 120], [0, 68, 700, 64]]);
  expect(rects([true, true, false], [true, false, true])).toEqual([[0, 0, 700, 120], [0, 0, 700, 120], [0, 80, 700, 40]]);
});

it('draws every spelling of a voltage unit negative up, and other units positive up', () => {
  const firstY = (unit: string) => traceStrokes({
    start: 0, duration: 7, scales: [10], offsets: [0], gain: 1, grid: 0, annotations: [], cursorX: null, startMs: 0,
    channels: [{ label: 'Fp1', unit, sampleRate: 1, kind: 'eeg', mode: 'raw', t0: 0, dt: 1, columns: 700, data: Float32Array.of(5, 5), skippedFilters: [], noise: 0 }],
  })[0][1];
  for (const unit of ['uV', 'µV', 'mV', 'uv', 'microvolt', 'microVolts', 'Volts ', 'microvol', 'Millivol']) expect(firstY(unit)).toBe(30);
  for (const unit of ['%', 'DegC', '']) expect(firstY(unit)).toBe(10);
});

it('does not join slow samples across a recording gap that rounds to zero samples', async () => {
  const slow = { label: 'SpO2', unit: '%', spr: 1, dmin: 0, dmax: 100, pmin: 0, pmax: 100, records: [[95], [90], [96], [97]] };
  const stamps = annotationSignal(['+0\x14\x14\0', '+1\x14\x14\0', '+2.4\x14\x14\0', '+3.4\x14\x14\0']);
  const e = await Engine.open(synthSource({ reserved: 'EDF+D', signals: [slow, eegSignal(100), stamps], records: 4 }));
  expect(e.info().segments).toHaveLength(2);
  const view = { start: 1, duration: 2 };
  const { channels } = await e.readWindow({ ...view, width: 700, derivations: [0] });
  const strokes = traceStrokes({ ...view, channels, scales: [10], offsets: [95], gain: 1, grid: 0, annotations: [], cursorX: null, startMs: 0 });
  // First sample is isolated in this window. The last two are neighbours.
  expect(strokes).toEqual([[0, 30, 1, 30], [350, 18, 700, 16]]);
});

it('shows the combined power of neighbouring frequency bins on the log axis', () => {
  // At 64 Hz with a 256-point FFT the top row spans bins 126 to 128.
  // Their powers of 0.01, 1 and 100 average to 33.67, above the next column's 4.
  const nfreq = 129;
  const db = new Float32Array(3 * nfreq);
  db.set([-20, 0, 20], 2 * nfreq - 3);
  db.fill(10 * Math.log10(4), 2 * nfreq);
  const tile = {
    label: 'C3', unit: 'uV', sampleRate: 64, ntime: 3, nfreq, db,
    freqs: Float64Array.from({ length: nfreq }, (_, i) => i / 4), times: Float64Array.of(2, 4, 6),
  };
  const putImageData = vi.fn();
  const ctx = { createImageData: (w: number, h: number) => ({ data: new Uint8ClampedArray(4 * w * h) }), putImageData };
  vi.stubGlobal('document', { createElement: () => ({ getContext: () => ctx }) });
  try {
    const palette = { water: '#ffffff', depth: ['#dddddd', '#bbbbbb', '#999999', '#777777', '#555555', '#333333'] };
    spectrogramImage(tile, palette as Palette);
    const pixels = putImageData.mock.calls[0][0].data;
    // Greater power is darker. Compare the red components of the top row.
    expect(pixels[4]).toBeLessThan(pixels[8]);
  } finally {
    vi.unstubAllGlobals();
  }
});

it('applies a per-row gain to that row only', () => {
  const channel = { label: 'Fp1', unit: 'uV', sampleRate: 1, kind: 'eeg' as const, mode: 'raw' as const, t0: 0, dt: 1, columns: 700, data: Float32Array.of(0, 5), skippedFilters: [], noise: 0 };
  const strokes = traceStrokes({
    start: 0, duration: 7, scales: [10, 10], offsets: [0, 0], gain: 1, channelGain: [2, 1], grid: 0, annotations: [], cursorX: null, startMs: 0,
    channels: [channel, channel],
  });
  // By hand: half row is 20, scale 10, so gain 1 moves 5 units by 10 px and gain 2 by 20 px.
  expect(strokes.slice(0, 2)).toEqual([
    [0, 20, 100, 40],
    [0, 60, 100, 70],
  ]);
});

it('draws a bad channel more quietly and leaves the next at full strength', () => {
  let alpha = 1;
  const stack: number[] = [];
  const strokeAlpha: number[] = [];
  const ctx = new Proxy({} as CanvasRenderingContext2D, {
    get: (_, key) => {
      if (key === 'save') return () => stack.push(alpha);
      if (key === 'restore') return () => (alpha = stack.pop() ?? 1);
      if (key === 'stroke') return () => strokeAlpha.push(alpha);
      return () => {};
    },
    set: (_, key, value) => {
      if (key === 'globalAlpha') alpha = Number(value);
      return true;
    },
  });
  const channel = { label: 'Fp1', unit: 'uV', sampleRate: 1, kind: 'eeg' as const, mode: 'raw' as const, t0: 0, dt: 1, columns: 700, data: Float32Array.of(0, 5), skippedFilters: [], noise: 0 };
  drawTraces(ctx, { width: 700, rowH: 40, rows: 2, groupStarts: new Set() }, {
    start: 0, duration: 7, scales: [10, 10], offsets: [0, 0], gain: 1, bad: [true, false], grid: 0, annotations: [], cursorX: null, startMs: 0,
    channels: [channel, channel],
  }, {} as Palette);
  expect(strokeAlpha).toEqual([0.42, 1]);
});
