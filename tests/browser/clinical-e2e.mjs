/**
 * Browser measurements for fixed clinical sensitivity and paper speed.
 * The sine is synthetic and its deflection is measured in the pixels really drawn.
 */
import { chromium } from 'playwright-core';
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const out = process.argv[2] ?? '.scratch/clinical-e2e';
mkdirSync(out, { recursive: true });
const results = [];
function check(name, ok, details = '') {
  results.push({ name, ok, details });
  console.log(`${ok ? 'ok' : 'FAIL'} ${name}${details ? ` - ${details}` : ''}`);
}
function closeEnough(name, actual, expected, tolerance, unit = 'CSS px') {
  const diff = Math.abs(actual - expected);
  check(name, diff <= tolerance, `${actual.toFixed(3)} ${unit}, expected ${expected.toFixed(3)}, diff ${diff.toFixed(3)}, allowed ${tolerance.toFixed(3)}`);
}

const server = spawn('npx', ['vite', 'preview', '--host', '127.0.0.1', '--port', '5185'], { stdio: 'ignore' });
async function waitReady() {
  for (let i = 0; i < 80; i++) {
    try {
      const r = await fetch('http://127.0.0.1:5185/');
      if (r.ok) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('vite preview did not start');
}
await waitReady();
const browser = await chromium.launch({ channel: 'chrome', headless: true });
async function newPage(viewport, scale = 1, colorScheme = 'light') {
  const context = await browser.newContext({ viewport, deviceScaleFactor: scale, colorScheme });
  const page = await context.newPage();
  page.on('pageerror', (e) => console.error('pageerror', e));
  page.on('console', (m) => {
    if (m.type() === 'error') console.error('console', m.text());
  });
  await page.goto('http://127.0.0.1:5185/');
  return page;
}

const CSS_PX_PER_MM = 96 / 25.4;
const SENSITIVITIES = [3, 5, 7, 10, 15, 20, 30, 50];
const SPEEDS = [10, 15, 30, 60];
const RATE = 128;
const FREQ = 4;

function ascii(text, width) {
  const b = Buffer.alloc(width, 0x20);
  b.write(String(text), 0, Math.min(width, Buffer.byteLength(String(text))), 'ascii');
  return b;
}
function numtext(x) {
  return Number.isInteger(x) ? String(x) : String(Number(x.toFixed(6)));
}
function clinicalEdf(channels, seconds = 80) {
  const ns = channels.length;
  const fixed = [
    ascii('0', 8), ascii('leadline clinical scale test', 80), ascii('synthetic', 80), ascii('01.01.20', 8), ascii('00.00.00', 8),
    ascii(String(256 + ns * 256), 8), ascii('', 44), ascii(String(seconds), 8), ascii('1', 8), ascii(String(ns), 4),
  ];
  const parts = [];
  parts.push(Buffer.concat(channels.map((c) => ascii(c.label, 16))));
  parts.push(Buffer.concat(channels.map(() => ascii('', 80))));
  parts.push(Buffer.concat(channels.map((c) => ascii(c.unit ?? 'uV', 8))));
  parts.push(Buffer.concat(channels.map((c) => ascii(numtext(-(c.max ?? 200)), 8))));
  parts.push(Buffer.concat(channels.map((c) => ascii(numtext(c.max ?? 200), 8))));
  parts.push(Buffer.concat(channels.map(() => ascii('-32768', 8))));
  parts.push(Buffer.concat(channels.map(() => ascii('32767', 8))));
  parts.push(Buffer.concat(channels.map(() => ascii('', 80))));
  parts.push(Buffer.concat(channels.map((c) => ascii(String(c.rate ?? RATE), 8))));
  parts.push(Buffer.concat(channels.map(() => ascii('', 32))));
  const header = Buffer.concat([...fixed, ...parts]);
  const data = Buffer.alloc(seconds * channels.reduce((n, c) => n + (c.rate ?? RATE), 0) * 2);
  let pos = 0;
  for (let rec = 0; rec < seconds; rec++) {
    for (const ch of channels) {
      const rate = ch.rate ?? RATE;
      for (let i = 0; i < rate; i++) {
        const t = rec + i / rate;
        const wave = Math.sin(2 * Math.PI * (ch.freq ?? FREQ) * t + (ch.phase ?? 0)) * (ch.amp ?? 0.75);
        const digital = wave >= 0 ? Math.round(wave * 32767) : Math.round(wave * 32768);
        data.writeInt16LE(Math.max(-32768, Math.min(32767, digital)), pos);
        pos += 2;
      }
    }
  }
  return Buffer.concat([header, data]);
}
const singleEdf = clinicalEdf([{ label: 'EEG C3-REF', unit: 'uV', max: 200, amp: 0.75 }]);
const mixedEdf = clinicalEdf([
  { label: 'EEG C3-REF', unit: 'uV', max: 200, amp: 0.25 },
  { label: 'EEG C4-REF', unit: 'uV', max: 200, amp: 0.25, phase: 0.4 },
  { label: 'EEG EKG1-REF', unit: 'mV', max: 0.2, amp: 0.25, phase: 0.8 },
  { label: 'ECG1', unit: 'mV', max: 0.2, amp: 0.25, phase: 1.0 },
  { label: 'EMG chin', unit: 'uV', max: 200, amp: 0.25, phase: 1.2 },
  { label: 'Temp rectal', unit: 'DegC', rate: 8, freq: 0.25, max: 40, amp: 0.5 },
  { label: 'Event marker', unit: '', rate: 8, freq: 0.25, max: 10, amp: 0.4, phase: 0.3 },
  { label: 'Pulse ECG', unit: 'mV', max: 0.2, amp: 0.25, phase: 1.4 },
  { label: 'POL ECG', unit: 'mV', max: 0.2, amp: 0.25, phase: 1.6 },
]);
const montageEdf = clinicalEdf(['FP1', 'F7', 'T3', 'T5', 'O1'].map((electrode, i) => ({
  label: `EEG ${electrode}-REF`, unit: 'uV', max: 200, amp: 0.25, phase: i * 0.45,
})));

async function settle(page) {
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
}
async function ready(page) {
  await page.waitForFunction(() => window.__leadline?.ready, null, { timeout: 10000 });
  await settle(page);
}
async function controlsVisible(page) {
  if ((await page.locator('#sensitivity').count()) === 0) throw new Error('fixed sensitivity control is missing');
  if ((await page.locator('#span option[value="mm30"]').count()) === 0) throw new Error('fixed paper speed choices are missing');
  if (!(await page.locator('#hp').isVisible())) await page.click('#settings-toggle');
}
async function openFile(page, buffer) {
  await page.setInputFiles('#file-input', { name: 'clinical-scale.edf', mimeType: 'application/octet-stream', buffer });
  await ready(page);
}
async function openSynthetic(page, buffer = singleEdf) {
  await openFile(page, buffer);
  await controlsVisible(page);
  await page.selectOption('#lp', '0');
  await ready(page);
  await page.selectOption('#hp', '0');
  await ready(page);
}

/** Measure the vertical extent of dark trace ink in one row, in CSS pixels. */
async function measureRow(page, row = 0, figure = false) {
  return page.evaluate(({ row, figure }) => {
    const api = window.__leadline;
    const wrap = document.getElementById('traces-wrap');
    const labels = document.getElementById('labels');
    const rows = api.state.win?.channels.length ?? 1;
    const traceW = wrap.clientWidth;
    const labelsW = labels.getBoundingClientRect().width;
    const canvas = figure ? api.makeFigure() : document.getElementById('traces');
    const cssW = figure ? labelsW + traceW : traceW;
    const scale = canvas.width / cssW;
    // The drawing floors the available row height. Measuring with the unfloored wrap height drifts into the next row.
    // Read it from the page canvas even for a saved figure, whose canvas also holds the strips below the rows.
    const pageCanvas = document.getElementById('traces');
    const rowH = pageCanvas.height / (rows * (pageCanvas.width / traceW));
    const x0 = figure ? labelsW : 0;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    const xStart = Math.max(0, Math.floor((x0 + 1) * scale));
    const xEnd = Math.min(canvas.width, Math.ceil((x0 + traceW - 1) * scale));
    const yStart = Math.max(0, Math.floor(row * rowH * scale));
    const yEnd = Math.min(canvas.height, Math.ceil((row + 1) * rowH * scale));
    const img = ctx.getImageData(xStart, yStart, Math.max(1, xEnd - xStart), Math.max(1, yEnd - yStart));
    let minY = Infinity;
    let maxY = -Infinity;
    let minX = Infinity;
    let maxX = -Infinity;
    let pixels = 0;
    for (let y = 0; y < img.height; y++) {
      for (let x = 0; x < img.width; x++) {
        const p = (y * img.width + x) * 4;
        const r = img.data[p];
        const g = img.data[p + 1];
        const b = img.data[p + 2];
        if (r < 90 && g < 105 && b < 120) {
          const cssX = (xStart + x + 0.5) / scale - x0;
          const cssY = (yStart + y + 0.5) / scale;
          if (cssX < 0 || cssX > traceW) continue;
          minY = Math.min(minY, cssY);
          maxY = Math.max(maxY, cssY);
          minX = Math.min(minX, cssX);
          maxX = Math.max(maxX, cssX);
          pixels++;
        }
      }
    }
    if (!pixels) return { pixels, amplitude: 0, minY: 0, maxY: 0, center: 0, rowH, scale, width: traceW };
    // The dark ink is centred on the one-CSS-pixel stroke; half its width is anti-aliased beyond the path.
    const amplitude = (maxY - minY - 0.5) / 2;
    return { pixels, amplitude, minY, maxY, center: (minY + maxY) / 2, rowH, scale, minX, maxX, width: traceW };
  }, { row, figure });
}

function expectedAmplitudePx(amplitudeUv, sensitivity) {
  return (amplitudeUv / sensitivity) * CSS_PX_PER_MM;
}
function ampTolerance() {
  return 1.25;
}
async function selectSensitivity(page, sensitivity) {
  await page.selectOption('#sensitivity', String(sensitivity));
  await settle(page);
}
async function measureExpected(page, sensitivity, amplitudeUv, name, row = 0, figure = false) {
  const measured = await measureRow(page, row, figure);
  const expected = expectedAmplitudePx(amplitudeUv, sensitivity);
  closeEnough(name, measured.amplitude, expected, ampTolerance());
  return measured;
}

async function closeSettings(page) {
  const toggle = page.locator('#settings-toggle');
  if ((await toggle.isVisible()) && (await toggle.getAttribute('aria-expanded')) === 'true') await toggle.click();
  await settle(page);
}

async function holdWindows(page) {
  await page.evaluate(() => {
    const api = window.__leadline;
    const original = api.eeg.readWindow;
    window.__heldReads = [];
    api.eeg.readWindow = (req) => new Promise((resolve, reject) => {
      window.__heldReads.push({
        req,
        release() {
          original(req).then(resolve, reject);
        },
      });
    });
  });
}
async function waitHeldWindows(page, count) {
  await page.waitForFunction((n) => window.__heldReads?.length >= n, count, { timeout: 5000 });
}
async function releaseHeldWindow(page, index) {
  await page.evaluate((i) => window.__heldReads[i].release(), index);
}
async function releaseLastHeldWindow(page) {
  const index = await page.evaluate(() => window.__heldReads.length - 1);
  await releaseHeldWindow(page, index);
  await ready(page);
}
async function saveHalfMeasurement(page) {
  await page.click('#measure-open');
  const line = await page.locator('#measure-line').boundingBox();
  const measuredMm = line.width / (2 * CSS_PX_PER_MM);
  await page.fill('#measure-mm', `${measuredMm.toFixed(2).replace('.', ',')} mm`);
  await page.click('#measure-save');
}
async function setPageZoom(page, factor) {
  try {
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('Emulation.setPageScaleFactor', { pageScaleFactor: factor });
  } catch (e) {
    console.log(`zoom emulation note: ${e.message}`);
  }
  await settle(page);
}
async function setDeviceScale(page, factor) {
  try {
    const cdp = await page.context().newCDPSession(page);
    const size = await page.evaluate(() => ({ width: window.innerWidth, height: window.innerHeight }));
    await cdp.send('Emulation.setDeviceMetricsOverride', { ...size, deviceScaleFactor: factor, mobile: false });
  } catch (e) {
    console.log(`device scale emulation note: ${e.message}`);
  }
  await settle(page);
}

async function topbarFit(page) {
  return page.evaluate(() => {
    const rect = (b) => ({ left: b.left, right: b.right, top: b.top, bottom: b.bottom });
    const vis = (el) => {
      if (!el) return false;
      const s = getComputedStyle(el);
      return s.display !== 'none' && s.visibility !== 'hidden' && el.getBoundingClientRect().width > 0 && el.getBoundingClientRect().height > 0;
    };
    const bar = document.querySelector('.bar');
    const controls = [...bar.querySelectorAll('.mark, .bar-file > *, #settings-toggle, #controls > .field')]
      .filter(vis)
      .map((el) => rect(el.getBoundingClientRect()));
    const lines = [];
    let clipped = false;
    for (const p of document.querySelectorAll('.bar-proof p')) {
      const range = document.createRange();
      range.selectNodeContents(p);
      for (const b of range.getClientRects()) lines.push(rect(b));
      clipped ||= p.scrollWidth > p.clientWidth + 1;
    }
    const overlaps = [];
    for (const l of lines) {
      for (const c of controls) {
        const x = Math.min(l.right, c.right) - Math.max(l.left, c.left);
        const y = Math.min(l.bottom, c.bottom) - Math.max(l.top, c.top);
        if (x > 0.5 && y > 0.5) overlaps.push({ x: Math.round(x * 10) / 10, y: Math.round(y * 10) / 10 });
      }
    }
    const hits = [...bar.querySelectorAll('button, select')].filter(vis).map((el) => {
      const b = el.getBoundingClientRect();
      const at = document.elementFromPoint((b.left + b.right) / 2, (b.top + b.bottom) / 2);
      return !!at && (at === el || el.contains(at));
    });
    const sensitivity = document.getElementById('sensitivity');
    const sensitivityStyle = getComputedStyle(sensitivity);
    const probe = document.createElement('span');
    probe.style.position = 'absolute';
    probe.style.visibility = 'hidden';
    probe.style.whiteSpace = 'nowrap';
    probe.style.fontFamily = sensitivityStyle.fontFamily;
    probe.style.fontSize = sensitivityStyle.fontSize;
    probe.style.fontStyle = sensitivityStyle.fontStyle;
    probe.style.fontWeight = sensitivityStyle.fontWeight;
    probe.style.letterSpacing = sensitivityStyle.letterSpacing;
    probe.textContent = '50 µV/mm';
    document.body.append(probe);
    const longestTextWidth = probe.getBoundingClientRect().width;
    probe.remove();
    // The longest choice needs the text, its left padding, the 14 px chevron 6 px from the edge, and 12 px of clear room before it.
    const selectTextNeed = longestTextWidth + (parseFloat(sensitivityStyle.paddingLeft) || 0) + 14 + 6 + 12;
    const controlsEl = document.getElementById('controls');
    return {
      overflow: document.documentElement.scrollWidth - window.innerWidth,
      overlapCount: overlaps.length,
      firstOverlap: overlaps[0] ?? null,
      hitsOk: hits.every(Boolean),
      clipped,
      inlineSettings: getComputedStyle(controlsEl).display !== 'none',
      toggleVisible: vis(document.getElementById('settings-toggle')),
      selectVisible: vis(sensitivity),
      selectExtraWidth: sensitivity.scrollWidth - sensitivity.clientWidth,
      selectTextShortfall: selectTextNeed - sensitivity.clientWidth,
      longestTextWidth,
      proofText: document.querySelector('.bar-proof p')?.innerText ?? '',
    };
  });
}

// With Fit and a duration window the chart strip has no clinical furniture. One fixed choice adds at most one phone row.
{
  const page = await newPage({ width: 390, height: 844 }, 2);
  await openSynthetic(page);
  await closeSettings(page);
  const rowsOfHead = () => page.evaluate(() => {
    const vis = (el) => {
      const s = getComputedStyle(el);
      return s.display !== 'none' && el.getBoundingClientRect().height > 0;
    };
    return [...new Set([...document.querySelector('.chart-head').children].filter(vis).map((el) => Math.round(el.getBoundingClientRect().top)))].length;
  });
  const restRows = await rowsOfHead();
  const rest = await page.evaluate(() => {
    const box = document.getElementById('scale-box');
    return {
      boxPresent: !!box,
      boxHidden: !!box?.hidden,
      boxDisplay: box ? getComputedStyle(box).display : 'missing',
      measureVisible: document.getElementById('measure-open').getBoundingClientRect().width > 0,
      line: document.getElementById('scale-line').textContent,
      overflow: document.documentElement.scrollWidth - window.innerWidth,
    };
  });
  check('phone at Fit and a duration window: no clinical readout or measure row is shown', rest.boxPresent && rest.boxHidden && rest.boxDisplay === 'none' && !rest.measureVisible && rest.line === '' && rest.overflow <= 0, JSON.stringify(rest));
  await page.screenshot({ path: join(out, 'clinical-phone-fit.png'), fullPage: true });

  await page.click('#settings-toggle');
  await selectSensitivity(page, 10);
  await page.selectOption('#span', 'mm30');
  await ready(page);
  await closeSettings(page);
  const activeRows = await rowsOfHead();
  const active = await page.evaluate(() => {
    const boxEl = document.getElementById('scale-box');
    const box = boxEl?.getBoundingClientRect();
    const line = document.getElementById('scale-line').getBoundingClientRect();
    const measure = document.getElementById('measure-open').getBoundingClientRect();
    return {
      boxVisible: !!boxEl && !boxEl.hidden,
      boxHeight: box?.height ?? 0,
      sameBand: !!box && Math.abs(line.top - measure.top) < 8,
      text: document.getElementById('scale-line').textContent,
      overflow: document.documentElement.scrollWidth - window.innerWidth,
    };
  });
  check(
    'phone with 10 uV/mm and 30 mm/s: the clinical readout adds exactly one row',
    active.boxVisible && activeRows === restRows + 1 && active.boxHeight <= 48 && active.sameBand && active.text.includes('10 µV/mm') && active.text.includes('30 mm/s') && active.overflow <= 0,
    JSON.stringify({ ...active, restRows, activeRows }),
  );
  await page.screenshot({ path: join(out, 'clinical-phone-fixed.png'), fullPage: true });
  await page.close();
}

// While a new speed window is still being read, both the page and the saved-picture facts keep naming the old window actually drawn.
{
  const page = await newPage({ width: 1600, height: 900 }, 1);
  await openSynthetic(page);
  await holdWindows(page);
  const stateNow = () => page.evaluate(() => ({
    line: document.getElementById('scale-line').textContent,
    facts: window.__leadline.makeFigure().figureFacts ?? '',
    span: window.__leadline.state.span,
    drawn: window.__leadline.state.win?.duration ?? 0,
    winSpeed: window.__leadline.state.winSpeed,
    speed: window.__leadline.state.speed,
  }));
  await page.selectOption('#span', 'mm30');
  await waitHeldWindows(page, 1);
  await settle(page);
  let now = await stateNow();
  check('in-flight speed change: after choosing 30 mm/s the readout still names the drawn 30 s window', now.line === 'Window 30 s' && !now.facts.includes('mm/s'), JSON.stringify(now));
  await page.selectOption('#span', 'mm15');
  await settle(page);
  now = await stateNow();
  check('in-flight second speed: choosing 15 mm/s does not make the page or picture call the old window 15 mm/s', now.line === 'Window 30 s' && !now.facts.includes('mm/s'), JSON.stringify(now));
  await releaseHeldWindow(page, 0);
  await waitHeldWindows(page, 2);
  await settle(page);
  now = await stateNow();
  check('in-flight second speed: the superseded reply does not rename the drawn window', now.line === 'Window 30 s' && !now.facts.includes('mm/s'), JSON.stringify(now));
  await releaseHeldWindow(page, 1);
  await ready(page);
  now = await stateNow();
  check('in-flight second speed: once drawn, the readout and picture name 15 mm/s', now.line.includes('at 15 mm/s nominal') && now.facts.includes('at 15 mm/s nominal at capture') && now.winSpeed === 15, JSON.stringify(now));

  await page.selectOption('#span', 'mm30');
  await waitHeldWindows(page, 3);
  await settle(page);
  now = await stateNow();
  const beforeResize = now.line;
  await page.setViewportSize({ width: 1100, height: 900 });
  await page.waitForTimeout(160);
  await settle(page);
  now = await stateNow();
  check('in-flight resize: the readout and picture omit speed while the old window is stretched', now.line === beforeResize.split(' at ')[0] && !now.line.includes('mm/s') && !now.facts.includes('mm/s'), JSON.stringify(now));
  await releaseHeldWindow(page, 2);
  await waitHeldWindows(page, 4);
  await releaseHeldWindow(page, 3);
  await ready(page);
  now = await stateNow();
  check('in-flight resize: once the resized window is drawn, the readout and picture name 30 mm/s', now.line.includes('at 30 mm/s nominal') && now.facts.includes('at 30 mm/s nominal at capture') && now.winSpeed === 30 && Math.abs(now.drawn - now.span) < 1e-6, JSON.stringify(now));

  await saveHalfMeasurement(page);
  await waitHeldWindows(page, 5);
  await settle(page);
  now = await stateNow();
  check('in-flight ruler save: the page and picture omit speed while the old window has the other px/mm', !now.line.includes('mm/s') && !now.facts.includes('mm/s'), JSON.stringify(now));
  await releaseLastHeldWindow(page);
  now = await stateNow();
  check('in-flight ruler save: once the measured window is drawn, measured speed returns', now.line.includes('at 30 mm/s measured') && now.facts.includes('at 30 mm/s measured at capture'), JSON.stringify(now));

  const dprBefore = await page.evaluate(() => window.devicePixelRatio);
  await setDeviceScale(page, 1.5);
  const dprAfter = await page.evaluate(() => window.devicePixelRatio);
  check('device scale change: emulation really changes devicePixelRatio', dprAfter !== dprBefore, `${dprBefore} to ${dprAfter}`);
  await waitHeldWindows(page, 6);
  await settle(page);
  now = await stateNow();
  check('in-flight device scale change: the page and picture omit speed while the old window has the other px/mm', !now.line.includes('mm/s') && !now.facts.includes('mm/s'), JSON.stringify(now));
  await releaseLastHeldWindow(page);
  now = await stateNow();
  check('in-flight device scale change: once the nominal window is drawn, nominal speed returns', now.line.includes('at 30 mm/s nominal') && now.facts.includes('at 30 mm/s nominal at capture'), JSON.stringify(now));

  await setDeviceScale(page, 1);
  await waitHeldWindows(page, 7);
  await settle(page);
  now = await stateNow();
  check('in-flight device scale return: the page and picture omit speed until the measured context is drawn again', !now.line.includes('mm/s') && !now.facts.includes('mm/s'), JSON.stringify(now));
  await releaseLastHeldWindow(page);
  now = await stateNow();
  check('in-flight device scale return: measured speed returns with the measured context', now.line.includes('at 30 mm/s measured') && now.facts.includes('at 30 mm/s measured at capture'), JSON.stringify(now));

  await page.click('#measure-open');
  await page.click('#measure-clear');
  await waitHeldWindows(page, 8);
  await settle(page);
  now = await stateNow();
  check('in-flight ruler clear: the page and picture omit speed while the old window has the other px/mm', !now.line.includes('mm/s') && !now.facts.includes('mm/s'), JSON.stringify(now));
  await releaseLastHeldWindow(page);
  now = await stateNow();
  check('in-flight ruler clear: once the nominal window is drawn, nominal speed returns', now.line.includes('at 30 mm/s nominal') && now.facts.includes('at 30 mm/s nominal at capture'), JSON.stringify(now));
  await page.close();
}

// At a fixed speed a short recording fills only its own seconds, never the whole width. The end of a long one still fills its full window.
{
  const page = await newPage({ width: 1100, height: 900 }, 1);
  const shortEdf = clinicalEdf([{ label: 'EEG C3-REF', unit: 'uV', max: 200, amp: 0.75 }], 3);
  await openSynthetic(page, shortEdf);
  await page.selectOption('#span', 'mm15');
  await ready(page);
  const shortGeom = await page.evaluate(() => ({
    width: document.getElementById('traces-wrap').clientWidth,
    recording: window.__leadline.state.info.duration,
    span: window.__leadline.state.span,
    drawn: window.__leadline.state.win?.duration ?? 0,
    line: document.getElementById('scale-line').textContent,
  }));
  const shortRow = await measureRow(page);
  const shortShare = shortRow.maxX / shortRow.width;
  const expectedShare = shortGeom.recording / shortGeom.span;
  check('short recording at 15 mm/s: the requested window is wider than the recording', shortGeom.span > shortGeom.recording && Math.abs(shortGeom.drawn - shortGeom.span) < 1e-6 && shortGeom.line.includes('at 15 mm/s'), JSON.stringify(shortGeom));
  closeEnough('short recording at 15 mm/s: three seconds of ink keep their own width', shortShare, expectedShare, 0.025, 'of the width');
  check('short recording at 15 mm/s: the ink is not stretched across the window', shortShare < 0.6, `share ${shortShare.toFixed(3)}`);
  await page.close();

  const longPage = await newPage({ width: 1100, height: 900 }, 1);
  await openSynthetic(longPage);
  await longPage.selectOption('#span', 'mm15');
  await ready(longPage);
  await longPage.evaluate(() => window.__leadline.goTo(window.__leadline.state.info.duration));
  await ready(longPage);
  const endGeom = await longPage.evaluate(() => ({
    width: document.getElementById('traces-wrap').clientWidth,
    recording: window.__leadline.state.info.duration,
    start: window.__leadline.state.start,
    span: window.__leadline.state.span,
    drawn: window.__leadline.state.win?.duration ?? 0,
  }));
  const endRow = await measureRow(longPage);
  const endShare = endRow.maxX / endRow.width;
  check('end of a long recording at 15 mm/s: the window still ends at the recording end', Math.abs(endGeom.start + endGeom.span - endGeom.recording) < 1e-6 && Math.abs(endGeom.drawn - endGeom.span) < 1e-6, JSON.stringify(endGeom));
  check('end of a long recording at 15 mm/s: a full window still reaches the right edge', endShare > 0.9, `share ${endShare.toFixed(3)}`);
  await longPage.close();
}

// A trace wider than the worker's decimation cap still gets its speed back once the wide window is drawn.
{
  const page = await newPage({ width: 4700, height: 700 }, 1);
  await openSynthetic(page);
  await page.selectOption('#span', 'mm30');
  await ready(page);
  const geom = await page.evaluate(() => ({
    width: document.getElementById('traces-wrap').clientWidth,
    winWidth: window.__leadline.state.winWidth,
    line: document.getElementById('scale-line').textContent,
    facts: window.__leadline.makeFigure().figureFacts ?? '',
  }));
  check('wide trace over 4096 px: the browser width really crosses the decimation cap', geom.width > 4096, JSON.stringify(geom));
  check('wide trace over 4096 px: speed returns after the wide window is drawn', Math.abs(geom.winWidth - geom.width) <= 1 && geom.line.includes('at 30 mm/s nominal') && geom.facts.includes('at 30 mm/s nominal at capture'), JSON.stringify(geom));
  await page.close();
}

// When a replacement read fails and no window is drawn, the readout does not describe the request as a drawn window.
{
  const page = await newPage({ width: 1100, height: 900 }, 1);
  await openSynthetic(page);
  await page.selectOption('#span', 'mm30');
  await ready(page);
  await page.evaluate(() => {
    window.__leadline.eeg.readWindow = () => Promise.reject(new Error('forced read failure'));
  });
  await page.selectOption('#span', 'mm15');
  await page.evaluate(() => window.__leadline.whenIdle());
  await settle(page);
  const state = await page.evaluate(() => ({
    win: !!window.__leadline.state.win,
    line: document.getElementById('scale-line').textContent,
  }));
  check('failed speed read: no window is drawn', !state.win, JSON.stringify(state));
  check('failed speed read: the line says nothing about a window', !state.line.includes('Window'), JSON.stringify(state));
  await page.close();
}

// Every integer width in the shipping range is checked; at and below 1180 px the settings are behind their toggle.
{
  const page = await newPage({ width: 320, height: 800 }, 1);
  await openSynthetic(page);
  await selectSensitivity(page, 50);
  await closeSettings(page);
  const bad = [];
  for (let width = 320; width <= 1900; width++) {
    await page.setViewportSize({ width, height: 800 });
    await settle(page);
    const fit = await topbarFit(page);
    const modeOk = width <= 1180 ? !fit.inlineSettings && fit.toggleVisible : fit.inlineSettings && fit.selectVisible;
    const selectOk = !fit.selectVisible || (fit.selectExtraWidth <= 2 && fit.selectTextShortfall <= 1);
    const proofOk = width < 1181 || width > 1400 || fit.proofText.includes('since opening');
    if (!(fit.overflow <= 0 && fit.overlapCount === 0 && fit.hitsOk && !fit.clipped && modeOk && selectOk && proofOk)) bad.push({ width, ...fit });
  }
  check('top bar every width 320 to 1900 px: no overlap, horizontal overflow, clipped notice or dead control', bad.length === 0, JSON.stringify(bad.slice(0, 4)));
  await page.close();
}

// Fixed-sensitivity width evidence opens a fresh file at each requested width.
for (const width of [1200, 1366, 1600]) {
  const page = await newPage({ width, height: 900 }, 1);
  await openSynthetic(page);
  await selectSensitivity(page, 10);
  await page.screenshot({ path: join(out, `clinical-width-${width}-fixed.png`), fullPage: true });
  await page.close();
}

// Desktop evidence at the folded and inline control widths, plus the stripped-down measurement dialog.
{
  const narrow = await newPage({ width: 1200, height: 900 }, 1);
  await openSynthetic(narrow);
  const folded = await narrow.evaluate(() => ({
    toggle: getComputedStyle(document.getElementById('settings-toggle')).display !== 'none',
    sensitivityVisible: document.getElementById('sensitivity').getBoundingClientRect().width > 0,
    boxHidden: !!document.getElementById('scale-box')?.hidden,
  }));
  check('desktop 1200 px: sensitivity stays inline with the rest of the settings and the chart strip stays clean', !folded.toggle && folded.sensitivityVisible && folded.boxHidden, JSON.stringify(folded));
  await narrow.screenshot({ path: join(out, 'clinical-desktop-1200.png'), fullPage: true });
  await narrow.close();

  const wide = await newPage({ width: 1600, height: 900 }, 1);
  await openSynthetic(wide);
  await selectSensitivity(wide, 10);
  await wide.selectOption('#span', 'mm30');
  await ready(wide);
  const inline = await wide.evaluate(() => {
    const select = document.getElementById('sensitivity');
    return {
      toggle: getComputedStyle(document.getElementById('settings-toggle')).display !== 'none',
      sensitivityVisible: select.getBoundingClientRect().width > 0,
      selectExtraWidth: select.scrollWidth - select.clientWidth,
      boxVisible: !!document.getElementById('scale-box') && !document.getElementById('scale-box').hidden,
    };
  });
  check('desktop 1600 px: sensitivity is inline beside gain and its text is not clipped', !inline.toggle && inline.sensitivityVisible && inline.selectExtraWidth <= 2 && inline.boxVisible, JSON.stringify(inline));
  await wide.screenshot({ path: join(out, 'clinical-desktop-1600.png'), fullPage: true });

  await wide.click('#measure-open');
  const dialog = await wide.evaluate(() => ({
    title: document.getElementById('measure-title').textContent,
    notes: document.querySelectorAll('.measure-note').length,
    inputs: document.querySelectorAll('#measure-form input').length,
    buttons: [...document.querySelectorAll('#measure-form button')].map((b) => b.textContent.trim()),
  }));
  check('measure dialog: ruler title, one millimetre field and no helper text', dialog.title === 'Measure this line with a ruler' && dialog.notes === 0 && dialog.inputs === 1 && dialog.buttons.length === 3, JSON.stringify(dialog));
  const measureSpacing = await wide.evaluate(() => {
    const label = document.querySelector('.measure-field > span').getBoundingClientRect();
    const input = document.getElementById('measure-mm').getBoundingClientRect();
    return { gap: input.top - label.bottom, focused: document.activeElement === document.getElementById('measure-mm') };
  });
  check('measure dialog: the focus ring has clear room below Millimetres', measureSpacing.focused && measureSpacing.gap >= 6, JSON.stringify(measureSpacing));
  await wide.screenshot({ path: join(out, 'clinical-measure-dialog.png'), fullPage: true });
  await wide.click('#measure-cancel');
  await wide.close();
}

async function matrixAtScale(scale) {
  const page = await newPage({ width: 1440, height: 900 }, scale);
  await openSynthetic(page);
  for (const sensitivity of SENSITIVITIES) {
    await selectSensitivity(page, sensitivity);
    await measureExpected(page, sensitivity, 150, `device scale ${scale}: sensitivity ${sensitivity} µV/mm draws the sine at its CSS size`);
  }
  await selectSensitivity(page, 10);
  for (const speed of SPEEDS) {
    await page.selectOption('#span', `mm${speed}`);
    await ready(page);
    const geom = await page.evaluate(() => ({
      width: document.getElementById('traces-wrap').clientWidth,
      span: window.__leadline.state.span,
      drawn: window.__leadline.state.win?.duration ?? 0,
    }));
    const expected = geom.width / (CSS_PX_PER_MM * speed);
    closeEnough(`device scale ${scale}: speed ${speed} mm/s sets the window from the drawn width`, geom.span, expected, 0.025, 's');
    check(`device scale ${scale}: speed ${speed} mm/s is the duration really drawn`, Math.abs(geom.drawn - geom.span) < 1e-6, `state ${geom.span}, window ${geom.drawn}`);
    await measureExpected(page, 10, 150, `device scale ${scale}: sensitivity survives speed ${speed} mm/s`);
  }
  await page.close();
}

for (const scale of [1, 1.5, 2]) await matrixAtScale(scale);

// Paging and a filter change do not refit a chosen sensitivity.
{
  const page = await newPage({ width: 1440, height: 900 }, 1);
  await openSynthetic(page);
  await selectSensitivity(page, 10);
  const first = await measureRow(page);
  await page.evaluate(() => window.__leadline.goTo(20));
  await ready(page);
  await measureExpected(page, 10, 150, 'after paging: the same sine keeps the same measured deflection');
  await page.focus('#traces-wrap');
  await page.keyboard.press('=');
  await settle(page);
  const raised = await measureRow(page);
  closeEnough('fixed sensitivity with keyboard gain: + multiplies the drawn deflection by 1.5', raised.amplitude, first.amplitude * 1.5, Math.max(1.8, first.amplitude * 0.06));
  const raisedText = await page.locator('#scale-line').textContent();
  check('fixed sensitivity with keyboard gain: the readout names effective sensitivity', raisedText.includes('Sensitivity 6.7 µV/mm nominal'), raisedText);
  await page.keyboard.press('-');
  await settle(page);
  const restored = await measureRow(page);
  closeEnough('fixed sensitivity with keyboard gain: - restores the chosen step', restored.amplitude, first.amplitude, 1.25);
  await page.selectOption('#hp', '0.1');
  await ready(page);
  const filtered = await measureRow(page);
  const expected = expectedAmplitudePx(150, 10);
  closeEnough('after a filter change: the chosen sensitivity does not move', filtered.amplitude, expected, Math.max(2, expected * 0.04));
  closeEnough('after paging: before and after deflections agree', filtered.amplitude, first.amplitude, Math.max(2, expected * 0.05));
  await page.close();
}

// EEG and EMG voltage rows convert; an ECG word, non-voltage and unknown-unit rows keep their own fitting and are counted.
{
  const page = await newPage({ width: 1440, height: 900 }, 1);
  await openSynthetic(page, mixedEdf);
  const ecgBefore = await measureRow(page, 2);
  const ecg1Before = await measureRow(page, 3);
  const tempBefore = await measureRow(page, 5);
  const unknownBefore = await measureRow(page, 6);
  const pulseBefore = await measureRow(page, 7);
  const polBefore = await measureRow(page, 8);
  await selectSensitivity(page, 10);
  await measureExpected(page, 10, 50, 'mixed montage: a uV EEG row uses the chosen sensitivity', 0);
  await measureExpected(page, 10, 50, 'mixed montage: a uV EMG row uses the chosen sensitivity', 4);
  const ecgAfter = await measureRow(page, 2);
  const ecg1After = await measureRow(page, 3);
  const tempAfter = await measureRow(page, 5);
  const unknownAfter = await measureRow(page, 6);
  const pulseAfter = await measureRow(page, 7);
  const polAfter = await measureRow(page, 8);
  closeEnough('mixed montage: a TUH EKG1 row in mV keeps its fitted scale', ecgAfter.amplitude, ecgBefore.amplitude, Math.max(1.5, ecgBefore.amplitude * 0.08));
  closeEnough('mixed montage: an ECG1 row in mV keeps its fitted scale', ecg1After.amplitude, ecg1Before.amplitude, Math.max(1.5, ecg1Before.amplitude * 0.08));
  closeEnough('mixed montage: a DegC row is not given uV/mm scaling', tempAfter.amplitude, tempBefore.amplitude, Math.max(1.5, tempBefore.amplitude * 0.08));
  closeEnough('mixed montage: an unknown-unit row is not given uV/mm scaling', unknownAfter.amplitude, unknownBefore.amplitude, Math.max(1.5, unknownBefore.amplitude * 0.08));
  closeEnough('mixed montage: a Pulse ECG row in mV keeps its fitted scale', pulseAfter.amplitude, pulseBefore.amplitude, Math.max(1.5, pulseBefore.amplitude * 0.08));
  closeEnough('mixed montage: a POL ECG row in mV keeps its fitted scale', polAfter.amplitude, polBefore.amplitude, Math.max(1.5, polBefore.amplitude * 0.08));
  const line = await page.locator('#scale-line').textContent();
  check('mixed montage: fitted rows are counted in the readout', line.includes('Sensitivity 10 µV/mm nominal, 6 rows fitted'), line);
  const facts = await page.evaluate(() => window.__leadline.makeFigure().figureFacts ?? '');
  check('mixed montage: fitted rows are counted in the saved picture', facts.includes('Sensitivity 10 µV/mm nominal at capture, 6 rows fitted'), facts);
  await page.close();
}

// Montage changes rebuild rows, but a voltage row's pixels per unit stay fixed.
{
  const page = await newPage({ width: 1440, height: 900 }, 1);
  await openSynthetic(page, montageEdf);
  await selectSensitivity(page, 10);
  const pixelsPerUnit = () => page.evaluate(() => {
    const st = window.__leadline.state;
    const rowH = Math.floor(document.getElementById('traces-wrap').clientHeight / st.channels.length);
    return rowH / 2 / st.scales[0] / st.gain;
  });
  const referential = await pixelsPerUnit();
  await page.selectOption('#montage', 'bipolar');
  await ready(page);
  const bipolar = await pixelsPerUnit();
  closeEnough('after another montage: bipolar voltage rows keep the same pixels per unit', bipolar, referential, 1e-9, 'CSS px/uV');
  await page.selectOption('#montage', 'average');
  await ready(page);
  const average = await pixelsPerUnit();
  closeEnough('after another montage: average-reference voltage rows keep the same pixels per unit', average, referential, 1e-9, 'CSS px/uV');
  await page.close();
}

// Ruler measurement doubles px/mm when the typed length is half the nominal length, and is stored in the browser.
{
  const page = await newPage({ width: 1440, height: 900 }, 1);
  await openSynthetic(page);
  await selectSensitivity(page, 10);
  const nominal = await measureRow(page);
  await page.click('#measure-open');
  const line = await page.locator('#measure-line').boundingBox();
  const measuredMm = line.width / (2 * CSS_PX_PER_MM);
  await page.fill('#measure-mm', `${measuredMm.toFixed(2).replace('.', ',')} mm`);
  await page.click('#measure-save');
  await settle(page);
  const measured = await measureRow(page);
  closeEnough('ruler measurement: measured screen millimetres change the drawn deflection', measured.amplitude, nominal.amplitude * 2, Math.max(2.5, nominal.amplitude * 0.12));
  const stored = await page.evaluate(() => localStorage.getItem('leadline-mm-measurement'));
  check('ruler measurement: the measurement is kept in browser storage', !!stored && JSON.parse(stored).mm > 0, stored ?? 'missing');
  const status = await page.locator('#scale-line').textContent();
  check('ruler measurement: the page says measured while the context matches', status.includes('measured'), status);
  await page.selectOption('#span', 'mm30');
  await ready(page);
  const measuredFacts = await page.evaluate(() => window.__leadline.makeFigure().figureFacts ?? '');
  check('ruler measurement: the saved picture says measured speed at capture', measuredFacts.includes('at 30 mm/s measured at capture'), measuredFacts);
  await page.click('#measure-open');
  await page.click('#measure-clear');
  await ready(page);
  const nominalFacts = await page.evaluate(() => window.__leadline.makeFigure().figureFacts ?? '');
  check('ruler measurement: Use nominal returns the saved picture to nominal wording', nominalFacts.includes('at 30 mm/s nominal at capture'), nominalFacts);
  await page.close();
}

// Zoom, phone width, resize, saved picture and figure facts.
{
  const page = await newPage({ width: 1440, height: 900 }, 1);
  await openSynthetic(page);
  await selectSensitivity(page, 10);
  await page.selectOption('#span', 'mm30');
  await ready(page);
  const beforeZoom = await measureRow(page);
  await setPageZoom(page, 1.5);
  const afterZoom = await measureRow(page);
  closeEnough('at zoom: CSS-pixel sensitivity remains stable', afterZoom.amplitude, beforeZoom.amplitude, Math.max(1.6, beforeZoom.amplitude * 0.06));

  const geomBefore = await page.evaluate(() => ({ width: document.getElementById('traces-wrap').clientWidth, span: window.__leadline.state.span }));
  await page.setViewportSize({ width: 1100, height: 900 });
  await page.waitForTimeout(160);
  await ready(page);
  const geomAfter = await page.evaluate(() => ({ width: document.getElementById('traces-wrap').clientWidth, span: window.__leadline.state.span }));
  closeEnough('after resize: speed is preserved by changing the seconds shown', geomAfter.span, geomAfter.width / (CSS_PX_PER_MM * 30), 0.025, 's');
  check('after resize: the width really changed', Math.abs(geomAfter.width - geomBefore.width) > 100, `${geomBefore.width} to ${geomAfter.width}`);
  await measureExpected(page, 10, 150, 'after resize: vertical sensitivity does not move');

  const facts = await page.evaluate(() => window.__leadline.makeFigure().figureFacts ?? '');
  check('saved picture facts: sensitivity is named exactly', facts.includes('Sensitivity 10 µV/mm nominal at capture'), facts);
  check('saved picture facts: speed and capture context are named exactly', facts.includes('30 mm/s nominal at capture'), facts);
  await measureExpected(page, 10, 150, 'saved picture: drawn deflection matches the page scale', 0, true);
  const png = await page.evaluate(() => window.__leadline.makeFigure().toDataURL('image/png'));
  writeFileSync(join(out, 'clinical-figure.png'), Buffer.from(png.split(',')[1], 'base64'));
  await page.close();
}

// Phone width uses the sheet controls and still measures the same CSS deflection.
for (const scheme of ['light', 'dark']) {
  const page = await newPage({ width: 390, height: 844 }, 2, scheme);
  await openSynthetic(page);
  await selectSensitivity(page, 10);
  await measureExpected(page, 10, 150, `phone width ${scheme}: sensitivity survives the narrow layout`);
  await page.close();
}

// A phone picture is too narrow for all settings in one line. What is drawn counts here, not the text that was meant.
{
  const page = await newPage({ width: 390, height: 844 }, 2);
  await openSynthetic(page, mixedEdf);
  await selectSensitivity(page, 10);
  await page.selectOption('#span', 'mm30');
  await ready(page);
  const drawn = await page.evaluate(() => {
    const fill = CanvasRenderingContext2D.prototype.fillText;
    const texts = [];
    CanvasRenderingContext2D.prototype.fillText = function (text, x, y, ...rest) {
      texts.push({ text: String(text), y });
      return fill.call(this, text, x, y, ...rest);
    };
    try {
      const canvas = window.__leadline.makeFigure();
      const facts = canvas.figureFacts.split(' · ');
      const lines = texts.filter((t) => t.text.split(' · ').every((part) => facts.includes(part)));
      return { facts: canvas.figureFacts, lines: lines.map((t) => t.text), lowest: Math.max(...lines.map((t) => t.y)) * 2, height: canvas.height };
    } finally {
      CanvasRenderingContext2D.prototype.fillText = fill;
    }
  });
  check('phone picture: every setting is drawn, none is cut away', drawn.lines.join(' · ') === drawn.facts && drawn.facts.includes('Sensitivity 10 µV/mm nominal at capture') && drawn.lowest < drawn.height - 8, JSON.stringify(drawn));
  await page.close();
}

// 200 percent root text is the closest deterministic browser test for text zoom.
{
  const page = await newPage({ width: 1440, height: 900 }, 1);
  await openSynthetic(page);
  await selectSensitivity(page, 10);
  await page.evaluate(() => {
    document.documentElement.style.fontSize = '200%';
  });
  await settle(page);
  const visible = await page.locator('#scale-line').isVisible();
  const control = await page.evaluate(() => {
    const select = document.getElementById('sensitivity');
    return { extraWidth: select.scrollWidth - select.clientWidth, width: select.getBoundingClientRect().width };
  });
  check('200 percent text: the exact scale readout remains visible', visible, await page.locator('#scale-line').textContent());
  check('200 percent text: the sensitivity control does not cut its own text', control.extraWidth <= 2 && control.width > 170, JSON.stringify(control));
  await page.close();
}

// Scale bars keep their fractional half-row height on odd-height rows, so the bar and its number agree.
{
  const channels33 = Array.from({ length: 33 }, (_, index) => ({
    label: index === 0 ? 'Fp1' : `EEG X${index + 1}-REF`,
    unit: 'uV',
    max: 200,
    amp: 0.2,
    phase: index * 0.17,
  }));
  const page = await newPage({ width: 1440, height: 900 }, 1);
  await openSynthetic(page, clinicalEdf(channels33, 10));
  await page.selectOption('#span', '5');
  await ready(page);
  await selectSensitivity(page, 7);
  const before = await page.locator('#labels .row-label').nth(0).evaluate((row) => ({
    rowH: row.getBoundingClientRect().height,
    barH: row.querySelector('.scalebar').getBoundingClientRect().height,
    scale: row.querySelector('.scale').textContent,
  }));
  await page.locator('#labels .row-label').nth(0).evaluate((el) => el.focus());
  await page.keyboard.press('-');
  await settle(page);
  const adjusted = await page.evaluate(() => {
    const row = document.querySelector('#labels .row-label');
    const fill = CanvasRenderingContext2D.prototype.fillRect;
    const bars = [];
    CanvasRenderingContext2D.prototype.fillRect = function (x, y, w, h) {
      if (w === 3) bars.push({ x, y, w, h });
      return fill.call(this, x, y, w, h);
    };
    try {
      const canvas = window.__leadline.makeFigure();
      return {
        rowH: row.getBoundingClientRect().height,
        screenBarH: row.querySelector('.scalebar').getBoundingClientRect().height,
        scale: row.querySelector('.scale').textContent,
        exportedBarH: bars[0]?.h ?? 0,
        exportedBars: bars.length,
        facts: canvas.figureFacts ?? '',
      };
    } finally {
      CanvasRenderingContext2D.prototype.fillRect = fill;
    }
  });
  check(
    'odd-height rows use a fractional scale bar matching the labeled scale',
    before.rowH % 2 === 1 && Math.abs(before.barH - before.rowH / 2) < 0.02 && before.scale === '18 µV' && adjusted.scale === '26 µV' && Math.abs(adjusted.screenBarH - adjusted.rowH / 2) < 0.02 && Math.abs(adjusted.exportedBarH - adjusted.rowH / 2) < 0.02 && adjusted.exportedBars >= 33 && adjusted.facts.includes('#1 Fp1 26 µV'),
    JSON.stringify({ before, adjusted }),
  );
  await page.close();
}

// Tall rows use the same fractional half-row bar rather than a rounded pixel height.
{
  const channels11 = Array.from({ length: 11 }, (_, index) => ({
    label: `EEG T${index + 1}-REF`,
    unit: 'uV',
    max: 200,
    amp: 0.2,
    phase: index * 0.23,
  }));
  const page = await newPage({ width: 1440, height: 900 }, 1);
  await openSynthetic(page, clinicalEdf(channels11, 10));
  await page.selectOption('#span', '5');
  await ready(page);
  await selectSensitivity(page, 7);
  const tall = await page.locator('#labels .row-label').nth(0).evaluate((row) => ({
    rowH: row.getBoundingClientRect().height,
    barH: row.querySelector('.scalebar').getBoundingClientRect().height,
    tall: row.classList.contains('tall'),
  }));
  check('tall odd-height rows keep a fractional scale bar', tall.tall && tall.rowH % 2 === 1 && Math.abs(tall.barH - tall.rowH / 2) < 0.02, JSON.stringify(tall));
  await page.close();
}

writeFileSync(join(out, 'clinical-results.json'), JSON.stringify(results, null, 2));
await browser.close();
server.kill();
const failed = results.filter((r) => !r.ok);
console.log(`${results.length - failed.length}/${results.length} clinical browser checks passed`);
if (failed.length) {
  console.error('failed checks:');
  for (const f of failed) console.error(`- ${f.name}: ${f.details}`);
  process.exit(1);
}
