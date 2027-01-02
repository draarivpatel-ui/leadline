import type { WindowResult } from '../core/engine';

export function displayedView(state: { start: number; span: number; win: WindowResult | null }) {
  return state.win ?? { start: state.start, duration: state.span };
}

/** Whether any of a mark lies in the view. A mark without a length counts at the left edge, not at the right. */
export function markInView(mark: { onset: number; duration: number | null }, view: { start: number; duration: number }) {
  const end = view.start + view.duration;
  if (mark.duration !== null && mark.duration > 0) return mark.onset < end && mark.onset + mark.duration > view.start;
  return mark.onset >= view.start && mark.onset < end;
}

/** The start after a whole-page move. Directional snapping never leaves a gap: forward pages use the nearest
 * grid line no later than the end of the window on screen, backward pages the nearest one whose window still
 * reaches the start on screen. At the edge of the file the clamped edge wins. */
export function pageStart(start: number, span: number, dir: number, grid: number, duration: number) {
  const target = start + dir * span;
  let next = target;
  if (dir !== 0 && grid > 0 && span % grid === 0) {
    // Scrolling can leave the start a hair beside a grid line. That is no page of its own.
    next = dir > 0 ? Math.floor((target + 1e-9) / grid) * grid : Math.ceil((target - 1e-9) / grid) * grid;
  }
  return Math.min(Math.max(0, duration - span), Math.max(0, next));
}
