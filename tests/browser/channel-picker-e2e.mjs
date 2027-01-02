// End-to-end checks of the channel picker on the BUILT app.
// Usage: node tests/browser/channel-picker-e2e.mjs [outDir]   (run `npx vite build` first)
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { preview } from 'vite';
import { chromium, webkit } from 'playwright-core';

const out = process.argv[2] ?? '.scratch/channel-picker';
mkdirSync(out, { recursive: true });
const PORT = 5198;
const ORIGIN = `http://localhost:${PORT}`;
const server = await preview({ preview: { port: PORT, strictPort: true }, logLevel: 'error' });
const results = [];
const check = (name, ok, detail = '') => {
  results.push({ name, ok });
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? `  (${detail})` : ''}`);
};
const ready = (page) => page.waitForFunction(() => window.__leadline?.ready, null, { timeout: 60000 });
const settle = (page) => page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));

const LABELS = ['Fp1', 'F3', 'C3', 'P3', 'O1', 'Cz'];
const DIGITAL = [-24000, -12000, 0, 12000, 24000, 30000];
const PHYSICAL = DIGITAL.map((d) => -100 + ((d - -32768) * 200) / 65535);

/** A tiny EDF whose signals are constant digital values, so the expected physical values are plain arithmetic. */
function constantEdf(labels = LABELS, digital = DIGITAL, records = 5, spr = 100) {
  const f = (v, w) => String(v).padEnd(w, ' ').slice(0, w);
  const n = labels.length;
  const head =
    f(0, 8) + f('channel picker', 80) + f('synthetic', 80) + '01.01.2022.00.00' + f(256 * (n + 1), 8) + f('', 44) + f(records, 8) + f(1, 8) + f(n, 4) +
    labels.map((label) => f(label, 16)).join('') +
    labels.map(() => f('', 80)).join('') +
    labels.map(() => f('uV', 8)).join('') +
    labels.map(() => f(-100, 8)).join('') +
    labels.map(() => f(100, 8)).join('') +
    labels.map(() => f(-32768, 8)).join('') +
    labels.map(() => f(32767, 8)).join('') +
    labels.map(() => f('', 80)).join('') +
    labels.map(() => f(spr, 8)).join('') +
    labels.map(() => f('', 32)).join('');
  const parts = [Buffer.from(head, 'latin1')];
  for (let r = 0; r < records; r++) {
    for (const [index] of labels.entries()) {
      const bytes = Buffer.alloc(2 * spr);
      for (let k = 0; k < spr; k++) bytes.writeInt16LE(digital[index % digital.length], 2 * k);
      parts.push(bytes);
    }
  }
  return Buffer.concat(parts);
}

async function newPage(browser, viewport, initScript = null) {
  const ctx = await browser.newContext({ viewport, deviceScaleFactor: 1, reducedMotion: 'reduce', acceptDownloads: true });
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

async function openGenerated(page, name = 'channels.edf', buffer = constantEdf()) {
  await page.setInputFiles('#file-input', { name, mimeType: 'application/octet-stream', buffer });
  await ready(page);
  const generation = await page.evaluate(() => window.__leadline.state.settingsGen);
  await page.evaluate(() => {
    const hp = document.getElementById('hp');
    hp.value = '0';
    hp.dispatchEvent(new Event('change', { bubbles: true }));
  });
  await page.waitForFunction((g) => window.__leadline.state.settingsGen > g && window.__leadline.ready, generation, { timeout: 60000 });
  await settle(page);
}

const sceneState = (page) => page.evaluate(() => {
  const scene = window.__leadline.traceScene();
  const rows = [...document.querySelectorAll('#labels .row-label')];
  return {
    labels: scene?.channels.map((c) => c.label) ?? [],
    values: scene?.channels.map((c) => Array.from(c.data.slice(0, 12))) ?? [],
    rowNames: rows.map((row) => row.querySelector('.name').textContent),
    rowIndexes: rows.map((row) => Number(row.dataset.index)),
    rowHeights: rows.map((row) => row.getBoundingClientRect().height),
    allWindowLabels: window.__leadline.state.win?.channels.map((c) => c.label) ?? [],
    specChoices: [...document.getElementById('spec-channel').options].map((o) => `${o.value}:${o.textContent}`),
    powerChoices: [...document.getElementById('power-channels').options].map((o) => `${o.value}:${o.textContent}`),
    scales: [...window.__leadline.state.scales],
    button: document.getElementById('channels-open')?.textContent.trim() ?? '',
    buttonLabel: document.getElementById('channels-open')?.getAttribute('aria-label') ?? '',
    expanded: document.getElementById('channels-open')?.getAttribute('aria-expanded') ?? '',
    count: document.getElementById('channels-count')?.textContent.trim() ?? '',
    note: document.getElementById('channels-note')?.textContent.trim() ?? '',
    noteHidden: document.getElementById('channels-note')?.hidden ?? true,
    empty: document.getElementById('channels-empty')?.textContent.trim() ?? '',
    emptyHidden: document.getElementById('channels-empty')?.hidden ?? true,
    dialogCount: document.getElementById('channels-shown')?.textContent.trim() ?? '',
    choices: [...document.querySelectorAll('.channel-choice')].map((el) => ({
      text: el.textContent.trim(),
      checked: el.querySelector('input').checked,
      hidden: el.hidden,
    })),
    scroll: document.getElementById('traces-wrap').scrollTop,
    generation: window.__leadline.state.settingsGen,
  };
});

const dialogLayout = (page) => page.evaluate(() => {
  const dialog = document.getElementById('channels-dialog');
  const list = document.getElementById('channels-list');
  const d = dialog.getBoundingClientRect();
  const l = list.getBoundingClientRect();
  return {
    open: dialog.open,
    left: d.left,
    right: d.right,
    width: d.width,
    inner: innerWidth,
    scrollWidth: document.documentElement.scrollWidth,
    listClient: list.clientHeight,
    listScroll: list.scrollHeight,
    top: l.top,
    bottom: l.bottom,
  };
});

function valuesMatch(values, wanted) {
  return values.every((v) => Number.isFinite(v) && Math.abs(v - wanted) < 0.01);
}

async function openPicker(page) {
  await page.click('#channels-open');
  await page.waitForSelector('#channels-dialog[open]');
  await settle(page);
}

async function setChoice(page, index, checked) {
  await page.locator('.channel-choice').nth(index).locator('input').setChecked(checked);
  await settle(page);
}

async function closePicker(page, key = true) {
  if (key) await page.keyboard.press('Escape');
  else await page.click('.channels-close .btn');
  await page.waitForFunction(() => !document.getElementById('channels-dialog').open);
  await settle(page);
}

async function runChromium() {
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  try {
    const page = await newPage(browser, { width: 1440, height: 900 });
    await openGenerated(page);
    const initial = await sceneState(page);
    check(
      'Chromium: six constant rows open with matching names, values and all shown',
      initial.labels.join('|') === LABELS.join('|') && initial.rowNames.join('|') === LABELS.join('|') && initial.allWindowLabels.join('|') === LABELS.join('|') && initial.values.every((row, i) => valuesMatch(row, PHYSICAL[i])) && initial.button === 'Channels' && initial.buttonLabel === 'Channels' && initial.expanded === 'false',
      JSON.stringify({ labels: initial.labels, values: initial.values, button: initial.button }),
    );

    await openPicker(page);
    const dialog = await sceneState(page);
    check(
      'Chromium: the picker lists every montage row checked with its row number and count',
      dialog.choices.length === LABELS.length && dialog.choices.every((choice, i) => choice.checked && choice.text.includes(`${i + 1}. ${LABELS[i]}`)) && dialog.dialogCount === '6 of 6 shown' && dialog.expanded === 'true' && await page.evaluate(() => document.activeElement?.id === 'channels-filter'),
      JSON.stringify({ count: dialog.dialogCount, choices: dialog.choices }),
    );

    await page.fill('#channels-filter', 'p3');
    await settle(page);
    const filtered = await sceneState(page);
    check(
      'Chromium: typing filters the picker without changing the chart',
      filtered.choices.filter((choice) => !choice.hidden).length === 1 && filtered.choices[3] && !filtered.choices[3].hidden && filtered.labels.join('|') === LABELS.join('|'),
      JSON.stringify(filtered.choices),
    );
    await page.fill('#channels-filter', '');
    await settle(page);

    const beforeHide = await sceneState(page);
    await setChoice(page, 0, false);
    const hiddenOne = await sceneState(page);
    check(
      'Chromium: hiding Fp1 leaves the other five values in order and says five of six',
      hiddenOne.labels.join('|') === LABELS.slice(1).join('|') && hiddenOne.rowNames.join('|') === LABELS.slice(1).join('|') && hiddenOne.rowIndexes.join(',') === '1,2,3,4,5' && hiddenOne.values.every((row, i) => valuesMatch(row, PHYSICAL[i + 1])) && hiddenOne.count === '5 of 6 shown' && hiddenOne.dialogCount === '5 of 6 shown' && hiddenOne.buttonLabel === 'Channels, 5 of 6 shown' && hiddenOne.note === '5 of 6 shown' && !hiddenOne.noteHidden && hiddenOne.allWindowLabels.join('|') === LABELS.join('|'),
      JSON.stringify({ labels: hiddenOne.labels, values: hiddenOne.values, count: hiddenOne.count, all: hiddenOne.allWindowLabels }),
    );
    check(
      'Chromium: hiding uses the freed height and does not move the measured scales or scroll position',
      hiddenOne.rowHeights[0] > beforeHide.rowHeights[0] && JSON.stringify(hiddenOne.scales) === JSON.stringify(beforeHide.scales) && hiddenOne.scroll === beforeHide.scroll && hiddenOne.generation === beforeHide.generation && JSON.stringify(hiddenOne.specChoices) === JSON.stringify(beforeHide.specChoices) && JSON.stringify(hiddenOne.powerChoices) === JSON.stringify(beforeHide.powerChoices),
      JSON.stringify({ before: beforeHide.rowHeights, after: hiddenOne.rowHeights, scalesBefore: beforeHide.scales, scalesAfter: hiddenOne.scales, scroll: hiddenOne.scroll, generations: [beforeHide.generation, hiddenOne.generation] }),
    );
    const hiddenFigure = await page.evaluate(() => window.__leadline.makeFigure().figureFacts);
    check(
      'Chromium: the saved picture facts name the shown channel count',
      hiddenFigure.includes('Channels 5 of 6 shown'),
      hiddenFigure,
    );
    // A row adjustment and bad mark belong to C3 after Fp1 disappears.
    await closePicker(page);
    check(
      'Chromium: Escape closes the picker back on its button',
      await page.evaluate(() => document.activeElement?.id === 'channels-open' && document.getElementById('channels-open')?.getAttribute('aria-expanded') === 'false'),
    );
    await page.screenshot({ path: join(out, 'channel-picker-hidden.png'), fullPage: false });
    await page.locator('#labels .row-label').nth(1).evaluate((el) => el.focus());
    await page.keyboard.press('-');
    await page.keyboard.press('b');
    await settle(page);
    const adjusted = await sceneState(page);
    check(
      'Chromium: C3 keeps its own scale and bad mark after the row above is hidden',
      adjusted.rowNames[1] === 'C3' && adjusted.labels[1] === 'C3' && adjusted.rowIndexes[1] === 2 && adjusted.labels.every((label, i) => valuesMatch(adjusted.values[i], PHYSICAL[i + 1])) && (await page.locator('#labels .row-label').nth(1).evaluate((el) => el.classList.contains('bad') && el.querySelector('.scale').textContent !== '')),
      JSON.stringify(adjusted),
    );

    await openPicker(page);
    await setChoice(page, 0, true);
    const shownAgain = await sceneState(page);
    check(
      'Chromium: showing Fp1 restores it first while C3 keeps its adjustment and mark',
      shownAgain.labels.join('|') === LABELS.join('|') && shownAgain.rowIndexes.join(',') === '0,1,2,3,4,5' && shownAgain.count === '' && (await page.locator('#labels .row-label').nth(2).evaluate((el) => el.classList.contains('bad') && el.querySelector('.scale').textContent !== '')),
      JSON.stringify(shownAgain),
    );

    // A montage not touched shows all. The choice waits on the montage where it was made.
    await setChoice(page, 1, false);
    const referentialHidden = await sceneState(page);
    await closePicker(page);
    const switchMontage = async (value, rows) => {
      const generation = await page.evaluate(() => window.__leadline.state.settingsGen);
      await page.selectOption('#montage', value);
      await page.waitForFunction(
        ([g, n, v]) => window.__leadline.state.settingsGen > g && window.__leadline.ready && window.__leadline.state.win?.channels.length === n && (v === 'average' ? window.__leadline.state.win.channels[0].label.endsWith('-Avg') : window.__leadline.state.win.channels[0].label === 'Fp1'),
        [generation, rows, value],
        { timeout: 60000 },
      );
      await settle(page);
    };
    await switchMontage('average', LABELS.length);
    const average = await sceneState(page);
    check(
      'Chromium: a montage not touched shows every row',
      average.labels.length === LABELS.length && average.count === '' && average.allWindowLabels.length === LABELS.length,
      JSON.stringify({ labels: average.labels, count: average.count }),
    );
    await switchMontage('referential', LABELS.length);
    const back = await sceneState(page);
    check(
      'Chromium: the referential choice returns with its montage',
      back.labels.join('|') === referentialHidden.labels.join('|') && back.count === '5 of 6 shown',
      JSON.stringify({ before: referentialHidden.labels, after: back.labels, count: back.count }),
    );
    await openPicker(page);
    await setChoice(page, 1, true);
    await closePicker(page);

    // A fresh file does not inherit the old montage choices.
    await openGenerated(page, 'channels-new.edf', constantEdf());
    const fresh = await sceneState(page);
    check(
      'Chromium: opening another file shows every row again',
      fresh.labels.join('|') === LABELS.join('|') && fresh.count === '' && fresh.choices.length === 0,
      JSON.stringify({ labels: fresh.labels, count: fresh.count }),
    );

    await openPicker(page);
    await page.click('#channels-none');
    await settle(page);
    const none = await sceneState(page);
    check(
      'Chromium: None gives a sentence instead of an empty chart and names zero shown',
      none.labels.length === 0 && none.rowNames.length === 0 && !none.emptyHidden && none.empty === '0 of 6 channels are shown. Choose Channels to show rows.' && none.dialogCount === '0 of 6 shown' && none.count === '0 of 6 shown',
      JSON.stringify(none),
    );
    await closePicker(page);
    await page.screenshot({ path: join(out, 'channel-picker-none.png'), fullPage: false });
    await openPicker(page);
    await page.click('#channels-all');
    await settle(page);
    const allAgain = await sceneState(page);
    check(
      'Chromium: All restores every row with its file values',
      allAgain.labels.join('|') === LABELS.join('|') && allAgain.values.every((row, i) => valuesMatch(row, PHYSICAL[i])),
      JSON.stringify({ labels: allAgain.labels, values: allAgain.values }),
    );

    // A second file in the same page checks duplicate names and the sparse choices.
    const duplicateLabels = ['EEG A', 'EEG A', 'EEG B', 'EEG A'];
    await openGenerated(page, 'duplicates.edf', constantEdf(duplicateLabels, [1, 2, 3, 4], 3, 40));
    await openPicker(page);
    const duplicate = await sceneState(page);
    check(
      'Chromium: repeated names stay separate in the picker and drawing order',
      duplicate.choices.map((choice) => choice.text).join('|') === '1. EEG A|2. EEG A|3. EEG B|4. EEG A' && duplicate.labels.join('|') === duplicateLabels.join('|'),
      JSON.stringify({ choices: duplicate.choices, labels: duplicate.labels }),
    );
    await setChoice(page, 0, false);
    await setChoice(page, 2, false);
    const sparse = await sceneState(page);
    check(
      'Chromium: a sparse choice keeps the remaining repeated names beside the right samples',
      sparse.labels.join('|') === 'EEG A|EEG A' && sparse.rowIndexes.join(',') === '1,3' && valuesMatch(sparse.values[0], PHYSICAL[0] * 0 + (-100 + ((2 - -32768) * 200) / 65535)) && valuesMatch(sparse.values[1], -100 + ((4 - -32768) * 200) / 65535),
      JSON.stringify({ labels: sparse.labels, values: sparse.values, indexes: sparse.rowIndexes }),
    );

    // A one-signal file can hide its only row and bring it back.
    await openGenerated(page, 'one.edf', constantEdf(['Only'], [7], 3, 20));
    await openPicker(page);
    await setChoice(page, 0, false);
    const oneHidden = await sceneState(page);
    await setChoice(page, 0, true);
    const oneShown = await sceneState(page);
    check(
      'Chromium: a file with one signal handles None and show again',
      oneHidden.labels.length === 0 && !oneHidden.emptyHidden && oneShown.labels.join('|') === 'Only',
      JSON.stringify({ hidden: oneHidden.labels, shown: oneShown.labels }),
    );

    // The full list opens at once for 256 rows, then its own box scrolls.
    const manyLabels = Array.from({ length: 256 }, (_, i) => `A${String(i + 1).padStart(3, '0')}`);
    await openGenerated(page, 'many.edf', constantEdf(manyLabels, Array.from({ length: 256 }, (_, i) => i - 128), 2, 20));
    await openPicker(page);
    const many = await sceneState(page);
    const manyLayout = await dialogLayout(page);
    check(
      'Chromium: 256 picker rows are present immediately and the list scrolls',
      many.choices.length === 256 && many.choices.every((choice, i) => choice.text.startsWith(`${i + 1}. `)) && manyLayout.listScroll > manyLayout.listClient,
      JSON.stringify({ choices: many.choices.length, client: manyLayout.listClient, scroll: manyLayout.listScroll }),
    );
    await page.fill('#channels-filter', 'A199');
    await settle(page);
    const manyFiltered = await sceneState(page);
    check(
      'Chromium: filtering 256 rows leaves the matching row ready to check',
      manyFiltered.choices.filter((choice) => !choice.hidden).length === 1 && manyFiltered.choices[198].text === '199. A199',
      JSON.stringify(manyFiltered.choices.filter((choice) => !choice.hidden)),
    );
    await page.screenshot({ path: join(out, 'channel-picker-dialog.png'), fullPage: false });
    await closePicker(page, false);
    check('Chromium: channel checks made no off-origin requests', page.offOrigin.length === 0, page.offOrigin.join(', '));
    check('Chromium: channel checks had no page errors', page.errors.length === 0, page.errors.join(' | '));
    await page.close();

    // Phone width: the existing settings disclosure holds the control and the dialog stays in the page.
    const phone = await newPage(browser, { width: 320, height: 640 });
    await openGenerated(phone);
    await phone.click('#settings-toggle');
    await openPicker(phone);
    const phoneLayout = await dialogLayout(phone);
    check(
      'Chromium: at 320 px the picker fits and its long list scrolls inside',
      phoneLayout.open && phoneLayout.left >= -0.5 && phoneLayout.right <= phoneLayout.inner + 0.5 && phoneLayout.scrollWidth <= phoneLayout.inner + 1 && phoneLayout.bottom <= 640 + 1,
      JSON.stringify(phoneLayout),
    );
    await phone.screenshot({ path: join(out, 'channel-picker-phone.png'), fullPage: false });
    await phone.close();

    // Browser text at 200 percent keeps the dialog inside and usable.
    const large = await newPage(browser, { width: 760, height: 800 });
    await openGenerated(large);
    await large.evaluate(() => { document.documentElement.style.fontSize = '32px'; });
    await settle(large);
    await large.click('#settings-toggle');
    await openPicker(large);
    const largeLayout = await dialogLayout(large);
    check(
      'Chromium: at 200 percent text the picker stays inside and scrolls',
      largeLayout.open && largeLayout.left >= -0.5 && largeLayout.right <= largeLayout.inner + 0.5 && largeLayout.scrollWidth <= largeLayout.inner + 1,
      JSON.stringify(largeLayout),
    );
    await large.close();
  } finally {
    await browser.close();
  }
}

async function runWebKit() {
  const browser = await webkit.launch({ headless: true });
  try {
    const page = await newPage(browser, { width: 1440, height: 900 });
    await openGenerated(page);
    await openPicker(page);
    await setChoice(page, 0, false);
    await setChoice(page, 2, false);
    const hidden = await sceneState(page);
    check(
      'WebKit: hiding two rows leaves the same values in their file order',
      hidden.labels.join('|') === 'F3|P3|O1|Cz' && hidden.values.every((row, i) => valuesMatch(row, PHYSICAL[[1, 3, 4, 5][i]])) && hidden.count === '4 of 6 shown',
      JSON.stringify({ labels: hidden.labels, values: hidden.values, count: hidden.count }),
    );
    await page.click('#channels-none');
    await settle(page);
    const none = await sceneState(page);
    check(
      'WebKit: none shown is spoken plainly and the file data is untouched',
      none.labels.length === 0 && !none.emptyHidden && none.allWindowLabels.join('|') === LABELS.join('|'),
      JSON.stringify({ labels: none.labels, all: none.allWindowLabels, empty: none.empty }),
    );
    check('WebKit: channel checks made no off-origin requests', page.offOrigin.length === 0, page.offOrigin.join(', '));
    check('WebKit: channel checks had no page errors', page.errors.length === 0, page.errors.join(' | '));
    await page.close();
  } finally {
    await browser.close();
  }
}

try {
  await runChromium();
  await runWebKit();
} finally {
  await new Promise((r) => server.httpServer.close(r));
}
const failed = results.filter((r) => !r.ok).length;
console.log(`${results.length - failed} of ${results.length} checks passed`);
process.exit(failed ? 1 : 0);
