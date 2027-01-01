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

async function newPage(viewport, scale = 1) {
  const ctx = await browser.newContext({ viewport, deviceScaleFactor: scale, reducedMotion: 'reduce', acceptDownloads: true });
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
  return {
    gains: state.channelGain ? [...state.channelGain.values()] : [],
    bad: state.badChannels?.size ?? 0,
    resetHidden: document.getElementById('reset-rows')?.hidden ?? true,
    tags: rows.map((row) => row.querySelector('.tag').textContent),
    scales: rows.map((row) => row.querySelector('.scale').textContent),
    values: rows.map((row) => row.querySelector('.val').textContent),
    aria: rows.map((row) => row.getAttribute('aria-label')),
    powerOptions: [...document.getElementById('power-channels').options].map((o) => o.textContent),
    powerNoteHidden: note?.hidden ?? true,
    powerNote: note?.textContent ?? '',
  };
});

try {
  const page = await newPage({ width: 1440, height: 900 });
  await openGenerated(page);
  const initial = await rowState(page);
  check(
    'channels open with the shared scale, no bad marks and the reset action hidden',
    initial.gains.length === 0 && initial.bad === 0 && initial.resetHidden && initial.tags.every((tag) => !tag.includes('bad')) && initial.powerOptions.join() === 'Fp1,F3,C3',
    JSON.stringify(initial),
  );

  // Mouse: hover shows the row tools, and the plus button raises only the first row.
  await page.hover('#labels .row-label');
  const toolCount = await page.locator('#labels .row-label .row-tool').count();
  check('hovering a row shows three whole controls', toolCount === 3, `count ${toolCount}`);
  if (toolCount === 0) throw new Error('Row scale controls are missing');
  await page.click('#labels .row-label .row-larger');
  const afterMouse = await rowState(page);
  check(
    'mouse plus raises one channel by 1.5 and writes its own amplitude',
    afterMouse.gains.length === 1 && Math.abs(afterMouse.gains[0] - 1.5) < 1e-9 && afterMouse.scales[0] !== initial.scales[0] && afterMouse.scales[1] === initial.scales[1] && !afterMouse.resetHidden,
    JSON.stringify({ before: initial.scales, after: afterMouse.scales, gains: afterMouse.gains }),
  );

  // Keyboard: Down lowers the second row and B marks it bad without moving the first row.
  await page.locator('#labels .row-label').nth(1).evaluate((el) => el.focus());
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('b');
  await settle(page);
  const afterKeys = await rowState(page);
  const secondGain = afterKeys.gains.find((gain) => Math.abs(gain - 2 / 3) < 1e-9);
  check(
    'keyboard arrows lower another channel and B marks it bad',
    Boolean(secondGain) && afterKeys.bad === 1 && afterKeys.tags[1].includes('bad') && afterKeys.aria[1].includes('bad') && afterKeys.scales[1] !== initial.scales[1],
    JSON.stringify({ gains: afterKeys.gains, tags: afterKeys.tags, aria: afterKeys.aria[1], scales: afterKeys.scales }),
  );
  check(
    'the Power panel leaves the bad channel out and says so',
    afterKeys.powerOptions.join() === 'Fp1,C3' && !afterKeys.powerNoteHidden && afterKeys.powerNote === 'One bad channel is left out of Power comparisons.',
    JSON.stringify({ options: afterKeys.powerOptions, note: afterKeys.powerNote }),
  );

  // In an average-reference montage the bad mark stays a view mark: the reference is not silently rebuilt.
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
  await switchMontage('referential', 4);

  // The exported picture uses the same row labels and trace scene as the screen.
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
  const firstScale = afterMouse.scales[0];
  const secondScale = afterKeys.scales[1];
  check(
    'the exported picture shows the per-row scales, the bad tag and the facts',
    exportProbe.texts.includes(firstScale) && exportProbe.texts.includes(secondScale) && exportProbe.texts.some((text) => text.split(/\s+/).includes('bad')) && exportProbe.facts.includes('Row scales') && exportProbe.facts.includes('Bad channels'),
    JSON.stringify({ firstScale, secondScale, facts: exportProbe.facts, hits: exportProbe.texts.filter((text) => text.includes('bad') || text === firstScale || text === secondScale) }),
  );

  // One action returns every row to the shared scale. The bad mark is a separate clinical mark and stays.
  await page.click('#reset-rows');
  await settle(page);
  const afterReset = await rowState(page);
  check(
    'Reset row scales returns every row to the shared scale and keeps the bad mark separate',
    afterReset.gains.length === 0 && afterReset.resetHidden && afterReset.scales[0] === initial.scales[0] && afterReset.scales[1] === initial.scales[1] && afterReset.bad === 1,
    JSON.stringify({ scales: afterReset.scales, initial: initial.scales, bad: afterReset.bad }),
  );

  // No new storage: a reload starts clean even when the same file is opened again.
  await page.reload();
  await page.evaluate(() => document.fonts.ready);
  await openGenerated(page);
  const afterReload = await rowState(page);
  check(
    'reload and reopening the file starts with no row scale or bad mark',
    afterReload.gains.length === 0 && afterReload.bad === 0 && afterReload.resetHidden && afterReload.tags.every((tag) => !tag.includes('bad')),
    JSON.stringify(afterReload),
  );
  check('desktop channel checks made no off-origin requests', page.offOrigin.length === 0, page.offOrigin.join(', '));
  check('desktop channel checks had no page errors', page.errors.length === 0, page.errors.join(' | '));
  await page.close();

  // At 390 px and 200 percent text the controls are whole and the page does not grow sideways.
  const phone = await newPage({ width: 390, height: 844 }, 2);
  await openGenerated(phone);
  await phone.evaluate(() => { document.documentElement.style.fontSize = '32px'; });
  await settle(phone);
  await phone.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
  await phone.locator('#labels .row-label').nth(0).evaluate((el) => el.focus());
  await settle(phone);
  const fit = await phone.evaluate(() => {
    const tools = [...document.querySelectorAll('#labels .row-label')][0];
    const buttons = [...tools.querySelectorAll('.row-tool')].map((el) => {
      const r = el.getBoundingClientRect();
      return { w: r.width, h: r.height, left: r.left, right: r.right, visible: getComputedStyle(el).visibility !== 'hidden' };
    });
    return {
      overflow: document.documentElement.scrollWidth - window.innerWidth,
      buttons,
      labelsWidth: document.getElementById('labels').getBoundingClientRect().width,
      win: window.innerWidth,
    };
  });
  check(
    '390 px at 200 percent text keeps every row control whole inside the page',
    fit.overflow <= 0 && fit.buttons.length === 3 && fit.buttons.every((b) => b.visible && b.w >= 24 && b.h >= 24 && b.left >= -0.5 && b.right <= fit.win + 0.5),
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
