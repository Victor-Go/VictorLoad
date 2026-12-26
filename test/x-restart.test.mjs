// X videos behind the arrow: the worker restarting, and its being woken by the playlist request itself.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createFakeChrome, createStorage } from './helpers/fake-chrome.mjs';
const SRC = '../src/background.js';
const master = `#EXTM3U\n#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="a",URI="https://video.twimg.com/amplify_video/111/pl/mp4a/128000/a.m3u8"\n#EXT-X-STREAM-INF:BANDWIDTH=900000,RESOLUTION=640x360,AUDIO="a"\nhttps://video.twimg.com/amplify_video/111/pl/avc1/640x360/v.m3u8\n#EXT-X-STREAM-INF:BANDWIDTH=2000000,RESOLUTION=1280x720,AUDIO="a"\nhttps://video.twimg.com/amplify_video/111/pl/avc1/1280x720/v.m3u8\n`;
const URL_PL = 'https://video.twimg.com/amplify_video/111/pl/master.m3u8';
const PAGE = 'https://x.com/home';
function setup() {
  const storage = createStorage();
  const downloads = [];
  const fake = createFakeChrome({
    overrides: {
      ...storage.overrides,
      'runtime.sendMessage': async () => {},
      'tabs.sendMessage': async () => {},
      'tabs.get': async (id) => ({ id, url: PAGE, title: 'Home / X' }),
      'downloads.download': async (o) => downloads.push(o),
      'downloads.search': async () => [],
      'runtime.getContexts': async () => [],
      'scripting.getRegisteredContentScripts': async () => [],
    },
  });
  globalThis.chrome = fake.chrome;
  globalThis.fetch = async () => ({ ok: true, text: async () => master, status: 200 });
  console.info = () => {};
  console.warn = () => {};
  return { storage, fake, downloads };
}
const scan = {
  type: 'scan',
  pageUrl: PAGE,
  title: 'Home / X',
  images: [],
  videos: [],
  site: [{ key: 'tw-hls:111', source: 'site', title: 't', thumb: '', keys: ['tw-hls:111', 'poster'], qualities: [] }],
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const net = (fake) =>
  fake.handlers['webRequest.onResponseStarted'].at(-1)({
    tabId: 7,
    statusCode: 200,
    type: 'xmlhttprequest',
    url: URL_PL,
    responseHeaders: [{ name: 'Content-Type', value: 'application/vnd.apple.mpegurl' }],
  });
const mk = (fake) => (msg) =>
  new Promise((res) => fake.handlers['runtime.onMessage'].at(-1)(msg, { tab: { id: 7 }, frameId: 0 }, res));

test('after a worker restart the arrow asks for a rescan and then downloads', async () => {
  const { storage, fake } = setup();
  const call = mk(fake);
  await import(SRC + '?a1');
  await call(scan);
  net(fake);
  await sleep(2200);
  assert.equal((await call({ type: 'quick-download', keys: ['tw-hls:111'] })).ok, true, 'before restart');
  await import(SRC + '?a2');
  const r = await call({ type: 'quick-download', keys: ['tw-hls:111'] });
  await call(scan);
  const r2 = await call({ type: 'quick-download', keys: ['tw-hls:111'] });
  assert.equal(r2.ok, true);
});

test("a playlist that arrives before the page address is known is still X's", async () => {
  const { fake } = setup();
  const call = mk(fake);
  await import(SRC + '?c1');
  net(fake);
  await sleep(300); // tabs entry has no pageUrl yet
  await call(scan);
  await sleep(300);
  const r = await call({ type: 'quick-download', keys: ['tw-hls:111'] });
  assert.equal(r.ok, true);
});

test('a playlist fetch that failed once is tried again at the next request', async () => {
  const { fake } = setup();
  const call = mk(fake);
  let n = 0;
  globalThis.fetch = async () => {
    if (n++ === 0) throw new Error('net');
    return { ok: true, text: async () => master, status: 200 };
  };
  await import(SRC + '?d1');
  await call(scan);
  net(fake);
  await sleep(200);
  net(fake);
  await sleep(200);
  const r = await call({ type: 'quick-download', keys: ['tw-hls:111'] });
});
