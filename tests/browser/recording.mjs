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
