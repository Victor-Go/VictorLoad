// Download categories and tweet-named images, driven through src/background.js with a fake chrome API.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createFakeChrome, createStorage } from './helpers/fake-chrome.mjs';
import { categoriesFor, categoryName, mergeSettings } from '../src/shared.js';

const storage = createStorage({
  local: {
    settings: { uiLang: 'en', imgCatOn: true, imgCats: ['风景'], vidCatOn: false, vidCats: ['Clips'] },
  },
});
const downloads = [];
const capSaves = [];
let dlSeq = 0;

const fake = createFakeChrome({
  overrides: {
    ...storage.overrides,
    'runtime.sendMessage': async () => {},
    'tabs.sendMessage': async (_id, m) => void (m.type === 'cap-save' && capSaves.push(m)),
    'tabs.get': async (id) => ({ id, url: 'https://x.com/home', title: 'Home / X' }),
    'downloads.download': async (o) => (downloads.push(o), ++dlSeq),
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
const call = (msg, sender = {}) => new Promise((res) => onMessage(msg, sender, res));
const naming = fake.handlers['downloads.onDeterminingFilename'][0];
const image = {
  id: 'i:tw:abc',
  kind: 'image',
  source: 'site',
  title: '@alice A day at the lake',
  url: 'https://pbs.twimg.com/media/abc?format=jpg&name=orig',
  keys: ['tw:abc'],
};

test('a category is offered only for the kind it is turned on for', () => {
  const S = mergeSettings({ imgCatOn: true, imgCats: ['a', '..', 'x/y'], vidCats: ['b'] });
  assert.deepEqual(categoriesFor(S, 'image'), ['a']);
  assert.deepEqual(categoriesFor(S, 'video'), []);
  assert.equal(categoryName(' x/y. '), 'x y');
  assert.equal(categoryName('..'), '');
});

test('the page menu gets the image categories and a translated "no category"', async () => {
  assert.deepEqual(await call({ type: 'cat-menu', kind: 'image' }), { cats: ['风景'], none: 'No category' });
  assert.deepEqual((await call({ type: 'cat-menu', kind: 'video' })).cats, []);
});

test('a tweet image is named after its tweet and saved into the category folder', async () => {
  await call({ type: 'download', tabId: 1, entries: [{ item: image, q: 0, category: '风景' }] });
  assert.match(downloads.at(-1).filename, /^VictorLoad\/[^/]+\/风景\/@alice A day at the lake\.jpg$/);
});

test('an unknown category does not become a folder', async () => {
  await call({ type: 'download', tabId: 1, entries: [{ item: image, q: 0, category: '../x' }] });
  assert.match(downloads.at(-1).filename, /^VictorLoad\/[^/]+\/@alice A day at the lake\.jpg$/);
});

test('a recording the YouTube page saves is moved into the category folder', async () => {
  storage.store.local.settings = { ...storage.store.local.settings, vidCatOn: true };
  const item = {
    id: 'yt:abc',
    kind: 'video',
    source: 'site',
    title: 'My clip',
    keys: ['yt:abc'],
    qualities: [{ label: '720p', height: 720, type: 'capture', vgid: 'v', agid: 'a', ext: 'mp4', cov: 1, holes: 0 }],
  };
  await call({ type: 'download', tabId: 1, entries: [{ item, q: 0, category: 'Clips' }] });
  assert.equal(capSaves.at(-1).name, 'My clip');
  const suggestFor = (filename) =>
    new Promise((res) => {
      const async = naming({ url: 'blob:https://www.youtube.com/1-2', filename }, res);
      assert.equal(async, true);
    });
  assert.match((await suggestFor('My clip.mp4')).filename, /\/Clips\/My clip\.mp4$/);
  assert.match((await suggestFor('My clip.audio.webm')).filename, /\/Clips\/My clip\.audio\.webm$/);
  assert.equal(await suggestFor('Something else.mp4'), undefined);
});
