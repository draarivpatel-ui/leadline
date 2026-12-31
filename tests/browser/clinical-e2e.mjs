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
  { label: 'ECG ECG-REF', unit: 'mV', max: 0.2, amp: 0.25, phase: 0.8 },
  { label: 'Temp rectal', unit: 'DegC', rate: 8, freq: 0.25, max: 40, amp: 0.5 },
  { label: 'Event marker', unit: '', rate: 8, freq: 0.25, max: 10, amp: 0.4, phase: 0.3 },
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
async function openSynthetic(page, buffer = singleEdf) {
  await page.setInputFiles('#file-input', { name: 'clinical-scale.edf', mimeType: 'application/octet-stream', buffer });
  await ready(page);
  await controlsVisible(page);
  await page.selectOption('#hp', '0');
  await ready(page);
  await page.selectOption('#lp', '0');
  await ready(page);
}

/** Measure the vertical extent of dark trace ink in one row, in CSS pixels. */
async function measureRow(page, row = 0, figure = false) {
  return page.evaluate(({ row, figure }) => {
    const api = window.__leadline;
    const wrap = document.getElementById('traces-wrap');
    const labels = document.getElementById('labels');
    const rows = api.state.win?.channels.length ?? 1;
    const rowH = wrap.clientHeight / rows;
    const traceW = wrap.clientWidth;
    const labelsW = labels.getBoundingClientRect().width;
    const canvas = figure ? api.makeFigure() : document.getElementById('traces');
    const cssW = figure ? labelsW + traceW : traceW;
    const scale = canvas.width / cssW;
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
    if (!pixels) return { pixels, amplitude: 0, minY: 0, maxY: 0, center: 0, rowH, scale };
    // The dark ink is centred on the one-CSS-pixel stroke; half its width is anti-aliased beyond the path.
    const amplitude = (maxY - minY - 0.5) / 2;
    return { pixels, amplitude, minY, maxY, center: (minY + maxY) / 2, rowH, scale, minX, maxX };
  }, { row, figure });
}

function expectedAmplitudePx(amplitudeUv, sensitivity) {
  return (amplitudeUv / sensitivity) * CSS_PX_PER_MM;
}
function ampTolerance(expected) {
  return 1.25;
}
async function selectSensitivity(page, sensitivity) {
  await page.selectOption('#sensitivity', String(sensitivity));
  await settle(page);
}
async function measureExpected(page, sensitivity, amplitudeUv, name, row = 0, figure = false) {
  const measured = await measureRow(page, row, figure);
  const expected = expectedAmplitudePx(amplitudeUv, sensitivity);
  closeEnough(name, measured.amplitude, expected, ampTolerance(expected));
  return measured;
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

// Mixed voltage units convert; non-voltage and unknown-unit rows keep their own fitting.
{
  const page = await newPage({ width: 1440, height: 900 }, 1);
  await openSynthetic(page, mixedEdf);
  const tempBefore = await measureRow(page, 3);
  const unknownBefore = await measureRow(page, 4);
  await selectSensitivity(page, 10);
  await measureExpected(page, 10, 50, 'mixed montage: a uV EEG row uses the chosen sensitivity', 0);
  await measureExpected(page, 10, 50, 'mixed montage: a mV voltage row converts to microvolts before scaling', 2);
  const tempAfter = await measureRow(page, 3);
  const unknownAfter = await measureRow(page, 4);
  closeEnough('mixed montage: a DegC row is not given uV/mm scaling', tempAfter.amplitude, tempBefore.amplitude, Math.max(1.5, tempBefore.amplitude * 0.08));
  closeEnough('mixed montage: an unknown-unit row is not given uV/mm scaling', unknownAfter.amplitude, unknownBefore.amplitude, Math.max(1.5, unknownBefore.amplitude * 0.08));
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
  await page.fill('#measure-mm', measuredMm.toFixed(2));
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
  try {
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('Emulation.setPageScaleFactor', { pageScaleFactor: 1.5 });
  } catch (e) {
    console.log(`zoom emulation note: ${e.message}`);
  }
  await settle(page);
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
  await page.screenshot({ path: join(out, 'clinical-desktop-light.png'), fullPage: true });
  await page.close();
}

// Phone width uses the sheet controls and still measures the same CSS deflection.
for (const scheme of ['light', 'dark']) {
  const page = await newPage({ width: 390, height: 844 }, 2, scheme);
  await openSynthetic(page);
  await selectSensitivity(page, 10);
  await measureExpected(page, 10, 150, `phone width ${scheme}: sensitivity survives the narrow layout`);
  await page.click('#settings-toggle');
  await page.screenshot({ path: join(out, `clinical-phone-${scheme}.png`), fullPage: true });
  await page.close();
}

// Desktop dark-color-scheme evidence, even though Leadline's palette is intentionally constant today.
{
  const page = await newPage({ width: 1440, height: 900 }, 1, 'dark');
  await openSynthetic(page);
  await selectSensitivity(page, 10);
  await page.screenshot({ path: join(out, 'clinical-desktop-dark.png'), fullPage: true });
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
  check('200 percent text: the exact scale readout remains visible', visible, await page.locator('#scale-line').textContent());
  await page.screenshot({ path: join(out, 'clinical-text200.png'), fullPage: true });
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
