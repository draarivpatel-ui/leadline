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
const windowSettled = (page) => page.waitForFunction(() => {
  const L = window.__leadline;
  if (!L || !L.ready || !L.state || !L.state.win) return false;
  const tw = document.getElementById('traces-wrap');
  return !!tw && Math.abs((L.state.winWidth || 0) - tw.clientWidth) <= 1;
}, null, { timeout: 20000 });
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

async function newPage(browser, viewport, initScript = null, colorScheme = 'light') {
  const ctx = await browser.newContext({ viewport, deviceScaleFactor: 1, reducedMotion: 'reduce', acceptDownloads: true, colorScheme });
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

async function openSleepSample(page) {
  await page.click('.start-samples [data-sample="sleep"]');
  await ready(page);
  await settle(page);
}

async function tabTo(page, selector, backwards = false, limit = 20) {
  for (let n = 0; n < limit; n++) {
    if (await page.evaluate((s) => document.activeElement?.closest(s) !== null, selector)) return true;
    await page.keyboard.press(backwards ? 'Shift+Tab' : 'Tab');
  }
  return page.evaluate((s) => document.activeElement?.closest(s) !== null, selector);
}

const sceneState = (page) => page.evaluate(() => {
  const scene = window.__leadline.traceScene();
  const rows = [...document.querySelectorAll('#labels .row-label')];
  const labelRows = document.querySelector('#labels .label-rows');
  const labelBox = labelRows?.getBoundingClientRect();
  const metrics = window.__leadline.traceMetrics();
  const busy = document.getElementById('busy');
  const button = document.getElementById('channels-open');
  return {
    labels: scene?.channels.map((c) => c.label) ?? [],
    values: scene?.channels.map((c) => Array.from(c.data.slice(0, 12))) ?? [],
    sceneScales: scene ? Array.from(scene.scales) : [],
    sceneGain: scene ? Array.from(scene.channelGain) : [],
    sceneBad: scene ? Array.from(scene.bad) : [],
    rowNames: rows.map((row) => row.querySelector('.name').textContent),
    rowIndexes: rows.map((row) => Number(row.dataset.index)),
    rowHeights: rows.map((row) => row.getBoundingClientRect().height),
    rowTops: rows.map((row) => row.getBoundingClientRect().top - (labelBox?.top ?? 0)),
    rowH: metrics.rowH,
    canvasHeight: metrics.canvasHeight,
    traceWidth: metrics.traceWidth,
    traceHeight: metrics.traceHeight,
    chartHeadHeight: metrics.chartHeadHeight,
    allWindowLabels: window.__leadline.state.win?.channels.map((c) => c.label) ?? [],
    specChoices: [...document.getElementById('spec-channel').options].map((o) => `${o.value}:${o.textContent}`),
    powerChoices: [...document.getElementById('power-channels').options].map((o) => `${o.value}:${o.textContent}`),
    scales: [...window.__leadline.state.scales],
    button: button?.textContent.trim() ?? '',
    buttonBox: button ? (() => { const r = button.getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, bottom: r.bottom }; })() : null,
    buttonLabel: button?.getAttribute('aria-label') ?? '',
    expanded: button?.getAttribute('aria-expanded') ?? '',
    settingsLabel: document.getElementById('settings-toggle')?.getAttribute('aria-label') ?? '',
    settingsBadge: document.getElementById('settings-channel-count')?.textContent.trim() ?? '',
    settingsBadgeHidden: document.getElementById('settings-channel-count')?.hidden ?? true,
    controlsOpen: document.getElementById('controls')?.classList.contains('open') ?? false,
    empty: document.getElementById('channels-empty')?.textContent.trim() ?? '',
    emptyHidden: document.getElementById('channels-empty')?.hidden ?? true,
    dialogOpen: document.getElementById('channels-dialog')?.open ?? false,
    dialogCount: document.getElementById('channels-shown')?.textContent.trim() ?? '',
    filterValue: document.getElementById('channels-filter')?.value ?? '',
    noMatches: document.querySelector('.channels-no-matches')?.textContent.trim() ?? '',
    actionTexts: [document.getElementById('channels-all')?.textContent.trim() ?? '', document.getElementById('channels-none')?.textContent.trim() ?? ''],
    actionDisabled: [document.getElementById('channels-all')?.disabled ?? true, document.getElementById('channels-none')?.disabled ?? true],
    choices: [...document.querySelectorAll('.channel-choice')].map((el) => ({
      text: el.textContent.trim(),
      checked: el.querySelector('input').checked,
      hidden: el.hidden,
    })),
    scroll: document.getElementById('traces-wrap').scrollTop,
    maxScroll: Math.max(0, document.getElementById('traces-wrap').scrollHeight - document.getElementById('traces-wrap').clientHeight),
    generation: window.__leadline.state.settingsGen,
    toast: busy?.textContent.trim() ?? '',
    toastHidden: busy?.hidden ?? true,
    overflow: document.documentElement.scrollWidth - window.innerWidth,
    opener: window.__leadline.channelOpener?.() ?? null,
    pendingAverage: window.__leadline.pendingAverage?.() ?? false,
    traceBox: (() => { const r = document.getElementById('traces-wrap').getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, bottom: r.bottom }; })(),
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

const barState = (page) => page.evaluate(() => {
  const head = document.querySelector('.chart-head').getBoundingClientRect();
  const bar = document.querySelector('.bar').getBoundingClientRect();
  const toggle = document.getElementById('settings-toggle');
  const toggleBox = toggle.getBoundingClientRect();
  const badge = document.getElementById('settings-channel-count');
  const opener = document.getElementById('channels-open');
  const openerBox = opener.getBoundingClientRect();
  return {
    headH: head.height,
    barH: bar.height,
    opener: window.__leadline.channelOpener(),
    openerVisible: !!(openerBox.width && openerBox.height),
    openerInControls: !!opener.closest('#controls'),
    openerInBottom: !!opener.closest('.chart-head'),
    openerText: opener.textContent.trim(),
    openerLabel: opener.getAttribute('aria-label') ?? '',
    active: document.activeElement?.id || document.activeElement?.tagName || '',
    controlsOpen: document.getElementById('controls').classList.contains('open'),
    settingsLabel: toggle.getAttribute('aria-label'),
    settingsBox: { width: toggleBox.width, height: toggleBox.height },
    badgeText: badge?.textContent.trim() ?? '',
    badgeHidden: badge?.hidden ?? true,
  };
});

function valuesMatch(values, wanted) {
  return values.every((v) => Number.isFinite(v) && Math.abs(v - wanted) < 0.01);
}

function rowsAlign(state) {
  const tops = state.rowTops.every((top, position) => Math.abs(top - position * state.rowH) < 1.2);
  const canvas = Math.abs(state.canvasHeight - state.labels.length * state.rowH) < 1.5;
  return tops && canvas;
}

async function openPicker(page) {
  const opener = page.locator('#channels-open');
  if (!(await opener.isVisible())) {
    await page.click('#settings-toggle');
    await settle(page);
  }
  await opener.click();
  await page.waitForSelector('#channels-dialog[open]');
  await settle(page);
}

async function closeSettingsIfOpenedForPicker(page) {
  const open = await page.evaluate(() => {
    const toggle = document.getElementById('settings-toggle');
    const controls = document.getElementById('controls');
    if (!toggle || !controls) return false;
    return getComputedStyle(toggle).display !== 'none' && getComputedStyle(controls).display !== 'none';
  });
  if (!open) return;
  await page.click('#settings-toggle');
  await page.waitForFunction(() => getComputedStyle(document.getElementById('controls')).display === 'none');
  await settle(page);
}

async function setChoice(page, index, checked) {
  await page.locator('.channel-choice').nth(index).locator('input').setChecked(checked);
  await settle(page);
}

async function closePicker(page, key = true) {
  if (key) await page.keyboard.press('Escape');
  else await page.click('#channels-close');
  await page.waitForFunction(() => !document.getElementById('channels-dialog').open);
  await settle(page);
}

async function pressBadOnRow(page, index) {
  // The exclusions go back to the worker only in the Average reference, so the generation moves only there.
  const before = await page.evaluate(() => ({
    generation: window.__leadline.state.settingsGen,
    average: window.__leadline.appliedMontage() === 'average' || document.getElementById('montage').value === 'average',
    bad: window.__leadline.state.badElectrodes.size + window.__leadline.state.badChannels.size,
  }));
  await page.locator('#labels .row-label').nth(index).evaluate((el) => el.focus());
  await page.keyboard.press('b');
  if (before.average) {
    await page.waitForFunction(
      (g) => window.__leadline.state.settingsGen > g && window.__leadline.ready,
      before.generation,
      { timeout: 20000 },
    );
  } else {
    await page.waitForFunction(
      (n) => window.__leadline.state.badElectrodes.size + window.__leadline.state.badChannels.size !== n,
      before.bad,
      { timeout: 20000 },
    );
  }
  await settle(page);
}

async function setRows(page, indexes, checked) {
  await openPicker(page);
  for (const index of indexes) await setChoice(page, index, checked);
  await closePicker(page);
}

async function scrollToRow(page, index) {
  await page.evaluate((i) => {
    const m = window.__leadline.traceMetrics();
    document.getElementById('traces-wrap').scrollTop = i * m.rowH;
  }, index);
  await settle(page);
}

async function scrollToEnd(page) {
  await page.evaluate(() => {
    const wrap = document.getElementById('traces-wrap');
    wrap.scrollTop = wrap.scrollHeight - wrap.clientHeight;
  });
  await settle(page);
}


async function setHp(page, value) {
  const generation = await page.evaluate(() => window.__leadline.state.settingsGen);
  await page.evaluate((v) => {
    const hp = document.getElementById('hp');
    hp.value = v;
    hp.dispatchEvent(new Event('change', { bubbles: true }));
  }, value);
  await page.waitForFunction((g) => window.__leadline.state.settingsGen > g && window.__leadline.ready, generation, { timeout: 60000 });
  await settle(page);
}

async function darkPixelsInFigure(page) {
  return page.evaluate(() => {
    const canvas = window.__leadline.makeFigure();
    const metrics = window.__leadline.traceMetrics();
    const scale = 2;
    const cssWidth = canvas.width / scale;
    const labelsW = Math.max(0, cssWidth - metrics.traceWidth);
    const x = Math.floor((labelsW + metrics.traceWidth * 0.2) * scale);
    const y = Math.floor(metrics.traceHeight * 0.3 * scale);
    const w = Math.floor(metrics.traceWidth * 0.6 * scale);
    const h = Math.max(1, Math.floor(metrics.traceHeight * 0.4 * scale));
    const ctx = canvas.getContext('2d');
    const data = ctx.getImageData(x, y, w, h).data;
    let dark = 0;
    for (let i = 0; i < data.length; i += 4) {
      if (data[i] < 140 && data[i + 1] < 140 && data[i + 2] < 140) dark++;
    }
    return dark;
  });
}

async function runChromium() {
  const launch = process.env.LEADLINE_BUNDLED_CHROMIUM === '1' ? { headless: true } : { channel: 'chrome', headless: true };
  const browser = await chromium.launch(launch);
  try {
    const page = await newPage(browser, { width: 1440, height: 900 });
    await openGenerated(page);
    const initial = await sceneState(page);
    check(
      'Chromium: six constant rows open with matching names, values, row tops and all shown',
      initial.labels.join('|') === LABELS.join('|') && initial.rowNames.join('|') === LABELS.join('|') && initial.allWindowLabels.join('|') === LABELS.join('|') && initial.values.every((row, i) => valuesMatch(row, PHYSICAL[i])) && rowsAlign(initial) && initial.button === 'Channels' && initial.buttonLabel === 'Channels' && initial.expanded === 'false',
      JSON.stringify({ labels: initial.labels, values: initial.values, tops: initial.rowTops, rowH: initial.rowH, canvas: initial.canvasHeight }),
    );

    await openPicker(page);
    const dialog = await sceneState(page);
    check(
      'Chromium: the picker lists every montage row checked with its row number and count',
      dialog.choices.length === LABELS.length && dialog.choices.every((choice, i) => choice.checked && choice.text.includes(`${i + 1}. ${LABELS[i]}`)) && dialog.dialogCount === '6 of 6 shown' && dialog.expanded === 'true' && dialog.filterValue === '' && dialog.actionTexts.join('|') === 'All|None' && await page.evaluate(() => document.activeElement?.id === 'channels-filter'),
      JSON.stringify({ count: dialog.dialogCount, choices: dialog.choices, actions: dialog.actionTexts }),
    );

    await page.fill('#channels-filter', 'p3');
    await settle(page);
    const filtered = await sceneState(page);
    check(
      'Chromium: typing filters the picker and its buttons without changing the chart',
      filtered.choices.filter((choice) => !choice.hidden).length === 1 && filtered.choices[3] && !filtered.choices[3].hidden && filtered.labels.join('|') === LABELS.join('|') && filtered.actionTexts.join('|') === 'Show 1|Hide 1',
      JSON.stringify({ choices: filtered.choices, actions: filtered.actionTexts }),
    );
    await page.press('#channels-filter', 'Enter');
    await settle(page);
    check('Chromium: Enter in the filter does not close the dialog', await page.evaluate(() => document.getElementById('channels-dialog').open));

    await page.fill('#channels-filter', 'no such row');
    await settle(page);
    const noMatch = await sceneState(page);
    check(
      'Chromium: a filter with no match says so and disables both actions',
      noMatch.noMatches === 'No channels match this filter.' && noMatch.actionTexts.join('|') === 'Show 0|Hide 0' && noMatch.actionDisabled.every(Boolean),
      JSON.stringify({ text: noMatch.noMatches, actions: noMatch.actionTexts, disabled: noMatch.actionDisabled }),
    );

    // Hide one row outside the filter first. Hide 2 and Show 2 must touch only the two F rows.
    await page.fill('#channels-filter', '');
    await settle(page);
    await setChoice(page, 2, false);
    await page.fill('#channels-filter', 'F');
    await settle(page);
    await page.click('#channels-none');
    await settle(page);
    const listedHidden = await sceneState(page);
    check(
      'Chromium: Hide 2 hides only the two listed F rows and leaves C3 hidden',
      listedHidden.labels.join('|') === 'P3|O1|Cz' && listedHidden.rowIndexes.join(',') === '3,4,5' && listedHidden.dialogCount === '3 of 6 shown',
      JSON.stringify({ labels: listedHidden.labels, indexes: listedHidden.rowIndexes, count: listedHidden.dialogCount }),
    );
    await page.click('#channels-all');
    await settle(page);
    const listedShown = await sceneState(page);
    check(
      'Chromium: Show 2 restores only the two listed F rows and keeps C3 hidden',
      listedShown.labels.join('|') === 'Fp1|F3|P3|O1|Cz' && listedShown.rowIndexes.join(',') === '0,1,3,4,5',
      JSON.stringify({ labels: listedShown.labels, indexes: listedShown.rowIndexes }),
    );
    await closePicker(page);
    await openPicker(page);
    const reopened = await sceneState(page);
    check('Chromium: the filter is empty at every open', reopened.filterValue === '' && reopened.actionTexts.join('|') === 'All|None', JSON.stringify({ value: reopened.filterValue, actions: reopened.actionTexts }));

    // Show C3 again, then use the single-row path for the value and identity checks.
    await setChoice(page, 2, true);
    const beforeHide = await sceneState(page);
    await setChoice(page, 0, false);
    const hiddenOne = await sceneState(page);
    check(
      'Chromium: hiding Fp1 leaves the other five values in order and says five of six',
      hiddenOne.labels.join('|') === LABELS.slice(1).join('|') && hiddenOne.rowNames.join('|') === LABELS.slice(1).join('|') && hiddenOne.rowIndexes.join(',') === '1,2,3,4,5' && hiddenOne.values.every((row, i) => valuesMatch(row, PHYSICAL[i + 1])) && hiddenOne.button === '5 of 6 shown' && hiddenOne.dialogCount === '5 of 6 shown' && hiddenOne.buttonLabel === 'Channels, 5 of 6 shown' && hiddenOne.allWindowLabels.join('|') === LABELS.join('|') && rowsAlign(hiddenOne),
      JSON.stringify({ labels: hiddenOne.labels, values: hiddenOne.values, button: hiddenOne.button, all: hiddenOne.allWindowLabels, tops: hiddenOne.rowTops }),
    );
    check(
      'Chromium: hiding uses the freed height and does not move the measured scales or worker settings',
      hiddenOne.rowHeights[0] > beforeHide.rowHeights[0] && JSON.stringify(hiddenOne.scales) === JSON.stringify(beforeHide.scales) && hiddenOne.generation === beforeHide.generation && JSON.stringify(hiddenOne.specChoices) === JSON.stringify(beforeHide.specChoices) && JSON.stringify(hiddenOne.powerChoices) === JSON.stringify(beforeHide.powerChoices),
      JSON.stringify({ before: beforeHide.rowHeights, after: hiddenOne.rowHeights, scalesBefore: beforeHide.scales, scalesAfter: hiddenOne.scales, generations: [beforeHide.generation, hiddenOne.generation] }),
    );
    const hiddenFigure = await page.evaluate(() => window.__leadline.makeFigure().figureFacts);
    check(
      'Chromium: the saved picture facts name the shown channel count',
      hiddenFigure.includes('Channels 5 of 6 shown'),
      hiddenFigure,
    );
    await closePicker(page);
    check(
      'Chromium: Escape closes the picker back on its button',
      await page.evaluate(() => document.activeElement?.id === 'channels-open' && document.getElementById('channels-open')?.getAttribute('aria-expanded') === 'false'),
    );
    await page.locator('#labels .row-label').nth(1).evaluate((el) => el.focus());
    await page.keyboard.press('-');
    await page.keyboard.press('b');
    await settle(page);
    const adjusted = await sceneState(page);
    const c3Scale = adjusted.scales[2];
    check(
      'Chromium: C3 keeps its own scale and bad mark in the scene arrays after the row above is hidden',
      adjusted.rowNames[1] === 'C3' && adjusted.labels[1] === 'C3' && adjusted.rowIndexes[1] === 2 && adjusted.labels.every((label, i) => valuesMatch(adjusted.values[i], PHYSICAL[i + 1])) && adjusted.sceneGain[1] < 1 && adjusted.sceneBad[1] === true && Math.abs(adjusted.sceneScales[1] - c3Scale) < 1e-9 && adjusted.sceneBad.filter(Boolean).length === 1 && rowsAlign(adjusted) && (await page.locator('#labels .row-label').nth(1).evaluate((el) => el.classList.contains('bad') && el.querySelector('.scale').textContent !== '')),
      JSON.stringify({ gain: adjusted.sceneGain, bad: adjusted.sceneBad, scales: adjusted.sceneScales, wanted: c3Scale }),
    );

    await openPicker(page);
    await setChoice(page, 0, true);
    const shownAgain = await sceneState(page);
    check(
      'Chromium: showing Fp1 restores it first while C3 keeps its adjustment and mark',
      shownAgain.labels.join('|') === LABELS.join('|') && shownAgain.rowIndexes.join(',') === '0,1,2,3,4,5' && shownAgain.button === 'Channels' && (await page.locator('#labels .row-label').nth(2).evaluate((el) => el.classList.contains('bad') && el.querySelector('.scale').textContent !== '')),
      JSON.stringify(shownAgain),
    );

    // A montage not touched shows all. The choice waits on the montage where it was made.
    await setChoice(page, 1, false);
    const referentialHidden = await sceneState(page);
    await closePicker(page);
    const switchMontage = async (value, rows) => {
      const generation = await page.evaluate(() => window.__leadline.state.settingsGen);
      await page.selectOption('#montage', value);
      const wanted = JSON.stringify([generation, rows, value]);
      await page.waitForFunction(
        (packed) => {
          const [g, n, v] = JSON.parse(packed);
          return window.__leadline.state.settingsGen > g && window.__leadline.ready && window.__leadline.state.win?.channels.length === n && (v === 'average' ? window.__leadline.state.win.channels[0].label.endsWith('-Avg') : window.__leadline.state.win.channels[0].label === 'Fp1');
        },
        wanted,
        { timeout: 60000 },
      );
      await settle(page);
    };
    await switchMontage('average', LABELS.length);
    const average = await sceneState(page);
    check(
      'Chromium: a montage not touched shows every row',
      average.labels.length === LABELS.length && average.button === 'Channels' && average.allWindowLabels.length === LABELS.length,
      JSON.stringify({ labels: average.labels, button: average.button }),
    );
    await switchMontage('referential', LABELS.length);
    const back = await sceneState(page);
    check(
      'Chromium: the referential choice returns with its montage',
      back.labels.join('|') === referentialHidden.labels.join('|') && back.button === '5 of 6 shown',
      JSON.stringify({ before: referentialHidden.labels, after: back.labels, button: back.button }),
    );

    // A failed montage application returns the select to the montage still on screen.
    await page.evaluate(() => {
      const ee = window.__leadline.eeg;
      window.__originalSetSettings = ee.setSettings.bind(ee);
      ee.setSettings = (patch) => patch && patch.montage ? Promise.reject(new Error('forced montage failure')) : window.__originalSetSettings(patch);
    });
    await page.selectOption('#montage', 'average');
    await page.waitForFunction(() => document.getElementById('busy')?.textContent.includes('forced montage failure'), null, { timeout: 10000 });
    const failedMontage = await page.evaluate(() => ({ value: document.getElementById('montage').value, first: window.__leadline.state.win?.channels[0]?.label ?? '' }));
    check(
      'Chromium: a montage that fails to apply does not leave the select on the new one',
      failedMontage.value === 'referential' && !failedMontage.first.endsWith('-Avg'),
      JSON.stringify(failedMontage),
    );
    await page.evaluate(() => {
      window.__leadline.eeg.setSettings = window.__originalSetSettings;
      delete window.__originalSetSettings;
    });

    // A fresh file does not inherit the old montage choices.
    await openGenerated(page, 'channels-new.edf', constantEdf());
    const fresh = await sceneState(page);
    check(
      'Chromium: opening another file shows every row again',
      fresh.labels.join('|') === LABELS.join('|') && fresh.button === 'Channels' && fresh.choices.length === 0,
      JSON.stringify({ labels: fresh.labels, button: fresh.button }),
    );

    await openPicker(page);
    await page.click('#channels-none');
    await settle(page);
    const none = await sceneState(page);
    check(
      'Chromium: None gives a sentence instead of an empty chart and names zero shown',
      none.labels.length === 0 && none.rowNames.length === 0 && !none.emptyHidden && none.empty === '0 of 6 channels are shown. Choose Channels to show rows.' && none.dialogCount === '0 of 6 shown' && none.button === '0 of 6 shown' && rowsAlign(none),
      JSON.stringify(none),
    );
    await closePicker(page);
    const noneFacts = await page.evaluate(() => window.__leadline.makeFigure().figureFacts);
    const noneInk = await darkPixelsInFigure(page);
    check(
      'Chromium: the saved picture for zero rows carries the count and the sentence',
      noneFacts.includes('Channels 0 of 6 shown') && noneInk > 10,
      JSON.stringify({ facts: noneFacts, darkPixels: noneInk }),
    );
    await openPicker(page);
    await page.click('#channels-all');
    await settle(page);
    const allAgain = await sceneState(page);
    check(
      'Chromium: All restores every row with its file values',
      allAgain.labels.join('|') === LABELS.join('|') && allAgain.values.every((row, i) => valuesMatch(row, PHYSICAL[i])),
      JSON.stringify({ labels: allAgain.labels, values: allAgain.values }),
    );
    await closePicker(page);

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
    const physical2 = -100 + ((2 - -32768) * 200) / 65535;
    const physical4 = -100 + ((4 - -32768) * 200) / 65535;
    check(
      'Chromium: a sparse choice keeps the remaining repeated names beside the right samples',
      sparse.labels.join('|') === 'EEG A|EEG A' && sparse.rowIndexes.join(',') === '1,3' && valuesMatch(sparse.values[0], physical2) && valuesMatch(sparse.values[1], physical4),
      JSON.stringify({ labels: sparse.labels, values: sparse.values, indexes: sparse.rowIndexes }),
    );
    await closePicker(page);

    // A one-signal file can hide its only row and bring it back, with singular words.
    await openGenerated(page, 'one.edf', constantEdf(['Only'], [7], 3, 20));
    await openPicker(page);
    await setChoice(page, 0, false);
    const oneHidden = await sceneState(page);
    await setChoice(page, 0, true);
    const oneShown = await sceneState(page);
    check(
      'Chromium: a file with one signal handles None and show again with singular words',
      oneHidden.labels.length === 0 && !oneHidden.emptyHidden && oneHidden.empty === '0 of 1 channel is shown. Choose Channels to show rows.' && oneShown.labels.join('|') === 'Only',
      JSON.stringify({ hidden: oneHidden.empty, shown: oneShown.labels }),
    );
    await closePicker(page);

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
      'Chromium: filtering 256 rows leaves the matching row and counted actions ready',
      manyFiltered.choices.filter((choice) => !choice.hidden).length === 1 && manyFiltered.choices[198].text === '199. A199' && manyFiltered.actionTexts.join('|') === 'Show 1|Hide 1',
      JSON.stringify({ shown: manyFiltered.choices.filter((choice) => !choice.hidden), actions: manyFiltered.actionTexts }),
    );
    await closePicker(page, false);
    check('Chromium: channel checks made no off-origin requests', page.offOrigin.length === 0, page.offOrigin.join(', '));
    check('Chromium: channel checks had no page errors', page.errors.length === 0, page.errors.join(' | '));

    // Enter is a real key press on the action buttons, and stays cancelled only on inputs.
    await openGenerated(page, 'keys.edf', constantEdf());
    await openPicker(page);
    const firstBox = page.locator('.channel-choice input').first();
    await firstBox.focus();
    await page.keyboard.press('Enter');
    await settle(page);
    check(
      'Chromium: Enter on a picker checkbox does not toggle it or close the dialog',
      await firstBox.isChecked() && await page.evaluate(() => document.getElementById('channels-dialog').open),
      JSON.stringify({ checked: await firstBox.isChecked(), open: await page.evaluate(() => document.getElementById('channels-dialog').open) }),
    );
    await page.keyboard.press('Space');
    await settle(page);
    const spaceToggled = !(await firstBox.isChecked());
    await page.keyboard.press('Space');
    await settle(page);
    check(
      'Chromium: Space on a picker checkbox still toggles it',
      spaceToggled && await firstBox.isChecked(),
      JSON.stringify({ afterSpace: spaceToggled, restored: await firstBox.isChecked() }),
    );

    await page.fill('#channels-filter', 'Fp1');
    await page.focus('#channels-none');
    await page.keyboard.press('Enter');
    await settle(page);
    let keysState = await sceneState(page);
    check(
      'Chromium: Enter on Hide 1 hides the listed row',
      keysState.labels.join('|') === LABELS.slice(1).join('|') && keysState.dialogOpen,
      JSON.stringify({ labels: keysState.labels, open: keysState.dialogOpen }),
    );
    await page.focus('#channels-all');
    await page.keyboard.press('Enter');
    await settle(page);
    keysState = await sceneState(page);
    check(
      'Chromium: Enter on Show 1 restores the listed row',
      keysState.labels.join('|') === LABELS.join('|') && keysState.dialogOpen,
      JSON.stringify({ labels: keysState.labels, open: keysState.dialogOpen }),
    );
    await page.fill('#channels-filter', '');
    await page.focus('#channels-none');
    await page.keyboard.press('Enter');
    await settle(page);
    keysState = await sceneState(page);
    const noneByEnter = keysState.labels.length === 0 && keysState.dialogOpen;
    await page.focus('#channels-all');
    await page.keyboard.press('Enter');
    await settle(page);
    keysState = await sceneState(page);
    check(
      'Chromium: Enter works on None and All',
      noneByEnter && keysState.labels.join('|') === LABELS.join('|'),
      JSON.stringify({ noneByEnter, labels: keysState.labels }),
    );
    await page.focus('#channels-close');
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => !document.getElementById('channels-dialog').open);
    const closedByEnter = await page.evaluate(() => !document.getElementById('channels-dialog').open);
    check('Chromium: Enter works on Close', closedByEnter, JSON.stringify({ closedByEnter }));

    // A bad mark made while Average is still being applied sends the exclusions again.
    await openGenerated(page, 'average-race.edf', constantEdf(['Fp1', 'F3', 'C3'], [1, 2, 3], 5, 100));
    await page.evaluate(() => {
      const eeg = window.__leadline.eeg;
      const original = eeg.setSettings.bind(eeg);
      window.__settingsPatches = [];
      eeg.setSettings = (patch) => {
        window.__settingsPatches.push(structuredClone(patch));
        const answer = original(patch);
        if (patch.montage === 'average') return new Promise((resolve, reject) => setTimeout(() => answer.then(resolve, reject), 250));
        return answer;
      };
      window.__restoreSettings = () => { eeg.setSettings = original; };
    });
    await page.selectOption('#montage', 'average');
    await page.locator('#labels .row-label').nth(1).evaluate((el) => el.focus());
    await page.keyboard.press('b');
    await page.waitForFunction(
      () => window.__settingsPatches.some((patch) => !patch.montage && patch.averageExcludedSignals?.includes(1)),
      null,
      { timeout: 10000 },
    );
    await ready(page);
    await page.waitForFunction(() => window.__leadline.appliedMontage() === 'average' && window.__leadline.ready, null, { timeout: 20000 });
    const racePatches = await page.evaluate(() => window.__settingsPatches);
    check(
      'Chromium: a bad mark during the Average change sends the exclusions again',
      racePatches.some((patch) => patch.montage === 'average') && racePatches.some((patch) => !patch.montage && patch.averageExcludedSignals?.includes(1)),
      JSON.stringify(racePatches),
    );
    await page.evaluate(() => window.__restoreSettings());

    // The exported Average fact names a bad row even while that row is hidden.
    await setRows(page, [1], false);
    const hiddenBadFacts = await page.evaluate(() => window.__leadline.makeFigure().figureFacts);
    check(
      'Chromium: the saved Average reference fact names a hidden bad row',
      hiddenBadFacts.includes('Average reference') && hiddenBadFacts.includes('#2 F3'),
      hiddenBadFacts,
    );
    await setRows(page, [1], true);

    // Hidden picker state survives the delayed average rename, and an open picker changes only when the window does.
    await openGenerated(page, 'average-names.edf', constantEdf(['Fp1', 'F3', 'C3'], [1, 2, 3], 5, 100));
    await switchMontage('average', 3);
    await pressBadOnRow(page, 1);
    await setRows(page, [1], false);
    await pressBadOnRow(page, 0);
    await page.evaluate(() => {
      const eeg = window.__leadline.eeg;
      const original = eeg.readWindow.bind(eeg);
      eeg.readWindow = (request) => {
        // Hold only the first window; later reads must flow again or every file opened after this test hangs.
        eeg.readWindow = original;
        return new Promise((resolve, reject) => {
          window.__releaseHeldWindow = () => original(request).then(resolve, reject);
        });
      };
    });
    await page.locator('#labels .row-label').nth(1).evaluate((el) => el.focus());
    await page.keyboard.press('b');
    await page.waitForFunction(() => window.__leadline.pendingAverage(), null, { timeout: 10000 });
    await openPicker(page);
    const pendingNames = await sceneState(page);
    check(
      'Chromium: waiting average names do not reach the open picker before their window',
      pendingNames.pendingAverage && pendingNames.choices.map((choice) => choice.text).join('|') === '1. Fp1-Avg|2. F3-Avg|3. C3-Avg' && pendingNames.dialogCount === '2 of 3 shown' && pendingNames.choices[1] && !pendingNames.choices[1].checked,
      JSON.stringify({ choices: pendingNames.choices, count: pendingNames.dialogCount, pending: pendingNames.pendingAverage }),
    );
    await page.evaluate(() => window.__releaseHeldWindow());
    await ready(page);
    await settle(page);
    const renamed = await sceneState(page);
    check(
      'Chromium: the average rename refreshes the picker and keeps the hidden choice',
      renamed.choices.map((choice) => choice.text).join('|') === '1. Fp1|2. F3|3. C3' && renamed.rowNames.join('|') === 'Fp1|C3' && renamed.rowIndexes.join(',') === '0,2' && renamed.dialogCount === '2 of 3 shown' && renamed.choices[1] && !renamed.choices[1].checked && !renamed.pendingAverage,
      JSON.stringify({ choices: renamed.choices, rows: renamed.rowNames, indexes: renamed.rowIndexes, count: renamed.dialogCount }),
    );
    await closePicker(page);

    // The opener keeps one reserved width for small and large counts, and hover never blanks its words.
    for (const count of [1, 6, 11, 64, 256]) {
      const labels = Array.from({ length: count }, (_, i) => `R${String(i + 1).padStart(3, '0')}`);
      await openGenerated(page, `width-${count}.edf`, constantEdf(labels, Array.from({ length: count }, (_, i) => i), 2, 20));
      const shownState = await sceneState(page);
      await setRows(page, [0], false);
      const hiddenState = await sceneState(page);
      await page.hover('#channels-open');
      await settle(page);
      const hovered = await sceneState(page);
      check(
        `Chromium: ${count} rows reserve the widest opener count and hover keeps the words`,
        Math.abs(hiddenState.opener.width - shownState.opener.width) <= 0.5 && hovered.opener.text === hiddenState.opener.text && hovered.opener.title === `Channels, ${count - 1} of ${count} shown` && hovered.buttonLabel === `Channels, ${count - 1} of ${count} shown`,
        JSON.stringify({ count, shown: shownState.opener, hidden: hiddenState.opener, hovered: hovered.opener, label: hovered.buttonLabel }),
      );
      await setRows(page, [0], true);
    }

    await page.close();

    // Scroll anchoring is by signal when picker rows leave or return.
    const anchorPage = await newPage(browser, { width: 1181, height: 800 });
    const anchorLabels = Array.from({ length: 64 }, (_, i) => `X${String(i + 1).padStart(3, '0')}`);
    await openGenerated(anchorPage, 'anchor.edf', constantEdf(anchorLabels, Array.from({ length: 64 }, (_, i) => i - 32), 4, 40));
    await scrollToRow(anchorPage, 20);
    await setRows(anchorPage, [0, 1, 2, 3, 4, 5], false);
    let anchored = await sceneState(anchorPage);
    let expectedPosition = 14;
    check(
      'Chromium: hiding rows above keeps the first visible signal at the top',
      anchored.rowIndexes[Math.round(anchored.scroll / anchored.rowH)] === 20 && Math.abs(anchored.scroll - expectedPosition * anchored.rowH) <= 1.5,
      JSON.stringify({ scroll: anchored.scroll, rowH: anchored.rowH, indexAtTop: anchored.rowIndexes[Math.round(anchored.scroll / anchored.rowH)], expected: expectedPosition * anchored.rowH }),
    );
    await scrollToRow(anchorPage, 14);
    await setRows(anchorPage, [20], false);
    anchored = await sceneState(anchorPage);
    check(
      'Chromium: hiding the top signal moves to the next shown signal below it',
      anchored.rowIndexes[Math.round(anchored.scroll / anchored.rowH)] === 21 && Math.abs(anchored.scroll - expectedPosition * anchored.rowH) <= 1.5,
      JSON.stringify({ scroll: anchored.scroll, rowH: anchored.rowH, indexAtTop: anchored.rowIndexes[Math.round(anchored.scroll / anchored.rowH)], rows: anchored.rowIndexes.slice(10, 20) }),
    );
    await scrollToRow(anchorPage, 14);
    await setRows(anchorPage, [0], true);
    anchored = await sceneState(anchorPage);
    expectedPosition = 15;
    check(
      'Chromium: showing a row above does not push the anchored signal away',
      anchored.rowIndexes[Math.round(anchored.scroll / anchored.rowH)] === 21 && Math.abs(anchored.scroll - expectedPosition * anchored.rowH) <= 1.5,
      JSON.stringify({ scroll: anchored.scroll, rowH: anchored.rowH, indexAtTop: anchored.rowIndexes[Math.round(anchored.scroll / anchored.rowH)], expected: expectedPosition * anchored.rowH }),
    );
    await scrollToEnd(anchorPage);
    const endBefore = await sceneState(anchorPage);
    await setRows(anchorPage, [10], false);
    anchored = await sceneState(anchorPage);
    check(
      'Chromium: a view at the end stays at the end when rows are hidden',
      endBefore.maxScroll > 0 && Math.abs(anchored.scroll - anchored.maxScroll) <= 1.5,
      JSON.stringify({ before: endBefore.scroll, after: anchored.scroll, max: anchored.maxScroll }),
    );
    await anchorPage.close();

    // Notes and exported counts speak only about rows drawn.
    const countsPage = await newPage(browser, { width: 1181, height: 800 });
    const countLabels = ['F3', 'ECG', 'C3', 'P3'];
    await openGenerated(countsPage, 'counts.edf', constantEdf(countLabels, [1, 2, 3, 4], 5, 100));
    await countsPage.locator('#labels .row-label').nth(1).evaluate((el) => el.focus());
    await countsPage.keyboard.press('-');
    await settle(countsPage);
    await setRows(countsPage, [1], false);
    let facts = await countsPage.evaluate(() => window.__leadline.makeFigure().figureFacts);
    check(
      'Chromium: a hidden adjusted row is not counted in the saved picture',
      !facts.includes('Row scales') && facts.includes('Channels 3 of 4 shown'),
      facts,
    );
    await setRows(countsPage, [1], true);
    facts = await countsPage.evaluate(() => window.__leadline.makeFigure().figureFacts);
    check(
      'Chromium: a drawn adjusted row is counted again in the saved picture',
      facts.includes('Row scales 1 row adjusted'),
      facts,
    );
    await countsPage.selectOption('#sensitivity', '10');
    await settle(countsPage);
    facts = await countsPage.evaluate(() => window.__leadline.makeFigure().figureFacts);
    const fittedVisible = facts.includes('1 row fitted');
    await setRows(countsPage, [1], false);
    facts = await countsPage.evaluate(() => window.__leadline.makeFigure().figureFacts);
    check(
      'Chromium: the fitted-row count follows the rows drawn',
      fittedVisible && !facts.includes('row fitted'),
      JSON.stringify({ visible: fittedVisible, hiddenFacts: facts }),
    );
    await setHp(countsPage, '1');
    let toastState = await sceneState(countsPage);
    const hiddenSkippedQuiet = toastState.toastHidden || !toastState.toast.includes('not EEG');
    await setRows(countsPage, [1], true);
    await setHp(countsPage, '5');
    toastState = await sceneState(countsPage);
    check(
      'Chromium: the unfiltered-row note counts only the rows drawn',
      hiddenSkippedQuiet && toastState.toast.includes('1 row is not EEG'),
      JSON.stringify({ hiddenToast: hiddenSkippedQuiet, visibleToast: toastState.toast }),
    );
    await countsPage.close();

    // A hidden bad row leaves the drawn-row bad count, and the dialog head wraps instead of sideways scrolling.
    const badCountPage = await newPage(browser, { width: 1181, height: 800 });
    await openGenerated(badCountPage, 'bad-count.edf', constantEdf());
    await pressBadOnRow(badCountPage, 1);
    await setRows(badCountPage, [1], false);
    let badFacts = await badCountPage.evaluate(() => window.__leadline.makeFigure().figureFacts);
    const hiddenBadQuiet = !badFacts.includes('Bad channels');
    await setRows(badCountPage, [1], true);
    badFacts = await badCountPage.evaluate(() => window.__leadline.makeFigure().figureFacts);
    check(
      'Chromium: the saved bad count follows drawn rows when a bad row is hidden',
      hiddenBadQuiet && badFacts.includes('Bad channels 1 marked: #2 F3'),
      JSON.stringify({ hiddenBadQuiet, facts: badFacts }),
    );
    await badCountPage.close();

    const wrapLabels = Array.from({ length: 64 }, (_, i) => `Long${String(i + 1).padStart(2, '0')}`);
    const wrapPage = await newPage(browser, { width: 320, height: 700 });
    await openGenerated(wrapPage, 'wrap.edf', constantEdf(wrapLabels, Array.from({ length: 64 }, (_, i) => i), 2, 20));
    await wrapPage.evaluate(() => { document.documentElement.style.fontSize = '32px'; });
    await settle(wrapPage);
    await openPicker(wrapPage);
    const headWrap = await wrapPage.evaluate(() => {
      const dialog = document.getElementById('channels-dialog');
      const head = document.querySelector('.channels-head');
      const title = document.getElementById('channels-title').getBoundingClientRect();
      const count = document.getElementById('channels-shown').getBoundingClientRect();
      return {
        headScroll: head.scrollWidth,
        headClient: head.clientWidth,
        wrapped: count.top > title.top + 1,
        dialogScroll: dialog.scrollWidth,
        dialogClient: dialog.clientWidth,
        pageOverflow: document.documentElement.scrollWidth - innerWidth,
      };
    });
    check(
      'Chromium: the picker head wraps at 320 px and 200 percent text',
      headWrap.wrapped && headWrap.headScroll <= headWrap.headClient + 1 && headWrap.dialogScroll <= headWrap.dialogClient + 1 && headWrap.pageOverflow <= 1,
      JSON.stringify(headWrap),
    );
    await closePicker(wrapPage);
    await wrapPage.close();

    await runScaleLayoutChecks(browser);
    await runSpecChannelNameChecks(browser);
    await runSpecChannelWidthChecks(browser);
    await runSmallPhoneVisibilityChecks(browser);
    await runSettingsCountKeyboardCheck(browser);
    await runClosedSettingsFocusCheck(browser);
    await runOpenerFocusChecks(browser);
    await runLayoutChecks(browser);
    await runScreenshots(browser);
  } finally {
    await browser.close();
  }
}

// The heights compared here were measured once from a real build of 4bdc432e (release 0.1.16) on the GitHub
// Actions runner: the bottom bar of the sleep sample at these widths at 100 percent text, with sensitivity 10
// chosen (first number) and with the 30 mm/s paper speed chosen (second number). The honest sweep in the same
// job measures every width against that build, so a wrong number here is caught there too.
async function runScaleLayoutChecks(browser) {
  const page = await newPage(browser, { width: 1440, height: 900 });
  try {
    await openSleepSample(page);
    for (const [width, baseH, basePaperH] of [[770, 114, 99], [810, 76, 76], [860, 114, 99], [950, 68, 53], [1050, 30, 30]]) {
      await page.setViewportSize({ width, height: 900 });
      await settle(page);
      await ready(page);
      await windowSettled(page).catch(() => {});
      await settle(page);
      if (await page.locator('#settings-toggle').isVisible()) {
        const controlsOpen = await page.evaluate(() => document.getElementById('controls').classList.contains('open'));
        if (!controlsOpen) {
          await page.click('#settings-toggle');
          await settle(page);
        }
      }
      await page.selectOption('#sensitivity', '10');
      await settle(page);
      let state = await barState(page);
      check(
        `Chromium: sensitivity placement at ${width} px matches the 0.1.16 bar height`,
        state.headH <= baseH + 0.5,
        JSON.stringify({ width, baseH, state }),
      );
      await page.click('#gain-up');
      await settle(page);
      await page.click('#gain-down');
      await settle(page);
      state = await barState(page);
      check(
        `Chromium: a gain change at ${width} px does not grow the bar past 0.1.16`,
        state.headH <= baseH + 0.5,
        JSON.stringify({ width, baseH, headH: state.headH, opener: state.opener }),
      );
      await page.locator('#labels .row-label').nth(0).evaluate((el) => el.focus());
      await page.keyboard.press('+');
      await settle(page);
      await page.keyboard.press('-');
      await settle(page);
      state = await barState(page);
      check(
        `Chromium: an adjusted row at ${width} px does not grow the bar past 0.1.16`,
        state.headH <= baseH + 0.5,
        JSON.stringify({ width, baseH, headH: state.headH, opener: state.opener }),
      );
      await page.selectOption('#sensitivity', '');
      await settle(page);
      await page.selectOption('#span', 'mm30');
      await settle(page);
      await ready(page);
      await settle(page);
      state = await barState(page);
      check(
        `Chromium: a paper speed choice at ${width} px does not grow the bar past 0.1.16`,
        state.headH <= basePaperH + 0.5,
        JSON.stringify({ width, baseH, headH: state.headH, opener: state.opener }),
      );
      await page.selectOption('#span', '30');
      await settle(page);
      await ready(page);
      await settle(page);
    }
  } finally {
    await page.close();
  }
}

async function runSmallPhoneVisibilityChecks(browser) {
  for (const width of [330, 340, 350]) {
    const page = await newPage(browser, { width, height: 700 });
    try {
      await openSleepSample(page);
      await setRows(page, [0], false);
      await closeSettingsIfOpenedForPicker(page);
      await settle(page);
      const state = await barState(page);
      const bottomCount = state.opener.place === 'bottom' && state.openerVisible &&
        (state.openerText.includes('6/7') || state.openerText.includes('6 of 7 shown')) &&
        state.openerLabel.includes('6 of 7');
      const settingsCount = state.opener.place === 'top' && !state.controlsOpen && !state.badgeHidden &&
        state.badgeText === '6/7' && state.settingsLabel.includes('6 of 7 rows shown');
      check(
        `Chromium: at ${width} px a hidden row count stays visible on the page`,
        bottomCount || settingsCount,
        JSON.stringify({ width, state, bottomCount, settingsCount }),
      );
    } finally {
      await page.close();
    }
  }
}

async function runSettingsCountKeyboardCheck(browser) {
  // At 340 px and 200 percent text the compact 256-row button does not fit the bottom bar even with the
  // settings open, so it stays beside Montage where a keyboard user expects it.
  const page = await newPage(browser, { width: 340, height: 700 });
  try {
    const labels = Array.from({ length: 256 }, (_, i) => `EEG-L${String(i + 1).padStart(4, '0')}-RFX`);
    await openGenerated(page, 'settings-count.edf', constantEdf(labels, [1, 2, 3, 4, 5, 6, 7], 3, 40));
    await page.evaluate(() => { document.documentElement.style.fontSize = '32px'; });
    await settle(page);
    const before = await barState(page);
    const activeSnapshot = () => page.evaluate(() => {
      const active = document.activeElement;
      const opener = document.getElementById('channels-open');
      return {
        id: active?.id || active?.tagName || '',
        controlsOpen: document.getElementById('controls').classList.contains('open'),
        openerDisabled: opener.disabled,
        openerVisible: !!opener.getBoundingClientRect().width,
        dialogOpen: document.getElementById('channels-dialog').open,
      };
    });
    await page.evaluate(() => document.activeElement?.blur());
    const foundSettings = await tabTo(page, '#settings-toggle', false, 15);
    if (foundSettings) await page.keyboard.press('Enter');
    await settle(page);
    const settingsAfterKey = await activeSnapshot();
    const foundOpener = settingsAfterKey.controlsOpen ? await tabTo(page, '#channels-open', false, 12) : false;
    let dialogOpened = false;
    if (foundOpener) {
      await page.keyboard.press('Enter');
      dialogOpened = await page.waitForSelector('#channels-dialog[open]', { timeout: 5000 }).then(() => true, () => false);
      await settle(page);
    }
    const openerAfterKey = await activeSnapshot();
    let reachedChoice = false;
    let backToSettings = false;
    if (dialogOpened) {
      reachedChoice = await tabTo(page, '.channel-choice input', false, 12);
      if (reachedChoice) await page.keyboard.press('Space');
      await settle(page);
      await page.keyboard.press('Escape');
      await page.waitForFunction(() => !document.getElementById('channels-dialog').open);
      await settle(page);
      backToSettings = await tabTo(page, '#settings-toggle', true, 10);
      if (backToSettings) await page.keyboard.press('Enter');
      await settle(page);
    }
    const state = await barState(page);
    const sameSize = Math.abs(state.settingsBox.width - before.settingsBox.width) <= 0.5 && Math.abs(state.settingsBox.height - before.settingsBox.height) <= 0.5;
    const keyboardFacts = { foundSettings, foundOpener, dialogOpened, reachedChoice, backToSettings, settingsAfterKey, openerAfterKey };
    check(
      'Chromium: the settings button carries the hidden row count without growing',
      state.opener.place === 'top' && !state.controlsOpen && !state.badgeHidden && state.badgeText === '255/256' && state.settingsLabel === 'Display settings, 255 of 256 rows shown' && sameSize,
      JSON.stringify({ before, state, keyboardFacts }),
    );
    check(
      'Chromium: the picker inside settings is found and used by keyboard',
      foundSettings && foundOpener && dialogOpened && reachedChoice && backToSettings,
      JSON.stringify(keyboardFacts),
    );
  } finally {
    await page.close();
  }
}

async function runSpecChannelNameChecks(browser) {
  for (const [width, sensitivity] of [[1024, '10'], [875, '10'], [800, '10'], [770, ''], [400, '']]) {
    const page = await newPage(browser, { width, height: width > 500 ? 900 : 700 });
    try {
      await openSleepSample(page);
      if (sensitivity) {
        if (await page.locator('#settings-toggle').isVisible()) {
          const controlsOpen = await page.evaluate(() => document.getElementById('controls').classList.contains('open'));
          if (!controlsOpen) {
            await page.click('#settings-toggle');
            await settle(page);
          }
        }
        await page.selectOption('#sensitivity', sensitivity);
        await settle(page);
      }
      const spec = page.locator('#spec-channel');
      await spec.selectOption({ label: 'EEG Fpz-Cz' });
      await settle(page);
      const first = await spec.screenshot();
      const firstWidth = (await spec.boundingBox())?.width ?? 0;
      await spec.selectOption({ label: 'EEG Pz-Oz' });
      await settle(page);
      const second = await spec.screenshot();
      check(
        `Chromium: EEG Fpz-Cz and EEG Pz-Oz stay different to the eye at ${width} px`,
        !first.equals(second),
        JSON.stringify({ width, sensitivity, specWidth: firstWidth, samePixels: first.equals(second) }),
      );
    } finally {
      await page.close();
    }
  }
}

// Measured once from a real build of 4bdc432e (release 0.1.16) on the GitHub Actions runner: the width of the
// spectrogram channel box of the sleep sample at these window widths and states at 100 percent text. The box is
// 139 px wide at wide windows and 104 px in small ones, whatever state the picker is in.
const BASE_SPEC_WIDTHS_0116 = new Map([
  [1024, { sensitivity: '10', width: 139 }],
  [875, { sensitivity: '10', width: 139 }],
  [800, { sensitivity: '10', width: 139 }],
  [770, { sensitivity: '', width: 139 }],
  [400, { sensitivity: '', width: 104 }],
]);

async function runSpecChannelWidthChecks(browser) {
  for (const [width, base] of BASE_SPEC_WIDTHS_0116) {
    const page = await newPage(browser, { width, height: width > 500 ? 900 : 700 });
    try {
      await openSleepSample(page);
      if (base.sensitivity) {
        if (await page.locator('#settings-toggle').isVisible()) {
          const controlsOpen = await page.evaluate(() => document.getElementById('controls').classList.contains('open'));
          if (!controlsOpen) {
            await page.click('#settings-toggle');
            await settle(page);
          }
        }
        await page.selectOption('#sensitivity', base.sensitivity);
      }
      await settle(page);
      const specWidth = (await page.locator('#spec-channel').boundingBox())?.width ?? 0;
      check(
        `Chromium: the spectrogram channel box at ${width} px is at least as wide as in 0.1.16`,
        specWidth >= base.width - 0.5,
        JSON.stringify({ width, sensitivity: base.sensitivity, baseWidth: base.width, specWidth }),
      );
    } finally {
      await page.close();
    }
  }
}

async function runClosedSettingsFocusCheck(browser) {
  const width = 440;
  const page = await newPage(browser, { width, height: 700 });
  try {
    await openGenerated(page, 'rows-256-closed.edf', constantEdf(Array.from({ length: 256 }, (_, i) => `EEG-L${String(i + 1).padStart(4, '0')}-RFX`), Array.from({ length: 256 }, (_, i) => i - 128)));
    await page.evaluate(() => { document.documentElement.style.fontSize = '32px'; });
    await settle(page);
    const before = await barState(page);
    if (before.openerVisible) await page.focus('#channels-open');
    const focusedBefore = await page.evaluate(() => document.activeElement?.id === 'channels-open');
    await page.setViewportSize({ width: 435, height: 700 });
    await settle(page);
    const state = await barState(page);
    check(
      'Chromium: focus moves to Display settings when the opener enters closed settings',
      focusedBefore && !before.controlsOpen && before.opener.place === 'bottom' && state.opener.place === 'top' && !state.openerVisible && state.active === 'settings-toggle',
      JSON.stringify({ focusedBefore, before, state }),
    );
  } finally {
    await page.close();
  }
}

async function runOpenerFocusChecks(browser) {
  // 330 px at 200 percent text with 256 rows, settings open. Measuring and re-placing the button would drop
  // keyboard focus to the page body if the restore in placeChannelOpener were missing.
  const width = 330;
  const page = await newPage(browser, { width: 320, height: 700 });
  try {
    await openGenerated(page, 'rows-256.edf', constantEdf(Array.from({ length: 256 }, (_, i) => `EEG-L${String(i + 1).padStart(4, '0')}-RFX`), Array.from({ length: 256 }, (_, i) => i - 128)));
    await page.evaluate(() => { document.documentElement.style.fontSize = '32px'; });
    await settle(page);
    const controlsOpen = await page.evaluate(() => document.getElementById('controls').classList.contains('open'));
    if (!controlsOpen) {
      await page.click('#settings-toggle');
      await settle(page);
    }
    await page.setViewportSize({ width, height: 700 });
    await settle(page);
    await page.focus('#channels-open');
    const focusedBefore = await page.evaluate(() => document.activeElement?.id === 'channels-open');
    const before = await barState(page);
    // At 335 px the button moves from the bottom bar into the settings; without the restore this move drops focus.
    await page.setViewportSize({ width: 335, height: 700 });
    await settle(page);
    const moved = await barState(page);
    check(
      'Chromium: the opener focus check really moves the button into the settings',
      focusedBefore && before.opener.place === 'bottom' && before.openerInBottom && moved.opener.place === 'top' && moved.openerInControls,
      JSON.stringify({ width, focusedBefore, before, moved }),
    );
    await page.setViewportSize({ width, height: 700 });
    await settle(page);
    const state = await barState(page);
    check(
      'Chromium: opener focus survives layout at 330 px with large text and 256 rows',
      focusedBefore && state.active === 'channels-open',
      JSON.stringify({ width, focusedBefore, before: before.opener, active: state.active, opener: state.opener }),
    );
  } finally {
    await page.close();
  }
}

async function runLayoutChecks(browser) {
  for (const width of [1440, 1181, 760, 390, 320]) {
    const height = width <= 390 ? 700 : width === 760 ? 800 : 900;
    const page = await newPage(browser, { width, height });
    await openGenerated(page);
    for (const scale of [1, 1.5, 2]) {
      await page.evaluate((n) => { document.documentElement.style.fontSize = `${16 * n}px`; }, scale);
      await settle(page);
      const before = await sceneState(page);
      await setRows(page, [0], false);
      await closeSettingsIfOpenedForPicker(page);
      const hidden = await sceneState(page);
      await setRows(page, [0], true);
      await closeSettingsIfOpenedForPicker(page);
      // At 320 px with enlarged text even the base bottom bar needs two lines, so no single-line fit exists there;
      // the sweep answers the hard rule against the base build. Everywhere else the opener must fit without a new line.
      check(
        `Chromium: ${width} px at ${scale * 100} percent text keeps the trace field and bar height with rows hidden`,
        before.overflow <= 1 && hidden.overflow <= 1 && hidden.traceWidth >= before.traceWidth - 0.5 && hidden.traceHeight >= before.traceHeight - 0.5 && hidden.chartHeadHeight <= before.chartHeadHeight + 0.5 && ((width < 390 && scale > 1) || (before.opener.fits && hidden.opener.fits)) && Math.abs(hidden.opener.width - before.opener.width) <= 0.5 && (hidden.buttonBox.bottom <= hidden.traceBox.top + 0.5 || hidden.buttonBox.top >= hidden.traceBox.bottom - 0.5),
        JSON.stringify({ scale, before: { w: before.traceWidth, h: before.traceHeight, head: before.chartHeadHeight, overflow: before.overflow, opener: before.opener }, hidden: { w: hidden.traceWidth, h: hidden.traceHeight, head: hidden.chartHeadHeight, overflow: hidden.overflow, button: hidden.buttonBox, trace: hidden.traceBox, opener: hidden.opener } }),
      );
    }
    await page.close();
  }
}

async function runScreenshots(browser) {
  for (const width of [1440, 1181, 760, 390, 320]) {
    const height = width <= 390 ? 700 : width === 760 ? 800 : 900;
    for (const scheme of ['light', 'dark']) {
      const page = await newPage(browser, { width, height }, null, scheme);
      await openGenerated(page);
      const prefix = `${width}-${scheme}`;
      await page.screenshot({ path: join(out, `${prefix}-closed.png`), fullPage: false });
      await openPicker(page);
      await page.screenshot({ path: join(out, `${prefix}-open.png`), fullPage: false });
      await page.fill('#channels-filter', 'p3');
      await settle(page);
      await page.screenshot({ path: join(out, `${prefix}-filtered.png`), fullPage: false });
      await page.click('#channels-none');
      await settle(page);
      await closePicker(page);
      await page.hover('#channels-open');
      await settle(page);
      await page.screenshot({ path: join(out, `${prefix}-hidden-hovered.png`), fullPage: false });
      await page.close();
    }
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
      hidden.labels.join('|') === 'F3|P3|O1|Cz' && hidden.values.every((row, i) => valuesMatch(row, PHYSICAL[[1, 3, 4, 5][i]])) && hidden.button === '4 of 6 shown' && rowsAlign(hidden),
      JSON.stringify({ labels: hidden.labels, values: hidden.values, button: hidden.button }),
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
