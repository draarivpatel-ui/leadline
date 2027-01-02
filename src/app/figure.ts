/** Makes the PNG figure of the open view. Data drawing uses the same canvas functions as the screen. */
import type { AnnotationItem, Hypnogram, SpectrogramTile } from '../core/index';
import { drawDepth, drawSpectrogram, drawTraces, type Palette, type PowerZoneMark, type TraceLayout, type TraceScene } from './render';
import { chooseTickStep, traceGridStep, traceMinorGridStep } from './ticks';
import { clockTimeAt, hms } from './time';

export const FIGURE_SCALE = 2;
/** A 2x figure is capped well below the browsers' bitmap limits so one click cannot exhaust memory. */
export const MAX_FIGURE_PIXELS = 16_000_000;
export const MAX_FIGURE_SIDE = 16_384;
export const TRACE_AXIS_HEIGHT = 18;
export const TRACE_AXIS_GAP = 10;
export const FIGURE_FACTS_HEIGHT = 20;

export class FigureTooLargeError extends Error {
  constructor() {
    super('This window is too large for a 2x picture. Make the window smaller and try again.');
    this.name = 'FigureTooLargeError';
  }
}

export function figureTooLarge(cssWidth: number, cssHeight: number): boolean {
  const w = Math.ceil(cssWidth * FIGURE_SCALE);
  const h = Math.ceil(cssHeight * FIGURE_SCALE);
  return w > MAX_FIGURE_SIDE || h > MAX_FIGURE_SIDE || w * h > MAX_FIGURE_PIXELS;
}

export interface FigureInput {
  labels: HTMLElement;
  tracesWrap: HTMLElement;
  depthAxis: HTMLElement;
  depthCanvas: HTMLCanvasElement;
  specAxis: HTMLElement;
  specCanvas: HTMLCanvasElement;
  specEmpty: HTMLElement;
  traceEmpty: HTMLElement;
  timeline: HTMLElement;
  traceLayout: TraceLayout;
  traceScene: TraceScene | null;
  duration: number;
  view: { start: number; duration: number };
  hyp: Hypnogram | null;
  marks: AnnotationItem[];
  zones?: PowerZoneMark[];
  spec: SpectrogramTile | null;
  specImage: HTMLCanvasElement | null;
  palette: Palette;
  facts: { label: string; value: string }[];
}

function axisTimeAt(startMs: number, t: number): string {
  const clock = clockTimeAt(startMs, t, true);
  return clock === '--:--:--' ? hms(t) : clock;
}

export interface TraceAxisTick {
  /** Seconds after the recording start. */
  t: number;
  /** CSS pixels from the left edge of the trace area. */
  x: number;
  text: string;
  end?: 'start' | 'end';
}

/** Tick candidates for the trace window's own clock axis. Interior ticks stay on the numbered
 *  trace grid lines; the two end labels make even a one-second window readable. */
export function traceAxisTicks(start: number, duration: number, width: number, grid: number, startMs: number): TraceAxisTick[] {
  if (!Number.isFinite(start) || !Number.isFinite(duration) || duration <= 0 || width <= 0) return [];
  const end = start + duration;
  const wanted = chooseTickStep(duration, Math.max(2, Math.floor(width / 90)));
  const majorGridStep = traceGridStep(grid, width, duration);
  const gridStep = traceMinorGridStep(grid, width, duration) || majorGridStep;
  const step = gridStep > 0 ? gridStep * Math.max(1, Math.ceil(wanted / gridStep)) : wanted;
  const make = (t: number, endKind?: 'start' | 'end'): TraceAxisTick => ({
    t,
    x: ((t - start) / duration) * width,
    text: axisTimeAt(startMs, t),
    ...(endKind ? { end: endKind } : {}),
  });
  const raw: TraceAxisTick[] = [];
  const eps = Math.min(1e-7, step / 1000);
  for (let t = Math.ceil((start - eps) / step) * step; t <= end + eps; t += step) {
    if (t >= start - eps) raw.push(make(t));
  }
  raw.push(make(start, 'start'), make(end, 'end'));
  raw.sort((a, b) => a.t - b.t);
  const out: TraceAxisTick[] = [];
  for (const tick of raw) {
    const last = out[out.length - 1];
    if (last && Math.abs(tick.t - last.t) < Math.max(1e-6, step / 1000)) {
      out[out.length - 1] = tick.end ? tick : last;
    } else {
      out.push(tick);
    }
  }
  return out;
}

function fontOf(el: HTMLElement): string {
  const s = getComputedStyle(el);
  return `${s.fontStyle} ${s.fontWeight} ${s.fontSize} ${s.fontFamily}`;
}

function ellipsize(ctx: CanvasRenderingContext2D, text: string, width: number): string {
  if (width <= 0) return '';
  if (ctx.measureText(text).width <= width) return text;
  const mark = '…';
  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (ctx.measureText(`${text.slice(0, mid)}${mark}`).width <= width) lo = mid;
    else hi = mid - 1;
  }
  return `${text.slice(0, Math.max(1, lo))}${mark}`;
}

function wrapText(ctx: CanvasRenderingContext2D, text: string, width: number, breakLong = false): string[] {
  const lines: string[] = [];
  let line = '';
  const longParts = (word: string): string[] => {
    const parts: string[] = [];
    let rest = word;
    while (rest && ctx.measureText(rest).width > width) {
      let lo = 0;
      let hi = rest.length;
      while (lo < hi) {
        const mid = Math.ceil((lo + hi) / 2);
        if (ctx.measureText(rest.slice(0, mid)).width <= width) lo = mid;
        else hi = mid - 1;
      }
      const take = Math.max(1, lo);
      parts.push(rest.slice(0, take));
      rest = rest.slice(take);
    }
    if (rest) parts.push(rest);
    return parts;
  };
  for (const word of text.split(/\s+/).filter(Boolean)) {
    if (breakLong && ctx.measureText(word).width > width) {
      if (line) {
        lines.push(line);
        line = '';
      }
      const parts = longParts(word);
      lines.push(...parts.slice(0, -1));
      line = parts[parts.length - 1] ?? '';
      continue;
    }
    const next = line ? `${line} ${word}` : word;
    if (!line || ctx.measureText(next).width <= width) line = next;
    else {
      lines.push(line);
      line = word;
    }
  }
  if (line) lines.push(line);
  return lines;
}

function drawSingle(ctx: CanvasRenderingContext2D, el: HTMLElement, x: number, y: number, w: number, h: number): void {
  const text = (el.textContent ?? '').trim();
  if (!text || w <= 0 || h <= 0) return;
  const s = getComputedStyle(el);
  if (s.display === 'none' || s.visibility === 'hidden') return;
  ctx.font = fontOf(el);
  ctx.fillStyle = s.color;
  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';
  const cssEllipsizes = s.textOverflow === 'ellipsis' && s.overflowX !== 'visible' && el.scrollWidth > el.clientWidth + 1;
  const drawW = cssEllipsizes ? w : Math.max(w, ctx.measureText(text).width);
  ctx.save();
  ctx.beginPath();
  ctx.rect(x, y, drawW, h);
  ctx.clip();
  ctx.fillText(cssEllipsizes ? ellipsize(ctx, text, w) : text, x, y + h / 2);
  ctx.restore();
}

function drawName(ctx: CanvasRenderingContext2D, el: HTMLElement, x: number, y: number, w: number, h: number, wrap: boolean): void {
  const text = (el.textContent ?? '').trim();
  if (!text || w <= 0 || h <= 0) return;
  if (!wrap) {
    drawSingle(ctx, el, x, y, w, h);
    return;
  }
  const s = getComputedStyle(el);
  ctx.font = fontOf(el);
  ctx.fillStyle = s.color;
  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';
  const size = Number.parseFloat(s.fontSize) || 13;
  const lineHeight = Number.parseFloat(s.lineHeight) || size * 1.1;
  const lines = wrapText(ctx, text, w);
  const count = Math.max(1, Math.floor((h + lineHeight * 0.2) / lineHeight));
  const clipped = lines.length > count;
  const shownLines = lines.slice(0, count);
  if (clipped) shownLines[count - 1] = ellipsize(ctx, shownLines[count - 1], w);
  shownLines.forEach((line, i) => ctx.fillText(ellipsize(ctx, line, w), x, y + (i + 0.5) * lineHeight));
}

function drawRowLabels(ctx: CanvasRenderingContext2D, input: FigureInput, width: number, height: number): void {
  const wrapRect = input.tracesWrap.getBoundingClientRect();
  const labelsRect = input.labels.getBoundingClientRect();
  ctx.save();
  ctx.beginPath();
  ctx.rect(0, 0, width, height);
  ctx.clip();
  for (const row of [...input.labels.querySelectorAll<HTMLElement>('.row-label')]) {
    const rr = row.getBoundingClientRect();
    const y = rr.top - wrapRect.top;
    if (y > height || rr.bottom - wrapRect.top < 0) continue;
    if (row.classList.contains('group-start')) {
      ctx.strokeStyle = input.palette.landRule;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(0, y + 0.5);
      ctx.lineTo(width, y + 0.5);
      ctx.stroke();
    }
    const bar = row.querySelector<HTMLElement>('.scalebar');
    if (bar) {
      const br = bar.getBoundingClientRect();
      ctx.fillStyle = getComputedStyle(bar).backgroundColor;
      ctx.fillRect(br.left - labelsRect.left, br.top - wrapRect.top, br.width, br.height);
    }
    const place = (selector: string, wrap = false) => {
      const el = row.querySelector<HTMLElement>(selector);
      if (!el) return;
      const r = el.getBoundingClientRect();
      drawName(ctx, el, r.left - labelsRect.left, r.top - wrapRect.top, r.width, r.height, wrap);
    };
    place('.name', row.classList.contains('tall'));
    place('.tag');
    place('.scale');
    place('.val');
  }
  ctx.restore();
}

function drawAxisLabels(ctx: CanvasRenderingContext2D, axis: HTMLElement, y0: number): void {
  const ar = axis.getBoundingClientRect();
  for (const el of [...axis.querySelectorAll<HTMLElement>('span')]) {
    const r = el.getBoundingClientRect();
    drawSingle(ctx, el, r.left - ar.left, y0 + r.top - ar.top, r.width, r.height);
  }
}

function drawTimeline(ctx: CanvasRenderingContext2D, input: FigureInput, x0: number, y0: number, width: number, height: number): void {
  const tl = input.timeline.getBoundingClientRect();
  if (tl.width <= 0) return;
  const scaleX = width / tl.width;
  let right = -Infinity;
  ctx.save();
  ctx.beginPath();
  ctx.rect(x0, y0, width, height);
  ctx.clip();
  for (const el of [...input.timeline.querySelectorAll<HTMLElement>('span')]) {
    const r = el.getBoundingClientRect();
    if (r.width <= 0) continue;
    const center = ((r.left + r.width / 2) - tl.left) * scaleX;
    let x = center - r.width / 2;
    x = Math.max(0, Math.min(x, Math.max(0, width - r.width)));
    if (x < right + 4) continue;
    drawSingle(ctx, el, x0 + x, y0 + r.top - tl.top, r.width, r.height);
    right = x + r.width;
  }
  ctx.restore();
}

interface DrawnTraceAxisTick extends TraceAxisTick {
  left: number;
  right: number;
}

function drawTraceAxis(ctx: CanvasRenderingContext2D, input: FigureInput, x0: number, y0: number, width: number, height: number): DrawnTraceAxisTick[] {
  const scene = input.traceScene;
  if (!scene || width <= 0) return [];
  const candidates = traceAxisTicks(scene.start, scene.duration, width, scene.grid, scene.startMs);
  if (candidates.length === 0) return [];
  ctx.font = fontOf(input.depthAxis);
  const edge = 4;
  const gap = 8;
  const measured = candidates.map((tick) => ({ ...tick, textWidth: ctx.measureText(tick.text).width }));
  const boxOf = (tick: (typeof measured)[number]) => {
    let left: number;
    let right: number;
    if (tick.end === 'start') {
      left = edge;
      right = left + tick.textWidth;
    } else if (tick.end === 'end') {
      right = width - edge;
      left = right - tick.textWidth;
    } else {
      left = tick.x - tick.textWidth / 2;
      right = tick.x + tick.textWidth / 2;
      if (left < edge) {
        right += edge - left;
        left = edge;
      }
      if (right > width - edge) {
        left -= right - (width - edge);
        right = width - edge;
      }
    }
    return { left, right };
  };
  const overlaps = (a: { left: number; right: number }, b: { left: number; right: number }) => a.left < b.right + gap && b.left < a.right + gap;
  const chosen: DrawnTraceAxisTick[] = [];
  for (const tick of measured.filter((t) => t.end)) {
    const box = boxOf(tick);
    chosen.push({ ...tick, left: box.left, right: box.right });
  }
  for (const tick of measured.filter((t) => !t.end)) {
    const box = boxOf(tick);
    if (chosen.some((old) => overlaps(box, old))) continue;
    chosen.push({ ...tick, left: box.left, right: box.right });
  }
  chosen.sort((a, b) => a.x - b.x);

  const style = getComputedStyle(input.depthAxis);
  ctx.save();
  ctx.beginPath();
  ctx.rect(x0, y0, width, height);
  ctx.clip();
  ctx.font = fontOf(input.depthAxis);
  ctx.fillStyle = style.color || input.palette.ink2;
  ctx.strokeStyle = input.palette.gridStrong;
  ctx.lineWidth = 1;
  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';
  for (const tick of chosen) {
    const x = Math.round(x0 + tick.x) + 0.5;
    ctx.beginPath();
    ctx.moveTo(x, y0 + 1);
    ctx.lineTo(x, y0 + 5);
    ctx.stroke();
    ctx.fillText(tick.text, x0 + tick.left, y0 + 11);
  }
  ctx.restore();
  return chosen;
}

function figureFactsLine(facts: FigureInput['facts']): string {
  return facts
    .map((f) => [f.label.trim(), f.value.trim()] as const)
    .filter(([label, value]) => label && value)
    .map(([label, value]) => `${label} ${value}`)
    .join(' · ');
}

const FACTS_LINE_HEIGHT = 12;

/** The settings in one line, or in as many as a narrow picture needs, so that no setting is cut away. */
function wrapFacts(input: FigureInput, width: number, line: string): { font: string; lines: string[] } {
  const style = getComputedStyle(input.depthAxis);
  const maxWidth = Math.max(0, width - 16);
  let size = Number.parseFloat(style.fontSize) || 11;
  const fontAt = (n: number) => `${style.fontStyle} ${style.fontWeight} ${n}px ${style.fontFamily}`;
  const ctx = document.createElement('canvas').getContext('2d');
  if (!ctx) return { font: fontAt(size), lines: [line] };
  const fits = (text: string) => ctx.measureText(text).width <= maxWidth;
  ctx.font = fontAt(size);
  while (size > 8.5 && !fits(line)) {
    size -= 0.5;
    ctx.font = fontAt(size);
  }
  const lines: string[] = [];
  for (const fact of line.split(' · ')) {
    const parts = wrapText(ctx, fact, maxWidth, true);
    parts.forEach((part, i) => {
      const joined = lines.length ? `${lines[lines.length - 1]} · ${part}` : part;
      if (i === 0 && lines.length && fits(joined)) lines[lines.length - 1] = joined;
      else lines.push(part);
    });
  }
  return { font: ctx.font, lines };
}

function drawFacts(ctx: CanvasRenderingContext2D, input: FigureInput, y0: number, width: number, facts: { font: string; lines: string[] }): void {
  const style = getComputedStyle(input.depthAxis);
  ctx.font = facts.font;
  ctx.fillStyle = style.color || input.palette.ink2;
  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';
  facts.lines.forEach((line, i) => ctx.fillText(ellipsize(ctx, line, Math.max(0, width - 16)), 8, y0 + FIGURE_FACTS_HEIGHT / 2 + 0.5 + i * FACTS_LINE_HEIGHT));
}

/** The visible traces and the chart strips as one image, without the top bar, controls, details panel or file facts. */
export function makeFigure(input: FigureInput): HTMLCanvasElement {
  const labelsRect = input.labels.getBoundingClientRect();
  const labelsW = labelsRect.width;
  const traceW = input.tracesWrap.clientWidth;
  const traceH = input.tracesWrap.clientHeight;
  const depthRect = input.depthCanvas.getBoundingClientRect();
  const specRect = input.specCanvas.getBoundingClientRect();
  const timelineRect = input.timeline.getBoundingClientRect();
  const stripTop = input.depthCanvas.parentElement?.getBoundingClientRect().top ?? depthRect.top;
  const stripH = Math.max(0, timelineRect.bottom - stripTop);
  const width = labelsW + traceW;
  const axisY = traceH;
  const chartY = traceH + TRACE_AXIS_HEIGHT + TRACE_AXIS_GAP;
  const factsY = chartY + stripH;
  const factsLine = figureFactsLine(input.facts);
  const facts = wrapFacts(input, width, factsLine);
  const factsH = FIGURE_FACTS_HEIGHT + (facts.lines.length - 1) * FACTS_LINE_HEIGHT;
  const height = factsY + factsH;
  if (figureTooLarge(width, height)) throw new FigureTooLargeError();

  const pixelW = Math.ceil(width * FIGURE_SCALE);
  const pixelH = Math.ceil(height * FIGURE_SCALE);
  const out = document.createElement('canvas');
  out.width = pixelW;
  out.height = pixelH;
  const ctx = out.getContext('2d');
  if (!ctx || out.width !== pixelW || out.height !== pixelH) throw new Error('The browser could not make a picture this large.');
  ctx.setTransform(FIGURE_SCALE, 0, 0, FIGURE_SCALE, 0, 0);
  const P = input.palette;
  ctx.fillStyle = P.water;
  ctx.fillRect(0, 0, width, height);
  ctx.fillStyle = P.land2;
  ctx.fillRect(0, 0, labelsW, height);
  ctx.fillRect(0, axisY, width, TRACE_AXIS_HEIGHT);
  ctx.fillRect(0, chartY, width, stripH + factsH);
  ctx.strokeStyle = P.landRule;
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(labelsW - 0.5, 0);
  ctx.lineTo(labelsW - 0.5, factsY);
  const stripRuleY = axisY + TRACE_AXIS_HEIGHT + Math.floor(TRACE_AXIS_GAP / 2) + 0.5;
  ctx.moveTo(0, stripRuleY);
  ctx.lineTo(width, stripRuleY);
  ctx.moveTo(0, factsY + 0.5);
  ctx.lineTo(width, factsY + 0.5);
  ctx.stroke();

  ctx.save();
  ctx.beginPath();
  ctx.rect(labelsW, 0, traceW, traceH);
  ctx.clip();
  ctx.translate(labelsW, -input.tracesWrap.scrollTop);
  drawTraces(ctx, input.traceLayout, input.traceScene, P);
  ctx.restore();
  drawRowLabels(ctx, input, labelsW, traceH);
  const traceEmptyText = input.traceEmpty.textContent?.trim() ?? '';
  if (!input.traceEmpty.hidden && traceEmptyText) {
    const s = getComputedStyle(input.traceEmpty);
    ctx.fillStyle = s.color;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    let size = Number.parseFloat(s.fontSize) || 13;
    let lines: string[] = [];
    let lineHeight = size * 1.35;
    for (; size >= 9; size -= 0.5) {
      ctx.font = `${s.fontStyle} ${s.fontWeight} ${size}px ${s.fontFamily}`;
      lines = wrapText(ctx, traceEmptyText, Math.max(0, traceW - 24), true);
      lineHeight = size * 1.35;
      if (lines.length * lineHeight <= Math.max(24, traceH - 12)) break;
    }
    const firstY = traceH / 2 - ((lines.length - 1) * lineHeight) / 2;
    lines.forEach((line, i) => ctx.fillText(ellipsize(ctx, line, Math.max(0, traceW - 24)), labelsW + traceW / 2, firstY + i * lineHeight));
  }
  const traceTicks = drawTraceAxis(ctx, input, labelsW, axisY, traceW, TRACE_AXIS_HEIGHT);

  const specOffset = specRect.top - stripTop;
  const timelineOffset = timelineRect.top - stripTop;
  if (depthRect.height > 0) {
    ctx.save();
    ctx.translate(labelsW, chartY);
    drawDepth(ctx, traceW, depthRect.height, input.duration, input.hyp, input.marks, input.view, P, input.zones ?? []);
    ctx.restore();
  }
  if (specRect.height > 0) {
    ctx.save();
    ctx.translate(labelsW, chartY + specOffset);
    drawSpectrogram(ctx, traceW, specRect.height, input.duration, input.spec, input.specImage, input.view, P);
    ctx.restore();
  }
  drawAxisLabels(ctx, input.depthAxis, chartY);
  drawAxisLabels(ctx, input.specAxis, chartY + specOffset);
  drawTimeline(ctx, input, labelsW, chartY + timelineOffset, traceW, timelineRect.height);

  const emptyText = input.specEmpty.textContent?.trim() ?? '';
  if (!input.specEmpty.hidden && emptyText) {
    const s = getComputedStyle(input.specEmpty);
    ctx.font = fontOf(input.specEmpty);
    ctx.fillStyle = s.color;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    const text = ellipsize(ctx, emptyText, Math.max(0, traceW - 16));
    ctx.fillText(text, labelsW + traceW / 2, chartY + specOffset + specRect.height / 2);
  }
  drawFacts(ctx, input, factsY, width, facts);
  const result = out as HTMLCanvasElement & { traceTicks?: DrawnTraceAxisTick[]; figureFacts?: string; figureFactsLines?: number };
  result.traceTicks = traceTicks;
  result.figureFacts = factsLine;
  result.figureFactsLines = facts.lines.length;
  return result;
}
