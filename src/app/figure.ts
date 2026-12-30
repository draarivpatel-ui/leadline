/** Makes the PNG figure of the open view. Data drawing uses the same canvas functions as the screen. */
import type { AnnotationItem, Hypnogram, SpectrogramTile } from '../core/index';
import { drawDepth, drawSpectrogram, drawTraces, type Palette, type TraceLayout, type TraceScene } from './render';

export const FIGURE_SCALE = 2;
/** A 2x figure is capped well below the browsers' bitmap limits so one click cannot exhaust memory. */
export const MAX_FIGURE_PIXELS = 16_000_000;
export const MAX_FIGURE_SIDE = 16_384;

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
  timeline: HTMLElement;
  traceLayout: TraceLayout;
  traceScene: TraceScene | null;
  duration: number;
  view: { start: number; duration: number };
  hyp: Hypnogram | null;
  marks: AnnotationItem[];
  spec: SpectrogramTile | null;
  specImage: HTMLCanvasElement | null;
  palette: Palette;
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

function wrapText(ctx: CanvasRenderingContext2D, text: string, width: number): string[] {
  const lines: string[] = [];
  let line = '';
  for (const word of text.split(/\s+/).filter(Boolean)) {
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
  ctx.save();
  ctx.beginPath();
  ctx.rect(x, y, w, h);
  ctx.clip();
  ctx.fillText(ellipsize(ctx, text, w), x, y + h / 2);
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
  const height = traceH + 1 + stripH;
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
  ctx.fillRect(0, traceH + 1, width, stripH);
  ctx.strokeStyle = P.landRule;
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(labelsW - 0.5, 0);
  ctx.lineTo(labelsW - 0.5, traceH);
  ctx.moveTo(0, traceH + 0.5);
  ctx.lineTo(width, traceH + 0.5);
  ctx.stroke();

  ctx.save();
  ctx.beginPath();
  ctx.rect(labelsW, 0, traceW, traceH);
  ctx.clip();
  ctx.translate(labelsW, -input.tracesWrap.scrollTop);
  drawTraces(ctx, input.traceLayout, input.traceScene, P);
  ctx.restore();
  drawRowLabels(ctx, input, labelsW, traceH);

  const chartY = traceH + 1;
  const specOffset = specRect.top - stripTop;
  const timelineOffset = timelineRect.top - stripTop;
  if (depthRect.height > 0) {
    ctx.save();
    ctx.translate(labelsW, chartY);
    drawDepth(ctx, traceW, depthRect.height, input.duration, input.hyp, input.marks, input.view, P);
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
  return out;
}
