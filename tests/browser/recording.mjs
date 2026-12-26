// Run after npm run build and npx playwright-core install chromium.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { chromium } from 'playwright-core';
import { preview } from 'vite';

let browser, server;
before(async () => {
  server = await preview({ logLevel: 'error' });
  browser = await chromium.launch();
});
after(async () => {
  await browser?.close();
  await server?.close();
});

async function recording(t, viewport = { width: 1280, height: 800 }) {
  const page = await browser.newPage({ viewport });
  t.after(() => page.close());
  await page.goto(server.resolvedUrls.local[0]);
  return page;
}

test('a rejected font load does not stop a recording from opening', async (t) => {
  const page = await recording(t);
  const state = await page.evaluate(async () => {
    document.fonts.load = async () => { throw new Error('font unavailable'); };
    const api = window.__leadline;
    await api.openSample('motor');
    if (api.state.channels.length) await api.whenIdle();
    return [api.ready, api.state.channels.length, document.getElementById('viewer').hidden];
  });
  assert.deepEqual(state, [true, 64, false]);
});

for (const id of ['traces-wrap', 'depth']) {
  test(`${id} ignores a second finger until the first drag ends`, async (t) => {
    const page = await recording(t);
    const [start, afterSecond, afterFirst] = await page.evaluate(async (id) => {
      const api = window.__leadline;
      await api.openSample('sleep');
      await api.whenIdle();
      const el = document.getElementById(id);
      const rect = el.getBoundingClientRect();
      // Synthetic pointers do not have native capture.
      el.setPointerCapture = () => {};
      const send = (type, pointerId, x) => el.dispatchEvent(new PointerEvent(type, {
        pointerId, pointerType: 'touch', clientX: rect.left + x * rect.width,
      }));
      send('pointerdown', 1, 0.5);
      const start = api.state.start;
      send('pointerdown', 2, 0.8);
      send('pointermove', 2, 0.6);
      send('pointerup', 2, 0.6);
      const afterSecond = api.state.start;
      send('pointermove', 1, 0.25);
      send('pointerup', 1, 0.25);
      return [start, afterSecond, api.state.start];
    }, id);
    assert.equal(afterSecond, start);
    assert.notEqual(afterFirst, start);
  });
}

test('expanded controls leave traces and the sleep chart reachable in landscape', async (t) => {
  const page = await recording(t, { width: 667, height: 320 });
  await page.click('.start-samples [data-sample="sleep"]');
  await page.waitForFunction(() => window.__leadline.ready);
  await page.click('#settings-toggle');
  const visible = await page.evaluate(() => {
    const traces = document.getElementById('traces-wrap').getBoundingClientRect();
    const chart = document.getElementById('chart').getBoundingClientRect();
    const controls = document.getElementById('controls').getBoundingClientRect();
    return Math.min(traces.bottom, chart.top) - Math.max(traces.top, controls.bottom);
  });
  assert.ok(visible >= 100, `${visible} px available for traces above the chart`);
  await page.locator('#chart').evaluate((el) => el.scrollIntoView());
  assert.ok(await page.locator('#chart').evaluate((el) => el.getBoundingClientRect().bottom <= innerHeight + 1));
});

test('the offer to open a short recording can scroll to Dismiss in a small window', async (t) => {
  const page = await recording(t, { width: 360, height: 320 });
  await page.click('.start-samples [data-sample="motor"]');
  await page.waitForFunction(() => window.__leadline.ready);
  const bytes = readFileSync('public/samples/S001R03.edf');
  await page.setInputFiles('#file-input', {
    name: 'cut-short.edf', mimeType: 'application/octet-stream', buffer: bytes.subarray(0, Math.floor(bytes.length * 0.6)),
  });
  const dismiss = page.getByRole('button', { name: 'Dismiss', exact: true });
  await dismiss.waitFor();
  assert.ok(await page.locator('#busy').evaluate((box) =>
    box.getBoundingClientRect().bottom <= box.parentElement.getBoundingClientRect().bottom
  ), 'the message fits inside the viewer');
  await dismiss.click();
  assert.ok(await page.locator('#busy').isHidden());
});

test('the vertical wheel scrolls a short page over the traces without moving through time', async (t) => {
  const page = await recording(t, { width: 667, height: 320 });
  await page.click('.start-samples [data-sample="sleep"]');
  await page.waitForFunction(() => window.__leadline.ready);
  const traces = page.locator('#traces-wrap');
  await traces.hover();
  const start = await page.evaluate(() => window.__leadline.state.start);
  await page.mouse.wheel(0, 100);
  await page.waitForFunction((start) => scrollY > 0 || window.__leadline.state.start !== start, start);
  assert.equal(await page.evaluate(() => window.__leadline.state.start), start);
  assert.ok(await page.evaluate(() => scrollY > 0));

  await traces.hover();
  await page.mouse.wheel(100, 0);
  await page.waitForFunction((start) => window.__leadline.state.start > start, start);

  await page.setViewportSize({ width: 1280, height: 800 });
  await traces.hover();
  const later = await page.evaluate(() => window.__leadline.state.start);
  await page.mouse.wheel(0, 100);
  await page.waitForFunction((later) => window.__leadline.state.start > later, later);
});

test('the recording still fits and the wheel still moves time after the window gets shorter', async (t) => {
  const page = await recording(t, { width: 1280, height: 900 });
  await page.click('.start-samples [data-sample="sleep"]');
  await page.waitForFunction(() => window.__leadline.ready);
  await page.setViewportSize({ width: 1280, height: 700 });
  await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
  const [traces, chart] = await page.evaluate(() => [
    document.getElementById('traces-wrap').getBoundingClientRect().bottom,
    document.getElementById('chart').getBoundingClientRect().top,
  ]);
  assert.ok(traces <= chart + 1, `traces end at ${traces}, the chart starts at ${chart}`);
  await page.locator('#traces-wrap').hover();
  const start = await page.evaluate(() => window.__leadline.state.start);
  await page.mouse.wheel(0, 100);
  await page.waitForFunction((start) => window.__leadline.state.start > start, start);
});

test('many channels scroll inside the traces, together with their names', async (t) => {
  const page = await recording(t, { width: 1440, height: 900 });
  await page.click('.start-samples [data-sample="motor"]');
  await page.waitForFunction(() => window.__leadline.ready);
  await page.locator('#traces-wrap').hover();
  await page.mouse.wheel(0, 100);
  await page.waitForFunction(() => document.getElementById('traces-wrap').scrollTop > 0 || scrollY > 0);
  const [pageScroll, rows, names] = await page.evaluate(() => {
    const wrap = document.getElementById('traces-wrap');
    const first = document.querySelector('.row-label');
    return [scrollY, wrap.scrollTop, wrap.getBoundingClientRect().top - first.getBoundingClientRect().top];
  });
  assert.equal(pageScroll, 0);
  const inside = await page.evaluate(() => {
    const wrap = document.getElementById('traces-wrap');
    const busy = document.getElementById('busy');
    wrap.scrollTop = wrap.scrollHeight;
    busy.hidden = false;
    const [a, b] = [wrap.getBoundingClientRect(), busy.getBoundingClientRect()];
    return b.top >= a.top && b.right <= a.right && b.bottom < a.top + 100 && b.left > a.left + a.width / 2;
  });
  assert.ok(inside, 'the note stays at the top right of the traces');
  assert.ok(Math.abs(rows - names) <= 1);
});
