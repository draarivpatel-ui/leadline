// Width-by-width height measurements for the channel opener. Run after `npx vite build`.
// Quick mode checks this build. Full mode can compare a base build directory with this build directory.
import { createServer } from 'node:http';
import { createReadStream, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { extname, join, resolve } from 'node:path';
import { chromium } from 'playwright-core';

const args = process.argv.slice(2);
const full = args.includes('--full');
const shots = args.includes('--shots');
const readArg = (name, fallback) => {
  const at = args.indexOf(name);
  return at >= 0 && args[at + 1] ? args[at + 1] : fallback;
};
const headDist = resolve(readArg('--head', 'dist'));
const baseDist = readArg('--base', '') ? resolve(readArg('--base', '')) : null;
const out = resolve(readArg('--out', '.scratch/channel-picker-height'));
mkdirSync(out, { recursive: true });

const types = new Map([
  ['.html', 'text/html'], ['.js', 'text/javascript'], ['.css', 'text/css'], ['.svg', 'image/svg+xml'],
  ['.woff2', 'font/woff2'], ['.edf', 'application/octet-stream'], ['.png', 'image/png'], ['.json', 'application/json'],
]);
function serve(dir) {
  const root = resolve(dir);
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://local');
    const clean = decodeURIComponent(url.pathname).replace(/^\/+/, '') || 'index.html';
    const file = resolve(root, clean);
    if (!file.startsWith(root) || !existsSync(file)) {
      res.writeHead(404); res.end('not found'); return;
    }
    res.writeHead(200, { 'content-type': types.get(extname(file)) ?? 'application/octet-stream' });
    createReadStream(file).pipe(res);
  });
  return new Promise((resolveServer) => server.listen(0, '127.0.0.1', () => resolveServer(server)));
}

function ascii(text, width) {
  const b = Buffer.alloc(width, 0x20);
  b.write(String(text), 0, Math.min(width, Buffer.byteLength(String(text))), 'ascii');
  return b;
}
function constantEdf(labels, digital, records = 2, spr = 20) {
  const f = (v, w) => String(v).padEnd(w, ' ').slice(0, w);
  const n = labels.length;
  const head =
    f(0, 8) + f('channel heights', 80) + f('synthetic', 80) + '01.01.2022.00.00' + f(256 * (n + 1), 8) + f('', 44) + f(records, 8) + f(1, 8) + f(n, 4) +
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
function generated(rows) {
  const labels = Array.from({ length: rows }, (_, i) => `EEG-L${String(i + 1).padStart(4, '0')}-RFX`);
  return constantEdf(labels, Array.from({ length: rows }, (_, i) => i - rows / 2));
}

const settle = (page) => page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
const ready = (page) => page.waitForFunction(() => window.__leadline?.ready, null, { timeout: 60000 });
const windowSettled = (page) => page.waitForFunction(() => {
  const L = window.__leadline;
  if (!L || !L.ready || !L.state || !L.state.win) return false;
  const tw = document.getElementById('traces-wrap');
  return !!tw && Math.abs((L.state.winWidth || 0) - tw.clientWidth) <= 1;
}, null, { timeout: 20000 });
async function openScenario(page, scenario) {
  if (scenario.kind === 'sample') await page.click(`.start-samples [data-sample="${scenario.name}"]`);
  else await page.setInputFiles('#file-input', { name: scenario.file, mimeType: 'application/octet-stream', buffer: scenario.buffer });
  await ready(page);
  await settle(page);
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
async function closePicker(page) {
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => !document.getElementById('channels-dialog').open);
  await settle(page);
}
async function setHiddenMode(page, mode) {
  if (mode === 'none') return;
  await openPicker(page);
  if (mode === 'all-but-one') {
    await page.click('#channels-none');
    await settle(page);
  }
  const box = page.locator('.channel-choice input').first();
  if (mode === 'one') await box.setChecked(false);
  else await box.setChecked(true);
  await settle(page);
  await closePicker(page);
  await closeSettingsIfOpenedForPicker(page);
}
async function showEveryRow(page) {
  await openPicker(page);
  await page.click('#channels-all');
  await settle(page);
  await closePicker(page);
  await closeSettingsIfOpenedForPicker(page);
}
async function setPanelForWidth(page, width) {
  await page.evaluate((w) => {
    const viewer = document.querySelector('.viewer');
    if (w <= 760 && !viewer?.classList.contains('panel-hidden')) document.getElementById('panel-close')?.click();
    if (w > 760 && viewer?.classList.contains('panel-hidden')) document.getElementById('panel-open')?.click();
  }, width);
}

async function chooseSensitivity(page, value) {
  const toggle = page.locator('#settings-toggle');
  const needsOpening = (await toggle.isVisible()) && !(await page.evaluate(() => document.getElementById('controls').classList.contains('open')));
  if (needsOpening) {
    await toggle.click();
    await settle(page);
  }
  await page.selectOption('#sensitivity', value);
  await settle(page);
  if (needsOpening) {
    await toggle.click();
    await settle(page);
  }
}

const measure = (page) => page.evaluate(() => {
  const head = document.querySelector('.chart-head').getBoundingClientRect();
  const bar = document.querySelector('.bar').getBoundingClientRect();
  const traces = document.getElementById('traces-wrap').getBoundingClientRect();
  const button = document.getElementById('channels-open')?.getBoundingClientRect();
  return {
    headH: head.height,
    topH: bar.height,
    traceH: traces.height,
    overflow: document.documentElement.scrollWidth - innerWidth,
    opener: window.__leadline.channelOpener?.() ?? null,
    button: button ? { top: button.top, bottom: button.bottom, left: button.left, right: button.right } : null,
    traces: { top: traces.top, bottom: traces.bottom },
    specW: document.getElementById('spec-channel')?.getBoundingClientRect().width ?? 0,
    scaleText: document.getElementById('scale-line')?.textContent ?? '',
    tracesW: document.getElementById('traces-wrap')?.clientWidth ?? 0,
  };
});

const scenariosFull = [
  { id: 'sleep', kind: 'sample', name: 'sleep' },
  { id: 'motor', kind: 'sample', name: 'motor' },
  { id: 'long-6', kind: 'file', file: 'long-6.edf', buffer: generated(6) },
  { id: 'long-64', kind: 'file', file: 'long-64.edf', buffer: generated(64) },
  { id: 'long-256', kind: 'file', file: 'long-256.edf', buffer: generated(256) },
];
const scenariosQuick = scenariosFull.slice(2);
const widthsFull = Array.from({ length: 113 }, (_, i) => 320 + i * 10);
const widthsQuick = [320, 390, 760, 1024, 1440];
const scalesFull = [1, 1.5, 2];
const scalesQuick = [1, 2];
const hiddenModes = ['nothing', 'one', 'all-but-one'];

async function prepareBuild(browser, url, scenario) {
  const context = await browser.newContext({ viewport: { width: 1440, height: 800 }, deviceScaleFactor: 1, reducedMotion: 'reduce' });
  const page = await context.newPage();
  await page.goto(url, { waitUntil: 'domcontentloaded' });
  await page.evaluate(() => document.fonts.ready);
  await openScenario(page, scenario);
  return { context, page };
}


function sweepTsv(rows) {
  const tsv = ['scenario\tstate\tscale\thidden\twidth\thead\tbase\tdelta\tspec\tbaseSpec\tspecDelta\ttrace\tbaseTrace\ttraceDelta\ttop\tbaseTop\ttopDelta\toverflow\tbaseOverflow\topener\tfits\tinnerBase\tfull\tcompact\ttopTry'];
  for (const r of rows) {
    const last = r.opener?.last ?? {};
    tsv.push([r.scenario, r.state ?? r.sensitivity, r.scale, r.hidden, r.width, r.headH, r.baseHeadH, r.headDelta, r.specW ?? '', r.baseSpecW ?? '', r.specDelta ?? '', r.traceH, r.baseTraceH, r.traceDelta, r.topH, r.baseTopH, r.topDelta, r.overflow ?? '', r.baseOverflow ?? '', r.opener ? `${r.opener.place}/${r.opener.mode}` : 'base', r.opener?.fits ?? '', last.baseHeadH ?? '', last.fullH ?? '', last.bottomCompactH ?? '', last.topH ?? ''].join('\t'));
  }
  return `${tsv.join('\n')}\n`;
}

async function measureClean(page) {
  let first = await measure(page);
  if ((first.overflow ?? 0) > 0.5) {
    // Chrome can report the previous width's horizontal scroll extent synchronously after a viewport resize.
    // One rendered frame separates a stale number from an overflow that really stays on the page.
    await settle(page);
    first = await measure(page);
  }
  return first;
}

// The one accepted cost is a crowded-text placement: at 150 percent text or more, neither the full nor the small
// bottom button fits in the released bar height, and putting the button into the visible settings costs even more.
// The bottom bar may then keep the cheaper bottom placement, but never at 100 percent text and never by more than
// 30 px. Anything else, any wider page overflow, any narrower spectrogram channel box and any taller top bar fails.
const CROWDED_TEXT_MAX_COST_PX = 30;
function crowdedTextPlacementAllowance(row) {
  const opener = row.opener;
  const last = opener?.last ?? {};
  if (!opener || opener.place !== 'bottom' || opener.fits || row.scale < 1.5) return null;
  const nums = ['baseHeadH', 'baseBarH', 'fullH', 'bottomCompactH', 'topH'];
  if (nums.some((key) => typeof last[key] !== 'number')) return null;
  const decisionCost = row.headH - last.baseHeadH;
  const topCost = last.topH - last.baseBarH;
  const fullCost = last.fullH - last.baseHeadH;
  const compactCost = last.bottomCompactH - last.baseHeadH;
  if (decisionCost <= 0.5 || decisionCost > CROWDED_TEXT_MAX_COST_PX + 0.01) return null;
  if (fullCost <= 0.5 || compactCost <= 0.5 || topCost <= 0.5 || topCost <= decisionCost) return null;
  if (row.headDelta === null || Math.abs(decisionCost - row.headDelta) > 0.5) return null;
  if (row.traceDelta === null || row.traceDelta < -row.headDelta - 0.5) return null;
  return { cost: decisionCost, topCost };
}

// Measured once from a real build of 4bdc432e (release 0.1.16) on a runner: the long-256 file at 200 percent text
// and 1440 px with sensitivity 10 chosen. The quick check uses this fixed number because CI does not build the
// released version in every run. Hidden rows do not change the released bar, so the same base applies to each hidden state.
const QUICK_BASE_HEIGHTS_0116 = new Map([
  ['long-256|true|2|1440', { headH: 98, topH: 253.75, traceH: 303.25, specW: 240, overflow: 0, scaleText: 'Sensitivity 10 µV/mm nominal · Window 2 s', tracesW: 888 }],
]);
function fixedQuickBase(scenario, sensitivity, scale, width) {
  return QUICK_BASE_HEIGHTS_0116.get(`${scenario.id}|${sensitivity}|${scale}|${width}`) ?? null;
}

// The honest sweep walks the sleep sample through the states a person reaches with the real selects: nothing
// chosen, sensitivity 10, paper speed 30, both. Base and head pages resize side by side so every number of the
// pair comes from the same width, text size and state. A row fails when the head squeezes the spectrogram
// channel name narrower than the released build shows it, or when either bar grows taller beyond the named crowded-text limit below.
const sweepStates = [
  { id: 'plain', sensitivity: '', span: '30' },
  { id: 'sens10', sensitivity: '10', span: '30' },
  { id: 'both', sensitivity: '10', span: 'mm30' },
  { id: 'paper30', sensitivity: '', span: 'mm30' },
];

async function chooseState(page, state) {
  await page.selectOption('#sensitivity', state.sensitivity);
  await settle(page);
  await page.selectOption('#span', state.span);
  await settle(page);
  await ready(page);
  await settle(page);
}


async function runSweep(browser, baseUrl, headUrl) {
  const scenarios = full ? scenariosFull.slice(0, 1) : scenariosQuick;
  const widths = full ? widthsFull : widthsQuick;
  const scales = full ? scalesFull : scalesQuick;
  const rows = [];
  const failures = [];
  const allowedCrowdedText = [];
  if (full) {
    const scenario = scenarios[0];
    const headBuild = await prepareBuild(browser, headUrl, scenario);
    const baseBuild = baseUrl ? await prepareBuild(browser, baseUrl, scenario) : null;
    for (const scale of scales) {
      for (const page of [headBuild.page, baseBuild?.page].filter(Boolean)) {
        await page.setViewportSize({ width: 1440, height: 800 });
        await page.evaluate((n) => { document.documentElement.style.fontSize = `${16 * n}px`; }, scale);
        await settle(page);
      }
      for (const state of sweepStates) {
        await Promise.all([headBuild.page, baseBuild?.page].filter(Boolean).map((page) => chooseState(page, state)));
        for (const width of widths) {
          await Promise.all([headBuild.page, baseBuild?.page].filter(Boolean).map(async (page) => {
            await page.setViewportSize({ width, height: 800 });
            await setPanelForWidth(page, width);
            await settle(page);
            await windowSettled(page).catch(() => {});
            await settle(page);
          }));
          const [head, base] = await Promise.all([measureClean(headBuild.page), baseBuild ? measureClean(baseBuild.page) : null]);
          const row = {
            scenario: scenario.id,
            state: state.id,
            sensitivity: state.sensitivity !== '',
            scale,
            hidden: 'nothing',
            width,
            headH: head.headH,
            traceH: head.traceH,
            topH: head.topH,
            specW: head.specW,
            scaleText: head.scaleText,
            tracesW: head.tracesW,
            baseScaleText: base?.scaleText ?? null,
            baseTracesW: base?.tracesW ?? null,
            baseHeadH: base?.headH ?? null,
            baseTraceH: base?.traceH ?? null,
            baseTopH: base?.topH ?? null,
            baseSpecW: base?.specW ?? null,
            headDelta: base ? head.headH - base.headH : null,
            traceDelta: base ? head.traceH - base.traceH : null,
            topDelta: base ? head.topH - base.topH : null,
            specDelta: base ? head.specW - base.specW : null,
            opener: head.opener,
            overflow: head.overflow,
            baseOverflow: base?.overflow ?? null,
          };
          rows.push(row);
          const crowdedAllowance = crowdedTextPlacementAllowance(row);
          if (crowdedAllowance) {
            row.crowdedTextCost = crowdedAllowance;
            allowedCrowdedText.push(row);
          }
          const badCompare = base && (((row.headDelta > 0.5 || row.traceDelta < -0.5) && !crowdedAllowance) || row.topDelta > 0.5 || row.specDelta < -0.5);
          const intrinsicOverflow = typeof head.opener?.last?.baseOverflow === 'number' ? head.opener.last.baseOverflow : 0;
          const overflowBase = base?.overflow ?? intrinsicOverflow;
          const overlapsTraces = head.opener && head.button.bottom > head.traces.top + 0.5 && head.button.top < head.traces.bottom - 0.5;
          const badOwn = head.overflow > overflowBase + 0.5 || overlapsTraces || (head.opener && !head.opener.fits && !crowdedAllowance);
          if (badCompare || badOwn) failures.push(row);
        }
      }
    }
    writeFileSync(join(out, 'height-sweep.tsv'), sweepTsv(rows));
    for (const r of failures) {
      if (!r.textLogged) {
        r.textLogged = 1;
        console.log(`SWEEPFAIL ${r.state} x${r.scale} @${r.width} hidden=${r.hidden}: head ${r.headH} base ${r.baseHeadH} opener ${r.opener?.place}/${r.opener?.mode} | headText="${r.scaleText}" (${r.tracesW}) | baseText="${r.baseScaleText}" (${r.baseTracesW})`);
      }
    }

    console.log(`sweep ${scenario.id}: ${rows.length} rows, ${failures.length} failures so far`);
    await headBuild.context.close();
    if (baseBuild) await baseBuild.context.close();
    return { rows, failures, allowedCrowdedText };
  }
  for (const scenario of scenarios) {
    const headBuild = await prepareBuild(browser, headUrl, scenario);
    const baseBuild = baseUrl ? await prepareBuild(browser, baseUrl, scenario) : null;
    for (const sensitivity of [false, true]) {
      for (const scale of scales) {
        for (const page of [headBuild.page, baseBuild?.page].filter(Boolean)) {
          await page.setViewportSize({ width: 1440, height: 800 });
          await page.selectOption('#sensitivity', sensitivity ? '10' : '');
          await page.evaluate((n) => { document.documentElement.style.fontSize = `${16 * n}px`; }, scale);
          await settle(page);
        }
        const baseByWidth = new Map();
        for (const hiddenMode of hiddenModes) {
          if (hiddenMode === 'nothing') await showEveryRow(headBuild.page);
          else await setHiddenMode(headBuild.page, hiddenMode === 'one' ? 'one' : 'all-but-one');
          for (const width of widths) {
            await headBuild.page.setViewportSize({ width, height: 800 });
            await setPanelForWidth(headBuild.page, width);
            await settle(headBuild.page);
            await windowSettled(headBuild.page).catch(() => {});
            await settle(headBuild.page);
            const head = await measureClean(headBuild.page);
            let base = baseByWidth.get(width);
            if (baseBuild && !base) {
              await baseBuild.page.setViewportSize({ width, height: 800 });
              await setPanelForWidth(baseBuild.page, width);
              await settle(baseBuild.page);
              await windowSettled(baseBuild.page).catch(() => {});
              await settle(baseBuild.page);
              base = await measureClean(baseBuild.page);
              baseByWidth.set(width, base);
            }
            if (!base) base = fixedQuickBase(scenario, sensitivity, scale, width);
            const row = {
              scenario: scenario.id,
              state: sensitivity ? 'sens10' : 'plain',
              sensitivity,
              scale,
              hidden: hiddenMode,
              width,
              headH: head.headH,
              traceH: head.traceH,
              topH: head.topH,
              specW: head.specW,
              scaleText: head.scaleText,
              tracesW: head.tracesW,
              baseScaleText: base?.scaleText ?? null,
              baseTracesW: base?.tracesW ?? null,
              baseHeadH: base?.headH ?? null,
              baseTraceH: base?.traceH ?? null,
              baseTopH: base?.topH ?? null,
              baseSpecW: base?.specW ?? null,
              headDelta: base ? head.headH - base.headH : null,
              traceDelta: base ? head.traceH - base.traceH : null,
              topDelta: base ? head.topH - base.topH : null,
              specDelta: base ? head.specW - base.specW : null,
              opener: head.opener,
              overflow: head.overflow,
              baseOverflow: base?.overflow ?? null,
            };
            rows.push(row);
            const crowdedAllowance = crowdedTextPlacementAllowance(row);
            if (crowdedAllowance) {
              row.crowdedTextCost = crowdedAllowance;
              allowedCrowdedText.push(row);
            }
            const badCompare = base && (((row.headDelta > 0.5 || row.traceDelta < -0.5) && !crowdedAllowance) || row.topDelta > 0.5 || row.specDelta < -0.5);
            const intrinsicOverflow = typeof head.opener?.last?.baseOverflow === 'number' ? head.opener.last.baseOverflow : 0;
            const overflowBase = base?.overflow ?? intrinsicOverflow;
            const overlapsTraces = head.opener && head.button.bottom > head.traces.top + 0.5 && head.button.top < head.traces.bottom - 0.5;
            const badOwn = head.overflow > overflowBase + 0.5 || overlapsTraces || (head.opener && !head.opener.fits && !crowdedAllowance);
            if (badCompare || badOwn) failures.push(row);
          }
        }
      }
    }
    await showEveryRow(headBuild.page).catch(() => {});
    await headBuild.context.close();
    if (baseBuild) await baseBuild.context.close();
    writeFileSync(join(out, 'height-sweep.tsv'), sweepTsv(rows));
    for (const r of failures) {
      if (!r.textLogged) {
        r.textLogged = 1;
        console.log(`SWEEPFAIL ${r.state} x${r.scale} @${r.width} hidden=${r.hidden}: head ${r.headH} base ${r.baseHeadH} opener ${r.opener?.place}/${r.opener?.mode} | headText="${r.scaleText}" (${r.tracesW}) | baseText="${r.baseScaleText}" (${r.baseTracesW})`);
      }
    }

    console.log(`sweep ${scenario.id}: ${rows.length} rows, ${failures.length} failures so far`);
  }
  return { rows, failures, allowedCrowdedText };
}

async function runPhoneBaseCheck(browser, headUrl) {
  const expected = new Map([
    [360, { headH: 68, topH: 102 }],
    [375, { headH: 30, topH: 102 }],
    [390, { headH: 30, topH: 102 }],
    [414, { headH: 30, topH: 87 }],
  ]);
  const context = await browser.newContext({ viewport: { width: 1440, height: 800 }, deviceScaleFactor: 1, reducedMotion: 'reduce' });
  const page = await context.newPage();
  const rows = [];
  const failures = [];
  try {
    await page.goto(headUrl, { waitUntil: 'domcontentloaded' });
    await page.evaluate(() => document.fonts.ready);
    await openScenario(page, scenariosFull[0]);
    for (const [width, base] of expected) {
      await page.setViewportSize({ width, height: 700 });
      await setPanelForWidth(page, width);
      await settle(page);
      await ready(page);
      await settle(page);
      const state = await measure(page);
      const row = { width, baseHeadH: base.headH, baseTopH: base.topH, headH: state.headH, topH: state.topH, opener: state.opener };
      rows.push(row);
      const ok = state.headH <= base.headH + 0.5 && state.topH <= base.topH + 0.5;
      console.log(`${ok ? 'PASS' : 'FAIL'} phone base ${width}: opener ${state.opener?.place}/${state.opener?.mode}, bottom ${state.headH}/${base.headH}, top ${state.topH}/${base.topH}`);
      if (!ok) failures.push(row);
    }
  } finally {
    await context.close();
  }
  writeFileSync(join(out, 'phone-base-check.json'), JSON.stringify({ rows, failures }, null, 2));
  return failures;
}

async function runShots(browser, headUrl) {
  const widths = [1440, 1024, 875, 770, 400];
  const scenario = scenariosFull[0];
  const context = await browser.newContext({ viewport: { width: 1440, height: 800 }, deviceScaleFactor: 1, reducedMotion: 'reduce' });
  const page = await context.newPage();
  await page.goto(headUrl, { waitUntil: 'domcontentloaded' });
  await page.evaluate(() => document.fonts.ready);
  await openScenario(page, scenario);
  for (const hidden of [false, true]) {
    await page.setViewportSize({ width: 1440, height: 800 });
    if (hidden) await setHiddenMode(page, 'one');
    else await showEveryRow(page).catch(() => {});
    for (const width of widths) {
      await page.setViewportSize({ width, height: width <= 414 ? 700 : 800 });
      await setPanelForWidth(page, width);
      await chooseSensitivity(page, width === 1024 || width === 875 ? '10' : '');
      await settle(page);
      await ready(page);
      await settle(page);
      await page.screenshot({ path: join(out, `${width}-sleep-${hidden ? 'one-hidden' : 'nothing-hidden'}.png`), fullPage: false });
    }
  }
  await context.close();
}

const headServer = await serve(headDist);
const baseServer = baseDist ? await serve(baseDist) : null;
const headPort = headServer.address().port;
const basePort = baseServer?.address().port;
const launch = process.env.LEADLINE_BUNDLED_CHROMIUM === '1' ? { headless: true } : { channel: 'chrome', headless: true };
const browser = await chromium.launch(launch);
let failures = [];
try {
  if (shots) await runShots(browser, `http://127.0.0.1:${headPort}/`);
  else {
    const result = await runSweep(browser, baseServer ? `http://127.0.0.1:${basePort}/` : null, `http://127.0.0.1:${headPort}/`);
    const phoneFailures = full ? [] : await runPhoneBaseCheck(browser, `http://127.0.0.1:${headPort}/`);
    failures = result.failures.concat(phoneFailures);
    writeFileSync(join(out, 'height-sweep.tsv'), sweepTsv(result.rows));
    const worst = { head: -Infinity, trace: Infinity, top: -Infinity };
    for (const r of result.rows) {
      if (r.headDelta !== null) worst.head = Math.max(worst.head, r.headDelta);
      if (r.traceDelta !== null) worst.trace = Math.min(worst.trace, r.traceDelta);
      if (r.topDelta !== null) worst.top = Math.max(worst.top, r.topDelta);
    }
    const at100 = result.rows.filter((r) => r.scale === 1 && r.opener);
    const inSettings = at100.filter((r) => r.opener.place === 'top');
    const phonesPlain = inSettings.filter((r) => r.width >= 360 && r.width <= 430 && (r.state === 'plain' || r.state === undefined && !r.sensitivity));
    const laptopsPlain = inSettings.filter((r) => r.width >= 1280 && r.width <= 1440 && (r.state === 'plain' || r.state === undefined && !r.sensitivity));
    const summary = {
      mode: full ? 'full' : 'quick',
      rows: result.rows.length,
      failures: failures.length,
      worst,
      settingsAt100: { rows: inSettings.length, of: at100.length, widths: [...new Set(inSettings.map((r) => `${r.state}:${r.width}`))].slice(0, 60) },
      phonesPlainInSettings: phonesPlain.map((r) => r.width),
      laptopsPlainInSettings: laptopsPlain.map((r) => r.width),
      allowedCrowdedText: (result.allowedCrowdedText ?? []).map((r) => ({ scenario: r.scenario, state: r.state, scale: r.scale, hidden: r.hidden, width: r.width, cost: r.crowdedTextCost.cost, topCost: r.crowdedTextCost.topCost })),
      firstFailures: failures.slice(0, 12),
    };
    writeFileSync(join(out, 'height-summary.json'), JSON.stringify(summary, null, 2));
    console.log(JSON.stringify(summary));
  }
} finally {
  await browser.close();
  headServer.close();
  baseServer?.close();
}
if (failures.length) process.exit(1);
