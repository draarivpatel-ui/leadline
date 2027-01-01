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

async function newPage(viewport, scale = 1, touch = false) {
  const ctx = await browser.newContext({
    viewport,
    deviceScaleFactor: scale,
    reducedMotion: 'reduce',
    acceptDownloads: true,
    ...(touch ? { hasTouch: true, isMobile: true } : {}),
  });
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

/** A one-minute plain EDF with three EEG rows and one slow oximetry row. */
function channelEdf() {
  const f = (v, w) => String(v).padEnd(w, ' ').slice(0, w);
  const signals = [
    { label: 'Fp1', unit: 'uV', spr: 100, pmin: -100, pmax: 100, phase: 0 },
    { label: 'F3', unit: 'uV', spr: 100, pmin: -100, pmax: 100, phase: 1 },
    { label: 'C3', unit: 'uV', spr: 100, pmin: -100, pmax: 100, phase: 2 },
    { label: 'SpO2', unit: '%', spr: 10, pmin: 0, pmax: 100, phase: 3, slow: true },
  ];
  const n = signals.length;
  const records = 60;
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
        const value = s.slow ? 95 + 2 * Math.sin(2 * Math.PI * 0.1 * t) : 35 * Math.sin(2 * Math.PI * (4 + index) * t + s.phase);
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
    powerNoteHidden: note?.hidden ?? true,
    powerNote: note?.textContent ?? '',
    powerEmptyHidden: empty?.hidden ?? true,
    powerEmpty: empty?.textContent ?? '',
  };
});

const overlap = (a, b) => a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;

try {
  const page = await newPage({ width: 1440, height: 900 });
  await openGenerated(page);
  const initial = await rowState(page);
  check(
    'channels open with the shared scale, no bad marks, one tab stop and the reset action hidden',
    initial.gains.length === 0 && initial.badRows === 0 && initial.storedRows === 0 && initial.storedElectrodes === 0 && initial.resetHidden && initial.tags.every((tag) => !tag.includes('bad')) && initial.powerOptions.join() === 'Fp1,F3,C3' && initial.tabStops.filter((v) => v === 0).length === 1 && initial.tabStops[0] === 0,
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
  const toolCount = await page.locator('#labels .row-label .row-tool').count();
  check('hovering a row shows three whole controls', toolCount === 3, `count ${toolCount}`);
  if (toolCount) await page.click('#labels .row-label .row-larger');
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

  // In an average-reference montage the electrode mark stays a view mark: the reference is not silently rebuilt.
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
  await switchMontage('average', 3);
  const averageUse = await page.evaluate(() => ({
    hidden: document.getElementById('average-bad-note').hidden,
    text: document.getElementById('average-bad-note').textContent,
  }));
  check(
    'the File panel says a bad channel stays in the average reference',
    !averageUse.hidden && averageUse.text === 'The bad channel stays in the average reference.',
    JSON.stringify(averageUse),
  );

  // In bipolar montages the same electrode mark makes every pair using F3 bad, and Power tells the truth.
  await switchMontage('bipolar', 2);
  const bipolar = await rowState(page);
  check(
    'a bad electrode marks every bipolar pair using it and Power leaves those pairs out',
    bipolar.badRows === 2 && bipolar.tags.every((tag) => tag.includes('bad')) && bipolar.powerOptions.length === 0 && bipolar.powerNote === '2 bad channels are left out of Power comparisons.' && !bipolar.powerEmptyHidden && bipolar.powerEmpty === 'Every usable EEG or EOG channel is marked bad.',
    JSON.stringify({ tags: bipolar.tags, options: bipolar.powerOptions, note: bipolar.powerNote, empty: bipolar.powerEmpty }),
  );
  await page.locator('#labels .row-label').nth(0).evaluate((el) => el.focus());
  await settle(page);
  const electrodeAction = await page.locator('#labels .row-label').nth(0).locator('.row-bad').getAttribute('aria-label');
  check(
    'the pair bad button names the electrode it will clear',
    electrodeAction?.includes('F3') && electrodeAction?.includes('electrode'),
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
    exportProbe.texts.includes(exportState.scales[0]) && exportProbe.texts.includes(exportState.scales[1]) && exportProbe.texts.some((text) => text.split(/\s+/).includes('bad')) && exportProbe.facts.includes('Row scales') && exportProbe.facts.includes('Bad channels 1 marked'),
    JSON.stringify({ scales: exportState.scales, facts: exportProbe.facts, hits: exportProbe.texts.filter((text) => text.includes('bad') || exportState.scales.includes(text)) }),
  );

  // One action returns every row to the shared scale. The bad mark is a separate clinical mark and stays.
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

  // A finger taps tools open but never drag-scales a row, and the label keeps normal touch scrolling.
  const touch = await newPage({ width: 390, height: 844 }, 1, true);
  await openGenerated(touch);
  const touchBox = await touch.locator('#labels .row-label').nth(0).boundingBox();
  await touch.locator('#labels .row-label').nth(0).tap();
  await settle(touch);
  const tapTools = await touch.locator('#labels .row-label').nth(0).locator('.row-tool').count();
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
    const buttons = [...row.querySelectorAll('.row-tool')].map((el) => {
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
