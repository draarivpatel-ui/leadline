/// <reference lib="webworker" />
/**
 * Web Worker entry: owns one Engine and answers Requests. Typed arrays in replies are transferred, not copied.
 */
import { Engine } from './engine';
import type { Request, RequestCount, Response } from './protocol';

let engine: Engine | null = null;
/** Stops the spectrogram that is being made. The page shows one: a newer one, or another file, takes its place. */
let making = new AbortController();
function stopSpectrogram(): AbortSignal {
  making.abort();
  making = new AbortController();
  return making.signal;
}
/** Stops the A/B band-power comparison that is under way. A newer one, or another file, takes its place. */
let powering = new AbortController();
function stopBandPower(): AbortSignal {
  powering.abort();
  powering = new AbortController();
  return powering.signal;
}
/** Stops the Status scan that is under way. A newer scan, or another file, takes its place. */
let scanning = new AbortController();
function stopStatusScan(): AbortSignal {
  scanning.abort();
  scanning = new AbortController();
  return scanning.signal;
}
const scope = self as unknown as DedicatedWorkerGlobalScope;

function transferables(value: unknown, out: Transferable[] = [], seen = new Set<unknown>()): Transferable[] {
  if (value === null || typeof value !== 'object' || seen.has(value)) return out;
  seen.add(value);
  if (ArrayBuffer.isView(value)) {
    if (value.buffer instanceof ArrayBuffer && value.byteOffset === 0 && value.byteLength === value.buffer.byteLength && !out.includes(value.buffer)) out.push(value.buffer);
    return out;
  }
  for (const v of Array.isArray(value) ? value : Object.values(value)) transferables(v, out, seen);
  return out;
}

// The page cannot see requests made in here, so they are reported to it.
new PerformanceObserver((list) => scope.postMessage({ requests: list.getEntries().length } satisfies RequestCount)).observe({ type: 'resource' });

scope.onmessage = async (ev: MessageEvent<Request>) => {
  const req = ev.data;
  const reply = (r: Response, transfer: Transferable[] = []) => scope.postMessage(r, transfer);
  try {
    if (req.type === 'open') {
      engine = await Engine.open(req.file, req.name, {
        allowTruncated: req.allowTruncated, requireSignals: req.requireSignals,
        onProgress: (p) => reply({ id: req.id, progress: p }),
      });
      stopSpectrogram();
      stopBandPower();
      stopStatusScan();
      reply({ id: req.id, ok: true, value: engine.info() });
    } else if (req.type === 'close') {
      engine = null;
      stopSpectrogram();
      stopBandPower();
      stopStatusScan();
      reply({ id: req.id, ok: true, value: null });
    } else if (req.type === 'cancelBandPower') {
      powering.abort();
      reply({ id: req.id, ok: true, value: null });
    } else if (req.type === 'cancelSpectrogram') {
      making.abort();
      reply({ id: req.id, ok: true, value: null });
    } else {
      if (!engine) throw new Error('No recording is open.');
      const fn = (engine as any)[req.method] as (...a: unknown[]) => unknown;
      if (typeof fn !== 'function') throw new Error(`Unknown method ${req.method}.`);
      const args = req.method === 'spectrogram' ? [req.args[0], stopSpectrogram()] : req.method === 'bandPower' ? [req.args[0], stopBandPower()] : req.method === 'scanStatusTriggers' ? [stopStatusScan()] : req.args;
      const value = await fn.apply(engine, args);
      reply({ id: req.id, ok: true, value }, transferables(value));
    }
  } catch (e) {
    const err = e as { name?: string; code?: string; message?: string };
    reply({ id: req.id, ok: false, error: { name: err.name ?? 'Error', code: err.code, message: err.message ?? String(e) } });
  }
};
