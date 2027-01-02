// End-to-end checks that row-height changes keep the same channels in view.
// Usage: node tests/browser/scroll-anchor-e2e.mjs [chromium|webkit]
import { preview } from 'vite';
import { chromium, webkit } from 'playwright-core';

const engineName = process.argv[2] || 'chromium';
const PORT = 5199;
const ORIGIN = `http://localhost:${PORT}`;
const server = await preview({ preview: { port: PORT, strictPort: true }, logLevel: 'error' });
const browser = engineName === 'webkit'
  ? await webkit.launch({ headless: true })
  : await chromium.launch({ channel: 'chrome', headless: true });
const results = [];
const check = (name, ok, detail = '') => {
  results.push({ name, ok });
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? `  (${detail})` : ''}`);
};

const settle = (page) => page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
async function waitViewport(page, width, height, expectedScroll) {
  await page.waitForFunction(([w, h, want]) => {
    const wrap = document.getElementById('traces-wrap');
    const labels = document.getElementById('labels');
    return window.innerWidth === w && window.innerHeight === h
      && Math.abs(wrap.scrollTop - want) <= 0.5
      && Math.abs(labels.scrollTop - want) <= 0.5;
  }, [width, height, expectedScroll], { timeout: 10000 });
}
const ready = (page) => page.waitForFunction(() => window.__leadline?.ready, null, { timeout: 60000 });

function edf(count, records = 5, rate = 100, labels = null, stages = false) {
  const f = (v, w) => String(v).padEnd(w, ' ').slice(0, w);
  const signals = Array.from({ length: count }, (_, index) => ({
    label: labels?.[index] ?? `X${index + 1}`, unit: 'uV', spr: rate, pmin: -100, pmax: 100, phase: index,
  }));
  const n = signals.length + (stages ? 1 : 0);
  const head =
    f(0, 8) + f('X X X X', 80) + f('Startdate 01-JAN-2020 X X X', 80) + '01.01.2022.00.00' + f(256 * (n + 1), 8) + f(stages ? 'EDF+C' : '', 44) + f(records, 8) + f(1, 8) + f(n, 4) +
    [...signals.map((s) => f(s.label, 16)), ...(stages ? [f('EDF Annotations', 16)] : [])].join('') +
    [...signals.map(() => f('', 80)), ...(stages ? [f('', 80)] : [])].join('') +
    [...signals.map((s) => f(s.unit, 8)), ...(stages ? [f('', 8)] : [])].join('') +
    [...signals.map((s) => f(s.pmin, 8)), ...(stages ? [f(-100, 8)] : [])].join('') +
    [...signals.map((s) => f(s.pmax, 8)), ...(stages ? [f(100, 8)] : [])].join('') +
    [...signals.map(() => f(-32768, 8)), ...(stages ? [f(-32768, 8)] : [])].join('') +
    [...signals.map(() => f(32767, 8)), ...(stages ? [f(32767, 8)] : [])].join('') +
    [...signals.map(() => f('', 80)), ...(stages ? [f('', 80)] : [])].join('') +
    [...signals.map((s) => f(s.spr, 8)), ...(stages ? [f(rate, 8)] : [])].join('') +
    [...signals.map(() => f('', 32)), ...(stages ? [f('', 32)] : [])].join('');
  const parts = [Buffer.from(head, 'latin1')];
  for (let r = 0; r < records; r++) {
    for (const [index, s] of signals.entries()) {
      const bytes = Buffer.alloc(2 * s.spr);
      for (let k = 0; k < s.spr; k++) {
        const t = r + k / s.spr;
        const value = 30 * Math.sin(2 * Math.PI * (3 + (index % 9)) * t + s.phase);
        const digital = Math.round((value - s.pmin) / (s.pmax - s.pmin) * 65535 - 32768);
        bytes.writeInt16LE(Math.max(-32768, Math.min(32767, digital)), 2 * k);
      }
      parts.push(bytes);
    }
    if (stages) {
      let tal = `+${r}\x14\x14\0`;
      if (r === 0) tal += '+0\x1530\x14Sleep stage W\x14\0';
      const bytes = Buffer.alloc(2 * rate);
      bytes.write(tal, 0, 'latin1');
      parts.push(bytes);
    }
  }
  return Buffer.concat(parts);
}

async function newPage(viewport = { width: 1361, height: 758 }) {
  const context = await browser.newContext({ viewport, deviceScaleFactor: 1, reducedMotion: 'reduce', colorScheme: 'light' });
  const page = await context.newPage();
  page.errors = [];
  page.on('pageerror', (e) => page.errors.push(String(e)));
  page.on('console', (m) => {
    if (m.type() === 'error') page.errors.push(m.text());
  });
  await page.goto(`${ORIGIN}/`, { waitUntil: 'domcontentloaded' });
  await page.evaluate(() => document.fonts.ready);
  return { context, page };
}

async function openFile(page, count, labels = null, stages = false) {
  await page.setInputFiles('#file-input', { name: `rows${count}.edf`, mimeType: 'application/octet-stream', buffer: edf(count, 5, 100, labels, stages) });
  await ready(page);
  await settle(page);
}

async function probe(page) {
  return page.evaluate(() => {
    const wrap = document.getElementById('traces-wrap');
    const labels = document.getElementById('labels');
    const rows = [...document.querySelectorAll('.row-label')];
    const first = rows[0]?.getBoundingClientRect();
    const active = document.activeElement?.closest?.('.row-label') ?? null;
    const activeIndex = active ? rows.indexOf(active) : -1;
    const wrapRect = wrap.getBoundingClientRect();
    const activeRect = active?.getBoundingClientRect() ?? null;
    const rowH = first?.height ?? 0;
    return {
      scroll: wrap.scrollTop,
      labelScroll: labels.scrollTop,
      rowH,
      rows: rows.length,
      visible: wrap.clientHeight,
      scrollHeight: wrap.scrollHeight,
      maxScroll: Math.max(0, wrap.scrollHeight - wrap.clientHeight),
      float: rowH ? wrap.scrollTop / rowH : 0,
      firstRow: rowH ? Math.floor(wrap.scrollTop / rowH) : 0,
      activeIndex,
      activeWholly: !!(activeRect && activeRect.top >= wrapRect.top - 0.5 && activeRect.bottom <= wrapRect.bottom + 0.5),
      activePartly: !!(activeRect && activeRect.bottom > wrapRect.top + 0.5 && activeRect.top < wrapRect.bottom - 0.5),
      reads: window.__anchorReads,
      rootSize: Number.parseFloat(getComputedStyle(document.documentElement).fontSize),
    };
  });
}

async function setScrollFloat(page, value) {
  await page.evaluate((v) => {
    const wrap = document.getElementById('traces-wrap');
    const rowH = document.querySelector('.row-label').getBoundingClientRect().height;
    wrap.scrollTop = v * rowH;
  }, value);
  await settle(page);
}

async function scrollToEnd(page) {
  await page.evaluate(() => {
    const wrap = document.getElementById('traces-wrap');
    wrap.scrollTop = wrap.scrollHeight;
  });
  await settle(page);
}

async function setText(page, percent) {
  const size = 16 * percent / 100;
  if (engineName === 'webkit') {
    await page.evaluate((s) => {
      document.documentElement.style.fontSize = s === 16 ? '' : `${s}px`;
    }, size);
  } else {
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('Page.setFontSizes', { fontSizes: { standard: size, fixed: size } });
  }
  await page.waitForFunction((s) => Math.abs(Number.parseFloat(getComputedStyle(document.documentElement).fontSize) - s) < 0.05, size, { timeout: 10000 });
  await settle(page);
  await settle(page);
}

function closeEnough(a, b, tolerance) {
  return Math.abs(a - b) <= tolerance;
}

async function runTextScenario(count, focusMode, position) {
  const { context, page } = await newPage();
  await openFile(page, count);
  const middleFloat = count === 64 ? 20.37 : 120.37;
  let focusIndex = -1;
  if (focusMode !== 'none') {
    focusIndex = position === 'top' ? 0 : position === 'bottom' ? count - 1 : Math.floor(middleFloat) + 3;
    if (focusMode === 'outside') focusIndex = 1;
    await page.locator('#labels .row-label').nth(focusIndex).evaluate((el) => el.focus());
    await settle(page);
  }
  if (position === 'top') await setScrollFloat(page, 0);
  else if (position === 'middle') await setScrollFloat(page, middleFloat);
  else await scrollToEnd(page);
  if (focusMode === 'outside') {
    // The focus is deliberately outside the visible rows, so the top row must be the anchor.
    focusIndex = 1;
  }
  const initial = await probe(page);
  const initialFloat = initial.float;
  const states = [];
  let ok = initial.rows === count && initial.rowH > 0 && Math.abs(initial.labelScroll - initial.scroll) <= 0.5;

  for (const percent of [125, 150, 200, 100]) {
    await setText(page, percent);
    const now = await probe(page);
    states.push({ percent, scroll: now.scroll, rowH: now.rowH, float: now.float, firstRow: now.firstRow, activeIndex: now.activeIndex, activeWholly: now.activeWholly, maxScroll: now.maxScroll });
    if (Math.abs(now.labelScroll - now.scroll) > 0.5) ok = false;
    if (position === 'bottom') {
      if (Math.abs(now.scroll - now.maxScroll) > 1.5) ok = false;
    } else if (focusMode === 'visible') {
      if (now.activeIndex !== focusIndex || !now.activeWholly) ok = false;
    } else if (!closeEnough(now.float, initialFloat, 0.06)) {
      ok = false;
    }
  }

  const back = await probe(page);
  if (!closeEnough(back.rowH, initial.rowH, 0.5)) ok = false;
  if (position === 'bottom') {
    if (Math.abs(back.scroll - back.maxScroll) > 1.5) ok = false;
  } else if (!closeEnough(back.float, initialFloat, 0.12) || back.firstRow !== initial.firstRow) {
    ok = false;
  }
  if (focusMode === 'visible' && (!back.activeWholly || back.activeIndex !== focusIndex)) ok = false;
  if (page.errors.length) ok = false;
  check(
    `${engineName} ${count} rows ${position} ${focusMode} focus keeps the same rows through 125, 150, 200 and back`,
    ok,
    JSON.stringify({ initial: { scroll: initial.scroll, rowH: initial.rowH, float: initial.float, firstRow: initial.firstRow, activeIndex: initial.activeIndex }, states, back: { scroll: back.scroll, rowH: back.rowH, float: back.float, firstRow: back.firstRow, activeIndex: back.activeIndex, activeWholly: back.activeWholly }, errors: page.errors }),
  );
  await context.close();
}

/** At the end of the list with the topmost whole row focused: larger text must not push that row out. */
async function runHighFocusAtEndScenario(count) {
  const { context, page } = await newPage();
  await openFile(page, count);
  await scrollToEnd(page);
  const end = await probe(page);
  const focusIndex = Math.ceil(end.float);
  await page.locator('#labels .row-label').nth(focusIndex).evaluate((el) => el.focus({ preventScroll: true }));
  await settle(page);
  const states = [await probe(page)];
  for (const percent of [125, 150, 200, 100]) {
    await setText(page, percent);
    states.push(await probe(page));
  }
  const back = states.at(-1);
  const ok = end.maxScroll > 0 && focusIndex < count - 2 && page.errors.length === 0
    && states.every((x) => x.activeIndex === focusIndex && x.activeWholly && Math.abs(x.labelScroll - x.scroll) <= 0.5)
    && Math.abs(back.scroll - end.scroll) <= 1.5;
  check(
    `${engineName} ${count} rows at the end keep the topmost focused row in view through 125, 150, 200 and back`,
    ok,
    JSON.stringify({ focusIndex, states: states.map((x) => ({ scroll: x.scroll, maxScroll: x.maxScroll, rowH: x.rowH, activeIndex: x.activeIndex, activeWholly: x.activeWholly })), errors: page.errors }),
  );
  await context.close();
}

const POSITIONS = 'FP1 FPZ FP2 AF7 AF3 AFZ AF4 AF8 F9 F7 F5 F3 F1 FZ F2 F4 F6 F8 F10 FT9 FT7 FC5 FC3 FC1 FCZ FC2 FC4 FC6 FT8 FT10 T9 T7 C5 C3 C1 CZ C2 C4 C6 T8 T10 TP9 TP7 CP5 CP3 CP1 CPZ CP2 CP4 CP6 TP8 TP10 P9 P7 P5 P3 P1 PZ P2 P4 P6 P8 P10'.split(' ');

async function focusRow(page, index) {
  await page.locator('#labels .row-label').nth(index).click();
  await settle(page);
}

// Measured on 7d87f8473f57cf336b8628f31f086c771ba9e1b7 in Chromium and WebKit at width 1361: each browser keeps or restores
// these same-row-height positions itself. The test must not improve on them with an end rule or a focus nudge.
async function runMeasuredHeightScenario(name, { focusIndex = -1, setup, startHeight = 758, heights, expected }) {
  const { context, page } = await newPage({ width: 1361, height: startHeight });
  await openFile(page, 64);
  if (focusIndex >= 0) await focusRow(page, focusIndex);
  await setup(page);
  await settle(page);
  const states = [{ height: startHeight, ...(await probe(page)) }];
  for (const [index, height] of heights.entries()) {
    await page.setViewportSize({ width: 1361, height });
    await waitViewport(page, 1361, height, expected[index + 1]);
    states.push({ height, ...(await probe(page)) });
  }
  const actual = states.map((state) => state.scroll);
  const labels = states.map((state) => state.labelScroll);
  const ok = page.errors.length === 0
    && states.length === expected.length
    && states.every((state, index) => Math.abs(state.scroll - expected[index]) <= 0.75 && Math.abs(state.labelScroll - expected[index]) <= 0.75)
    && (focusIndex < 0 || states.every((state) => state.activeIndex === focusIndex));
  check(
    `${engineName} ${name} keeps the measured 7d87f84 scroll positions through heights ${[startHeight, ...heights].join(', ')}`,
    ok,
    JSON.stringify({ states, actual, labels, expected, errors: page.errors }),
  );
  await context.close();
}

async function scrollDirect(page, value) {
  await page.evaluate((scroll) => {
    document.getElementById('traces-wrap').scrollTop = scroll;
  }, value);
  await settle(page);
}

async function scrollNearEnd(page) {
  await page.evaluate(() => {
    const wrap = document.getElementById('traces-wrap');
    const rowH = document.querySelector('.row-label').getBoundingClientRect().height;
    wrap.scrollTop = Math.max(0, wrap.scrollHeight - wrap.clientHeight - 2 * rowH);
  });
  await settle(page);
}

async function runSecondFileAtEndScenario() {
  const { context, page } = await newPage();
  await openFile(page, 64);
  await scrollToEnd(page);
  const first = await probe(page);
  await openFile(page, 256, null, true);
  const second = await probe(page);
  const ok = page.errors.length === 0
    && second.rows === 256
    && Math.abs(second.scroll - first.scroll) <= 1.5
    && second.maxScroll > first.scroll + 100
    && Math.abs(second.labelScroll - second.scroll) <= 0.5;
  check(
    `${engineName} a second file keeps the browser scroll instead of the first file end anchor`,
    ok,
    JSON.stringify({ first, second, errors: page.errors }),
  );
  await context.close();
}

async function runMontageAtEndScenario() {
  const { context, page } = await newPage();
  await openFile(page, POSITIONS.length, POSITIONS);
  await scrollToEnd(page);
  await page.selectOption('#montage', 'bipolar');
  await ready(page);
  await settle(page);
  const after = await probe(page);
  const ok = page.errors.length === 0 && after.rows < POSITIONS.length && after.scroll <= 1.5 && Math.abs(after.labelScroll - after.scroll) <= 0.5;
  check(
    `${engineName} a montage change starts at the top without an old-file anchor`,
    ok,
    JSON.stringify({ after, errors: page.errors }),
  );
  await context.close();
}

try {
  for (const count of [64, 256]) {
    for (const position of ['top', 'middle', 'bottom']) {
      await runTextScenario(count, 'none', position);
      await runTextScenario(count, 'visible', position);
    }
    await runTextScenario(count, 'outside', 'middle');
    await runHighFocusAtEndScenario(count);
  }
  const fullHeights = [900, 758, 500, 640, 350, 500];
  const endExpected = engineName === 'webkit' ? [652, 510, 510, 510, 510, 510, 510] : [652, 510, 652, 652, 652, 652, 652];
  const nearEndExpected = engineName === 'webkit' ? [874, 770, 770, 770] : [874, 770, 874, 874];
  for (const [rowName, focusIndex] of [['X46', 45], ['X40', 39]]) {
    await runMeasuredHeightScenario(`focused ${rowName} at the end`, { focusIndex, setup: scrollToEnd, heights: fullHeights, expected: endExpected });
    await runMeasuredHeightScenario(`focused ${rowName} near the end`, { focusIndex, setup: scrollNearEnd, startHeight: 500, heights: [640, 350, 500], expected: nearEndExpected });
    await runMeasuredHeightScenario(`focused ${rowName} at the top`, { focusIndex, setup: (page) => setScrollFloat(page, 0), heights: fullHeights, expected: [0, 0, 0, 0, 0, 0, 0] });
    await runMeasuredHeightScenario(`focused ${rowName} in the middle`, { focusIndex, setup: (page) => scrollDirect(page, 400), heights: fullHeights, expected: [400, 400, 400, 400, 400, 400, 400] });
  }
  await runSecondFileAtEndScenario();
  await runMontageAtEndScenario();
} finally {
  await browser.close();
  server.httpServer.close();
}

const failed = results.filter((r) => !r.ok);
console.log(`${results.length - failed.length}/${results.length} scroll anchor browser checks passed`);
if (failed.length) process.exit(1);
