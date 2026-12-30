// Timeline tick spacing for the bottom axis. Pure so the edge cases are
// testable without the DOM.

export const TICK_STEPS = [1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600, 7200, 14400, 21600, 43200, 86400];

/** Seconds between ticks for a duration and a wanted label count. The step
 *  also scales with the duration itself, so a file that claims an absurd
 *  span still draws a bounded number of ticks instead of hanging. Past the
 *  listed steps the step grows in whole days, so every label is at midnight
 *  and their count stays near what was asked. */
export function chooseTickStep(duration: number, want: number): number {
  const step = TICK_STEPS.find((s) => duration / s <= want) ?? Math.ceil(duration / want / 86400) * 86400;
  return Math.max(step, duration / 600);
}

/** Seconds between the numbered grid lines of the trace view. Zero means the grid is off.
 *  This is the same choice drawTraces makes, kept pure so the exported axis can use it. */
export function traceGridStep(grid: number, width: number, duration: number): number {
  if (grid === 30) return 30;
  if (grid !== 1 || duration <= 0 || width <= 0) return 0;
  const pxPerS = width / duration;
  return [1, 2, 5, 10, 15, 30, 60].find((s) => s * pxPerS >= 12) ?? 60;
}

/** Seconds between the lighter epoch subdivision lines, when they are drawn. */
export function traceMinorGridStep(grid: number, width: number, duration: number): number {
  if (grid !== 30 || duration <= 0 || width <= 0) return 0;
  const pxPerS = width / duration;
  return [5, 10, 15].find((s) => s * pxPerS >= 12) ?? 0;
}
