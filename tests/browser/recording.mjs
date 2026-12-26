// Run after npm run build and npx playwright-core install chromium.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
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
