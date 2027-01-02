// Browser measurements for the exact top-bar layout and for stable text wrapping.
import { chromium } from 'playwright-core';
import { spawn } from 'node:child_process';

const server = spawn('npx', ['vite', 'preview', '--host', '127.0.0.1', '--port', '5193'], { stdio: 'ignore' });
async function waitReady() {
  for (let i = 0; i < 80; i++) {
    try {
      const r = await fetch('http://127.0.0.1:5193/');
      if (r.ok) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('vite preview did not start');
}
await waitReady();
const browser = await chromium.launch({ channel: 'chrome', headless: true });
const results = [];
function check(name, ok, details = '') {
  results.push({ name, ok });
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${details ? `  (${details})` : ''}`);
}
const settle = (page) => page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
const ready = async (page) => {
  await page.waitForFunction(() => window.__leadline?.ready, null, { timeout: 60000 });
  await settle(page);
};
function ascii(text, width) {
  const b = Buffer.alloc(width, 0x20);
  b.write(String(text), 0, Math.min(width, Buffer.byteLength(String(text))), 'ascii');
  return b;
}
function clinical13() {
  const ns = 13;
  const seconds = 12;
  const rate = 128;
  const fixed = [
    ascii('0', 8), ascii('leadline layout test', 80), ascii('synthetic', 80), ascii('01.01.20', 8), ascii('00.00.00', 8),
    ascii(String(256 + ns * 256), 8), ascii('', 44), ascii(String(seconds), 8), ascii('1', 8), ascii(String(ns), 4),
  ];
  const parts = [
    Buffer.concat(Array.from({ length: ns }, (_, i) => ascii(`EEG C${i + 1}-REF`, 16))),
    Buffer.concat(Array.from({ length: ns }, () => ascii('', 80))),
    Buffer.concat(Array.from({ length: ns }, () => ascii('uV', 8))),
    Buffer.concat(Array.from({ length: ns }, () => ascii('-100', 8))),
    Buffer.concat(Array.from({ length: ns }, () => ascii('100', 8))),
    Buffer.concat(Array.from({ length: ns }, () => ascii('-32768', 8))),
    Buffer.concat(Array.from({ length: ns }, () => ascii('32767', 8))),
    Buffer.concat(Array.from({ length: ns }, () => ascii('', 80))),
    Buffer.concat(Array.from({ length: ns }, () => ascii(String(rate), 8))),
    Buffer.concat(Array.from({ length: ns }, () => ascii('', 32))),
  ];
  return Buffer.concat([...fixed, ...parts, Buffer.alloc(seconds * ns * rate * 2)]);
}
function fourChannelEdf() {
  const ns = 4;
  const seconds = 80;
  const rate = 128;
  const fixed = [
    ascii('0', 8), ascii('leadline row geometry test', 80), ascii('synthetic', 80), ascii('01.01.20', 8), ascii('00.00.00', 8),
    ascii(String(256 + ns * 256), 8), ascii('', 44), ascii(String(seconds), 8), ascii('1', 8), ascii(String(ns), 4),
  ];
  const parts = [
    Buffer.concat(Array.from({ length: ns }, (_, i) => ascii(`EEG C${i + 1}-REF`, 16))),
    Buffer.concat(Array.from({ length: ns }, () => ascii('', 80))),
    Buffer.concat(Array.from({ length: ns }, () => ascii('uV', 8))),
    Buffer.concat(Array.from({ length: ns }, () => ascii('-100', 8))),
    Buffer.concat(Array.from({ length: ns }, () => ascii('100', 8))),
    Buffer.concat(Array.from({ length: ns }, () => ascii('-32768', 8))),
    Buffer.concat(Array.from({ length: ns }, () => ascii('32767', 8))),
    Buffer.concat(Array.from({ length: ns }, () => ascii('', 80))),
    Buffer.concat(Array.from({ length: ns }, () => ascii(String(rate), 8))),
    Buffer.concat(Array.from({ length: ns }, () => ascii('', 32))),
  ];
  return Buffer.concat([...fixed, ...parts, Buffer.alloc(seconds * ns * rate * 2)]);
}

function hourEdf(hours = 30) {
  const ns = 1;
  const rate = 1;
  const seconds = hours * 3600;
  const fixed = [
    ascii('0', 8), ascii('leadline clock test', 80), ascii('synthetic', 80), ascii('01.01.20', 8), ascii('00.00.00', 8),
    ascii(String(256 + ns * 256), 8), ascii('', 44), ascii(String(seconds), 8), ascii('1', 8), ascii(String(ns), 4),
  ];
  const parts = [
    ascii('EEG Cz', 16), ascii('', 80), ascii('uV', 8), ascii('-100', 8), ascii('100', 8), ascii('-32768', 8), ascii('32767', 8), ascii('', 80), ascii(String(rate), 8), ascii('', 32),
  ];
  return Buffer.concat([...fixed, ...parts, Buffer.alloc(seconds * ns * rate * 2)]);
}

/* Numbers measured in Chromium on e9b616f with the sleep sample. The clinical
   recording produced the same boxes. Widths are CSS pixels. */
const expected = {
  1024: { barH: 64, controlsW: 0, controlsH: 0, rows: 0, fields: [0, 0, 0, 0, 0, 0, 0] },
  1200: { barH: 79, controlsW: 770.188, controlsH: 44, rows: 1, fields: [96, 74, 70, 70, 229.188, 90, 110] },
  1280: { barH: 79, controlsW: 837.25, controlsH: 44, rows: 1, fields: [163.063, 74, 70, 70, 229.188, 90, 110] },
  1366: { barH: 79, controlsW: 923.141, controlsH: 44, rows: 1, fields: [248.953, 74, 70, 70, 229.188, 90, 110] },
  1440: { barH: 64, controlsW: 859.813, controlsH: 44, rows: 1, fields: [121.625, 78, 74, 74, 229.188, 94, 114] },
  1600: { barH: 64, controlsW: 1019.5, controlsH: 44, rows: 1, fields: [281.313, 78, 74, 74, 229.188, 94, 114] },
  1920: { barH: 64, controlsW: 1024.188, controlsH: 44, rows: 1, fields: [286, 78, 74, 74, 229.188, 94, 114] },
};
const narrowOpenLayout = {
  barH: 193,
  controlsW: 992,
  controlsH: 111,
  rows: 2,
  fields: [286, 78, 74, 74, 229.1875, 94, 114],
};
const names = ['Montage', 'High-pass', 'Low-pass', 'Notch', 'Gain and sensitivity', 'Window', 'Grid'];
async function measureLayout(page) {
  return page.evaluate((names) => {
    const bar = document.querySelector('.bar').getBoundingClientRect();
    const controls = document.getElementById('controls');
    const cr = controls.getBoundingClientRect();
    const fields = [...controls.querySelectorAll('.field')].map((el) => {
      const r = el.getBoundingClientRect();
      return { name: el.querySelector('span')?.textContent?.trim() ?? '', w: r.width, h: r.height, top: r.top };
    });
    const ordered = names.map((name) => fields.find((f) => f.name === name) ?? { w: -1, h: -1, top: -1 });
    return {
      barH: bar.height,
      controlsW: cr.width,
      controlsH: cr.height,
      rows: new Set(ordered.filter((f) => f.w > 0).map((f) => Math.round(f.top))).size,
      fields: ordered.map((f) => f.w),
      heights: ordered.map((f) => f.h),
      fontStatus: document.fonts.status,
      overflow: document.documentElement.scrollWidth - window.innerWidth,
    };
  }, names);
}
function closeEnough(actual, want, tolerance = 0.5) {
  return Math.abs(actual - want) <= tolerance;
}
function layoutMatches(actual, want) {
  return closeEnough(actual.barH, want.barH) &&
    closeEnough(actual.controlsW, want.controlsW) &&
    closeEnough(actual.controlsH, want.controlsH) &&
    actual.rows === want.rows &&
    actual.fields.every((w, i) => closeEnough(w, want.fields[i])) &&
    actual.heights.every((h) => h === 0 ? want.rows === 0 : closeEnough(h, 44)) &&
    actual.overflow <= 0;
}
async function measureControlRows(page) {
  return page.evaluate(() => {
    const fields = [...document.querySelectorAll('#controls > .field')].filter((el) => el.getBoundingClientRect().width > 0);
    return new Set(fields.map((el) => Math.round(el.getBoundingClientRect().top))).size;
  });
}

try {
  for (const width of [1024, 1200, 1280, 1366, 1440, 1600, 1920]) {
    const context = await browser.newContext({ viewport: { width, height: 900 }, deviceScaleFactor: 1, reducedMotion: 'reduce' });
    const page = await context.newPage();
    page.on('pageerror', (e) => console.error('pageerror', e));
    let releaseFonts = () => {};
    const fontGate = new Promise((resolve) => { releaseFonts = resolve; });
    await page.route('**/fonts/*.woff2', async (route) => {
      await fontGate;
      await route.continue();
    });
    setTimeout(() => releaseFonts(), 700);
    await page.goto('http://127.0.0.1:5193/', { waitUntil: 'domcontentloaded' });
    await page.click('.start-samples [data-sample="sleep"]');
    await ready(page);
    const immediatePanel = await measureLayout(page);
    check(`${width} px sleep panel immediately after loading: exact ordinary top bar`, layoutMatches(immediatePanel, expected[width]), JSON.stringify(immediatePanel));
    const earlyFont = await page.evaluate(() => document.fonts.status);
    releaseFonts();
    await page.evaluate(() => document.fonts.ready);
    await settle(page);

    const sleepPanel = await measureLayout(page);
    check(`${width} px sleep panel: exact ordinary top bar`, layoutMatches(sleepPanel, expected[width]), JSON.stringify({ ...sleepPanel, earlyFont }));
    await page.click('#panel-close');
    await settle(page);
    const sleepNoPanel = await measureLayout(page);
    check(`${width} px sleep without panel: exact ordinary top bar`, layoutMatches(sleepNoPanel, expected[width]), JSON.stringify(sleepNoPanel));
    if (width === 1024) {
      await page.click('#settings-toggle');
      await settle(page);
      const sleepOpen = await measureLayout(page);
      check('1024 px sleep settings open: exact ordinary top bar', layoutMatches(sleepOpen, narrowOpenLayout), JSON.stringify(sleepOpen));
      await page.click('#settings-toggle');
      await settle(page);
    }

    await page.setInputFiles('#file-input', { name: 'clinical13.edf', mimeType: 'application/octet-stream', buffer: clinical13() });
    await ready(page);
    await page.evaluate(() => document.fonts.ready);
    await settle(page);
    const clinicalNoPanel = await measureLayout(page);
    check(`${width} px clinical without panel: exact ordinary top bar`, layoutMatches(clinicalNoPanel, expected[width]), JSON.stringify(clinicalNoPanel));
    await page.click('#panel-open');
    await settle(page);
    const clinicalPanel = await measureLayout(page);
    check(`${width} px clinical panel: exact ordinary top bar`, layoutMatches(clinicalPanel, expected[width]), JSON.stringify(clinicalPanel));
    await context.close();
  }

  {
    const menuContext = await browser.newContext({ viewport: { width: 320, height: 640 }, deviceScaleFactor: 1, reducedMotion: 'reduce' });
    const menuPage = await menuContext.newPage();
    await menuPage.goto('http://127.0.0.1:5193/', { waitUntil: 'domcontentloaded' });
    await menuPage.evaluate(() => document.fonts.ready);
    const heading = menuPage.getByRole('heading', { name: 'Open a sleep or brain wave recording', exact: true });
    const choose = menuPage.getByRole('button', { name: 'Choose EDF, EDF+ or BDF files', exact: true });
    check('the start card names the recording and the picker names the formats',
      await heading.isVisible() && await choose.isVisible() && (await menuPage.innerText('#local-proof')).includes('on this device'));
    const fits = (oneLine) => menuPage.locator('#choose-files').evaluate((button, single) => {
      const card = button.closest('.start-inner').getBoundingClientRect();
      const box = button.getBoundingClientRect();
      const range = document.createRange();
      range.selectNodeContents(button.querySelector('span'));
      const lines = [...range.getClientRects()];
      const start = button.closest('#start');
      return box.left >= card.left && box.right <= card.right && start.scrollWidth === start.clientWidth &&
        (single ? lines.length === 1 : lines.length > 1) &&
        lines.every((r) => r.left >= box.left && r.right <= box.right && r.top >= box.top && r.bottom <= box.bottom);
    }, oneLine);
    check('320 px file picker label fits one line', await fits(true));
    const coversTap = (buttons) => buttons.map((button) => {
      const box = button.getBoundingClientRect();
      const x = box.left + box.width / 2;
      const top = Math.round(box.top + box.height / 2) - 22;
      return [top, top + 43].every((y) => button.contains(document.elementFromPoint(x, y)));
    });
    const buttons = await menuPage.locator('.bar-file .btn').evaluateAll(coversTap);
    check('Open and Samples accept taps across 44 px', buttons.length === 2 && buttons.every(Boolean), JSON.stringify(buttons));
    await menuPage.locator('#samples-btn').click();
    const menu = await menuPage.evaluate(() => {
      const el = document.querySelector('#samples-menu .menu-list');
      const r = el.getBoundingClientRect();
      return {
        left: r.left,
        right: r.right,
        inner: window.innerWidth,
        scroll: document.documentElement.scrollWidth,
      };
    });
    check('320 px sample menu stays inside the page', menu.left >= -0.5 && menu.right <= menu.inner + 0.5 && menu.scroll <= menu.inner + 1, JSON.stringify(menu));
    const choices = await menuPage.getByRole('menuitem').evaluateAll(coversTap);
    check('both Sample choices accept taps across 44 px', choices.length === 2 && choices.every(Boolean), JSON.stringify(choices));
    await menuPage.keyboard.press('Escape');
    const cdp = await menuContext.newCDPSession(menuPage);
    await cdp.send('Page.setFontSizes', { fontSizes: { standard: 32, fixed: 32 } });
    await settle(menuPage);
    check('320 px file picker wraps inside its button at 200 percent text', await fits(false));
    await menuPage.setInputFiles('#file-input', { name: 'broken.edf', mimeType: 'application/octet-stream', buffer: Buffer.alloc(1) });
    await menuPage.locator('#start-error').waitFor({ state: 'visible' });
    check('a failed open keeps the start heading and file chooser', await heading.isVisible() && await choose.isVisible());
    await menuContext.close();
  }

  // Enlarged laptop controls use the full width on their own row. They may wrap,
  // but only in one direction as space changes and never back into the page width.
  const context = await browser.newContext({ viewport: { width: 1500, height: 800 }, deviceScaleFactor: 1, reducedMotion: 'reduce' });
  const page = await context.newPage();
  await page.goto('http://127.0.0.1:5193/');
  await page.setInputFiles('#file-input', { name: 'clinical13.edf', mimeType: 'application/octet-stream', buffer: clinical13() });
  await ready(page);
  const wrapCdp = await context.newCDPSession(page);
  await wrapCdp.send('Page.setFontSizes', { fontSizes: { standard: 32, fixed: 32 } });
  await page.waitForTimeout(100);
  await settle(page);
  const coarse = [];
  for (let width = 1200; width <= 2400; width += 50) {
    await page.setViewportSize({ width, height: 800 });
    await settle(page);
    coarse.push({ width, rows: await measureControlRows(page) });
  }
  let transition = null;
  for (let i = 1; i < coarse.length; i++) {
    if (coarse[i].rows < coarse[i - 1].rows) {
      const target = coarse[i].rows;
      let lo = coarse[i - 1].width;
      let hi = coarse[i].width;
      while (hi - lo > 1) {
        const mid = Math.floor((lo + hi) / 2);
        await page.setViewportSize({ width: mid, height: 800 });
        await settle(page);
        if ((await measureControlRows(page)) <= target) hi = mid;
        else lo = mid;
      }
      transition = { width: hi, from: coarse[i - 1].rows, to: target };
    }
  }
  if (!transition) {
    check('200 percent text wrapping has a widening transition in the measured range', false, JSON.stringify(coarse));
  } else {
    const nowrapOverflow = async (width) => {
      await page.setViewportSize({ width, height: 800 });
      await settle(page);
      return page.evaluate(() => {
        const bar = document.querySelector('.bar');
        const controls = document.getElementById('controls');
        const wasCrowded = bar.classList.contains('text-crowded');
        bar.classList.remove('text-crowded');
        controls.style.flexWrap = 'nowrap';
        const overflow = document.documentElement.scrollWidth - window.innerWidth;
        controls.style.flexWrap = '';
        bar.classList.toggle('text-crowded', wasCrowded);
        return overflow;
      });
    };
    const crowdedOverflow = await nowrapOverflow(transition.width - 1);
    const fittingOverflow = await nowrapOverflow(transition.width);
    const start = Math.max(1181, transition.width - 5);
    const seen = [];
    let flicker = 0;
    for (let width = start; width < start + 200; width++) {
      await page.setViewportSize({ width, height: 800 });
      await settle(page);
      const first = await measureControlRows(page);
      await page.evaluate(() => new Promise((r) => requestAnimationFrame(r)));
      const second = await measureControlRows(page);
      if (first !== second) flicker++;
      seen.push({ width, rows: second });
    }
    const transitions = seen.slice(1).filter((row, i) => row.rows !== seen[i].rows).length;
    const reversals = seen.slice(1).filter((row, i) => row.rows > seen[i].rows).length;
    check(
      '200 percent text wrapping is necessary, stable and inside the page across 200 one-pixel resizes',
      flicker === 0 && transitions <= 1 && reversals === 0 && crowdedOverflow > 0 && fittingOverflow <= 1,
      JSON.stringify({ transition, start, flicker, transitions, reversals, crowdedOverflow, fittingOverflow, first: seen[0], last: seen.at(-1) }),
    );
  }
  await context.close();

  // The first whole-recording clock label stays centred on the first tick; the phone x follows the wider readable label margin.
  for (const [width, expectedX] of [[390, 89.95], [1440, 114.02]]) {
    const motorContext = await browser.newContext({ viewport: { width, height: width === 390 ? 844 : 900 }, deviceScaleFactor: 1, reducedMotion: 'reduce' });
    const motor = await motorContext.newPage();
    await motor.goto('http://127.0.0.1:5193/');
    await motor.click('.start-samples [data-sample="motor"]');
    await ready(motor);
    await settle(motor);
    const firstClock = await motor.evaluate(() => {
      const first = document.querySelector('#timeline span');
      const box = first?.getBoundingClientRect();
      return { text: first?.textContent ?? '', x: box?.x ?? -1, overflow: document.documentElement.scrollWidth - window.innerWidth };
    });
    check(
      `${width} px motor first clock label keeps its expected x`,
      firstClock.text.startsWith('16:15') && Math.abs(firstClock.x - expectedX) <= 0.5 && firstClock.overflow <= 0,
      JSON.stringify(firstClock),
    );
    await motor.evaluate(() => { document.documentElement.style.fontSize = '32px'; });
    await settle(motor);
    await motor.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
    const enlarged = await motor.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    check(`${width} px motor clock at 200 percent text stays inside the page`, enlarged <= 0, `overflow ${enlarged}`);
    await motorContext.close();
  }

  // Browser text at 200 percent keeps laptop panels beside the traces, controls uncut, and tabs reachable.
  // This uses Chromium's own default font size after the file is open, so a live browser-text change must reflow once.
  // Base trace widths at 200 percent text are width minus the 272 px labels and the fixed 248 or 280 px panel.
  const baseTraceWidths = { 768: 248, 1024: 504, 1280: 728, 1440: 888 };
  for (const width of [768, 1024, 1280, 1440]) {
    const reflowContext = await browser.newContext({ viewport: { width, height: width === 768 ? 1024 : width === 1024 ? 768 : width === 1280 ? 800 : 900 }, deviceScaleFactor: 1, reducedMotion: 'reduce' });
    const reflowPage = await reflowContext.newPage();
    const cdp = await reflowContext.newCDPSession(reflowPage);
    await reflowPage.goto('http://127.0.0.1:5193/');
    await reflowPage.setInputFiles('#file-input', { name: 'clinical13.edf', mimeType: 'application/octet-stream', buffer: clinical13() });
    await ready(reflowPage);
    const toggle = reflowPage.locator('#settings-toggle');
    if (await toggle.isVisible() && (await toggle.getAttribute('aria-expanded')) !== 'true') await toggle.click();
    await settle(reflowPage);
    await cdp.send('Page.setFontSizes', { fontSizes: { standard: 32, fixed: 32 } });
    await reflowPage.waitForTimeout(100);
    await settle(reflowPage);
    await reflowPage.click('#tab-file');
    await settle(reflowPage);
    const reflow = await reflowPage.evaluate(() => {
      const visible = (el) => {
        const cs = getComputedStyle(el);
        const r = el.getBoundingClientRect();
        return cs.display !== 'none' && cs.visibility !== 'hidden' && r.width > 0 && r.height > 0;
      };
      const tabs = document.querySelector('.tabs');
      const file = document.getElementById('tab-file');
      const panel = document.getElementById('panel');
      const traces = document.getElementById('traces-wrap');
      const tr = tabs.getBoundingClientRect();
      const fr = file.getBoundingClientRect();
      const pr = panel.getBoundingClientRect();
      const rr = traces.getBoundingClientRect();
      const clippedControls = [...document.querySelectorAll('#controls select, #controls input')].filter(visible).flatMap((el) => {
        const cs = getComputedStyle(el);
        const fontSize = Number.parseFloat(cs.fontSize) || 16;
        const lineHeight = cs.lineHeight === 'normal' ? fontSize * 1.2 : Number.parseFloat(cs.lineHeight) || fontSize * 1.2;
        const padY = (Number.parseFloat(cs.paddingTop) || 0) + (Number.parseFloat(cs.paddingBottom) || 0);
        return lineHeight > el.clientHeight - padY + 1 ? [el.id] : [];
      });
      return {
        font: Number.parseFloat(getComputedStyle(document.documentElement).fontSize),
        enlarged: document.body.classList.contains('text-enlarged'),
        overflow: document.documentElement.scrollWidth - window.innerWidth,
        panelPosition: getComputedStyle(panel).position,
        panelWidth: pr.width,
        traceWidth: rr.width,
        traceBesidePanel: rr.right <= pr.left + 1,
        activeTab: document.querySelector('[role="tab"][aria-selected="true"]')?.id,
        tabOverflow: tabs.scrollWidth - tabs.clientWidth,
        fileInside: fr.left >= tr.left - 1 && fr.right <= tr.right + 1 && fr.right <= window.innerWidth + 1,
        clippedControls,
      };
    });
    check(
      `${width} px clinical at 200 percent live browser text keeps base-width traces beside a usable panel`,
      reflow.font > 30 && reflow.enlarged && reflow.overflow <= 0 && reflow.panelPosition === 'static' &&
        reflow.traceWidth >= baseTraceWidths[width] - 0.5 && reflow.traceBesidePanel &&
        reflow.activeTab === 'tab-file' && reflow.tabOverflow <= 1 && reflow.fileInside && reflow.clippedControls.length === 0,
      JSON.stringify({ ...reflow, baseTraceWidth: baseTraceWidths[width] }),
    );
    await reflowContext.close();
  }

  // At 1440 px and 200 percent text the gain controls have room for one line. The stepper
  // uses the same control height as the sensitivity choice, and its buttons stay inside it.
  {
    const gainContext = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1, reducedMotion: 'reduce' });
    const gainPage = await gainContext.newPage();
    const gainCdp = await gainContext.newCDPSession(gainPage);
    await gainPage.goto('http://127.0.0.1:5193/');
    await gainPage.setInputFiles('#file-input', { name: 'clinical13.edf', mimeType: 'application/octet-stream', buffer: clinical13() });
    await ready(gainPage);
    await gainCdp.send('Page.setFontSizes', { fontSizes: { standard: 32, fixed: 32 } });
    await gainPage.waitForTimeout(100);
    await settle(gainPage);
    const gainLayout = await gainPage.evaluate(() => {
      const rect = (el) => {
        const r = el.getBoundingClientRect();
        return { top: r.top, bottom: r.bottom, height: r.height, middle: r.top + r.height / 2 };
      };
      const sensitivity = rect(document.getElementById('sensitivity'));
      const stepper = rect(document.querySelector('.gain-controls .stepper'));
      const output = rect(document.getElementById('gain-out'));
      const controls = rect(document.querySelector('.gain-controls'));
      const buttons = [...document.querySelectorAll('.gain-controls .stepper .btn')].map(rect);
      const childMax = Math.max(sensitivity.height, stepper.height);
      return {
        sensitivity,
        stepper,
        output,
        controls,
        buttons,
        heightDifference: Math.abs(sensitivity.height - stepper.height),
        sameLine: Math.abs(sensitivity.middle - stepper.middle) <= 1,
        oneLine: controls.height <= childMax + 1,
        buttonsInside: buttons.every((b) => b.top >= stepper.top - 0.5 && b.bottom <= stepper.bottom + 0.5),
        spareWidth: document.getElementById('controls').clientWidth - document.getElementById('controls').scrollWidth,
      };
    });
    check(
      '1440 px gain controls at 200 percent text share one height and one line',
      gainLayout.heightDifference <= 0.5 && gainLayout.sameLine && gainLayout.oneLine && gainLayout.buttonsInside,
      JSON.stringify(gainLayout),
    );
    await gainContext.close();
  }

  // Trace height must not fall below the base. Compare against base CSS injected
  // into the same page, rather than fixed pixel floors that depend on runner fonts.
  async function measureAgainstInjectedBase(page) {
    return page.evaluate(() => {
      const visible = (el) => {
        const cs = getComputedStyle(el);
        const r = el.getBoundingClientRect();
        return cs.display !== 'none' && cs.visibility !== 'hidden' && r.width > 0 && r.height > 0;
      };
      const read = () => ({
        tracesH: document.getElementById('traces-wrap').getBoundingClientRect().height,
        barH: document.querySelector('.bar').getBoundingClientRect().height,
        chartH: document.querySelector('.chart').getBoundingClientRect().height,
        overflow: document.documentElement.scrollWidth - window.innerWidth,
      });
      const chartOutside = (() => {
        const chart = document.querySelector('.chart');
        const box = chart.getBoundingClientRect();
        return [...chart.querySelectorAll('button, input, select, output, canvas, p, .timeline span, .chart-axis span')].filter(visible).flatMap((el) => {
          const r = el.getBoundingClientRect();
          const over = {
            top: box.top - r.top,
            right: r.right - box.right,
            bottom: r.bottom - box.bottom,
            left: box.left - r.left,
          };
          const worst = Math.max(over.top, over.right, over.bottom, over.left);
          return worst > 0.75 ? [{ id: el.id, className: typeof el.className === 'string' ? el.className : '', tag: el.tagName, over, worst }] : [];
        });
      })();
      const head = read();
      const style = document.createElement('style');
      // This is the pre-reflow chrome, written out rather than inherited. A future change to a shared
      // gap, padding, label, button or minimum height therefore changes only the head measurement.
      style.textContent = `
        .bar { gap: 14px !important; padding: 8px 16px !important; }
        .controls { gap: 10px !important; margin: 0 0 0 8px !important; padding-left: 14px !important; }
        .field { gap: 2px !important; font-size: var(--t-xs) !important; }
        .field > span { font: 500 var(--t-xs) / 1 var(--face-chart) !important; letter-spacing: 0.02em !important; }
        .bar-proof { gap: 2px !important; }
        .bar-proof p { font-size: var(--t-xs) !important; line-height: 1.25 !important; }
        .bar .btn { height: 34px !important; min-height: 0 !important; }
        @media (min-width: 1181px) and (max-width: 1400px) {
          .bar { gap: 6px !important; padding: 8px !important; }
          .controls { gap: 4px !important; margin-left: 2px !important; padding-left: 6px !important; }
        }
        @media (max-width: 760px) {
          .bar { gap: 6px !important; padding: 8px 12px !important; }
          .bar .btn { height: 32px !important; }
        }
        .field select, .stepper, .stepper .btn, .stepper output, .measure-field input {
          height: 30px !important;
          min-height: 0 !important;
        }
      `;
      document.head.appendChild(style);
      const body = document.body;
      const hadEnlarged = body.classList.contains('text-enlarged');
      const hadFacts = body.classList.contains('text-facts-stack');
      const bar = document.querySelector('.bar');
      const controls = document.getElementById('controls');
      const hadCrowded = bar.classList.contains('text-crowded');
      body.classList.remove('text-enlarged', 'text-facts-stack');
      bar.classList.remove('text-crowded');
      const baseCrowded = controls.scrollWidth > controls.clientWidth + 1 || bar.scrollWidth > bar.clientWidth + 1;
      bar.classList.toggle('text-crowded', baseCrowded);
      void document.body.offsetHeight;
      const injectedBase = read();
      body.classList.toggle('text-enlarged', hadEnlarged);
      body.classList.toggle('text-facts-stack', hadFacts);
      bar.classList.toggle('text-crowded', hadCrowded);
      style.remove();
      void document.body.offsetHeight;
      return { head, injectedBase, chartOutside };
    });
  }

  {
    const mutationContext = await browser.newContext({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 1, reducedMotion: 'reduce' });
    const mutationPage = await mutationContext.newPage();
    const mutationCdp = await mutationContext.newCDPSession(mutationPage);
    await mutationPage.goto('http://127.0.0.1:5193/');
    await mutationPage.click('.start-samples [data-sample="motor"]');
    await ready(mutationPage);
    await mutationCdp.send('Page.setFontSizes', { fontSizes: { standard: 20, fixed: 20 } });
    await mutationPage.waitForTimeout(100);
    await settle(mutationPage);
    const mutations = [
      ['bar padding', '.bar { padding-top: 28px !important; padding-bottom: 28px !important; }'],
      ['controls gap', '.controls { column-gap: 30px !important; row-gap: 30px !important; }'],
      ['label size', '.field > span { font-size: calc(var(--t-xs) + 12px) !important; }'],
    ];
    const mutationResults = [];
    for (const [name, css] of mutations) {
      const id = `mutation-${mutationResults.length}`;
      await mutationPage.evaluate(([styleId, styleCss]) => {
        const el = document.createElement('style');
        el.id = styleId;
        el.textContent = styleCss;
        document.head.appendChild(el);
      }, [id, css]);
      const measured = await measureAgainstInjectedBase(mutationPage);
      mutationResults.push({ name, head: measured.head, base: measured.injectedBase, caught: measured.head.tracesH < measured.injectedBase.tracesH - 0.5 });
      await mutationPage.evaluate((styleId) => document.getElementById(styleId).remove(), id);
      await settle(mutationPage);
    }
    check(
      'injected-base comparison catches bar growth from padding, gap and label size',
      mutationResults.every((r) => r.caught),
      JSON.stringify(mutationResults),
    );
    await mutationContext.close();
  }

  const dynamicHeightCases = [];
  for (const [width, height] of [[1280, 800], [1440, 900], [1600, 900], [1728, 900]]) {
    for (const font of [20, 24, 28, 32]) dynamicHeightCases.push({ width, height, font, settings: false });
  }
  for (const [width, height] of [[768, 1024], [1024, 768]]) {
    for (const font of [24, 32]) dynamicHeightCases.push({ width, height, font, settings: true });
  }
  for (const box of dynamicHeightCases) {
    const heightContext = await browser.newContext({ viewport: { width: box.width, height: box.height }, deviceScaleFactor: 1, reducedMotion: 'reduce' });
    const heightPage = await heightContext.newPage();
    const heightCdp = await heightContext.newCDPSession(heightPage);
    await heightPage.goto('http://127.0.0.1:5193/');
    await heightPage.click('.start-samples [data-sample="motor"]');
    await ready(heightPage);
    if (box.settings) {
      await heightPage.evaluate(() => document.getElementById('settings-toggle').click());
      await settle(heightPage);
    }
    await heightCdp.send('Page.setFontSizes', { fontSizes: { standard: box.font, fixed: box.font } });
    await heightPage.waitForTimeout(100);
    await settle(heightPage);
    const compared = await measureAgainstInjectedBase(heightPage);
    await heightPage.evaluate(() => document.getElementById('panel-close').click());
    await settle(heightPage);
    const closedCompared = await measureAgainstInjectedBase(heightPage);
    check(
      `${box.width} px trace height at ${box.font} px browser text${box.settings ? ' with settings open' : ''} keeps the injected-base height and chart box`,
      compared.head.overflow <= 0 && closedCompared.head.overflow <= 0 &&
        compared.head.tracesH >= compared.injectedBase.tracesH - 0.5 &&
        closedCompared.head.tracesH >= closedCompared.injectedBase.tracesH - 0.5 &&
        compared.chartOutside.length === 0 && closedCompared.chartOutside.length === 0,
      JSON.stringify({ ...box, compared, closedCompared }),
    );
    await heightContext.close();
  }

  // At 200 percent text the left column adapts: names and amplitude values stay apart,
  // and a shortened name still has its full text in the label title.
  for (const width of [1440, 390]) {
    const labelContext = await browser.newContext({ viewport: { width, height: width === 390 ? 844 : 900 }, deviceScaleFactor: 1, reducedMotion: 'reduce' });
    const labelPage = await labelContext.newPage();
    await labelPage.goto('http://127.0.0.1:5193/');
    await labelPage.click('.start-samples [data-sample="sleep"]');
    await ready(labelPage);
    await labelPage.evaluate(() => { document.documentElement.style.fontSize = '32px'; });
    await settle(labelPage);
    await labelPage.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
    const labels = await labelPage.evaluate(() => {
      const rows = [...document.querySelectorAll('#labels .row-label')];
      const overlaps = [];
      const outside = [];
      const cut = [];
      rows.forEach((row, rowIndex) => {
        const rr = row.getBoundingClientRect();
        const parts = ['name', 'scale', 'val', 'scalebar'].map((kind) => {
          const el = row.querySelector('.' + kind);
          const r = el?.getBoundingClientRect();
          return { kind, el, r, shown: !!r && r.width > 0.5 && r.height > 0.5 };
        }).filter((p) => p.shown);
        for (let i = 0; i < parts.length; i++) {
          for (let j = i + 1; j < parts.length; j++) {
            const a = parts[i].r;
            const b = parts[j].r;
            const x = Math.min(a.right, b.right) - Math.max(a.left, b.left);
            const y = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
            if (x > 1 && y > 1) overlaps.push(`${rowIndex}:${parts[i].kind}/${parts[j].kind}`);
          }
          const r = parts[i].r;
          if (r.left < rr.left - 0.5 || r.right > rr.right + 0.5 || r.top < rr.top - 0.5 || r.bottom > rr.bottom + 0.5) {
            outside.push(`${rowIndex}:${parts[i].kind}`);
          }
        }
        const name = row.querySelector('.name');
        if (name && name.scrollWidth > name.clientWidth + 1 && !name.title.split('\n')[0].includes(name.textContent)) cut.push(rowIndex);
      });
      return { overlaps, outside, cut, width: document.querySelector('#labels').getBoundingClientRect().width, overflow: document.documentElement.scrollWidth - window.innerWidth };
    });
    check(
      `${width} px sleep labels at 200 percent text do not overlap`,
      labels.overlaps.length === 0 && labels.outside.length === 0 && labels.cut.length === 0 && labels.overflow <= 0,
      JSON.stringify(labels),
    );
    await labelContext.close();
  }

  {
    const rowContext = await browser.newContext({ viewport: { width: 1366, height: 768 }, deviceScaleFactor: 1, reducedMotion: 'reduce' });
    const rowPage = await rowContext.newPage();
    const rowCdp = await rowContext.newCDPSession(rowPage);
    await rowPage.goto('http://127.0.0.1:5193/');
    await rowCdp.send('Page.setFontSizes', { fontSizes: { standard: 24, fixed: 24 } });
    await rowPage.setInputFiles('#file-input', { name: 'four-rows.edf', mimeType: 'application/octet-stream', buffer: fourChannelEdf() });
    await ready(rowPage);
    const measureRows = () => rowPage.evaluate(() => {
      const wrap = document.getElementById('traces-wrap');
      const rows = [...document.querySelectorAll('#labels .row-label')];
      const rowBox = rows[0]?.getBoundingClientRect();
      const line = document.getElementById('scale-line');
      const lineBox = line.getBoundingClientRect();
      const lineHeight = Number.parseFloat(getComputedStyle(line).lineHeight) || 1;
      const rowH = rowBox?.height ?? 0;
      return {
        rows: rows.length,
        traceH: wrap.clientHeight,
        rowH,
        floor: rows.length ? Math.floor(wrap.clientHeight / rows.length) : 0,
        scrollExtra: wrap.scrollHeight - wrap.clientHeight,
        scaleLines: lineBox.height / lineHeight,
        scaleText: line.textContent,
        chartHeadH: document.querySelector('.chart-head').getBoundingClientRect().height,
      };
    });
    await rowPage.selectOption('#sensitivity', '10');
    await settle(rowPage);
    // Fonts differ between machines, so look for a width where only the longer window name wraps the scale line.
    let wrapped = null;
    for (let width = 1366; width >= 1200 && !wrapped; width -= 10) {
      await rowPage.setViewportSize({ width, height: 768 });
      await rowPage.selectOption('#span', '5');
      await ready(rowPage);
      await settle(rowPage);
      const short = await measureRows();
      await rowPage.selectOption('#span', '30');
      await ready(rowPage);
      await settle(rowPage);
      const long = await measureRows();
      if (long.traceH === short.traceH) continue;
      await rowPage.selectOption('#span', '5');
      await ready(rowPage);
      await settle(rowPage);
      wrapped = { width, short, long, back: await measureRows() };
    }
    check(
      'four rows at 150 percent text follow the field when the scale line wraps and unfolds',
      !!wrapped && wrapped.long.scaleLines > wrapped.short.scaleLines && [wrapped.short, wrapped.long, wrapped.back].every((m) => m.rows === 4 && m.rowH === m.floor && m.scrollExtra <= 0.5),
      JSON.stringify(wrapped),
    );
    await rowContext.close();
  }

  // A clock label hidden for lack of room is not deleted: it returns when the text becomes small again.
  const clockContext = await browser.newContext({ viewport: { width: 700, height: 800 }, deviceScaleFactor: 1, reducedMotion: 'reduce' });
  const clock = await clockContext.newPage();
  await clock.goto('http://127.0.0.1:5193/');
  await clock.setInputFiles('#file-input', { name: 'clock.edf', mimeType: 'application/octet-stream', buffer: hourEdf() });
  await ready(clock);
  await settle(clock);
  const visibleLabels = () => clock.evaluate(() => {
    const spans = [...document.querySelectorAll('#timeline span')];
    return { total: spans.length, visible: spans.filter((s) => s.getBoundingClientRect().width > 0).length, hidden: spans.filter((s) => s.hidden).length };
  });
  const before = await visibleLabels();
  await clock.evaluate(() => { document.documentElement.style.fontSize = '32px'; });
  await settle(clock);
  await clock.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
  const enlarged = await visibleLabels();
  await clock.evaluate(() => { document.documentElement.style.fontSize = ''; });
  await settle(clock);
  await clock.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
  const restored = await visibleLabels();
  check(
    'hidden clock labels return when their text fits again',
    before.total > 1 && enlarged.hidden > 0 && restored.visible === before.visible && restored.total === before.total,
    JSON.stringify({ before, enlarged, restored }),
  );
  await clockContext.close();
} finally {
  await browser.close();
  server.kill();
}

const failed = results.filter((r) => !r.ok);
console.log(`${results.length - failed.length}/${results.length} layout browser checks passed`);
if (failed.length) process.exitCode = 1;
