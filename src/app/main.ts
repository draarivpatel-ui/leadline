/**
 * The viewer page. All reading and signal processing happens in the engine Worker (src/core); this file holds
 * view state, input handling and drawing. Window requests are coalesced: one in flight at a time, and a reply
 * for a superseded request is dropped.
 */
import { createEngineClient, heartScaleLabel, isEegLike, isSleepRecording, parseElectrode, stageOf, unitKey, type AnnotationItem, type BandPowerResult, type Derivation, type Hypnogram, type RecordingInfo, type SpectrogramTile, type WindowResult } from '../core/index';
import { CLOCK_WARNING } from '../core/edf/recording';
import type { RequestCount } from '../core/protocol';
import { addAnnotations } from './annotations';
import { derivationKey, displayedBarScale, dragChannelGain, meaningfulChannelGain, stepChannelGain } from './channels';
import { MEASUREMENT_KEY, fixedSensitivityScale, measurementMatches, microvoltsPerUnit, parseMeasurement, parseMeasurementLength, pxPerMm, speedWindowSeconds, type MmMeasurement } from './clinical';
import { fmtVal, fmtRate } from './readout';
import { FigureTooLargeError, makeFigure } from './figure';
import { depthLabels, drawDepth, drawSpectrogram, drawTraces, readPalette, sizeCanvas, specAxis, spectrogramImage, type Palette } from './render';
import { formatFileSize } from './size';
import { chooseTickStep } from './ticks';
import { clockTimeAt, fmtDuration, hms } from './time';
import { displayedView, markInView } from './view';

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;

const worker = new Worker(new URL('../core/worker.ts', import.meta.url), { type: 'module' });
const eeg = createEngineClient(worker);

const SAMPLES: Record<string, { files: string[]; spectrogram?: number }> = {
  sleep: { files: ['SC4001E0-PSG-sleep-excerpt.edf', 'SC4001EC-Hypnogram.edf'] },
  motor: { files: ['S001R03.edf'] },
};

interface PowerZone {
  start: number;
  end: number;
}

interface State {
  info: RecordingInfo | null;
  channels: Derivation[];
  start: number;
  span: number;
  gain: number;
  /** Chosen base sensitivity in microvolts per millimetre at gain 1, or null for the present fitted scale. */
  sensitivity: number | null;
  /** Chosen paper speed in millimetres per second, or null while the window menu is a duration. */
  speed: number | null;
  /** The speed setting of the window result actually drawn, which trails the control while a new window is read. */
  winSpeed: number | null;
  /** Actual CSS pixel width of the drawn window. While the element is wider or narrower, its speed is not named. */
  winWidth: number;
  /** CSS px/mm context of the drawn window. A ruler or device-scale change makes its old speed unnamed. */
  winPxmm: number;
  mmMeasurement: MmMeasurement | null;
  grid: number;
  /** View-only multipliers by derivation key. Missing rows use the shared scale. */
  channelGain: Map<string, number>;
  /** Derivation keys marked bad for this open file. Bipolar pairs use these; single-electrode rows use badElectrodes. */
  badChannels: Set<string>;
  /** Electrode or signal identity keys marked bad for this open file. */
  badElectrodes: Set<string>;
  /** Hidden derivation keys by montage id for this open file. */
  hiddenChannels: Map<string, Set<string>>;
  scales: number[];
  offsets: number[];
  tight: boolean[];
  win: WindowResult | null;
  /** The settings `win` was read with. The controls are ahead of it while a new window is being read. */
  winFacts: { label: string; value: string }[];
  annotations: AnnotationItem[];
  triggerScan: 'none' | 'reading' | 'ready' | 'limited' | 'error';
  triggerCount: number;
  hyp: Hypnogram | null;
  spec: SpectrogramTile | null;
  specImage: HTMLCanvasElement | null;
  powerZones: { a: PowerZone | null; b: PowerZone | null };
  power: BandPowerResult | null;
  powerBusy: boolean;
  powerStatus: string;
  cursorX: number | null;
  rescale: boolean;
  /** Units whose shared scale is not settled, because no window showed a steady signal yet. */
  unmeasured: Set<string>;
  showStageMarks: boolean;
  showTriggers: boolean;
  requestBaseline: number;
  /** Bumped whenever the montage or filters change; a window asked for under an older value is dropped. */
  settingsGen: number;
  /** True once the user picks a filter; until then each file opens with the defaults for its kind. */
  filtersTouched: boolean;
  /** The settings generation whose skipped filters were last announced. */
  announcedGen: number;
}

const S: State = {
  info: null,
  channels: [],
  start: 0,
  span: window.matchMedia('(max-width: 760px)').matches ? 10 : 30,
  gain: 1,
  sensitivity: null,
  speed: null,
  winSpeed: null,
  winWidth: 0,
  winPxmm: 0,
  mmMeasurement: loadMeasurement(),
  grid: 1,
  channelGain: new Map(),
  badChannels: new Set(),
  badElectrodes: new Set(),
  hiddenChannels: new Map(),
  scales: [],
  offsets: [],
  tight: [],
  win: null,
  winFacts: [],
  annotations: [],
  triggerScan: 'none',
  triggerCount: 0,
  hyp: null,
  spec: null,
  specImage: null,
  powerZones: { a: null, b: null },
  power: null,
  powerBusy: false,
  powerStatus: '',
  cursorX: null,
  rescale: true,
  unmeasured: new Set(),
  showStageMarks: false,
  showTriggers: true,
  requestBaseline: 0,
  settingsGen: 0,
  filtersTouched: false,
  announcedGen: 0,
};

// Keep the menu choice when the current recording is shorter than that window.
let selectedWindow = String(S.span);

function loadMeasurement(): MmMeasurement | null {
  try {
    return parseMeasurement(localStorage.getItem(MEASUREMENT_KEY));
  } catch {
    return null;
  }
}

const dprNow = () => window.devicePixelRatio || 1;
const pxmmNow = () => pxPerMm(S.mmMeasurement, dprNow());
const scaleWord = () => (measurementMatches(S.mmMeasurement, dprNow()) ? 'measured' : 'nominal');

let P: Palette = readPalette();
const tracesCanvas = $<HTMLCanvasElement>('traces');
const tracesWrap = $('traces-wrap');
const labels = $('labels');
const labelRows = document.createElement('div');
labelRows.className = 'label-rows';
labels.append(labelRows);
const viewer = $('viewer');
// One set of row tools lives beside the label column, so it never covers the channel words or measurements.
const rowTools = document.createElement('span');
rowTools.className = 'row-tools';
viewer.append(rowTools);
const depthCanvas = $<HTMLCanvasElement>('depth');
const specCanvas = $<HTMLCanvasElement>('spec');

/* ---------------- network proof ---------------- */
// Counted as they come in: the browser's own list stops at 250 entries and leaves out what the worker requests.
let pageRequests = 0;
let workerRequests = 0;
function updateProof() {
  const n = pageRequests + workerRequests - S.requestBaseline;
  $('req-count').textContent = String(n);
  const word = n === 1 ? 'request' : 'requests';
  $('req-word').textContent = `network ${word}`;
  $('req-word-short').textContent = word;
}
const pageObserver = new PerformanceObserver((list) => {
  pageRequests += list.getEntries().length;
  updateProof();
});
pageObserver.observe({ type: 'resource' });
worker.addEventListener('message', (ev: MessageEvent<Partial<RequestCount>>) => {
  if (ev.data.requests === undefined) return;
  workerRequests += ev.data.requests;
  updateProof();
});

/* ---------------- opening files ---------------- */
let selection = 0;
let openQueue = Promise.resolve();
function openFiles(files: File[], allowTruncated = false) {
  if (files.length === 0) return;
  cancelChannelGestures();
  clearRowAnnouncement();
  const ticket = ++selection;
  opening++;
  // The worker owns one recording. Finish its companion files and page setup before replacing it.
  const run = () => readFiles(files, allowTruncated);
  openQueue = openQueue.then(run, run).finally(() => {
    opening--;
    if (ticket === selection) setBusy(false);
    pump();
  });
  return openQueue;
}

async function readFiles(files: File[], allowTruncated: boolean) {
  showError(null);
  setBusy(true);
  // An average-reference answer for the old file must not rename or request rows on the new one.
  averageReferenceTicket++;
  pendingAverageChannels = null;
  // The worker has the file before the page is set up, so its requests count from here.
  const workerBefore = workerRequests;
  const sorted = [...files].sort((a, b) => b.size - a.size);
  let candidate = sorted[0];
  try {
    let info: RecordingInfo | undefined;
    let failed: { file: File; error: unknown } | undefined;
    // From here until the file is fully set up, no window is asked for, and replies to earlier ones are dropped:
    // the worker may already hold the new file while the page still shows the old one.
    // Not a settings change: if the current filters were announced, they stay announced (no repeat on the next pan).
    if (S.announcedGen === S.settingsGen) S.announcedGen++;
    S.settingsGen++;
    // A short recording can be smaller than its scoring. Look for signals before adding anything to the old file.
    for (const file of sorted) {
      candidate = file;
      try {
        info = await eeg.open(file, { requireSignals: true, allowTruncated });
        break;
      } catch (e) {
        const code = (e as { code?: string }).code;
        if (code === 'ANNOTATIONS_ONLY') continue;
        if (code === 'TRUNCATED') throw e;
        // Keep the first candidate's error if nothing opens. Later non-recording files are only named by addAnnotations.
        if (file === sorted[0] || /\.(edf|bdf|rec)$/i.test(file.name)) failed ??= { file, error: e };
      }
    }
    if (!info && failed) {
      // The recording itself is damaged: say why, and keep its scoring off the recording that is open.
      candidate = failed.file;
      throw failed.error;
    }
    if (!info) {
      candidate = sorted[0];
      if (!S.info) throw new Error('It holds only annotations (for example a hypnogram). Open it together with its recording by selecting both files.');
      // A recording is open: add these annotations to it.
      const message = await addAnnotations(eeg, sorted, fileNotes);
      await refreshAnnotations();
      showToast(message);
      return;
    }
    const notes: string[] = [];
    await addAnnotations(eeg, sorted.filter((file) => file !== candidate), notes);
    await loaded(info, notes, workerBefore);
  } catch (e) {
    const err = e as { message: string; code?: string };
    if (err.code === 'TRUNCATED') {
      // Common after a crash or a full disk: offer the complete records instead of refusing the file.
      const complete = Number(/only (\d+) complete/.exec(err.message)?.[1] ?? Number.NaN);
      const msg = `${candidate.name} ends early. ${err.message}${complete === 0 ? ' No complete record is left to show.' : ''}`;
      const action = complete === 0 ? undefined : { label: complete > 0 ? `Open the ${complete} complete ${complete === 1 ? 'record' : 'records'}` : 'Open the complete records', run: () => openFiles(files, true) };
      if (S.info) showToast(msg, action);
      else showError(msg, action);
      return;
    }
    const msg = `${candidate.name} could not be opened. ${err.message} Choose another EDF, EDF+ or BDF file.`;
    if (S.info) {
      // Keep the recording that is open; the worker still holds it.
      showToast(msg);
    } else {
      showError(msg);
    }
  }
}

async function openSample(key: string) {
  const ticket = ++selection;
  const s = SAMPLES[key];
  closeMenu();
  setBusy(true);
  try {
    const files = await Promise.all(
      s.files.map(async (name) => {
        const r = await fetch(new URL(`samples/${name}`, document.baseURI));
        if (!r.ok) throw new Error(`The sample ${name} could not be loaded (${r.status}).`);
        return new File([await r.blob()], name);
      }),
    );
    if (ticket === selection) await openFiles(files);
  } catch (e) {
    if (ticket !== selection) return;
    showError((e as Error).message);
    setBusy(false);
  }
}

let fileNotes: string[] = [];
async function loaded(info: RecordingInfo, notes: string[], workerBefore: number) {
  // A reply still on its way for the previous file must not be drawn on this one.
  settingsChanged();
  S.info = info;
  fileNotes = notes;
  S.start = 0;
  S.win = null;
  S.winWidth = 0;
  S.winPxmm = 0;
  specTicket++;
  S.spec = null;
  S.specImage = null;
  resetPower();
  showSpecEmpty(false);
  S.rescale = true;
  S.channelGain.clear();
  S.badChannels.clear();
  S.badElectrodes.clear();
  S.hiddenChannels.clear();
  resetChannelPicker();
  updateResetRows();
  updateBadNotes();
  // A missing face can use the chart's fallback font without losing the recording.
  await Promise.allSettled(['500 12px Sounding', '600 12px Sounding', 'italic 500 12px Sounding'].map((f) => document.fonts.load(f)));
  pageRequests += pageObserver.takeRecords().length;
  S.requestBaseline = pageRequests + workerBefore;
  updateProof();
  // Montage options.
  const sel = $<HTMLSelectElement>('montage');
  sel.innerHTML = '';
  for (const m of info.montages) {
    const o = document.createElement('option');
    o.value = m.id;
    o.textContent = m.count ? `${m.name} (${m.count})` : `${m.name}, not available`;
    o.disabled = m.count === 0;
    sel.append(o);
  }
  sel.value = 'referential';
  appliedMontageId = 'referential';
  sel.disabled = info.montages.filter((m) => m.count > 0).length < 2;
  for (const m of info.montages) {
    const o = [...sel.options].find((x) => x.value === m.id);
    if (o) o.title = m.note ?? '';
  }
  S.channels = await eeg.channels();
  refreshChannelKeys();
  activeChannelRow = 0;
  refreshVisibleChannels();
  cancelChannelGestures();
  clearRowAnnouncement();
  S.annotations = await eeg.annotations();
  S.triggerScan = 'none';
  S.triggerCount = 0;
  S.hyp = await eeg.hypnogram();
  if (S.hyp.epochs.length === 0) S.hyp = null;
  // Firefox keeps the tick over a reload.
  S.showStageMarks = $<HTMLInputElement>('ann-stages').checked;
  S.showTriggers = $<HTMLInputElement>('ann-triggers').checked;
  if (!S.filtersTouched) setFilterControls(isSleepRecording(S.channels, !!S.hyp) ? SLEEP_FILTERS : EEG_FILTERS);
  await applyFilters(false);
  S.announcedGen = S.settingsGen; // the row marks say it on open; the toast is for changes
  const spanControl = $<HTMLSelectElement>('span');
  spanControl.value = selectedWindow;
  useWindowChoice(false);
  S.grid = S.hyp ? 30 : 1;
  $<HTMLSelectElement>('grid').value = String(S.grid);
  document.body.classList.add('has-file');
  $('start').hidden = true;
  $('viewer').hidden = false;
  $('chart').hidden = false;
  $('chart').classList.toggle('no-stages', !S.hyp);
  document.title = `${info.fileName} · Leadline`;
  powerCanAutoSelect = true;
  pendingAverageChannels = null;
  fillSpecChannels();
  renderFacts();
  renderAnnotations();
  layout(false);
  updateSpeedWindow();
  requestWindow();
  loadSpectrogram();
  // The first window is asked for while this file is still counted as opening. Let it reach the screen first;
  // the scan starts afterwards and shares the worker with paging the way the spectrogram does.
  void whenIdle().then(() => {
    if (S.info === info) void readStatusTriggers(info);
  });
}

/** Starts the background Status scan. Its answer is for this info object: S.info stays the same one until another file opens. */
async function readStatusTriggers(file: RecordingInfo) {
  if (!file.hasBioSemiStatus) return;
  S.triggerScan = 'reading';
  renderAnnotations();
  try {
    const scan = await eeg.scanStatusTriggers();
    if (S.info !== file) return;
    if (scan.state === 'none') {
      S.triggerScan = 'none';
      renderAnnotations();
      return;
    }
    const withoutOldTriggers = S.annotations.filter((a) => a.trigger === undefined);
    S.annotations = [...withoutOldTriggers, ...scan.triggers].sort((a, b) => a.onset - b.onset);
    S.triggerScan = scan.state === 'limited' ? 'limited' : 'ready';
    S.triggerCount = scan.count;
    file.annotationCount = S.annotations.length;
    renderFacts();
    renderAnnotations();
    requestAnimationFrame(onResize);
    renderAxes();
    draw();
  } catch (e) {
    if (S.info !== file || (e as Error).name === 'AbortError') return;
    S.triggerScan = 'error';
    renderAnnotations();
  }
}

async function refreshAnnotations() {
  S.annotations = await eeg.annotations();
  const h = await eeg.hypnogram();
  S.hyp = h.epochs.length ? h : null;
  if (S.info) S.info.annotationCount = S.annotations.length;
  $('chart').classList.toggle('no-stages', !S.hyp);
  renderFacts();
  renderAnnotations();
  requestAnimationFrame(onResize);
  renderAxes();
  draw();
}

/* ---------------- settings ---------------- */
/** Display filters a file opens with. Sleep scoring uses 0.3 to 35 Hz (AASM); 1 Hz would shrink 0.5 Hz slow waves to 6%. */
const SLEEP_FILTERS = { hp: '0.3', lp: '35' };
const EEG_FILTERS = { hp: '1', lp: '70' };

function setFilterControls(f: { hp: string; lp: string }) {
  $<HTMLSelectElement>('hp').value = f.hp;
  $<HTMLSelectElement>('lp').value = f.lp;
}

/** Marks the start of a settings change: any window reply asked for before it is dropped, and rows rescale. */
function settingsChanged() {
  S.settingsGen++;
  S.rescale = true;
}

async function applyFilters(redraw = true) {
  const num = (id: string) => Number($<HTMLSelectElement>(id).value);
  invalidatePower();
  settingsChanged();
  try {
    await eeg.setSettings({ filters: { highpass: num('hp'), lowpass: num('lp'), notch: num('notch'), order: 2, notchQ: 30 } });
  } catch (e) {
    showToast((e as Error).message);
    return;
  }
  if (redraw) requestWindow();
}

async function applyMontage() {
  cancelChannelGestures();
  clearRowAnnouncement();
  const activeKey = channelKeyAt(activeChannelRow);
  const select = $<HTMLSelectElement>('montage');
  const id = select.value as 'referential' | 'bipolar' | 'average';
  invalidatePower();
  settingsChanged();
  try {
    await eeg.setSettings({ montage: id, averageExcludedSignals: averageExcludedSignals() });
    S.channels = await eeg.channels();
  } catch (e) {
    // The rows on screen are still the old montage. Never leave the select or the worker claiming the new one.
    select.value = appliedMontageId;
    try {
      await eeg.setSettings({ montage: appliedMontageId, averageExcludedSignals: averageExcludedSignals() });
    } catch {
      // The first error is the one the reader can act on.
    }
    showToast((e as Error).message);
    return;
  }
  appliedMontageId = id;
  refreshChannelKeys();
  const nextActive = activeKey ? channelKeys.indexOf(activeKey) : -1;
  activeChannelRow = nextActive >= 0 ? nextActive : Math.min(activeChannelRow, Math.max(0, S.channels.length - 1));
  refreshVisibleChannels();
  cancelChannelGestures();
  clearRowAnnouncement();
  updateResetRows();
  updateBadNotes();
  // Again, now that the channel list is the new one: a reply that arrived in between belongs to neither.
  settingsChanged();
  const note = S.info?.montages.find((m) => m.id === id)?.note;
  const averageNotice = averageReferenceNotice();
  const lead = [note, averageNotice].filter(Boolean).join(' ');
  if (lead) showToast(lead);
  pendingNote = lead;
  S.win = null;
  S.winWidth = 0;
  S.winPxmm = 0;
  S.spec = null;
  S.specImage = null;
  specReferenceDirty = false;
  pendingAverageChannels = null;
  setTraceScroll(0);
  fillSpecChannels();
  layout();
  requestWindow();
  loadSpectrogram();
}

/* ---------------- window requests ---------------- */
let inflight = false;
/** True when a bad-mark reference change has cleared the spectrogram and the next drawn window may rebuild it. */
let specReferenceDirty = false;
/** Files being opened; windows wait until the new file is set up. */
let opening = 0;
let wanted = 0;
let served = 0;
function requestWindow() {
  wanted++;
  pump();
}

async function pump() {
  if (inflight || opening > 0 || !S.info || served === wanted) {
    releaseIdle();
    return;
  }
  inflight = true;
  const ticket = wanted;
  const gen = S.settingsGen;
  const start = S.start;
  const span = S.span;
  const requestSpeed = S.speed;
  const cssWidth = tracesWrap.clientWidth;
  const requestPxmm = pxmmNow();
  const width = Math.min(4096, Math.max(64, Math.round(cssWidth)));
  try {
    const win = await eeg.readWindow({ start, duration: span, width });
    // A reply asked for under other settings is never drawn (its rows may not even be this montage's). Under the
    // same settings, a newer request supersedes it only if the view moved since it was asked.
    if (gen === S.settingsGen && (ticket === wanted || (start === S.start && span === S.span))) {
      S.win = win;
      S.winWidth = cssWidth;
      S.winPxmm = requestPxmm;
      S.winFacts = settingFacts(win.duration, requestSpeed);
      S.winSpeed = requestSpeed;
      if (S.rescale) autoscale(win);
      else updateOffsets(win);
      served = ticket;
      hideUnreadable();
      announceSkipped(win, gen);
      const rebuildReferenceSpectrogram = specReferenceDirty;
      if (pendingAverageChannels) {
        S.channels = pendingAverageChannels;
        pendingAverageChannels = null;
        refreshChannelKeys();
        refreshVisibleChannels();
        renderLabels();
        fillSpecChannels();
      }
      draw();
      if (rebuildReferenceSpectrogram) {
        specReferenceDirty = false;
        void loadSpectrogram();
      }
    }
  } catch (e) {
    // An error for a request from older settings (say a start beyond the end of the new file) is not shown; the
    // request is simply asked again under the current settings.
    // While another file is being opened, nothing is said over it. If that one does not open, this window is asked again.
    if (gen === S.settingsGen && ticket === wanted && !(opening > 0 && isUnreadable(e))) {
      served = ticket;
      S.win = null;
      if (!sayUnreadable(e)) showToast((e as Error).message);
      draw();
    }
  } finally {
    inflight = false;
    if (served !== wanted) pump();
    else releaseIdle();
  }
}
const idleWaiters: (() => void)[] = [];
/** The latest requested window has been drawn or failed, and no file is being opened. */
const isIdle = () => !inflight && opening === 0 && served === wanted && served > 0;
function releaseIdle() {
  if (isIdle()) for (const r of idleWaiters.splice(0)) r();
}
function whenIdle(): Promise<void> {
  if (isIdle()) return Promise.resolve();
  return new Promise((r) => idleWaiters.push(r));
}

function robust(c: WindowResult['channels'][number]) {
  const mids: number[] = [];
  const amps: number[] = [];
  if (c.mode === 'minmax') {
    for (let i = 0; i < c.columns; i++) {
      const a = c.data[2 * i];
      const b = c.data[2 * i + 1];
      if (!Number.isFinite(a) || !Number.isFinite(b)) continue;
      mids.push((a + b) / 2);
    }
  } else {
    for (const v of c.data) if (Number.isFinite(v)) mids.push(v);
  }
  if (mids.length === 0) return { median: 0, spread: 0, typical: 0, peak: 1 };
  mids.sort((a, b) => a - b);
  const median = mids[Math.floor(mids.length / 2)];
  if (c.mode === 'minmax') {
    for (let i = 0; i < c.columns; i++) {
      const a = c.data[2 * i];
      const b = c.data[2 * i + 1];
      if (Number.isFinite(a) && Number.isFinite(b)) amps.push(Math.max(Math.abs(a - median), Math.abs(b - median)));
    }
  } else {
    for (const v of mids) amps.push(Math.abs(v - median));
  }
  amps.sort((a, b) => a - b);
  const peak = amps[amps.length - 1];
  const spread = amps[Math.floor(amps.length * 0.98)] || peak;
  const typical = amps[Math.floor(amps.length / 2)];
  return { median, spread, typical, peak: peak || 1 };
}

function nice(v: number) {
  const p = Math.pow(10, Math.floor(Math.log10(v)));
  const m = v / p;
  return (m <= 1 ? 1 : m <= 2 ? 2 : m <= 5 ? 5 : 10) * p;
}

function autoscale(win: WindowResult) {
  S.scales = [];
  S.offsets = [];
  S.tight = [];
  S.unmeasured.clear();
  const stats = win.channels.map((c, i) => {
    const r = robust(c);
    S.offsets[i] = r.median;
    S.tight[i] = !isEegLike(c);
    if (S.tight[i]) S.scales[i] = r.peak * 1.1;
    else S.unmeasured.add(unitKey(c.unit));
    return r;
  });
  shareScales(win, stats);
  S.rescale = false;
}

/**
 * Channels that share a unit and look like EEG share one scale, so their amplitudes stay comparable. The scale of
 * a unit is settled by the first window in which one of its rows shows a signal most of the time. Until then it
 * follows the little there is (the start of a signal, or what the filters spread ahead of it), or is 1.
 */
function shareScales(win: WindowResult, stats: ReturnType<typeof robust>[]) {
  for (const unit of S.unmeasured) {
    const ids = win.channels.flatMap((c, i) => (!S.tight[i] && unitKey(c.unit) === unit ? [i] : []));
    // A flat row has no amplitude to contribute, only what the filters leave on it or spread into it.
    const steady = ids.filter((i) => !win.channels[i].still && stats[i].typical > win.channels[i].noise);
    if (steady.length) S.unmeasured.delete(unit);
    const s = (steady.length ? steady : ids.filter((i) => stats[i].spread > win.channels[i].noise))
      .map((i) => stats[i].spread)
      .sort((a, b) => a - b);
    const shared = s.length ? nice(s[Math.floor(s.length / 2)]) : 1;
    for (const i of ids) S.scales[i] = shared;
  }
}

/** Re-centres every channel on the new window; slow non-EEG channels are also re-fitted to their row. */
function updateOffsets(win: WindowResult) {
  const stats = win.channels.map((c, i) => {
    const r = robust(c);
    S.offsets[i] = r.median;
    if (S.tight[i]) S.scales[i] = r.peak * 1.1;
    return r;
  });
  shareScales(win, stats);
}

/* ---------------- labels and units ---------------- */
const UNIT: Record<string, string> = { uV: '\u00b5V', UV: '\u00b5V', uv: '\u00b5V', mV: 'mV', mv: 'mV', V: 'V', degC: '\u00b0C', DegC: '\u00b0C', degc: '\u00b0C' };
/** Own keys only: a unit spelled like an Object prototype property (toString, valueOf) must read as itself. */
const unitOf = (u: string) => {
  const key = unitKey(u);
  return Object.hasOwn(UNIT, key) ? UNIT[key] : u;
};
/** File labels as shown: trailing padding dots (PhysioNet motor imagery) trimmed; the title keeps the original. */
const shown = (label: string) => label.replace(/\.+$/, '');

/* ---------------- per-row scale and bad marks ---------------- */
let channelKeys: string[] = [];
function refreshChannelKeys() {
  channelKeys = S.channels.map((c) => derivationKey(c));
}

function channelKeyAt(index: number): string | null {
  return channelKeys[index] ?? null;
}

function channelGainAt(index: number): number {
  if (!S.channelGain.size) return 1;
  const key = channelKeyAt(index);
  return (key ? S.channelGain.get(key) : undefined) ?? 1;
}

type MontageId = 'referential' | 'bipolar' | 'average';
/** The montage whose rows are in S.channels. The select can be ahead of it only while a change is being read. */
let appliedMontageId: MontageId = 'referential';
function currentMontageId(): MontageId {
  return appliedMontageId;
}

function hiddenChannelKeys(create = false): Set<string> {
  const id = currentMontageId();
  let hidden = S.hiddenChannels.get(id);
  if (!hidden && create) {
    hidden = new Set();
    S.hiddenChannels.set(id, hidden);
  }
  return hidden ?? new Set();
}

function channelVisibilityKeyAt(index: number): string | null {
  const key = channelKeyAt(index);
  return key ? `${index + 1}:${key}` : null;
}

function isChannelHidden(index: number): boolean {
  const key = channelVisibilityKeyAt(index);
  return !!key && hiddenChannelKeys().has(key);
}

let visibleChannelRows: number[] = [];
function refreshVisibleChannels(renderOpen = true) {
  const hidden = hiddenChannelKeys();
  visibleChannelRows = S.channels.flatMap((_c, i) => {
    const key = channelVisibilityKeyAt(i);
    return key && hidden.has(key) ? [] : [i];
  });
  updateChannelCounts();
  if (renderOpen && $<HTMLDialogElement>('channels-dialog').open) renderChannelChoices();
}

function channelPosition(index: number): number {
  return visibleChannelRows.indexOf(index);
}

function rowElementForChannel(index: number): HTMLElement | null {
  return channelRowElements().find((row) => rowIndex(row) === index) ?? null;
}

const channelOpenTextWidths = new Map<string, number>();
type ChannelOpenerMode = 'full' | 'compact';
type ChannelOpenerPlace = 'bottom' | 'top';
let channelOpenerMode: ChannelOpenerMode = 'full';
let channelOpenerPlace: ChannelOpenerPlace = 'bottom';
let channelOpenerFits = true;
let channelOpenerLast: Record<string, number | string | boolean | null> = {};

/** Keep the opener as wide as its longest count so hiding rows never rearranges the bar. */
function fitChannelOpenWidth() {
  const button = $<HTMLButtonElement>('channels-open');
  const total = S.channels.length;
  if (!S.info || !total) {
    button.style.minWidth = '';
    return;
  }
  if (typeof getComputedStyle !== 'function') {
    // DOM-less unit tests have no layout to measure; the reservation is meaningless there.
    button.style.minWidth = '';
    return;
  }
  const style = getComputedStyle(button);
  const font = `${style.fontStyle} ${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
  const compact = channelOpenerMode === 'compact';
  const key = `${font}|${style.fontVariantNumeric}|${style.letterSpacing}|${compact}|${total}`;
  let textWidth = channelOpenTextWidths.get(key);
  if (textWidth === undefined) {
    // A canvas cannot say tabular-nums or letter-spacing, so measure real spans in one hidden layout pass.
    // Digit widths differ in the interface font without them. Measure the real counts, not only the total beside itself.
    const host = document.createElement('div');
    host.style.cssText = 'position:absolute;visibility:hidden;left:-100vw;top:0;white-space:nowrap;padding:0;border:0;';
    host.style.font = font;
    host.style.fontVariantNumeric = style.fontVariantNumeric;
    host.style.letterSpacing = style.letterSpacing;
    const spans: HTMLSpanElement[] = [];
    const add = (text: string) => {
      const span = document.createElement('span');
      span.textContent = text;
      host.append(span);
      spans.push(span);
    };
    if (!compact) add('Channels');
    for (let shown = 0; shown <= total; shown++) add(compact ? `${shown}/${total}` : `${shown} of ${total} shown`);
    (document.body ?? document.documentElement).append(host);
    textWidth = 0;
    for (const span of spans) textWidth = Math.max(textWidth, span.getBoundingClientRect().width);
    host.remove();
    channelOpenTextWidths.set(key, textWidth);
  }
  const width = Math.max(
    compact ? 30 : 0,
    Math.ceil(
      textWidth +
      (Number.parseFloat(style.paddingLeft) || 0) + (Number.parseFloat(style.paddingRight) || 0) +
      (Number.parseFloat(style.borderLeftWidth) || 0) + (Number.parseFloat(style.borderRightWidth) || 0) + 1,
    ),
  );
  const next = `${width}px`;
  if (button.style.minWidth !== next) button.style.minWidth = next;
}

function moveChannelOpener(place: ChannelOpenerPlace) {
  const button = $<HTMLButtonElement>('channels-open');
  if (place === 'top') {
    const montageField = $('montage').closest('.field');
    if (montageField && button.previousElementSibling !== montageField) montageField.after(button);
  } else {
    const head = document.querySelector<HTMLElement>('.chart-head');
    const save = $('save-figure');
    if (head && (button.parentElement !== head || button.nextElementSibling !== save)) head.insertBefore(button, save);
  }
  channelOpenerPlace = place;
}

function setChannelOpenerState(place: ChannelOpenerPlace, mode: ChannelOpenerMode) {
  moveChannelOpener(place);
  channelOpenerMode = mode;
  $<HTMLButtonElement>('channels-open').classList.toggle('channels-compact', mode === 'compact');
  updateChannelCounts();
}

/**
 * Measure the bar as the file would be without this new control, then use the fullest opener that does not add a
 * line. The trials are synchronous inside one frame, so the person never sees the button flicker through them.
 */
function placeChannelOpener() {
  if (!S.info || !S.channels.length) return;
  const head = document.querySelector<HTMLElement>('.chart-head');
  const bar = document.querySelector<HTMLElement>('.bar');
  const button = $<HTMLButtonElement>('channels-open');
  if (!head || !bar || !head.clientWidth || typeof head.insertBefore !== 'function') return;
  const hadFocus = document.activeElement === button;
  const pageOverflow = () => Math.max(document.documentElement.scrollWidth, document.body?.scrollWidth ?? 0) - window.innerWidth;
  head.classList.remove('channels-tight-select');
  head.classList.add('channels-legacy-measure');
  button.style.display = 'none';
  const baseHeadH = head.getBoundingClientRect().height;
  const baseBarH = bar.getBoundingClientRect().height;
  const baseOverflow = pageOverflow();
  head.classList.remove('channels-legacy-measure');
  const trial = (place: ChannelOpenerPlace, mode: ChannelOpenerMode, tight = false) => {
    button.style.display = '';
    head.classList.toggle('channels-tight-select', tight && place === 'bottom');
    setChannelOpenerState(place, mode);
    return { height: (place === 'bottom' ? head : bar).getBoundingClientRect().height, overflow: pageOverflow() };
  };
  type Choice = { place: ChannelOpenerPlace; mode: ChannelOpenerMode; tight: boolean; height: number; overflow: number };
  const choices: Choice[] = [];
  const full = trial('bottom', 'full');
  const fullH = full.height;
  choices.push({ place: 'bottom', mode: 'full', tight: false, ...full });
  const fullTight = fullH <= baseHeadH + 0.5 && full.overflow <= baseOverflow + 0.5 ? full : trial('bottom', 'full', true);
  const fullTightH = fullTight.height;
  choices.push({ place: 'bottom', mode: 'full', tight: true, ...fullTight });
  const bottomCompact = trial('bottom', 'compact');
  const bottomCompactH = bottomCompact.height;
  choices.push({ place: 'bottom', mode: 'compact', tight: false, ...bottomCompact });
  const bottomCompactTight = bottomCompactH <= baseHeadH + 0.5 && bottomCompact.overflow <= baseOverflow + 0.5 ? bottomCompact : trial('bottom', 'compact', true);
  const bottomCompactTightH = bottomCompactTight.height;
  choices.push({ place: 'bottom', mode: 'compact', tight: true, ...bottomCompactTight });

  const bottomFits = (item: Choice) => item.height <= baseHeadH + 0.5 && item.overflow <= baseOverflow + 0.5;
  let choice = choices.find(bottomFits);
  channelOpenerFits = !!choice;
  let topH: number | null = null;
  if (!choice) {
    const top = trial('top', 'compact');
    topH = top.height;
    const topFits = top.height <= baseBarH + 0.5 && top.overflow <= baseOverflow + 0.5;
    const bestBottom = [...choices].sort((a, b) => a.height - b.height || a.overflow - b.overflow || Number(a.tight) - Number(b.tight))[0]!;
    const topCost = top.height - baseBarH;
    const bottomCost = bestBottom.height - baseHeadH;
    if (topFits || topCost <= bottomCost) {
      choice = { place: 'top', mode: 'compact', tight: false, ...top };
    } else {
      choice = bestBottom;
    }
    channelOpenerFits = topFits && choice.place === 'top';
  }
  const finalChoice = choice ?? choices[0]!;
  head.classList.toggle('channels-tight-select', finalChoice.place === 'bottom' && finalChoice.tight);
  setChannelOpenerState(finalChoice.place, finalChoice.mode);
  if (hadFocus) button.focus({ preventScroll: true });
  channelOpenerLast = {
    baseHeadH,
    baseBarH,
    baseOverflow,
    fullH,
    fullTightH,
    bottomCompactH,
    bottomCompactTightH,
    topH,
    place: finalChoice.place,
    mode: finalChoice.mode,
    tight: finalChoice.tight,
    fits: channelOpenerFits,
  };
}

function updateSettingsChannelCount() {
  const total = S.channels.length;
  const shown = visibleChannelRows.length;
  const hidden = total - shown;
  const toggle = $<HTMLButtonElement>('settings-toggle');
  const badge = $('settings-channel-count');
  const carry = !!S.info && hidden > 0 && channelOpenerPlace === 'top' && !$('controls').classList.contains('open');
  badge.hidden = !carry;
  badge.textContent = carry ? `${shown}/${total}` : '';
  toggle.setAttribute('aria-label', carry ? `Display settings, ${shown} of ${total} rows shown` : 'Display settings');
}

function updateChannelCounts() {
  const total = S.channels.length;
  const shown = visibleChannelRows.length;
  const hidden = total - shown;
  const button = $<HTMLButtonElement>('channels-open');
  const count = $('channels-count');
  button.disabled = !S.info;
  const words = hidden ? `Channels, ${shown} of ${total} shown` : 'Channels';
  count.textContent = channelOpenerMode === 'compact' ? (hidden ? `${shown}/${total}` : '') : hidden ? `${shown} of ${total} shown` : 'Channels';
  button.classList.toggle('channels-has-hidden', hidden > 0);
  button.setAttribute('aria-label', words);
  button.title = words;
  fitChannelOpenWidth();
  $('channels-shown').textContent = `${shown} of ${total} shown`;
  const empty = $('channels-empty');
  empty.hidden = shown !== 0;
  const channelWord = total === 1 ? 'channel' : 'channels';
  const verb = total === 1 ? 'is' : 'are';
  empty.textContent = shown === 0 && total ? `0 of ${total} ${channelWord} ${verb} shown. Choose Channels to show rows.` : 'No channels are shown. Choose Channels to show rows.';
  updateSettingsChannelCount();
  updateChannelActionButtons();
}

function channelChoiceText(c: Derivation, index: number) {
  return `${index + 1}. ${shown(c.label) || `signal ${index + 1}`}`;
}

function channelFilterQuery(): string {
  return $<HTMLInputElement>('channels-filter').value.trim().toLowerCase();
}

function channelMatchesFilter(text: string, query: string): boolean {
  return !query || text.toLowerCase().includes(query);
}

function listedChannelIndexes(): number[] {
  const query = channelFilterQuery();
  return S.channels.flatMap((c, i) => (channelMatchesFilter(channelChoiceText(c, i), query) ? [i] : []));
}

function updateChannelActionButtons() {
  const query = channelFilterQuery();
  const listed = listedChannelIndexes().length;
  const show = $<HTMLButtonElement>('channels-all');
  const hide = $<HTMLButtonElement>('channels-none');
  show.textContent = query ? `Show ${listed}` : 'All';
  hide.textContent = query ? `Hide ${listed}` : 'None';
  show.disabled = !S.info || listed === 0;
  hide.disabled = !S.info || listed === 0;
}

function renderChannelChoices() {
  const list = $('channels-list');
  const query = channelFilterQuery();
  const fragment = document.createDocumentFragment();
  let listed = 0;
  S.channels.forEach((c, i) => {
    const text = channelChoiceText(c, i);
    const matches = channelMatchesFilter(text, query);
    if (matches) listed++;
    const choice = document.createElement('label');
    choice.className = 'channel-choice';
    choice.dataset.index = String(i);
    choice.hidden = !matches;
    choice.title = `${c.label}, ${fmtRate(c.sampleRate)}${c.unit ? `, ${unitOf(c.unit)}` : ''}`;
    const input = document.createElement('input');
    input.type = 'checkbox';
    input.checked = !isChannelHidden(i);
    input.addEventListener('change', () => setChannelShown(i, input.checked));
    const name = document.createElement('span');
    name.textContent = text;
    choice.append(input, name);
    fragment.append(choice);
  });
  if (query && listed === 0) {
    const empty = document.createElement('p');
    empty.className = 'channels-no-matches';
    empty.textContent = 'No channels match this filter.';
    fragment.append(empty);
  }
  list.replaceChildren(fragment);
  updateChannelCounts();
}

function resetChannelPicker() {
  const dialog = $<HTMLDialogElement>('channels-dialog');
  if (dialog.open) dialog.close();
  $<HTMLInputElement>('channels-filter').value = '';
  $('channels-list').replaceChildren();
  updateChannelCounts();
}

function openChannelPicker() {
  $<HTMLInputElement>('channels-filter').value = '';
  renderChannelChoices();
  $<HTMLDialogElement>('channels-dialog').showModal();
  $('channels-open').setAttribute('aria-expanded', 'true');
  const filter = $<HTMLInputElement>('channels-filter');
  filter.focus();
  filter.select();
}

function setChannelShown(index: number, shownNow: boolean) {
  const key = channelVisibilityKeyAt(index);
  if (!key) return;
  const hidden = hiddenChannelKeys(true);
  const wasHidden = hidden.has(key);
  if (shownNow === !wasHidden) {
    updateChannelCounts();
    return;
  }
  beginVisibilityAnchoring();
  if (shownNow) hidden.delete(key);
  else hidden.add(key);
  refreshVisibleChannels(false);
  layout();
  const c = S.channels[index];
  announceRowChange(`${shown(c.label) || `signal ${index + 1}`} ${shownNow ? 'shown' : 'hidden'}.`);
}

function setListedChannels(shownNow: boolean) {
  const indexes = listedChannelIndexes();
  if (!indexes.length) return;
  const hidden = hiddenChannelKeys(true);
  beginVisibilityAnchoring();
  for (const index of indexes) {
    const key = channelVisibilityKeyAt(index);
    if (key) {
      if (shownNow) hidden.delete(key);
      else hidden.add(key);
    }
  }
  refreshVisibleChannels();
  renderChannelChoices();
  layout();
  const query = channelFilterQuery();
  if (!query && indexes.length === S.channels.length) {
    announceRowChange(shownNow ? 'All channels shown.' : 'No channels shown.');
  } else {
    announceRowChange(`${indexes.length} ${indexes.length === 1 ? 'channel' : 'channels'} ${shownNow ? 'shown' : 'hidden'}.`);
  }
}

function signalLabel(index: number): string {
  return S.info?.signals.find((s) => s.index === index)?.label ?? '';
}

/** Stable identity of an electrode where the label names one, otherwise of this one signal. */
function electrodeKeyForSignal(index: number): string {
  const signal = S.info?.signals.find((s) => s.index === index);
  const electrode = signal && isEegLike(signal) ? parseElectrode(signal.label)?.electrode : undefined;
  return electrode ? `electrode:${electrode}` : `signal:${index}`;
}

function electrodeNameForSignal(index: number): string | null {
  const signal = S.info?.signals.find((s) => s.index === index);
  if (!signal || !isEegLike(signal)) return null;
  return parseElectrode(signal.label)?.spelling ?? null;
}

/** A free-form signal is identified by its own label; a repeated label also needs its signal number. */
function signalUseName(index: number): string {
  const label = signalLabel(index);
  const name = label ? shown(label) : `signal ${index + 1}`;
  const duplicate = !!S.info && S.info.signals.filter((s) => shown(s.label) === name).length > 1;
  return duplicate ? `signal ${index + 1} ${name}` : name;
}

function electrodeSignalsOf(d: Derivation): number[] {
  return typeof d.minus === 'number' ? [d.plus, d.minus] : [d.plus];
}

/** Electrodes whose own marks make this row bad, regardless of the montage derivation key. */
function inheritedBadSignalsAt(index: number): number[] {
  if (!S.badElectrodes.size) return [];
  const d = S.channels[index];
  if (!d) return [];
  return electrodeSignalsOf(d).filter((signal) => S.badElectrodes.has(electrodeKeyForSignal(signal)));
}

function inheritedBadNamesAt(index: number): string[] {
  return [...new Set(inheritedBadSignalsAt(index).map(electrodeNameForSignal).filter((name): name is string => name !== null))];
}

function hasOwnBadAt(index: number): boolean {
  if (!S.badChannels.size) return false;
  const key = channelKeyAt(index);
  return !!key && S.badChannels.has(key);
}

function isBadAt(index: number): boolean {
  if (!S.badChannels.size && !S.badElectrodes.size) return false;
  return hasOwnBadAt(index) || inheritedBadSignalsAt(index).length > 0;
}

function currentChannelKeys() {
  return new Set(channelKeys);
}

function currentAdjustedCount() {
  if (!S.channelGain.size) return 0;
  const keys = currentChannelKeys();
  return [...S.channelGain.keys()].filter((key) => keys.has(key)).length;
}

function drawnAdjustedCount() {
  if (!S.channelGain.size) return 0;
  const keys = new Set(visibleChannelRows.map((index) => channelKeyAt(index)).filter((key): key is string => !!key));
  return [...S.channelGain.keys()].filter((key) => keys.has(key)).length;
}

function currentBadCount() {
  if (!S.badChannels.size && !S.badElectrodes.size) return 0;
  return S.channels.reduce((n, _c, i) => n + (isBadAt(i) ? 1 : 0), 0);
}

/** Signals whose electrode or signal mark keeps them out of an average reference. Pair-only marks stay pair-only. */
function averageExcludedSignals(): number[] {
  if (!S.info || !S.badElectrodes.size) return [];
  return S.info.signals.filter((signal) => S.badElectrodes.has(electrodeKeyForSignal(signal.index))).map((signal) => signal.index);
}

function averageReferenceRows() {
  if (currentMontageId() !== 'average') return null;
  const total = S.channels.filter((c) => c.minus === 'average').length;
  const bad = S.channels.reduce((n, c, i) => n + (c.minus === 'average' && isBadAt(i) ? 1 : 0), 0);
  return { total, bad, good: total - bad };
}

function averageReferenceNotice() {
  const rows = averageReferenceRows();
  if (!rows?.bad) return '';
  if (rows.good === 0) return 'Every channel in the average is marked bad. Traces are shown as recorded.';
  if (rows.good === 1) return 'One good channel is left in the average reference, so it is drawn flat.';
  return '';
}

function updateResetRows() {
  $('reset-rows').hidden = currentAdjustedCount() === 0;
}

let rowLiveTimer = 0;
function clearRowAnnouncement() {
  clearTimeout(rowLiveTimer);
  rowLiveTimer = 0;
  $('row-live').textContent = '';
}

function announceRowChange(text: string) {
  clearTimeout(rowLiveTimer);
  rowLiveTimer = window.setTimeout(() => {
    $('row-live').textContent = text;
  }, 250);
}

function cancelChannelGestures() {
  scaleDrag = null;
  touchTap = null;
}

function announceScale(index: number) {
  const c = S.channels[index];
  if (!c) return;
  const gain = channelGainAt(index);
  announceRowChange(gain === 1 ? `${shown(c.label)} uses the shared scale.` : `${shown(c.label)} row scale is ${fmtScale(gain)} times the shared gain.`);
}

function setChannelGain(index: number, gain: number) {
  const key = channelKeyAt(index);
  if (!key) return;
  const next = meaningfulChannelGain(gain);
  if (next === 1) S.channelGain.delete(key);
  else S.channelGain.set(key, next);
  updateResetRows();
  draw();
}

function stepChannelScale(index: number, larger: boolean) {
  setChannelGain(index, stepChannelGain(channelGainAt(index), larger));
  announceScale(index);
}

function resetChannelGains() {
  cancelChannelGestures();
  if (S.channelGain.size === 0) return;
  S.channelGain.clear();
  updateResetRows();
  announceRowChange('Row scales reset.');
  draw();
}

function usablePowerBadCount() {
  if (!S.badChannels.size && !S.badElectrodes.size) return 0;
  return S.channels.reduce((n, c, i) => n + (c.kind !== 'other' && isEegLike(c) && isBadAt(i) ? 1 : 0), 0);
}

function soleGoodAverageRow() {
  const rows = averageReferenceRows();
  if (!rows || rows.good !== 1) return -1;
  return S.channels.findIndex((c, i) => c.minus === 'average' && !isBadAt(i));
}

function updatePowerBadNote() {
  const n = usablePowerBadCount();
  const flat = soleGoodAverageRow() >= 0;
  const el = $('power-bad-note');
  el.hidden = n === 0 && !flat;
  const badText = n === 0 ? '' : n === 1 ? 'One bad channel is left out of Power comparisons.' : `${n} bad channels are left out of Power comparisons.`;
  el.textContent = [badText, flat ? 'The one good average row is flat and is left out too.' : ''].filter(Boolean).join(' ');
}

function updateAverageBadNote() {
  const rows = averageReferenceRows();
  const el = $('average-bad-note');
  el.hidden = !rows || rows.bad === 0;
  if (!rows || rows.bad === 0) {
    el.textContent = '';
  } else if (rows.good === 0) {
    el.textContent = 'Every channel in the average is marked bad. No average reference is used; traces are shown as recorded.';
  } else if (rows.good === 1) {
    el.textContent = `${rows.bad === 1 ? 'The bad channel is' : 'Bad channels are'} left out. One good channel is the whole average reference, so it is drawn flat.`;
  } else {
    el.textContent = rows.bad === 1 ? 'The bad channel is left out of the average reference.' : 'Bad channels are left out of the average reference.';
  }
}

function updateBadNotes() {
  updatePowerBadNote();
  updateAverageBadNote();
}

function refreshPowerChannels() {
  const firstEeg = Math.max(0, S.channels.findIndex((c) => c.kind === 'eeg' && c.sampleRate >= 64));
  fillPowerChannels(firstEeg);
  updateBadNotes();
}

function badActionLabel(index: number, label: string): string {
  const d = S.channels[index];
  if (!d || !isBadAt(index)) return `Mark ${shown(label)} as bad`;
  const names = inheritedBadNamesAt(index);
  if (names.length) {
    return names.length === 1 ? `Clear the bad mark from electrode ${names[0]}` : `Clear the bad marks from electrodes ${names.join(' and ')}`;
  }
  if (typeof d.minus !== 'number' && S.badElectrodes.has(electrodeKeyForSignal(d.plus))) {
    return `Clear the bad mark from ${signalUseName(d.plus)}`;
  }
  return `Clear the bad mark from ${shown(label)}`;
}

function badMarkNote(index: number): string {
  const names = inheritedBadNamesAt(index);
  if (names.length) return names.length === 1 ? `Marked bad through electrode ${names[0]}.` : `Marked bad through electrodes ${names.join(' and ')}.`;
  return 'Marked bad.';
}

let averageReferenceTicket = 0;
/** New row names wait here for the window drawn with them, so a name never appears beside the old signal. */
let pendingAverageChannels: Derivation[] | null = null;
/** Rebuild only the visible reference first. The whole-record spectrogram follows after that picture is drawn. */
async function applyAverageReferenceMarks() {
  const ticket = ++averageReferenceTicket;
  const excluded = averageExcludedSignals();
  // A changed reference is a changed signal: old windows are dropped and fitted rows are measured again.
  if (S.announcedGen === S.settingsGen) S.announcedGen++;
  S.settingsGen++;
  S.rescale = true;
  specReferenceDirty = true;
  specTicket++;
  S.spec = null;
  S.specImage = null;
  void eeg.cancelSpectrogram().catch(() => {});
  renderAxes();
  drawChart();
  let channels: Derivation[];
  try {
    await eeg.setSettings({ averageExcludedSignals: excluded });
    channels = await eeg.channels();
  } catch (e) {
    if (ticket === averageReferenceTicket) showToast((e as Error).message);
    return;
  }
  if (ticket !== averageReferenceTicket) return;
  const namesChanged = channels.length !== S.channels.length || channels.some((c, i) => c.label !== S.channels[i]?.label);
  if (namesChanged) {
    pendingAverageChannels = channels;
  } else {
    pendingAverageChannels = null;
    S.channels = channels;
    refreshChannelKeys();
    refreshVisibleChannels();
    renderLabels();
    fillSpecChannels();
    draw();
  }
  requestWindow();
}

function setChannelBad(index: number, bad: boolean) {
  const d = S.channels[index];
  const key = channelKeyAt(index);
  if (!d || !key) return;
  const inheritedBefore = inheritedBadNamesAt(index);
  if (bad) {
    // A single-electrode row marks the electrode, so every later pair using it tells the same truth.
    // A bipolar pair can also be bad as a pair, for example for a bridge or a bad connection between them.
    if (typeof d.minus === 'number') S.badChannels.add(key);
    else S.badElectrodes.add(electrodeKeyForSignal(d.plus));
  } else {
    // One clear action removes every reason this row is bad. On a pair that includes clearing the electrode mark.
    S.badChannels.delete(key);
    for (const signal of electrodeSignalsOf(d)) S.badElectrodes.delete(electrodeKeyForSignal(signal));
  }
  invalidatePower();
  refreshPowerChannels();
  updateSpecChannelBadMarks();
  if (bad) announceRowChange(`${shown(d.label)} marked bad.`);
  else {
    const localName = typeof d.minus === 'number' ? shown(d.label) : signalUseName(d.plus);
    const message = inheritedBefore.length
      ? `Cleared the bad mark from electrode ${inheritedBefore.join(' and ')}.`
      : `Cleared the bad mark from ${localName}.`;
    announceRowChange(message);
    showToast(message);
  }
  if (currentMontageId() === 'average' || $<HTMLSelectElement>('montage').value === 'average') {
    void applyAverageReferenceMarks();
    const notice = averageReferenceNotice();
    if (notice) showToast(notice);
  }
  draw();
}

/** A montage note waiting to be shown together with the skipped filters of that montage's first window. */
let pendingNote = '';

/** After a filter or montage change, one line on the rows drawn without some of the chosen filters. */
function announceSkipped(win: WindowResult, gen: number) {
  if (gen === S.announcedGen) return;
  S.announcedGen = gen;
  const lead = pendingNote;
  pendingNote = '';
  const drawn = visibleChannelRows.flatMap((index) => (index < win.channels.length ? [win.channels[index]] : []));
  const raw = drawn.filter((c) => c.kind === 'other' && c.skippedFilters.length).length;
  const partial = new Map<string, number>();
  for (const c of drawn) if (c.kind !== 'other') for (const f of c.skippedFilters) partial.set(f, (partial.get(f) ?? 0) + 1);
  const parts: string[] = [];
  for (const [f, n] of partial) parts.push(`${f[0].toUpperCase()}${f.slice(1)} is not applied to ${n} ${n === 1 ? 'row' : 'rows'}${/EOG/.test(f) ? '' : ' (at or above their Nyquist frequency)'}.`);
  if (raw) parts.push(`${raw} ${raw === 1 ? 'row is' : 'rows are'} not EEG and ${raw === 1 ? 'is' : 'are'} drawn unfiltered.`);
  if (parts.length) showToast([lead, ...parts].filter(Boolean).join(' '));
}

/* ---------------- layout and drawing ---------------- */
let rowH = 24;

/** The signal whose top is kept in view while picker rows are hidden or shown. */
let visibilityAnchor: { index: number; atEnd: boolean } | null = null;

function captureVisibilityAnchor() {
  if (!visibleChannelRows.length) {
    visibilityAnchor = { index: 0, atEnd: false };
    return;
  }
  const maxScroll = Math.max(0, tracesWrap.scrollHeight - tracesWrap.clientHeight);
  const scroll = tracesWrap.scrollTop;
  const atEnd = maxScroll > 0 && scroll >= maxScroll - 0.5;
  const position = Math.max(0, Math.min(visibleChannelRows.length - 1, Math.floor(scroll / Math.max(1, rowH))));
  visibilityAnchor = { index: visibleChannelRows[position] ?? visibleChannelRows[0], atEnd };
}

function beginVisibilityAnchoring() {
  captureVisibilityAnchor();
}

function scrollAfterVisibilityChange(): number {
  const maxScroll = Math.max(0, tracesWrap.scrollHeight - tracesWrap.clientHeight);
  const anchor = visibilityAnchor;
  if (!anchor || !visibleChannelRows.length) return maxScroll;
  if (anchor.atEnd) return maxScroll;
  let position = channelPosition(anchor.index);
  if (position < 0) {
    const below = visibleChannelRows.find((index) => index > anchor.index);
    if (below === undefined) return maxScroll;
    position = channelPosition(below);
  }
  return Math.max(0, Math.min(maxScroll, position * rowH));
}
let lastRowViewportH = 0;
let lastTraceScroll = 0;

function setTraceScroll(value: number) {
  tracesWrap.scrollTop = value;
  lastTraceScroll = tracesWrap.scrollTop;
}

/** The row scale that gives a known voltage unit the chosen sensitivity, independent of row height. */
function fixedScaleFor(c: WindowResult['channels'][number]) {
  if (!S.sensitivity || heartScaleLabel(c.label)) return Number.NaN;
  const micro = microvoltsPerUnit(c.unit);
  if (!micro) return Number.NaN;
  return fixedSensitivityScale(rowH, pxmmNow(), micro, S.sensitivity);
}

/** A chosen sensitivity survives paging, filters and montages. Other rows keep their fitted scales. */
function applySensitivityScales() {
  if (!S.sensitivity || !S.win) return;
  S.win.channels.forEach((c, i) => {
    const scale = fixedScaleFor(c);
    if (Number.isFinite(scale)) S.scales[i] = scale;
  });
}

const fittedScaleCount = () => {
  const win = S.win;
  if (!win) return 0;
  return visibleChannelRows.reduce((n, index) => {
    const c = win.channels[index];
    return n + (c && (heartScaleLabel(c.label) || microvoltsPerUnit(c.unit) === null) ? 1 : 0);
  }, 0);
};
const fittedRowsText = () => {
  const n = fittedScaleCount();
  return S.sensitivity && n ? `, ${n} ${n === 1 ? 'row' : 'rows'} fitted` : '';
};
const adjustedRowsText = () => {
  const n = drawnAdjustedCount();
  return S.sensitivity && n ? `, ${n} ${n === 1 ? 'row' : 'rows'} adjusted` : '';
};
const gainText = () => `${S.gain.toFixed(S.gain >= 10 ? 0 : S.gain >= 1 ? 1 : 2)}x`;
const effectiveSensitivityText = () => `${fmtScale(S.sensitivity! / S.gain)} µV/mm ${scaleWord()}`;

/** A stretched or compressed old window is honest about its duration, but not about a speed it no longer has. */
function speedIsScaleStale() {
  return !!S.win && S.winWidth > 0 && (Math.abs(S.winWidth - tracesWrap.clientWidth) > 1 || Math.abs(S.winPxmm - pxmmNow()) > 1e-9);
}
function namedSpeed() {
  if (!S.win) return null;
  return speedIsScaleStale() ? null : S.winSpeed;
}

function scaleLineText() {
  const sensitivityText = S.sensitivity ? `Sensitivity ${effectiveSensitivityText()}${fittedRowsText()}${adjustedRowsText()}` : '';
  if (!S.win) return sensitivityText;
  const view = displayedView(S);
  const drawnSpeed = namedSpeed();
  const time = drawnSpeed ? `Window ${fmtDuration(view.duration)} at ${drawnSpeed} mm/s ${scaleWord()}` : `Window ${fmtDuration(view.duration)}`;
  return sensitivityText ? `${sensitivityText} · ${time}` : time;
}

let scaleLayoutKey: string | null = null;
function updateScaleLine() {
  refreshWindowFact();
  const active = !!(S.sensitivity || S.speed);
  $('scale-box').hidden = !active;
  const el = $('scale-line');
  const text = active ? scaleLineText() : '';
  if (el.textContent !== text) el.textContent = text;
  const key = `${active}\0${text}`;
  if (key !== scaleLayoutKey) {
    scaleLayoutKey = key;
    placeChannelOpener();
  }
  lastRowViewportH = tracesWrap.clientHeight;
  lastTraceScroll = tracesWrap.scrollTop;
}
function layout(allowAnchor = true) {
  placeChannelOpener();
  const oldRowH = rowH;
  const oldScroll = lastTraceScroll;
  const oldVisible = lastRowViewportH || tracesWrap.clientHeight;
  const oldMaxScroll = Math.max(0, tracesWrap.scrollHeight - oldVisible);
  const rowsBefore = channelRowElements();
  const active = typeof HTMLElement !== 'undefined' && document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const activeRow = active?.closest('.row-label') ?? null;
  const focusIndex = activeRow ? rowsBefore.indexOf(activeRow as HTMLElement) : -1;
  const focusWasVisible = focusIndex >= 0 && focusIndex * oldRowH < oldScroll + oldVisible && (focusIndex + 1) * oldRowH > oldScroll;
  const focusViewFraction = focusWasVisible ? (focusIndex * oldRowH - oldScroll) / Math.max(1, oldVisible) : 0;
  const topRowFloat = oldRowH > 0 ? oldScroll / oldRowH : 0;
  const wasAtEnd = oldMaxScroll > 0 && oldScroll >= oldMaxScroll - 0.5;
  const rootSize = typeof getComputedStyle === 'function' ? Number.parseFloat(getComputedStyle(document.documentElement).fontSize) : 16;
  const textScale = Number.isFinite(rootSize) && rootSize > 0 ? rootSize / 16 : 1;
  labels.classList.toggle('text-enlarged', textScale > 1.01);
  document.body.classList.toggle('text-enlarged', textScale > 1.01);
  document.body.classList.toggle('text-facts-stack', textScale > 1.5);
  const n = Math.max(1, visibleChannelRows.length);
  const avail = tracesWrap.clientHeight;
  const natural = Math.floor(avail / n);
  const tallFloor = textScale > 1.01 && natural >= 40 ? Math.ceil(45 * textScale) : 0;
  rowH = Math.max(Math.ceil(18 * textScale), tallFloor, natural);
  const rowHeightChanged = rowH !== oldRowH;
  const anchorRows = allowAnchor && rowHeightChanged && S.channels.length ? { focusIndex, focusWasVisible, focusViewFraction, topRowFloat, wasAtEnd } : null;
  renderLabels();
  draw();
  if (visibilityAnchor) {
    const next = scrollAfterVisibilityChange();
    visibilityAnchor = null;
    if (Math.abs(next - tracesWrap.scrollTop) > 0.01) setTraceScroll(next);
    else lastTraceScroll = tracesWrap.scrollTop;
    syncLabelScroll();
    return;
  }
  if (!anchorRows) {
    lastTraceScroll = tracesWrap.scrollTop;
    syncLabelScroll();
    return;
  }
  const maxScroll = Math.max(0, tracesWrap.scrollHeight - tracesWrap.clientHeight);
  let next: number;
  if (anchorRows.wasAtEnd) {
    // As far down as the focused row stays in view.
    next = anchorRows.focusWasVisible ? Math.min(maxScroll, anchorRows.focusIndex * rowH) : maxScroll;
  } else if (anchorRows.focusWasVisible) {
    const top = anchorRows.focusIndex * rowH;
    const visible = tracesWrap.clientHeight;
    next = top - anchorRows.focusViewFraction * visible;
    next = Math.min(next, top);
    next = Math.max(next, top + rowH - visible);
  } else {
    next = anchorRows.topRowFloat * rowH;
  }
  next = Math.max(0, Math.min(maxScroll, next));
  if (Math.abs(next - tracesWrap.scrollTop) > 0.01) setTraceScroll(next);
  else lastTraceScroll = tracesWrap.scrollTop;
  syncLabelScroll();
}

function groupStarts(): Set<number> {
  const set = new Set<number>();
  visibleChannelRows.forEach((index, position) => {
    const previous = position > 0 ? S.channels[visibleChannelRows[position - 1]] : undefined;
    const c = S.channels[index];
    if (previous && c.group && c.group !== previous.group) set.add(position);
  });
  return set;
}

let scaleDrag: { pointerId: number; index: number; y: number; gain: number; moved: boolean } | null = null;
let touchTap: { pointerId: number; index: number; x: number; y: number; moved: boolean } | null = null;
let activeChannelRow = 0;
let pointedChannelRow: number | null = null;
let lastChannelPoint: { x: number; y: number } | null = null;
let rowToolsIndex: number | null = null;
let rowToolsPointed = false;
let rowToolsHideTimer = 0;
let rowToolsOpen = false;
let suppressChannelFocusScroll = false;
let restoringChannelFocus = false;
let rowScrollActiveUntil = 0;
// The last physical input decides whether focus alone holds the row controls open. Programmatic focus keeps the
// same answer, and keyboard is the safe starting point.
let lastInput: 'keyboard' | 'mouse' | 'touch' = 'keyboard';
document.addEventListener('keydown', () => {
  lastInput = 'keyboard';
}, true);
document.addEventListener('pointerdown', (e) => {
  lastInput = e.pointerType === 'mouse' ? 'mouse' : 'touch';
}, true);
document.addEventListener('pointermove', (e) => {
  if (e.pointerType === 'mouse') lastChannelPoint = { x: e.clientX, y: e.clientY };
}, true);

function channelRowElements(): HTMLElement[] {
  return [...labels.querySelectorAll<HTMLElement>('.row-label')];
}

function setActiveChannelRow(index: number, focus = false) {
  if (!visibleChannelRows.length) return;
  const position = channelPosition(index);
  if (position < 0) return;
  activeChannelRow = index;
  const rows = channelRowElements();
  rows.forEach((row) => {
    row.tabIndex = rowIndex(row) === activeChannelRow ? 0 : -1;
  });
  if (focus) rowElementForChannel(activeChannelRow)?.focus({ preventScroll: true });
}

function ensureChannelRowVisible(index: number) {
  const position = channelPosition(index);
  if (position < 0) return;
  const top = position * rowH;
  const bottom = top + rowH;
  const visible = tracesWrap.getBoundingClientRect().height;
  let next = tracesWrap.scrollTop;
  if (top < next) next = top;
  else if (bottom > next + visible) next = bottom - visible;
  next = Math.max(0, next);
  if (Math.abs(next - tracesWrap.scrollTop) > 0.5) setTraceScroll(next);
  else lastTraceScroll = tracesWrap.scrollTop;
  syncLabelScroll();
}

function positionRowTools() {
  if (rowToolsIndex === null) return;
  const position = channelPosition(rowToolsIndex);
  if (position < 0) {
    rowTools.classList.remove('show');
    return;
  }
  const rowTop = position * rowH - tracesWrap.scrollTop;
  const rowBottom = rowTop + rowH;
  const traceBox = tracesWrap.getBoundingClientRect();
  const viewerBox = viewer.getBoundingClientRect();
  const visible = traceBox.height;
  const overlapsRow = rowBottom > 0 && rowTop < visible;
  const toolH = rowTools.offsetHeight || 28;
  let center = rowTop + rowH / 2;
  if (visible >= toolH) center = Math.max(toolH / 2, Math.min(visible - toolH / 2, center));
  rowTools.style.top = `${traceBox.top - viewerBox.top + center}px`;
  rowTools.classList.toggle('show', rowToolsOpen && overlapsRow);
}

function hideRowTools() {
  rowToolsIndex = null;
  rowToolsOpen = false;
  rowTools.classList.remove('show');
}

function queueHideRowTools() {
  window.clearTimeout(rowToolsHideTimer);
  rowToolsHideTimer = window.setTimeout(() => {
    const active = typeof HTMLElement !== 'undefined' && document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const activeRow = active?.closest('.row-label') ?? null;
    const activeIndex = activeRow ? rowIndex(activeRow as HTMLElement) : -1;
    const focusInTools = !!active && rowTools.contains(active);
    const focusVisible = activeIndex === rowToolsIndex && lastInput !== 'mouse';
    if (pointedChannelRow !== rowToolsIndex && !rowToolsPointed && !focusVisible && !focusInTools) hideRowTools();
  }, 80);
}

function showRowTools(index: number) {
  const c = S.channels[index];
  if (!c) return;
  window.clearTimeout(rowToolsHideTimer);
  rowToolsIndex = index;
  rowToolsOpen = true;
  rowTools.innerHTML = '';
  const tool = (className: string, text: string, label: string, run: () => void) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = `row-tool ${className}`;
    b.tabIndex = -1;
    b.textContent = text;
    b.setAttribute('aria-label', label);
    b.title = label;
    b.addEventListener('click', (e) => {
      e.stopPropagation();
      run();
      // Keyboard focus stays on the row after a mouse or touch action, so the next key is never lost.
      rowElementForChannel(index)?.focus({ preventScroll: true });
      showRowTools(index);
    });
    return b;
  };
  const smaller = tool('row-smaller', '−', `Make ${shown(c.label)} smaller`, () => stepChannelScale(index, false));
  const larger = tool('row-larger', '+', `Make ${shown(c.label)} larger`, () => stepChannelScale(index, true));
  const badNow = isBadAt(index);
  const bad = tool('row-bad', 'bad', badActionLabel(index, c.label), () => setChannelBad(index, !isBadAt(index)));
  bad.setAttribute('aria-pressed', String(badNow));
  rowTools.append(smaller, larger, bad);
  positionRowTools();
}

rowTools.addEventListener('pointerdown', (e) => e.stopPropagation());
rowTools.addEventListener('click', (e) => e.stopPropagation());
rowTools.addEventListener('pointerenter', () => {
  rowToolsPointed = true;
});
rowTools.addEventListener('pointerleave', () => {
  rowToolsPointed = false;
  queueHideRowTools();
});
rowTools.addEventListener('focusout', queueHideRowTools);

function rowFromEvent(e: Event): HTMLElement | null {
  const target = e.target;
  return target instanceof Element ? (target.closest('.row-label') as HTMLElement | null) : null;
}

function relatedRowFromEvent(e: FocusEvent | PointerEvent): HTMLElement | null {
  const target = e.relatedTarget;
  return target instanceof Element ? (target.closest('.row-label') as HTMLElement | null) : null;
}

function rowIndex(row: HTMLElement): number {
  return Number(row.dataset.index ?? -1);
}

labels.addEventListener('pointerover', (e) => {
  if (e.pointerType !== 'mouse') return;
  const row = rowFromEvent(e);
  if (!row || relatedRowFromEvent(e) === row) return;
  const i = rowIndex(row);
  // Scrolling or resizing can move rows under a stationary pointer. Only a changed pointer position is a
  // pointing action; the unchanged one is not, whether the controls are open or already hidden.
  const stationary = !!lastChannelPoint && Math.abs(lastChannelPoint.x - e.clientX) < 0.5 && Math.abs(lastChannelPoint.y - e.clientY) < 0.5;
  lastChannelPoint = { x: e.clientX, y: e.clientY };
  pointedChannelRow = i;
  if (stationary) return;
  if (rowToolsOpen && i !== rowToolsIndex && performance.now() < rowScrollActiveUntil) return;
  showRowTools(i);
});
labels.addEventListener('pointerout', (e) => {
  const row = rowFromEvent(e);
  if (!row || relatedRowFromEvent(e) === row) return;
  const i = rowIndex(row);
  if (pointedChannelRow === i) pointedChannelRow = null;
  queueHideRowTools();
});
labels.addEventListener('focusin', (e) => {
  const row = rowFromEvent(e);
  if (!row) return;
  const i = rowIndex(row);
  setActiveChannelRow(i);
  if (!suppressChannelFocusScroll) ensureChannelRowVisible(i);
  if (!restoringChannelFocus) showRowTools(i);
});
labels.addEventListener('focusout', (e) => {
  const row = rowFromEvent(e);
  if (!row || relatedRowFromEvent(e) === row) return;
  queueHideRowTools();
});

labels.addEventListener('keydown', (e) => {
  if (e.ctrlKey || e.metaKey || e.altKey) return;
  const row = rowFromEvent(e);
  if (!row) return;
  const i = rowIndex(row);
  if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
    const position = channelPosition(i);
    const next = visibleChannelRows[Math.max(0, Math.min(position + (e.key === 'ArrowDown' ? 1 : -1), visibleChannelRows.length - 1))];
    if (next === undefined) return;
    setActiveChannelRow(next, true);
    showRowTools(next);
  } else if (e.key === '+' || e.key === '=') {
    ensureChannelRowVisible(i);
    stepChannelScale(i, true);
    showRowTools(i);
  } else if (e.key === '-' || e.key === '_') {
    ensureChannelRowVisible(i);
    stepChannelScale(i, false);
    showRowTools(i);
  } else if (e.key === 'b' || e.key === 'B') {
    ensureChannelRowVisible(i);
    setChannelBad(i, !isBadAt(i));
    showRowTools(i);
  } else if (e.key === 'Escape') {
    hideRowTools();
  } else {
    return;
  }
  e.preventDefault();
  e.stopPropagation();
});

labels.addEventListener('pointerdown', (e) => {
  if (!S.info || e.button !== 0) return;
  const row = rowFromEvent(e);
  if (!row) return;
  const i = rowIndex(row);
  if (e.pointerType !== 'mouse') {
    // A finger is only a tap after it lifts without moving. Until then its movement belongs to scrolling.
    touchTap = { pointerId: e.pointerId, index: i, x: e.clientX, y: e.clientY, moved: false };
    return;
  }
  setActiveChannelRow(i);
  suppressChannelFocusScroll = true;
  row.focus({ preventScroll: true });
  suppressChannelFocusScroll = false;
  showRowTools(i);
  scaleDrag = { pointerId: e.pointerId, index: i, y: e.clientY, gain: channelGainAt(i), moved: false };
  row.setPointerCapture(e.pointerId);
});
labels.addEventListener('pointermove', (e) => {
  if (touchTap?.pointerId === e.pointerId && Math.hypot(e.clientX - touchTap.x, e.clientY - touchTap.y) > 8) touchTap.moved = true;
  if (scaleDrag?.pointerId !== e.pointerId) return;
  if (!(e.buttons & 1)) {
    const finished = scaleDrag;
    scaleDrag = null;
    if (finished.moved) announceScale(finished.index);
    return;
  }
  const delta = e.clientY - scaleDrag.y;
  if (!scaleDrag.moved && Math.abs(delta) < 7) return;
  scaleDrag.moved = true;
  setChannelGain(scaleDrag.index, dragChannelGain(scaleDrag.gain, delta));
  e.preventDefault();
});
const endScaleDrag = (e: PointerEvent) => {
  if (scaleDrag?.pointerId === e.pointerId) {
    const finished = scaleDrag;
    scaleDrag = null;
    if (e.type === 'pointerup' && finished.moved) announceScale(finished.index);
  }
  if (touchTap?.pointerId === e.pointerId) {
    const tap = touchTap;
    touchTap = null;
    if (e.type === 'pointerup' && !tap.moved) {
      setActiveChannelRow(tap.index);
      suppressChannelFocusScroll = true;
      rowElementForChannel(tap.index)?.focus({ preventScroll: true });
      suppressChannelFocusScroll = false;
      showRowTools(tap.index);
    }
  }
};
labels.addEventListener('pointerup', endScaleDrag);
labels.addEventListener('pointercancel', endScaleDrag);
labels.addEventListener('lostpointercapture', endScaleDrag);

function renderLabels() {
  const active = typeof HTMLElement !== 'undefined' && document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const activeRow = active?.closest('.row-label') ?? null;
  const focusedChannel = activeRow ? rowIndex(activeRow as HTMLElement) : -1;
  if (focusedChannel >= 0) activeChannelRow = focusedChannel;
  if (visibleChannelRows.length && channelPosition(activeChannelRow) < 0) {
    activeChannelRow = visibleChannelRows.find((index) => index > activeChannelRow) ?? visibleChannelRows[visibleChannelRows.length - 1];
  }
  const openToolsIndex = rowToolsOpen ? rowToolsIndex : null;
  hideRowTools();
  labelRows.innerHTML = '';
  labelRows.style.height = `${visibleChannelRows.length * rowH}px`;
  const starts = groupStarts();
  const fragment = document.createDocumentFragment();
  visibleChannelRows.forEach((i, position) => {
    const c = S.channels[i];
    const el = document.createElement('div');
    el.className = `row-label${starts.has(position) ? ' group-start' : ''}${rowH >= 40 ? ' tall' : ''}`;
    el.style.top = `${position * rowH}px`;
    el.style.height = `${rowH}px`;
    el.tabIndex = i === activeChannelRow ? 0 : -1;
    el.dataset.index = String(i);
    el.setAttribute('role', 'group');
    const name = document.createElement('span');
    name.className = 'name';
    name.textContent = shown(c.label);
    name.title = `${c.label}, ${fmtRate(c.sampleRate)}${c.unit ? `, ${unitOf(c.unit)}` : ''}`;
    const bar = document.createElement('span');
    bar.className = 'scalebar';
    bar.style.height = `${Math.max(6, rowH / 2)}px`;
    const scale = document.createElement('span');
    scale.className = 'scale';
    const val = document.createElement('span');
    val.className = 'val';
    const tag = document.createElement('span');
    tag.className = 'tag';
    for (const part of [name, tag, bar, scale, val]) part.setAttribute('aria-hidden', 'true');


    el.append(name, tag, bar, scale, val);
    fragment.append(el);
  });
  labelRows.append(fragment);
  if (focusedChannel >= 0 && channelPosition(focusedChannel) >= 0) {
    suppressChannelFocusScroll = true;
    restoringChannelFocus = true;
    rowElementForChannel(focusedChannel)?.focus({ preventScroll: true });
    restoringChannelFocus = false;
    suppressChannelFocusScroll = false;
    if (openToolsIndex === null) hideRowTools();
  }
  if (openToolsIndex !== null && channelPosition(openToolsIndex) >= 0) showRowTools(openToolsIndex);
  syncLabelScroll();
}

// Keep exactly one unconsumed write for each scroller. A write is never a valid reason to ignore input half a
// second later: the next event takes the pending value away, exact echo or not, and a different position is real input.
const rowScrollPending = new WeakMap<Element, number>();
function writeRowScroll(to: HTMLElement, value: number) {
  if (to.scrollTop === value) return;
  to.scrollTop = value;
  rowScrollPending.set(to, to.scrollTop);
}

/** One scroller follows the other. Only the exact first event produced by our own latest write is an echo. */
function followRowScroll(from: HTMLElement, to: HTMLElement) {
  const pending = rowScrollPending.get(from);
  if (pending !== undefined) {
    rowScrollPending.delete(from);
    if (from.scrollTop === pending) {
      positionRowTools();
      return;
    }
  }
  writeRowScroll(to, from.scrollTop);
  positionRowTools();
}

function syncLabelScroll() {
  writeRowScroll(labels, tracesWrap.scrollTop);
  positionRowTools();
}

function fitCompactRow(row: HTMLElement, keepChangedScale = false) {
  const name = row.querySelector<HTMLElement>('.name')!;
  const bar = row.querySelector<HTMLElement>('.scalebar')!;
  const val = row.querySelector<HTMLElement>('.val')!;
  const tag = row.querySelector<HTMLElement>('.tag')!;
  if (!row.classList.contains('compact')) {
    val.hidden = false;
    tag.hidden = false;
    delete row.dataset.compactFit;
    return;
  }
  const fitKey = [row.clientWidth, keepChangedScale, name.textContent, val.textContent, tag.textContent].join('\u001f');
  if (row.dataset.compactFit === fitKey) return;
  row.dataset.compactFit = fitKey;
  val.hidden = false;
  tag.hidden = false;
  const squeezed = (el: HTMLElement) => !el.hidden && !!el.textContent && el.clientWidth + 1 < el.scrollWidth;
  const barOutside = () => {
    const rowRect = row.getBoundingClientRect();
    const barRect = bar.getBoundingClientRect();
    return barRect.right - rowRect.left > row.clientWidth + 1;
  };
  const crowded = () => [name, val, tag].some(squeezed) || barOutside();
  for (const part of [tag, val]) {
    if (!crowded()) break;
    if (!part.textContent) continue;
    if (part === val && keepChangedScale && squeezed(name) && !squeezed(val) && !squeezed(tag) && !barOutside() && name.textContent!.length > 6) break;
    part.hidden = true;
  }
}

function updateLabelValues() {
  const rows = labels.querySelectorAll<HTMLElement>('.row-label');
  const win = S.win;
  const view = displayedView(S);
  rows.forEach((row, position) => {
    const i = rowIndex(row);
    const el = row.querySelector<HTMLElement>('.val')!;
    const sc = row.querySelector<HTMLElement>('.scale')!;
    const c = win?.channels[i];
    markFilters(row, c, i);
    if (!c) {
      el.textContent = '';
      sc.textContent = '';
      row.classList.remove('hot', 'compact');
      row.querySelector<HTMLElement>('.scalebar')!.title = '';
      fitCompactRow(row);
      return;
    }
    // The bar is half a row tall, so it measures exactly this much signal after both shared and per-row gain.
    const rowGain = channelGainAt(i);
    const shownScale = displayedBarScale(S.scales[i] || 1, S.gain, rowGain);
    const scaleText = `${fmtScale(shownScale)} ${unitOf(c.unit)}`.trim();
    sc.textContent = scaleText;
    row.querySelector<HTMLElement>('.scalebar')!.title = `Bar height: ${scaleText}`;
    row.classList.toggle('compact', rowH < 40 && (rowGain !== 1 || isBadAt(i)));
    updateRowA11y(row, i, c, scaleText);
    if (S.cursorX === null) {
      // Short rows have one value slot: it names the bar's scale on the first row of each run that shares one.
      // When that row cannot print the scale, the next row in the same run takes over.
      // A row with its own gain names its own scale when it fits; a long name may ellipsize to keep that number visible.
      const prevIndex = position > 0 ? rowIndex(rows[position - 1]) : -1;
      const prev = prevIndex >= 0 ? win?.channels[prevIndex] : undefined;
      const prevScale = prev && prevIndex >= 0 ? displayedBarScale(S.scales[prevIndex] || 1, S.gain, channelGainAt(prevIndex)) : Number.NaN;
      const prevValue = position > 0 ? rows[position - 1].querySelector<HTMLElement>('.val') : null;
      const first = !prev || unitKey(prev.unit) !== unitKey(c.unit) || prevScale !== shownScale || !!prevValue?.hidden;
      el.textContent = row.classList.contains('tall') || (!first && rowGain === 1) ? '' : scaleText;
      row.classList.remove('hot');
      fitCompactRow(row, rowGain !== 1);
      return;
    }
    const t = view.start + (S.cursorX / tracesWrap.clientWidth) * view.duration;
    let v = Number.NaN;
    if (c.mode === 'raw') {
      const k = Math.round((t - c.t0) / c.dt);
      v = c.data[k];
    } else {
      const k = Math.floor((t - c.t0) / c.dt);
      if (k >= 0 && k < c.columns) v = (c.data[2 * k] + c.data[2 * k + 1]) / 2;
    }
    el.textContent = fmtVal(v, unitOf(c.unit));
    row.classList.add('hot');
    fitCompactRow(row, rowGain !== 1);
  });
}

function updateRowA11y(row: HTMLElement, index: number, c: WindowResult['channels'][number], scaleText: string) {
  const bad = isBadAt(index);
  const gain = channelGainAt(index);
  const inherited = bad ? inheritedBadNamesAt(index).join('+') : '';
  const button = rowToolsIndex === index ? rowTools.querySelector<HTMLButtonElement>('.row-bad') : null;
  const action = button ? badActionLabel(index, c.label) : '';
  const key = `${bad}|${inherited}|${action}|${gain}|${scaleText}|${c.label}`;
  if (row.dataset.channelState === key) return;
  row.dataset.channelState = key;
  row.classList.toggle('bad', bad);
  row.setAttribute('aria-label', `${shown(c.label)}${bad ? ', marked bad' : ''}, scale bar ${scaleText}`);
  if (button) {
    button.setAttribute('aria-pressed', String(bad));
    button.setAttribute('aria-label', action);
    button.title = action;
  }
}

/** Rows drawn without some or all of the chosen filters say so: a tag on the label, the details in its title. */
function markFilters(row: HTMLElement, c: WindowResult['channels'][number] | undefined, index: number) {
  const skipped = c?.skippedFilters ?? [];
  const bad = isBadAt(index);
  // Runs on every draw (cursor moves too): touch the DOM only when this row's state changes.
  const inherited = bad ? inheritedBadNamesAt(index).join('+') : '';
  const key = `${bad}|${inherited}|${c?.kind ?? ''}|${skipped.join(',')}`;
  if (row.dataset.filters === key) return;
  row.dataset.filters = key;
  const raw = !!c && c.kind === 'other' && skipped.length > 0;
  const partial = !raw && skipped.length > 0;
  row.classList.toggle('unfiltered', raw);
  row.classList.toggle('part-filtered', partial);
  const tag = row.querySelector<HTMLElement>('.tag')!;
  tag.textContent = [bad ? 'bad' : '', raw ? 'raw' : partial ? 'part' : ''].filter(Boolean).join(' ');
  const name = row.querySelector<HTMLElement>('.name')!;
  const base = name.title.split('\n')[0];
  const notes: string[] = [];
  if (bad) notes.push(badMarkNote(index));
  if (raw) notes.push('Not an EEG channel: drawn without the display filters.');
  else if (partial) notes.push(`Drawn without: ${skipped.join(', ')}.`);
  name.title = [base, ...notes].join('\n');
  tag.title = name.title;
}

function fmtScale(v: number) {
  return v >= 10 ? String(Math.round(v)) : v >= 1 ? v.toFixed(1).replace(/\.0$/, '') : v.toPrecision(2);
}

function visibleMarks(): AnnotationItem[] {
  return S.annotations.filter((a) => (S.showStageMarks || stageOf(a.text) === null) && (S.showTriggers || a.trigger === undefined));
}

let uniformGainRows: number[] = [];
let uniformBadRows: boolean[] = [];
function uniformRows(length: number) {
  if (uniformGainRows.length !== length) {
    uniformGainRows = Array(length).fill(1);
    uniformBadRows = Array(length).fill(false);
  }
}

function currentTraceScene() {
  const win = S.win;
  if (!win || !S.info) return null;
  const hiding = visibleChannelRows.length !== win.channels.length;
  const rows = hiding ? visibleChannelRows.filter((index) => index < win.channels.length) : null;
  const count = rows ? rows.length : win.channels.length;
  const noRowChanges = !S.channelGain.size && !S.badChannels.size && !S.badElectrodes.size;
  if (noRowChanges) uniformRows(count);
  return {
    start: win.start,
    duration: win.duration,
    channels: rows ? rows.map((index) => win.channels[index]) : win.channels,
    scales: rows ? rows.map((index) => S.scales[index]) : S.scales,
    offsets: rows ? rows.map((index) => S.offsets[index]) : S.offsets,
    gain: S.gain,
    channelGain: noRowChanges ? uniformGainRows : rows ? rows.map((index) => channelGainAt(index)) : win.channels.map((_, i) => channelGainAt(i)),
    bad: noRowChanges ? uniformBadRows : rows ? rows.map((index) => isBadAt(index)) : win.channels.map((_, i) => isBadAt(i)),
    tight: rows ? rows.map((index) => S.tight[index]) : S.tight,
    fixed: rows ? rows.map((index) => Number.isFinite(fixedScaleFor(win.channels[index]))) : win.channels.map((c) => Number.isFinite(fixedScaleFor(c))),
    grid: S.grid,
    annotations: visibleMarks().filter((a) => a.onset <= win.start + win.duration && a.onset + (a.duration ?? 0) >= win.start),
    cursorX: S.cursorX,
    startMs: S.info.startMs,
  };
}

function traceLayout(width: number) {
  return { width, rowH, rows: visibleChannelRows.length, groupStarts: groupStarts() };
}

function draw() {
  if (!S.info) return;
  const w = tracesWrap.clientWidth;
  applySensitivityScales();
  const ctx = sizeCanvas(tracesCanvas, w, visibleChannelRows.length * rowH);
  drawTraces(ctx, traceLayout(w), currentTraceScene(), P);
  drawChart();
  updateLabelValues();
  const view = displayedView(S);
  $('clock').textContent = clockAt(view.start);
  $('clock').title = `${hms(view.start)} after the recording start`;
  $('gain-out').textContent = gainText();
  updateScaleLine();
  depthCanvas.setAttribute('aria-valuemax', String(Math.round(lastStart())));
  depthCanvas.setAttribute('aria-valuenow', String(Math.round(S.start)));
  depthCanvas.setAttribute('aria-valuetext', clockAt(S.start));
  markCurrentAnnotations(view.start, view.duration);
}

function drawChart() {
  if (!S.info) return;
  const view = { start: S.start, duration: S.span };
  const dw = depthCanvas.clientWidth;
  const dh = depthCanvas.clientHeight;
  drawDepth(sizeCanvas(depthCanvas, dw, dh, false), dw, dh, S.info.duration, S.hyp, visibleMarks().filter((a) => stageOf(a.text) === null), view, P, powerZoneMarks());
  const sw = specCanvas.clientWidth;
  const sh = specCanvas.clientHeight;
  drawSpectrogram(sizeCanvas(specCanvas, sw, sh, false), sw, sh, S.info.duration, S.spec, S.specImage, view, P);
}

/* ---------------- saving the figure ---------------- */
function selectedOptionText(id: string) {
  return $<HTMLSelectElement>(id).selectedOptions[0]?.textContent.trim() ?? '';
}

function windowFactValue(duration: number, speed: number | null) {
  return speed ? `${fmtDuration(duration)} at ${speed} mm/s ${scaleWord()} at capture` : fmtDuration(duration);
}

/** The amplitude scale can be redrawn as soon as a ruler measurement changes, so its saved wording follows that context. */
function refreshWindowFact() {
  if (!S.win) return;
  const index = S.winFacts.findIndex((f) => f.label === 'Window');
  if (index >= 0) S.winFacts[index] = { label: 'Window', value: windowFactValue(S.win.duration, namedSpeed()) };
}

function settingFacts(duration: number, speed: number | null) {
  return [
    { label: 'Window', value: windowFactValue(duration, speed) },
    { label: 'Montage', value: selectedOptionText('montage') },
    { label: 'High-pass', value: selectedOptionText('hp') },
    { label: 'Low-pass', value: selectedOptionText('lp') },
    { label: 'Notch', value: selectedOptionText('notch') },
  ];
}

function adjustedRowScaleDetails() {
  return visibleChannelRows.flatMap((i) => {
    const c = S.channels[i];
    const key = channelKeyAt(i);
    const gain = key ? S.channelGain.get(key) : undefined;
    if (!c || !gain || gain === 1) return [];
    const scale = `${fmtScale(displayedBarScale(S.scales[i] || 1, S.gain, gain))} ${unitOf(c.unit)}`.trim();
    return [`#${i + 1} ${shown(c.label)} ${scale}`];
  });
}

function drawnBadCount() {
  return visibleChannelRows.reduce((n, i) => n + (isBadAt(i) ? 1 : 0), 0);
}

function badRowDetails() {
  return visibleChannelRows.flatMap((i) => {
    const c = S.channels[i];
    return c && isBadAt(i) ? [`#${i + 1} ${shown(c.label)}`] : [];
  });
}

/** Bad rows also show in the picture itself, so a long list names three and counts the rest. */
function badRowList() {
  const details = badRowDetails();
  const rest = details.length - 3;
  return `${details.slice(0, 3).join(', ')}${rest > 0 ? `, and ${rest} more` : ''}`;
}

/** Every bad row in the average, including hidden rows: the reference itself does not depend on what is drawn. */
function averageBadRowList() {
  const details = S.channels.flatMap((c, i) => {
    return c.minus === 'average' && isBadAt(i) ? [`#${i + 1} ${shown(c.label)}`] : [];
  });
  const rest = details.length - 3;
  return { count: details.length, list: `${details.slice(0, 3).join(', ')}${rest > 0 ? `, and ${rest} more` : ''}` };
}

function hiddenScaleBarTexts() {
  const rows = [...labels.querySelectorAll<HTMLElement>('.row-label')];
  const wrapRect = tracesWrap.getBoundingClientRect();
  const fieldH = tracesWrap.clientHeight;
  const inField = (el: HTMLElement) => {
    const r = el.getBoundingClientRect();
    return r.top - wrapRect.top >= -0.5 && r.bottom - wrapRect.top <= fieldH + 0.5;
  };
  const needed = new Map<string, string>();
  const printed = new Set<string>();
  rows.forEach((row) => {
    const i = rowIndex(row);
    const c = S.channels[i];
    if (!c) return;
    const rowRect = row.getBoundingClientRect();
    if (rowRect.top - wrapRect.top >= fieldH || rowRect.bottom - wrapRect.top <= 0) return;
    const rowGain = channelGainAt(i);
    const shownScale = displayedBarScale(S.scales[i] || 1, S.gain, rowGain);
    const scale = `${fmtScale(shownScale)} ${unitOf(c.unit)}`.trim();
    const key = `${unitKey(c.unit)}|${shownScale}`;
    if (rowGain === 1) needed.set(key, scale);
    const val = row.querySelector<HTMLElement>('.val')!;
    const tall = row.classList.contains('tall');
    const shown = tall || (S.cursorX === null && !val.hidden && val.textContent === scale);
    // The field cuts a row at its edge, so a number only counts when all of it is in view.
    if (shown && inField(tall ? row.querySelector<HTMLElement>('.scale')! : val)) printed.add(key);
  });
  return [...new Set([...needed].filter(([key]) => !printed.has(key)).map(([, scale]) => scale))];
}

function figureFacts() {
  refreshWindowFact();
  const facts = [...S.winFacts];
  const clock = S.info?.warnings.find((w) => w.startsWith(CLOCK_WARNING));
  if (clock) facts.push({ label: 'Clock', value: clock });
  if (visibleChannelRows.length !== S.channels.length) facts.push({ label: 'Channels', value: `${visibleChannelRows.length} of ${S.channels.length} shown` });
  if (S.sensitivity) {
    facts.push({ label: 'Sensitivity', value: `${effectiveSensitivityText()} at capture${fittedRowsText()}` });
    if (S.gain !== 1) facts.push({ label: 'Gain', value: gainText() });
  } else {
    facts.push({ label: 'Gain', value: gainText() });
  }
  const adjustedRows = drawnAdjustedCount();
  if (adjustedRows) {
    facts.push({ label: 'Row scales', value: `${adjustedRows} ${adjustedRows === 1 ? 'row' : 'rows'} adjusted` });
    const changed = adjustedRowScaleDetails();
    if (changed.length) facts.push({ label: 'Row scales changed:', value: changed.join(', ') });
  }
  const hiddenScales = hiddenScaleBarTexts();
  if (hiddenScales.length) facts.push({ label: hiddenScales.length === 1 ? 'Scale bar' : 'Scale bars', value: hiddenScales.join(', ') });
  const badRows = drawnBadCount();
  if (badRows) facts.push({ label: 'Bad channels', value: `${badRows} marked: ${badRowList()}` });
  const averageRows = averageReferenceRows();
  const badAverage = averageBadRowList();
  if (badAverage.count && averageRows) {
    const value = averageRows.good === 0
      ? 'not used; every channel is bad, traces as recorded'
      : `${averageRows.good} good ${averageRows.good === 1 ? 'channel' : 'channels'}; ${badAverage.count === 1 ? 'bad channel' : 'bad channels'} left out: ${badAverage.list}`;
    facts.push({ label: 'Average reference', value });
  }
  const specIndex = Number($<HTMLSelectElement>('spec-channel').value);
  const specLabel = S.spec?.label.trim().replace(/\.+$/, '') ?? '';
  if (specInFlight) facts.push({ label: 'Spectrogram', value: 'still being read' });
  else if (specLabel) facts.push({ label: 'Spectrogram', value: `${specLabel}${Number.isInteger(specIndex) && isBadAt(specIndex) ? ' (bad)' : ''}` });
  if (S.triggerScan === 'reading') facts.push({ label: 'Status triggers', value: 'still being read' });
  else if (S.triggerScan === 'error') facts.push({ label: 'Status triggers', value: 'could not be read' });
  else {
    const triggers = visibleMarks().filter((a) => a.trigger !== undefined).length;
    if (triggers) {
      const value = S.triggerScan === 'limited' ? `${triggers} shown, more in the BioSemi Status channel` : `${triggers} from the BioSemi Status channel`;
      facts.push({ label: 'Status triggers', value });
    }
  }
  return facts;
}

function currentFigure() {
  return makeFigure({
    labels,
    tracesWrap,
    depthAxis: $('depth-axis'),
    depthCanvas,
    specAxis: $('spec-axis'),
    specCanvas,
    specEmpty: $('spec-empty'),
    traceEmpty: $('channels-empty'),
    timeline: $('timeline'),
    traceLayout: traceLayout(tracesWrap.clientWidth),
    traceScene: currentTraceScene(),
    duration: S.info?.duration ?? 1,
    view: displayedView(S),
    hyp: S.hyp,
    marks: visibleMarks().filter((a) => stageOf(a.text) === null),
    zones: powerZoneMarks(),
    spec: S.spec,
    specImage: S.specImage,
    palette: P,
    facts: figureFacts(),
  });
}

async function saveFigure() {
  if (!S.win || specReferenceDirty) {
    showToast('The traces are still loading. Try again in a moment.');
    return;
  }
  let canvas: HTMLCanvasElement;
  try {
    canvas = currentFigure();
  } catch (e) {
    showToast(e instanceof FigureTooLargeError ? (e as Error).message : 'The picture could not be saved. Make the window smaller and try again.');
    return;
  }
  const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png')).catch(() => null);
  if (!blob) {
    showToast('The picture could not be saved. Make the window smaller and try again.');
    return;
  }
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = 'leadline-figure.png';
  document.body.append(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 5000);
}

let timelineLabelObserver: ResizeObserver | null = null;

function positionTimelineLabels() {
  const tl = $('timeline');
  const width = tl.clientWidth;
  if (!width) return;
  for (const child of Array.from(tl.children ?? []) as HTMLElement[]) {
    child.hidden = false;
    const x = Number(child.dataset.x);
    if (!Number.isFinite(x)) continue;
    const center = (x / 100) * width;
    const half = child.offsetWidth / 2;
    if (center + half > width) {
      child.style.left = '100%';
      child.style.transform = 'translateX(-100%)';
    } else {
      child.style.left = `${x}%`;
      child.style.transform = 'translateX(-50%)';
    }
  }
  // A label that would touch the one before it is hidden, so it can return when its size or the width allows it again.
  let right = -Infinity;
  for (const { el, box } of (Array.from(tl.children ?? []) as HTMLElement[]).map((el) => ({ el, box: el.getBoundingClientRect() }))) {
    if (box.left < right + 4) el.hidden = true;
    else right = box.right;
  }
}

function renderAxes() {
  const da = $('depth-axis');
  da.innerHTML = '';
  if (S.hyp) {
    const labels = depthLabels(S.hyp);
    labels.forEach((l, k) => {
      const s = document.createElement('span');
      s.textContent = l;
      s.style.top = `${((k + 0.5) / labels.length) * 100}%`;
      da.append(s);
    });
  }
  const sa = $('spec-axis');
  sa.innerHTML = '';
  if (S.spec && S.spec.nfreq > 1) {
    const ax = specAxis(S.spec);
    // The first two are for slow channels such as temperature, whose axis ends at 0.5 Hz.
    for (const f of [0.2, 0.4, 1, 4, 10, 30].filter((f) => f >= ax.lo && f <= ax.hi)) {
      const s = document.createElement('span');
      s.textContent = `${f} Hz`;
      s.style.top = `${Math.min(92, Math.max(8, (1 - ax.frac(f)) * 100))}%`;
      sa.append(s);
    }
  }
  // Clock time along the bottom.
  const tl = $('timeline');
  tl.innerHTML = '';
  if (!S.info) return;
  const d = S.info.duration;
  const want = Math.max(2, Math.floor(tl.clientWidth / 90));
  const step = chooseTickStep(d, want);
  const startClock = (S.info.startMs / 1000) % 86400;
  const first = Math.ceil((startClock) / step) * step - startClock;
  for (let t = first; t <= d; t += step) {
    const s = document.createElement('span');
    s.dataset.x = String((t / d) * 100);
    s.style.left = `${(t / d) * 100}%`;
    s.textContent = step >= 60 ? clockAt(t).slice(0, 5) : clockAt(t);
    // Over more than a day the same clock time comes again, so the day stands with it.
    if (d > 86400) s.textContent = `Day ${Math.floor((startClock + t) / 86400) + 1} ${s.textContent}`;
    tl.append(s);
  }
  positionTimelineLabels();
  timelineLabelObserver?.disconnect();
  if ('ResizeObserver' in window) {
    timelineLabelObserver ??= new ResizeObserver(positionTimelineLabels);
    for (const child of tl.children) timelineLabelObserver.observe(child);
  }
}

/* ---------------- spectrogram ---------------- */
let specBadMarksShown = false;
function updateSpecChannelBadMarks() {
  if (!S.badChannels.size && !S.badElectrodes.size && !specBadMarksShown) return;
  const sel = $<HTMLSelectElement>('spec-channel');
  let shownBad = false;
  for (const o of sel.options) {
    const c = S.channels[Number(o.value)];
    if (!c) continue;
    const bad = isBadAt(Number(o.value));
    const text = `${shown(c.label)}${bad ? ' (bad)' : ''}`;
    if (o.textContent !== text) o.textContent = text;
    shownBad ||= bad;
  }
  specBadMarksShown = shownBad;
}

function fillSpecChannels() {
  const sel = $<HTMLSelectElement>('spec-channel');
  const prev = sel.value;
  sel.innerHTML = '';
  S.channels.forEach((c, i) => {
    const o = document.createElement('option');
    o.value = String(i);
    o.textContent = shown(c.label);
    sel.append(o);
  });
  specBadMarksShown = false;
  updateSpecChannelBadMarks();
  const firstEeg = S.channels.findIndex((c) => c.kind === 'eeg' && c.sampleRate >= 64);
  sel.value = prev && Number(prev) < S.channels.length ? prev : String(Math.max(0, firstEeg));
  fillPowerChannels(firstEeg);
}

let specTicket = 0;
let specInFlight = 0;
function showSpecEmpty(show: boolean) {
  const el = $('spec-empty');
  if (show) el.textContent = 'The spectrogram could not be computed.';
  el.hidden = !show;
}

async function loadSpectrogram() {
  if (!S.info) return;
  const ticket = ++specTicket;
  // Never label a previous channel's power or frequency scale with the new selection.
  S.spec = null;
  S.specImage = null;
  showSpecEmpty(false);
  renderAxes();
  drawChart();
  const derivation = Number($<HTMLSelectElement>('spec-channel').value) || 0;
  const c = S.channels[derivation];
  if (!c) return;
  const d = S.info.duration;
  // Short segments averaged into columns give a smoother, more honest picture than one long periodogram each.
  const segment = d > 600 ? 4 : d > 60 ? 1 : 0.5;
  specInFlight++;
  try {
    try {
      const tile = await eeg.spectrogram({
        derivation,
        start: 0,
        duration: d,
        segment,
        overlap: 0.5,
        fmax: Math.min(c.sampleRate / 2, 35),
        columns: Math.min(1600, Math.max(100, specCanvas.clientWidth)),
      });
      if (ticket !== specTicket) return;
      if (tile.ntime === 0 || tile.nfreq === 0 || !tile.db.some(Number.isFinite)) {
        showSpecEmpty(true);
      } else {
        S.spec = tile;
        S.specImage = spectrogramImage(tile, P).canvas;
      }
    } catch (e) {
      // Stopped by the worker, for another file whose spectrogram comes next.
      if (ticket !== specTicket || (e as Error).name === 'AbortError') return;
      S.spec = null;
      S.specImage = null;
      showSpecEmpty(true);
      if (!sayUnreadable(e)) showToast(`No spectrogram for ${c.label}: ${(e as Error).message}`);
    }
    renderAxes();
    drawChart();
  } finally {
    specInFlight--;
  }
}

/* ---------------- A and B stretch power ---------------- */
let powerTicket = 0;

let powerCanAutoSelect = true;
function fillPowerChannels(firstEeg: number) {
  const sel = $<HTMLSelectElement>('power-channels');
  const mayAutoSelect = powerCanAutoSelect;
  powerCanAutoSelect = false;
  const prev = new Set([...sel.options].filter((o) => o.selected).map((o) => Number(o.value)));
  sel.innerHTML = '';
  const flatRow = soleGoodAverageRow();
  S.channels.forEach((c, i) => {
    if (c.kind === 'other' || !isEegLike(c) || isBadAt(i) || i === flatRow) return;
    const o = document.createElement('option');
    o.value = String(i);
    o.textContent = shown(c.label);
    o.title = `${c.label}, ${fmtRate(c.sampleRate)}${c.unit ? `, ${unitOf(c.unit)}` : ''}`;
    sel.append(o);
  });
  let any = false;
  for (const o of sel.options) {
    o.selected = prev.has(Number(o.value));
    any ||= o.selected;
  }
  if (!any && sel.options.length && mayAutoSelect) ([...sel.options].find((o) => Number(o.value) === firstEeg) ?? sel.options[0]).selected = true;
  sel.size = Math.min(8, Math.max(2, sel.options.length));
  updatePowerEmpty();
}

function updatePowerEmpty() {
  const sel = $<HTMLSelectElement>('power-channels');
  const usable = S.channels.filter((c) => c.kind !== 'other' && isEegLike(c)).length;
  const empty = $('power-empty');
  if (sel.options.length) {
    const any = [...sel.options].some((o) => o.selected);
    empty.textContent = 'Choose a channel.';
    empty.hidden = any;
    return;
  }
  empty.textContent = soleGoodAverageRow() >= 0
    ? 'The one good average row is flat, and every other usable EEG or EOG channel is marked bad.'
    : usable > 0 && usablePowerBadCount() === usable
      ? 'Every usable EEG or EOG channel is marked bad.'
      : 'This file has no EEG or EOG channel this comparison can use.';
  empty.hidden = false;
}

function powerZoneMarks() {
  return (['a', 'b'] as const).flatMap((key) => {
    const z = S.powerZones[key];
    return z ? [{ key: key.toUpperCase() as 'A' | 'B', start: z.start, end: z.end }] : [];
  });
}

function fmtSeconds(v: number) {
  return String(Number((Math.round(v * 1000) / 1000).toFixed(3)));
}

function zoneInput(key: 'a' | 'b', part: 'start' | 'end') {
  return $<HTMLInputElement>(`z${key}-${part}`);
}

/** The seconds typed into a stretch field, or NaN for anything that is not one plain number: a clock time, a decimal comma. */
function typedSeconds(text: string) {
  return /^-?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?$/i.test(text) ? Number(text) : Number.NaN;
}

/** Up and Down move a stretch field to the next tenth of a second inside the recording. Text that is no number stays. */
function stepZone(input: HTMLInputElement, up: boolean) {
  const text = input.value.trim();
  const now = text ? typedSeconds(text) : 0;
  const last = Math.floor((S.info?.duration ?? 0) * 10 + 1e-6);
  if (!Number.isFinite(now)) return;
  const tenths = up ? Math.floor(now * 10 + 1e-6) + 1 : Math.ceil(now * 10 - 1e-6) - 1;
  const next = Math.min(last, Math.max(0, tenths)) / 10;
  if (text && (up ? next <= now : next >= now)) return;
  input.value = String(next);
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

function readZone(key: 'a' | 'b'): PowerZone | null {
  const startInput = zoneInput(key, 'start');
  const endInput = zoneInput(key, 'end');
  const sv = startInput.value.trim();
  const ev = endInput.value.trim();
  startInput.removeAttribute('aria-invalid');
  endInput.removeAttribute('aria-invalid');
  if (!sv && !ev) return null;
  const start = typedSeconds(sv);
  const end = typedSeconds(ev);
  const duration = S.info?.duration ?? 0;
  const badStart = !Number.isFinite(start) || start < 0 || start >= duration;
  const badEnd = !Number.isFinite(end) || end <= start || end > duration + 1e-9;
  if (badStart || badEnd) {
    if (badStart) startInput.setAttribute('aria-invalid', 'true');
    if (badEnd) endInput.setAttribute('aria-invalid', 'true');
    return null;
  }
  return { start, end };
}

function invalidatePower() {
  if (!S.power && !S.powerBusy) return;
  powerTicket++;
  if (S.powerBusy) void eeg.cancelBandPower();
  S.powerBusy = false;
  S.power = null;
  S.powerStatus = '';
  renderPower();
}

function updateZone(key: 'a' | 'b') {
  invalidatePower();
  S.powerZones[key] = readZone(key);
  drawChart();
}

function resetPower() {
  powerTicket++;
  if (S.powerBusy) void eeg.cancelBandPower();
  S.powerZones = { a: null, b: null };
  S.power = null;
  S.powerBusy = false;
  S.powerStatus = '';
  for (const key of ['a', 'b'] as const) {
    for (const part of ['start', 'end'] as const) {
      const input = zoneInput(key, part);
      input.value = '';
      input.removeAttribute('aria-invalid');
    }
  }
  renderPower();
}

function selectedPowerChannels() {
  return [...$<HTMLSelectElement>('power-channels').options].filter((o) => o.selected).map((o) => Number(o.value)).filter((i) => Number.isInteger(i) && i >= 0 && i < S.channels.length);
}

async function runPower() {
  if (!S.info || S.powerBusy) return;
  const a = readZone('a');
  const b = readZone('b');
  const derivations = [...new Set(selectedPowerChannels())];
  if (!a || !b) {
    const typed = (['a', 'b'] as const).flatMap((key) => [zoneInput(key, 'start').value.trim(), zoneInput(key, 'end').value.trim()]).filter(Boolean);
    if (typed.length === 0) S.powerStatus = 'Mark stretch A and stretch B first.';
    else if (typed.some((text) => Number.isNaN(typedSeconds(text)))) S.powerStatus = 'Type each time in seconds, for example 90 or 12.5.';
    else S.powerStatus = 'Use a start before its end, inside the recording.';
    renderPower();
    return;
  }
  if (derivations.length === 0) {
    S.powerStatus = 'Choose at least one channel.';
    renderPower();
    return;
  }
  invalidatePower();
  const ticket = ++powerTicket;
  S.powerBusy = true;
  S.powerStatus = 'Reading the stretches.';
  renderPower();
  try {
    const result = await eeg.bandPower({
      derivations,
      zones: [
        { start: a.start, duration: a.end - a.start },
        { start: b.start, duration: b.end - b.start },
      ],
      filtered: true,
    });
    if (ticket !== powerTicket) return;
    S.power = result;
    S.powerStatus = '';
  } catch (e) {
    if (ticket !== powerTicket) return;
    S.powerStatus = (e as Error).name === 'AbortError' ? 'Stopped.' : `The comparison could not be computed. ${(e as Error).message}`;
  } finally {
    if (ticket === powerTicket) {
      S.powerBusy = false;
      renderPower();
    }
  }
}

function stopPower() {
  if (!S.powerBusy) return;
  powerTicket++;
  void eeg.cancelBandPower();
  S.powerBusy = false;
  S.powerStatus = 'Stopped.';
  renderPower();
}

function powerUnit(unit: string) {
  const u = unitOf(unit).trim();
  return u ? `${u}²` : 'unit²';
}

function fmtPowerNumber(v: number) {
  if (!Number.isFinite(v)) return 'n/a';
  const a = Math.abs(v);
  if (a >= 1000) return v.toPrecision(4);
  if (a >= 100) return v.toFixed(0);
  if (a >= 10) return v.toFixed(1);
  if (a >= 1) return v.toFixed(2);
  if (a === 0) return '0';
  return v.toExponential(2);
}

function fmtShare(v: number) {
  if (!Number.isFinite(v)) return 'n/a';
  const pct = v * 100;
  return `${pct >= 10 ? pct.toFixed(0) : pct.toFixed(1)}%`;
}

function fmtDb(v: number) {
  if (Number.isNaN(v)) return 'n/a';
  if (v === Infinity) return '∞ dB';
  if (v === -Infinity) return '−∞ dB';
  const rounded = v.toFixed(1);
  return `${(rounded === '-0.0' ? '0.0' : rounded).replace('-', '−')} dB`;
}

function powerDiffDb(a: number, b: number) {
  if (!Number.isFinite(a) || !Number.isFinite(b) || a < 0 || b < 0) return Number.NaN;
  if (a === 0 || b === 0) return Number.NaN;
  return 10 * Math.log10(b / a);
}

function factRow(dl: HTMLElement, key: string, value: string) {
  const dt = document.createElement('dt');
  dt.textContent = key;
  const dd = document.createElement('dd');
  dd.textContent = value;
  dl.append(dt, dd);
}

function plural(n: number, one: string, many = `${one}s`) {
  return `${n} ${n === 1 ? one : many}`;
}

function zoneQualityText(label: string, z: BandPowerResult['channels'][number]['zones'][number], segment: number) {
  const bits: string[] = [];
  if (z.tooShort) bits.push(`too short for the ${fmtSeconds(segment)} s segments`);
  else if (z.validFrames === 0) bits.push('no complete segment usable');
  else bits.push(`${plural(z.validFrames, 'complete segment')} averaged`);
  if (z.gappedFrames) bits.push(`${plural(z.gappedFrames, 'segment')} left out at gaps`);
  if (z.settlingFrames) bits.push(`${plural(z.settlingFrames, 'segment')} left out in filter settling`);
  if (z.settlingSeconds > 0.0005) bits.push(`${fmtSeconds(z.settlingSeconds)} s of filter settling`);
  if (z.settlingMarginCapped && z.settlingSeconds > 0.0005) bits.push(`settling margin capped at ${fmtSeconds(z.settlingMarginSeconds)} s`);
  if (z.gapSeconds > 0.0005) bits.push(`${fmtSeconds(z.gapSeconds)} s in recording gaps`);
  if (z.flatSeconds > 0.0005) bits.push(`${fmtSeconds(z.flatSeconds)} s unchanged`);
  if (z.clippedSeconds > 0.0005) bits.push(`${fmtSeconds(z.clippedSeconds)} s at a digital limit`);
  return `${label}: ${bits.join(', ')}.`;
}

function powerCell(zone: BandPowerResult['channels'][number]['zones'][number], bandI: number, unit: string, zoneLabel: string) {
  const td = document.createElement('td');
  td.setAttribute('role', 'cell');
  const b = zone.bands[bandI];
  td.dataset.zoneLabel = zoneLabel;
  const abs = document.createElement('span');
  abs.className = 'power-abs';
  abs.textContent = Number.isFinite(b.absolute) ? `${fmtPowerNumber(b.absolute)} ${powerUnit(unit)}` : 'n/a';
  const rel = document.createElement('span');
  rel.className = 'power-rel';
  rel.textContent = fmtShare(b.relative);
  td.append(abs, rel);
  return td;
}

function renderPower() {
  $<HTMLButtonElement>('power-run').disabled = S.powerBusy || !S.info;
  $('power-cancel').hidden = !S.powerBusy;
  $('power-status').textContent = S.powerStatus;
  const out = $('power-results');
  out.innerHTML = '';
  const result = S.power;
  if (!result) return;
  const first = result.channels[0];
  if (!first) return;
  const za = first.zones[0];
  const zb = first.zones[1];
  const times = document.createElement('p');
  times.className = 'power-times';
  times.textContent = `A ${fmtSeconds(za.start)} to ${fmtSeconds(za.start + za.duration)} s. B ${fmtSeconds(zb.start)} to ${fmtSeconds(zb.start + zb.duration)} s.`;
  out.append(times);

  for (const ch of result.channels) {
    const section = document.createElement('section');
    section.className = 'power-channel';
    const h = document.createElement('h3');
    h.textContent = shown(ch.label);
    section.append(h);
    const meta = document.createElement('p');
    meta.className = 'power-meta';
    meta.textContent = `${fmtRate(ch.sampleRate)}${ch.unit ? `, ${unitOf(ch.unit)}` : ''}`;
    section.append(meta);
    if (ch.skippedFilters.length) {
      const p = document.createElement('p');
      p.className = 'power-note';
      p.textContent = `Filters not applied to this channel are ${ch.skippedFilters.join(', ')}.`;
      section.append(p);
    }
    const incomplete = [...new Set(ch.zones.flatMap((z) => z.bands.filter((b) => !b.complete).map((b) => b.label)))];
    if (incomplete.length) {
      const p = document.createElement('p');
      p.className = 'power-note';
      p.textContent = `${incomplete.join(' and ')} ${incomplete.length === 1 ? 'is' : 'are'} cut by the Nyquist frequency and ${incomplete.length === 1 ? 'has' : 'have'} no number.`;
      section.append(p);
    }
    for (const [label, z] of [['A', ch.zones[0]], ['B', ch.zones[1]]] as const) {
      const p = document.createElement('p');
      p.className = 'power-note';
      p.textContent = zoneQualityText(label, z, result.segment);
      section.append(p);
    }

    const scroll = document.createElement('div');
    scroll.className = 'power-scroll';
    const table = document.createElement('table');
    table.className = 'power-table';
    table.setAttribute('role', 'table');
    const caption = document.createElement('caption');
    caption.textContent = 'Absolute power, then share of the measured range';
    table.append(caption);
    const thead = document.createElement('thead');
    thead.setAttribute('role', 'rowgroup');
    const hr = document.createElement('tr');
    hr.setAttribute('role', 'row');
    for (const text of ['Band', 'A', 'B', 'B/A']) {
      const th = document.createElement('th');
      th.scope = 'col';
      th.setAttribute('role', 'columnheader');
      th.textContent = text;
      hr.append(th);
    }
    thead.append(hr);
    table.append(thead);
    const tbody = document.createElement('tbody');
    tbody.setAttribute('role', 'rowgroup');
    ch.zones[0].bands.forEach((band, i) => {
      const tr = document.createElement('tr');
      tr.setAttribute('role', 'row');
      const th = document.createElement('th');
      th.scope = 'row';
      th.setAttribute('role', 'rowheader');
      const bandName = document.createElement('span');
      bandName.className = 'power-band-name';
      bandName.textContent = band.label;
      const bandRange = document.createElement('span');
      bandRange.className = 'power-band-range';
      bandRange.textContent = `${band.low} to ${band.high} Hz`;
      th.append(bandName, ' ', bandRange);
      tr.append(th);
      tr.append(powerCell(ch.zones[0], i, ch.unit, 'A'));
      tr.append(powerCell(ch.zones[1], i, ch.unit, 'B'));
      const diff = document.createElement('td');
      diff.className = 'power-db';
      diff.setAttribute('role', 'cell');
      diff.dataset.zoneLabel = 'B/A';
      diff.textContent = fmtDb(powerDiffDb(ch.zones[0].bands[i].absolute, ch.zones[1].bands[i].absolute));
      tr.append(diff);
      tbody.append(tr);
    });
    table.append(tbody);
    scroll.append(table);
    section.append(scroll);
    out.append(section);
  }
  const method = document.createElement('dl');
  method.className = 'facts power-method';
  const montage = S.info?.montages.find((m) => m.id === result.montage)?.name ?? result.montage;
  const hz = (v: number) => (v > 0 ? `${Number(v.toPrecision(6))} Hz` : 'off');
  const filters = result.filtered
    ? `high-pass ${hz(result.filters.highpass)}, low-pass ${hz(result.filters.lowpass)}, notch ${hz(result.filters.notch)}`
    : 'display filters not applied';
  factRow(method, 'Method', `${fmtSeconds(result.segment)} s Welch segments, ${Math.round(result.overlap * 100)}% overlap, periodic Hann, mean removed; a partial segment at the end is left out, not zero padded`);
  factRow(method, 'Power', 'linear power averaged; cells give absolute power, then share of 0.5 to 30 Hz');
  factRow(method, 'Difference', '10 × log10(B / A), in dB');
  factRow(method, 'Settings', `montage ${montage}, ${filters}`);
  out.append(method);

}

/* ---------------- panel ---------------- */
function renderFacts() {
  const info = S.info!;
  const dl = $('facts');
  dl.innerHTML = '';
  const rates = [...new Set(info.signals.map((s) => s.sampleRate))].sort((a, b) => b - a).map(fmtRate).join(', ');
  const rows: [string, string][] = [
    ['File', info.fileName],
    ['Format', info.variant],
    ['Size', formatFileSize(info.fileBytes)],
    ['Start', info.dateUnknown ? `${info.start.slice(11)}, day unknown` : info.start.replace('T', ' ')],
    ['Length', hms(info.duration)],
    ['Signals', `${info.signals.length} at ${rates}`],
    ['Records', `${info.recordCount} of ${info.recordDuration} s`],
    ['Segments', info.segments.length === 1 ? 'continuous' : `${info.segments.length}, with gaps`],
    ['Annotations', annotationFact()],
    ...(S.hyp ? ([['Sleep stages', stageFact(S.hyp, info.duration)]] as [string, string][]) : []),
  ];
  for (const [k, v] of rows) {
    const dt = document.createElement('dt');
    dt.textContent = k;
    const dd = document.createElement('dd');
    dd.textContent = v;
    dl.append(dt, dd);
  }
  const notes = $('notes');
  notes.innerHTML = '';
  for (const n of [...info.warnings, ...fileNotes, ...info.montages.filter((m) => m.note).map((m) => `${m.name}: ${m.note}`)]) {
    const p = document.createElement('p');
    p.className = 'note';
    p.textContent = n;
    notes.append(p);
  }
}

const SCHEME: Record<Hypnogram['scheme'], string> = { rk: 'R&K stages', aasm: 'AASM stages', mixed: 'R&K and AASM stages', none: 'unrecognised stages' };
/** Counts only the epochs inside the recording: an added hypnogram can cover the whole day around an excerpt. */
function stageFact(h: Hypnogram, duration: number) {
  const scored = h.epochs.filter((e) => e.stage !== '?');
  const inside = scored.filter((e) => e.onset < duration && e.onset + e.duration > 0).length;
  const outside = scored.length - inside;
  return `${inside} scored epochs${outside ? ` (${outside} more outside the recording)` : ''}, ${SCHEME[h.scheme]}`;
}

function annotationFact() {
  const stages = S.annotations.filter((a) => stageOf(a.text) !== null).length;
  const triggers = S.annotations.filter((a) => a.trigger !== undefined).length;
  const own = S.annotations.filter((a) => a.source === 'recording').length;
  const added = S.annotations.length - own - triggers;
  const parts = [`${S.annotations.length} in all`];
  if (stages) parts.push(`${stages} sleep stages`);
  if (triggers) parts.push(`${triggers} status triggers`);
  if (added) parts.push(`${added} from added files`);
  return parts.join(', ');
}

/** Every row is a button on the page, so a very long list is shown in pages of this size. */
const LIST_ROWS = 5000;
let annPage = 0;

/** Shows one page of the list. Whatever changes the marks starts again at the first page. */
function renderAnnotations(page = 0) {
  annPage = page;
  const list = $('ann-list');
  list.innerHTML = '';
  const items = visibleMarks();
  const stages = S.annotations.filter((a) => stageOf(a.text) !== null).length;
  const triggers = S.annotations.filter((a) => a.trigger !== undefined).length;
  const scanNote =
    S.triggerScan === 'reading'
      ? 'Reading the triggers.'
      : S.triggerScan === 'error'
        ? 'The triggers could not be read.'
        : S.triggerScan === 'limited'
          ? `Showing the first ${S.triggerCount} status triggers. More are in the file.`
          : '';
  $('ann-status').hidden = scanNote === '';
  $('ann-status').textContent = scanNote;
  $('ann-count').textContent = String(S.annotations.length);
  $('ann-triggers').closest('label')!.hidden = triggers === 0;
  $('ann-triggers-label').textContent = `Show the ${triggers} status ${triggers === 1 ? 'trigger' : 'triggers'}`;
  $('ann-stages').closest('label')!.hidden = stages === 0;
  $('ann-stages-label').textContent = `Show the ${stages} sleep stage marks`;
  const from = page * LIST_ROWS;
  const to = Math.min(from + LIST_ROWS, items.length);
  $('ann-pager').hidden = items.length <= LIST_ROWS;
  $('ann-range').textContent = `${from + 1} to ${to} of ${items.length}`;
  $<HTMLButtonElement>('ann-prev').disabled = page === 0;
  $<HTMLButtonElement>('ann-next').disabled = to === items.length;
  if (items.length === 0) {
    const p = document.createElement('p');
    p.className = 'ann-empty';
    p.textContent = S.annotations.length === 0 ? 'This recording has no annotations.' : 'No marks are shown by the current choices.';
    list.append(p);
    return;
  }
  for (const a of items.slice(from, to)) {
    const li = document.createElement('li');
    if (a.trigger !== undefined) li.className = 'trigger';
    const b = document.createElement('button');
    b.type = 'button';
    b.dataset.onset = String(a.onset);
    b.dataset.duration = String(a.duration ?? 0);
    const t = document.createElement('time');
    t.textContent = a.trigger === undefined ? clockAt(a.writtenOnset ?? a.onset) : clockAtTrigger(a.onset);
    const tx = document.createElement('span');
    tx.className = 'text';
    tx.textContent = a.text;
    const detail: string[] = [];
    const duration = a.writtenDuration ?? a.duration;
    if (duration) detail.push(fmtDuration(duration));
    if (a.trigger !== undefined) detail.push('from the BioSemi Status channel');
    else if (a.source !== 'recording') detail.push(`from ${a.source}`);
    if (detail.length) {
      const d = document.createElement('span');
      d.className = 'dur';
      d.textContent = detail.join(', ');
      tx.append(d);
    }
    b.append(t, tx);
    b.addEventListener('click', () => goTo(a.onset - S.span * 0.1));
    li.append(b);
    list.append(li);
  }
}

function turnAnnotationPage(step: 1 | -1) {
  renderAnnotations(annPage + step);
  $('pane-ann').scrollTop = 0;
  // A button that was just disabled drops the keyboard focus.
  const [used, other] = step === 1 ? ['ann-next', 'ann-prev'] : ['ann-prev', 'ann-next'];
  if ($<HTMLButtonElement>(used).disabled) $(other).focus();
  draw();
}

function markCurrentAnnotations(start: number, duration: number) {
  $('ann-list')
    .querySelectorAll<HTMLButtonElement>('button[data-onset]')
    .forEach((b) => {
      const mark = { onset: Number(b.dataset.onset), duration: Number(b.dataset.duration) };
      b.setAttribute('aria-current', String(markInView(mark, { start, duration })));
    });
}

/* ---------------- time helpers ---------------- */
function clockAt(t: number) {
  return S.info ? clockTimeAt(S.info.startMs, t) : '';
}

/** Trigger times to a microsecond: BioSemi status samples are far apart in time even when they share one second. */
function clockAtTrigger(t: number) {
  const rounded = Math.round(t * 1e6) / 1e6;
  const whole = Math.floor(rounded);
  const fraction = rounded - whole;
  const base = clockAt(whole);
  if (!fraction) return base;
  return `${base}.${fraction.toFixed(6).slice(2).replace(/0+$/, '')}`;
}

/* ---------------- navigation ---------------- */
function lastStart() {
  return Math.max(0, (S.info?.duration ?? 0) - S.span);
}

function clampStart(t: number) {
  return Math.min(lastStart(), Math.max(0, t));
}

function goTo(t: number) {
  hideRowTools();
  S.start = clampStart(t);
  drawChart();
  requestWindow();
}

/** With the 30 s epoch grid, whole-page moves and jumps land on scoring epochs; fine scrolling does not snap. */
function snapped(t: number) {
  return S.grid === 30 && S.span % 30 === 0 ? Math.round(t / 30) * 30 : t;
}

function page(dir: number, fraction = 1) {
  const t = S.start + dir * S.span * fraction;
  goTo(fraction === 1 ? snapped(t) : t);
}

/* ---------------- toasts and busy ---------------- */
interface Action {
  label: string;
  run: () => void;
}

let toastTimer = 0;
/** The message in the box is the one of sayUnreadable. */
let saysUnreadable = false;
/** A short message over the traces. With an action it stays until the action or Dismiss is pressed. */
function showToast(msg: string, action?: Action) {
  const el = $('busy');
  el.textContent = msg;
  el.hidden = false;
  el.classList.toggle('with-action', !!action);
  saysUnreadable = false;
  clearTimeout(toastTimer);
  if (action) {
    el.append(actionButton(action, () => (el.hidden = true)), actionButton({ label: 'Dismiss', run: () => {} }, () => (el.hidden = true)));
  } else {
    toastTimer = window.setTimeout(() => (el.hidden = true), 5000);
  }
}

const isUnreadable = (e: unknown) => (e as { code?: string }).code === 'UNREADABLE';

/** The chart stays empty, so the reason stays too, until a page can be drawn again or another file is opened. */
function sayUnreadable(e: unknown) {
  if (!isUnreadable(e)) return false;
  if (opening > 0) return true;
  showToast(`${S.info!.fileName}: ${(e as Error).message} Open it again to go on.`, { label: 'Open', run: () => $('file-input').click() });
  saysUnreadable = true;
  return true;
}

function hideUnreadable() {
  if (saysUnreadable) $('busy').hidden = true;
  saysUnreadable = false;
}

function actionButton(a: Action, close: () => void) {
  const b = document.createElement('button');
  b.type = 'button';
  b.className = 'btn';
  b.textContent = a.label;
  b.addEventListener('click', () => {
    close();
    a.run();
  });
  return b;
}

function setBusy(on: boolean) {
  const el = $('busy');
  if (on) {
    saysUnreadable = false;
    el.textContent = 'Reading';
    el.classList.remove('with-action');
    el.hidden = false;
  } else if (el.textContent === 'Reading') {
    el.hidden = true;
  }
  document.body.setAttribute('aria-busy', String(on));
}

function showError(msg: string | null, action?: Action) {
  const el = $('start-error');
  el.hidden = !msg;
  el.textContent = msg ?? '';
  if (msg && action) el.append(' ', actionButton(action, () => showError(null)));
}

/* ---------------- menu ---------------- */
const samplesBtn = $('samples-btn');
const menuList = document.querySelector<HTMLElement>('#samples-menu .menu-list')!;
function placeMenu() {
  if (menuList.hidden) return;
  menuList.style.left = '';
  const rect = menuList.getBoundingClientRect();
  const margin = 12;
  let wantedLeft = rect.left;
  const right = (document.documentElement?.clientWidth || window.innerWidth) - margin;
  if (rect.right > right) wantedLeft -= rect.right - right;
  if (wantedLeft < margin) wantedLeft = margin;
  const shift = wantedLeft - rect.left;
  if (Math.abs(shift) > 0.5) menuList.style.left = `${shift}px`;
}

function closeMenu() {
  menuList.hidden = true;
  menuList.style.left = '';
  samplesBtn.setAttribute('aria-expanded', 'false');
}
samplesBtn.addEventListener('click', () => {
  const open = menuList.hidden;
  menuList.hidden = !open;
  samplesBtn.setAttribute('aria-expanded', String(open));
  if (open) {
    placeMenu();
    menuList.querySelector<HTMLButtonElement>('button')?.focus();
  }
});
document.addEventListener('click', (e) => {
  if (!(e.target as HTMLElement).closest('#samples-menu')) closeMenu();
});
menuList.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    closeMenu();
    samplesBtn.focus();
  } else if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key)) {
    e.preventDefault();
    const items = [...menuList.querySelectorAll<HTMLButtonElement>('button')];
    const current = items.indexOf(document.activeElement as HTMLButtonElement);
    const next = e.key === 'Home' ? 0 : e.key === 'End' ? items.length - 1
      : (current + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length;
    items[next]?.focus();
  }
});
document.querySelectorAll<HTMLButtonElement>('[data-sample]').forEach((b) => b.addEventListener('click', () => openSample(b.dataset.sample!)));

/* ---------------- window scale ---------------- */
function speedOfChoice(value: string) {
  if (!value.startsWith('mm')) return null;
  const speed = Number(value.slice(2));
  return Number.isFinite(speed) && speed > 0 ? speed : null;
}

/** Reads the window menu. A speed choice intentionally is not capped to a short recording: capping it would change the speed. */
function useWindowChoice(preserveCenter = true) {
  const value = $<HTMLSelectElement>('span').value;
  selectedWindow = value;
  const center = S.start + S.span / 2;
  const speed = speedOfChoice(value);
  S.speed = speed;
  if (speed) {
    const next = speedWindowSeconds(tracesWrap.clientWidth, pxmmNow(), speed);
    if (Number.isFinite(next)) S.span = next;
  } else {
    S.span = Math.min(Number(value), S.info?.duration ?? 600);
  }
  if (preserveCenter) S.start = clampStart(center - S.span / 2);
}

/** Width changes alter the seconds shown at a fixed paper speed, never the speed itself. */
function updateSpeedWindow() {
  if (!S.speed) return false;
  const next = speedWindowSeconds(tracesWrap.clientWidth, pxmmNow(), S.speed);
  if (!Number.isFinite(next) || Math.abs(next - S.span) < 1e-9) return false;
  const center = S.start + S.span / 2;
  S.span = next;
  S.start = clampStart(center - next / 2);
  S.rescale = true;
  return true;
}

function refreshMeasuredScale() {
  updateResolutionPoll();
  if (updateSpeedWindow()) requestWindow();
  draw();
}

let resolutionQuery: MediaQueryList | null = null;
let resolutionTimer: number | null = null;
let watchedDpr = dprNow();
function measurementResolutionChanged() {
  if (dprNow() === watchedDpr) return;
  watchedDpr = dprNow();
  refreshMeasuredScale();
  watchMeasurementResolution();
}
function measurementResolutionPoll() {
  if (dprNow() !== watchedDpr) measurementResolutionChanged();
}
function updateResolutionPoll() {
  const active = S.mmMeasurement && !document.hidden;
  if (active && resolutionTimer === null) resolutionTimer = window.setInterval(measurementResolutionPoll, 200);
  if (!active && resolutionTimer !== null) {
    window.clearInterval(resolutionTimer);
    resolutionTimer = null;
  }
}
document.addEventListener('visibilitychange', () => {
  updateResolutionPoll();
  if (!document.hidden) measurementResolutionPoll();
});
function watchMeasurementResolution() {
  resolutionQuery?.removeEventListener?.('change', measurementResolutionChanged);
  resolutionQuery?.removeListener?.(measurementResolutionChanged);
  resolutionQuery = window.matchMedia(`(resolution: ${dprNow()}dppx)`);
  if (typeof resolutionQuery.addEventListener === 'function') resolutionQuery.addEventListener('change', measurementResolutionChanged);
  else resolutionQuery.addListener?.(measurementResolutionChanged);
}
watchMeasurementResolution();
updateResolutionPoll();

/* ---------------- controls ---------------- */
$('controls').addEventListener('submit', (e) => e.preventDefault());
for (const id of ['open-files', 'choose-files']) {
  $(id).addEventListener('click', () => $('file-input').click());
}
$('file-input').addEventListener('change', (e) => {
  const input = e.target as HTMLInputElement;
  openFiles([...(input.files ?? [])]);
  input.value = '';
});
for (const id of ['hp', 'lp', 'notch'])
  $(id).addEventListener('change', () => {
    S.filtersTouched = true;
    applyFilters();
  });
$('montage').addEventListener('change', applyMontage);
$('channels-open').addEventListener('click', openChannelPicker);
$('channels-dialog').addEventListener('close', () => {
  $('channels-open').setAttribute('aria-expanded', 'false');
  if (S.info) $('channels-open').focus({ preventScroll: true });
});
$('channels-filter').addEventListener('input', renderChannelChoices);
$('channels-all').addEventListener('click', () => setListedChannels(true));
$('channels-none').addEventListener('click', () => setListedChannels(false));
$('channels-close').addEventListener('click', () => $<HTMLDialogElement>('channels-dialog').close());
$<HTMLDialogElement>('channels-dialog').addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && e.target instanceof HTMLInputElement) e.preventDefault();
});
$('span').addEventListener('change', () => {
  useWindowChoice();
  S.rescale = true;
  requestWindow();
  drawChart();
  updateScaleLine();
});
$('grid').addEventListener('change', () => {
  S.grid = Number($<HTMLSelectElement>('grid').value);
  draw();
});
const setGain = (g: number) => {
  S.gain = Math.min(64, Math.max(1 / 16, g));
  draw();
};
$('gain-up').addEventListener('click', () => setGain(S.gain * 1.5));
$('gain-down').addEventListener('click', () => setGain(S.gain / 1.5));
$('sensitivity').addEventListener('change', () => {
  const value = $<HTMLSelectElement>('sensitivity').value;
  S.sensitivity = value ? Number(value) : null;
  if (S.sensitivity) S.gain = 1;
  // Returning to Fit is an explicit refit of the window already drawn; choosing a fixed scale needs no new read.
  if (!S.sensitivity && S.win) autoscale(S.win);
  draw();
});
$('reset-rows').addEventListener('click', resetChannelGains);

const measureDialog = $<HTMLDialogElement>('measure-dialog');
function openMeasureDialog() {
  const input = $<HTMLInputElement>('measure-mm');
  input.value = S.mmMeasurement ? String(Number(S.mmMeasurement.mm.toPrecision(6))) : '';
  $('measure-error').hidden = true;
  measureDialog.showModal();
  input.focus();
  input.select();
}

$('measure-open').addEventListener('click', openMeasureDialog);
$('measure-cancel').addEventListener('click', () => measureDialog.close());
$('measure-clear').addEventListener('click', () => {
  S.mmMeasurement = null;
  try {
    localStorage.removeItem(MEASUREMENT_KEY);
  } catch {
    // Nominal scale still works when storage is refused.
  }
  measureDialog.close();
  refreshMeasuredScale();
});
$('measure-form').addEventListener('submit', (e) => {
  e.preventDefault();
  const input = $<HTMLInputElement>('measure-mm');
  const mm = parseMeasurementLength(input.value);
  const error = $('measure-error');
  if (!Number.isFinite(mm) || mm < 1 || mm > 500) {
    error.textContent = 'Type the measured length in millimetres.';
    error.hidden = false;
    return;
  }
  const cssPx = $('measure-line').getBoundingClientRect().width;
  if (!(cssPx > 0)) {
    error.textContent = 'The line could not be measured by the browser.';
    error.hidden = false;
    return;
  }
  const measurement = { cssPx, mm, dpr: dprNow() };
  try {
    localStorage.setItem(MEASUREMENT_KEY, JSON.stringify(measurement));
  } catch {
    error.textContent = 'The measurement could not be kept in this browser.';
    error.hidden = false;
    return;
  }
  S.mmMeasurement = measurement;
  measureDialog.close();
  refreshMeasuredScale();
});
$('prev').addEventListener('click', () => page(-1));
$('next').addEventListener('click', () => page(1));
for (const key of ['a', 'b'] as const) {
  for (const part of ['start', 'end'] as const) {
    const input = zoneInput(key, part);
    input.addEventListener('input', () => updateZone(key));
    input.addEventListener('keydown', (e) => {
      if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return;
      e.preventDefault();
      stepZone(input, e.key === 'ArrowUp');
    });
  }
}
$('power-channels').addEventListener('change', () => {
  if (S.powerStatus === 'Choose at least one channel.' && selectedPowerChannels().length) S.powerStatus = '';
  invalidatePower();
  updatePowerEmpty();
  renderPower();
});
$('power-run').addEventListener('click', () => void runPower());
$('power-cancel').addEventListener('click', stopPower);
$('spec-channel').addEventListener('change', loadSpectrogram);
$('save-figure').addEventListener('click', () => void saveFigure());
$('ann-stages').addEventListener('change', (e) => {
  S.showStageMarks = (e.target as HTMLInputElement).checked;
  renderAnnotations();
  draw();
});
$('ann-triggers').addEventListener('change', (e) => {
  S.showTriggers = (e.target as HTMLInputElement).checked;
  renderAnnotations();
  draw();
});
$('ann-prev').addEventListener('click', () => turnAnnotationPage(-1));
$('ann-next').addEventListener('click', () => turnAnnotationPage(1));
$('settings-toggle').addEventListener('click', () => {
  const c = $('controls');
  const open = !c.classList.contains('open');
  c.classList.toggle('open', open);
  $('settings-toggle').setAttribute('aria-expanded', String(open));
  updateSettingsChannelCount();
  requestAnimationFrame(onResize);
});

function setPanel(open: boolean) {
  viewer.classList.toggle('panel-hidden', !open);
  $('panel-open').setAttribute('aria-pressed', String(open));
  requestAnimationFrame(onResize);
}
$('panel-close').addEventListener('click', () => setPanel(false));
$('panel-open').addEventListener('click', () => setPanel(viewer.classList.contains('panel-hidden')));
if (window.matchMedia('(max-width: 760px)').matches) setPanel(false);

for (const [tab, pane] of [['tab-ann', 'pane-ann'], ['tab-power', 'pane-power'], ['tab-file', 'pane-file']] as const) {
  $(tab).addEventListener('click', () => {
    for (const [t2, p2] of [['tab-ann', 'pane-ann'], ['tab-power', 'pane-power'], ['tab-file', 'pane-file']]) {
      $(t2).setAttribute('aria-selected', String(t2 === tab));
      $(p2).hidden = p2 !== pane;
    }
  });
}

/* ---------------- pointer and keys on the traces ---------------- */
let drag: { pointerId: number; x: number; start: number } | null = null;
let depthDrag: { pointerId: number; offset: number } | null = null;
tracesWrap.addEventListener('pointerdown', (e) => {
  if (drag || depthDrag || !S.info || e.button !== 0) return;
  drag = { pointerId: e.pointerId, x: e.clientX, start: S.start };
  tracesWrap.setPointerCapture(e.pointerId);
  tracesWrap.classList.add('dragging');
});
tracesWrap.addEventListener('pointermove', (e) => {
  if (drag && drag.pointerId !== e.pointerId) return;
  const r = tracesWrap.getBoundingClientRect();
  S.cursorX = e.clientX - r.left;
  if (drag) {
    const dt = ((drag.x - e.clientX) / r.width) * S.span;
    S.start = clampStart(drag.start + dt);
    requestWindow();
    drawChart();
  }
  draw();
});
function endDrag(e: PointerEvent) {
  if (drag?.pointerId !== e.pointerId) return;
  drag = null;
  tracesWrap.classList.remove('dragging');
}
tracesWrap.addEventListener('pointerup', endDrag);
tracesWrap.addEventListener('pointercancel', endDrag);
tracesWrap.addEventListener('lostpointercapture', endDrag);
tracesWrap.addEventListener('pointerleave', () => {
  if (drag) return;
  S.cursorX = null;
  draw();
});
tracesWrap.addEventListener(
  'wheel',
  (e) => {
    if (!S.info) return;
    const horizontal = Math.abs(e.deltaX) > Math.abs(e.deltaY) || e.shiftKey;
    const canScrollRows = tracesWrap.scrollHeight > tracesWrap.clientHeight + 1;
    const root = document.documentElement;
    const canScrollPage = root.scrollHeight > root.clientHeight + 1;
    if (!horizontal && (canScrollRows || canScrollPage)) return;
    e.preventDefault();
    const d = horizontal ? e.deltaX || e.deltaY : e.deltaY;
    goTo(S.start + (d / tracesWrap.clientWidth) * S.span);
  },
  { passive: false },
);
tracesWrap.addEventListener('scroll', () => {
  // A resize can clamp scrollTop before layout() runs. That clamp is not where the person left the list.
  if (!lastRowViewportH || tracesWrap.clientHeight === lastRowViewportH) lastTraceScroll = tracesWrap.scrollTop;
  rowScrollActiveUntil = performance.now() + 250;
  followRowScroll(tracesWrap, labels);
});
labels.addEventListener('scroll', () => {
  rowScrollActiveUntil = performance.now() + 250;
  followRowScroll(labels, tracesWrap);
});

document.addEventListener('keydown', (e) => {
  if (!S.info || e.ctrlKey || e.metaKey || e.altKey) return;
  const t = e.target as HTMLElement;
  if (t.matches('input, select, textarea') || t.closest('[role="menu"]') || t.closest('dialog[open]')) return;
  const step = e.shiftKey ? 0.2 : 1;
  if (e.key === 'ArrowRight' || e.key === 'PageDown') {
    page(1, step);
    e.preventDefault();
  } else if (e.key === 'ArrowLeft' || e.key === 'PageUp') {
    page(-1, step);
    e.preventDefault();
  } else if (e.key === 'Home') {
    goTo(0);
  } else if (e.key === 'End') {
    goTo(S.info.duration);
  // Printable-character keys act only when the view they change has focus (WCAG 2.1.4): the
  // pointer gain buttons work everywhere, so a focused button or field is never surprised.
  } else if ((e.key === '+' || e.key === '=') && t.closest('#traces-wrap')) {
    setGain(S.gain * 1.5);
  } else if ((e.key === '-' || e.key === '_') && t.closest('#traces-wrap')) {
    setGain(S.gain / 1.5);
  }
});

/* ---------------- the depth profile is the navigator ---------------- */
function depthToTime(clientX: number) {
  const r = depthCanvas.getBoundingClientRect();
  return ((clientX - r.left) / r.width) * (S.info?.duration ?? 0);
}
depthCanvas.addEventListener('pointerdown', (e) => {
  if (drag || depthDrag || !S.info) return;
  const t = depthToTime(e.clientX);
  const inside = t >= S.start && t <= S.start + S.span;
  depthDrag = { pointerId: e.pointerId, offset: inside ? t - S.start : S.span / 2 };
  depthCanvas.setPointerCapture(e.pointerId);
  goTo(snapped(t - depthDrag.offset));
});
depthCanvas.addEventListener('pointermove', (e) => {
  if (depthDrag?.pointerId === e.pointerId) goTo(snapped(depthToTime(e.clientX) - depthDrag.offset));
});
function endDepthDrag(e: PointerEvent) {
  if (depthDrag?.pointerId === e.pointerId) depthDrag = null;
}
depthCanvas.addEventListener('pointerup', endDepthDrag);
depthCanvas.addEventListener('pointercancel', endDepthDrag);
depthCanvas.addEventListener('lostpointercapture', endDepthDrag);
depthCanvas.addEventListener('keydown', (e) => {
  if (!S.info) return;
  const big = S.info.duration / 20;
  if (e.key === 'ArrowRight' || e.key === 'ArrowUp') goTo(S.start + S.span);
  else if (e.key === 'ArrowLeft' || e.key === 'ArrowDown') goTo(S.start - S.span);
  else if (e.key === 'PageDown') goTo(S.start + big);
  else if (e.key === 'PageUp') goTo(S.start - big);
  else return;
  e.preventDefault();
  e.stopPropagation();
});

/* ---------------- drag and drop ---------------- */
let dragDepth = 0;
window.addEventListener('dragenter', (e) => {
  if (!e.dataTransfer?.types.includes('Files')) return;
  dragDepth++;
  $('drop').hidden = false;
});
window.addEventListener('dragleave', () => {
  dragDepth = Math.max(0, dragDepth - 1);
  if (dragDepth === 0) $('drop').hidden = true;
});
window.addEventListener('dragover', (e) => e.preventDefault());
window.addEventListener('drop', (e) => {
  e.preventDefault();
  dragDepth = 0;
  $('drop').hidden = true;
  openFiles([...(e.dataTransfer?.files ?? [])]);
});

/* ---------------- resize ---------------- */
let lastWidth = 0;
const barEl = document.querySelector<HTMLElement>('.bar')!;
const rootFontSize = () => {
  const size = typeof getComputedStyle === 'function' ? Number.parseFloat(getComputedStyle(document.documentElement).fontSize) : 16;
  return Number.isFinite(size) && size > 0 ? size : 16;
};
let lastRootFontSize = rootFontSize();
function updateControlWrap() {
  barEl.classList.remove('text-crowded');
  const controls = $('controls');
  const crowded = controls.scrollWidth > controls.clientWidth + 1 || barEl.scrollWidth > barEl.clientWidth + 1;
  barEl.classList.toggle('text-crowded', crowded);
  placeMenu();
  const size = rootFontSize();
  const fontChanged = Math.abs(size - lastRootFontSize) > 0.01;
  lastRootFontSize = size;
  if (fontChanged) requestAnimationFrame(onResize);
}
if ('ResizeObserver' in window) {
  const controlSizes = new ResizeObserver(updateControlWrap);
  for (const el of document.querySelectorAll('.controls .field, .bar-file, .bar-proof')) controlSizes.observe(el);
}
if ('MutationObserver' in window) new MutationObserver(() => requestAnimationFrame(onResize)).observe(document.documentElement, { attributes: true, attributeFilter: ['style', 'class'] });
updateControlWrap();
function onResize() {
  if (!S.info) return;
  updateControlWrap();
  const speedMoved = updateSpeedWindow();
  layout();
  renderAxes();
  const w = tracesWrap.clientWidth;
  if (speedMoved || Math.abs(w - lastWidth) > 8) {
    lastWidth = w;
    requestWindow();
  }
}
new ResizeObserver(() => requestAnimationFrame(onResize)).observe(document.body);
document.fonts?.ready.then(() => {
  P = readPalette();
  if (S.info) draw();
});

// Test hook: lets the browser test read the view state without scraping pixels.
(window as unknown as { __leadline: unknown }).__leadline = {
  state: S,
  eeg,
  draw,
  whenIdle,
  openSample,
  goTo,
  makeFigure: currentFigure,
  traceScene: currentTraceScene,
  visibleRows: () => [...visibleChannelRows],
  layout,
  placeChannelOpener,
  pendingAverage: () => pendingAverageChannels !== null,
  appliedMontage: () => appliedMontageId,
  traceMetrics: () => ({ rowH, rows: visibleChannelRows.length, scroll: tracesWrap.scrollTop, canvasHeight: tracesCanvas.getBoundingClientRect().height, traceWidth: tracesWrap.clientWidth, traceHeight: tracesWrap.clientHeight, chartHeadHeight: document.querySelector('.chart-head')?.getBoundingClientRect().height ?? 0 }),
  channelOpener: () => ({ mode: channelOpenerMode, place: channelOpenerPlace, fits: channelOpenerFits, width: $<HTMLButtonElement>('channels-open').getBoundingClientRect().width, text: $('channels-count').textContent ?? '', title: $<HTMLButtonElement>('channels-open').title, last: channelOpenerLast }),
  get ready() {
    return !!S.win && served === wanted && !inflight && opening === 0;
  },
};
