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
  checked = false;
  click = vi.fn();
  dataset = {};
  value = '';
  textContent = '';
  title = '';
  hidden = false;
  fragment = false;
  files: File[] = [];
  clientWidth = 600;
  clientHeight = 100;
  options: Control[] = [];
  selectedOptions: Control[] = [];
  set innerHTML(_: string) { this.options = []; }
  style = {};
  classList = { add() {}, remove() {}, toggle() {} };
  append(...items: Control[]) { for (const item of items) this.options.push(...(item.fragment ? item.options : [item])); }
  replaceChildren(...items: Control[]) { this.options = []; this.append(...items); }
  setAttribute() {}
  removeAttribute() {}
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
    body: new Control(), getElementById: get, querySelector: get, createElement: () => new Control(), createDocumentFragment: () => Object.assign(new Control(), { fragment: true }),
    fonts: { ready: Promise.resolve(), load: async () => [] }, baseURI: 'https://example.org/',
  }));
  vi.stubGlobal('Worker', EventTarget);
  vi.stubGlobal('requestAnimationFrame', vi.fn());
  vi.stubGlobal('ResizeObserver', class { observe() {} });
  vi.stubGlobal('PerformanceObserver', class { observe() {} takeRecords() { return []; } });
  await import('../src/app/main');
  const api = (window as unknown as { __leadline: {
    eeg: EngineClient; whenIdle(): Promise<void>; openSample(key: string): Promise<void>;
    goTo(t: number): void;
    state: { scales: number[]; info: RecordingInfo; spec: SpectrogramTile | null; specImage: HTMLCanvasElement | null; start: number; channels: { label: string }[] };
  } }).__leadline;
  let engine: Engine;
  Object.assign(api.eeg, {
    open: async (file, options) => {
      engine = await Engine.open(file, undefined, options);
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

it('shows the sleep stage marks when the box is still ticked after a reload', async () => {
  // Firefox restores the box, but the page starts anew and no change is reported to it.
  const v = await viewer();
  v.get('ann-stages').checked = true;
  const bytes = synthBytes({
    reserved: 'EDF+C', records: 2,
    signals: [{ label: 'C3', spr: 64 }, annotationSignal(['+0\x14\x14\0+0\x1530\x14Sleep stage W\x14\0', '+1\x14\x14\0'])],
  });
  const input = v.get('file-input');
  input.files = [new File([bytes.slice()], 'night.edf')];
  input.dispatchEvent(new Event('change'));
  await v.whenIdle();
  expect(v.get('ann-list').options).toHaveLength(1);
});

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

it('opens a recording and names its larger damaged companion in the notes', async () => {
  const v = await viewer();
  const signal = synthBytes({ records: 10, signals: [{ label: 'Temp', spr: 1 }] });
  const input = v.get('file-input');
  input.files = [
    new File([signal.slice()], 'short.edf'),
    new File([new Uint8Array(signal.length + 1)], 'broken-scores.edf'),
  ];
  input.dispatchEvent(new Event('change'));
  await vi.waitFor(() => expect(v.state.info?.fileName).toBe('short.edf'));
  await v.whenIdle();
  expect(v.current()).toBe('short.edf');
  expect(v.get('notes').options.map((note) => note.textContent)).toEqual(
    expect.arrayContaining([expect.stringContaining('broken-scores.edf was not added:')]),
  );
});

it('still explains how to open a scoring file selected alone', async () => {
  const v = await viewer();
  const scores = synthBytes({ reserved: 'EDF+C', records: 1, signals: [annotationSignal([])] });
  const input = v.get('file-input');
  input.files = [new File([scores.slice()], 'scores.edf')];
  input.dispatchEvent(new Event('change'));
  await vi.waitFor(() => expect(v.get('start-error').textContent).toContain('It holds only annotations'));
  expect(v.state.info).toBeNull();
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
  const message = () => v.get(open ? 'busy' : 'start-error').textContent;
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

it('says nothing when a spectrogram is stopped, and says when one fails', async () => {
  const v = await viewer();
  const make = vi.spyOn(v.eeg, 'spectrogram');
  make.mockRejectedValueOnce(new DOMException('This operation was aborted', 'AbortError'));
  v.select('one.edf');
  await v.whenIdle();
  await vi.waitFor(() => expect(make).toHaveBeenCalledOnce());
  await setImmediate();
  expect(v.get('busy').textContent).not.toMatch(/spectrogram/);
  expect(v.get('spec-empty').hidden).toBe(true);
  make.mockRejectedValueOnce(new Error('The drive is gone.'));
  v.get('spec-channel').dispatchEvent(new Event('change'));
  await vi.waitFor(() => expect(v.get('busy').textContent).toBe('No spectrogram for C3: The drive is gone.'));
  expect(v.get('spec-empty').hidden).toBe(false);
  expect(v.get('spec-empty').textContent).toBe('The spectrogram could not be computed.');
});

it('keeps saying when a spectrogram has too few samples to compute', async () => {
  const v = await viewer();
  const data = synthBytes({
    recordCount: 5,
    recordDuration: 100,
    signals: [{ label: 'Temp', unit: 'uV', spr: 1, records: Array.from({ length: 5 }, (_, r) => [r * 1000]) }],
  });
  const input = v.get('file-input');
  input.files = [new File([data.slice()], 'five-samples.edf')];
  input.dispatchEvent(new Event('change'));
  await v.whenIdle();
  await vi.waitFor(() => expect(v.get('spec-empty').textContent).toBe('The spectrogram could not be computed.'));
  expect(v.get('spec-empty').hidden).toBe(false);
  v.goTo(300);
  await v.whenIdle();
  expect(v.get('spec-empty').hidden).toBe(false);
  expect(v.get('spec-empty').textContent).toBe('The spectrogram could not be computed.');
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

it('names the scoring file when a stray text file is also selected without a recording', async () => {
  const v = await viewer();
  const scores = synthBytes({ reserved: 'EDF+C', records: 1, signals: [annotationSignal(['+0\x14\x14note\x14\0'])] });
  const input = v.get('file-input');
  input.files = [new File([scores.slice()], 'scores.edf'), new File(['notes'], 'notes.txt')];
  input.dispatchEvent(new Event('change'));
  const error = v.get('start-error');
  await vi.waitFor(() => expect(error.textContent).toContain('only annotations'));
  expect(error.textContent).toMatch(/^scores\.edf /);
});

it.each(['truncated', 'missing time stamp'])('keeps good scores alongside an annotation file with %s data', async (damage) => {
  const v = await viewer();
  v.select('night.edf');
  await v.whenIdle();
  const scores = synthBytes({ reserved: 'EDF+C', records: 1, signals: [annotationSignal(['+0\x14\x14Sleep stage W\x14\0'])] });
  const bad = synthBytes({
    reserved: 'EDF+D', recordCount: damage === 'truncated' ? 2 : 1, records: 1,
    signals: [annotationSignal(['+0\x14bad\x14\0'])],
  });
  const input = v.get('file-input');
  input.files = [new File([scores.slice()], 'scores.edf'), new File([bad.slice()], 'second.edf')];
  input.dispatchEvent(new Event('change'));
  await v.whenIdle();
  expect(v.current()).toBe('night.edf');
  expect(await v.eeg.annotations()).toMatchObject([{ source: 'scores.edf', text: 'Sleep stage W' }]);
  expect(v.get('busy').textContent).toContain('Not added: second.edf');
});

it('keeps a finite row scale when one sample becomes infinite', async () => {
  const v = await viewer();
  for (const id of ['hp', 'lp', 'notch']) {
    v.get(id).value = '0';
    v.get(id).dispatchEvent(new Event('change'));
  }
  const record: number[] = Array.from({ length: 64 }, (_, i) => (i % 2 ? 1 : -1));
  record[24] = 32767;
  const data = synthBytes({ records: 12, signals: [
    { label: 'Resp', unit: '%', spr: 64, pmin: '-7E38', pmax: '7E38', records: Array.from({ length: 12 }, () => record) },
  ] });
  const input = v.get('file-input');
  input.files = [new File([data.slice()], 'infinite.edf')];
  input.dispatchEvent(new Event('change'));
  await v.whenIdle();
  expect(Number.isFinite(v.state.scales[0])).toBe(true);
  expect(v.state.scales[0]).toBeGreaterThan(1);
});

it('keeps a finite row scale when a default-filtered EEG sample becomes infinite', async () => {
  const v = await viewer();
  const record: number[] = Array.from({ length: 64 }, (_, i) => (i % 2 ? 1 : -1));
  record[24] = 32767;
  const data = synthBytes({ records: 12, signals: [
    { label: 'EEG Cz', unit: 'uV', spr: 64, pmin: '-7E38', pmax: '7E38', records: Array.from({ length: 12 }, () => record) },
  ] });
  const input = v.get('file-input');
  input.files = [new File([data.slice()], 'infinite-eeg.edf')];
  input.dispatchEvent(new Event('change'));
  await v.whenIdle();
  expect(Number.isFinite(v.state.scales[0])).toBe(true);
  expect(v.state.scales[0]).toBeGreaterThan(1);
});

it('keeps an active voltage channel visible beside a flat one', async () => {
  const v = await viewer();
  const input = v.get('file-input');
  const row = { unit: 'V', spr: 100, pmin: -0.03125, pmax: 0.03125, dmin: -16384, dmax: 16384 };
  const active = Array.from({ length: 100 }, (_, i) => [16, 0, -16, 0][i % 4]);
  const data = synthBytes({ records: 1, signals: [
    { ...row, label: 'C3', records: [active] },
    { ...row, label: 'C4', records: [Array(100).fill(0)] },
  ] });
  input.files = [new File([data.slice()], 'two.edf')];
  input.dispatchEvent(new Event('change'));
  await v.whenIdle();
  // 16 counts times 0.0625 V / 32768 is about 30.5 microvolts, well below a millivolt.
  const { scales } = v.state;
  expect(scales[0]).toBeGreaterThan(0.00001);
  expect(scales[0]).toBeLessThan(0.001);
  expect(scales[1]).toBe(scales[0]);
});

it.each([0, 100, 32767])('keeps an active channel visible beside two flat ones at digital %i', async (level) => {
  const v = await viewer();
  const input = v.get('file-input');
  // The usual calibration, where digital 0 is a small voltage and the high-pass filter leaves rounding noise.
  const row = { unit: 'uV', spr: 100, pmin: -500, pmax: 500, dmin: -32768, dmax: 32767 };
  const active = (r: number) => Array.from({ length: 100 }, (_, i) => Math.round(1900 * Math.sin((2 * Math.PI * 10 * (r * 100 + i)) / 100)));
  const flat = Array.from({ length: 30 }, () => Array(100).fill(level));
  const data = synthBytes({ records: 30, signals: [
    { ...row, label: 'C3', records: flat.map((_, r) => active(r)) },
    { ...row, label: 'C4', records: flat },
    { ...row, label: 'Cz', records: flat },
  ] });
  input.files = [new File([data.slice()], 'three.edf')];
  input.dispatchEvent(new Event('change'));
  await v.whenIdle();
  const { scales } = v.state;
  expect(scales[0]).toBeGreaterThan(10);
  expect(scales[0]).toBeLessThan(100);
  expect(scales).toEqual([scales[0], scales[0], scales[0]]);
});

it('distinguishes successive low gain settings down to the minimum', async () => {
  const v = await viewer();
  v.select('gain.edf');
  await v.whenIdle();
  const output = v.get('gain-out');
  for (let i = 1; i <= 7; i++) {
    v.get('gain-down').dispatchEvent(new Event('click'));
    const gain = Math.max(1 / 16, (2 / 3) ** i);
    expect(parseFloat(output.textContent)).toBeCloseTo(gain, 2);
  }
});

it('shows only the time of a recording whose date was removed', async () => {
  const v = await viewer();
  const input = v.get('file-input');
  for (const [date, start] of [['00.00.14', '07:30:00, day unknown'], ['02.03.14', '2014-03-02 07:30:00']]) {
    input.files = [new File([synthBytes({ date, time: '07.30.00', records: 10, signals: [{ label: 'C3', spr: 64 }] }).slice()], `${date}.edf`)];
    input.dispatchEvent(new Event('change'));
    await vi.waitFor(() => expect(v.state.info?.fileName).toBe(`${date}.edf`));
    await v.whenIdle();
    const facts = v.get('facts').options.map((c) => c.textContent);
    expect(facts[facts.indexOf('Start') + 1]).toBe(start);
  }
});

it('counts only scored sleep epochs in the file facts', async () => {
  const v = await viewer();
  const input = v.get('file-input');
  const stages = ['W', '?', 'N2'].map((stage, i) => `+${i * 30}\x14\x14\0+${i * 30}\x1530\x14Sleep stage ${stage}\x14\0`);
  // One more behind the end of the recording.
  stages[2] += '+90\x1530\x14Sleep stage N3\x14\0';
  const data = synthBytes({
    reserved: 'EDF+C', records: 3, recordDuration: 30,
    signals: [{ label: 'Temp', spr: 30 }, annotationSignal(stages)],
  });
  input.files = [new File([data.slice()], 'night.edf')];
  input.dispatchEvent(new Event('change'));
  await v.whenIdle();
  const facts = v.get('facts').options.map((c) => c.textContent);
  expect(facts[facts.indexOf('Sleep stages') + 1]).toBe('2 scored epochs (1 more outside the recording), AASM stages');
});

it('draws a constant row as flat at a high sample rate, and a signal of one step beside a coarse channel as a signal', async () => {
  const v = await viewer();
  const open = async (name: string, signals: Parameters<typeof synthBytes>[0]['signals']) => {
    const input = v.get('file-input');
    input.files = [new File([synthBytes({ records: 12, signals }).slice()], name)];
    input.dispatchEvent(new Event('change'));
    await vi.waitFor(() => expect(v.state.info?.fileName).toBe(name));
    await v.whenIdle();
  };
  const row = { unit: 'uV', dmin: -32768, dmax: 32767 };
  const twelve = (record: number[]) => Array.from({ length: 12 }, () => record);
  v.get('hp').value = '0.1';
  v.get('hp').dispatchEvent(new Event('change'));
  await open('flat.edf', [{ ...row, label: 'C3', spr: 20000, pmin: -400, pmax: 400, records: twelve(Array(20000).fill(32000)) }]);
  expect(v.state.scales).toEqual([1]);
  // One step of C3 is 0.098 uV. The other channel has a thousand times the range and is constant.
  const step = Array.from({ length: 256 }, (_, i) => Math.round(Math.sin((2 * Math.PI * 8 * i) / 256)));
  await open('small.edf', [
    { ...row, label: 'C3', spr: 256, pmin: -3200, pmax: 3200, records: twelve(step) },
    { ...row, label: 'C4', spr: 20000, pmin: -3.2e6, pmax: 3.2e6, records: twelve(Array(20000).fill(1000)) },
  ]);
  expect(v.state.scales[0]).toBeGreaterThan(0.05);
  expect(v.state.scales[0]).toBeLessThan(0.5);
});

it('keeps real microvolt rows in the shared scale beside a coarse channel of the same unit', async () => {
  const v = await viewer();
  // One channel with a +/-1,000,000 uV range in 16 bits (one digital step is about 30.5 uV) next to EEG
  // rows whose real spread is 10 to 25 uV, all in uV. A floor taken from the coarsest step of the unit
  // swallows every real row and drops the shared scale to the placeholder 1; each row must instead be
  // compared with the rounding noise its own filters can leave.
  const row = { unit: 'uV', dmin: -32768, dmax: 32767 };
  const wave = (microvolts: number) => {
    const digital = Math.round((microvolts * 65535) / 200);
    return Array.from({ length: 64 }, (_, i) => Math.round(digital * Math.sin((2 * Math.PI * 8 * i) / 64)));
  };
  const data = synthBytes({ records: 12, signals: [
    { ...row, label: 'C3', spr: 64, pmin: -1000000, pmax: 1000000, records: Array.from({ length: 12 }, () => Array(64).fill(0)) },
    { ...row, label: 'C4', spr: 64, pmin: -100, pmax: 100, records: Array.from({ length: 12 }, () => wave(10)) },
    { ...row, label: 'O1', spr: 64, pmin: -100, pmax: 100, records: Array.from({ length: 12 }, () => wave(25)) },
    { ...row, label: 'O2', spr: 64, pmin: -100, pmax: 100, records: Array.from({ length: 12 }, () => wave(15)) },
  ] });
  const input = v.get('file-input');
  input.files = [new File([data.slice()], 'mixed.edf')];
  input.dispatchEvent(new Event('change'));
  await v.whenIdle();
  // The real rows measure 10 to 25 uV, so the shared scale follows them (nice(15) = 20); it must not
  // collapse to 1 because the coarse channel's step is about 30.5 uV.
  expect(v.state.scales.length).toBe(4);
  expect(v.state.scales[0]).toBeGreaterThanOrEqual(10);
  expect(v.state.scales[0]).toBeLessThanOrEqual(50);
  expect(v.state.scales).toEqual([v.state.scales[0], v.state.scales[0], v.state.scales[0], v.state.scales[0]]);
});

it('pages from a flat first window to signal and the shared scale follows the signal', async () => {
  const v = await viewer();
  // Display filters off, so a flat row is exactly flat and its spread is exactly 0: with no row above the
  // rounding noise of its own filters the shared scale is the placeholder 1 until a window measures something.
  for (const id of ['hp', 'lp', 'notch']) {
    v.get(id).value = '0';
    v.get(id).dispatchEvent(new Event('change'));
  }
  v.get('span').value = '20';
  v.get('span').dispatchEvent(new Event('change'));
  const row = { unit: 'uV', spr: 64, pmin: -100, pmax: 100, dmin: -32768, dmax: 32767 };
  const flat = Array.from({ length: 20 }, () => Array(64).fill(0));
  const wave = Array.from({ length: 64 }, (_, i) => Math.round(16384 * Math.sin((2 * Math.PI * 8 * i) / 64)));
  const signal = Array.from({ length: 20 }, () => wave);
  const data = synthBytes({ records: 40, signals: [
    { ...row, label: 'C3', records: [...flat, ...signal] },
    { ...row, label: 'C4', records: [...flat, ...signal] },
    { ...row, label: 'O1', records: [...flat, ...flat] },
    { ...row, label: 'O2', records: [...flat, ...flat] },
  ] });
  const input = v.get('file-input');
  input.files = [new File([data.slice()], 'flat-then-signal.edf')];
  input.dispatchEvent(new Event('change'));
  await v.whenIdle();
  expect(v.state.start).toBe(0);
  expect(v.state.scales).toEqual([1, 1, 1, 1]);
  v.goTo(20);
  await v.whenIdle();
  expect(v.state.start).toBe(20);
  const { scales } = v.state;
  expect(scales[0]).toBeGreaterThanOrEqual(50);
  expect(scales[0]).toBeLessThanOrEqual(100);
  expect(scales).toEqual([scales[0], scales[0], scales[0], scales[0]]);
});

it('keeps a measured scale while the rows of another unit stay flat', async () => {
  const v = await viewer();
  v.get('span').value = '20';
  v.get('span').dispatchEvent(new Event('change'));
  const row = { spr: 64, dmin: -32768, dmax: 32767 };
  const flat = Array.from({ length: 40 }, () => Array(64).fill(0));
  const wave = (size: number) => Array.from({ length: 64 }, (_, i) => Math.round(size * Math.sin((2 * Math.PI * 8 * i) / 64)));
  // Ten times the amplitude in the second half. The millivolt rows never show a signal.
  const signal = Array.from({ length: 40 }, (_, k) => wave(k < 20 ? 2600 : 26000));
  const data = synthBytes({ records: 40, signals: [
    { ...row, unit: 'uV', pmin: -100, pmax: 100, label: 'C3', records: signal },
    { ...row, unit: 'uV', pmin: -100, pmax: 100, label: 'C4', records: signal },
    { ...row, unit: 'mV', pmin: -1, pmax: 1, label: 'O1', records: flat },
    { ...row, unit: 'mV', pmin: -1, pmax: 1, label: 'O2', records: flat },
  ] });
  const input = v.get('file-input');
  input.files = [new File([data.slice()], 'two-units.edf')];
  input.dispatchEvent(new Event('change'));
  await v.whenIdle();
  expect(v.state.scales).toEqual([10, 10, 1, 1]);
  v.goTo(20);
  await v.whenIdle();
  expect(v.state.start).toBe(20);
  expect(v.state.scales).toEqual([10, 10, 1, 1]);
});

it('compares a derived row with the noise of its own filters when its two inputs have different steps', async () => {
  const v = await viewer();
  // F3 is a fine channel (+/-100 uV, one step about 0.003 uV) carrying a 20 uV sine; C3 is coarse
  // (+/-1,000,000 uV, one step about 30.5 uV) and constant. In the bipolar montage the row F3-C3 derives
  // from both inputs: the rounding noise of its own filters scales with the derived data, not with the
  // coarse input's step, so the 20 uV signal must set the scale instead of falling under a unit-wide floor.
  const row = { unit: 'uV', dmin: -32768, dmax: 32767, spr: 64 };
  const wave = Array.from({ length: 64 }, (_, i) => Math.round(6554 * Math.sin((2 * Math.PI * 8 * i) / 64)));
  const data = synthBytes({ records: 12, signals: [
    { ...row, label: 'F3', pmin: -100, pmax: 100, records: Array.from({ length: 12 }, () => wave) },
    { ...row, label: 'C3', pmin: -1000000, pmax: 1000000, records: Array.from({ length: 12 }, () => Array(64).fill(1000)) },
  ] });
  const input = v.get('file-input');
  input.files = [new File([data.slice()], 'derived.edf')];
  input.dispatchEvent(new Event('change'));
  await v.whenIdle();
  v.get('montage').value = 'bipolar';
  v.get('montage').dispatchEvent(new Event('change'));
  // applyMontage is async, so whenIdle alone would see the previous window still idle and return before the
  // new window is even asked for: wait for the channel list to become the one bipolar row first.
  await vi.waitFor(() => expect(v.state.channels.length).toBe(1), { timeout: 5000 });
  await v.whenIdle();
  // One bipolar row, F3-C3: the 20 uV sine rides on the coarse channel's constant, and the shared scale
  // follows the sine (nice(20) = 20) instead of collapsing to 1 under the coarse input's 30.5 uV step.
  expect(v.state.scales.length).toBe(1);
  expect(v.state.scales[0]).toBeGreaterThanOrEqual(10);
  expect(v.state.scales[0]).toBeLessThanOrEqual(50);
});

it('shares one scale across the uV and micro-sign spellings of one unit', async () => {
  const v = await viewer();
  // Two EEG rows in one physical unit spelled two ways: C3 in uV with a 10 uV sine, C4 in the micro-sign
  // spelling with a 30 uV sine. The header reader decodes fields as latin-1, so the micro sign travels as
  // byte 0xB5; synthBytes encodes UTF-8, so that byte is patched in after building. Grouped by exact string
  // the rows would take scales 10 and 50; compared through unitKey they are one group and share one scale.
  const row = { spr: 64, pmin: -100, pmax: 100, dmin: -32768, dmax: 32767 };
  const wave = (microvolts: number) => {
    const digital = Math.round((microvolts * 65535) / 200);
    return Array.from({ length: 64 }, (_, i) => Math.round(digital * Math.sin((2 * Math.PI * 8 * i) / 64)));
  };
  const signals = [
    { ...row, label: 'C3', unit: 'uV', records: Array.from({ length: 12 }, () => wave(10)) },
    { ...row, label: 'C4', unit: 'uV', records: Array.from({ length: 12 }, () => wave(30)) },
  ];
  const data = synthBytes({ records: 12, signals });
  // The 8-byte unit field of signal i sits at 256 + 96 * signalCount + 8 * i (16-byte labels and 80-byte
  // transducers of every signal come first); patch C4's first unit byte to the latin-1 micro sign.
  const unitAt = (i: number) => 256 + 96 * signals.length + 8 * i;
  data[unitAt(1)] = 0xb5;
  const input = v.get('file-input');
  input.files = [new File([data.slice()], 'micro-spellings.edf')];
  input.dispatchEvent(new Event('change'));
  await v.whenIdle();
  expect(v.state.scales.length).toBe(2);
  expect(v.state.scales[0]).toBe(v.state.scales[1]);
  expect(v.state.scales[0]).toBeGreaterThanOrEqual(10);
  expect(v.state.scales[0]).toBeLessThanOrEqual(100);
});

it('shares one scale across the uV and UV spellings of one unit', async () => {
  const v = await viewer();
  // As above, but C4 spells the unit 'UV': both rows display as µV, so they must share one scale
  // instead of taking scales 10 and 50 as separate groups.
  const row = { spr: 64, pmin: -100, pmax: 100, dmin: -32768, dmax: 32767 };
  const wave = (microvolts: number) => {
    const digital = Math.round((microvolts * 65535) / 200);
    return Array.from({ length: 64 }, (_, i) => Math.round(digital * Math.sin((2 * Math.PI * 8 * i) / 64)));
  };
  const data = synthBytes({ records: 12, signals: [
    { ...row, label: 'C3', unit: 'uV', records: Array.from({ length: 12 }, () => wave(10)) },
    { ...row, label: 'C4', unit: 'UV', records: Array.from({ length: 12 }, () => wave(30)) },
  ] });
  const input = v.get('file-input');
  input.files = [new File([data.slice()], 'uv-spellings.edf')];
  input.dispatchEvent(new Event('change'));
  await v.whenIdle();
  expect(v.state.scales.length).toBe(2);
  expect(v.state.scales[0]).toBe(v.state.scales[1]);
});

it('keeps a mostly flat window provisional when a filter pre-echoes a later onset', async () => {
  const v = await viewer();
  // Default display filters (1 Hz high-pass). The zero-phase filter reads ahead into the onset at 20 s and
  // leaves a pre-echo inside the flat first window (about a quarter of its columns carry amplitude), but the
  // typical deviation - the median of |v - median| - stays at rounding noise, so the scale is not settled:
  // paging to the signal fits it instead of keeping the pre-echo's.
  v.get('span').value = '20';
  v.get('span').dispatchEvent(new Event('change'));
  const row = { unit: 'uV', spr: 64, pmin: -100, pmax: 100, dmin: -32768, dmax: 32767 };
  const flat = Array.from({ length: 20 }, () => Array(64).fill(0));
  const sine = (r: number) => Array.from({ length: 64 }, (_, i) => Math.round(16384 * Math.sin((2 * Math.PI * 8 * (r * 64 + i)) / 64)));
  const signal = Array.from({ length: 20 }, (_, r) => sine(r + 20));
  const data = synthBytes({
    records: 40,
    signals: [
      { ...row, label: 'C3', records: [...flat, ...signal] },
      { ...row, label: 'C4', records: [...flat, ...signal] },
      { ...row, label: 'O1', records: [...flat, ...flat] },
      { ...row, label: 'O2', records: [...flat, ...flat] },
    ],
  });
  const input = v.get('file-input');
  input.files = [new File([data.slice()], 'flat-then-signal.edf')];
  input.dispatchEvent(new Event('change'));
  await v.whenIdle();
  const first = v.state.scales[0];
  v.goTo(20);
  await v.whenIdle();
  expect(v.state.start).toBe(20);
  const { scales } = v.state;
  expect(scales[0]).toBeGreaterThan(first);
  expect(scales[0]).toBeGreaterThanOrEqual(50);
  expect(scales[0]).toBeLessThanOrEqual(100);
  expect(scales).toEqual([scales[0], scales[0], scales[0], scales[0]]);
});

it('does not measure what the filters spread through a whole window before the signal starts', async () => {
  // PhysioNet's Sleep-EDF telemetry night ST7011J0 is flat for its first 18.6 s. A window of 5 or 10 s then holds only
  // what the high-pass spreads ahead of the signal, in every column: far above the rounding noise, far below the EEG.
  const v = await viewer();
  v.get('hp').value = '0.3';
  v.get('hp').dispatchEvent(new Event('change'));
  v.get('span').value = '10';
  v.get('span').dispatchEvent(new Event('change'));
  const row = { unit: 'uV', spr: 100, pmin: -100, pmax: 100, dmin: -32768, dmax: 32767 };
  const flat = Array.from({ length: 20 }, () => Array(100).fill(0));
  const signal = Array.from({ length: 40 }, () => Array.from({ length: 100 }, (_, i) => Math.round(16384 * Math.sin((2 * Math.PI * 8 * i) / 100))));
  const data = synthBytes({ records: 60, signals: ['Fpz-Cz', 'Pz-Oz'].map((label) => ({ ...row, label, records: [...flat, ...signal] })) });
  const input = v.get('file-input');
  input.files = [new File([data.slice()], 'flat-start.edf')];
  input.dispatchEvent(new Event('change'));
  await v.whenIdle();
  for (const start of [10, 20, 30, 40]) {
    v.goTo(start);
    await v.whenIdle();
    if (start > 10) expect(v.state.scales, `at ${start} s`).toEqual([50, 50]);
  }
});

it('fits a short signal at the end of a flat window, so its waves stay in their rows', async () => {
  const v = await viewer();
  for (const id of ['hp', 'lp', 'notch']) {
    v.get(id).value = '0';
    v.get(id).dispatchEvent(new Event('change'));
  }
  v.get('span').value = '20';
  v.get('span').dispatchEvent(new Event('change'));
  const row = { unit: 'uV', spr: 64, pmin: -100, pmax: 100, dmin: -32768, dmax: 32767 };
  const sine = Array.from({ length: 64 }, (_, i) => Math.round(16384 * Math.sin((2 * Math.PI * 8 * i) / 64)));
  // Signal in the last four of the first twenty seconds.
  const records = Array.from({ length: 40 }, (_, r) => (r < 16 ? Array(64).fill(0) : sine));
  const data = synthBytes({ records: 40, signals: ['C3', 'C4'].map((label) => ({ ...row, label, records })) });
  const input = v.get('file-input');
  input.files = [new File([data.slice()], 'short-signal.edf')];
  input.dispatchEvent(new Event('change'));
  await v.whenIdle();
  expect(v.state.scales[0]).toBeGreaterThanOrEqual(50);
  expect(v.state.scales[0]).toBeLessThanOrEqual(100);
});

async function artifactOnAllRows(filtersOff: boolean) {
  const v = await viewer();
  if (filtersOff) {
    for (const id of ['hp', 'lp', 'notch']) {
      v.get(id).value = '0';
      v.get(id).dispatchEvent(new Event('change'));
    }
  }
  v.get('span').value = '20';
  v.get('span').dispatchEvent(new Event('change'));
  const row = { unit: 'uV', spr: 64, pmin: -1000, pmax: 1000, dmin: -32768, dmax: 32767 };
  const sine = (amp: number, r: number) =>
    Array.from({ length: 64 }, (_, i) => Math.round((amp / 2000) * 65535 * Math.sin((2 * Math.PI * 8 * (r * 64 + i)) / 64)));
  const band = (amp: number, from: number) => Array.from({ length: 20 }, (_, r) => sine(amp, r + from));
  const data = synthBytes({
    records: 60,
    signals: ['C3', 'C4', 'O1', 'O2'].map((label) => ({
      ...row,
      label,
      records: [...band(50, 0), ...band(600, 20), ...band(5, 40)],
    })),
  });
  const input = v.get('file-input');
  input.files = [new File([data.slice()], 'artifact.edf')];
  input.dispatchEvent(new Event('change'));
  await v.whenIdle();
  const open = v.state.scales.slice();
  expect(open[0]).toBeGreaterThan(1);
  expect(open).toEqual([open[0], open[0], open[0], open[0]]);
  v.goTo(20);
  await v.whenIdle();
  expect(v.state.scales).toEqual(open);
  v.goTo(40);
  await v.whenIdle();
  expect(v.state.scales).toEqual(open);
}

it('never moves a measured scale for an artifact on all rows with the filters off', async () => {
  await artifactOnAllRows(true);
});

it('never moves a measured scale for an artifact on all rows under the default filters', async () => {
  await artifactOnAllRows(false);
});

it('never moves a measured scale for an artifact on one row', async () => {
  const v = await viewer();
  for (const id of ['hp', 'lp', 'notch']) {
    v.get(id).value = '0';
    v.get(id).dispatchEvent(new Event('change'));
  }
  v.get('span').value = '20';
  v.get('span').dispatchEvent(new Event('change'));
  const row = { unit: 'uV', spr: 64, pmin: -1000, pmax: 1000, dmin: -32768, dmax: 32767 };
  const sine = (amp: number, r: number) =>
    Array.from({ length: 64 }, (_, i) => Math.round((amp / 2000) * 65535 * Math.sin((2 * Math.PI * 8 * (r * 64 + i)) / 64)));
  const band = (amp: number, from: number) => Array.from({ length: 20 }, (_, r) => sine(amp, r + from));
  const data = synthBytes({
    records: 60,
    signals: [
      { ...row, label: 'C3', records: [...band(50, 0), ...band(600, 20), ...band(5, 40)] },
      { ...row, label: 'C4', records: [...band(50, 0), ...band(50, 20), ...band(5, 40)] },
    ],
  });
  const input = v.get('file-input');
  input.files = [new File([data.slice()], 'artifact-one-row.edf')];
  input.dispatchEvent(new Event('change'));
  await v.whenIdle();
  const open = v.state.scales.slice();
  expect(open[0]).toBeGreaterThan(1);
  expect(open).toEqual([open[0], open[0]]);
  v.goTo(20);
  await v.whenIdle();
  expect(v.state.scales).toEqual(open);
  v.goTo(40);
  await v.whenIdle();
  expect(v.state.scales).toEqual(open);
});

it('refits a provisional scale on each page until a window measures: flat - signal - flat - signal', async () => {
  const v = await viewer();
  for (const id of ['hp', 'lp', 'notch']) {
    v.get(id).value = '0';
    v.get(id).dispatchEvent(new Event('change'));
  }
  v.get('span').value = '20';
  v.get('span').dispatchEvent(new Event('change'));
  const row = { unit: 'uV', spr: 64, pmin: -100, pmax: 100, dmin: -32768, dmax: 32767 };
  const sine = (r: number) => Array.from({ length: 64 }, (_, i) => Math.round(16384 * Math.sin((2 * Math.PI * 8 * (r * 64 + i)) / 64)));
  const flat = Array.from({ length: 20 }, () => Array(64).fill(0));
  const signal = Array.from({ length: 20 }, (_, r) => sine(r + 20));
  const signal2 = Array.from({ length: 20 }, (_, r) => sine(r + 60));
  const data = synthBytes({
    records: 80,
    signals: [
      { ...row, label: 'C3', records: [...flat, ...signal, ...flat, ...signal2] },
      { ...row, label: 'C4', records: [...flat, ...signal, ...flat, ...signal2] },
    ],
  });
  const input = v.get('file-input');
  input.files = [new File([data.slice()], 'flat-signal-flat-signal.edf')];
  input.dispatchEvent(new Event('change'));
  await v.whenIdle();
  expect(v.state.scales).toEqual([1, 1]);
  v.goTo(20);
  await v.whenIdle();
  const fitted = v.state.scales.slice();
  expect(fitted[0]).toBeGreaterThan(1);
  expect(fitted).toEqual([fitted[0], fitted[0]]);
  v.goTo(40);
  await v.whenIdle();
  expect(v.state.scales).toEqual(fitted);
  v.goTo(60);
  await v.whenIdle();
  expect(v.state.scales).toEqual(fitted);
});

it('measures a quiet but real signal on the first window and keeps it', async () => {
  const v = await viewer();
  for (const id of ['hp', 'lp', 'notch']) {
    v.get(id).value = '0';
    v.get(id).dispatchEvent(new Event('change'));
  }
  v.get('span').value = '20';
  v.get('span').dispatchEvent(new Event('change'));
  const row = { unit: 'uV', spr: 64, pmin: -100, pmax: 100, dmin: -32768, dmax: 32767 };
  const sine = (r: number) => Array.from({ length: 64 }, (_, i) => Math.round(983 * Math.sin((2 * Math.PI * 8 * (r * 64 + i)) / 64)));
  const quiet = Array.from({ length: 20 }, (_, r) => sine(r));
  const flat = Array.from({ length: 20 }, () => Array(64).fill(0));
  const data = synthBytes({
    records: 40,
    signals: [
      { ...row, label: 'C3', records: [...quiet, ...flat] },
      { ...row, label: 'C4', records: [...quiet, ...flat] },
    ],
  });
  const input = v.get('file-input');
  input.files = [new File([data.slice()], 'quiet.edf')];
  input.dispatchEvent(new Event('change'));
  await v.whenIdle();
  expect(v.state.scales).toEqual([5, 5]);
  v.goTo(20);
  await v.whenIdle();
  expect(v.state.scales).toEqual([5, 5]);
});

it('names a unit spelled like an object property as itself on the row label', async () => {
  const v = await viewer();
  // toString fits the 8-byte unit field and sits on Object.prototype; a plain object lookup would read it
  // as the inherited function and print its source instead of the unit.
  const row = { unit: 'toString', spr: 64, pmin: -100, pmax: 100, dmin: -32768, dmax: 32767 };
  const wave = Array.from({ length: 64 }, (_, i) => Math.round(16384 * Math.sin((2 * Math.PI * 8 * i) / 64)));
  const data = synthBytes({ records: 4, signals: [{ ...row, label: 'C3', records: Array.from({ length: 4 }, () => wave) }] });
  const input = v.get('file-input');
  input.files = [new File([data.slice()], 'unit.edf')];
  input.dispatchEvent(new Event('change'));
  await v.whenIdle();
  const scrollContent = v.get('labels').options[0];
  const rows = scrollContent.options;
  expect(rows).toHaveLength(1);
  expect(rows[0].options[0].title).toBe('C3, 64 Hz, toString');
});
