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
const ready = (page) => page.waitForFunction(() => window.__leadline?.ready, null, { timeout: 60000 });

function edf(count, records = 5, rate = 100) {
  const f = (v, w) => String(v).padEnd(w, ' ').slice(0, w);
  const signals = Array.from({ length: count }, (_, index) => ({
    label: `X${index + 1}`, unit: 'uV', spr: rate, pmin: -100, pmax: 100, phase: index,
  }));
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
        const value = 30 * Math.sin(2 * Math.PI * (3 + (index % 9)) * t + s.phase);
        const digital = Math.round((value - s.pmin) / (s.pmax - s.pmin) * 65535 - 32768);
        bytes.writeInt16LE(Math.max(-32768, Math.min(32767, digital)), 2 * k);
      }
      parts.push(bytes);
    }
  }
  return Buffer.concat(parts);
}

async function newPage() {
  const context = await browser.newContext({ viewport: { width: 1361, height: 758 }, deviceScaleFactor: 1, reducedMotion: 'reduce', colorScheme: 'light' });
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

async function openFile(page, count) {
  await page.setInputFiles('#file-input', { name: `rows${count}.edf`, mimeType: 'application/octet-stream', buffer: edf(count) });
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
  await page.waitForTimeout(120);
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
  await page.waitForTimeout(160);
  await settle(page);
  const smaller = await probe(page);
  await page.setViewportSize({ width: 1361, height: 758 });
  await page.waitForTimeout(160);
  await settle(page);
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
} finally {
  await browser.close();
  server.httpServer.close();
}

const failed = results.filter((r) => !r.ok);
console.log(`${results.length - failed.length}/${results.length} scroll anchor browser checks passed`);
if (failed.length) process.exit(1);
