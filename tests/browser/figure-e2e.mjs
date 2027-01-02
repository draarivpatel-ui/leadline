// End-to-end checks of Save picture on the BUILT app, using only the synthetic recording made here.
// Usage: node tests/browser/figure-e2e.mjs [outDir]   (run `npx vite build` first)
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { preview } from 'vite';
import { chromium } from 'playwright-core';

const out = process.argv[2] ?? '.scratch/figure-review';
mkdirSync(out, { recursive: true });
const PORT = 5186;
const ORIGIN = `http://localhost:${PORT}`;
const server = await preview({ preview: { port: PORT, strictPort: true }, logLevel: 'error' });
const browser = await chromium.launch({ channel: 'chrome', headless: true });
const results = [];
const check = (name, ok, detail = '') => {
  results.push({ name, ok });
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? `  (${detail})` : ''}`);
};

const ready = (page) => page.waitForFunction(() => window.__leadline?.ready, null, { timeout: 60000 });
const settle = (page) => page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));

async function newPage(viewport, scale = 1, colorScheme = 'light') {
  const ctx = await browser.newContext({ viewport, deviceScaleFactor: scale, reducedMotion: 'reduce', colorScheme, acceptDownloads: true });
  const page = await ctx.newPage();
  page.offOrigin = [];
  page.errors = [];
  page.on('request', (r) => {
    if (!r.url().startsWith(ORIGIN) && !r.url().startsWith('blob:') && !r.url().startsWith('data:')) page.offOrigin.push(r.url());
  });
  page.on('pageerror', (e) => page.errors.push(String(e)));
  page.on('console', (m) => {
    if (m.type() === 'error') page.errors.push(m.text());
  });
  await page.goto(`${ORIGIN}/`);
  await page.evaluate(() => document.fonts.ready);
  return page;
}

/**
 * A 130 s synthetic EDF+D: thirteen EEG electrodes, one slow channel with a long name,
 * annotations, scored sleep stages, and a 10 s gap from 60 to 70 s.
 */
function figureEdf(withStages = true, otherHeader = false, startTime = '22.00.00', startDate = '01.01.20', recordCount = 120) {
  const f = (v, w) => String(v).padEnd(w, ' ').slice(0, w);
  const electrodes = ['Fp1', 'F3', 'C3', 'P3', 'O1', 'Fp2', 'F4', 'C4', 'P4', 'O2', 'Fz', 'Cz', 'Pz'];
  const signals = [
    ...electrodes.map((label) => ({ label, unit: 'uV', spr: 100, pmin: -100, pmax: 100 })),
    { label: 'SpO2 very long', unit: '%', spr: 10, pmin: 0, pmax: 100, slow: true },
    { label: 'EDF Annotations', unit: '', spr: 1500, pmin: -32768, pmax: 32767, annotations: true },
  ];
  const n = signals.length;
  const records = recordCount;
  const patient = otherHeader ? 'OTHERPATIENTZX 02-FEB-1991' : 'PATIENTSECRETQZ 01-JAN-1990';
  const plusRecording = otherHeader ? 'Startdate 01-JAN-2020 OTHERTECHEQ2' : 'Startdate 01-JAN-2020 TECHSECRET EQUIPMENTX';
  const recording = startDate === '00.00.00' ? (otherHeader ? 'OTHERTECHEQ2' : 'TECHSECRET EQUIPMENTX') : plusRecording;
  const head =
    f(0, 8) + f(patient, 80) + f(recording, 80) +
    f(startDate, 8) + f(startTime, 8) + f(256 * (n + 1), 8) + f('EDF+D', 44) + f(records, 8) + f(1, 8) + f(n, 4) +
    signals.map((s) => f(s.label, 16)).join('') +
    signals.map(() => f('', 80)).join('') +
    signals.map((s) => f(s.unit, 8)).join('') +
    signals.map((s) => f(s.pmin, 8)).join('') +
    signals.map((s) => f(s.pmax, 8)).join('') +
    signals.map(() => f(-32768, 8)).join('') +
    signals.map(() => f(32767, 8)).join('') +
    signals.map(() => f('', 80)).join('') +
    signals.map((s) => f(s.spr, 8)).join('') +
    signals.map(() => f('', 32)).join('');
  const parts = [Buffer.from(head, 'latin1')];
  const stages = ['Sleep stage W', 'Sleep stage N1', 'Sleep stage N2', 'Sleep stage N3'];
  for (let r = 0; r < records; r++) {
    const onset = r < 60 ? r : r + 10;
    for (const [index, s] of signals.entries()) {
      const bytes = Buffer.alloc(2 * s.spr);
      if (s.annotations) {
        let tal = `+${onset}\x14\x14\0`;
        if (withStages && r % 30 === 0 && r / 30 < stages.length) tal += `+${onset}\x1530\x14${stages[r / 30]}\x14\0`;
        if (r === 62) tal += `+${onset + 0.5}\x152\x14Gap check mark\x14\0`;
        if (r === 68) tal += `+${onset + 0.25}\x14Point mark\x14\0`;
        bytes.write(tal, 0, 'latin1');
      } else {
        for (let k = 0; k < s.spr; k++) {
          const t = r + k / s.spr;
          const value = s.slow
            ? 52 + 8 * Math.sin(2 * Math.PI * 0.08 * t)
            : (34 + index * 2) * Math.sin(2 * Math.PI * (3 + (index % 5) * 2) * t + index);
          const digital = Math.round((value - s.pmin) / (s.pmax - s.pmin) * 65535 - 32768);
          bytes.writeInt16LE(Math.max(-32768, Math.min(32767, digital)), 2 * k);
        }
      }
      parts.push(bytes);
    }
  }
  return Buffer.concat(parts);
}

async function openGenerated(page, withStages = true, otherHeader = false, startTime = '22.00.00', startDate = '01.01.20', recordCount = 120) {
  await page.setInputFiles('#file-input', { name: otherHeader ? 'otherprivatefilename.edf' : 'patientsecretqz-private-name.edf', mimeType: 'application/octet-stream', buffer: figureEdf(withStages, otherHeader, startTime, startDate, recordCount) });
  await ready(page);
  await page.waitForFunction(() => window.__leadline.state.spec !== null, null, { timeout: 60000 });
  await settle(page);
}

async function figureStats(page) {
  return page.evaluate(() => {
    const api = window.__leadline;
    const canvas = api.makeFigure();
    const labels = document.getElementById('labels').getBoundingClientRect();
    const wrap = document.getElementById('traces-wrap');
    const timeline = document.getElementById('timeline').getBoundingClientRect();
    const cssW = labels.width + wrap.clientWidth;
    const stripTop = document.getElementById('depth').parentElement.getBoundingClientRect().top;
    const axisH = 18;
    const axisGap = 10;
    const factsLineCount = canvas.figureFactsLines ?? 1;
    const factsH = 20 + (factsLineCount - 1) * 12;
    const chartY = wrap.clientHeight + axisH + axisGap;
    const stripH = timeline.bottom - stripTop;
    const cssH = chartY + stripH + factsH;
    const timelineY = chartY + (timeline.top - stripTop);
    const ctx = canvas.getContext('2d');
    const sourceCanvas = document.getElementById('traces');
    const source = sourceCanvas.getContext('2d');
    const ratio = sourceCanvas.width / wrap.clientWidth;
    const scroll = wrap.scrollTop;
    const points = [];
    for (const x of [8, 53, 151, 317, Math.floor(wrap.clientWidth / 2), wrap.clientWidth - 9]) {
      for (const y of [7, 31, 83, Math.floor(wrap.clientHeight / 2), wrap.clientHeight - 8]) {
        if (x >= 0 && x < wrap.clientWidth && y >= 0 && y < wrap.clientHeight) points.push([x, y]);
      }
    }
    let exact = 0;
    let close = 0;
    let maxDiff = 0;
    for (const [x, y] of points) {
      const sx = Math.max(0, Math.min(sourceCanvas.width - 1, Math.floor(x * ratio)));
      const sy = Math.max(0, Math.min(sourceCanvas.height - 1, Math.floor((y + scroll) * ratio)));
      const ox = Math.max(0, Math.min(canvas.width - 1, Math.floor((labels.width + x) * 2)));
      const oy = Math.max(0, Math.min(canvas.height - 1, Math.floor(y * 2)));
      const a = source.getImageData(sx, sy, 1, 1).data;
      const b = ctx.getImageData(ox, oy, 1, 1).data;
      const diff = Math.max(Math.abs(a[0] - b[0]), Math.abs(a[1] - b[1]), Math.abs(a[2] - b[2]), Math.abs(a[3] - b[3]));
      maxDiff = Math.max(maxDiff, diff);
      if (diff === 0) exact++;
      if (diff <= 12) close++;
    }
    const inkCount = (x0, y0, w, h) => {
      const ix = Math.max(0, Math.floor(x0));
      const iy = Math.max(0, Math.floor(y0));
      if (ix >= canvas.width || iy >= canvas.height) return 0;
      const iw = Math.max(0, Math.min(canvas.width - ix, Math.floor(w)));
      const ih = Math.max(0, Math.min(canvas.height - iy, Math.floor(h)));
      if (!iw || !ih) return 0;
      const data = ctx.getImageData(ix, iy, iw, ih).data;
      let count = 0;
      for (let i = 0; i < data.length; i += 4) {
        if (data[i] < 110 && data[i + 1] < 120 && data[i + 2] < 140 && data[i + 3] > 200) count++;
      }
      return count;
    };
    const control = (id) => document.getElementById(id).selectedOptions[0]?.textContent.trim() ?? '';
    const specName = api.state.spec?.label.trim().replace(/\.+$/, '') ?? '';
    const factsExpected = [
      `Window ${control('span')}`,
      `Montage ${control('montage')}`,
      `High-pass ${control('hp')}`,
      `Low-pass ${control('lp')}`,
      `Notch ${control('notch')}`,
      `Gain ${document.getElementById('gain-out').textContent.trim()}`,
      ...(specName ? [`Spectrogram ${specName}`] : []),
    ].join(' · ');
    return {
      width: canvas.width,
      height: canvas.height,
      expectedW: Math.ceil(cssW * 2),
      expectedH: Math.ceil(cssH * 2),
      exact,
      close,
      samples: points.length,
      maxDiff,
      ratio,
      labelInk: inkCount(0, 0, labels.width * 2, wrap.clientHeight * 2),
      traceAxisInk: inkCount(labels.width * 2, wrap.clientHeight * 2, wrap.clientWidth * 2, axisH * 2),
      timeInk: inkCount(labels.width * 2, timelineY * 2, wrap.clientWidth * 2, timeline.height * 2),
      factsInk: inkCount(0, (cssH - factsH) * 2, cssW * 2, factsH * 2),
      traceTicks: Array.isArray(canvas.traceTicks) ? canvas.traceTicks : [],
      figureFacts: canvas.figureFacts ?? '',
      factsExpected,
      viewStart: api.state.start,
      viewDuration: api.state.span,
      startMs: api.state.info?.startMs,
      traceW: wrap.clientWidth,
      water: (() => {
        const p = ctx.getImageData(Math.floor((labels.width + 4) * 2), 4, 1, 1).data;
        return [p[0], p[1], p[2], p[3]];
      })(),
    };
  });
}

async function saveFigureImage(page, name) {
  const data = await page.evaluate(() => window.__leadline.makeFigure().toDataURL('image/png'));
  writeFileSync(join(out, name), Buffer.from(data.split(',')[1], 'base64'));
}

function pngReport(file) {
  const buf = readFileSync(file);
  const chunks = [];
  for (let pos = 8; pos + 12 <= buf.length;) {
    const len = buf.readUInt32BE(pos);
    const type = buf.toString('ascii', pos + 4, pos + 8);
    chunks.push(type);
    pos += len + 12;
  }
  const textChunks = chunks.filter((c) => ['tEXt', 'zTXt', 'iTXt'].includes(c));
  return {
    png: buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])),
    chunks,
    textChunks,
    patient: buf.includes(Buffer.from('PATIENTSECRETQZ')) || buf.includes(Buffer.from('patientsecretqz')),
    birth: buf.includes(Buffer.from('01-JAN-1990')),
    recording: buf.includes(Buffer.from('TECHSECRET')) || buf.includes(Buffer.from('EQUIPMENTX')),
  };
}

function axisTimesOk(stats) {
  const ticks = stats.traceTicks;
  if (!Array.isArray(ticks) || ticks.length < 2 || !Number.isFinite(stats.startMs)) return false;
  const places = [0, Math.floor((ticks.length - 1) / 2), ticks.length - 1];
  for (const index of places) {
    const tick = ticks[index];
    const exact = new Date(stats.startMs + tick.t * 1000 + 1e-3);
    const expectedText = exact.toISOString().slice(11, exact.getUTCMilliseconds() ? 21 : 19);
    const expectedX = ((tick.t - stats.viewStart) / stats.viewDuration) * stats.traceW;
    if (tick.text !== expectedText || Math.abs(tick.x - expectedX) > 0.1) return false;
  }
  return true;
}

function axisLayoutOk(stats) {
  const ticks = stats.traceTicks;
  if (!Array.isArray(ticks) || ticks.length < 2) return false;
  for (let i = 1; i < ticks.length; i++) {
    if (ticks[i].left < ticks[i - 1].right + 7.5) return false;
  }
  return ticks[0].left >= 3.5 && ticks[ticks.length - 1].right <= stats.traceW - 3.5;
}

function axisDetail(stats) {
  return JSON.stringify((stats.traceTicks ?? []).map((t) => ({ t: t.t, x: Math.round(t.x * 10) / 10, text: t.text, left: Math.round(t.left * 10) / 10, right: Math.round(t.right * 10) / 10 })));
}


try {
  // ---------- normal window, device pixel ratio 1: montage, filters, annotations and a gap ----------
  const page = await newPage({ width: 1440, height: 900 }, 1, 'light');
  await openGenerated(page);
  check('the action is a keyboard focusable button named Save picture', await page.evaluate(() => {
    const b = document.getElementById('save-figure');
    if (!b) return false;
    b.focus();
    return document.activeElement === b && b.getAttribute('aria-label') === 'Save picture' && b.textContent.includes('Save picture');
  }));
  await page.selectOption('#montage', 'average');
  await ready(page);
  await page.selectOption('#notch', '60');
  await ready(page);
  await page.evaluate(() => window.__leadline.goTo(55));
  await ready(page);
  await settle(page);
  await page.screenshot({ path: join(out, 'screen-normal-light.png') });
  let stats = await figureStats(page);
  check(
    'dpr 1: PNG canvas is exactly 2x the visible figure size',
    stats.width === stats.expectedW && stats.height === stats.expectedH,
    JSON.stringify(stats),
  );
  check(
    'dpr 1: exported traces match the screen by pixels',
    stats.close >= Math.ceil(stats.samples * 0.9),
    `${stats.close}/${stats.samples} close, ${stats.exact} exact, max diff ${stats.maxDiff}`,
  );
  check('dpr 1: channel labels, scales and units are drawn in the picture', stats.labelInk > 80, `ink pixels ${stats.labelInk}`);
  check('dpr 1: the whole-recording time axis is drawn in the picture', stats.timeInk > 12, `ink pixels ${stats.timeInk}`);
  check('dpr 1: the traces have their own clock axis', stats.traceAxisInk > 20, `ink pixels ${stats.traceAxisInk}`);
  check('dpr 1: trace axis times equal real window times at three places', axisTimesOk(stats), axisDetail(stats));
  check('dpr 1: trace axis labels do not overlap and keep edge gaps', axisLayoutOk(stats), axisDetail(stats));
  check('dpr 1: the bottom line gives the trace settings in the page words', stats.figureFacts === stats.factsExpected && stats.factsInk > 30, `${stats.figureFacts} / ink ${stats.factsInk}`);
  const specLabel = await page.evaluate(() => {
    const texts = [];
    const fill = CanvasRenderingContext2D.prototype.fillText;
    CanvasRenderingContext2D.prototype.fillText = function (text, x, y, maxWidth) {
      texts.push({ text: String(text), x, y });
      return fill.call(this, text, x, y, maxWidth);
    };
    let canvas;
    try {
      canvas = window.__leadline.makeFigure();
    } finally {
      CanvasRenderingContext2D.prototype.fillText = fill;
    }
    const label = window.__leadline.state.spec?.label.trim().replace(/\.+$/, '') ?? '';
    const labelsW = document.getElementById('labels').getBoundingClientRect().width;
    const wrap = document.getElementById('traces-wrap');
    const stripTop = document.getElementById('depth').parentElement.getBoundingClientRect().top;
    const specRect = document.getElementById('spec').getBoundingClientRect();
    const timeline = document.getElementById('timeline').getBoundingClientRect();
    const chartY = wrap.clientHeight + 18 + 10;
    const specY = chartY + specRect.top - stripTop;
    const factsY = chartY + timeline.bottom - stripTop;
    const plateHits = texts.filter((t) => t.text === label && t.x >= labelsW && t.y >= specY && t.y < specY + specRect.height);
    return { label, inFacts: Boolean(label && canvas.figureFacts?.includes(`Spectrogram ${label}`)), plateHits: plateHits.length, factsY };
  });
  check('dpr 1: the spectrogram channel is in the facts line, not over its data', Boolean(specLabel.label) && specLabel.inFacts && specLabel.plateHits === 0, JSON.stringify(specLabel));
  await saveFigureImage(page, 'figure-normal-light.png');

  // The new window takes a moment to read. Until then the picture has the old traces, so it names the old settings.
  for (const [id, value] of [['hp', '5'], ['lp', '15'], ['notch', '50'], ['montage', 'referential'], ['span', '10']]) {
    const early = await page.evaluate(([id, value]) => {
      const api = window.__leadline;
      const win = api.state.win;
      const before = api.makeFigure().figureFacts;
      const select = document.getElementById(id);
      select.value = value;
      select.dispatchEvent(new Event('change'));
      return { sameTraces: api.state.win === win, before, during: api.makeFigure().figureFacts };
    }, [id, value]);
    await page.waitForFunction((before) => window.__leadline.ready && window.__leadline.makeFigure().figureFacts !== before, early.before, { timeout: 10000 }).catch(() => {});
    await settle(page);
    const after = await figureStats(page);
    check(
      `a picture saved right after a change of ${id} names the settings of its own traces`,
      early.sameTraces && early.during === early.before && after.figureFacts === after.factsExpected && after.figureFacts !== early.before,
      `during: ${early.during} / after: ${after.figureFacts}`,
    );
  }

  const downloadPromise = page.waitForEvent('download', { timeout: 10000 });
  await page.focus('#save-figure');
  await page.keyboard.press('Enter');
  const download = await downloadPromise;
  const file = await download.path();
  const report = pngReport(file);
  check(
    'keyboard activation saves a PNG with a fixed safe name',
    download.suggestedFilename() === 'leadline-figure.png' && report.png,
    `${download.suggestedFilename()} chunks ${report.chunks.join(',')}`,
  );
  check(
    'the PNG has no text metadata and no patient or recording header text',
    report.textChunks.length === 0 && !report.patient && !report.birth && !report.recording,
    JSON.stringify(report),
  );

  await page.selectOption('#span', '5');
  await ready(page);
  await settle(page);
  stats = await figureStats(page);
  check('5 s window: trace axis times are real', axisTimesOk(stats), axisDetail(stats));
  await saveFigureImage(page, 'figure-short-window.png');
  await page.evaluate(() => {
    window.__leadline.state.span = 1;
    window.__leadline.goTo(55);
  });
  await page.waitForFunction(() => window.__leadline.state.win?.start === 55 && window.__leadline.state.win?.duration === 1, null, { timeout: 60000 });
  await settle(page);
  stats = await figureStats(page);
  check('1 s window: trace axis times are real and labels fit', axisTimesOk(stats) && axisLayoutOk(stats), axisDetail(stats));
  await page.selectOption('#span', '300');
  await ready(page);
  await settle(page);
  stats = await figureStats(page);
  check('window capped by the short recording: trace axis times are real and labels fit', axisTimesOk(stats) && axisLayoutOk(stats), axisDetail(stats));
  await saveFigureImage(page, 'figure-long-window.png');
  check('short and long windows export without a page error', page.errors.length === 0, page.errors.join(' | '));

  const tooLarge = await page.evaluate(() => {
    const wrap = document.getElementById('traces-wrap');
    const old = Object.getOwnPropertyDescriptor(wrap, 'clientWidth');
    Object.defineProperty(wrap, 'clientWidth', { configurable: true, value: 9000 });
    let message = '';
    try {
      window.__leadline.makeFigure();
    } catch (e) {
      message = String(e.message || e);
    }
    if (old) Object.defineProperty(wrap, 'clientWidth', old);
    else delete wrap.clientWidth;
    return message;
  });
  check('a window above the safe canvas size is refused before allocation', tooLarge.includes('too large for a 2x picture'), tooLarge);
  check('normal dpr 1: no requests to any other origin', page.offOrigin.length === 0, page.offOrigin.join(', '));
  check('normal dpr 1: no page errors', page.errors.length === 0, page.errors.join(' | '));
  await page.close();

  // ---------- a real five-minute window on a longer synthetic recording ----------
  const fiveMinutes = await newPage({ width: 900, height: 760 }, 1, 'light');
  await openGenerated(fiveMinutes, true, false, '22.00.00', '01.01.20', 300);
  await fiveMinutes.click('#settings-toggle');
  await fiveMinutes.selectOption('#span', '300');
  await ready(fiveMinutes);
  await settle(fiveMinutes);
  stats = await figureStats(fiveMinutes);
  check(
    'five minutes on a long enough recording: trace axis times are real and labels fit',
    stats.viewDuration === 300 && axisTimesOk(stats) && axisLayoutOk(stats),
    `duration ${stats.viewDuration} ${axisDetail(stats)}`,
  );
  await saveFigureImage(fiveMinutes, 'figure-five-minute.png');
  check('five minutes on a long enough recording: no page errors', fiveMinutes.errors.length === 0, fiveMinutes.errors.join(' | '));
  await fiveMinutes.close();

  // ---------- normal window, device pixel ratio 2: same drawing as the screen bitmap ----------
  const retina = await newPage({ width: 1440, height: 900 }, 2, 'light');
  await openGenerated(retina);
  await retina.selectOption('#montage', 'average');
  await ready(retina);
  await retina.evaluate(() => window.__leadline.goTo(55));
  await ready(retina);
  await settle(retina);
  await retina.screenshot({ path: join(out, 'screen-normal-retina.png') });
  stats = await figureStats(retina);
  check(
    'dpr 2: exported traces match the screen by pixels',
    stats.exact >= Math.ceil(stats.samples * 0.9),
    `${stats.exact}/${stats.samples} exact, ${stats.close} close, max diff ${stats.maxDiff}`,
  );
  await saveFigureImage(retina, 'figure-normal-retina.png');
  check('normal dpr 2: no page errors', retina.errors.length === 0, retina.errors.join(' | '));
  await retina.close();

  // ---------- small window: long channel names stay inside the label column ----------
  const small = await newPage({ width: 700, height: 760 }, 1, 'light');
  await openGenerated(small);
  await settle(small);
  await small.screenshot({ path: join(out, 'screen-small-light.png') });
  stats = await figureStats(small);
  check('small window: figure is exported with labels and time axis', stats.width === stats.expectedW && stats.labelInk > 50 && stats.timeInk > 8, JSON.stringify(stats));
  check('small window: trace axis times are real and labels fit', axisTimesOk(stats) && axisLayoutOk(stats), axisDetail(stats));
  await saveFigureImage(small, 'figure-small-light.png');
  const measurementProbe = await small.evaluate(() => {
    const measure = CanvasRenderingContext2D.prototype.measureText;
    const fill = CanvasRenderingContext2D.prototype.fillText;
    const texts = [];
    CanvasRenderingContext2D.prototype.measureText = function (text) {
      const metrics = measure.call(this, text);
      return typeof text === 'string' && text.startsWith('22:00:') ? { width: metrics.width + 0.75 } : metrics;
    };
    CanvasRenderingContext2D.prototype.fillText = function (text, x, y, maxWidth) {
      texts.push(String(text));
      return fill.call(this, text, x, y, maxWidth);
    };
    try {
      window.__leadline.makeFigure();
    } finally {
      CanvasRenderingContext2D.prototype.measureText = measure;
      CanvasRenderingContext2D.prototype.fillText = fill;
    }
    return texts;
  });
  const probeTimes = measurementProbe.filter((text) => text.startsWith('22:00'));
  check('small browser measurement differences keep whole timeline labels', measurementProbe.includes('22:00:30'), JSON.stringify(probeTimes));
  check('small window: no horizontal page scroll', await small.evaluate(() => document.documentElement.scrollWidth - window.innerWidth) <= 0);
  check('small window: no page errors', small.errors.length === 0, small.errors.join(' | '));
  await small.close();

  // ---------- phone ----------
  const phone = await newPage({ width: 390, height: 844 }, 2, 'light');
  await openGenerated(phone);
  await settle(phone);
  await phone.screenshot({ path: join(out, 'screen-phone-light.png') });
  stats = await figureStats(phone);
  check('phone: figure is exported with labels and time axis', stats.width === stats.expectedW && stats.labelInk > 30 && stats.timeInk > 4, JSON.stringify(stats));
  check('phone 390 px: trace axis times are real and labels do not overlap', axisTimesOk(stats) && axisLayoutOk(stats), axisDetail(stats));
  check('phone 390 px: the bottom settings line is present', stats.figureFacts === stats.factsExpected && stats.factsInk > 15, `${stats.figureFacts} / ink ${stats.factsInk}`);
  await saveFigureImage(phone, 'figure-phone-light.png');
  check('phone: no horizontal page scroll', await phone.evaluate(() => document.documentElement.scrollWidth - window.innerWidth) <= 0);
  const longFact = 'averylongfilenamewithoutanyspaces0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef.edf';
  const factProbe = await phone.evaluate((longFact) => {
    const api = window.__leadline;
    const old = api.state.winFacts;
    api.state.winFacts = [...old, { label: 'File', value: longFact }];
    const texts = [];
    const fill = CanvasRenderingContext2D.prototype.fillText;
    CanvasRenderingContext2D.prototype.fillText = function (text, x, y, maxWidth) {
      texts.push(String(text));
      return fill.call(this, text, x, y, maxWidth);
    };
    try {
      window.__leadline.makeFigure();
    } finally {
      CanvasRenderingContext2D.prototype.fillText = fill;
      api.state.winFacts = old;
    }
    return { joined: texts.join(''), tail: texts.slice(-12).join('\n') };
  }, longFact);
  check('a fact wider than the picture is written whole on wrapped lines', factProbe.joined.includes(longFact) && !factProbe.tail.includes('…'), factProbe.tail);
  check('phone: no page errors', phone.errors.length === 0, phone.errors.join(' | '));
  await phone.close();

  // A row name is still shortened with an ellipsis; only the facts line may break a long word.
  const sleepFigure = await newPage({ width: 390, height: 844 }, 2, 'light');
  await sleepFigure.click('.start-samples [data-sample="sleep"]');
  await ready(sleepFigure);
  await sleepFigure.waitForFunction(() => window.__leadline.state.specImage !== null || !document.getElementById('spec-empty').hidden, null, { timeout: 90000 });
  await settle(sleepFigure);
  const rowNames = await sleepFigure.evaluate(() => {
    const texts = [];
    const fill = CanvasRenderingContext2D.prototype.fillText;
    CanvasRenderingContext2D.prototype.fillText = function (text, x, y, maxWidth) {
      texts.push(String(text));
      return fill.call(this, text, x, y, maxWidth);
    };
    try {
      window.__leadline.makeFigure();
    } finally {
      CanvasRenderingContext2D.prototype.fillText = fill;
    }
    return texts;
  });
  check('sleep figure at 390 px keeps a row name readable without an ellipsis', rowNames.includes('submental') && !rowNames.includes('subme…'), JSON.stringify(rowNames.filter((x) => x.startsWith('sub') || x === 'EMG')));
  await saveFigureImage(sleepFigure, 'figure-sleep-phone.png');
  check('sleep figure phone: no page errors', sleepFigure.errors.length === 0, sleepFigure.errors.join(' | '));
  await sleepFigure.close();

  // ---------- a recording without scored stages: the hidden depth row keeps its place ----------
  const plain = await newPage({ width: 900, height: 760 }, 1, 'light');
  await openGenerated(plain, false);
  await settle(plain);
  await plain.screenshot({ path: join(out, 'screen-no-stages.png') });
  stats = await figureStats(plain);
  check('without a hypnogram: figure size and strips are correct', stats.width === stats.expectedW && stats.height === stats.expectedH && stats.timeInk > 8, JSON.stringify(stats));
  check('without a hypnogram: trace axis times are real', axisTimesOk(stats), axisDetail(stats));
  await saveFigureImage(plain, 'figure-no-stages.png');
  check('without a hypnogram: no page errors', plain.errors.length === 0, plain.errors.join(' | '));
  await plain.close();

  // ---------- clock edge cases: past midnight and an unknown calendar day ----------
  const midnight = await newPage({ width: 700, height: 760 }, 1, 'light');
  await openGenerated(midnight, true, false, '23.59.50');
  stats = await figureStats(midnight);
  check(
    'past midnight: trace axis times roll to the next clock day',
    axisTimesOk(stats) && stats.traceTicks.some((tick) => tick.text.startsWith('00:00:')),
    axisDetail(stats),
  );
  check('past midnight: no page errors', midnight.errors.length === 0, midnight.errors.join(' | '));
  await midnight.close();

  const unknownDay = await newPage({ width: 700, height: 760 }, 1, 'light');
  await openGenerated(unknownDay, true, false, '22.00.00', '00.00.00');
  stats = await figureStats(unknownDay);
  check('unknown recording day: trace axis still uses the clock times of the window', axisTimesOk(stats), axisDetail(stats));
  check('unknown recording day: no page errors', unknownDay.errors.length === 0, unknownDay.errors.join(' | '));
  await unknownDay.close();

  // ---------- privacy: changing only header fields and the file name changes no pixel ----------
  const privacyA = await newPage({ width: 700, height: 760 }, 1, 'light');
  await openGenerated(privacyA);
  const pngA = await privacyA.evaluate(() => window.__leadline.makeFigure().toDataURL('image/png'));
  await privacyA.close();
  const privacyB = await newPage({ width: 700, height: 760 }, 1, 'light');
  await openGenerated(privacyB, true, true);
  const pngB = await privacyB.evaluate(() => window.__leadline.makeFigure().toDataURL('image/png'));
  await privacyB.close();
  check('patient, birth, recording header fields and file name change no pixel', pngA === pngB);

  // ---------- dark preference pictures: Leadline currently declares a light color scheme ----------
  for (const [name, viewport, scale] of [
    ['normal', { width: 1440, height: 900 }, 1],
    ['small', { width: 700, height: 760 }, 1],
    ['phone', { width: 390, height: 844 }, 2],
  ]) {
    const dark = await newPage(viewport, scale, 'dark');
    await openGenerated(dark);
    await settle(dark);
    await dark.screenshot({ path: join(out, `screen-${name}-dark-preference.png`) });
    await saveFigureImage(dark, `figure-${name}-dark-preference.png`);
    check(`${name} dark preference: no page errors`, dark.errors.length === 0, dark.errors.join(' | '));
    await dark.close();
  }
} finally {
  await browser.close();
  await new Promise((r) => server.httpServer.close(r));
}
const failed = results.filter((r) => !r.ok).length;
console.log(`${results.length - failed} of ${results.length} checks passed`);
process.exit(failed ? 1 : 0);
