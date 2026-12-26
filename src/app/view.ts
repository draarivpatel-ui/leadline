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
