// What the trace view strokes, recorded by a stand-in for the canvas context.
import { expect, it } from 'vitest';
import { drawTraces, type Palette, type TraceScene } from '../src/app/render';

it('draws a sample that has a gap on both sides', () => {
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
  // Oximetry at one sample a second in one-second records with gaps between them.
  const data = Float32Array.of(95, NaN, NaN, 90, NaN, 96, 97);
  const scene: TraceScene = {
    start: 0, duration: 7, scales: [10], offsets: [95], gain: 1, grid: 0, annotations: [], cursorX: null, startMs: 0,
    channels: [{ label: 'SpO2', unit: '%', sampleRate: 1, kind: 'other', mode: 'raw', t0: 0, dt: 1, columns: 700, data, skippedFilters: [] }],
  };
  drawTraces(ctx, { width: 700, rowH: 40, rows: 1, groupStarts: new Set() }, scene, {} as Palette);
  expect(strokes).toEqual([[0, 20, 1, 20], [300, 30, 301, 30], [500, 18, 600, 16]]);
});
