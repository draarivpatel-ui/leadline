// End-to-end check of the A/B stretch power panel in the built app, using only a made-up recording.
// Writes review screenshots into .scratch/power or the directory passed as argv[2]. Run `npm run build` first.
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { preview } from 'vite';
import { chromium } from 'playwright-core';

const out = process.argv[2] ?? '.scratch/power';
mkdirSync(out, { recursive: true });
const PORT = 5187;
const ORIGIN = `http://localhost:${PORT}`;
const server = await preview({ preview: { port: PORT, strictPort: true }, logLevel: 'error' });
const browser = await chromium.launch({ channel: 'chrome', headless: true });
const results = [];
const check = (name, ok, detail = '') => {
  results.push({ name, ok });
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? `  (${detail})` : ''}`);
};

/** Made-up EDF writer for the power checks. Extra channels prove what the channel picker offers. */
function makeEdf(signals, records, ampForRecord) {
  const f = (v, w) => String(v).padEnd(w, ' ').slice(0, w);
  const fs = 256;
  const fixed =
    f(0, 8) + f('X X X X', 80) + f('X X', 80) + '01.01.20' + '00.00.00' + f(256 * (signals.length + 1), 8) + f('', 44) + f(records, 8) + f(1, 8) + f(signals.length, 4);
  const fields = (w, get) => signals.map((s) => f(get(s), w)).join('');
  const head = fixed +
    fields(16, (s) => s.label) + fields(80, () => '') + fields(8, (s) => s.unit) +
    fields(8, () => -32768) + fields(8, () => 32767) + fields(8, () => -32768) + fields(8, () => 32767) +
    fields(80, () => '') + fields(8, (s) => s.spr) + fields(32, () => '');
  const header = Buffer.from(head, 'latin1');
  if (header.length !== 256 * (signals.length + 1)) throw new Error(`bad power test header length ${header.length}`);
  const parts = [header];
  const recordBytes = 2 * signals.reduce((n, s) => n + s.spr, 0);
  for (let r = 0; r < records; r++) {
    const rec = Buffer.alloc(recordBytes);
    let off = 0;
    for (const s of signals) {
      for (let k = 0; k < s.spr; k++) {
        const amp = s.active ? ampForRecord(r) : 0;
        rec.writeInt16LE(Math.round(amp * Math.sin((2 * Math.PI * 10 * (r * fs + k)) / fs)), off + 2 * k);
      }
      off += 2 * s.spr;
    }
    parts.push(rec);
  }
  return Buffer.concat(parts);
}

function powerSignals() {
  const fs = 256;
  return [
    { label: 'EEG Cz', unit: 'uV', spr: fs, active: true },
    { label: 'EEG Pz', unit: 'uVolt', spr: fs, active: false },
    { label: 'Status', unit: '', spr: 1, active: false },
    { label: 'Trigger', unit: 'uV', spr: 1, active: false },
  ];
}

/** Twenty-four seconds of made-up EEG at 256 Hz: 20 uV alpha for 8 s, then 40 uV alpha. */
function alphaStepEdf() {
  return makeEdf(powerSignals(), 24, (r) => (r < 8 ? 20 : 40));
}

/** Twenty-four seconds with no signal power for 8 s, then 20 uV alpha. */
function flatStepEdf() {
  return makeEdf([{ label: 'EEG Cz', unit: 'uV', spr: 256, active: true }], 24, (r) => (r < 8 ? 0 : 20));
}

/** A made-up file with no EEG or EOG voltage channel. */
function statusOnlyEdf() {
  return makeEdf([
    { label: 'Status', unit: '', spr: 1, active: false },
    { label: 'Trigger', unit: 'uV', spr: 1, active: false },
  ], 24, () => 0);
}

/** A made-up file whose only EEG voltage channel is too slow for this comparison. */
function slowEegEdf() {
  return makeEdf([
    { label: 'EEG Cz', unit: 'uV', spr: 20, active: true },
    { label: 'Status', unit: '', spr: 1, active: false },
  ], 24, () => 20);
}

async function newPage(viewport, colorScheme = 'light') {
  const ctx = await browser.newContext({ viewport, deviceScaleFactor: 1, reducedMotion: 'reduce', colorScheme });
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

const edf = alphaStepEdf();
const flatEdf = flatStepEdf();
const statusEdf = statusOnlyEdf();
const slowEdf = slowEegEdf();
const ready = (page) => page.waitForFunction(() => window.__leadline?.ready, null, { timeout: 30000 });
const settle = async (page) => {
  await page.evaluate(() => window.__leadline.whenIdle());
  await page.waitForTimeout(150);
};

async function typeInto(page, selector, text) {
  await page.focus(selector);
  await page.keyboard.press('ControlOrMeta+A');
  await page.keyboard.type(text);
}

async function openAndCompare(page, buffer = edf, filtersOff = false) {
  await page.setInputFiles('#file-input', { name: 'made-up-alpha.edf', mimeType: 'application/octet-stream', buffer });
  await ready(page);
  if (filtersOff) await page.evaluate(() => window.__leadline.eeg.setSettings({ filters: { highpass: 0, lowpass: 0, notch: 0, order: 2, notchQ: 30 } }));
  if (await page.locator('#panel-open').isVisible()) {
    const pressed = await page.locator('#panel-open').getAttribute('aria-pressed');
    if (pressed !== 'true') await page.click('#panel-open');
  }
  await page.click('#tab-power');
  await page.evaluate(() => { window.__powerChannelOptions = [...document.querySelectorAll('#power-channels option')].map((o) => o.textContent); });
  await page.click('#power-run');
  await page.evaluate(() => { window.__powerPointerStatus = document.getElementById('power-status').textContent; });
  await typeInto(page, '#za-start', '8');
  await typeInto(page, '#za-end', '0');
  await page.focus('#power-run');
  await page.keyboard.press('Enter');
  await page.evaluate(() => {
    window.__powerInvalid = {
      status: document.getElementById('power-status').textContent,
      endInvalid: document.getElementById('za-end').getAttribute('aria-invalid') === 'true',
    };
  });
  await typeInto(page, '#za-start', '0');
  await typeInto(page, '#za-end', '8');
  await typeInto(page, '#zb-start', '8');
  await typeInto(page, '#zb-end', '16');
  await page.focus('#power-run');
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => window.__leadline.state.power !== null || /could not|Stopped/.test(document.getElementById('power-status').textContent), null, { timeout: 30000 });
}

function cleanPageCheck(name, page) {
  check(`${name}: no page errors`, page.errors.length === 0, page.errors.join(' | '));
  check(`${name}: no off-origin requests`, page.offOrigin.length === 0, page.offOrigin.join(' | '));
}

try {
  const page = await newPage({ width: 1280, height: 860 });
  await openAndCompare(page);
  const answer = await page.evaluate(() => {
    const p = window.__leadline.state.power;
    const z = p?.channels[0].zones;
    const alpha = (zone) => zone.bands.find((b) => b.key === 'alpha').absolute;
    return {
      has: !!p,
      rows: document.querySelectorAll('.power-table tbody tr').length,
      status: document.getElementById('power-status').textContent,
      a: z ? alpha(z[0]) : 0,
      b: z ? alpha(z[1]) : 0,
      method: document.querySelector('.power-method')?.textContent ?? '',
      quality: [...document.querySelectorAll('.power-note')].map((x) => x.textContent),
      roles: (() => {
        const table = document.querySelector('.power-table');
        return {
          table: table?.getAttribute('role'),
          groups: [...(table?.querySelectorAll('thead,tbody') ?? [])].map((el) => el.getAttribute('role')).join(),
          rows: [...(table?.querySelectorAll('tr') ?? [])].map((el) => el.getAttribute('role')).join(),
          headers: [...(table?.querySelectorAll('thead th') ?? [])].map((el) => el.getAttribute('role')).join(),
          rowHeaders: [...(table?.querySelectorAll('tbody th') ?? [])].map((el) => el.getAttribute('role')).join(),
          cells: [...(table?.querySelectorAll('tbody td') ?? [])].map((el) => el.getAttribute('role')).join(),
        };
      })(),
      zones: window.__leadline.state.powerZones,
      channelOptions: window.__powerChannelOptions,
    };
  });
  const db = 10 * Math.log10(answer.b / answer.a);
  check('keyboard-marked stretches give a four-band table and the alpha step is near 6 dB', answer.has && answer.rows === 4 && db > 5.4 && db < 6.6, `A ${answer.a}, B ${answer.b}, ${db} dB, ${answer.status}`);
  check('the panel names the exact method, settings, units and segment quality', /Welch segments/.test(answer.method) && /high-pass/.test(answer.method) && /share of 0\.5 to 30 Hz/.test(answer.method) && /partial segment at the end is left out, not zero padded/.test(answer.method) && answer.quality.some((x) => /complete segments averaged/.test(x)), `${answer.method} | ${answer.quality.join(' | ')}`);
  await page.evaluate(() => window.__leadline.goTo(5));
  await ready(page);
  const afterTurn = await page.evaluate(() => window.__leadline.state.powerZones);
  check('zone marks survive a page turn', !!afterTurn.a && !!afterTurn.b && afterTurn.a.start === 0 && afterTurn.b.start === 8, JSON.stringify(afterTurn));
  const pointerStatus = await page.evaluate(() => window.__powerPointerStatus || '');
  check('the compare button answers a pointer press before the stretches are marked', /Mark stretch A and stretch B/.test(pointerStatus), pointerStatus);
  const invalid = await page.evaluate(() => window.__powerInvalid);
  check('invalid stretch times are named and marked on the input', !!invalid && invalid.endInvalid && /start before its end/.test(invalid.status), JSON.stringify(invalid));
  check('only EEG and EOG voltage channels are offered, with written-out volt units counting as voltage', Array.isArray(answer.channelOptions) && answer.channelOptions.length === 2 && answer.channelOptions[0] === 'EEG Cz' && answer.channelOptions[1] === 'EEG Pz', JSON.stringify(answer.channelOptions));
  check(
    'the Power table keeps explicit table, group, row, header and cell roles',
    answer.roles.table === 'table' && answer.roles.groups === 'rowgroup,rowgroup' &&
      answer.roles.rows === 'row,row,row,row,row' && answer.roles.headers === 'columnheader,columnheader,columnheader,columnheader' &&
      answer.roles.rowHeaders === 'rowheader,rowheader,rowheader,rowheader' && answer.roles.cells.split(',').every((role) => role === 'cell') && answer.roles.cells.split(',').length === 12,
    JSON.stringify(answer.roles),
  );
  await page.evaluate(() => document.querySelector('.power-table')?.scrollIntoView({ block: 'center' }));
  await settle(page);
  await page.screenshot({ path: join(out, 'power-desktop-light.png') });
  await page.evaluate(() => {
    document.documentElement.style.fontSize = '32px';
  });
  await page.waitForTimeout(200);
  const zoomed = await page.evaluate(() => {
    const panel = document.getElementById('panel').getBoundingClientRect();
    const endInput = document.getElementById('zb-end');
    const end = endInput.getBoundingClientRect();
    const label = endInput.closest('label').getBoundingClientRect();
    const times = endInput.closest('.zone-times').getBoundingClientRect();
    const fieldset = endInput.closest('fieldset').getBoundingClientRect();
    const cs = getComputedStyle(endInput);
    return {
      overflow: document.documentElement.scrollWidth - window.innerWidth,
      inputInside: end.right <= panel.right + 1 && end.left >= panel.left - 1,
      endBox: [end.left, end.right],
      labelBox: [label.left, label.right],
      timesBox: [times.left, times.right],
      fieldsetBox: [fieldset.left, fieldset.right],
      inputCss: [cs.width, cs.minWidth, cs.display],
      panelBox: [panel.left, panel.right],
      panelScroll: document.getElementById('pane-power').scrollHeight > document.getElementById('pane-power').clientHeight,
      table: document.querySelector('.power-table')?.getBoundingClientRect().width ?? 0,
      channelHeight: document.getElementById('power-channels').getBoundingClientRect().height,
      controlSelectHeight: document.getElementById('sensitivity').getBoundingClientRect().height,
    };
  });
  check('200 percent text keeps inputs and the comparison inside scrollable boundaries', zoomed.inputInside && zoomed.table > 200 && zoomed.channelHeight > zoomed.controlSelectHeight * 1.5, JSON.stringify(zoomed));
  await page.screenshot({ path: join(out, 'power-desktop-text200.png') });
  cleanPageCheck('desktop power', page);
  await page.close();

  async function checkPowerColumns(width, height, expectedPanelWidth, shotName, fontSize = 32) {
    const narrow = await newPage({ width, height });
    await openAndCompare(narrow);
    const ordinary = await narrow.evaluate(() => ({
      display: getComputedStyle(document.querySelector('.power-table')).display,
      bandName: getComputedStyle(document.querySelector('.power-band-name')).display,
      minWidth: getComputedStyle(document.querySelector('.power-table')).minWidth,
    }));
    const cdp = await narrow.context().newCDPSession(narrow);
    await cdp.send('Page.setFontSizes', { fontSizes: { standard: fontSize, fixed: fontSize } });
    await narrow.waitForTimeout(150);
    await settle(narrow);
    await narrow.evaluate(() => document.querySelector('.power-table')?.scrollIntoView({ block: 'center' }));
    await settle(narrow);
    const power = await narrow.evaluate(() => {
      const table = document.querySelector('.power-table');
      const scroll = table?.closest('.power-scroll');
      const panel = document.getElementById('panel').getBoundingClientRect();
      const cells = [...(table?.querySelectorAll('tbody th, tbody td') ?? [])].map((el) => {
        const r = el.getBoundingClientRect();
        return {
          text: el.textContent,
          left: r.left,
          right: r.right,
          inside: r.left >= panel.left - 1 && r.right <= panel.right + 1,
          fits: el.scrollWidth <= el.clientWidth + 1,
          wrap: getComputedStyle(el).overflowWrap,
        };
      });
      const names = [...(table?.querySelectorAll('.power-band-name') ?? [])].map((el) => ({
        text: el.textContent,
        fits: el.scrollWidth <= el.clientWidth + 1,
        display: getComputedStyle(el).display,
      }));
      return {
        font: Number.parseFloat(getComputedStyle(document.documentElement).fontSize),
        rows: table?.querySelectorAll('tbody tr').length ?? 0,
        panelWidth: panel.width,
        tableWidth: table?.getBoundingClientRect().width ?? 0,
        scrollClientWidth: scroll?.clientWidth ?? 0,
        scrollWidth: scroll?.scrollWidth ?? 0,
        scrollOverflowX: scroll ? getComputedStyle(scroll).overflowX : '',
        cells,
        names,
        overflow: document.documentElement.scrollWidth - window.innerWidth,
      };
    });
    const percent = Math.round(fontSize / 16 * 100);
    check(
      `${width} px power result at ${percent} percent browser text keeps whole names and numbers inside the panel`,
      ordinary.display === 'table' && ordinary.bandName === 'inline' && ordinary.minWidth === '236px' &&
        power.font > fontSize - 2 && power.rows === 4 && Math.abs(power.panelWidth - expectedPanelWidth) <= 1 &&
        power.cells.length === 16 && power.cells.every((c) => c.inside && c.fits && c.wrap === 'normal') &&
        power.names.length === 4 && power.names.every((n) => n.fits && n.display === 'block') &&
        power.scrollWidth <= power.scrollClientWidth + 1 && power.scrollOverflowX === 'auto' && power.overflow <= 0,
      JSON.stringify({ ordinary, power }),
    );
    await narrow.screenshot({ path: join(out, shotName) });
    cleanPageCheck(`${width} power columns`, narrow);
    await narrow.close();
  }

  for (const fontSize of [24, 32]) {
    const percent = Math.round(fontSize / 16 * 100);
    await checkPowerColumns(1024, 768, 248, `power-1024-text${percent}.png`, fontSize);
    await checkPowerColumns(1440, 800, 280, `power-1440-text${percent}.png`, fontSize);
    await checkPowerColumns(1600, 900, 280, `power-1600-text${percent}.png`, fontSize);
  }
  await checkPowerColumns(390, 760, 390, 'power-phone-text200.png');

  const timesPage = await newPage({ width: 1280, height: 860 });
  await openAndCompare(timesPage);
  const times = () => timesPage.evaluate(() => ({
    values: ['za-start', 'za-end', 'zb-start', 'zb-end'].map((id) => document.getElementById(id).value),
    invalid: [...document.querySelectorAll('.zone-times input[aria-invalid="true"]')].map((x) => x.id),
    status: document.getElementById('power-status').textContent,
    result: window.__leadline.state.power !== null || window.__leadline.state.powerBusy || document.querySelector('.power-table') !== null,
    zones: window.__leadline.state.powerZones,
  }));
  const good = { 'za-start': '0', 'za-end': '8', 'zb-start': '8', 'zb-end': '16' };
  const refused = [];
  for (const [id, text] of [['za-start', '1:02:03'], ['za-end', '12:5'], ['zb-start', '8,5'], ['zb-end', '1 6'], ['zb-end', '0x10'], ['za-start', 'abc']]) {
    await typeInto(timesPage, `#${id}`, text);
    await timesPage.click('#power-run');
    const got = await times();
    const kept = got.values[Object.keys(good).indexOf(id)] === text;
    if (!kept || got.result || got.invalid.join() !== id || got.status !== 'Type each time in seconds, for example 90 or 12.5.') refused.push(`${id} ${text}: ${JSON.stringify(got)}`);
    await typeInto(timesPage, `#${id}`, good[id]);
  }
  check('a time that is not a number of seconds stays as typed and is refused in words', refused.length === 0, refused.join(' | '));
  await typeInto(timesPage, '#za-start', '2.5');
  await typeInto(timesPage, '#zb-end', '1.6e1');
  await timesPage.click('#power-run');
  await timesPage.waitForFunction(() => window.__leadline.state.power !== null, null, { timeout: 30000 });
  const decimals = await times();
  check('numbers with a decimal point or an exponent work', decimals.zones.a?.start === 2.5 && decimals.zones.b?.end === 16 && decimals.invalid.length === 0, JSON.stringify(decimals));
  const stepped = [];
  for (const [text, key, want] of [['8', 'ArrowUp', '8.1'], ['8', 'ArrowDown', '7.9'], ['8.05', 'ArrowUp', '8.1'], ['8.05', 'ArrowDown', '8'], ['24', 'ArrowUp', '24'], ['0', 'ArrowDown', '0'], ['0.2', 'ArrowUp', '0.3']]) {
    await typeInto(timesPage, '#zb-end', text);
    await timesPage.keyboard.press(key);
    const value = (await times()).values[3];
    if (value !== want) stepped.push(`${text} ${key} gave ${value}, not ${want}`);
  }
  check('the arrow keys step a time by a tenth of a second inside the recording', stepped.length === 0, stepped.join(' | '));
  cleanPageCheck('stretch times', timesPage);
  await timesPage.close();

  const flatPage = await newPage({ width: 1280, height: 860 });
  await openAndCompare(flatPage, flatEdf, true);
  const flatDb = await flatPage.evaluate(() => [...document.querySelectorAll('.power-db')].map((x) => x.textContent));
  check('a stretch with no power gives n/a instead of an infinite dB number', flatDb.length === 4 && flatDb.every((x) => !/∞/.test(x)) && flatDb[2] === 'n/a', JSON.stringify(flatDb));
  cleanPageCheck('flat power', flatPage);
  await flatPage.close();

  const emptyPage = await newPage({ width: 1280, height: 860 });
  await emptyPage.setInputFiles('#file-input', { name: 'made-up-status.edf', mimeType: 'application/octet-stream', buffer: statusEdf });
  await ready(emptyPage);
  if (await emptyPage.locator('#panel-open').isVisible()) {
    const pressed = await emptyPage.locator('#panel-open').getAttribute('aria-pressed');
    if (pressed !== 'true') await emptyPage.click('#panel-open');
  }
  await emptyPage.click('#tab-power');
  const emptyPicker = await emptyPage.evaluate(() => ({
    options: document.querySelectorAll('#power-channels option').length,
    text: document.getElementById('power-empty')?.textContent ?? '',
    hidden: document.getElementById('power-empty')?.hidden ?? true,
  }));
  check('a file with no EEG or EOG voltage channel says why the list is empty', emptyPicker.options === 0 && !emptyPicker.hidden && emptyPicker.text === 'This file has no EEG or EOG channel this comparison can use.', JSON.stringify(emptyPicker));
  cleanPageCheck('empty power picker', emptyPage);
  await emptyPage.close();

  const slowPage = await newPage({ width: 1280, height: 860 });
  await slowPage.setInputFiles('#file-input', { name: 'made-up-slow-eeg.edf', mimeType: 'application/octet-stream', buffer: slowEdf });
  await ready(slowPage);
  if (await slowPage.locator('#panel-open').isVisible()) {
    const pressed = await slowPage.locator('#panel-open').getAttribute('aria-pressed');
    if (pressed !== 'true') await slowPage.click('#panel-open');
  }
  await slowPage.click('#tab-power');
  const slowPicker = await slowPage.evaluate(() => ({
    options: document.querySelectorAll('#power-channels option').length,
    text: document.getElementById('power-empty')?.textContent ?? '',
    hidden: document.getElementById('power-empty')?.hidden ?? true,
  }));
  check('a too slow EEG voltage channel gets the same honest empty-list sentence', slowPicker.options === 0 && !slowPicker.hidden && slowPicker.text === 'This file has no EEG or EOG channel this comparison can use.', JSON.stringify(slowPicker));
  cleanPageCheck('slow power picker', slowPage);
  await slowPage.close();

  const dark = await newPage({ width: 1280, height: 860 }, 'dark');
  await openAndCompare(dark);
  await dark.evaluate(() => document.querySelector('.power-table')?.scrollIntoView({ block: 'center' }));
  await settle(dark);
  await dark.screenshot({ path: join(out, 'power-desktop-dark-preference.png') });
  cleanPageCheck('dark preference power', dark);
  await dark.close();

  const phone = await newPage({ width: 390, height: 760 });
  await openAndCompare(phone);
  await phone.evaluate(() => document.querySelector('.power-table')?.scrollIntoView({ block: 'center' }));
  await settle(phone);
  const mobile = await phone.evaluate(() => {
    const panel = document.getElementById('panel').getBoundingClientRect();
    const scroll = document.querySelector('.power-scroll');
    return { panelWidth: panel.width, overflow: document.documentElement.scrollWidth - window.innerWidth, tableMin: scroll ? getComputedStyle(scroll).overflowX : '', paneScrollable: document.getElementById('pane-power').scrollHeight > document.getElementById('pane-power').clientHeight };
  });
  check('phone width uses the bottom sheet without widening the page', mobile.overflow <= 1 && mobile.tableMin === 'auto', JSON.stringify(mobile));
  await phone.screenshot({ path: join(out, 'power-phone.png') });
  cleanPageCheck('phone power', phone);
  await phone.close();
} finally {
  await browser.close();
  await new Promise((r) => server.httpServer.close(r));
}
const failed = results.filter((r) => !r.ok).length;
console.log(`${results.length - failed} of ${results.length} checks passed`);
process.exit(failed ? 1 : 0);
