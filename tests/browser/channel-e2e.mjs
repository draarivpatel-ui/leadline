// End-to-end checks of per-row scales and bad channel marks on the BUILT app.
// Usage: node tests/browser/channel-e2e.mjs [outDir]   (run `npx vite build` first)
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { preview } from 'vite';
import { chromium } from 'playwright-core';

const out = process.argv[2] ?? '.scratch/channel-review';
mkdirSync(out, { recursive: true });
const PORT = 5197;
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

async function newPage(viewport, scale = 1, touch = false, initScript = null) {
  const ctx = await browser.newContext({
    viewport,
    deviceScaleFactor: scale,
    reducedMotion: 'reduce',
    acceptDownloads: true,
    ...(touch ? { hasTouch: true, isMobile: true } : {}),
  });
  if (initScript) await ctx.addInitScript(initScript);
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

/** A plain EDF. The default is one minute with three EEG rows and one slow oximetry row; the wide form adds BioSemi rows. */
function channelEdf(count = 4, records = 60, labelFor = null, rate = 100, ampFor = null) {
  const f = (v, w) => String(v).padEnd(w, ' ').slice(0, w);
  const first = [
    { label: labelFor?.(0) ?? 'Fp1', unit: 'uV', spr: rate, pmin: -100, pmax: 100, phase: 0 },
    { label: labelFor?.(1) ?? 'F3', unit: 'uV', spr: rate, pmin: -100, pmax: 100, phase: 1 },
    { label: labelFor?.(2) ?? 'C3', unit: 'uV', spr: rate, pmin: -100, pmax: 100, phase: 2 },
    { label: labelFor?.(3) ?? 'SpO2', unit: '%', spr: 10, pmin: 0, pmax: 100, phase: 3, slow: true },
  ];
  if (labelFor) {
    for (const signal of first.slice(0, 3)) signal.spr = 200;
    first[3] = { label: labelFor(3), unit: 'uV', spr: 200, pmin: -100, pmax: 100, phase: 3 };
  }
  const signals = [...first];
  for (let index = signals.length; index < count; index++) signals.push({ label: labelFor?.(index) ?? `A${index + 1}`, unit: 'uV', spr: labelFor ? 200 : rate, pmin: -100, pmax: 100, phase: index });
  signals.length = count;
  const n = signals.length;
  const head =
    f(0, 8) + f('X X X X', 80) + f('Startdate 01-JAN-2020 X X X', 80) + '01.01.2022.00.00' + f(256 * (n + 1), 8) + f('', 44) + f(records, 8) + f(1, 8) + f(n, 4) +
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
  for (let r = 0; r < records; r++) {
    for (const [index, s] of signals.entries()) {
      const bytes = Buffer.alloc(2 * s.spr);
      for (let k = 0; k < s.spr; k++) {
        const t = r + k / s.spr;
        const value = s.slow ? 95 + 2 * Math.sin(2 * Math.PI * 0.1 * t) : ampFor?.(index, t) ?? 35 * Math.sin(2 * Math.PI * (4 + index) * t + s.phase);
        const digital = Math.round((value - s.pmin) / (s.pmax - s.pmin) * 65535 - 32768);
        bytes.writeInt16LE(Math.max(-32768, Math.min(32767, digital)), 2 * k);
      }
      parts.push(bytes);
    }
  }
  return Buffer.concat(parts);
}

async function openGenerated(page) {
  await page.setInputFiles('#file-input', { name: 'channels.edf', mimeType: 'application/octet-stream', buffer: channelEdf() });
  await ready(page);
  await page.waitForFunction(() => window.__leadline.state.spec !== null || !document.getElementById('spec-empty').hidden, null, { timeout: 60000 });
  await settle(page);
}

async function openGenerated64(page) {
  await page.setInputFiles('#file-input', { name: 'channels64.edf', mimeType: 'application/octet-stream', buffer: channelEdf(64, 5) });
  await ready(page);
  await settle(page);
}

async function openGeneratedLong17(page) {
  const labelFor = (index) => `EEG Fp${String(index + 1).padStart(2, '0')}-REF`;
  await page.setInputFiles('#file-input', { name: 'channels-long17.edf', mimeType: 'application/octet-stream', buffer: channelEdf(17, 5, labelFor) });
  await ready(page);
  await settle(page);
}

async function openGeneratedLong64(page) {
  const labelFor = (index) => `EEG Fp${String(index + 1).padStart(2, '0')}-REF`;
  await page.setInputFiles('#file-input', { name: 'channels-long64.edf', mimeType: 'application/octet-stream', buffer: channelEdf(64, 5, labelFor) });
  await ready(page);
  await settle(page);
}

const toolsState = (page) => page.locator('#viewer > .row-tools').evaluate((el) => ({
  visibility: getComputedStyle(el).visibility,
  rect: (() => { const r = el.getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height }; })(),
}));

const rowState = (page) => page.evaluate(() => {
  const rows = [...document.querySelectorAll('#labels .row-label')];
  const state = window.__leadline.state;
  const note = document.getElementById('power-bad-note');
  const empty = document.getElementById('power-empty');
  const tags = rows.map((row) => row.querySelector('.tag').textContent);
  return {
    gains: state.channelGain ? [...state.channelGain.values()] : [],
    badRows: tags.filter((tag) => tag.includes('bad')).length,
    storedRows: state.badChannels?.size ?? 0,
    storedElectrodes: state.badElectrodes?.size ?? 0,
    resetHidden: document.getElementById('reset-rows')?.hidden ?? true,
    tags,
    scales: rows.map((row) => row.querySelector('.scale').textContent),
    values: rows.map((row) => row.querySelector('.val').textContent),
    aria: rows.map((row) => row.getAttribute('aria-label')),
    tabStops: rows.map((row) => row.tabIndex),
    active: rows.findIndex((row) => row === document.activeElement || row.contains(document.activeElement)),
    powerOptions: [...document.getElementById('power-channels').options].map((o) => o.textContent),
    powerSelected: [...document.getElementById('power-channels').options].filter((o) => o.selected).map((o) => o.textContent),
    titles: rows.map((row) => row.querySelector('.name').title),
    labelsTabIndex: document.getElementById('labels').tabIndex,
    powerNoteHidden: note?.hidden ?? true,
    powerNote: note?.textContent ?? '',
    powerEmptyHidden: empty?.hidden ?? true,
    powerEmpty: empty?.textContent ?? '',
  };
});

const overlap = (a, b) => a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;

const figureTexts = (page) => page.evaluate(() => {
  const texts = [];
  const fill = CanvasRenderingContext2D.prototype.fillText;
  CanvasRenderingContext2D.prototype.fillText = function (text, x, y, maxWidth) {
    texts.push(String(text));
    return fill.call(this, text, x, y, maxWidth);
  };
  try {
    window.__leadline.makeFigure();
    return texts;
  } finally {
    CanvasRenderingContext2D.prototype.fillText = fill;
  }
});

const layoutProbe = (page) => page.evaluate(() => {
  const wrap = document.getElementById('traces-wrap');
  const area = wrap.getBoundingClientRect();
  const rows = [...document.querySelectorAll('#labels .row-label')];
  return {
    height: Math.round(area.height),
    visibleRows: rows.filter((row) => {
      const r = row.getBoundingClientRect();
      return r.bottom > area.top && r.top < area.bottom;
    }).length,
    resetHidden: document.getElementById('reset-rows').hidden,
    resetInFile: document.getElementById('pane-file').contains(document.getElementById('reset-rows')),
    topHeight: Math.round(document.querySelector('.bar').getBoundingClientRect().height),
  };
});


async function pressBadOnRow(page, index) {
  const generation = await page.evaluate(() => window.__leadline.state.settingsGen);
  await page.locator('#labels .row-label').nth(index).evaluate((el) => el.focus());
  await page.keyboard.press('b');
  await page.waitForFunction(
    (g) => window.__leadline.state.settingsGen > g && window.__leadline.ready && !window.__leadline.state.rescale,
    generation,
    { timeout: 20000 },
  );
  await settle(page);
}

async function switchMontageOnPage(page, value, rows) {
  const generation = await page.evaluate(() => window.__leadline.state.settingsGen);
  await page.selectOption('#montage', value);
  await page.waitForFunction(
    ([g, n]) => window.__leadline.state.settingsGen > g && window.__leadline.ready && window.__leadline.state.win?.channels.length === n,
    [generation, rows],
    { timeout: 20000 },
  );
  await settle(page);
}

async function rowNameTraceSamples(page, action) {
  await page.evaluate(() => {
    window.__rowNameTraceSamples = [];
    window.__rowNameTraceTimer = setInterval(() => {
      const rows = [...document.querySelectorAll('#labels .row-label')];
      window.__rowNameTraceSamples.push({
        rowNames: rows.map((row) => row.querySelector('.name').textContent),
        windowLabels: window.__leadline.state.win?.channels.map((c) => c.label) ?? [],
        scales: rows.map((row) => row.querySelector('.scale').textContent),
        aria: rows.map((row) => row.getAttribute('aria-label')),
      });
    }, 20);
  });
  await action();
  return page.evaluate(() => {
    clearInterval(window.__rowNameTraceTimer);
    return window.__rowNameTraceSamples;
  });
}

const rowNameTraceProblem = (samples) => samples.map((sample, index) => ({ sample, index })).find(({ sample }) =>
  sample.rowNames.length !== sample.windowLabels.length ||
  sample.rowNames.some((name, i) => name !== sample.windowLabels[i]) ||
  sample.scales.some((text) => !text) ||
  sample.aria.some((text) => !text),
);

function traceMeasure(page, rowIndex) {
  return page.evaluate((row) => {
    const state = window.__leadline.state;
    const canvas = document.getElementById('traces');
    const ctx = canvas.getContext('2d');
    const rowH = document.querySelector('.row-label').getBoundingClientRect().height;
    const y0 = Math.max(0, Math.floor(row * rowH));
    const y1 = Math.min(canvas.height, Math.ceil((row + 1) * rowH));
    const image = ctx.getImageData(0, y0, canvas.width, Math.max(1, y1 - y0)).data;
    const inkColor = getComputedStyle(document.documentElement).getPropertyValue('--ink').trim();
    const ink = [1, 3, 5].map((i) => Number.parseInt(inkColor.slice(i, i + 2), 16));
    let lo = Infinity;
    let hi = -Infinity;
    let count = 0;
    for (let y = 0; y < y1 - y0; y++) {
      for (let x = 2; x < canvas.width - 2; x++) {
        const at = (y * canvas.width + x) * 4;
        const close = Math.abs(image[at] - ink[0]) + Math.abs(image[at + 1] - ink[1]) + Math.abs(image[at + 2] - ink[2]) < 18 && image[at + 3] > 240;
        if (!close) continue;
        lo = Math.min(lo, y);
        hi = Math.max(hi, y);
        count++;
      }
    }
    const c = state.win.channels[row];
    let vlo = Infinity;
    let vhi = -Infinity;
    for (const v of c.data) {
      if (!Number.isFinite(v)) continue;
      vlo = Math.min(vlo, v);
      vhi = Math.max(vhi, v);
    }
    const scale = state.scales[row];
    const scaleText = [...document.querySelectorAll('.row-label')].flatMap((el) => [el.querySelector('.scale')?.textContent ?? '', el.querySelector('.val')?.textContent ?? '']).join(' ');
    const printed = (scaleText.match(/\d+(?:[.,]\d+)?/) ? Number.parseFloat(scaleText.match(/\d+(?:[.,]\d+)?/)[0].replace(',', '.')) : Number.NaN);
    return {
      pixels: count ? hi - lo + 1 : 0,
      expected: (vhi - vlo) / scale * (rowH / 2),
      scale,
      printed,
      scaleText,
      rowH,
      amplitude: vhi - vlo,
      count,
    };
  }, rowIndex);
}

try {
  const page = await newPage({ width: 1440, height: 900 });
  await openGenerated(page);
  const initial = await rowState(page);
  check(
    'channels open with the shared scale, no bad marks, one tab stop and the reset action hidden',
    initial.gains.length === 0 && initial.badRows === 0 && initial.storedRows === 0 && initial.storedElectrodes === 0 && initial.resetHidden && initial.tags.every((tag) => !tag.includes('bad')) && initial.powerOptions.join() === 'Fp1,F3,C3' && initial.tabStops.filter((v) => v === 0).length === 1 && initial.tabStops[0] === 0 && initial.labelsTabIndex === -1,
    JSON.stringify(initial),
  );

  // Mouse dragging still scales a row: upward movement makes it larger.
  const rowBox = await page.locator('#labels .row-label').nth(2).boundingBox();
  await page.mouse.move(rowBox.x + 12, rowBox.y + rowBox.height / 2);
  await page.mouse.down();
  await page.mouse.move(rowBox.x + 12, rowBox.y + rowBox.height / 2 - 24, { steps: 5 });
  await page.mouse.up();
  await settle(page);
  const afterDrag = await rowState(page);
  check(
    'mouse drag raises one channel by 1.5',
    afterDrag.gains.length === 1 && Math.abs(afterDrag.gains[0] - 1.5) < 1e-9 && afterDrag.scales[2] !== initial.scales[2] && afterDrag.scales[0] === initial.scales[0],
    JSON.stringify({ before: initial.scales, after: afterDrag.scales, gains: afterDrag.gains }),
  );

  // Hover shows the row tools, and the plus button raises only the first row.
  await page.hover('#labels .row-label');
  const toolCount = await page.locator('#viewer > .row-tools .row-tool').count();
  check('hovering a row shows three whole controls', toolCount === 3, `count ${toolCount}`);
  if (toolCount) await page.click('#viewer > .row-tools .row-larger');
  const afterMouse = await rowState(page);
  check(
    'mouse plus raises one channel by 1.5 and writes its own amplitude',
    afterMouse.gains.length === 2 && afterMouse.gains.filter((gain) => Math.abs(gain - 1.5) < 1e-9).length === 2 && afterMouse.scales[0] !== initial.scales[0] && afterMouse.scales[1] === initial.scales[1] && !afterMouse.resetHidden,
    JSON.stringify({ before: initial.scales, after: afterMouse.scales, gains: afterMouse.gains }),
  );

  // Roving keyboard: arrows move between rows, minus scales, B marks, and focus stays on the row.
  await page.locator('#labels .row-label').nth(0).evaluate((el) => el.focus());
  await page.keyboard.press('ArrowDown');
  await settle(page);
  const afterArrow = await rowState(page);
  check(
    'Arrow Down moves to the next channel without changing its scale',
    afterArrow.active === 1 && afterArrow.tabStops.filter((v) => v === 0).length === 1 && afterArrow.tabStops[1] === 0 && afterArrow.gains.length === afterMouse.gains.length && afterArrow.scales[1] === initial.scales[1],
    JSON.stringify({ active: afterArrow.active, tabStops: afterArrow.tabStops, gains: afterArrow.gains, scales: afterArrow.scales }),
  );
  await page.keyboard.press('-');
  await page.keyboard.press('b');
  await settle(page);
  const afterKeys = await rowState(page);
  const secondGain = afterKeys.gains.find((gain) => Math.abs(gain - 2 / 3) < 1e-9);
  check(
    'minus lowers another channel and B marks its electrode bad while focus stays',
    Boolean(secondGain) && afterKeys.active === 1 && afterKeys.storedElectrodes === 1 && afterKeys.badRows === 1 && afterKeys.tags[1].includes('bad') && afterKeys.aria[1].includes('bad') && afterKeys.scales[1] !== initial.scales[1],
    JSON.stringify({ gains: afterKeys.gains, tags: afterKeys.tags, aria: afterKeys.aria[1], scales: afterKeys.scales, active: afterKeys.active, storedElectrodes: afterKeys.storedElectrodes }),
  );
  check(
    'the Power panel leaves the bad channel out and says so',
    afterKeys.powerOptions.join() === 'Fp1,C3' && !afterKeys.powerNoteHidden && afterKeys.powerNote === 'One bad channel is left out of Power comparisons.',
    JSON.stringify({ options: afterKeys.powerOptions, note: afterKeys.powerNote }),
  );

  // In an average-reference montage the same electrode mark rebuilds only the reference, not the rows or scale.
  const switchMontage = async (value, rows) => {
    const generation = await page.evaluate(() => window.__leadline.state.settingsGen);
    await page.selectOption('#montage', value);
    await page.waitForFunction(
      ([g, n]) => window.__leadline.state.settingsGen > g && window.__leadline.ready && window.__leadline.state.win?.channels.length === n,
      [generation, rows],
      { timeout: 20000 },
    );
    await settle(page);
  };
  const averageProbe = () => page.evaluate(() => ({
    hidden: document.getElementById('average-bad-note').hidden,
    text: document.getElementById('average-bad-note').textContent,
    start: window.__leadline.state.start,
    span: window.__leadline.state.span,
    scrollTop: document.getElementById('traces-wrap').scrollTop,
    scales: [...window.__leadline.state.scales],
    data: window.__leadline.state.win?.channels.map((c) => Array.from(c.data.slice(0, 24))) ?? [],
  }));
  const pressBadAndWait = async () => {
    const generation = await page.evaluate(() => window.__leadline.state.settingsGen);
    await page.keyboard.press('b');
    await page.waitForFunction(
      (g) => window.__leadline.state.settingsGen > g && window.__leadline.ready && !window.__leadline.state.rescale,
      generation,
      { timeout: 20000 },
    );
    await settle(page);
  };
  const sameGeometry = (a, b) => a.start === b.start && a.span === b.span && a.scrollTop === b.scrollTop;
  const dataDistance = (a, b) => Math.max(...a.data.flatMap((row, r) => row.map((v, k) => Math.abs(v - (b.data[r]?.[k] ?? Number.NaN)))), 0);
  await switchMontage('average', 3);
  const averageUse = await averageProbe();
  check(
    'the File panel says a bad channel is left out of the average reference',
    !averageUse.hidden && averageUse.text === 'The bad channel is left out of the average reference.',
    JSON.stringify({ hidden: averageUse.hidden, text: averageUse.text }),
  );

  await page.locator('#labels .row-label').nth(1).evaluate((el) => el.focus());
  await pressBadAndWait();
  const averageCleared = await averageProbe();
  check(
    'clearing a bad mark with the average open redraws the reference without moving the page',
    averageCleared.hidden && dataDistance(averageCleared, averageUse) > 1e-3 && sameGeometry(averageCleared, averageUse),
    JSON.stringify({ distance: dataDistance(averageCleared, averageUse), before: { start: averageUse.start, span: averageUse.span, scrollTop: averageUse.scrollTop, scales: averageUse.scales }, after: { start: averageCleared.start, span: averageCleared.span, scrollTop: averageCleared.scrollTop, scales: averageCleared.scales }, note: averageCleared.text }),
  );
  await pressBadAndWait();
  const averageMarkedAgain = await averageProbe();
  check(
    'marking the channel bad again restores the bad-free reference without moving the page',
    !averageMarkedAgain.hidden && averageMarkedAgain.text === 'The bad channel is left out of the average reference.' && dataDistance(averageMarkedAgain, averageUse) < 1e-3 && sameGeometry(averageMarkedAgain, averageUse),
    JSON.stringify({ distance: dataDistance(averageMarkedAgain, averageUse), note: averageMarkedAgain.text, scales: averageMarkedAgain.scales, first: averageUse.scales }),
  );

  // A 128 Hz file keeps the bad-mark message: the skipped 70 Hz low-pass must not cover it.
  const hz128 = await newPage({ width: 1440, height: 900 });
  await hz128.setInputFiles('#file-input', { name: 'channels128.edf', mimeType: 'application/octet-stream', buffer: channelEdf(4, 5, null, 128) });
  await ready(hz128);
  await settle(hz128);
  await switchMontageOnPage(hz128, 'average', 3);
  await hz128.evaluate(() => { document.getElementById('busy').hidden = true; });
  await pressBadOnRow(hz128, 1);
  const markToast = await hz128.evaluate(() => ({ hidden: document.getElementById('busy').hidden, text: document.getElementById('busy').textContent }));
  await pressBadOnRow(hz128, 1);
  const clearToast = await hz128.evaluate(() => ({ hidden: document.getElementById('busy').hidden, text: document.getElementById('busy').textContent }));
  check(
    'a 128 Hz file keeps bad-mark messages over the skipped low-pass notice',
    markToast.hidden && !clearToast.hidden && clearToast.text.includes('Cleared the bad mark') && !clearToast.text.includes('Low-pass'),
    JSON.stringify({ markToast, clearToast }),
  );
  await hz128.close();

  // A broken channel fifty times larger than the others is measured again when it leaves the average.
  const fitPage = await newPage({ width: 1440, height: 900 });
  const imbalance = (index, t) => (index === 0 ? 95 : 1.9) * Math.sin(2 * Math.PI * (5 + index) * t + index);
  await fitPage.setInputFiles('#file-input', { name: 'broken50.edf', mimeType: 'application/octet-stream', buffer: channelEdf(4, 20, null, 100, imbalance) });
  await ready(fitPage);
  await settle(fitPage);
  await switchMontageOnPage(fitPage, 'average', 3);
  const beforeFit = await traceMeasure(fitPage, 1);
  await pressBadOnRow(fitPage, 0);
  const afterFit = await traceMeasure(fitPage, 1);
  const fitScaleMatches = (m) => Number.isFinite(m.printed) && Math.abs(m.printed - m.scale) <= Math.max(0.51, m.scale * 0.03);
  const fitPixelsMatch = (m) => m.expected > 0 && m.pixels / m.expected > 0.55 && m.pixels / m.expected < 1.45;
  const stalePixels = afterFit.amplitude / beforeFit.scale * (afterFit.rowH / 2);
  check(
    'a 50 times larger broken channel is refitted after its average mark, with the printed scale matching the drawn height',
    fitScaleMatches(beforeFit) && fitScaleMatches(afterFit) && fitPixelsMatch(beforeFit) && fitPixelsMatch(afterFit) &&
      afterFit.scale < beforeFit.scale / 5 && afterFit.pixels > stalePixels * 3 + 2,
    JSON.stringify({ beforeFit, afterFit, stalePixels }),
  );
  await fitPage.close();

  // One good average row is named as flat, is not offered as a Power number, and Save refuses an undrawn reference.
  const flatPage = await newPage({ width: 1440, height: 900 });
  await flatPage.setInputFiles('#file-input', { name: 'onegood.edf', mimeType: 'application/octet-stream', buffer: channelEdf() });
  await ready(flatPage);
  await settle(flatPage);
  await switchMontageOnPage(flatPage, 'average', 3);
  await pressBadOnRow(flatPage, 0);
  await pressBadOnRow(flatPage, 1);
  const oneGood = await flatPage.evaluate(() => ({
    note: document.getElementById('average-bad-note').textContent,
    toast: document.getElementById('busy').textContent,
    powerOptions: [...document.getElementById('power-channels').options].map((o) => o.textContent),
    powerNote: document.getElementById('power-bad-note').textContent,
    powerEmpty: document.getElementById('power-empty').textContent,
  }));
  check(
    'one good average row is said to be flat and is left out of Power',
    oneGood.note.includes('so it is drawn flat') && oneGood.toast.includes('so it is drawn flat') && oneGood.powerOptions.length === 0 &&
      oneGood.powerNote.includes('one good average row is flat') && oneGood.powerEmpty.includes('one good average row is flat'),
    JSON.stringify(oneGood),
  );
  await flatPage.evaluate(() => {
    const eeg = window.__leadline.eeg;
    const original = eeg.setSettings.bind(eeg);
    eeg.setSettings = (patch) => new Promise((resolve, reject) => setTimeout(() => original(patch).then(resolve, reject), 500));
  });
  await flatPage.locator('#labels .row-label').nth(1).evaluate((el) => el.focus());
  await flatPage.keyboard.press('b');
  await flatPage.waitForTimeout(60);
  await flatPage.click('#save-figure');
  const saveToast = await flatPage.locator('#busy').textContent();
  check('Save picture refuses a reference change that is not drawn yet', saveToast?.includes('The traces are still loading') === true, JSON.stringify({ saveToast }));
  await ready(flatPage);
  await flatPage.close();

  // While a reference spectrogram is still being read, the saved picture says so instead of showing an empty lane unexplained.
  const specFactPage = await newPage({ width: 1440, height: 900 });
  await openGenerated(specFactPage);
  await switchMontageOnPage(specFactPage, 'average', 3);
  await specFactPage.waitForFunction(() => window.__leadline.state.spec !== null, null, { timeout: 20000 });
  await specFactPage.evaluate(() => {
    const eeg = window.__leadline.eeg;
    const original = eeg.spectrogram.bind(eeg);
    window.__specFactReleases = [];
    eeg.spectrogram = (request) => original(request).then((tile) => new Promise((resolve) => window.__specFactReleases.push(() => resolve(tile))));
  });
  await pressBadOnRow(specFactPage, 1);
  await specFactPage.waitForFunction(() => window.__specFactReleases.length > 0, null, { timeout: 20000 });
  const readingFact = await specFactPage.evaluate(() => window.__leadline.makeFigure().figureFacts ?? '');
  check(
    'a saved picture says Spectrogram still being read while the reference spectrogram is rebuilt',
    readingFact.includes('Spectrogram still being read'),
    readingFact,
  );
  await specFactPage.evaluate(() => window.__specFactReleases.splice(0).forEach((release) => release()));
  await specFactPage.waitForFunction(() => window.__leadline.state.spec !== null, null, { timeout: 20000 });
  await specFactPage.close();

  // When every average channel is bad, the rows are recorded signals and their names lose -Avg everywhere the montage row name appears.
  const allBadNamesPage = await newPage({ width: 1440, height: 900 });
  await openGenerated(allBadNamesPage);
  await switchMontageOnPage(allBadNamesPage, 'average', 3);
  for (const row of [0, 1]) await pressBadOnRow(allBadNamesPage, row);
  await allBadNamesPage.evaluate(() => {
    const eeg = window.__leadline.eeg;
    const original = eeg.readWindow.bind(eeg);
    eeg.readWindow = (request) => new Promise((resolve, reject) => setTimeout(() => original(request).then(resolve, reject), 500));
  });
  const markSamples = await rowNameTraceSamples(allBadNamesPage, () => pressBadOnRow(allBadNamesPage, 2));
  const markProblem = rowNameTraceProblem(markSamples);
  check(
    'a slowed all-bad average mark never shows a new row name beside an old trace or blanks row scales',
    markSamples.length > 3 && !markProblem,
    JSON.stringify({ samples: markSamples.length, problem: markProblem }),
  );
  const allBadNames = await allBadNamesPage.evaluate(() => ({
    rowNames: [...document.querySelectorAll('#labels .row-label .name')].map((el) => el.textContent),
    windowLabels: window.__leadline.state.win?.channels.map((c) => c.label) ?? [],
    specOptions: [...document.getElementById('spec-channel').options].map((o) => o.textContent),
    powerOptions: [...document.getElementById('power-channels').options].map((o) => o.textContent),
    powerEmpty: document.getElementById('power-empty').textContent,
    averageNote: document.getElementById('average-bad-note').textContent,
    figureFacts: window.__leadline.makeFigure().figureFacts ?? '',
  }));
  const recordedNames = allBadNames.rowNames.join() === 'Fp1,F3,C3' && allBadNames.windowLabels.join() === 'Fp1,F3,C3';
  check(
    'an all-bad average uses recorded row names in rows, pickers and the saved picture',
    recordedNames && allBadNames.specOptions.join() === 'Fp1 (bad),F3 (bad),C3 (bad)' && allBadNames.specOptions.every((name) => !name.includes('-Avg')) && allBadNames.powerOptions.length === 0 &&
      allBadNames.powerEmpty.includes('Every usable EEG or EOG channel is marked bad') &&
      allBadNames.averageNote.includes('as recorded') &&
      allBadNames.figureFacts.includes('Bad channels 3 marked: #1 Fp1, #2 F3, #3 C3') &&
      !allBadNames.figureFacts.includes('-Avg'),
    JSON.stringify(allBadNames),
  );
  const clearSamples = await rowNameTraceSamples(allBadNamesPage, () => pressBadOnRow(allBadNamesPage, 2));
  const clearProblem = rowNameTraceProblem(clearSamples);
  const clearedNames = await allBadNamesPage.evaluate(() => [...document.querySelectorAll('#labels .row-label .name')].map((el) => el.textContent).join());
  check(
    'a slowed cleared average mark never shows an average row name beside a recorded trace or blanks row scales',
    clearSamples.length > 3 && !clearProblem && clearedNames === 'Fp1-Avg,F3-Avg,C3-Avg',
    JSON.stringify({ samples: clearSamples.length, problem: clearProblem, clearedNames }),
  );
  await allBadNamesPage.close();

  // Dropping a file that does not replace the recording does not cancel an average update already under way.
  const dropRacePage = await newPage({ width: 1440, height: 900 });
  await openGenerated(dropRacePage);
  await switchMontageOnPage(dropRacePage, 'average', 3);
  for (const row of [0, 1]) await pressBadOnRow(dropRacePage, row);
  await dropRacePage.evaluate(() => {
    const data = new DataTransfer();
    data.items.add(new File([new Uint8Array([1, 2, 3])], 'broken.edf'));
    document.querySelectorAll('.row-label')[2].dispatchEvent(new KeyboardEvent('keydown', { key: 'b', bubbles: true }));
    window.dispatchEvent(new DragEvent('drop', { dataTransfer: data }));
  });
  await ready(dropRacePage);
  await settle(dropRacePage);
  const dropRace = await dropRacePage.evaluate(() => ({
    rowNames: [...document.querySelectorAll('#labels .row-label .name')].map((el) => el.textContent),
    windowLabels: window.__leadline.state.win?.channels.map((c) => c.label) ?? [],
    note: document.getElementById('average-bad-note').textContent,
    toast: document.getElementById('busy').textContent,
  }));
  check(
    'a broken dropped file keeps the finishing all-bad average answer',
    dropRace.rowNames.join() === 'Fp1,F3,C3' && dropRace.windowLabels.join() === 'Fp1,F3,C3' && dropRace.note.includes('as recorded') && dropRace.toast.includes('could not be opened'),
    JSON.stringify(dropRace),
  );
  await dropRacePage.close();

  // A bad-mark message stops the old spectrogram before the new reference read has even begun.
  const cancelPage = await newPage({ width: 1440, height: 900 });
  await cancelPage.setInputFiles('#file-input', { name: 'spectrogram-cancel.edf', mimeType: 'application/octet-stream', buffer: channelEdf(4, 20000) });
  await ready(cancelPage);
  await cancelPage.evaluate(() => {
    const eeg = window.__leadline.eeg;
    const original = eeg.spectrogram.bind(eeg);
    window.__specCancelError = '';
    eeg.spectrogram = (request) => {
      const promise = original(request);
      promise.catch((e) => { window.__specCancelError = e?.name || String(e); });
      return promise;
    };
  });
  await switchMontageOnPage(cancelPage, 'average', 3);
  const cancelGeneration = await cancelPage.evaluate(() => {
    const eeg = window.__leadline.eeg;
    const original = eeg.setSettings.bind(eeg);
    window.__settingsAnswered = false;
    eeg.setSettings = (patch) => new Promise((resolve, reject) => setTimeout(() => original(patch).then((value) => {
      window.__settingsAnswered = true;
      resolve(value);
    }, reject), 500));
    return window.__leadline.state.settingsGen;
  });
  await cancelPage.locator('#labels .row-label').nth(1).evaluate((el) => el.focus());
  await cancelPage.keyboard.press('b');
  await cancelPage.waitForFunction(() => window.__specCancelError === 'AbortError', null, { timeout: 5000 });
  const cancelEarly = await cancelPage.evaluate((generation) => ({
    generation,
    currentGeneration: window.__leadline.state.settingsGen,
    error: window.__specCancelError,
    settingsAnswered: window.__settingsAnswered,
  }), cancelGeneration);
  check(
    'marking a bad average channel cancels the old spectrogram before the settings answer',
    cancelEarly.error === 'AbortError' && cancelEarly.currentGeneration > cancelEarly.generation && cancelEarly.settingsAnswered === false,
    JSON.stringify(cancelEarly),
  );
  await ready(cancelPage);
  await cancelPage.close();

  // Marks made before the montage change are announced when Average is chosen.
  const switchNotice = await newPage({ width: 1440, height: 900 });
  await switchNotice.setInputFiles('#file-input', { name: 'switchnotice.edf', mimeType: 'application/octet-stream', buffer: channelEdf() });
  await ready(switchNotice);
  await settle(switchNotice);
  for (const row of [0, 1]) {
    await switchNotice.locator('#labels .row-label').nth(row).evaluate((el) => el.focus());
    await switchNotice.keyboard.press('b');
    await settle(switchNotice);
  }
  await switchMontageOnPage(switchNotice, 'average', 3);
  const montageToast = await switchNotice.locator('#busy').textContent();
  check('switching to Average with one good channel says that it is drawn flat', montageToast?.includes('One good channel is left in the average reference, so it is drawn flat.') === true, JSON.stringify({ montageToast }));
  await switchNotice.close();

  // In bipolar montages the same electrode mark makes every pair using F3 bad, and Power tells the truth.
  await switchMontage('bipolar', 2);
  const bipolar = await rowState(page);
  check(
    'a bad electrode marks every bipolar pair using it and Power leaves those pairs out',
    bipolar.badRows === 2 && bipolar.tags.every((tag) => tag.includes('bad')) && bipolar.powerOptions.length === 0 && bipolar.powerNote === '2 bad channels are left out of Power comparisons.' && !bipolar.powerEmptyHidden && bipolar.powerEmpty === 'Every usable EEG or EOG channel is marked bad.',
    JSON.stringify({ tags: bipolar.tags, options: bipolar.powerOptions, note: bipolar.powerNote, empty: bipolar.powerEmpty }),
  );
  check(
    'inherited bad rows say which electrode they are bad through',
    bipolar.titles.every((title) => title.includes('through electrode F3')),
    JSON.stringify({ titles: bipolar.titles }),
  );
  await page.locator('#labels .row-label').nth(0).evaluate((el) => el.focus());
  await settle(page);
  const electrodeAction = await page.locator('#viewer > .row-tools .row-bad').getAttribute('aria-label');
  check(
    'the pair bad button names the electrode it will clear',
    electrodeAction === 'Clear the bad mark from electrode F3',
    JSON.stringify({ electrodeAction }),
  );
  await page.keyboard.press('b');
  await settle(page);
  const bipolarCleared = await rowState(page);
  check(
    'clearing on the pair clears the electrode mark everywhere',
    bipolarCleared.badRows === 0 && bipolarCleared.storedElectrodes === 0 && bipolarCleared.powerOptions.join() === 'Fp1-F3,F3-C3' && bipolarCleared.powerNoteHidden,
    JSON.stringify({ tags: bipolarCleared.tags, options: bipolarCleared.powerOptions, storedElectrodes: bipolarCleared.storedElectrodes, noteHidden: bipolarCleared.powerNoteHidden }),
  );
  await page.keyboard.press('b');
  await settle(page);
  const pairOnly = await rowState(page);
  check(
    'a bipolar pair can still be marked on its own',
    pairOnly.badRows === 1 && pairOnly.tags[0].includes('bad') && !pairOnly.tags[1].includes('bad') && pairOnly.storedRows === 1 && pairOnly.powerOptions.join() === 'F3-C3',
    JSON.stringify({ tags: pairOnly.tags, storedRows: pairOnly.storedRows, options: pairOnly.powerOptions }),
  );
  await page.keyboard.press('b');
  await settle(page);

  // Clearing the electrode in the pair means the referential electrode is clear too.
  await switchMontage('referential', 4);
  const referentialClear = await rowState(page);
  check(
    'the referential electrode is clear after clearing it from the pair',
    referentialClear.badRows === 0 && referentialClear.storedElectrodes === 0 && referentialClear.powerOptions.join() === 'Fp1,F3,C3',
    JSON.stringify({ tags: referentialClear.tags, options: referentialClear.powerOptions, storedElectrodes: referentialClear.storedElectrodes }),
  );

  // Mark F3 again for the export check. Per-row gains survive the montage round trip.
  await page.locator('#labels .row-label').nth(1).evaluate((el) => el.focus());
  await page.keyboard.press('b');
  await settle(page);
  const exportState = await rowState(page);
  const exportProbe = await page.evaluate(() => {
    const texts = [];
    const fill = CanvasRenderingContext2D.prototype.fillText;
    CanvasRenderingContext2D.prototype.fillText = function (text, x, y, maxWidth) {
      texts.push(String(text));
      return fill.call(this, text, x, y, maxWidth);
    };
    try {
      const canvas = window.__leadline.makeFigure();
      return { texts, facts: canvas.figureFacts ?? '' };
    } finally {
      CanvasRenderingContext2D.prototype.fillText = fill;
    }
  });
  check(
    'the exported picture shows the per-row scales, the bad tag and the facts',
    exportProbe.texts.includes(exportState.scales[0]) && exportProbe.texts.includes(exportState.scales[1]) && exportProbe.texts.some((text) => text.split(/\s+/).includes('bad')) && exportProbe.facts.includes('Row scales') && exportProbe.facts.includes('Row scales changed') && exportProbe.facts.includes('#2 F3') && exportProbe.facts.includes('Bad channels 1 marked'),
    JSON.stringify({ scales: exportState.scales, facts: exportProbe.facts, hits: exportProbe.texts.filter((text) => text.includes('bad') || exportState.scales.includes(text)) }),
  );

  // One action returns every row to the shared scale. The bad mark is a separate clinical mark and stays.
  await page.click('#tab-file');
  await page.click('#reset-rows');
  await settle(page);
  const afterReset = await rowState(page);
  check(
    'Reset row scales returns every row to the shared scale and keeps the bad mark separate',
    afterReset.gains.length === 0 && afterReset.resetHidden && afterReset.scales[0] === initial.scales[0] && afterReset.scales[1] === initial.scales[1] && afterReset.badRows === 1,
    JSON.stringify({ scales: afterReset.scales, initial: initial.scales, badRows: afterReset.badRows }),
  );

  // No new storage: a reload starts clean even when the same file is opened again.
  await page.reload();
  await page.evaluate(() => document.fonts.ready);
  await openGenerated(page);
  const afterReload = await rowState(page);
  check(
    'reload and reopening the file starts with no row scale or bad mark',
    afterReload.gains.length === 0 && afterReload.badRows === 0 && afterReload.storedRows === 0 && afterReload.storedElectrodes === 0 && afterReload.resetHidden && afterReload.tags.every((tag) => !tag.includes('bad')),
    JSON.stringify(afterReload),
  );
  check('desktop channel checks made no off-origin requests', page.offOrigin.length === 0, page.offOrigin.join(', '));
  check('desktop channel checks had no page errors', page.errors.length === 0, page.errors.join(' | '));
  await page.close();

  // The first row rescale must not move the top bar, the drawing height, visible rows or exported rows.
  for (const viewport of [{ width: 1440, height: 900 }, { width: 1024, height: 768 }, { width: 390, height: 844 }]) {
    const layoutPage = await newPage(viewport);
    await openGenerated(layoutPage);
    const beforeLayout = await layoutProbe(layoutPage);
    const beforeTexts = await figureTexts(layoutPage);
    await layoutPage.hover('#labels .row-label');
    await layoutPage.click('#viewer > .row-tools .row-larger');
    await settle(layoutPage);
    const afterLayout = await layoutProbe(layoutPage);
    const afterTexts = await figureTexts(layoutPage);
    const names = ['Fp1', 'F3', 'C3', 'SpO2'];
    const beforeFigureRows = names.filter((name) => beforeTexts.includes(name));
    const afterFigureRows = names.filter((name) => afterTexts.includes(name));
    check(
      `first plus keeps layout and exported rows at ${viewport.width}x${viewport.height}`,
      beforeLayout.height === afterLayout.height && beforeLayout.topHeight === afterLayout.topHeight && beforeLayout.visibleRows === afterLayout.visibleRows && beforeFigureRows.join() === names.join() && afterFigureRows.join() === beforeFigureRows.join() && afterLayout.resetInFile && !afterLayout.resetHidden,
      JSON.stringify({ beforeLayout, afterLayout, beforeFigureRows, afterFigureRows }),
    );
    await layoutPage.close();
  }

  // Ctrl, Cmd or Alt combinations belong to the browser, never to the focused row.
  const modifiedPage = await newPage({ width: 1440, height: 900 });
  await openGenerated(modifiedPage);
  await modifiedPage.locator('#labels .row-label').nth(0).evaluate((el) => el.focus());
  await modifiedPage.evaluate(() => {
    window.__modifiedKeyEvents = [];
    document.addEventListener('keydown', (e) => {
      if (e.ctrlKey || e.metaKey || e.altKey) window.__modifiedKeyEvents.push({ key: e.key, defaultPrevented: e.defaultPrevented });
    });
  });
  for (const [modifier, key] of [['Control', '='], ['Control', '-'], ['Meta', '='], ['Meta', '-'], ['Control', 'b'], ['Control', 'ArrowRight'], ['Alt', 'ArrowRight']]) {
    await modifiedPage.keyboard.down(modifier);
    await modifiedPage.keyboard.press(key);
    await modifiedPage.keyboard.up(modifier);
  }
  await settle(modifiedPage);
  const modifiedResult = await modifiedPage.evaluate(() => ({
    events: window.__modifiedKeyEvents,
    gains: [...window.__leadline.state.channelGain.values()],
    bad: window.__leadline.state.badElectrodes.size + window.__leadline.state.badChannels.size,
    start: window.__leadline.state.start,
  }));
  check(
    'Ctrl, Cmd and Alt combinations pass through without changing the row or page',
    modifiedResult.events.length >= 7 && modifiedResult.events.every((event) => !event.defaultPrevented) && modifiedResult.gains.length === 0 && modifiedResult.bad === 0 && modifiedResult.start === 0,
    JSON.stringify(modifiedResult),
  );
  await modifiedPage.close();

  // Power keeps nothing selected when its selected channel becomes bad, and row changes are announced.
  const polishPage = await newPage({ width: 1440, height: 900 });
  await openGenerated(polishPage);
  await polishPage.evaluate(() => {
    for (const option of document.getElementById('power-channels').options) option.selected = option.textContent === 'F3';
  });
  await polishPage.locator('#labels .row-label').nth(1).evaluate((el) => el.focus());
  await polishPage.keyboard.press('b');
  await settle(polishPage);
  const powerBadSelection = (await rowState(polishPage)).powerSelected;
  check('marking the selected Power channel bad leaves nothing selected', powerBadSelection.length === 0, JSON.stringify({ powerBadSelection }));
  await polishPage.waitForTimeout(350);
  const badLive = await polishPage.locator('#row-live').textContent().catch(() => null);
  check('marking a row bad is announced in a live region', typeof badLive === 'string' && badLive.includes('F3') && badLive.includes('bad'), JSON.stringify({ badLive }));
  await polishPage.keyboard.press('+');
  await polishPage.waitForTimeout(350);
  const scaleLive = await polishPage.locator('#row-live').textContent().catch(() => null);
  check('changing a row scale is announced in a live region', typeof scaleLive === 'string' && scaleLive.includes('F3') && scaleLive.includes('scale'), JSON.stringify({ scaleLive }));

  const replacePage = await newPage({ width: 1440, height: 900 });
  await openGenerated(replacePage);
  await replacePage.locator('#labels .row-label').nth(0).evaluate((el) => el.focus());
  await replacePage.keyboard.press('+');
  await openGenerated(replacePage);
  await replacePage.waitForTimeout(350);
  const replacedLive = await replacePage.locator('#row-live').textContent().catch(() => null);
  check('a new file drops a waiting row announcement and empties it', replacedLive === '', JSON.stringify({ replacedLive }));
  await replacePage.close();

  // When every usable Power channel was bad, clearing one does not select it without a user choice.
  const allBadPage = await newPage({ width: 1440, height: 900 });
  await openGenerated(allBadPage);
  for (const index of [0, 1, 2]) {
    await allBadPage.locator('#labels .row-label').nth(index).evaluate((el) => el.focus());
    await allBadPage.keyboard.press('b');
  }
  await settle(allBadPage);
  const allBad = await rowState(allBadPage);
  await allBadPage.locator('#labels .row-label').nth(1).evaluate((el) => el.focus());
  await allBadPage.keyboard.press('b');
  await settle(allBadPage);
  const oneRestored = await rowState(allBadPage);
  check(
    'clearing one of several bad rows does not select it in Power',
    allBad.powerOptions.length === 0 && oneRestored.powerOptions.join() === 'F3' && oneRestored.powerSelected.length === 0 && !oneRestored.powerEmptyHidden && oneRestored.powerEmpty === 'Choose a channel.',
    JSON.stringify({ allBadOptions: allBad.powerOptions, restored: oneRestored.powerOptions, selected: oneRestored.powerSelected, empty: oneRestored.powerEmpty, emptyHidden: oneRestored.powerEmptyHidden }),
  );
  await allBadPage.evaluate(() => {
    const setZone = (id, value) => {
      const input = document.getElementById(id);
      input.value = value;
      input.dispatchEvent(new Event('input', { bubbles: true }));
    };
    setZone('za-start', '0');
    setZone('za-end', '2');
    setZone('zb-start', '3');
    setZone('zb-end', '4');
    document.getElementById('power-run').click();
  });
  await settle(allBadPage);
  const warned = await allBadPage.evaluate(() => document.getElementById('power-status').textContent);
  await allBadPage.evaluate(() => {
    const sel = document.getElementById('power-channels');
    sel.options[0].selected = true;
    sel.dispatchEvent(new Event('change', { bubbles: true }));
  });
  await settle(allBadPage);
  const afterPowerChoice = await allBadPage.evaluate(() => ({
    status: document.getElementById('power-status').textContent,
    selected: [...document.getElementById('power-channels').options].filter((o) => o.selected).map((o) => o.textContent),
    emptyHidden: document.getElementById('power-empty').hidden,
  }));
  check(
    'selecting a Power channel clears the old selection warning',
    warned === 'Choose at least one channel.' && afterPowerChoice.status === '' && afterPowerChoice.selected.join() === 'F3' && afterPowerChoice.emptyHidden,
    JSON.stringify({ warned, afterPowerChoice }),
  );
  await allBadPage.close();
  await polishPage.selectOption('#sensitivity', '7');
  await settle(polishPage);
  await polishPage.keyboard.press('+');
  await settle(polishPage);
  const scaleLine = await polishPage.locator('#scale-line').textContent();
  check('fixed sensitivity names adjusted rows on screen', scaleLine?.includes('1 row adjusted'), JSON.stringify({ scaleLine }));

  await polishPage.selectOption('#spec-channel', '1');
  await polishPage.waitForFunction(() => window.__leadline.state.spec?.label.includes('F3'), null, { timeout: 20000 });
  await settle(polishPage);
  const specState = await polishPage.evaluate(() => ({
    selectedOption: document.getElementById('spec-channel').selectedOptions[0]?.textContent ?? '',
    facts: window.__leadline.makeFigure().figureFacts ?? '',
  }));
  check(
    'the spectrogram choice and fact say when their channel is bad',
    specState.selectedOption.includes('bad') && specState.facts.includes('Spectrogram F3 (bad)'),
    JSON.stringify(specState),
  );

  await polishPage.hover('#labels .row-label');
  await settle(polishPage);
  await polishPage.click('#next');
  await settle(polishPage);
  const toolsAfterPage = await toolsState(polishPage);
  check('turning the page hides the row controls', toolsAfterPage.visibility === 'hidden', JSON.stringify(toolsAfterPage));
  await polishPage.close();

  // A tiny mouse wobble is a click, not a scale drag, and the label shows the right cursor without selecting text.
  const wobblePage = await newPage({ width: 1440, height: 900 });
  await openGenerated(wobblePage);
  const wobbleBox = await wobblePage.locator('#labels .row-label').nth(0).boundingBox();
  await wobblePage.mouse.move(wobbleBox.x + 12, wobbleBox.y + wobbleBox.height / 2);
  await wobblePage.mouse.down();
  await wobblePage.mouse.move(wobbleBox.x + 12, wobbleBox.y + wobbleBox.height / 2 - 4, { steps: 2 });
  await wobblePage.mouse.up();
  await settle(wobblePage);
  const wobble = await wobblePage.evaluate(() => {
    const row = document.querySelector('#labels .row-label');
    const style = getComputedStyle(row);
    return { gains: [...window.__leadline.state.channelGain.values()], userSelect: style.userSelect, cursor: style.cursor };
  });
  check(
    'a 4 px wobble does not rescale and labels use the scale cursor without text selection',
    wobble.gains.length === 0 && wobble.userSelect === 'none' && wobble.cursor === 'ns-resize',
    JSON.stringify(wobble),
  );
  await wobblePage.close();

  // A zero-button move ends a mouse drag instead of scaling the row while only hovering.
  const dragEndPage = await newPage({ width: 1440, height: 900 });
  await openGenerated(dragEndPage);
  await dragEndPage.evaluate(() => {
    window.downPointerId = 0;
    document.getElementById('labels').addEventListener('pointerdown', (e) => { window.downPointerId = e.pointerId; }, { once: true, capture: true });
  });
  const dragEndBox = await dragEndPage.locator('#labels .row-label').nth(0).boundingBox();
  const dx = dragEndBox.x + 12;
  const dy = dragEndBox.y + dragEndBox.height / 2;
  await dragEndPage.mouse.move(dx, dy);
  await dragEndPage.mouse.down();
  const pointerId = await dragEndPage.evaluate(() => window.downPointerId);
  await dragEndPage.evaluate(({ pointerId, x, y }) => {
    document.getElementById('labels').dispatchEvent(new PointerEvent('pointermove', { pointerId, clientX: x, clientY: y - 30, buttons: 0, bubbles: true }));
  }, { pointerId, x: dx, y: dy });
  await dragEndPage.mouse.move(dx, dy - 44, { steps: 2 });
  await dragEndPage.mouse.up();
  await settle(dragEndPage);
  const dragEndGains = await dragEndPage.evaluate(() => [...window.__leadline.state.channelGain.values()]);
  check('a mouse drag ends when no button is down', dragEndGains.length === 0, JSON.stringify({ pointerId, dragEndGains }));
  await dragEndPage.close();

  // Reset ends a mouse drag that is still captured, so the next held-pointer movement cannot restore the multiplier.
  const resetDragPage = await newPage({ width: 1440, height: 900 });
  await openGenerated(resetDragPage);
  await resetDragPage.click('#tab-file');
  await resetDragPage.locator('#labels .row-label').nth(2).evaluate((el) => el.focus());
  await resetDragPage.keyboard.press('+');
  await settle(resetDragPage);
  const resetRowBox = await resetDragPage.locator('#labels .row-label').nth(2).boundingBox();
  const rx = resetRowBox.x + 17;
  const ry = resetRowBox.y + resetRowBox.height / 2;
  await resetDragPage.mouse.move(rx, ry);
  await resetDragPage.mouse.down();
  await resetDragPage.mouse.move(rx, ry - 24, { steps: 3 });
  const dragBeforeReset = await resetDragPage.evaluate(() => [...window.__leadline.state.channelGain.values()]);
  let resetFocused = '';
  for (let i = 0; i < 14; i++) {
    await resetDragPage.keyboard.press('Tab');
    resetFocused = await resetDragPage.evaluate(() => document.activeElement.id || document.activeElement.className);
    if (resetFocused === 'reset-rows') break;
  }
  if (resetFocused === 'reset-rows') await resetDragPage.keyboard.press('Enter');
  await resetDragPage.mouse.move(rx, ry - 25, { steps: 2 });
  await resetDragPage.mouse.up();
  await settle(resetDragPage);
  const dragAfterReset = await resetDragPage.evaluate(() => [...window.__leadline.state.channelGain.values()]);
  check(
    'Reset row scales ends an active mouse drag',
    resetFocused === 'reset-rows' && dragBeforeReset.length === 1 && dragAfterReset.length === 0,
    JSON.stringify({ resetFocused, dragBeforeReset, dragAfterReset }),
  );
  await resetDragPage.close();

  // Sixty-four rows make keyboard focus visibility testable: arrows walk to the last row and back without losing it.
  const focusPage = await newPage({ width: 1440, height: 900 });
  await openGenerated64(focusPage);
  const rows64 = focusPage.locator('#labels .row-label');
  check('the 64 channel file opens with 64 rows', await rows64.count() === 64, `count ${await rows64.count()}`);

  // Tab into the list while it is scrolled away: focus must bring the active row back into view.
  await focusPage.locator('#grid').focus();
  await focusPage.evaluate(() => {
    const wrap = document.getElementById('traces-wrap');
    wrap.scrollTop = 320;
    wrap.dispatchEvent(new Event('scroll'));
  });
  await focusPage.keyboard.press('Tab');
  await settle(focusPage);
  const afterTab = await focusPage.evaluate(() => {
    const rows = [...document.querySelectorAll('#labels .row-label')];
    const wrap = document.getElementById('traces-wrap');
    const row = rows[0].getBoundingClientRect();
    const area = wrap.getBoundingClientRect();
    return {
      active: rows.findIndex((row) => row === document.activeElement),
      scrollTop: wrap.scrollTop,
      rowTop: row.top,
      rowBottom: row.bottom,
      areaTop: area.top,
      areaBottom: area.bottom,
    };
  });
  check(
    'Tab focus scrolls the active channel fully into view',
    afterTab.active === 0 && afterTab.rowTop >= afterTab.areaTop - 1 && afterTab.rowBottom <= afterTab.areaBottom + 1,
    JSON.stringify(afterTab),
  );

  // A mouse click on a visible label must not move the list at all.
  await focusPage.evaluate(() => {
    const wrap = document.getElementById('traces-wrap');
    wrap.scrollTop = 260;
    wrap.dispatchEvent(new Event('scroll'));
  });
  const clickIndex = await focusPage.evaluate(() => {
    const wrap = document.getElementById('traces-wrap');
    const rowH = document.querySelector('#labels .row-label').getBoundingClientRect().height;
    return Math.max(0, Math.min(63, Math.floor((wrap.scrollTop + wrap.clientHeight * 0.75) / rowH)));
  });
  const beforeClickScroll = await focusPage.evaluate(() => document.getElementById('traces-wrap').scrollTop);
  await rows64.nth(clickIndex).click();
  await settle(focusPage);
  const afterClickScroll = await focusPage.evaluate(() => document.getElementById('traces-wrap').scrollTop);
  check('a mouse click does not scroll the channel list', afterClickScroll === beforeClickScroll, JSON.stringify({ clickIndex, beforeClickScroll, afterClickScroll }));

  const focusState = () => focusPage.evaluate(() => {
    const rows = [...document.querySelectorAll('#labels .row-label')];
    const wrap = document.getElementById('traces-wrap');
    const active = rows.findIndex((row) => row === document.activeElement);
    const row = rows[active]?.getBoundingClientRect();
    const area = wrap.getBoundingClientRect();
    const tools = document.querySelector('#viewer > .row-tools');
    const tr = tools?.getBoundingClientRect();
    return {
      active,
      scrollTop: wrap.scrollTop,
      row: row ? { top: row.top, bottom: row.bottom } : null,
      area: { top: area.top, bottom: area.bottom },
      tools: tools && tr ? { visible: getComputedStyle(tools).visibility !== 'hidden', top: tr.top, bottom: tr.bottom, styleTop: tools.style.top } : null,
      metrics: { clientHeight: wrap.clientHeight, rectHeight: wrap.getBoundingClientRect().height, scrollHeight: wrap.scrollHeight, viewerTop: document.getElementById('viewer').getBoundingClientRect().top, traceTop: wrap.getBoundingClientRect().top },
    };
  });
  const activeNow = (await focusState()).active;
  for (let i = activeNow; i < 63; i++) await focusPage.keyboard.press('ArrowDown');
  await settle(focusPage);
  const at64 = await focusState();
  check(
    'Arrow Down keeps row 64 and its buttons fully in view',
    at64.active === 63 && at64.row && at64.row.top >= at64.area.top - 1 && at64.row.bottom <= at64.area.bottom + 1 && at64.tools?.visible && at64.tools.top >= at64.area.top - 1 && at64.tools.bottom <= at64.area.bottom + 1 && at64.tools.bottom > at64.row.top && at64.tools.top < at64.row.bottom,
    JSON.stringify(at64),
  );
  for (let i = 0; i < 63; i++) await focusPage.keyboard.press('ArrowUp');
  await settle(focusPage);
  const backAt1 = await focusState();
  check(
    'Arrow Up walks back to row 1 fully in view',
    backAt1.active === 0 && backAt1.scrollTop <= 1 && backAt1.row && backAt1.row.top >= backAt1.area.top - 1 && backAt1.row.bottom <= backAt1.area.bottom + 1 && backAt1.tools?.visible,
    JSON.stringify(backAt1),
  );
  // Re-rendering rows must not pull the list back to the focused row or reopen controls hidden with Escape.
  await focusPage.keyboard.press('Escape');
  await focusPage.evaluate(() => {
    const wrap = document.getElementById('traces-wrap');
    wrap.scrollTop = 100;
    wrap.dispatchEvent(new Event('scroll'));
  });
  const beforeResize = await toolsState(focusPage);
  await focusPage.setViewportSize({ width: 1401, height: 900 });
  await focusPage.waitForTimeout(250);
  await settle(focusPage);
  const afterResize = await focusPage.evaluate(() => ({
    scrollTop: document.getElementById('traces-wrap').scrollTop,
    tools: getComputedStyle(document.querySelector('#viewer > .row-tools')).visibility,
  }));
  check(
    're-rendering rows does not scroll back or reopen Escape-hidden controls',
    Math.abs(afterResize.scrollTop - 100) < 2 && afterResize.tools === 'hidden',
    JSON.stringify({ beforeResize, afterResize }),
  );
  await focusPage.close();

  // The labels scroll listener is deliberately one frame late here; trace scrolling must never be written backwards.
  const echoInit = `(() => {
    window.__traceBackwardWrites = [];
    let owner = Element.prototype;
    while (owner && !Object.getOwnPropertyDescriptor(owner, 'scrollTop')) owner = Object.getPrototypeOf(owner);
    const descriptor = owner && Object.getOwnPropertyDescriptor(owner, 'scrollTop');
    if (descriptor?.get && descriptor?.set && descriptor.configurable) {
      Object.defineProperty(owner, 'scrollTop', {
        configurable: true,
        enumerable: descriptor.enumerable,
        get() { return descriptor.get.call(this); },
        set(value) {
          const old = descriptor.get.call(this);
          if (this.id === 'traces-wrap' && value < old - 0.5) window.__traceBackwardWrites.push({ old, value });
          descriptor.set.call(this, value);
        },
      });
    }
    const original = EventTarget.prototype.addEventListener;
    EventTarget.prototype.addEventListener = function(type, listener, options) {
      if (type === 'scroll' && this instanceof HTMLElement && this.id === 'labels') {
        const delayed = function(event) {
          const target = this;
          requestAnimationFrame(() => requestAnimationFrame(() => listener.call(target, event)));
        };
        return original.call(this, type, delayed, options);
      }
      return original.call(this, type, listener, options);
    };
  })()`;
  const echoPage = await newPage({ width: 1440, height: 900 }, 1, false, echoInit);
  await openGenerated64(echoPage);
  const echoResult = await echoPage.evaluate(async () => {
    window.__traceBackwardWrites.length = 0;
    const wrap = document.getElementById('traces-wrap');
    const labels = document.getElementById('labels');
    const positions = [];
    let sampling = true;
    const sample = () => {
      positions.push(wrap.scrollTop);
      if (sampling) requestAnimationFrame(sample);
    };
    requestAnimationFrame(sample);
    for (let i = 1; i <= 18; i++) {
      wrap.scrollTop = i * 6;
      await new Promise((resolve) => setTimeout(resolve, 8));
    }
    await new Promise((resolve) => setTimeout(resolve, 180));
    sampling = false;
    const backwards = positions.slice(1).filter((value, i) => value < positions[i]);
    return { finalTraces: wrap.scrollTop, finalLabels: labels.scrollTop, backwards, backwardWrites: window.__traceBackwardWrites, positions };
  });
  check(
    'small trace scroll steps never echo backwards through the labels scroller',
    echoResult.finalTraces === 108 && echoResult.finalLabels === 108 && echoResult.backwards.length === 0 && echoResult.backwardWrites.length === 0,
    JSON.stringify({ finalTraces: echoResult.finalTraces, finalLabels: echoResult.finalLabels, backwards: echoResult.backwards, backwardWrites: echoResult.backwardWrites, positions: echoResult.positions }),
  );
  await echoPage.close();

  // A real wheel reversal across the column border is input, never an echo of an older synchronization write.
  for (const reverse of [false, true]) {
    const reversePage = await newPage({ width: 1440, height: 900 });
    await openGenerated64(reversePage);
    const first = reverse ? '#labels' : '#traces-wrap';
    const second = reverse ? '#traces-wrap' : '#labels';
    const positions = async () => reversePage.evaluate(() => {
      const labels = document.getElementById('labels');
      const wrap = document.getElementById('traces-wrap');
      const row = document.querySelector('#labels .row-label');
      const rowBox = row.getBoundingClientRect();
      return { labels: labels.scrollTop, traces: wrap.scrollTop, displacement: wrap.getBoundingClientRect().top - rowBox.top };
    });
    const wheel = async (target, dy) => {
      await reversePage.locator(target).hover();
      await reversePage.mouse.wheel(0, dy);
      await reversePage.waitForTimeout(82);
      return positions();
    };
    const record = [await wheel(first, 90), await wheel(first, 90), await wheel(second, -90)];
    await reversePage.waitForTimeout(700);
    record.push(await positions());
    const aligned = record.every((p) => Math.abs(p.labels - p.traces) < 1 && Math.abs(p.displacement - p.traces) < 2);
    check(
      `wheel reversal from ${first} keeps names and traces together`,
      aligned && Math.abs(record.at(-1).traces - 90) < 2,
      JSON.stringify(record),
    );
    await reversePage.close();
  }

  // A scale or bad-mark key first brings its focused row back into view.
  const offscreenPage = await newPage({ width: 1440, height: 900 });
  await openGenerated64(offscreenPage);
  await offscreenPage.locator('#labels .row-label').nth(0).click();
  await offscreenPage.mouse.move(800, 200);
  await offscreenPage.mouse.wheel(0, 180);
  await offscreenPage.waitForTimeout(700);
  const offscreenBefore = await offscreenPage.evaluate(() => document.getElementById('traces-wrap').scrollTop);
  await offscreenPage.keyboard.press('b');
  await offscreenPage.keyboard.press('=');
  await settle(offscreenPage);
  const offscreenAfter = await offscreenPage.evaluate(() => ({
    labels: document.getElementById('labels').scrollTop,
    traces: document.getElementById('traces-wrap').scrollTop,
    tools: getComputedStyle(document.querySelector('#viewer > .row-tools')).visibility,
    bad: window.__leadline.state.badElectrodes.size,
    gains: window.__leadline.state.channelGain.size,
  }));
  check(
    'a row edit key brings an off-screen row into view before changing it',
    offscreenBefore >= 170 && offscreenAfter.labels < 2 && offscreenAfter.traces < 2 && offscreenAfter.tools === 'visible' && offscreenAfter.bad === 1 && offscreenAfter.gains === 1,
    JSON.stringify({ offscreenBefore, offscreenAfter }),
  );
  await offscreenPage.close();

  // Escape is a local hide for the row tools. Mouse-only focus lets them hide when the pointer leaves; keyboard focus keeps them.
  const escapePage = await newPage({ width: 1440, height: 900 });
  await openGenerated(escapePage);
  await escapePage.evaluate(() => {
    window.__escapeSeen = 0;
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape') window.__escapeSeen += 1; });
  });
  const rows = escapePage.locator('#labels .row-label');
  await rows.nth(0).click();
  await settle(escapePage);
  const clickedVisible = (await toolsState(escapePage)).visibility;
  await escapePage.mouse.move(800, 620);
  await escapePage.waitForTimeout(150);
  const afterMouseLeave = await escapePage.evaluate(() => ({
    visibility: getComputedStyle(document.querySelector('#viewer > .row-tools')).visibility,
    active: [...document.querySelectorAll('#labels .row-label')].findIndex((row) => row === document.activeElement),
  }));
  check(
    'a mouse-only click lets the buttons hide when the pointer leaves',
    clickedVisible === 'visible' && afterMouseLeave.visibility === 'hidden' && afterMouseLeave.active === 0,
    JSON.stringify({ clickedVisible, afterMouseLeave }),
  );
  const firstRowBox = await rows.nth(0).boundingBox();
  await escapePage.mouse.move(firstRowBox.x + firstRowBox.width / 2, firstRowBox.y + firstRowBox.height / 2, { steps: 4 });
  await settle(escapePage);
  const afterReenter = await toolsState(escapePage);
  check(
    'a real mouse return shows the buttons again',
    afterReenter.visibility === 'visible',
    JSON.stringify({ afterReenter }),
  );
  await escapePage.mouse.move(800, 620);
  await escapePage.waitForTimeout(120);

  await escapePage.locator('#grid').focus();
  await escapePage.keyboard.press('Tab');
  await settle(escapePage);
  await escapePage.mouse.move(800, 620);
  await escapePage.waitForTimeout(150);
  const keyboardHold = await escapePage.evaluate(() => ({
    visibility: getComputedStyle(document.querySelector('#viewer > .row-tools')).visibility,
    focusVisible: document.querySelector('#labels .row-label')?.matches(':focus-visible') ?? false,
    active: [...document.querySelectorAll('#labels .row-label')].findIndex((row) => row === document.activeElement),
  }));
  check(
    'keyboard focus keeps the buttons open when the pointer leaves',
    keyboardHold.visibility === 'visible' && keyboardHold.focusVisible && keyboardHold.active === 0,
    JSON.stringify(keyboardHold),
  );

  await rows.nth(0).click();
  await settle(escapePage);
  await escapePage.keyboard.press('Escape');
  await settle(escapePage);
  const afterEscape = await escapePage.evaluate(() => ({
    visibility: getComputedStyle(document.querySelector('#viewer > .row-tools')).visibility,
    active: [...document.querySelectorAll('#labels .row-label')].findIndex((row) => row === document.activeElement),
    seen: window.__escapeSeen,
  }));
  check(
    'Escape hides the buttons locally and focus stays on the row',
    afterEscape.visibility === 'hidden' && afterEscape.active === 0 && afterEscape.seen === 0,
    JSON.stringify(afterEscape),
  );
  await escapePage.keyboard.press('+');
  await settle(escapePage);
  const plusShows = await toolsState(escapePage);
  check('plus shows the buttons again after Escape', plusShows.visibility === 'visible', JSON.stringify(plusShows));
  await escapePage.keyboard.press('Escape');
  await escapePage.keyboard.press('ArrowDown');
  await settle(escapePage);
  const arrowShows = await escapePage.evaluate(() => ({
    visibility: getComputedStyle(document.querySelector('#viewer > .row-tools')).visibility,
    active: [...document.querySelectorAll('#labels .row-label')].findIndex((row) => row === document.activeElement),
  }));
  check('an arrow shows the buttons again after Escape', arrowShows.visibility === 'visible' && arrowShows.active === 1, JSON.stringify(arrowShows));
  await escapePage.keyboard.press('Escape');
  await escapePage.keyboard.press('-');
  await settle(escapePage);
  const minusShows = await toolsState(escapePage);
  check('minus shows the buttons again after Escape', minusShows.visibility === 'visible', JSON.stringify(minusShows));
  await escapePage.keyboard.press('Escape');
  await escapePage.keyboard.press('b');
  await settle(escapePage);
  const badShows = await escapePage.evaluate(() => ({
    visibility: getComputedStyle(document.querySelector('#viewer > .row-tools')).visibility,
    tags: [...document.querySelectorAll('#labels .row-label .tag')].map((el) => el.textContent),
  }));
  check('B shows the buttons again after Escape', badShows.visibility === 'visible' && badShows.tags[1].includes('bad'), JSON.stringify(badShows));
  await escapePage.keyboard.press('Escape');
  await escapePage.mouse.move(800, 620);
  await rows.nth(1).hover();
  await settle(escapePage);
  const pointerShows = await toolsState(escapePage);
  check('a pointer shows the buttons again after Escape', pointerShows.visibility === 'visible', JSON.stringify(pointerShows));
  check('escape checks made no page errors', escapePage.errors.length === 0, escapePage.errors.join(' | '));
  await escapePage.close();

  // A finger taps tools open but never drag-scales a row, and the label keeps normal touch scrolling.
  const touch = await newPage({ width: 390, height: 844 }, 1, true);
  await openGenerated(touch);
  const touchBox = await touch.locator('#labels .row-label').nth(0).boundingBox();
  await touch.locator('#labels .row-label').nth(0).tap();
  await settle(touch);
  const tapTools = await touch.locator('#viewer > .row-tools .row-tool').count();
  const x = touchBox.x + 12;
  const y = touchBox.y + touchBox.height / 2;
  const cdp = await touch.context().newCDPSession(touch);
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y, id: 1 }] });
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x, y: y - 48, id: 1 }] });
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await settle(touch);
  const afterTouchDrag = await rowState(touch);
  const touchAction = await touch.locator('#labels .row-label').nth(0).evaluate((el) => getComputedStyle(el).touchAction);
  check('a finger tap shows the row controls', tapTools === 3, `count ${tapTools}`);
  check(
    'a finger drag does not change a row scale and touch scrolling is allowed',
    afterTouchDrag.gains.length === 0 && touchAction !== 'none',
    JSON.stringify({ gains: afterTouchDrag.gains, touchAction }),
  );
  await touch.close();

  // On a phone the buttons follow their row while a finger scrolls, stay inside the trace area, and are pictured there.
  const touch64 = await newPage({ width: 390, height: 844 }, 1, true);
  await openGenerated64(touch64);
  await touch64.locator('#labels .row-label').nth(20).tap();
  await settle(touch64);
  const beforeTouchScroll = await touch64.evaluate(() => {
    const wrap = document.getElementById('traces-wrap');
    const tools = document.querySelector('#viewer > .row-tools');
    const tr = tools.getBoundingClientRect();
    const area = wrap.getBoundingClientRect();
    return { scrollTop: wrap.scrollTop, toolsTop: tr.top, toolsBottom: tr.bottom, areaTop: area.top, areaBottom: area.bottom, visible: getComputedStyle(tools).visibility };
  });
  const tcdp = await touch64.context().newCDPSession(touch64);
  const sx = 42;
  const sy = 590;
  await tcdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: sx, y: sy, id: 7 }] });
  for (let step = 1; step <= 8; step++) {
    await tcdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: sx, y: sy - step * 20, id: 7 }] });
  }
  await tcdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await touch64.waitForTimeout(250);
  await settle(touch64);
  const afterTouchScroll = await touch64.evaluate(() => {
    const wrap = document.getElementById('traces-wrap');
    const tools = document.querySelector('#viewer > .row-tools');
    const rows = [...document.querySelectorAll('#labels .row-label')];
    const row = rows[20].getBoundingClientRect();
    const tr = tools.getBoundingClientRect();
    const area = wrap.getBoundingClientRect();
    return { scrollTop: wrap.scrollTop, toolsTop: tr.top, toolsBottom: tr.bottom, rowTop: row.top, rowBottom: row.bottom, areaTop: area.top, areaBottom: area.bottom, visible: getComputedStyle(tools).visibility, styleTop: tools.style.top, clientHeight: wrap.clientHeight, rectHeight: area.height, scrollHeight: wrap.scrollHeight, viewerTop: document.getElementById('viewer').getBoundingClientRect().top };
  });
  const scrolled = afterTouchScroll.scrollTop - beforeTouchScroll.scrollTop;
  const travelled = afterTouchScroll.toolsTop - beforeTouchScroll.toolsTop;
  check(
    'finger scrolling carries the buttons with their row inside the trace area',
    beforeTouchScroll.visible === 'visible' && scrolled > 40 && Math.abs(travelled + scrolled) < 8 && afterTouchScroll.visible === 'visible' && afterTouchScroll.toolsTop >= afterTouchScroll.areaTop - 1 && afterTouchScroll.toolsBottom <= afterTouchScroll.areaBottom + 1 && afterTouchScroll.rowBottom > afterTouchScroll.areaTop && afterTouchScroll.rowTop < afterTouchScroll.areaBottom,
    JSON.stringify({ beforeTouchScroll, afterTouchScroll, scrolled, travelled }),
  );
  await touch64.screenshot({ path: join(out, 'channel-phone-scrolled.png') });
  check('scrolled touch checks made no page errors', touch64.errors.length === 0, touch64.errors.join(' | '));
  await touch64.close();

  // Long clinical-style names: when the first row of a scale run cannot print its scale, the next row takes over.
  const longPage = await newPage({ width: 1440, height: 900 });
  await openGeneratedLong17(longPage);
  await longPage.locator('#labels .row-label').nth(0).evaluate((el) => el.focus());
  await longPage.keyboard.press('b');
  await settle(longPage);
  const longBad = await longPage.evaluate(() => {
    const rows = [...document.querySelectorAll('#labels .row-label')].slice(0, 3).map((row) => {
      const q = (selector) => row.querySelector(selector);
      return { name: q('.name').textContent, scale: q('.scale').textContent, value: q('.val').textContent, valueHidden: q('.val').hidden, tagHidden: q('.tag').hidden, compact: row.classList.contains('compact') };
    });
    return { rows, facts: window.__leadline.makeFigure().figureFacts ?? '', rowHeight: document.querySelector('#labels .row-label').getBoundingClientRect().height };
  });
  const longScale = longBad.rows[0].scale;
  check(
    'a hidden long-row scale moves to the next row and the bad fact names its row',
    longBad.rows[0].valueHidden && !longBad.rows[1].valueHidden && longBad.rows[1].value === longScale && longBad.facts.includes(`Bad channels 1 marked: #1 ${longBad.rows[0].name}`),
    JSON.stringify(longBad),
  );

  // If every crowded row in the run has to hide the number, the exported facts still say that scale once.
  for (let index = 1; index < 17; index++) {
    await longPage.locator('#labels .row-label').nth(index).evaluate((el) => el.focus());
    await longPage.keyboard.press('b');
  }
  await longPage.evaluate(() => { document.documentElement.style.setProperty('--labels-w', '5rem'); });
  await settle(longPage);
  const allCrowded = await longPage.evaluate(() => {
    const rows = [...document.querySelectorAll('#labels .row-label')].map((row) => {
      const q = (selector) => row.querySelector(selector);
      return { scale: q('.scale').textContent, value: q('.val').textContent, hidden: q('.val').hidden };
    });
    const facts = window.__leadline.makeFigure().figureFacts ?? '';
    return { rows, facts, visibleScales: rows.filter((row) => !row.hidden && row.value === row.scale).length };
  });
  check(
    'an entirely crowded scale run still names its scale once in the exported facts',
    allCrowded.visibleScales === 0 && allCrowded.facts.includes(`Scale bar ${longScale}`) && allCrowded.facts.indexOf(`Scale bar ${longScale}`) === allCrowded.facts.lastIndexOf(`Scale bar ${longScale}`) && allCrowded.facts.includes('Bad channels 17 marked:') && allCrowded.facts.includes('and 14 more'),
    JSON.stringify({ visibleScales: allCrowded.visibleScales, facts: allCrowded.facts, first: allCrowded.rows[0] }),
  );
  await longPage.close();

  // A scale printed only above the visible field does not satisfy the saved picture: the bottom row's hidden shared scale is named.
  const bottomPage = await newPage({ width: 1440, height: 900 });
  await openGeneratedLong64(bottomPage);
  await bottomPage.evaluate(() => {
    const wrap = document.getElementById('traces-wrap');
    wrap.scrollTop = wrap.scrollHeight;
    wrap.dispatchEvent(new Event('scroll'));
  });
  await settle(bottomPage);
  await bottomPage.locator('#labels .row-label').nth(62).evaluate((el) => el.focus());
  await bottomPage.keyboard.press('+');
  await bottomPage.locator('#labels .row-label').nth(63).evaluate((el) => el.focus());
  await bottomPage.keyboard.press('b');
  await settle(bottomPage);
  const bottomScale = await bottomPage.evaluate(() => {
    const wrap = document.getElementById('traces-wrap');
    const area = wrap.getBoundingClientRect();
    const rows = [...document.querySelectorAll('#labels .row-label')];
    const box = (row) => row.getBoundingClientRect();
    const value = (row) => row.querySelector('.val');
    return {
      scroll: wrap.scrollTop,
      firstBottom: box(rows[0]).bottom - area.top,
      lastTop: box(rows[63]).top - area.top,
      lastBottom: box(rows[63]).bottom - area.top,
      fieldHeight: wrap.clientHeight,
      firstValue: value(rows[0]).textContent,
      firstHidden: value(rows[0]).hidden,
      lastValue: value(rows[63]).textContent,
      lastHidden: value(rows[63]).hidden,
      facts: window.__leadline.makeFigure().figureFacts ?? '',
    };
  });
  check(
    'a shared scale printed only outside the saved field is named in the facts',
    bottomScale.firstBottom < 0 && bottomScale.firstValue === '50 µV' && !bottomScale.firstHidden && bottomScale.lastTop >= 0 && bottomScale.lastBottom <= bottomScale.fieldHeight + 0.5 && bottomScale.lastValue === '50 µV' && bottomScale.lastHidden && bottomScale.facts.includes('Scale bar 50 µV'),
    JSON.stringify(bottomScale),
  );
  await bottomPage.close();

  // The one row that prints the shared scale can be cut by the edge of the field, or end exactly on it.
  const edgePage = await newPage({ width: 1440, height: 900 });
  await openGeneratedLong64(edgePage);
  const edgeScales = [];
  for (const top of [0, 12, 18]) {
    await edgePage.evaluate((y) => {
      const wrap = document.getElementById('traces-wrap');
      wrap.scrollTop = y;
      wrap.dispatchEvent(new Event('scroll'));
    }, top);
    await settle(edgePage);
    edgeScales.push(await edgePage.evaluate(() => ({
      top: document.getElementById('traces-wrap').scrollTop,
      rowHeight: document.querySelector('#labels .row-label').getBoundingClientRect().height,
      printedBy: [...document.querySelectorAll('#labels .row-label .val')].flatMap((el, i) => (!el.hidden && el.textContent ? [i + 1] : [])),
      named: (window.__leadline.makeFigure().figureFacts ?? '').includes('Scale bar 50 µV'),
    })));
  }
  check(
    'a scale whose only number is cut by the edge of the saved field is named in the facts',
    edgeScales.every((s) => s.rowHeight === 18 && s.printedBy.join() === '1') && edgeScales.map((s) => `${s.top} ${s.named}`).join() === '0 false,12 true,18 true',
    JSON.stringify(edgeScales),
  );
  await edgePage.close();

  // With the cursor replacing short-row scale text, the saved facts still name visible shared scales; adjusted rows are already named once.
  const cursorScalePage = await newPage({ width: 1440, height: 900 });
  await openGenerated64(cursorScalePage);
  await cursorScalePage.locator('#labels .row-label').nth(0).evaluate((el) => el.focus());
  await cursorScalePage.keyboard.press('+');
  const traceBox = await cursorScalePage.locator('#traces-wrap').boundingBox();
  await cursorScalePage.mouse.move(traceBox.x + traceBox.width / 2, traceBox.y + 100);
  await settle(cursorScalePage);
  const cursorScaleState = await cursorScalePage.evaluate(() => ({
    facts: window.__leadline.makeFigure().figureFacts ?? '',
    percentScale: document.querySelectorAll('#labels .row-label')[3].querySelector('.scale').textContent,
  }));
  const adjustedOccurrences = cursorScaleState.facts.split('33 µV').length - 1;
  check(
    'cursor-on saved facts name visible shared scales once without repeating adjusted rows',
    cursorScaleState.facts.includes(`Scale bars 50 µV, ${cursorScaleState.percentScale}`) && cursorScaleState.facts.includes('#1 Fp1 33 µV') && adjustedOccurrences === 1,
    JSON.stringify({ ...cursorScaleState, adjustedOccurrences }),
  );
  await cursorScalePage.close();

  // A long name may ellipsize so a changed row still prints its own changed number.
  const longScalePage = await newPage({ width: 1440, height: 900 });
  await openGeneratedLong17(longScalePage);
  await longScalePage.locator('#labels .row-label').nth(0).evaluate((el) => el.focus());
  await longScalePage.keyboard.press('+');
  await settle(longScalePage);
  const longChanged = await longScalePage.locator('#labels .row-label').nth(0).evaluate((row) => {
    const q = (selector) => row.querySelector(selector);
    const name = q('.name');
    const value = q('.val');
    return { name: name.textContent, nameWidth: name.clientWidth, nameFull: name.scrollWidth, value: value.textContent, valueHidden: value.hidden, valueWidth: value.clientWidth, valueFull: value.scrollWidth, compact: row.classList.contains('compact') };
  });
  check(
    'a changed long-name row keeps its scale number beside an ellipsized name',
    !longChanged.valueHidden && longChanged.valueWidth + 1 >= longChanged.valueFull && longChanged.value.length > 0 && longChanged.nameWidth + 1 < longChanged.nameFull,
    JSON.stringify(longChanged),
  );
  // Every adjusted row keeps its number in the picture's facts, however many there are.
  for (let index = 1; index < 5; index++) {
    await longScalePage.locator('#labels .row-label').nth(index).evaluate((el) => el.focus());
    await longScalePage.keyboard.press('+');
  }
  await settle(longScalePage);
  const fiveChanged = await longScalePage.evaluate(() => window.__leadline.makeFigure().figureFacts ?? '');
  check(
    'the exported facts name every adjusted row with its scale',
    fiveChanged.includes('Row scales 5 rows adjusted') && [1, 2, 3, 4, 5].every((row) => fiveChanged.includes(`#${row} EEG Fp0${row}-REF ${longChanged.value}`)) && !fiveChanged.includes(' more'),
    fiveChanged,
  );
  await longScalePage.close();

  // Dense short rows keep the whole short name first, then the value, tag and bar, on screen and in the picture.
  const densePhone = await newPage({ width: 390, height: 844 }, 1, true);
  await openGenerated64(densePhone);
  for (const size of [100, 200]) {
    await densePhone.evaluate((size) => { document.documentElement.style.fontSize = size + '%'; }, size);
    await settle(densePhone);
    const index = size === 100 ? 2 : 4;
    const row = densePhone.locator('#labels .row-label').nth(index);
    await row.tap();
    await densePhone.locator('#viewer > .row-tools .row-larger').tap();
    await densePhone.locator('#viewer > .row-tools .row-bad').tap();
    await settle(densePhone);
    const dense = await row.evaluate((row) => {
      const q = (selector) => row.querySelector(selector);
      const name = q('.name');
      const value = q('.val');
      const tag = q('.tag');
      const bar = q('.scalebar').getBoundingClientRect();
      const rr = row.getBoundingClientRect();
      return {
        name: name.textContent,
        nameWidth: name.clientWidth,
        nameFull: name.scrollWidth,
        value: value.textContent,
        valueWidth: value.clientWidth,
        valueFull: value.scrollWidth,
        tag: tag.textContent,
        tagWidth: tag.clientWidth,
        tagFull: tag.scrollWidth,
        barRight: bar.right - rr.left,
        rowWidth: row.clientWidth,
        scale: q('.scale').textContent,
        facts: window.__leadline.makeFigure().figureFacts,
      };
    });
    const texts = await figureTexts(densePhone);
    const factRow = `#${index + 1} ${dense.name}`;
    check(
      `phone ${size} percent dense row keeps name, value, bad tag and bar in the picture`,
      dense.nameWidth + 1 >= dense.nameFull && dense.valueWidth + 1 >= dense.valueFull && dense.tag.includes('bad') && dense.tagWidth + 1 >= dense.tagFull && dense.barRight <= dense.rowWidth + 1 && dense.facts.includes('Row scales changed') && dense.facts.includes(factRow) && dense.facts.includes(dense.scale) && texts.includes(dense.name),
      JSON.stringify({ dense, factRow, namePrinted: texts.includes(dense.name) }),
    );
  }
  const phoneEdges = await densePhone.evaluate(() => [...document.querySelectorAll('#labels .row-label')].slice(2, 4).map((row) => {
    const rr = row.getBoundingClientRect();
    const name = row.querySelector('.name').getBoundingClientRect();
    const bar = row.querySelector('.scalebar').getBoundingClientRect();
    const style = getComputedStyle(row);
    return { compact: row.classList.contains('compact'), nameLeft: name.left - rr.left, barRight: bar.right - rr.left, paddingLeft: style.paddingLeft, paddingRight: style.paddingRight };
  }));
  check(
    'marked and unmarked phone rows share the same left and right edges',
    Math.abs(phoneEdges[0].nameLeft - phoneEdges[1].nameLeft) <= 0.6 && Math.abs(phoneEdges[0].barRight - phoneEdges[1].barRight) <= 0.6 && phoneEdges[0].paddingLeft === phoneEdges[1].paddingLeft && phoneEdges[0].paddingRight === phoneEdges[1].paddingRight,
    JSON.stringify(phoneEdges),
  );

  await densePhone.evaluate(() => {
    document.documentElement.style.fontSize = '100%';
    document.documentElement.style.setProperty('--labels-w', '5rem');
  });
  await settle(densePhone);
  const crowdedDense = await densePhone.locator('#labels .row-label').nth(2).evaluate((row) => {
    const q = (selector) => row.querySelector(selector);
    const name = q('.name');
    const value = q('.val');
    const tag = q('.tag');
    const bar = q('.scalebar').getBoundingClientRect();
    const rr = row.getBoundingClientRect();
    return {
      nameWidth: name.clientWidth,
      nameFull: name.scrollWidth,
      valueWidth: value.clientWidth,
      valueFull: value.scrollWidth,
      valueHidden: value.hidden,
      tagWidth: tag.clientWidth,
      tagFull: tag.scrollWidth,
      tagHidden: tag.hidden,
      barRight: bar.right - rr.left,
      rowWidth: row.clientWidth,
    };
  });
  check(
    'crowded dense phone row drops the tag before the short name or value',
    crowdedDense.tagHidden && !crowdedDense.valueHidden && crowdedDense.nameWidth + 1 >= crowdedDense.nameFull && crowdedDense.valueWidth + 1 >= crowdedDense.valueFull && crowdedDense.barRight <= crowdedDense.rowWidth + 1,
    JSON.stringify(crowdedDense),
  );
  await densePhone.close();

  // At 390 px and 200 percent text the controls are whole, do not cover the channel words or numbers, and the page does not grow sideways.
  const phone = await newPage({ width: 390, height: 844 }, 2);
  await openGenerated(phone);
  await phone.evaluate(() => { document.documentElement.style.fontSize = '32px'; });
  await settle(phone);
  await phone.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
  await phone.locator('#labels .row-label').nth(0).evaluate((el) => el.focus());
  await settle(phone);
  const fit = await phone.evaluate((overlapText) => {
    const overlapFn = (a, b) => a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
    const row = [...document.querySelectorAll('#labels .row-label')][0];
    const buttons = [...document.querySelectorAll('#viewer > .row-tools .row-tool')].map((el) => {
      const r = el.getBoundingClientRect();
      return { w: r.width, h: r.height, left: r.left, right: r.right, top: r.top, bottom: r.bottom, visible: getComputedStyle(el).visibility !== 'hidden' };
    });
    const parts = [...row.querySelectorAll('.name,.scalebar,.scale,.val')].map((el) => {
      const r = el.getBoundingClientRect();
      return { kind: el.className, left: r.left, right: r.right, top: r.top, bottom: r.bottom };
    });
    return {
      overflow: document.documentElement.scrollWidth - window.innerWidth,
      buttons,
      covers: buttons.filter((b) => parts.some((p) => overlapFn(b, p))).length,
      labelsWidth: document.getElementById('labels').getBoundingClientRect().width,
      win: window.innerWidth,
    };
  });
  check(
    '390 px at 200 percent text keeps controls whole and off the channel words and numbers',
    fit.overflow <= 0 && fit.buttons.length === 3 && fit.covers === 0 && fit.buttons.every((b) => b.visible && b.w >= 24 && b.h >= 24 && b.left >= -0.5 && b.right <= fit.win + 0.5),
    JSON.stringify(fit),
  );
  await phone.screenshot({ path: join(out, 'channel-phone-200.png') });
  check('phone channel checks made no off-origin requests', phone.offOrigin.length === 0, phone.offOrigin.join(', '));
  check('phone channel checks had no page errors', phone.errors.length === 0, phone.errors.join(' | '));
  await phone.close();
} finally {
  await browser.close();
  await new Promise((r) => server.httpServer.close(r));
}
const failed = results.filter((r) => !r.ok).length;
console.log(`${results.length - failed} of ${results.length} checks passed`);
process.exit(failed ? 1 : 0);
