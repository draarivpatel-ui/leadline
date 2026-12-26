import { setImmediate } from 'node:timers/promises';
import { afterEach, expect, it, vi } from 'vitest';
import { drawSpectrogram } from '../src/app/render';
import { Engine, type EngineClient, type RecordingInfo, type SpectrogramTile } from '../src/core';
import { annotationSignal, synthBytes } from './synth';

// Exercise the page's event handlers in Node. No layout or canvas pixels are simulated.
vi.mock('../src/app/render', async (load) => ({
  ...await load<typeof import('../src/app/render')>(),
  readPalette: () => ({}), sizeCanvas: vi.fn(), drawTraces: vi.fn(), drawDepth: vi.fn(),
  drawSpectrogram: vi.fn(), spectrogramImage: () => ({ canvas: {} }),
}));

class Control extends EventTarget {
  click = vi.fn();
  dataset = {};
  value = '';
  files: File[] = [];
  clientWidth = 600;
  clientHeight = 100;
  options: Control[] = [];
  set innerHTML(_: string) { this.options = []; }
  style = {};
  classList = { add() {}, remove() {}, toggle() {} };
  append(...items: Control[]) { this.options.push(...items); }
  setAttribute() {}
  closest(selector: string) { return selector === 'label' ? this : null; }
  getBoundingClientRect() { return { left: 0, width: this.clientWidth }; }
  setPointerCapture() {}
  querySelectorAll() { return []; }
}

afterEach(async () => {
  await setImmediate();
  vi.unstubAllGlobals();
  vi.resetModules();
});

async function viewer() {
  const controls = new Map<string, Control>();
  const get = (id: string) => {
    if (!controls.has(id)) controls.set(id, new Control());
    return controls.get(id)!;
  };
  const page = Object.assign(new EventTarget(), { matchMedia: () => ({ matches: false }), setTimeout });
  vi.stubGlobal('window', page);
  vi.stubGlobal('document', Object.assign(new Control(), {
    body: new Control(), getElementById: get, querySelector: get, createElement: () => new Control(),
    fonts: { ready: Promise.resolve(), load: async () => [] }, baseURI: 'https://example.org/',
  }));
  vi.stubGlobal('Worker', EventTarget);
  vi.stubGlobal('requestAnimationFrame', vi.fn());
  vi.stubGlobal('ResizeObserver', class { observe() {} });
  vi.stubGlobal('PerformanceObserver', class { observe() {} takeRecords() { return []; } });
  await import('../src/app/main');
  const api = (window as unknown as { __leadline: {
    eeg: EngineClient; whenIdle(): Promise<void>; openSample(key: string): Promise<void>;
    state: { info: RecordingInfo; spec: SpectrogramTile | null; specImage: HTMLCanvasElement | null; start: number };
  } }).__leadline;
  let engine: Engine;
  Object.assign(api.eeg, {
    open: async (file, options) => {
      const next = await Engine.open(file, undefined, options);
      if (options?.requireSignals && !next.info().signals.length) {
        throw Object.assign(new Error('Only annotations'), { code: 'ANNOTATIONS_ONLY' });
      }
      engine = next;
      return engine.info();
    },
    addAnnotationFile: (file, name) => engine.addAnnotationFile(file, name),
    channels: async () => engine.channels(), annotations: async () => engine.annotations(), hypnogram: async () => engine.hypnogram(),
    setSettings: async (s) => engine.setSettings(s), readWindow: (r) => engine.readWindow(r),
    spectrogram: (r) => engine.spectrogram(r),
  } satisfies Partial<EngineClient>);
  const bytes = synthBytes({ recordCount: 60, signals: [{ label: 'C3', spr: 64 }, { label: 'C4', spr: 64 }] });
  const select = (name: string) => {
    const input = get('file-input');
    input.files = [new File([bytes.slice()], name)];
    input.dispatchEvent(new Event('change'));
  };
  return { ...api, select, get, bytes, current: () => engine.info().fileName };
}

it('activates the file picker from both open buttons', async () => {
  const v = await viewer();
  const picker = v.get('file-input');
  for (const id of ['open-files', 'choose-files']) {
    picker.click.mockClear();
    v.get(id).dispatchEvent(new Event('click'));
    expect(picker.click).toHaveBeenCalledOnce();
  }
});

it('opens a small recording with its larger scoring file instead of adding the scores to the previous recording', async () => {
  const v = await viewer();
  v.select('previous.edf');
  await v.whenIdle();
  const signal = synthBytes({ records: 10, signals: [{ label: 'Temp', spr: 1 }] });
  const scores = synthBytes({ reserved: 'EDF+C', records: 1, signals: [annotationSignal(['+0\x14\x14note\x14\0'])] });
  const input = v.get('file-input');
  input.files = [new File([signal.slice()], 'short.edf'), new File([scores.slice()], 'scores.edf')];
  input.dispatchEvent(new Event('change'));
  await v.whenIdle();
  expect([v.current(), v.state.info.fileName]).toEqual(['short.edf', 'short.edf']);
  expect(await v.eeg.annotations()).toMatchObject([{ text: 'note', source: 'scores.edf' }]);
});

it.each([null, 'previous.edf'])('names a damaged recording chosen with a larger scoring file (already open: %s)', async (open) => {
  const v = await viewer();
  if (open) {
    v.select(open);
    await v.whenIdle();
  }
  const scores = synthBytes({ reserved: 'EDF+C', records: 1, signals: [annotationSignal(['+0\x14\x14note\x14\0'])] });
  const input = v.get('file-input');
  input.files = [new File([new Uint8Array(120)], 'broken.edf'), new File([scores.slice()], 'scores.edf')];
  input.dispatchEvent(new Event('change'));
  const message = () => (v.get(open ? 'busy' : 'start-error') as unknown as { textContent: string }).textContent;
  await vi.waitFor(() => expect(message()).toMatch(/\S.*edf/));
  expect(message()).toMatch(/^broken\.edf could not be opened\./);
  expect(message()).not.toContain('only annotations');
  if (open) {
    expect(v.current()).toBe(open);
    expect(await v.eeg.annotations()).toEqual([]);
  } else {
    expect(v.state.info).toBeNull();
  }
});

it('keeps the last selection in both the worker and the page when the first read is slow', async () => {
  const v = await viewer();
  let release!: () => void;
  const slow = new Promise<void>((resolve) => { release = resolve; });
  const open = v.eeg.open;
  v.eeg.open = async (file, options) => {
    if ((file as File).name === 'slow.edf') await slow;
    return open(file, options);
  };
  v.select('slow.edf');
  v.select('last.edf');
  await setImmediate();
  release();
  await v.whenIdle();
  expect([v.current(), v.state.info.fileName]).toEqual(['last.edf', 'last.edf']);
});

it('does not replace a local recording with a sample fetched after it', async () => {
  const v = await viewer();
  let finish!: (response: Response) => void;
  vi.stubGlobal('fetch', () => new Promise<Response>((resolve) => { finish = resolve; }));
  const sample = v.openSample('motor');
  v.select('local.edf');
  await v.whenIdle();
  finish(new Response(v.bytes.slice()));
  await sample;
  await v.whenIdle();
  expect([v.current(), v.state.info.fileName]).toEqual(['local.edf', 'local.edf']);
});

it('clears the old spectrogram and its axis while another channel loads', async () => {
  const v = await viewer();
  v.select('two.edf');
  await v.whenIdle();
  await vi.waitFor(() => expect(v.state.spec?.label).toBe('C3'));
  const channel = v.get('spec-channel');
  const axis = v.get('spec-axis');
  expect(axis.options.length).toBeGreaterThan(0);
  channel.value = '1';
  channel.dispatchEvent(new Event('change'));
  expect(v.state.spec?.label).toBeUndefined();
  expect(v.state.specImage).toBeNull();
  expect(axis.options).toHaveLength(0);
  expect(vi.mocked(drawSpectrogram).mock.lastCall?.slice(4, 6)).toEqual([null, null]);
  await vi.waitFor(() => expect(v.state.spec?.label).toBe('C4'));
});

it.each(['traces-wrap', 'depth'])('ends a cancelled drag on %s before the next pointer move', async (id) => {
  const v = await viewer();
  v.select('pan.edf');
  await v.whenIdle();
  const target = v.get(id);
  const pointer = (type: string, clientX: number) =>
    target.dispatchEvent(Object.assign(new Event(type), { clientX, button: 0, pointerId: 1 }));
  pointer('pointerdown', 300);
  pointer('pointercancel', 300);
  const start = v.state.start;
  pointer('pointermove', id === 'depth' ? 500 : 100);
  await v.whenIdle();
  expect(v.state.start).toBe(start);
});
