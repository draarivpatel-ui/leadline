// End-to-end check of the BUILT app (dist/) in the installed Google Chrome, headless.
// Opens both bundled samples, drives montage, filters, paging and the depth-profile navigator, measures pan
// timing, asserts zero off-origin requests and no page errors, and writes screenshots.
// Usage: node tests/browser/app-e2e.mjs [outDir]   (run `npx vite build` first)
import { mkdirSync, mkdtempSync, readFileSync, rmSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { preview } from 'vite';
import { chromium } from 'playwright-core';

const out = process.argv[2] ?? '.scratch/review';
mkdirSync(out, { recursive: true });
const PORT = 5184;
const ORIGIN = `http://localhost:${PORT}`;
const server = await preview({ preview: { port: PORT, strictPort: true }, logLevel: 'error' });
const browser = await chromium.launch({ channel: 'chrome', headless: true });
// Shared CI machines are slower and vary more than the computers people use.
const FRAME_LIMIT = process.env.CI ? 200 : 50;
const results = [];
const check = (name, ok, detail = '') => {
  results.push({ name, ok });
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? `  (${detail})` : ''}`);
};

async function newPage(viewport, scale = 1) {
  const ctx = await browser.newContext({ viewport, deviceScaleFactor: scale, reducedMotion: 'reduce' });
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

/** The header of a plain EDF recording with n equal channels and records of 1 s. */
function silent(n, rate, records, time = '22.00.00') {
  const f = (v, w) => String(v).padEnd(w, ' ');
  const all = (v, w) => f(v, w).repeat(n);
  return f(0, 8) + f('X', 80) + f('X', 80) + '01.01.20' + time + f(256 * (n + 1), 8) + f('', 44) + f(records, 8) + f(1, 8) + f(n, 4) +
    all('EEG Cz', 16) + all('', 80) + all('uV', 8) + all(-100, 8) + all(100, 8) + all(-32768, 8) + all(32767, 8) + all('', 80) + all(rate, 8) + all('', 32);
}

/** An EDF+ recording: one silent EEG channel, n annotations spread over it, and any extra ones as [onset, duration, text]. */
function manyAnnotations(n, extra = [], { seconds = 60, rate = 10, ppm = 0, talRate = 1500, recordDuration = 1 } = {}) {
  const f = (v, w) => String(v).padEnd(w, ' ');
  const per = n / seconds;
  const recordCount = Math.round(seconds / recordDuration);
  const spr = [rate, talRate];
  const two = (get, w) => [0, 1].map((i) => f(get(i), w)).join('');
  const head =
    f(0, 8) + f('X X X X', 80) + f('Startdate 01-JAN-2020 X X X', 80) + '01.01.2000.00.00' + f(768, 8) + f('EDF+C', 44) + f(recordCount, 8) + f(recordDuration, 8) + f(2, 4) +
    two((i) => ['EEG Cz', 'EDF Annotations'][i], 16) + two(() => '', 80) + two((i) => ['uV', ''][i], 8) + two(() => -100, 8) + two(() => 100, 8) +
    two(() => -32768, 8) + two(() => 32767, 8) + two(() => '', 80) + two((i) => spr[i], 8) + two(() => '', 32);
  const records = [Buffer.from(head, 'latin1')];
  for (let r = 0; r < recordCount; r++) {
    const base = r * recordDuration;
    const written = base * (1 + ppm / 1e6);
    let tal = `+${written.toFixed(6)}\x14\x14\0`;
    for (let k = 0; k < per; k++) tal += `+${(base + k / per).toFixed(3)}\x14event ${Math.round(r * recordDuration * per + k)}\x14\0`;
    if (r === 0) for (const [onset, duration, text] of extra) tal += `+${onset}${duration ? `\x15${duration}` : ''}\x14${text}\x14\0`;
    const record = Buffer.alloc(2 * (spr[0] + spr[1]));
    record.write(tal, 2 * spr[0], 'latin1');
    records.push(record);
  }
  return Buffer.concat(records);
}

/** A small BioSemi-style BDF: one zero EEG channel and a Status channel whose records are digital values. */
function bdfStatus(statusRecords, spr) {
  const f = (v, w) => String(v).padEnd(w, ' ').slice(0, w);
  const records = statusRecords.length;
  const ns = 2;
  const two = (get, w) => [0, 1].map((i) => f(get(i), w)).join('');
  const head =
    '\xffBIOSEMI' + f('X X X X', 80) + f('X X', 80) + '01.01.2000.00.00' + f(256 * (ns + 1), 8) + f('24BIT', 44) + f(records, 8) + f(1, 8) + f(ns, 4) +
    two((i) => ['EEG Cz', 'Status'][i], 16) + two(() => '', 80) + two((i) => ['uV', 'Boolean'][i], 8) +
    two((i) => [-100, -8388608][i], 8) + two((i) => [100, 8388607][i], 8) +
    two((i) => [-32768, -8388608][i], 8) + two((i) => [32767, 8388607][i], 8) +
    two(() => '', 80) + two(() => spr, 8) + two(() => '', 32);
  const header = Buffer.from(head, 'latin1');
  if (header.length !== 256 * (ns + 1)) throw new Error(`bad test BDF header length ${header.length}`);
  const parts = [header];
  for (const status of statusRecords) {
    const rec = Buffer.alloc(2 * spr * 3);
    for (let k = 0; k < spr; k++) {
      const v = status[k] ?? 0;
      const at = 3 * (spr + k);
      rec[at] = v & 0xff;
      rec[at + 1] = (v >> 8) & 0xff;
      rec[at + 2] = (v >> 16) & 0xff;
    }
    parts.push(rec);
  }
  return Buffer.concat(parts);
}

function fewTriggerBdf() {
  const high = 0x980000;
  const values = Array.from({ length: 240 }, (_, k) => {
    if (k >= 20 && k < 28) return high + 16;
    if (k >= 56 && k < 60) return high + 32;
    if (k >= 60 && k < 64) return high + 48;
    return high;
  });
  return bdfStatus(Array.from({ length: 30 }, (_, r) => values.slice(r * 8, (r + 1) * 8)), 8);
}

function denseTriggerBdf() {
  const high = 0x980000;
  const spr = 1000;
  return bdfStatus(Array.from({ length: 20 }, (_, r) => Array.from({ length: spr }, (_, k) => high + 1 + ((r * spr + k) % 2))), spr);
}

function cappedTriggerBdf() {
  const high = 0x980000;
  const spr = 1000;
  return bdfStatus(Array.from({ length: 101 }, (_, r) => Array.from({ length: spr }, (_, k) => high + 1 + ((r * spr + k) % 2))), spr);
}

const ready = (page) => page.waitForFunction(() => window.__leadline?.ready, null, { timeout: 60000 });
const scanDone = (page) => page.waitForFunction(() => window.__leadline.state.triggerScan !== 'reading', null, { timeout: 60000 });
const settle = (page) => page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));

try {
  // ---------- desktop ----------
  const page = await newPage({ width: 1440, height: 900 });
  await page.screenshot({ path: join(out, 'desktop-start.png') });
  const icon = await page.evaluate(async () => (await (await fetch('favicon.svg')).text()).length);
  check('favicon is served', icon > 100, `${icon} bytes`);
  const fontOk = await page.evaluate(() => document.fonts.check('600 22px Sounding'));
  check('Sounding display face loaded', fontOk);

  // Open with the keyboard, navigate in both directions, and return focus on Escape.
  await page.focus('#samples-btn');
  await page.keyboard.press('Enter');
  const sampleItems = page.locator('#samples-menu [role="menuitem"]');
  check('opening Samples focuses the first sample', await sampleItems.nth(0).evaluate((el) => el === document.activeElement));
  for (const [key, index] of [['ArrowDown', 1], ['ArrowDown', 0], ['ArrowUp', 1], ['ArrowUp', 0], ['End', 1], ['Home', 0]]) {
    await page.keyboard.press(key);
    check(`Samples ${key} focuses item ${index + 1}`, await sampleItems.nth(index).evaluate((el) => el === document.activeElement));
  }
  await page.keyboard.press('Escape');
  check('Samples Escape closes the menu and focuses its button', await page.evaluate(() =>
    document.querySelector('#samples-menu .menu-list').hidden &&
    document.getElementById('samples-btn').getAttribute('aria-expanded') === 'false' &&
    document.activeElement === document.getElementById('samples-btn')));
  await page.keyboard.press('Enter');
  await page.screenshot({ path: join(out, 'desktop-samples-menu.png') });
  // Hold the file read until its busy state has been observed, even on fast machines.
  await page.evaluate(() => {
    const api = window.__leadline;
    const open = api.eeg.open;
    const gate = new Promise((resolve) => { window.__releaseOpen = resolve; });
    window.__openHeld = false;
    api.eeg.open = async (...args) => {
      window.__openHeld = true;
      await gate;
      api.eeg.open = open;
      return open(...args);
    };
  });
  await page.click('.menu-list [data-sample="sleep"]');
  await page.waitForFunction(() => window.__openHeld);
  check('the page reports aria-busy=true while reading a file', await page.getAttribute('body', 'aria-busy') === 'true');
  await page.evaluate(() => window.__releaseOpen());
  await ready(page);
  check('the page is no longer busy after a file opens', [null, 'false'].includes(await page.getAttribute('body', 'aria-busy')));
  await page.waitForFunction(() => window.__leadline.state.spec !== null, null, { timeout: 60000 });
  await settle(page);
  const st = await page.evaluate(() => {
    const s = window.__leadline.state;
    return { duration: s.info.duration, channels: s.channels.length, epochs: s.hyp?.epochs.length ?? 0, spec: [s.spec.ntime, s.spec.nfreq] };
  });
  check('sleep sample opens with 7 channels and 154 stage epochs', st.channels === 7 && st.epochs === 154, JSON.stringify(st));
  await page.screenshot({ path: join(out, 'desktop-sleep-start.png') });
  const sleepRows = await page.evaluate(() => {
    const s = window.__leadline.state;
    const rows = [...document.querySelectorAll('#labels .row-label')];
    const temp = s.win.channels[5].data;
    let mean = 0;
    for (const v of temp) mean += v / temp.length;
    return {
      hp: document.getElementById('hp').value,
      lp: document.getElementById('lp').value,
      tags: rows.map((r) => r.querySelector('.tag').textContent),
      kinds: s.win.channels.map((c) => c.kind),
      temp: mean,
    };
  });
  check(
    'sleep night opens at 0.3 to 35 Hz; its 4 non-EEG rows are tagged raw and keep their values',
    sleepRows.hp === '0.3' && sleepRows.lp === '35' && sleepRows.tags.join() === ',,,raw,raw,raw,raw' && sleepRows.temp > 30 && sleepRows.temp < 45,
    JSON.stringify(sleepRows),
  );

  // Jump into the first deep sleep stretch through the depth profile (click), then look.
  const deep = await page.evaluate(() => {
    const s = window.__leadline.state;
    const e = s.hyp.epochs.find((x) => x.stage === 'N4' && x.onset > 0);
    return e ? e.onset + 60 : 0;
  });
  const box = await page.locator('#depth').boundingBox();
  await page.mouse.click(box.x + (deep / st.duration) * box.width, box.y + box.height / 2);
  await ready(page);
  await settle(page);
  const startAfterClick = await page.evaluate(() => window.__leadline.state.start);
  check('clicking the depth profile moves the view there', Math.abs(startAfterClick + 15 - deep) < st.duration / box.width * 3 + 1, `start ${startAfterClick.toFixed(1)}, wanted about ${(deep - 15).toFixed(1)}`);
  await page.mouse.move(box.x + 700, box.y - 300);
  await settle(page);
  await page.screenshot({ path: join(out, 'desktop.png') });
  await page.screenshot({ path: join(out, 'desktop-sleep-deep.png') });

  // Pan timing: 40 programmatic pans of 0.5 s each, time from request to the drawn frame.
  const pan = await page.evaluate(async () => {
    const api = window.__leadline;
    const times = [];
    api.goTo(0);
    await api.whenIdle();
    for (let i = 0; i < 40; i++) {
      const t0 = performance.now();
      api.goTo(api.state.start + 30);
      await api.whenIdle();
      times.push(performance.now() - t0);
    }
    times.sort((a, b) => a - b);
    return { median: times[20], p90: times[36], worst: times[39] };
  });
  check(`page to drawn frame under ${FRAME_LIMIT} ms median (7 ch, 30 s, filtered)`, pan.median < FRAME_LIMIT, `median ${pan.median.toFixed(1)} ms, p90 ${pan.p90.toFixed(1)}, worst ${pan.worst.toFixed(1)}`);

  // Keyboard paging.
  const before = await page.evaluate(() => window.__leadline.state.start);
  await page.locator('#traces-wrap').click({ position: { x: 300, y: 100 } });
  await page.keyboard.press('ArrowRight');
  await ready(page);
  const after = await page.evaluate(() => window.__leadline.state.start);
  check('ArrowRight pages one window forward', Math.abs(after - before - 30) < 1e-6 || after > before, `${before} -> ${after}`);

  // Fine scrolling is not snapped to epochs: Shift+ArrowRight and the wheel move by less than a page.
  const s0 = await page.evaluate(() => window.__leadline.state.start);
  await page.keyboard.press('Shift+ArrowRight');
  await ready(page);
  const s1 = await page.evaluate(() => window.__leadline.state.start);
  check('Shift+ArrowRight moves a fifth of a window', Math.abs(s1 - s0 - 6) < 1e-6, `${s0} -> ${s1}`);
  await page.mouse.move(700, 300);
  await page.mouse.wheel(0, 200);
  await ready(page);
  await page.waitForTimeout(100);
  await ready(page);
  const s2 = await page.evaluate(() => window.__leadline.state.start);
  check('the wheel scrolls the traces', s2 > s1, `${s1} -> ${s2}`);

  // Annotations panel and file facts.
  await page.click('#tab-file');
  await settle(page);
  const stageFact = await page.evaluate(() => {
    const dts = [...document.querySelectorAll('#facts dt')];
    const dt = dts.find((d) => d.textContent === 'Sleep stages');
    return dt ? dt.nextElementSibling.textContent : '';
  });
  // The sample has 154 marks. The one outside the recording is explicitly unscored (Sleep stage ?).
  check('sleep facts count scored epochs only', stageFact === '153 scored epochs, R&K stages', stageFact);
  await page.screenshot({ path: join(out, 'desktop-sleep-file-tab.png') });
  await page.click('#tab-ann');

  // ---------- motor imagery, bipolar, filters ----------
  await page.click('#samples-btn');
  await page.click('.menu-list [data-sample="motor"]');
  await page.waitForFunction(() => window.__leadline.state.info?.signals.length === 64 && window.__leadline.ready, null, { timeout: 60000 });
  await settle(page);
  // The selected duration survives a shorter recording without becoming an unsupported menu value.
  const windowView = () => page.evaluate(() => ({
    selected: document.getElementById('span').value,
    span: window.__leadline.state.span,
    drawn: window.__leadline.state.win.duration,
  }));
  const openWindowSample = async (sample) => {
    await page.click('#samples-btn');
    await page.click(`.menu-list [data-sample="${sample}"]`);
    await page.waitForFunction((count) => window.__leadline.state.info?.signals.length === count && window.__leadline.ready,
      sample === 'motor' ? 64 : 7, { timeout: 60000 });
  };
  await page.selectOption('#span', '300');
  await ready(page);
  let view = await windowView();
  check('5 min on Motor imagery keeps its choice and draws the full 125 seconds',
    view.selected === '300' && view.span === 125 && view.drawn === 125, JSON.stringify(view));
  await openWindowSample('sleep');
  view = await windowView();
  check('opening Sleep night restores the selected 5 min window',
    view.selected === '300' && view.span === 300 && view.drawn === 300, JSON.stringify(view));
  await openWindowSample('motor');
  view = await windowView();
  check('returning to Motor imagery clamps 5 min to the whole recording',
    view.selected === '300' && view.span === 125 && view.drawn === 125, JSON.stringify(view));
  for (const span of ['5', '10', '20', '30', '60', '120']) {
    await page.selectOption('#span', span);
    await ready(page);
    view = await windowView();
    check(`${span} s Window choice matches the drawn duration`,
      view.selected === span && view.span === Number(span) && view.drawn === Number(span), JSON.stringify(view));
  }
  // The position slider ends at the last start that navigation can reach.
  const sliderAt = async (span, key) => {
    await page.selectOption('#span', span);
    await ready(page);
    await page.focus('#depth');
    await page.keyboard.press(key);
    await ready(page);
    await settle(page);
    return page.getAttribute('#depth', 'aria-valuenow').then(async (now) => `${now} of ${await page.getAttribute('#depth', 'aria-valuemax')}`);
  };
  const slider = [];
  for (const [span, key] of [['30', 'End'], ['300', 'End'], ['30', 'Home'], ['30', 'End']]) slider.push(await sliderAt(span, key));
  check('the position slider ends at the last window', slider.join() === '95 of 95,0 of 0,0 of 95,95 of 95', slider.join());
  await page.keyboard.press('Home');
  await ready(page);
  await page.selectOption('#span', '120');
  await ready(page);
  await openWindowSample('sleep');
  view = await windowView();
  check('a supported 2 min choice persists on opening Sleep night',
    view.selected === '120' && view.span === 120 && view.drawn === 120, JSON.stringify(view));
  await openWindowSample('motor');
  await page.selectOption('#span', '30');
  await ready(page);
  const motorFilters = await page.evaluate(() => [document.getElementById('hp').value, document.getElementById('lp').value, document.querySelectorAll('#labels .row-label.unfiltered, #labels .row-label.part-filtered').length]);
  check('routine EEG opens at 1 to 70 Hz with no rows tagged', motorFilters.join() === '1,70,0', motorFilters.join());
  await page.selectOption('#montage', 'bipolar');
  await ready(page);
  await page.selectOption('#notch', '60');
  await ready(page);
  await page.waitForFunction(() => window.__leadline.state.spec !== null, null, { timeout: 60000 });
  await settle(page);
  const m = await page.evaluate(() => ({ n: window.__leadline.state.channels.length, first: window.__leadline.state.channels[0].label }));
  check('motor sample in double banana: 18 derivations, Fp1-F7 first', m.n === 18 && m.first === 'Fp1-F7', JSON.stringify(m));
  await page.mouse.move(800, 400);
  await settle(page);
  await page.screenshot({ path: join(out, 'desktop-motor-bipolar.png') });
  await page.selectOption('#montage', 'referential');
  await ready(page);
  await page.waitForFunction(() => window.__leadline.state.spec !== null, null, { timeout: 60000 });
  await settle(page);
  await page.screenshot({ path: join(out, 'desktop-motor-64.png') });
  await page.mouse.move(700, 880);
  await settle(page);
  await page.screenshot({ path: join(out, 'desktop-motor-64-rest.png') });
  const pan64 = await page.evaluate(async () => {
    const api = window.__leadline;
    const times = [];
    api.goTo(0);
    for (let i = 0; i < 30; i++) {
      const t0 = performance.now();
      api.goTo(api.state.start + 1);
      await api.whenIdle();
      times.push(performance.now() - t0);
    }
    times.sort((a, b) => a - b);
    return { median: times[15], worst: times[29] };
  });
  check(`pan to drawn frame, 64 channels with notch, under ${FRAME_LIMIT} ms median`, pan64.median < FRAME_LIMIT, `median ${pan64.median.toFixed(1)} ms, worst ${pan64.worst.toFixed(1)}`);

  // A window asked for before a montage change must not take the rescale meant for the new montage. The reply
  // to the pan is held back 400 ms (a slow disk read), so it lands after the switch has started.
  const race = await page.evaluate(async () => {
    const api = window.__leadline;
    const sel = document.getElementById('montage');
    const orig = api.eeg.readWindow;
    const runs = [];
    try {
      for (const [to, n] of [['bipolar', 18], ['referential', 64], ['bipolar', 18], ['referential', 64]]) {
        let held = false;
        api.eeg.readWindow = async (...a) => {
          const r = await orig(...a);
          if (!held) {
            held = true;
            await new Promise((ok) => setTimeout(ok, 400));
          }
          return r;
        };
        api.goTo(api.state.start > 60 ? 10 : api.state.start + 7);
        await new Promise((ok) => setTimeout(ok, 0));
        sel.value = to;
        sel.dispatchEvent(new Event('change'));
        const t0 = performance.now();
        while (!(api.ready && api.state.channels.length === n && api.state.win.channels.length === n) && performance.now() - t0 < 10000) await new Promise((ok) => setTimeout(ok, 20));
        await new Promise((ok) => setTimeout(ok, 500));
        await api.whenIdle();
        runs.push([n, api.state.channels.length, api.state.win.channels.length, api.state.scales.length, api.state.rescale]);
      }
    } finally {
      api.eeg.readWindow = orig;
    }
    return runs;
  });
  check('a slow window reply during a montage switch is dropped; rows rescale to the new list', race.every(([n, a, b, c, r]) => a === n && b === n && c === n && r === false), JSON.stringify(race));

  await page.setViewportSize({ width: 1440, height: 500 });
  await settle(page);
  await page.selectOption('#montage', 'referential');
  await ready(page);
  await page.evaluate(() => {
    const wrap = document.getElementById('traces-wrap');
    wrap.scrollTop = Math.min(420, wrap.scrollHeight - wrap.clientHeight);
    wrap.dispatchEvent(new Event('scroll'));
  });
  const beforeSwitch = await page.evaluate(() => document.getElementById('traces-wrap').scrollTop);
  await page.selectOption('#montage', 'bipolar');
  await ready(page);
  const afterSwitch = await page.evaluate(() => document.getElementById('traces-wrap').scrollTop);
  check('a montage change starts its new channel list at the top', beforeSwitch > 0 && afterSwitch === 0, `${beforeSwitch} -> ${afterSwitch}`);
  await page.selectOption('#montage', 'referential');
  await ready(page);
  await page.setViewportSize({ width: 1440, height: 900 });
  await settle(page);

  // A broken file shows a clear message and stays on the start screen.
  await page.setInputFiles('#file-input', { name: 'broken.edf', mimeType: 'application/octet-stream', buffer: Buffer.alloc(120) });
  await page.waitForFunction(() => /could not be opened/.test(document.getElementById('busy').textContent), null, { timeout: 20000 });
  check('the page is no longer busy after a file fails to open', [null, 'false'].includes(await page.getAttribute('body', 'aria-busy')));
  const errText = await page.textContent('#busy');
  const stillOpen = await page.evaluate(() => window.__leadline.state.channels.length);
  check('a broken file explains itself and keeps the open recording', /256-byte/.test(errText) && /Choose another/.test(errText) && stillOpen === 64, errText.trim());
  await page.screenshot({ path: join(out, 'desktop-error.png') });

  // A truncated file opened over a recording: the offer stays as a toast until pressed.
  const motorBytes = readFileSync('public/samples/S001R03.edf');
  const mixedUnits = Buffer.from(motorBytes);
  const signalCount = Number(mixedUnits.toString('ascii', 252, 256));
  const unitsOffset = 256 + 96 * signalCount;
  mixedUnits.write('uV'.padEnd(8), unitsOffset, 'latin1');
  mixedUnits.write('\u00b5V'.padEnd(8), unitsOffset + 8, 'latin1');
  // Give the second row a different amplitude so equal scales depend on actually grouping the units.
  mixedUnits.write('-1000000', unitsOffset + 8 * signalCount + 8, 'latin1');
  mixedUnits.write('1000000 ', unitsOffset + 16 * signalCount + 8, 'latin1');
  const scalePage = await newPage({ width: 1440, height: 900 });
  await scalePage.setInputFiles('#file-input', { name: 'mixed-units.edf', mimeType: 'application/octet-stream', buffer: mixedUnits });
  await ready(scalePage);
  await settle(scalePage);
  const [scales, labels] = await scalePage.evaluate(() => {
    const rows = [...document.querySelectorAll('#labels .row-label')].slice(0, 2);
    return [window.__leadline.state.scales.slice(0, 2), rows.map((row) => row.querySelector('.val').textContent)];
  });
  check('neighboring microvolt spellings share a scale and label',
    scales.length === 2 && scales[0] === scales[1] && Boolean(labels[0]) && labels[1] === '',
    `${scales.join(', ')} | ${labels.join(', ')}`);
  await scalePage.close();

  // A provisional scale is refitted on the page that first shows signal, and the row label shows the new value.
  const flatThenSignal = () => {
    const f = (v, w) => String(v).padEnd(w, ' ');
    const ns = 2;
    const spr = 64;
    const records = 60;
    const two = (get, w) => [0, 1].map((i) => f(get(i), w)).join('');
    const head =
      f(0, 8) + f('X X X X', 80) + f('X X', 80) + '01.01.2000.00.00' + f(256 * (ns + 1), 8) + f('', 44) + f(records, 8) + f(1, 8) + f(ns, 4) +
      two((i) => ['EEG C3', 'EEG C4'][i], 16) + two(() => '', 80) + two(() => 'uV', 8) + two(() => -100, 8) + two(() => 100, 8) +
      two(() => -32768, 8) + two(() => 32767, 8) + two(() => '', 80) + two(() => spr, 8) + two(() => '', 32);
    const parts = [Buffer.from(head, 'latin1')];
    for (let r = 0; r < records; r++) {
      const rec = Buffer.alloc(2 * spr * ns);
      for (let i = 0; i < ns; i++)
        for (let k = 0; k < spr; k++) {
          const v = r < 30 ? 0 : Math.round(16384 * Math.sin((2 * Math.PI * 8 * (r * spr + k)) / spr));
          rec.writeInt16LE(v, 2 * (i * spr + k));
        }
      parts.push(rec);
    }
    return Buffer.concat(parts);
  };
  const refitPage = await newPage({ width: 1440, height: 900 });
  await refitPage.setInputFiles('#file-input', { name: 'flat-then-signal.edf', mimeType: 'application/octet-stream', buffer: flatThenSignal() });
  await ready(refitPage);
  await settle(refitPage);
  const readScale = () =>
    refitPage.evaluate(() => {
      const row = document.querySelector('#labels .row-label');
      return { scale: window.__leadline.state.scales[0], text: row ? row.querySelector('.scale').textContent : '' };
    });
  const beforeRefit = await readScale();
  await refitPage.evaluate(() => window.__leadline.goTo(30));
  await refitPage.waitForFunction(() => window.__leadline.state.start === 30 && window.__leadline.ready, null, { timeout: 20000 });
  await settle(refitPage);
  const afterRefit = await readScale();
  check(
    'a provisional scale is refitted on the first page with signal and the label shows the new value',
    afterRefit.scale >= 50 && beforeRefit.scale < afterRefit.scale && afterRefit.text.includes(String(afterRefit.scale)) && beforeRefit.text !== afterRefit.text,
    `${JSON.stringify(beforeRefit)} -> ${JSON.stringify(afterRefit)}`,
  );
  await refitPage.close();
  // A long but very slow recording can have too few samples for even one spectrogram segment. Paging still works,
  // so the empty strip has to keep saying why.
  const sparseEdf = () => {
    const f = (v, w) => String(v).padEnd(w, ' ');
    const records = 5;
    const head =
      f(0, 8) + f('X X X X', 80) + f('X X', 80) + '01.01.2000.00.00' + f(512, 8) + f('', 44) + f(records, 8) + f(100, 8) + f(1, 4) +
      f('Temp', 16) + f('', 80) + f('uV', 8) + f(-100, 8) + f(100, 8) + f(-32768, 8) + f(32767, 8) + f('', 80) + f(1, 8) + f('', 32);
    const parts = [Buffer.from(head, 'latin1')];
    for (let r = 0; r < records; r++) {
      const rec = Buffer.alloc(2);
      rec.writeInt16LE(r * 1000);
      parts.push(rec);
    }
    return Buffer.concat(parts);
  };
  const sparse = await newPage({ width: 1440, height: 900 });
  await sparse.setInputFiles('#file-input', { name: 'five-samples.edf', mimeType: 'application/octet-stream', buffer: sparseEdf() });
  await ready(sparse);
  await sparse.waitForFunction(
    () => window.__leadline.state.spec !== null || Boolean(document.getElementById('spec-empty') && !document.getElementById('spec-empty').hidden),
    null,
    { timeout: 20000 },
  );
  await sparse.evaluate(() => window.__leadline.goTo(300));
  await sparse.waitForFunction(() => window.__leadline.state.start === 300 && window.__leadline.ready, null, { timeout: 20000 });
  await settle(sparse);
  const sparseNote = await sparse.evaluate(() => {
    const el = document.getElementById('spec-empty');
    return el && !el.hidden ? el.textContent.trim() : '';
  });
  const sparsePlace = await sparse.evaluate(() => {
    const canvas = document.getElementById('spec').getBoundingClientRect();
    const note = document.getElementById('spec-empty')?.getBoundingClientRect();
    if (!note) return { inside: false, width: canvas.width, height: canvas.height };
    const x = (note.left + note.right) / 2;
    const y = (note.top + note.bottom) / 2;
    return { inside: x >= canvas.left && x <= canvas.right && y >= canvas.top && y <= canvas.bottom, width: canvas.width, height: canvas.height };
  });
  check(
    'a spectrogram with too few samples to compute says so after another page is drawn',
    sparseNote === 'The spectrogram could not be computed.' && sparsePlace.inside && sparsePlace.width > 100 && sparsePlace.height > 20,
    `${sparseNote || 'nothing is said'} ${JSON.stringify(sparsePlace)}`,
  );
  await sparse.screenshot({ path: join(out, 'desktop-spectrogram-empty.png') });
  check('sparse page: no page errors', sparse.errors.length === 0, sparse.errors.join(' | '));
  await sparse.close();
  const cut = Buffer.from(motorBytes.subarray(0, Math.floor(motorBytes.length * 0.6)));
  await page.setInputFiles('#file-input', { name: 'cut-short.edf', mimeType: 'application/octet-stream', buffer: cut });
  await page.waitForFunction(() => /ends early/.test(document.getElementById('busy').textContent), null, { timeout: 20000 });
  await page.waitForTimeout(5500); // longer than a plain toast lives
  const toastStays = await page.evaluate(() => !document.getElementById('busy').hidden && document.querySelectorAll('#busy button').length === 2);
  await page.screenshot({ path: join(out, 'desktop-truncated-toast.png') });
  await page.click('#busy button >> nth=0');
  await page.waitForFunction(() => window.__leadline.state.info?.recordCount === 74 && window.__leadline.ready, null, { timeout: 60000 });
  check('a truncated file over an open recording: the offer stays, and opens 74 records', toastStays, `toast stayed ${toastStays}`);

  // The file changes on the disk while it is open. Larger than what the page keeps in memory (64 MB), all zeros.
  const changing = await newPage({ width: 1280, height: 800 });
  const night = join(mkdtempSync(join(tmpdir(), 'leadline-')), 'night.edf');
  writeFileSync(night, silent(20, 1024, 2400));
  truncateSync(night, 256 * 21 + 20 * 2048 * 2400);
  await changing.setInputFiles('#file-input', night);
  await ready(changing);
  await changing.waitForTimeout(1100); // file times can count in whole seconds
  writeFileSync(night, silent(20, 1024, 2400, '08.00.00'), { flag: 'r+' });
  await changing.locator('#spec-channel').selectOption({ index: 1 });
  await changing.evaluate(() => window.__leadline.goTo(1800));
  await changing.waitForFunction(() => !document.getElementById('busy').hidden && window.__leadline.state.win === null, null, { timeout: 20000 });
  await changing.waitForTimeout(5500); // longer than a plain toast lives
  const why = await changing.evaluate(() => { const b = document.getElementById('busy'); return b.hidden ? '' : b.textContent; });
  check('a file that changed on the disk: the empty chart keeps saying why, and offers to open it', /night\.edf.*changed, moved or deleted.*Open it again.*OpenDismiss$/.test(why), why);
  // The first page is still in memory, so it can be drawn. The message would be wrong over it.
  await changing.evaluate(() => window.__leadline.goTo(0));
  await changing.waitForFunction(() => window.__leadline.state.win?.start === 0, null, { timeout: 20000 });
  const cleared = await changing.evaluate(() => document.getElementById('busy').hidden);
  const specShown = await changing
    .waitForFunction(() => Boolean(document.getElementById('spec-empty') && !document.getElementById('spec-empty').hidden), null, { timeout: 10000 })
    .then(() => true, () => false);
  const specWord = await changing.evaluate(() => document.getElementById('spec-empty')?.textContent || '');
  check('an unreadable spectrogram still says so after another page is drawn', specShown && specWord === 'The spectrogram could not be computed.', `${specShown} ${specWord}`);
  await settle(changing);
  await changing.screenshot({ path: join(out, 'desktop-spectrogram-unreadable.png') });
  await changing.evaluate(() => window.__leadline.goTo(1800));
  const returned = await changing.waitForFunction(() => !document.getElementById('busy').hidden && window.__leadline.state.win === null, null, { timeout: 20000 }).then(() => true, () => false);
  check('the message goes when a page can be drawn, and comes back with an empty chart', cleared && returned, `hidden ${cleared}, back ${returned}`);
  const chooser = changing.waitForEvent('filechooser', { timeout: 5000 }).catch(() => null);
  await changing.locator('#busy button').first().click({ timeout: 5000 }).catch(() => {});
  await (await chooser)?.setFiles(night);
  const again = await changing.waitForFunction(() => window.__leadline.state.info.start.endsWith('08:00:00') && window.__leadline.ready, null, { timeout: 20000 }).then(() => true, () => false);
  check('Open in that message opens the file as it is now', again);
  await changing.close();
  rmSync(dirname(night), { recursive: true });

  // A hypnogram opened alone, on a fresh page, is refused with a way forward.
  const lone = await newPage({ width: 1024, height: 700 });
  await lone.setInputFiles('#file-input', 'public/samples/SC4001EC-Hypnogram.edf');
  await lone.waitForFunction(() => /only annotations/.test(document.getElementById('start-error').textContent), null, { timeout: 20000 });
  check('an annotation-only file alone asks for its recording', true);
  await lone.setInputFiles('#file-input', { name: 'broken.edf', mimeType: 'application/octet-stream', buffer: Buffer.alloc(120) });
  await lone.waitForFunction(() => /256-byte/.test(document.getElementById('start-error').textContent), null, { timeout: 20000 });
  await lone.screenshot({ path: join(out, 'desktop-start-error.png') });
  check('a broken file on the start screen explains itself', true);
  // The same file opened while its recording is shown is added to it.
  await lone.click('.start-samples [data-sample="motor"]');
  await ready(lone);
  const n0 = await lone.evaluate(() => window.__leadline.state.annotations.length);
  await lone.setInputFiles('#file-input', 'public/samples/SC4001EC-Hypnogram.edf');
  await lone.waitForFunction((n) => window.__leadline.state.annotations.length > n, n0, { timeout: 20000 });
  check('an annotation file opened over a recording is added to it', true);
  // A recording opened alone, then its hypnogram added: the depth profile appears in a full-height row.
  // Opened over the 64-row motor run, with a pan right after the worker has the new file but before the page has
  // set it up: that window (7 rows of the new file) must not be drawn under the old 64 rows.
  await lone.evaluate(() => {
    const api = window.__leadline;
    const orig = api.eeg.open;
    window.__gap = null;
    api.eeg.open = async (...a) => {
      const info = await orig(...a);
      api.eeg.open = orig;
      api.goTo(api.state.start + 1);
      await new Promise((ok) => setTimeout(ok, 400));
      window.__gap = { rows: api.state.channels.length, drawn: api.state.win?.channels.length };
      return info;
    };
  });
  await lone.setInputFiles('#file-input', 'public/samples/SC4001E0-PSG-sleep-excerpt.edf');
  await lone.waitForFunction(() => window.__leadline.state.info?.duration === 24600 && window.__leadline.ready, null, { timeout: 60000 });
  const gap = await lone.evaluate(() => ({ ...window.__gap, after: [window.__leadline.state.channels.length, window.__leadline.state.win.channels.length] }));
  check('a window asked for while a new file opens is not drawn on the old one', gap.rows === 64 && gap.drawn === 64 && gap.after.join() === '7,7', JSON.stringify(gap));
  const laneBefore = await lone.evaluate(() => document.getElementById('chart').classList.contains('no-stages'));
  await lone.setInputFiles('#file-input', 'public/samples/SC4001EC-Hypnogram.edf');
  await lone.waitForFunction(() => window.__leadline.state.hyp !== null, null, { timeout: 20000 });
  await settle(lone);
  const added = await lone.evaluate(() => ({ lane: document.getElementById('chart').classList.contains('no-stages'), h: document.getElementById('depth').clientHeight }));
  check('adding a hypnogram later turns the lane into the depth profile', laneBefore && !added.lane && added.h > 60, JSON.stringify(added));
  await lone.screenshot({ path: join(out, 'desktop-hypnogram-added.png') });
  // Adding annotations changes no filter, so panning afterwards must not repeat the skipped-filter notice.
  await lone.evaluate(async () => {
    const api = window.__leadline;
    api.goTo(api.state.start + 30);
    await api.whenIdle();
    await new Promise((ok) => setTimeout(ok, 100));
  });
  const afterAdd = await lone.evaluate(() => { const b = document.getElementById('busy'); return b.hidden ? '' : b.textContent; });
  check('a pan after adding annotations repeats no skipped-filter notice', !/not EEG|not applied/.test(afterAdd), afterAdd.trim());
  // A filter the night's rates cannot carry is announced once.
  // At this width the controls fold behind the settings button.
  if (!(await lone.isVisible('#notch'))) await lone.click('#settings-toggle');
  await lone.selectOption('#notch', '60');
  await lone.waitForFunction(() => /Notch 60 Hz/.test(document.getElementById('busy').textContent), null, { timeout: 20000 });
  const skipToast = await lone.textContent('#busy');
  const partTags = await lone.evaluate(() => [...document.querySelectorAll('#labels .row-label .tag')].map((t) => t.textContent).join());
  check('a skipped filter is announced and its rows are tagged', /Notch 60 Hz is not applied to 3 rows/.test(skipToast) && /4 rows are not EEG/.test(skipToast) && partTags === 'part,part,part,raw,raw,raw,raw', `${skipToast.trim()} | ${partTags}`);
  await lone.screenshot({ path: join(out, 'desktop-skipped-filter.png') });

  // A recording cut short (crash, full disk) is offered as its complete records.
  const trunc = await newPage({ width: 1024, height: 700 });
  await trunc.setInputFiles('#file-input', { name: 'cut-short.edf', mimeType: 'application/octet-stream', buffer: Buffer.from(cut) });
  await trunc.waitForFunction(() => /ends early/.test(document.getElementById('start-error').textContent), null, { timeout: 20000 });
  const offer = await trunc.textContent('#start-error button');
  await trunc.screenshot({ path: join(out, 'desktop-truncated-offer.png') });
  await trunc.click('#start-error button');
  await ready(trunc);
  const truncInfo = await trunc.evaluate(() => ({ records: window.__leadline.state.info.recordCount, warn: window.__leadline.state.info.warnings.join(' '), notes: document.getElementById('notes').textContent }));
  check('a truncated file opens its complete records on request', /Open the \d+ complete records/.test(offer) && truncInfo.records > 50 && truncInfo.records < 125 && /truncated/.test(truncInfo.notes), `${offer} | ${JSON.stringify(truncInfo)}`);
  check('truncated page: no page errors', trunc.errors.length === 0, trunc.errors.join(' | '));
  await trunc.close();

  // 6000 annotations: the list shows 5000 at a time, and paging leaves the traces where they are.
  const many = await newPage({ width: 1024, height: 700 });
  await many.setInputFiles('#file-input', { name: 'many-events.edf', mimeType: 'application/octet-stream', buffer: manyAnnotations(6000) });
  await ready(many);
  const manyList = () => many.evaluate(() => {
    const rows = [...document.querySelectorAll('#ann-list button')];
    const name = (b) => b?.querySelector('.text').firstChild.data;
    return [rows.length, name(rows[0]), name(rows.at(-1)), document.getElementById('ann-range').textContent,
      document.getElementById('ann-prev').disabled, document.getElementById('ann-next').disabled,
      document.getElementById('ann-pager').hidden, window.__leadline.state.start, document.activeElement.id].join();
  });
  const firstPage = await manyList();
  check('a long annotation list starts at its first 5000 marks', firstPage.startsWith('5000,event 0,event 4999,1 to 5000 of 6000,true,false,false,0'), firstPage);
  await many.click('#ann-next');
  const secondPage = await manyList();
  check('Next shows the rest without moving the traces', secondPage === '1000,event 5000,event 5999,5001 to 6000 of 6000,false,true,false,0,ann-prev', secondPage);
  await many.click('#ann-list li:last-child button');
  await ready(many);
  await settle(many);
  const lastMark = await many.evaluate(() => ({ start: window.__leadline.state.start, current: document.querySelector('#ann-list li:last-child button').getAttribute('aria-current') }));
  check('the last mark can be clicked and becomes current', lastMark.start > 0 && lastMark.current === 'true', JSON.stringify(lastMark));
  await many.click('#ann-prev');
  const backAgain = await manyList();
  check('Previous returns to the first mark without moving the traces', backAgain === `5000,event 0,event 4999,1 to 5000 of 6000,true,false,false,${lastMark.start},ann-next`, backAgain);
  await many.click('#ann-next');
  await many.setInputFiles('#file-input', { name: 'few-events.edf', mimeType: 'application/octet-stream', buffer: manyAnnotations(60) });
  await many.waitForFunction(() => document.getElementById('ann-count').textContent === '60', null, { timeout: 20000 });
  const small = await manyList();
  check('a shorter list has no page buttons and starts at its first mark', small.startsWith('60,event 0,event 59,') && small.split(',')[6] === 'true' && !(await many.isVisible('#ann-pager')), small);
  await many.close();

  // At 3 ppm a mark written at 60 s lands just before 60 s on the signal clock.
  for (const ppm of [3, 1000]) {
    const clock = await newPage({ width: 1440, height: 900 });
    const buffer = manyAnnotations(0, [[60, 30, 'Clock check']], { seconds: 120, rate: 256, ppm });
    await clock.setInputFiles('#file-input', { name: 'clock.edf', mimeType: 'application/octet-stream', buffer });
    await ready(clock);
    await clock.click('#tab-ann');
    await clock.click('#ann-list button');
    await ready(clock);
    await settle(clock);
    const result = await clock.evaluate(() => {
      const api = window.__leadline;
      const b = document.querySelector('#ann-list button');
      const mark = api.state.annotations[0];
      return {
        label: b.querySelector('time').textContent, duration: b.querySelector('.dur').textContent,
        onset: Number(b.dataset.onset), span: Number(b.dataset.duration), current: b.getAttribute('aria-current'),
        drawn: mark.onset, length: mark.duration, target: api.state.win.start + api.state.win.duration * 0.1,
        notes: document.getElementById('notes').textContent, facts: api.makeFigure().figureFacts,
      };
    });
    check(`${ppm} ppm: the mark list shows the written clock and duration`,
      result.label === '00:01:00' && result.duration === '30 s', JSON.stringify(result));
    check(`${ppm} ppm: the jump and highlight follow the mark on the signal`,
      result.drawn < 60 && result.onset === result.drawn && result.span === result.length &&
      Math.abs(result.target - result.drawn) < 1e-9 && result.current === 'true');
    check(`${ppm} ppm: only a drift warning adds a clock fact to the picture`,
      ppm === 3 ? !result.facts.includes('Clock') && !result.notes.includes('drift')
        : result.notes.includes('119 ms') && /Clock [^·]*119 ms/.test(result.facts), result.facts);
    await clock.close();
  }

  // Page turns use the written 30 s grid, carried to the signal clock independently of the stages.
  const writtenClock = ({ seconds, ppm = 0, rate = 10, recordDuration = 1 }) => {
    const count = Math.round(seconds / recordDuration);
    const onsets = Array.from({ length: count }, (_, r) => Number((r * recordDuration * (1 + ppm / 1e6)).toFixed(6)));
    const samplePeriod = recordDuration / rate;
    const recordAt = (t) => {
      if (t <= onsets[0]) return 0;
      let lo = 0;
      let hi = onsets.length - 1;
      while (lo < hi) {
        const mid = (lo + hi + 1) >> 1;
        if (onsets[mid] <= t) lo = mid;
        else hi = mid - 1;
      }
      return lo;
    };
    const signalTime = (t) => {
      const r = recordAt(t);
      const start = r * recordDuration;
      const written = onsets[r];
      const rounding = 2 * Number.EPSILON * Math.abs(t);
      if (t - written <= rounding && t >= written) return start;
      const last = written + recordDuration - samplePeriod;
      if (r + 1 < count && t > last) {
        const next = onsets[r + 1];
        if (next - t <= rounding) return (r + 1) * recordDuration;
        if (next !== written + recordDuration) return start + recordDuration - samplePeriod * ((next - t) / (next - last));
      }
      return t + (start - written);
    };
    const writtenEnd = onsets[onsets.length - 1] + recordDuration;
    let moved = false;
    for (const onset of onsets) {
      if (Math.abs(signalTime(onset) - onset) > 1e-6) {
        moved = true;
        break;
      }
    }
    if (!moved) moved = Math.abs(signalTime(writtenEnd) - writtenEnd) > 1e-6;
    let pagePoints = null;
    if (moved) {
      pagePoints = [];
      const lastK = Math.floor(writtenEnd / 30) + 1;
      for (let k = 0; k <= lastK; k++) pagePoints.push(signalTime(k * 30));
    }
    const nearest = (points, t) => {
      let best = points[0];
      for (const point of points) {
        if (Math.abs(point - t) < Math.abs(best - t)) best = point;
        else if (Math.abs(point - t) === Math.abs(best - t) && point > best) best = point;
      }
      return best;
    };
    const snap = (t, span, grid) => {
      if (!grid || span % 30 !== 0) return t;
      return pagePoints ? nearest(pagePoints, t) : Math.round(t / 30) * 30;
    };
    const clamp = (t, span) => Math.max(0, Math.min(seconds - span, t));
    const turn = (start, dir, span, grid) => clamp(snap(start + dir * span, span, grid), span);
    return { onsets, signalTime, pagePoints, snap, clamp, turn };
  };

  const stageRows = (first, step, end, duration = step) => {
    const rows = [];
    for (let onset = first; onset < end; onset += step) rows.push([onset, duration, `Sleep stage ${rows.length % 2 ? 'N2' : 'W'}`]);
    return rows;
  };

  const driveWrittenPaging = async (paging, seconds, spans, label, clock, grid) => {
    for (const span of spans) {
      await paging.selectOption('#span', String(span));
      await ready(paging);
      await settle(paging);
      await paging.evaluate(() => window.__leadline.goTo(0));
      await settle(paging);
      const maxStart = seconds - span;
      const bad = [];
      const starts = [0];
      let model = 0;
      const press = async (key, dir) => {
        model = clock.turn(model, dir, span, grid);
        await paging.focus('#traces-wrap');
        await paging.keyboard.press(key);
        await ready(paging);
        await settle(paging);
        const after = await paging.evaluate(() => window.__leadline.state.start);
        if (Math.abs(after - model) > 1e-6) bad.push({ key, after, expected: model });
        starts.push(after);
      };
      for (let i = 0; i < 100 && (await paging.evaluate(() => window.__leadline.state.start)) < maxStart - 1e-7; i++) await press('PageDown', 1);
      for (let i = 0; i < 100 && (await paging.evaluate(() => window.__leadline.state.start)) > 1e-7; i++) await press('PageUp', -1);
      check(
        `${label}, ${span} s span: pages follow the written grid on the signal clock`,
        bad.length === 0 && starts[0] === 0,
        JSON.stringify({ bad: bad.slice(0, 3), turns: starts.length - 1, firstPoints: clock.pagePoints?.slice(0, 6) }),
      );
    }
  };

  const pagingCases = [
    {
      label: '50 ppm late, stages from 12 s', ppm: 50, rate: 16,
      stages: stageRows(12, 30, 600),
    },
    {
      label: '50 ppm early, stages from 12 s', ppm: -50, rate: 16,
      stages: stageRows(12, 30, 600),
    },
    {
      label: '50 ppm late, partly scored', ppm: 50, rate: 16,
      stages: stageRows(120, 30, 360),
    },
    {
      label: 'records of 0.1 s without drift, stages from 7.4 s', ppm: 0, rate: 1, recordDuration: 0.1,
      stages: stageRows(7.4, 30, 600),
    },
  ];

  for (const item of pagingCases) {
    const seconds = 600;
    const recordDuration = item.recordDuration ?? 1;
    const paging = await newPage({ width: 1440, height: 900 });
    await paging.setInputFiles('#file-input', {
      name: 'written-paging.edf', mimeType: 'application/octet-stream',
      buffer: manyAnnotations(0, item.stages, { seconds, rate: item.rate, ppm: item.ppm, recordDuration }),
    });
    await ready(paging);
    const clock = writtenClock({ seconds, ppm: item.ppm, rate: item.rate, recordDuration });
    await driveWrittenPaging(paging, seconds, [30, 60, 300], item.label, clock, item.stages.length > 0);

    await paging.check('#ann-stages');
    await settle(paging);
    for (const span of [30, 60, 300]) {
      await paging.selectOption('#span', String(span));
      await ready(paging);
      await settle(paging);
      const writtenOnset = item.stages.find((row) => row[0] >= 300)?.[0] ?? item.stages[Math.floor(item.stages.length / 2)][0];
      const signalOnset = clock.signalTime(writtenOnset);
      const clicked = await paging.evaluate((want) => {
        const buttons = [...document.querySelectorAll('#ann-list button')];
        let best = null;
        for (const b of buttons) {
          const onset = Number(b.dataset.onset);
          if (best === null || Math.abs(onset - want) < Math.abs(Number(best.dataset.onset) - want)) best = b;
        }
        if (!best) return null;
        best.click();
        return { onset: Number(best.dataset.onset), start: window.__leadline.state.start };
      }, signalOnset);
      await settle(paging);
      let model = clock.clamp(signalOnset - span * 0.1, span);
      const bad = [];
      if (!clicked || Math.abs(clicked.start - model) > 1e-6) bad.push({ key: 'click', after: clicked?.start, expected: model });
      for (const [key, dir] of [['PageDown', 1], ['PageUp', -1]]) {
        model = clock.turn(model, dir, span, true);
        await paging.focus('#traces-wrap');
        await paging.keyboard.press(key);
        await ready(paging);
        await settle(paging);
        const after = await paging.evaluate(() => window.__leadline.state.start);
        if (Math.abs(after - model) > 1e-6) bad.push({ key, after, expected: model });
      }
      check(
        `${item.label}, ${span} s span: paging after a stage-list click follows the written grid`,
        bad.length === 0,
        JSON.stringify({ clicked, bad, model }),
      );
    }
    await paging.close();
  }

  // Other stage arrangements do not change the written grid; a file without stages keeps exact pages.
  const smokeCases = [
    { label: 'stages of 20 s', ppm: 50, rate: 16, stages: stageRows(5, 20, 600, 20), grid: true },
    { label: 'a stage of 4294967295 s', ppm: 50, rate: 16, stages: [[0, 4294967295, 'Sleep stage N2']], grid: true },
    { label: 'no stages', ppm: 50, rate: 16, stages: [], grid: false },
  ];
  for (const item of smokeCases) {
    const seconds = 600;
    const paging = await newPage({ width: 1440, height: 900 });
    await paging.setInputFiles('#file-input', {
      name: 'paging-shape.edf', mimeType: 'application/octet-stream',
      buffer: manyAnnotations(0, item.stages, { seconds, rate: item.rate, ppm: item.ppm }),
    });
    await ready(paging);
    const clock = writtenClock({ seconds, ppm: item.ppm, rate: item.rate });
    for (const span of [30, 60, 300]) {
      await paging.selectOption('#span', String(span));
      await ready(paging);
      await settle(paging);
      await paging.evaluate(() => window.__leadline.goTo(0));
      await settle(paging);
      let model = 0;
      const bad = [];
      for (const [key, dir] of [['PageDown', 1], ['PageDown', 1], ['PageUp', -1], ['PageUp', -1]]) {
        model = clock.turn(model, dir, span, item.grid);
        await paging.focus('#traces-wrap');
        await paging.keyboard.press(key);
        await ready(paging);
        await settle(paging);
        const after = await paging.evaluate(() => window.__leadline.state.start);
        if (Math.abs(after - model) > 1e-6) bad.push({ key, after, expected: model });
      }
      check(
        `${item.label}, ${span} s span: stage shape does not decide paging`,
        bad.length === 0,
        JSON.stringify({ bad, model, points: clock.pagePoints?.slice(0, 4) }),
      );
    }
    await paging.close();
  }

  // Overview clicks and drags snap to the same written page points, never to stage starts.
  {
    const seconds = 600;
    const ppm = 50;
    const overview = await newPage({ width: 1440, height: 900 });
    await overview.setInputFiles('#file-input', {
      name: 'overview-written-paging.edf', mimeType: 'application/octet-stream',
      buffer: manyAnnotations(0, stageRows(120, 30, 360), { seconds, rate: 16, ppm }),
    });
    await ready(overview);
    const clock = writtenClock({ seconds, ppm, rate: 16 });
    const bad = [];
    for (const span of [30, 60, 300]) {
      await overview.selectOption('#span', String(span));
      await ready(overview);
      await settle(overview);
      for (const part of [0.32, 0.56, 0.88]) {
        await overview.evaluate((start) => window.__leadline.goTo(start), part < 0.5 ? seconds - span : 0);
        await settle(overview);
        const box = await overview.evaluate(() => {
          const r = document.getElementById('depth').getBoundingClientRect();
          return { left: r.left, top: r.top, width: r.width, height: r.height };
        });
        const x = box.left + box.width * part;
        const y = box.top + box.height / 2;
        const raw = part * seconds - span / 2;
        const expected = clock.clamp(clock.snap(raw, span, true), span);
        await overview.mouse.click(x, y);
        await ready(overview);
        await settle(overview);
        const after = await overview.evaluate(() => window.__leadline.state.start);
        if (Math.abs(after - expected) > 1e-6) bad.push({ action: `click ${part} at ${span}`, after, expected });
      }
      await overview.evaluate((start) => window.__leadline.goTo(start), seconds - span);
      await settle(overview);
      const box = await overview.evaluate(() => {
        const r = document.getElementById('depth').getBoundingClientRect();
        return { left: r.left, top: r.top, width: r.width, height: r.height };
      });
      const y = box.top + box.height / 2;
      await overview.mouse.move(box.left + box.width * 0.1, y);
      await overview.mouse.down();
      await overview.mouse.move(box.left + box.width * 0.31, y);
      await overview.mouse.up();
      await ready(overview);
      await settle(overview);
      const dragAfter = await overview.evaluate(() => window.__leadline.state.start);
      const dragExpected = clock.clamp(clock.snap(0.31 * seconds - span / 2, span, true), span);
      if (Math.abs(dragAfter - dragExpected) > 1e-6) bad.push({ action: `drag at ${span}`, after: dragAfter, expected: dragExpected });
    }
    check(
      'overview clicks and drags use written page points on the signal clock',
      bad.length === 0,
      JSON.stringify({ bad }),
    );
    await overview.close();
  }

  // A mark counts as current while any of it is on the traces.
  const marks = await newPage({ width: 1440, height: 900 });
  await marks.setInputFiles('#file-input', { name: 'marks.edf', mimeType: 'application/octet-stream',
    buffer: manyAnnotations(0, [[7, 3, 'ends at 10'], [8, 5, 'crosses 10'], [10, 0, 'point at 10'], [20, 5, 'starts at 20']]) });
  await ready(marks);
  await marks.selectOption('#span', '10');
  await ready(marks);
  const current = async (key) => {
    await marks.focus('#traces-wrap');
    await marks.keyboard.press(key);
    await ready(marks);
    await settle(marks);
    return marks.evaluate(() => `${window.__leadline.state.start}: ${[...document.querySelectorAll('#ann-list button[aria-current="true"] .text')].map((t) => t.firstChild.data).join(', ')}`);
  };
  const pages = [await current('Home'), await current('PageDown'), await current('PageUp')];
  const early = '0: ends at 10, crosses 10';
  check('a mark is current while any of it is in view', pages.join(' | ') === `${early} | 10: crosses 10, point at 10 | ${early}`, pages.join(' | '));
  await marks.close();

  // BioSemi Status triggers: a few pulses are listed with their source and can be hidden.
  const trig = await newPage({ width: 1440, height: 900 });
  await trig.setInputFiles('#file-input', { name: 'few-triggers.bdf', mimeType: 'application/octet-stream', buffer: fewTriggerBdf() });
  await ready(trig);
  await scanDone(trig);
  await settle(trig);
  const trigList = await trig.evaluate(() => ({
    count: document.getElementById('ann-count').textContent,
    rows: [...document.querySelectorAll('#ann-list button')].map((b) => [b.querySelector('time').textContent, b.querySelector('.text').firstChild.data, b.querySelector('.dur')?.textContent ?? '']),
    fact: [...document.querySelectorAll('#facts dt')].find((d) => d.textContent === 'Annotations')?.nextElementSibling.textContent ?? '',
    marks: window.__leadline.state.annotations.map((a) => [a.onset, a.text, a.trigger, a.source]),
  }));
  check(
    'BioSemi Status triggers are decoded at their sample times and named as triggers',
    trigList.count === '3' && trigList.rows.length === 3 && trigList.rows.map((r) => r[0]).join() === '00:00:02.5,00:00:07,00:00:07.5' && trigList.rows[0][1] === 'Trigger 16' && trigList.rows.every((r) => /BioSemi Status channel/.test(r[2])) &&
      /3 in all, 3 status triggers/.test(trigList.fact) && trigList.marks.map((m) => [m[0], m[2]]).join() === '2.5,16,7,32,7.5,48',
    JSON.stringify(trigList),
  );
  await trig.screenshot({ path: join(out, 'desktop-status-triggers.png') });
  const figureTriggerPixels = await trig.evaluate(() => {
    const canvas = window.__leadline.makeFigure();
    const data = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data;
    let teal = 0;
    for (let i = 0; i < data.length; i += 4) if (data[i] === 0 && data[i + 1] === 112 && data[i + 2] === 117) teal++;
    return { teal, facts: canvas.figureFacts ?? '' };
  });
  check('the saved picture uses the same trigger marks and names their source', figureTriggerPixels.teal > 0 && /Status triggers 3 from the BioSemi Status channel/.test(figureTriggerPixels.facts), JSON.stringify(figureTriggerPixels));
  await trig.click('#ann-triggers');
  await settle(trig);
  const hiddenTriggers = await trig.evaluate(() => ({
    rows: document.querySelectorAll('#ann-list button').length,
    state: window.__leadline.state.annotations.length,
    shown: window.__leadline.state.showTriggers,
    empty: document.querySelector('.ann-empty')?.textContent ?? '',
  }));
  check('the Status trigger choice hides the marks without deleting them', hiddenTriggers.rows === 0 && hiddenTriggers.state === 3 && hiddenTriggers.shown === false && hiddenTriggers.empty === 'No marks are shown by the current choices.', JSON.stringify(hiddenTriggers));
  const hiddenFigurePixels = await trig.evaluate(() => {
    const canvas = window.__leadline.makeFigure();
    const data = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data;
    let teal = 0;
    for (let i = 0; i < data.length; i += 4) if (data[i] === 0 && data[i + 1] === 112 && data[i + 2] === 117) teal++;
    return { teal, facts: canvas.figureFacts ?? '' };
  });
  check('hidden Status triggers stay out of the saved picture', hiddenFigurePixels.teal === 0 && !/BioSemi Status channel/.test(hiddenFigurePixels.facts), JSON.stringify(hiddenFigurePixels));
  check('trigger page: no page errors', trig.errors.length === 0, trig.errors.join(' | '));
  await trig.close();


  // While the scan is still under way the panel and the picture say so, instead of silently omitting the triggers.
  const scanning = await newPage({ width: 1440, height: 900 });
  await scanning.evaluate(() => {
    const api = window.__leadline;
    api.eeg.scanStatusTriggers = () => new Promise((resolve) => {
      window.__finishScan = resolve;
    });
  });
  await scanning.setInputFiles('#file-input', { name: 'few-triggers.bdf', mimeType: 'application/octet-stream', buffer: fewTriggerBdf() });
  await ready(scanning);
  await scanning.waitForFunction(() => window.__leadline.state.triggerScan === 'reading');
  const reading = await scanning.evaluate(() => ({
    note: document.getElementById('ann-status')?.textContent ?? '',
    state: window.__leadline.state.triggerScan,
    facts: window.__leadline.makeFigure().figureFacts ?? '',
  }));
  check('the panel and the saved picture say while the Status triggers are being read', reading.state === 'reading' && reading.note === 'Reading the triggers.' && /Status triggers still being read/.test(reading.facts), JSON.stringify(reading));
  // An annotation file added meanwhile must not lose the triggers.
  await scanning.setInputFiles('#file-input', 'public/samples/SC4001EC-Hypnogram.edf');
  await scanning.waitForFunction(() => window.__leadline.state.annotations.length > 0, null, { timeout: 20000 });
  await scanning.evaluate(() => window.__finishScan?.({
    state: 'complete',
    count: 1,
    limit: 100000,
    triggers: [{ onset: 2.5, duration: null, text: 'Trigger 16', source: 'BioSemi Status channel', trigger: 16 }],
  }));
  await settle(scanning);
  const both = await scanning.evaluate(() => ({
    state: window.__leadline.state.triggerScan,
    triggers: window.__leadline.state.annotations.filter((a) => a.trigger !== undefined).length,
    others: window.__leadline.state.annotations.filter((a) => a.trigger === undefined).length,
    noteHidden: document.getElementById('ann-status')?.hidden,
  }));
  check('triggers still arrive when an annotation file was added during the scan', both.state === 'ready' && both.triggers === 1 && both.others > 0 && both.noteHidden, JSON.stringify(both));
  check('reading-state page: no page errors', scanning.errors.length === 0, scanning.errors.join(' | '));
  await scanning.close();

  // A scan failure leaves the recording open and says what is missing.
  const scanError = await newPage({ width: 1440, height: 900 });
  await scanError.evaluate(() => {
    window.__leadline.eeg.scanStatusTriggers = async () => {
      throw new Error('The scan failed.');
    };
  });
  await scanError.setInputFiles('#file-input', { name: 'few-triggers.bdf', mimeType: 'application/octet-stream', buffer: fewTriggerBdf() });
  await ready(scanError);
  await scanError.waitForFunction(() => window.__leadline.state.triggerScan === 'error');
  const scanErrorState = await scanError.evaluate(() => ({
    note: document.getElementById('ann-status')?.textContent ?? '',
    open: !!window.__leadline.state.win,
    facts: window.__leadline.makeFigure().figureFacts ?? '',
  }));
  check('a Status scan read error leaves the file open and is named in the panel and picture', scanErrorState.open && scanErrorState.note === 'The triggers could not be read.' && /Status triggers could not be read/.test(scanErrorState.facts), JSON.stringify(scanErrorState));
  check('scan-error page: no page errors', scanError.errors.length === 0, scanError.errors.join(' | '));
  await scanError.close();

  // A scan reply for a file that has been replaced is never applied to the new recording.
  const stale = await newPage({ width: 1440, height: 900 });
  await stale.evaluate(() => {
    const api = window.__leadline;
    const original = api.eeg.scanStatusTriggers;
    window.__restoreScan = () => {
      api.eeg.scanStatusTriggers = original;
    };
    api.eeg.scanStatusTriggers = () => new Promise((resolve) => {
      window.__finishFirstScan = resolve;
    });
  });
  await stale.setInputFiles('#file-input', { name: 'few-triggers.bdf', mimeType: 'application/octet-stream', buffer: fewTriggerBdf() });
  await ready(stale);
  await stale.waitForFunction(() => window.__leadline.state.triggerScan === 'reading');
  await stale.evaluate(() => {
    window.__restoreScan();
    void window.__leadline.openSample('sleep');
  });
  await stale.waitForFunction(() => window.__leadline.state.info?.fileName === 'SC4001E0-PSG-sleep-excerpt.edf' && window.__leadline.ready, null, { timeout: 60000 });
  await stale.evaluate(() => window.__finishFirstScan({
    state: 'complete',
    count: 1,
    limit: 100000,
    triggers: [{ onset: 2.5, duration: null, text: 'Trigger 16', source: 'BioSemi Status channel', trigger: 16 }],
  }));
  await settle(stale);
  const staleState = await stale.evaluate(() => ({
    triggers: window.__leadline.state.annotations.filter((a) => a.trigger !== undefined).length,
    noteHidden: document.getElementById('ann-status')?.hidden,
    file: window.__leadline.state.info.fileName,
  }));
  check('a late Status scan reply never lands in the next recording', staleState.file === 'SC4001E0-PSG-sleep-excerpt.edf' && staleState.triggers === 0 && staleState.noteHidden, JSON.stringify(staleState));
  check('stale-scan page: no page errors', stale.errors.length === 0, stale.errors.join(' | '));
  await stale.close();

  // 20,000 one-sample trigger changes: the traces and the overview draw at most one mark of a kind in a pixel column.
  const dense = await newPage({ width: 1440, height: 900 });
  await dense.setInputFiles('#file-input', { name: 'dense-triggers.bdf', mimeType: 'application/octet-stream', buffer: denseTriggerBdf() });
  await ready(dense);
  await scanDone(dense);
  await dense.selectOption('#span', '5');
  await ready(dense);
  await settle(dense);
  const denseState = await dense.evaluate(() => ({
    count: window.__leadline.state.annotations.length,
    rows: document.querySelectorAll('#ann-list button').length,
    range: document.getElementById('ann-range').textContent,
    first: document.querySelector('#ann-list .text')?.firstChild.data,
    times: [...document.querySelectorAll('#ann-list time')].slice(0, 4).map((t) => t.textContent),
  }));
  check('20,000 Status triggers are all present and the list is paged', denseState.count === 20000 && denseState.rows === 5000 && denseState.range === '1 to 5000 of 20000' && denseState.first === 'Trigger 1 already on' && denseState.times.join() === '00:00:00,00:00:00.001,00:00:00.002,00:00:00.003', JSON.stringify(denseState));
  await dense.screenshot({ path: join(out, 'desktop-status-triggers-dense.png') });
  const densePan = await dense.evaluate(async () => {
    const api = window.__leadline;
    const times = [];
    api.goTo(0);
    await api.whenIdle();
    for (let i = 0; i < 30; i++) {
      const t0 = performance.now();
      api.goTo(i % 14);
      await api.whenIdle();
      times.push(performance.now() - t0);
    }
    times.sort((a, b) => a - b);
    return { median: times[15], worst: times[29] };
  });
  check(`pan to drawn frame with 20,000 triggers under ${FRAME_LIMIT} ms median`, densePan.median < FRAME_LIMIT, `median ${densePan.median.toFixed(1)} ms, worst ${densePan.worst.toFixed(1)}`);
  check('dense trigger page: no page errors', dense.errors.length === 0, dense.errors.join(' | '));


  // A pathological Status channel is capped honestly instead of filling memory without a limit.
  const capped = await newPage({ width: 1440, height: 900 });
  await capped.setInputFiles('#file-input', { name: 'capped-triggers.bdf', mimeType: 'application/octet-stream', buffer: cappedTriggerBdf() });
  await ready(capped);
  await scanDone(capped);
  await settle(capped);
  const capState = await capped.evaluate(() => ({
    count: window.__leadline.state.annotations.length,
    rows: document.querySelectorAll('#ann-list button').length,
    range: document.getElementById('ann-range').textContent,
    state: window.__leadline.state.triggerScan,
    note: document.getElementById('ann-status')?.textContent ?? '',
    facts: window.__leadline.makeFigure().figureFacts ?? '',
  }));
  check(
    'the Status scan stops at 100,000 triggers and says that more exist',
    capState.count === 100000 && capState.rows === 5000 && capState.range === '1 to 5000 of 100000' && capState.state === 'limited' &&
      capState.note === 'Showing the first 100000 status triggers. More are in the file.' && /Status triggers 100000 shown, more in the BioSemi Status channel/.test(capState.facts),
    JSON.stringify(capState),
  );
  const cappedPan = await capped.evaluate(async () => {
    const api = window.__leadline;
    const times = [];
    api.goTo(0);
    await api.whenIdle();
    for (let i = 0; i < 20; i++) {
      const t0 = performance.now();
      api.goTo(i % 14);
      await api.whenIdle();
      times.push(performance.now() - t0);
    }
    times.sort((a, b) => a - b);
    return { median: times[10], worst: times[19] };
  });
  check(`pan to drawn frame with 100,000 triggers under ${FRAME_LIMIT} ms median`, cappedPan.median < FRAME_LIMIT, `median ${cappedPan.median.toFixed(1)} ms, worst ${cappedPan.worst.toFixed(1)}`);
  check('capped trigger page: no page errors', capped.errors.length === 0, capped.errors.join(' | '));
  await capped.close();

  const narrowTriggers = await newPage({ width: 320, height: 800 });
  await narrowTriggers.setInputFiles('#file-input', { name: 'dense-triggers.bdf', mimeType: 'application/octet-stream', buffer: denseTriggerBdf() });
  await ready(narrowTriggers);
  await scanDone(narrowTriggers);
  await settle(narrowTriggers);
  await narrowTriggers.screenshot({ path: join(out, 'narrow-320-status-triggers-dense.png') });
  const narrowOverflow = await narrowTriggers.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  check('320 px trigger page has no horizontal scroll', narrowOverflow <= 0, `overflow ${narrowOverflow}`);
  check('320 px trigger page: no page errors', narrowTriggers.errors.length === 0, narrowTriggers.errors.join(' | '));
  await narrowTriggers.close();
  await dense.close();

  // The request counter sees the worker that reads the file, and counts past the 250 entries a browser keeps.
  const proof = await newPage({ width: 1024, height: 700 });
  await proof.click('.start-samples [data-sample="motor"]');
  await ready(proof);
  await proof.waitForFunction(() => window.__leadline.state.spec !== null, null, { timeout: 60000 });
  const shown = async (n) => {
    await proof.waitForFunction((want) => document.getElementById('req-count').textContent === want, String(n), { timeout: 5000 }).catch(() => {});
    return proof.textContent('#req-count');
  };
  const quiet = await shown(0);
  await proof.workers()[0].evaluate(() => fetch('/favicon.svg').then((r) => r.text()));
  const fromWorker = await shown(1);
  check('the counter starts at 0 and counts a request made by the worker', quiet === '0' && fromWorker === '1', `${quiet} -> ${fromWorker}`);
  await proof.evaluate(async () => {
    for (let i = 0; i < 300; i++) await (await fetch(`favicon.svg?${i}`)).text();
  });
  const past = await shown(301);
  check('the counter does not stop at 250', past === '301', past);
  await proof.close();

  // Mixed references: the motor run with four labels rewritten to name A1 or A2 (labels start at byte 256).
  const mixedBytes = Buffer.from(motorBytes);
  for (const [i, label] of [[8, 'C3-A2'], [12, 'C4-A1'], [31, 'F3-A2'], [35, 'F4-A1']]) mixedBytes.write(label.padEnd(16, ' '), 256 + 16 * i, 'latin1');
  const mixed = await newPage({ width: 1440, height: 900 });
  await mixed.setInputFiles('#file-input', { name: 'mixed-refs.edf', mimeType: 'application/octet-stream', buffer: mixedBytes });
  await mixed.waitForFunction(() => window.__leadline.state.info?.signals.length === 64 && window.__leadline.ready, null, { timeout: 60000 });
  await mixed.selectOption('#montage', 'average');
  await mixed.waitForFunction(() => /Mixed references/.test(document.getElementById('busy').textContent), null, { timeout: 20000 });
  const mixedToast = await mixed.textContent('#busy');
  await mixed.screenshot({ path: join(out, 'desktop-mixed-references.png') });
  const mixedNotes = await mixed.textContent('#notes');
  const mixedRows = await mixed.evaluate(() => window.__leadline.state.channels.length);
  check(
    'mixed references are named when the average is chosen, and on the File tab',
    /Mixed references \(A1, A2, REF\): the average is built from the 60 electrodes on the common reference; 4 other electrodes are left out/.test(mixedToast) && /Bipolar \(double banana\): .*Mixed references/.test(mixedNotes) && mixedRows === 60,
    `${mixedToast.trim()} | rows ${mixedRows}`,
  );
  check('mixed page: no page errors', mixed.errors.length === 0, mixed.errors.join(' | '));
  await mixed.close();

  // A routine EEG with eye channels (two motor rows renamed LOC and ROC) is not a sleep study: it opens at 1 to 70 Hz.
  const eyeBytes = Buffer.from(motorBytes);
  for (const [i, label] of [[62, 'LOC'], [63, 'ROC']]) eyeBytes.write(label.padEnd(16, ' '), 256 + 16 * i, 'latin1');
  const eyes = await newPage({ width: 1440, height: 900 });
  await eyes.setInputFiles('#file-input', { name: 'routine-with-eog.edf', mimeType: 'application/octet-stream', buffer: eyeBytes });
  await eyes.waitForFunction(() => window.__leadline.state.info?.signals.length === 64 && window.__leadline.ready, null, { timeout: 60000 });
  const eyeView = await eyes.evaluate(() => ({ hp: document.getElementById('hp').value, lp: document.getElementById('lp').value, eog: window.__leadline.state.channels.filter((c) => c.kind === 'eog').length }));
  check('routine EEG with LOC and ROC rows opens at 1 to 70 Hz, not the sleep defaults', eyeView.hp === '1' && eyeView.lp === '70' && eyeView.eog === 2, JSON.stringify(eyeView));
  check('eye-channel page: no page errors', eyes.errors.length === 0, eyes.errors.join(' | '));
  await eyes.close();
  await lone.close();

  // The build works from a sub-path (GitHub Pages serves a project from /<repo>/).
  const subServer = await preview({ base: '/sub/path/', preview: { port: PORT + 1, strictPort: true }, logLevel: 'error' });
  const sub = await (await browser.newContext({ viewport: { width: 1024, height: 700 } })).newPage();
  const subErrors = [];
  sub.on('pageerror', (e) => subErrors.push(String(e)));
  sub.on('response', (r) => { if (r.status() >= 400) subErrors.push(`${r.status()} ${r.url()}`); });
  await sub.goto(`http://localhost:${PORT + 1}/sub/path/`);
  await sub.click('.start-samples [data-sample="motor"]');
  await sub.waitForFunction(() => window.__leadline?.ready, null, { timeout: 60000 });
  const subFont = await sub.evaluate(() => document.fonts.check('600 22px Sounding'));
  check('the build runs from a sub-path, samples, fonts and worker included', subErrors.length === 0 && subFont, subErrors.join(' | '));
  await sub.close();
  await new Promise((r) => subServer.httpServer.close(r));

  check('desktop: no requests to any other origin', page.offOrigin.length === 0, page.offOrigin.join(', '));
  check('desktop: no page errors', page.errors.length === 0, page.errors.join(' | '));

  // ---------- phone ----------
  const phone = await newPage({ width: 390, height: 844 }, 2);
  await phone.screenshot({ path: join(out, 'mobile-start.png') });
  await phone.click('.start-samples [data-sample="sleep"]');
  await ready(phone);
  await phone.waitForFunction(() => window.__leadline.state.spec !== null, null, { timeout: 60000 });
  await settle(phone);
  await phone.screenshot({ path: join(out, 'mobile.png') });
  const overflow = await phone.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  const wide = await phone.evaluate(() => [...document.querySelectorAll('body *')].filter((e) => e.getBoundingClientRect().right > innerWidth + 0.5).map((e) => `${e.tagName}#${e.id}.${e.className}`).slice(0, 5));
  check('phone: no horizontal page scroll', overflow <= 0, `overflow ${overflow}px ${wide.join(' ')}`);
  await phone.click('#settings-toggle');
  await settle(phone);
  await phone.screenshot({ path: join(out, 'mobile-settings.png') });
  await phone.click('#settings-toggle');
  await phone.click('.start-samples [data-sample="motor"]').catch(() => {});
  await phone.click('#samples-btn');
  await phone.click('.menu-list [data-sample="motor"]');
  await ready(phone);
  await settle(phone);
  await phone.screenshot({ path: join(out, 'mobile-motor-64.png') });
  await phone.click('#panel-open');
  await settle(phone);
  await phone.screenshot({ path: join(out, 'mobile-annotations.png') });
  check('phone: no requests to any other origin', phone.offOrigin.length === 0, phone.offOrigin.join(', '));
  check('phone: no page errors', phone.errors.length === 0, phone.errors.join(' | '));

  // ---------- narrow window, a recording that ends exactly on a tick ----------
  // The last time label is centred on its tick; when the recording ends on one, the
  // label would hang half outside the axis and widen the page. It must stay inside,
  // and must not run into the label before it.
  const minuteEdf = () => {
    const f = (v, w) => String(v).padEnd(w, ' ');
    const spr = 256;
    const records = 60;
    const head =
      f(0, 8) + f('X X X X', 80) + f('X X', 80) + '01.01.2022.00.00' + f(512, 8) + f('', 44) + f(records, 8) + f(1, 8) + f(1, 4) +
      f('EEG Cz', 16) + f('', 80) + f('uV', 8) + f(-100, 8) + f(100, 8) + f(-32768, 8) + f(32767, 8) + f('', 80) + f(spr, 8) + f('', 32);
    const parts = [Buffer.from(head, 'latin1')];
    for (let r = 0; r < records; r++) {
      const rec = Buffer.alloc(2 * spr);
      for (let k = 0; k < spr; k++) rec.writeInt16LE(Math.round(16384 * Math.sin((2 * Math.PI * 8 * (r * spr + k)) / spr)), 2 * k);
      parts.push(rec);
    }
    return Buffer.concat(parts);
  };
  for (const width of [320, 400]) {
    const narrow = await newPage({ width, height: 800 });
    await narrow.setInputFiles('#file-input', { name: 'minute.edf', mimeType: 'application/octet-stream', buffer: minuteEdf() });
    await narrow.waitForFunction(
      () => window.__leadline.state.info?.duration === 60 &&
        (window.__leadline.state.spec !== null || !document.getElementById('spec-empty').hidden),
      null,
      { timeout: 60000 },
    );
    await settle(narrow);
    const fit = await narrow.evaluate(() => {
      const spans = [...document.querySelectorAll('#timeline span')];
      const rects = spans.map((s) => s.getBoundingClientRect());
      const last = rects[rects.length - 1];
      const prev = rects[rects.length - 2];
      return {
        labels: spans.length,
        overflow: document.documentElement.scrollWidth - window.innerWidth,
        lastLeft: last.left,
        lastRight: last.right,
        gapBefore: last.left - prev.right,
        win: window.innerWidth,
      };
    });
    check(
      `${width} px: a recording that ends on a tick keeps the page and the last time label inside the window`,
      fit.labels >= 2 && fit.overflow <= 0 && fit.lastLeft >= 0 && fit.lastRight <= fit.win && fit.gapBefore >= -0.5,
      JSON.stringify(fit),
    );
    await narrow.screenshot({ path: join(out, `narrow-${width}.png`) });
    check(`${width} px: no page errors`, narrow.errors.length === 0, narrow.errors.join(' | '));
    await narrow.close();
  }

  // ---------- 200 percent text outside the Power panel ----------
  for (const width of [1280, 390]) {
    const zoomed = await newPage({ width, height: width === 390 ? 844 : 860 });
    await zoomed.setInputFiles('#file-input', { name: 'minute.edf', mimeType: 'application/octet-stream', buffer: minuteEdf() });
    await zoomed.waitForFunction(() => window.__leadline.state.info?.duration === 60 && window.__leadline.ready, null, { timeout: 60000 });
    await settle(zoomed);
    await zoomed.evaluate(() => {
      document.documentElement.style.fontSize = '32px';
    });
    await settle(zoomed);
    const zfit = await zoomed.evaluate(() => {
      const name = (el) => `${el.tagName.toLowerCase()}#${el.id}.${String(el.className).replace(/\s+/g, '.')}"${(el.textContent ?? '').trim().slice(0, 32)}"<${el.parentElement ? `${el.parentElement.tagName.toLowerCase()}#${el.parentElement.id}.${String(el.parentElement.className).replace(/\s+/g, '.')}` : ''}`;
      const wide = [...document.querySelectorAll('body *')]
        .map((el) => ({ el, r: el.getBoundingClientRect() }))
        .filter(({ r }) => r.width > 0 && (r.right > window.innerWidth + 0.5 || r.left < -0.5))
        .map(({ el, r }) => `${name(el)}[${Math.round(r.left)},${Math.round(r.right)}]`)
        .slice(0, 12);
      return { overflow: document.documentElement.scrollWidth - window.innerWidth, win: window.innerWidth, wide };
    });
    check(`${width} px with 200 percent text: the page stays inside the window`, zfit.overflow <= 0, JSON.stringify(zfit));
    await zoomed.screenshot({ path: join(out, `text200-${width}.png`) });
    await zoomed.close();
  }

  // ---------- top bar at wide widths ----------
  // Above the settings fold the bar is a single row. With a file open the row is
  // tight: the page must stay as wide as the window, the proof notice must share
  // the row with the controls and touch none of them (its text lines and boxes
  // compared as rectangles), every control must stay hit-testable, and no notice
  // text may be cut. The notice keeps to three lines plus "Not for diagnosis".
  for (const width of [1200, 1280, 1366, 1440, 1600]) {
    const bar = await newPage({ width, height: 800 });
    await bar.setInputFiles('#file-input', { name: 'minute.edf', mimeType: 'application/octet-stream', buffer: minuteEdf() });
    await bar.waitForFunction(() => window.__leadline.state.info?.duration === 60 && window.__leadline.ready, null, { timeout: 60000 });
    await settle(bar);
    const fit = await bar.evaluate(() => {
      const rect = (b) => ({ left: b.left, right: b.right, top: b.top, bottom: b.bottom });
      const vis = (el) => {
        const s = getComputedStyle(el);
        return s.display !== 'none' && s.visibility !== 'hidden' && el.getBoundingClientRect().width > 0;
      };
      const bar = document.querySelector('.bar');
      const controls = [...bar.querySelectorAll('.mark, .bar-file > *, #settings-toggle, #controls, #controls > .field')]
        .filter(vis)
        .map((el) => rect(el.getBoundingClientRect()));
      const proof = document.querySelector('.bar-proof');
      const lines = [];
      const ps = [...proof.querySelectorAll('p')].map((p) => {
        const range = document.createRange();
        range.selectNodeContents(p);
        const rects = [...range.getClientRects()].map(rect);
        for (const b of rects) lines.push(b);
        const tops = new Set(rects.map((b) => Math.round(b.top)));
        return { cls: p.className, lines: tops.size, clipped: p.scrollWidth > p.clientWidth + 1, ...rect(p.getBoundingClientRect()) };
      });
      // Touching or overlapping: separated by less than half a pixel on both axes.
      let worstTouch = 99;
      for (const l of [...lines, ...ps.map((p) => ({ left: p.left, right: p.right, top: p.top, bottom: p.bottom }))])
        for (const c of controls) {
          const x = Math.max(l.left - c.right, c.left - l.right);
          const y = Math.max(l.top - c.bottom, c.top - l.bottom);
          if (x <= 0.5 && y <= 0.5) worstTouch = Math.min(worstTouch, Math.max(x, y));
        }
      const hits = [...bar.querySelectorAll('button, select')].filter(vis).map((el) => {
        const b = el.getBoundingClientRect();
        const at = document.elementFromPoint((b.left + b.right) / 2, (b.top + b.bottom) / 2);
        return !!at && (at === el || el.contains(at));
      });
      const controlsRect = document.getElementById('controls').getBoundingClientRect();
      const proofRect = proof.getBoundingClientRect();
      return {
        overflow: document.documentElement.scrollWidth - window.innerWidth,
        win: window.innerWidth,
        sameRow: proofRect.top < controlsRect.bottom && controlsRect.top < proofRect.bottom,
        proofRight: proofRect.right,
        worstTouch: Math.round(worstTouch * 10) / 10,
        hitsOk: hits.every(Boolean),
        ps: ps.map((p) => ({ cls: p.cls, lines: p.lines, clipped: p.clipped, right: p.right })),
      };
    });
    const local = fit.ps.find((p) => p.cls.includes('local'));
    const nodx = fit.ps.find((p) => p.cls.includes('nodx'));
    check(
      `${width} px: the top bar stays one row inside the window and the notice touches no control`,
      fit.overflow <= 0 &&
        fit.sameRow &&
        fit.proofRight <= fit.win &&
        fit.worstTouch > 0.5 &&
        fit.hitsOk &&
        fit.ps.every((p) => !p.clipped && p.right <= fit.win + 0.5) &&
        (local.lines <= 3 && nodx.lines === 1),
      JSON.stringify(fit),
    );
    await bar.screenshot({ path: join(out, `bar-${width}.png`) });
    check(`${width} px bar: no page errors`, bar.errors.length === 0, bar.errors.join(' | '));
    await bar.close();
  }

  // ---------- a long recording on a narrow window ----------
  // The tick step must grow with the duration: on a 24 h recording at 320 px the
  // old fallback drew 13 hour labels into about 200 px and they overlapped.
  // Labels stay on round clock times; past 24 hours the
  // day stands with the time, because the same clock time comes again.
  const longEdf = (records, start, spr) => {
    const f = (v, w) => String(v).padEnd(w, ' ');
    const head =
      f(0, 8) + f('X X X X', 80) + f('X X', 80) + '01.01.85' + start + f(512, 8) + f('', 44) + f(records, 8) + f(1, 8) + f(1, 4) +
      f('EEG Cz', 16) + f('', 80) + f('uV', 8) + f(-100, 8) + f(100, 8) + f(-32768, 8) + f(32767, 8) + f('', 80) + f(spr, 8) + f('', 32);
    const parts = [Buffer.from(head, 'latin1')];
    for (let r = 0; r < records; r++) {
      const rec = Buffer.alloc(2 * spr);
      for (let k = 0; k < spr; k++) rec.writeInt16LE((r * spr + k) % 2000 - 1000, 2 * k);
      parts.push(rec);
    }
    return Buffer.concat(parts);
  };
  for (const [records, start, spr, width] of [[86400, '00.00.00', 10, 320], [172800, '00.00.00', 4, 320], [180000, '22.00.00', 4, 700], [864000, '00.00.00', 1, 1052], [172800, '00.00.00', 4, 214]]) {
    const hours = records / 3600;
    const long = await newPage({ width, height: 800 });
    await long.setInputFiles('#file-input', { name: 'long.edf', mimeType: 'application/octet-stream', buffer: longEdf(records, start, spr) });
    await long.waitForFunction(
      (r) => window.__leadline.state.info?.duration === r &&
        (window.__leadline.state.spec !== null || !document.getElementById('spec-empty').hidden),
      records,
      { timeout: 90000 },
    );
    await settle(long);
    const ticks = await long.evaluate(() => {
      const spans = [...document.querySelectorAll('#timeline span')];
      const shownSpans = spans.filter((s) => s.getBoundingClientRect().width > 0);
      const rects = shownSpans.map((s) => s.getBoundingClientRect());
      const axis = document.getElementById('timeline').getBoundingClientRect();
      let worst = -999;
      for (let i = 1; i < rects.length; i++) worst = Math.max(worst, rects[i - 1].right - rects[i].left);
      return {
        texts: shownSpans.map((s) => s.textContent),
        shown: shownSpans.length > 0,
        worstOverlap: Math.round(worst * 10) / 10,
        pastAxis: Math.round((rects[rects.length - 1].right - axis.right) * 10) / 10,
        overflow: document.documentElement.scrollWidth - window.innerWidth,
      };
    });
    const form = hours > 24 ? /^Day \d+ \d{2}:00$/ : /^\d{2}:00$/;
    check(
      `${width} px: a ${hours} h recording has time labels on round hours that do not overlap or repeat`,
      ticks.texts.length >= (width < 320 ? 1 : 2) && ticks.shown && ticks.worstOverlap <= 0.5 && ticks.pastAxis <= 0.5 && (width < 320 || ticks.overflow <= 0) &&
        ticks.texts.every((x) => form.test(x)) && (hours === 24 || new Set(ticks.texts).size === ticks.texts.length),
      JSON.stringify(ticks),
    );
    await long.screenshot({ path: join(out, `long-${hours}h-${width}.png`) });
    check(`${width} px, ${hours} h: no page errors`, long.errors.length === 0, long.errors.join(' | '));
    await long.close();
  }

  // ---------- ruler measurement polling and tab visibility ----------
  const ruler = await newPage({ width: 900, height: 760 });
  await ruler.evaluate(() => localStorage.setItem('leadline-mm-measurement', JSON.stringify({ cssPx: 189, mm: 50, dpr: window.devicePixelRatio || 1 })));
  await ruler.addInitScript(() => {
    window.__intervals = [];
    const set = window.setInterval;
    const clear = window.clearInterval;
    window.setInterval = function (fn, ms, ...args) {
      const id = set.call(this, fn, ms, ...args);
      window.__intervals.push({ id, ms, active: true });
      return id;
    };
    window.clearInterval = function (id) {
      const row = window.__intervals.find((x) => x.id === id);
      if (row) row.active = false;
      return clear.call(this, id);
    };
  });
  await ruler.reload();
  await ruler.waitForFunction(() => window.__leadline && window.__intervals?.some((x) => x.ms === 200 && x.active), null, { timeout: 20000 });
  const rulerVisible = await ruler.evaluate(() => window.__intervals.filter((x) => x.ms === 200 && x.active).length);
  const hiddenSet = await ruler.evaluate(() => {
    try {
      Object.defineProperty(document, 'hidden', { configurable: true, get: () => true });
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
      document.dispatchEvent(new Event('visibilitychange'));
      return { ok: true, active: window.__intervals.filter((x) => x.ms === 200 && x.active).length };
    } catch (e) {
      return { ok: false, error: String(e), active: -1 };
    }
  });
  const shownAgain = await ruler.evaluate(() => {
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => false });
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' });
    document.dispatchEvent(new Event('visibilitychange'));
    return window.__intervals.filter((x) => x.ms === 200 && x.active).length;
  });
  check('the ruler measurement poll sleeps in a hidden tab and wakes when shown', rulerVisible === 1 && hiddenSet.ok && hiddenSet.active === 0 && shownAgain === 1, JSON.stringify({ rulerVisible, hiddenSet, shownAgain }));
  await ruler.close();

  // ---------- README image, 2x ----------
  const hero = await newPage({ width: 1440, height: 900 }, 2);
  await hero.click('#samples-btn');
  await hero.click('.menu-list [data-sample="sleep"]');
  await ready(hero);
  await hero.waitForFunction(() => window.__leadline.state.spec !== null, null, { timeout: 60000 });
  await hero.evaluate((t) => window.__leadline.goTo(t), deep - 15);
  await ready(hero);
  await settle(hero);
  mkdirSync('docs', { recursive: true });
  await hero.screenshot({ path: 'docs/screenshot.png' });
} finally {
  await browser.close();
  await new Promise((r) => server.httpServer.close(r));
}
const failed = results.filter((r) => !r.ok).length;
console.log(`${results.length - failed} of ${results.length} checks passed`);
process.exit(failed ? 1 : 0);
