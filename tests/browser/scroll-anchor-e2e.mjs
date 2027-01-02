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
async function waitViewport(page, width, height) {
  await page.waitForFunction(([w, h]) => window.innerWidth === w && window.innerHeight === h, [width, height], { timeout: 10000 });
  await settle(page);
  await settle(page);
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

async function runHeightScenario(count, position, focused) {
  const { context, page } = await newPage();
  await openFile(page, count);
  let focusIndex = -1;
  const middleFloat = count === 64 ? 20.37 : 120.37;
  if (focused) {
    focusIndex = Math.floor(middleFloat) + 3;
    await page.locator('#labels .row-label').nth(focusIndex).evaluate((el) => el.focus());
    await settle(page);
  }
  if (position === 'middle') await setScrollFloat(page, middleFloat);
  else await scrollToEnd(page);
  const initial = await probe(page);
  await page.setViewportSize({ width: 1361, height: 500 });
  await waitViewport(page, 1361, 500);
  const smaller = await probe(page);
  await page.setViewportSize({ width: 1361, height: 758 });
  await waitViewport(page, 1361, 758);
  const restored = await probe(page);
  let ok = page.errors.length === 0;
  if (position === 'bottom') {
    ok &&= Math.abs(smaller.scroll - smaller.maxScroll) <= 1.5 && Math.abs(restored.scroll - restored.maxScroll) <= 1.5;
  } else if (!focused) {
    ok &&= closeEnough(smaller.float, initial.float, 0.06) && closeEnough(restored.float, initial.float, 0.12) && restored.firstRow === initial.firstRow;
  }
  if (focused) ok &&= smaller.activeWholly && restored.activeWholly && smaller.activeIndex === focusIndex && restored.activeIndex === focusIndex && restored.firstRow === initial.firstRow;
  ok &&= Math.abs(smaller.labelScroll - smaller.scroll) <= 0.5 && Math.abs(restored.labelScroll - restored.scroll) <= 0.5;
  check(
    `${engineName} ${count} rows ${position} ${focused ? 'with' : 'without'} focus survives a window height change`,
    ok,
    JSON.stringify({ initial, smaller, restored, errors: page.errors }),
  );
  await context.close();
}

const POSITIONS = 'FP1 FPZ FP2 AF7 AF3 AFZ AF4 AF8 F9 F7 F5 F3 F1 FZ F2 F4 F6 F8 F10 FT9 FT7 FC5 FC3 FC1 FCZ FC2 FC4 FC6 FT8 FT10 T9 T7 C5 C3 C1 CZ C2 C4 C6 T8 T10 TP9 TP7 CP5 CP3 CP1 CPZ CP2 CP4 CP6 TP8 TP10 P9 P7 P5 P3 P1 PZ P2 P4 P6 P8 P10'.split(' ');

async function focusRow(page, index) {
  await page.locator('#labels .row-label').nth(index).click();
  await settle(page);
}

async function runFocusedEndResizeScenario(startHeight, heights) {
  const { context, page } = await newPage({ width: 1361, height: startHeight });
  await openFile(page, 64);
  await focusRow(page, 45); // X46
  await scrollToEnd(page);
  const initial = await probe(page);
  const states = [];
  for (const height of heights) {
    await page.setViewportSize({ width: 1361, height });
    await waitViewport(page, 1361, height);
    states.push({ height, ...(await probe(page)) });
  }
  const ok = page.errors.length === 0 && initial.activeIndex === 45 && states.every((s) => Math.abs(s.scroll - s.maxScroll) <= 1.5 && Math.abs(s.labelScroll - s.scroll) <= 0.5);
  check(
    `${engineName} focused X46 keeps the end through heights ${[startHeight, ...heights].join(', ')}`,
    ok,
    JSON.stringify({ initial, states, errors: page.errors }),
  );
  await context.close();
}

async function runNearEndResizeScenario() {
  const { context, page } = await newPage({ width: 1361, height: 500 });
  await openFile(page, 64);
  await focusRow(page, 45); // X46
  await page.evaluate(() => {
    const wrap = document.getElementById('traces-wrap');
    const rowH = document.querySelector('.row-label').getBoundingClientRect().height;
    wrap.scrollTop = Math.max(0, wrap.scrollHeight - wrap.clientHeight - 2 * rowH);
  });
  await settle(page);
  const initial = await probe(page);
  await page.setViewportSize({ width: 1361, height: 640 });
  await waitViewport(page, 1361, 640);
  const grown = await probe(page);
  await page.setViewportSize({ width: 1361, height: 350 });
  await waitViewport(page, 1361, 350);
  const shrunk = await probe(page);
  await page.setViewportSize({ width: 1361, height: 500 });
  await waitViewport(page, 1361, 500);
  const restored = await probe(page);
  const expectedGrown = grown.maxScroll;
  // The growth clamps the near-end position to the end. Once it is there, the end rule applies to the shrink.
  const expectedShrunk = shrunk.maxScroll;
  const expectedRestored = Math.min(shrunk.scroll, restored.maxScroll);
  const ok = page.errors.length === 0
    && initial.activeIndex === 45
    && Math.abs(grown.scroll - expectedGrown) <= 1.5
    && Math.abs(shrunk.scroll - expectedShrunk) <= 1.5
    && Math.abs(restored.scroll - expectedRestored) <= 1.5
    && Math.abs(restored.labelScroll - restored.scroll) <= 0.5;
  check(
    `${engineName} focus near the end does not re-anchor a same-height resize`,
    ok,
    JSON.stringify({ initial, grown, shrunk, restored, expected: { grown: expectedGrown, shrunk: expectedShrunk, restored: expectedRestored }, errors: page.errors }),
  );
  await context.close();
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
    await runHeightScenario(count, 'middle', false);
    await runHeightScenario(count, 'middle', true);
    await runHeightScenario(count, 'bottom', false);
  }
  await runFocusedEndResizeScenario(500, [640, 350, 500]);
  await runFocusedEndResizeScenario(758, [900, 758]);
  await runNearEndResizeScenario();
  await runSecondFileAtEndScenario();
  await runMontageAtEndScenario();
} finally {
  await browser.close();
  server.httpServer.close();
}

const failed = results.filter((r) => !r.ok);
console.log(`${results.length - failed.length}/${results.length} scroll anchor browser checks passed`);
if (failed.length) process.exit(1);
