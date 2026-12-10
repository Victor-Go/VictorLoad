// The page arrow on a streaming (blob:) player, driven through src/background.js with a fake chrome API.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createFakeChrome, createStorage } from './helpers/fake-chrome.mjs';

const storage = createStorage();
const fake = createFakeChrome({
  overrides: {
    ...storage.overrides,
    'runtime.sendMessage': async () => {},
    'tabs.sendMessage': async () => {},
    'tabs.get': async (id) => ({ id, url: 'https://tube.example/watch?id=1', title: 'My clip' }),
    'downloads.download': async () => {
      throw new Error('the page or the poster must not be downloaded');
    },
    'runtime.getContexts': async () => [],
    'scripting.getRegisteredContentScripts': async () => [],
  },
});
globalThis.chrome = fake.chrome;
globalThis.fetch = async () => {
  throw new Error('offline');
};
console.info = () => {};
console.warn = () => {};
await import('../src/background.js');

const onMessage = fake.handlers['runtime.onMessage'][0];
const call = (msg) => new Promise((res) => onMessage(msg, { tab: { id: 1 }, frameId: 0 }, res));
const poster = 'https://tube.example/poster.jpg';
const click = () => call({ type: 'quick-download', stream: true, keys: [poster, 'stream:https://tube.example/watch?id=1'] });

test('without a stream the arrow reports failure instead of saving the poster', async () => {
  await call({
    type: 'scan',
    pageUrl: 'https://tube.example/watch?id=1',
    title: 'My clip',
    images: [{ url: poster, thumb: poster, keys: [poster] }],
  });
  assert.equal((await click()).ok, false);
});

test('the arrow queues the HLS stream the page loaded', async () => {
  fake.handlers['webRequest.onResponseStarted'][0]({
    tabId: 1,
    statusCode: 200,
    type: 'xmlhttprequest',
    url: 'https://cdn.example/v/master.m3u8',
    responseHeaders: [{ name: 'Content-Type', value: 'application/vnd.apple.mpegurl' }],
  });
  await new Promise((r) => setTimeout(r, 50));
  assert.equal((await click()).ok, true);
  const [job] = Object.values(storage.store.session.hlsJobs);
  assert.equal(job.url, 'https://cdn.example/v/master.m3u8');
  assert.match(job.filename, /My clip\.ts$/);
});
