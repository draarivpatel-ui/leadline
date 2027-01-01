// Measures the built app in fresh Chromium profiles at browser text sizes 100, 150 and 200 percent.
// Writes JSON, a compact Markdown table and selected review pictures. Usage: node tests/browser/reflow-audit.mjs outDir
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { preview } from 'vite';
import { chromium } from 'playwright-core';

const out = process.argv[2] ?? 'reflow-audit-out';
mkdirSync(out, { recursive: true });
const phase = process.env.REFLOW_PHASE || 'run';
const PORT = 5199;
const ORIGIN = `http://localhost:${PORT}`;
const server = await preview({ preview: { port: PORT, strictPort: true }, logLevel: 'error' });
const browser = await chromium.launch({ channel: 'chrome', headless: true });
const states = [];
const runNotes = [];
const coverNotes = [];

const widths = [
  { key: '320', width: 320, height: 640 },
  { key: '390', width: 390, height: 844 },
  { key: '768', width: 768, height: 1024 },
  { key: '1024', width: 1024, height: 768 },
  { key: '1440', width: 1440, height: 900 },
];
const combos = [];
for (const w of widths) {
  for (const [label, fontSize] of [['100', 16], ['150', 24], ['200', 32]]) {
    combos.push({ ...w, key: `${w.key}-${label}`, text: label, fontSize, dsf: 1 });
  }
}
combos.push({ key: 'zoom400', width: 320, height: 256, dsf: 4, text: '100 at 400 percent zoom of 1280', fontSize: 16, zoom: true });
const onlyGroup = process.env.AUDIT_GROUP || '';
const activeCombos = onlyGroup ? combos.filter((c) => onlyGroup === 'zoom' ? c.zoom : c.key.startsWith(`${onlyGroup}-`)) : combos;

const captureStates = new Set(['empty', 'refused', 'sample', 'settings', 'montage-open', 'filter-open', 'marks', 'power-empty', 'power-result', 'file', 'spectrogram', 'saved-picture']);
const smallCaptureStates = new Set(['sample', 'settings', 'power-result', 'file', 'spectrogram']);
function wantsCapture(combo, state) {
  if (combo.key === '1024-200') return captureStates.has(state);
  if (['320-200', '390-200', '768-200', 'zoom400'].includes(combo.key)) return smallCaptureStates.has(state);
  if (combo.key === '1024-100') return ['sample', 'file'].includes(state);
  return false;
}

const settle = async (page) => {
  await page.evaluate(() => window.__leadline?.state?.info ? window.__leadline.whenIdle() : null);
  await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
};
const ready = async (page) => {
  await page.waitForFunction(() => window.__leadline?.ready, null, { timeout: 90000 });
  await settle(page);
};

function inspectInPage() {
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const isShown = (el) => {
    if (!(el instanceof Element)) return false;
    const cs = getComputedStyle(el);
    if (cs.display === 'none' || cs.visibility === 'hidden' || Number(cs.opacity) === 0) return false;
    const r = el.getBoundingClientRect();
    return r.width > 0.5 && r.height > 0.5;
  };
  const nameOf = (el) => {
    const text = (el.innerText || el.textContent || el.getAttribute('aria-label') || el.getAttribute('placeholder') || '').replace(/\s+/g, ' ').trim();
    return [el.tagName.toLowerCase(), el.id ? `#${el.id}` : '', el.className && typeof el.className === 'string' ? '.' + el.className.trim().split(/\s+/).slice(0, 2).join('.') : '', text.slice(0, 60)].filter(Boolean).join(' ');
  };
  const rectOf = (r) => [r.left, r.top, r.width, r.height].map((x) => Math.round(x * 10) / 10);
  const doc = document.documentElement;
  const body = document.body;
  const overflowX = Math.max(doc.scrollWidth, body?.scrollWidth ?? 0) - vw;
  const measurer = document.createElement('canvas').getContext('2d');

  const controlRows = [];
  const controls = [...document.querySelectorAll('button, select, input')].filter((el) => isShown(el) && el.type !== 'hidden' && !['checkbox', 'radio'].includes(el.type));
  for (const el of controls) {
    const cs = getComputedStyle(el);
    const r = el.getBoundingClientRect();
    const fontSize = Number.parseFloat(cs.fontSize) || 16;
    const lineHeight = cs.lineHeight === 'normal' ? fontSize * 1.2 : Number.parseFloat(cs.lineHeight) || fontSize * 1.2;
    const padY = (Number.parseFloat(cs.paddingTop) || 0) + (Number.parseFloat(cs.paddingBottom) || 0);
    const innerH = el.clientHeight - padY;
    const singleLine = el.tagName === 'SELECT' && !el.multiple || el.tagName === 'INPUT' || getComputedStyle(el).whiteSpace === 'nowrap';
    let horizontal = false;
    if (el.tagName === 'SELECT' && !el.multiple) {
      const text = el.selectedOptions?.[0]?.textContent ?? '';
      measurer.font = `${cs.fontStyle} ${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily}`;
      const padX = (Number.parseFloat(cs.paddingLeft) || 0) + (Number.parseFloat(cs.paddingRight) || 0);
      horizontal = measurer.measureText(text).width > el.clientWidth - padX + 1;
    } else if ((el.tagName === 'BUTTON' && cs.whiteSpace === 'nowrap') || el.tagName === 'INPUT') {
      horizontal = el.scrollWidth > el.clientWidth + 1 && ['hidden', 'clip'].includes(cs.overflowX);
    }
    const vertical = singleLine && lineHeight > innerH + 1;
    if (vertical || horizontal) {
      controlRows.push({ el: nameOf(el), vertical, horizontal, box: rectOf(r), innerH: Math.round(innerH * 10) / 10, line: Math.round(lineHeight * 10) / 10 });
    }
  }

  const clippedText = [];
  const textCandidates = [...document.querySelectorAll('.field > span, .scale-line, .local, .nodx, .clock, .facts dt, .facts dd, .ann-list .text, .ann-status, .power-status, .power-meta, .power-note, .start-inner h1, .start-samples b, .start-samples span, .tabs [role="tab"], .menu-list b, .menu-list span')];
  for (const el of textCandidates) {
    if (!isShown(el)) continue;
    const cs = getComputedStyle(el);
    const cutX = el.scrollWidth > el.clientWidth + 1 && (cs.overflowX === 'hidden' || cs.textOverflow === 'ellipsis' || cs.whiteSpace === 'nowrap');
    const cutY = el.scrollHeight > el.clientHeight + 1 && ['hidden', 'clip'].includes(cs.overflowY);
    if (cutX || cutY) clippedText.push({ el: nameOf(el), x: cutX, y: cutY, box: rectOf(el.getBoundingClientRect()), scroll: [el.scrollWidth, el.clientWidth, el.scrollHeight, el.clientHeight] });
  }

  const pairs = [];
  const overlapIn = (containerSel, itemSel) => {
    const items = [...document.querySelectorAll(itemSel)].filter(isShown);
    for (let i = 0; i < items.length; i++) {
      for (let j = i + 1; j < items.length; j++) {
        const a = items[i].getBoundingClientRect();
        const b = items[j].getBoundingClientRect();
        const x = Math.min(a.right, b.right) - Math.max(a.left, b.left);
        const y = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
        if (x > 1 && y > 1) pairs.push(`${containerSel}: ${nameOf(items[i])} / ${nameOf(items[j])}`);
      }
    }
  };
  overlapIn('.bar', '.bar > *');
  overlapIn('.controls', '.controls > .field');
  overlapIn('.tabs', '.tabs > *');
  overlapIn('.chart-head', '.chart-head > *');

  const focusableSelector = 'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';
  const outside = [];
  const smallTargets = [];
  for (const el of [...document.querySelectorAll(focusableSelector)].filter(isShown)) {
    let measure = el;
    if ((el.type === 'checkbox' || el.type === 'radio') && el.closest('label')) measure = el.closest('label');
    const r = measure.getBoundingClientRect();
    if (r.left < -1 || r.right > vw + 1) outside.push({ el: nameOf(el), box: rectOf(r) });
    if (r.width < 23.5 || r.height < 23.5) smallTargets.push({ el: nameOf(el), box: rectOf(r) });
  }

  const tabs = document.querySelector('.tabs');
  const fileTab = document.getElementById('tab-file');
  const tabsBox = tabs?.getBoundingClientRect();
  const fileBox = fileTab?.getBoundingClientRect();
  const visibleFocusableCount = [...document.querySelectorAll(focusableSelector)].filter(isShown).length;
  return {
    viewport: [vw, vh],
    rootFontPx: Number.parseFloat(getComputedStyle(document.documentElement).fontSize),
    overflowX,
    bodyOverflowX: (body?.scrollWidth ?? 0) - vw,
    controlCuts: controlRows,
    clippedText,
    overlaps: pairs,
    outside,
    smallTargets,
    tabs: tabs && fileTab ? {
      overflow: tabs.scrollWidth - tabs.clientWidth,
      fileInside: fileBox.left >= tabsBox.left - 1 && fileBox.right <= tabsBox.right + 1,
      fileBox: rectOf(fileBox),
      tabsBox: rectOf(tabsBox),
      panelOpen: !document.getElementById('panel').closest('.viewer')?.classList.contains('panel-hidden'),
    } : null,
    visibleFocusableCount,
    scroll: { x: window.scrollX, y: window.scrollY },
  };
}

function focusScanInPage() {
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const selector = 'a[href]:not([tabindex="-1"]), button:not([disabled]):not([tabindex="-1"]), input:not([disabled]):not([tabindex="-1"]), select:not([disabled]):not([tabindex="-1"]), textarea:not([disabled]):not([tabindex="-1"]), [tabindex]:not([tabindex="-1"])';
  const isShown = (el) => {
    const cs = getComputedStyle(el);
    const r = el.getBoundingClientRect();
    return cs.display !== 'none' && cs.visibility !== 'hidden' && r.width > 0.5 && r.height > 0.5;
  };
  const nameOf = (el) => {
    const text = (el.innerText || el.textContent || el.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim();
    return [el.tagName.toLowerCase(), el.id ? `#${el.id}` : '', text.slice(0, 45)].filter(Boolean).join(' ');
  };
  const all = [...document.querySelectorAll(selector)].filter(isShown);
  const annButtons = all.filter((el) => el.matches('#ann-list button'));
  const keepAnn = new Set([...annButtons.slice(0, 2), ...annButtons.slice(-2)]);
  const els = all.filter((el) => !el.matches('#ann-list button') || keepAnn.has(el));
  const savedX = window.scrollX;
  const savedY = window.scrollY;
  const savedPanes = [...document.querySelectorAll('.pane, .labels, .traces')].map((el) => [el, el.scrollTop]);
  const bad = [];
  let checked = 0;
  const scanOne = (el, dir) => {
    try { el.focus(); } catch { return; }
    checked++;
    const r = el.getBoundingClientRect();
    const cx = Math.max(0, Math.min(vw - 1, r.left + r.width / 2));
    const cy = Math.max(0, Math.min(vh - 1, r.top + r.height / 2));
    const hit = document.elementFromPoint(cx, cy);
    const covered = !!hit && hit !== el && !el.contains(hit) && !hit.contains(el);
    const visibleW = Math.min(r.right, vw) - Math.max(r.left, 0);
    const visibleH = Math.min(r.bottom, vh) - Math.max(r.top, 0);
    const enough = visibleW >= Math.min(24, r.width) - 0.5 && visibleH >= Math.min(24, r.height) - 0.5;
    const horizontalOut = r.left < -1 || r.right > vw + 1;
    if (!enough || covered || horizontalOut) {
      bad.push({ dir, el: nameOf(el), box: [r.left, r.top, r.width, r.height].map((x) => Math.round(x * 10) / 10), covered, visible: [Math.round(visibleW), Math.round(visibleH)], horizontalOut });
    }
  };
  for (const el of els) scanOne(el, 'forward');
  for (const el of [...els].reverse()) scanOne(el, 'back');
  window.scrollTo(savedX, savedY);
  for (const [el, top] of savedPanes) el.scrollTop = top;
  return { checked, badCount: bad.length, bad: bad.slice(0, 24) };
}

async function inspectState(page, combo, state, capture) {
  await settle(page);
  const metrics = await page.evaluate(inspectInPage);
  const focus = ['empty', 'sample', 'power-result', 'file'].includes(state) ? await page.evaluate(focusScanInPage) : null;
  const row = {
    combo: combo.key,
    width: combo.width,
    height: combo.height,
    text: combo.text,
    zoom: !!combo.zoom,
    state,
    metrics,
    focus,
    timings: { ...(page.timings ?? {}) },
    errors: page.errors ?? [],
    offOrigin: page.offOrigin ?? [],
  };
  states.push(row);
  console.log(`${combo.key} ${state}: overflow ${metrics.overflowX}, control cuts ${metrics.controlCuts.length}, text cuts ${metrics.clippedText.length}, tab overflow ${metrics.tabs?.overflow ?? 0}, focus bad ${focus?.badCount ?? '-'}`);
  if (capture) {
    const file = join(out, `${phase}-${combo.key}-${state}.png`);
    await page.screenshot({ path: file, scale: 'css' });
  }
  return row;
}

async function openPanelIfNeeded(page) {
  const open = await page.locator('#panel-open');
  if (await open.count() && await open.isVisible()) {
    const pressed = await open.getAttribute('aria-pressed');
    if (pressed !== 'true') {
      await open.click();
      await settle(page);
    }
  }
}

async function openSettings(page) {
  const toggle = page.locator('#settings-toggle');
  if (await toggle.isVisible()) {
    if ((await toggle.getAttribute('aria-expanded')) !== 'true') await toggle.click();
  }
  await settle(page);
}

async function runCombo(combo) {
  const context = await browser.newContext({
    viewport: { width: combo.width, height: combo.height },
    deviceScaleFactor: combo.dsf,
    reducedMotion: 'reduce',
    acceptDownloads: true,
  });
  const page = await context.newPage();
  page.errors = [];
  page.offOrigin = [];
  page.on('pageerror', (e) => page.errors.push(String(e)));
  page.on('console', (m) => { if (m.type() === 'error') page.errors.push(m.text()); });
  page.on('request', (r) => {
    if (!r.url().startsWith(ORIGIN) && !r.url().startsWith('blob:') && !r.url().startsWith('data:')) page.offOrigin.push(r.url());
  });
  page.timings = {};
  const cdp = await context.newCDPSession(page);
  let fontMethod = 'browser setting through CDP';
  try {
    await cdp.send('Page.setFontSizes', { fontSizes: { standard: combo.fontSize, fixed: combo.fontSize } });
  } catch (e) {
    fontMethod = `CDP font setting failed: ${e}`;
  }
  await page.goto(`${ORIGIN}/`);
  await page.evaluate(() => document.fonts.ready);
  let rootFont = await page.evaluate(() => Number.parseFloat(getComputedStyle(document.documentElement).fontSize));
  if (Math.abs(rootFont - combo.fontSize) > 0.6) {
    await page.evaluate((px) => { document.documentElement.style.fontSize = `${px}px`; }, combo.fontSize);
    rootFont = await page.evaluate(() => Number.parseFloat(getComputedStyle(document.documentElement).fontSize));
    fontMethod += '; root style fallback used';
  }
  runNotes.push({ combo: combo.key, fontMethod, rootFont });
  await settle(page);

  await inspectState(page, combo, 'empty', wantsCapture(combo, 'empty'));
  await page.click('#samples-btn');
  await inspectState(page, combo, 'menu-open', false);
  await page.keyboard.press('Escape');
  await page.mouse.click(2, 2);

  await page.setInputFiles('#file-input', { name: 'broken.edf', mimeType: 'application/octet-stream', buffer: Buffer.alloc(120) });
  await page.waitForFunction(() => !document.getElementById('start-error').hidden, null, { timeout: 20000 });
  await inspectState(page, combo, 'refused', wantsCapture(combo, 'refused'));

  const openStarted = Date.now();
  await page.click('.start-samples [data-sample="motor"]');
  await ready(page);
  page.timings.sampleOpenMs = Date.now() - openStarted;
  const specStarted = Date.now();
  try {
    await page.waitForFunction(() => window.__leadline.state.spec !== null || !document.getElementById('spec-empty').hidden, null, { timeout: 90000 });
    page.timings.spectrogramWaitMs = Date.now() - specStarted;
  } catch (e) {
    page.timings.spectrogramError = String(e);
  }
  await openPanelIfNeeded(page);
  await inspectState(page, combo, 'sample', wantsCapture(combo, 'sample'));

  await openSettings(page);
  await inspectState(page, combo, 'settings', wantsCapture(combo, 'settings'));
  let panelClosedForControls = false;
  const clickTopControl = async (selector, name) => {
    const covered = await page.evaluate((sel) => {
      const el = document.querySelector(sel);
      const panel = document.getElementById('panel');
      const r = el?.getBoundingClientRect();
      if (!el || !r || !r.width || !r.height) return null;
      const x = r.left + r.width / 2;
      const y = r.top + r.height / 2;
      if (x < 0 || x >= innerWidth || y < 0 || y >= innerHeight) return null;
      const hit = document.elementFromPoint(x, y);
      if (!hit || hit === el || el.contains(hit) || !panel.contains(hit)) return null;
      return (hit.textContent || hit.getAttribute('aria-label') || hit.tagName).trim().slice(0, 80);
    }, selector);
    if (covered) {
      coverNotes.push({ combo: combo.key, control: name, coveredBy: covered });
      await page.click('#panel-close');
      await settle(page);
      panelClosedForControls = true;
    }
    await page.click(selector);
  };
  const montage = page.locator('#montage');
  if (await montage.isEnabled()) {
    await clickTopControl('#montage', 'montage');
    await inspectState(page, combo, 'montage-open', wantsCapture(combo, 'montage-open'));
    await page.keyboard.press('Escape');
  }
  await clickTopControl('#hp', 'hp');
  await inspectState(page, combo, 'filter-open', wantsCapture(combo, 'filter-open'));
  await page.keyboard.press('Escape');
  if (panelClosedForControls) await openPanelIfNeeded(page);

  await page.click('#tab-ann');
  const stageBox = page.locator('#ann-stages');
  if ((await stageBox.count()) && (await stageBox.isVisible()) && !(await stageBox.isChecked())) await stageBox.click();
  await settle(page);
  await inspectState(page, combo, 'marks', wantsCapture(combo, 'marks'));

  const tabPowerCover = await page.evaluate(() => {
    const el = document.getElementById('tab-power');
    const r = el.getBoundingClientRect();
    if (!r.width || !r.height) return null;
    const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    if (!hit || hit === el || el.contains(hit)) return null;
    return (hit.textContent || hit.getAttribute('aria-label') || hit.tagName).trim().slice(0, 80);
  });
  if (tabPowerCover) {
    coverNotes.push({ combo: combo.key, control: 'tab-power', coveredBy: tabPowerCover });
    await page.evaluate(() => document.querySelector('.row-tools')?.classList.remove('show'));
  }
  await page.click('#tab-power');
  await inspectState(page, combo, 'power-empty', wantsCapture(combo, 'power-empty'));
  await page.fill('#za-start', '0');
  await page.fill('#za-end', '30');
  await page.fill('#zb-start', '30');
  await page.fill('#zb-end', '60');
  const powerStarted = Date.now();
  await page.click('#power-run');
  try {
    await page.waitForFunction(() => window.__leadline.state.power !== null || /could not|Stopped/.test(document.getElementById('power-status').textContent), null, { timeout: 90000 });
    page.timings.powerMs = Date.now() - powerStarted;
  } catch (e) {
    page.timings.powerError = String(e);
  }
  await inspectState(page, combo, 'power-result', wantsCapture(combo, 'power-result'));

  await page.click('#tab-file');
  await inspectState(page, combo, 'file', wantsCapture(combo, 'file'));

  await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
  await settle(page);
  await inspectState(page, combo, 'spectrogram', wantsCapture(combo, 'spectrogram'));

  let saved = '';
  try {
    const sheetOpen = await page.evaluate(() => {
      const panel = document.getElementById('panel');
      return getComputedStyle(panel).position === 'fixed' && !document.getElementById('viewer').classList.contains('panel-hidden');
    });
    if (sheetOpen) {
      await page.click('#panel-close');
      await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
      await settle(page);
    }
    const downloadPromise = page.waitForEvent('download', { timeout: 15000 }).then((d) => d, (e) => e);
    await page.click('#save-figure');
    const download = await downloadPromise;
    saved = download instanceof Error ? `download failed: ${download}` : download.suggestedFilename();
  } catch (e) {
    saved = `download failed: ${e}`;
  }
  const savedRow = await inspectState(page, combo, 'saved-picture', wantsCapture(combo, 'saved-picture'));
  savedRow.saved = saved;
  await context.close();
}

function summarize() {
  const byCombo = new Map();
  for (const row of states) {
    const key = row.combo;
    if (!byCombo.has(key)) byCombo.set(key, { rows: [], width: row.width, text: row.text, zoom: row.zoom });
    byCombo.get(key).rows.push(row);
  }
  const summaries = [...byCombo.values()].map((c) => {
    const worst = (pick) => Math.max(0, ...c.rows.map((r) => pick(r)));
    return {
      combo: c.rows[0].combo,
      width: c.width,
      text: c.text,
      zoom: c.zoom,
      states: c.rows.length,
      sideways: worst((r) => Math.max(r.metrics.overflowX, r.metrics.bodyOverflowX)),
      outside: worst((r) => r.metrics.outside.length),
      controlCuts: worst((r) => r.metrics.controlCuts.length),
      textCuts: worst((r) => r.metrics.clippedText.length),
      overlaps: worst((r) => r.metrics.overlaps.length),
      tabOverflow: worst((r) => r.metrics.tabs?.overflow ?? 0),
      focusBad: worst((r) => r.focus?.badCount ?? 0),
      smallTargets: worst((r) => r.metrics.smallTargets.length),
      errors: worst((r) => r.errors.length),
    };
  });
  return summaries;
}

try {
  for (const combo of activeCombos) await runCombo(combo);
} finally {
  await browser.close();
  await new Promise((r) => server.httpServer.close(r));
}

const summaries = summarize();
writeFileSync(join(out, 'reflow-audit.json'), JSON.stringify({ phase, runNotes, coverNotes, summaries, states }, null, 2));
const lines = [
  '# Leadline reflow audit',
  '',
  '| text or zoom | width | states | sideways px | outside | control cuts | text cuts | overlaps | tab overflow px | focus hidden | targets under 24 px | page errors |',
  '|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|',
];
for (const s of summaries) {
  lines.push(`| ${s.text} | ${s.width} | ${s.states} | ${s.sideways} | ${s.outside} | ${s.controlCuts} | ${s.textCuts} | ${s.overlaps} | ${s.tabOverflow} | ${s.focusBad} | ${s.smallTargets} | ${s.errors} |`);
}
lines.push('', 'Font setting notes:');
for (const n of runNotes) lines.push(`- ${n.combo}: ${n.fontMethod}; root ${n.rootFont}px`);
writeFileSync(join(out, 'reflow-audit.md'), `${lines.join('\n')}\n`);
console.log(`wrote ${states.length} state measurements to ${out}`);
