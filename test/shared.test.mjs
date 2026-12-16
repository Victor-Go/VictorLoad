import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  formatName,
  fmtDurName,
  normKey,
  pageKeyOf,
  safeName,
  mergeSettings,
  classifyImages,
  isMainVideo,
  DEFAULTS,
  isNewerVersion,
} from '../src/shared.js';

const vars = { tab: 'Hello World', name: 'clip_001', duration: '2m05s', resolution: '1080p' };

test('formatName expands the four placeholders', () => {
  assert.equal(formatName('{tab}', vars), 'Hello World');
  assert.equal(formatName('{name}', vars), 'clip_001');
  assert.equal(formatName('{tab} [{resolution}]', vars), 'Hello World [1080p]');
  assert.equal(formatName('{tab}_{duration}_{resolution}', vars), 'Hello World_2m05s_1080p');
});

test('formatName falls back to the tab title for an empty template', () => {
  assert.equal(formatName('', vars), 'Hello World');
  assert.equal(formatName(undefined, vars), 'Hello World');
});

test('formatName drops empty brackets and dangling separators', () => {
  assert.equal(formatName('{tab} [{resolution}] {duration}', { tab: 'T' }), 'T');
  assert.equal(formatName('{tab} - {duration}', { tab: 'T' }), 'T');
});

test('formatName removes characters that are illegal in file names', () => {
  assert.equal(formatName('{tab}', { tab: 'a/b:c?d*e' }), 'a b c d e');
});

test('formatName keeps long titles (up to 120 characters per value)', () => {
  assert.equal(formatName('{tab}', { tab: 'L'.repeat(130) }).length, 120);
});

test('fmtDurName', () => {
  assert.equal(fmtDurName(45), '45s');
  assert.equal(fmtDurName(332), '5m32s');
  assert.equal(fmtDurName(3723), '1h02m03s');
  assert.equal(fmtDurName(0), '');
  assert.equal(fmtDurName(NaN), '');
});

test('normKey: twitter media variants share one key', () => {
  assert.equal(normKey('https://pbs.twimg.com/media/ABC123?format=jpg&name=small'), 'tw:ABC123');
  assert.equal(normKey('https://pbs.twimg.com/media/ABC123.png'), 'tw:ABC123');
  assert.equal(normKey('https://example.com/a.jpg#frag'), 'https://example.com/a.jpg');
});

test('pageKeyOf: single-video pages', () => {
  assert.equal(pageKeyOf('https://www.youtube.com/watch?v=abc&t=5'), 'page:yt:abc');
  assert.equal(pageKeyOf('https://www.bilibili.com/video/BV1xx?p=2'), 'page:https://www.bilibili.com/video/BV1xx?p=2');
  assert.equal(pageKeyOf('https://www.bilibili.com/video/BV1xx?p=1'), 'page:https://www.bilibili.com/video/BV1xx');
});

test('safeName', () => {
  assert.equal(safeName('  a<b>c  '), 'a b c');
  assert.equal(safeName('x'.repeat(200), 10), 'xxxxxxxxxx');
  // truncation must not split an emoji or leave a trailing dot/space
  assert.equal(safeName('ab😀cd', 3), 'ab');
  assert.equal(safeName('abc. def', 4), 'abc');
  assert.equal(safeName('bad\ud83d'), 'bad');
  assert.equal(safeName('a\u0085b​c'), 'a b c');
  // Windows reserved device names
  assert.equal(safeName('CON'), '_CON');
  assert.equal(safeName('nul.txt'), '_nul.txt');
  assert.equal(formatName('{tab}', { tab: 'CON' }), '_CON');
});

test('classifyImages: size rules, site rules and tag-structure promotion', () => {
  const imgs = [
    { id: 1, w: 1200, h: 800, sig: 'gallery', keys: [] },
    { id: 2, w: 200, h: 200, sig: 'gallery' }, // small but same structure as a main image
    { id: 3, w: 80, h: 80, sig: 'icons' }, // too small, different structure
    { id: 4, w: 2000, h: 2000, sig: 'nav', inChrome: true }, // inside nav/header/footer
    { id: 5, siteMain: true, sig: 'tweet' }, // site rule says main
    { id: 6, w: 3000, h: 3000, siteMain: false, sig: 'avatar' }, // site rule says not main
  ];
  const main = classifyImages(imgs, DEFAULTS, new Set(), {});
  assert.deepEqual([...main].sort(), [1, 2, 5]);
});

test('classifyImages: remembered tag structures win', () => {
  const main = classifyImages([{ id: 1, w: 50, h: 50, sig: 'mine' }], DEFAULTS, new Set(['mine']), {});
  assert.deepEqual([...main], [1]);
});

test('isMainVideo: resolution and duration thresholds', () => {
  assert.equal(isMainVideo({ qualities: [{ height: 720 }], duration: 60 }, DEFAULTS, new Set()), true);
  assert.equal(isMainVideo({ qualities: [{ height: 144 }], duration: 60 }, DEFAULTS, new Set()), false);
  assert.equal(isMainVideo({ qualities: [{ height: 720 }], duration: 3 }, DEFAULTS, new Set()), false);
  assert.equal(isMainVideo({ siteMain: true, qualities: [] }, DEFAULTS, new Set()), true);
});

test('the interface defaults to Chinese', () => {
  assert.equal(DEFAULTS.uiLang, 'auto');
});

test('expandSavePath expands placeholders and never leaves the Downloads folder', async () => {
  const { expandSavePath, mergeSettings } = await import('../src/shared.js');
  const now = new Date(2026, 10, 8);
  assert.equal(expandSavePath('VictorLoad/{site}/', { site: 'example.com' }, now), 'VictorLoad/example.com/');
  assert.equal(expandSavePath('{site}/{year}-{month}', { site: 'a.b' }, now), 'a.b/2026-11/');
  assert.equal(expandSavePath('{date}', {}, now), '2026-11-08/');
  assert.equal(expandSavePath('{site}', {}, now), 'misc/');
  assert.equal(expandSavePath('', { site: 'a' }, now), '');
  assert.equal(expandSavePath('../..\\x/./{site}', { site: 'a:b' }, now), 'x/a b/');
  assert.equal(expandSavePath('C:\\Users', { site: 'a' }, now), 'C/Users/');
  assert.equal(expandSavePath('//', { site: 'a' }, now), '');
  const x = { site: 'x.com', account: 'nasa', category: 'Yellow' };
  assert.equal(expandSavePath('{category}/{site}/{account}/', x, now), 'Yellow/x.com/nasa/');
  assert.equal(expandSavePath('{category}/{site}/{account}/', { site: 'x.com', account: 'nasa' }, now), 'x.com/nasa/');
  assert.equal(expandSavePath('{category}/{site}/{account}/', { site: 'a.b', category: 'Yellow' }, now), 'Yellow/a.b/');
  assert.equal(expandSavePath('VictorLoad/{site}/', x, now), 'VictorLoad/x.com/Yellow/');
  assert.equal(expandSavePath('', { category: 'Yellow' }, now), 'Yellow/');
  assert.equal(expandSavePath('{account}', { account: '../..' }, now).includes('..'), false);
  // the old "one folder per site" switch is carried over
  assert.equal(mergeSettings({}).savePath, 'VictorLoad/{site}/');
  assert.equal(mergeSettings({ subfolder: true }).savePath, 'VictorLoad/{site}/');
  assert.equal(mergeSettings({ subfolder: false }).savePath, '');
  assert.equal(mergeSettings({ subfolder: false, savePath: 'x' }).savePath, 'x');
  assert.equal('subfolder' in mergeSettings({ subfolder: false }), false);
});

test('mergeSettings: the old stored 1080 default becomes "highest", a user-picked height is kept', () => {
  assert.equal(mergeSettings({ prefHeight: 1080 }).prefHeight, 0);
  assert.equal(mergeSettings({ prefHeight: 1080, prefHeightUser: true }).prefHeight, 1080);
  assert.equal(mergeSettings({ prefHeight: 720, prefHeightUser: true }).prefHeight, 720);
});

test('{title} is the card title, falling back to the tab title; {tab} stays the tab title', () => {
  const v = { title: 'Card', tab: 'Home X' };
  assert.equal(formatName('{title}', v), 'Card');
  assert.equal(formatName('{tab}', v), 'Home X');
  assert.equal(formatName('{title}', { tab: 'Home X' }), 'Home X');
  assert.equal(formatName('', v), 'Card'); // empty template = the default
});

test('mergeSettings: the unstamped old default {tab} becomes {title}; a stamped {tab} is a real choice', () => {
  assert.equal(mergeSettings({}).nameFormat, '{title}');
  assert.equal(mergeSettings({ nameFormat: '{tab}' }).nameFormat, '{title}');
  assert.equal(mergeSettings({ nameFormat: '{tab}', nameFormatV: 2 }).nameFormat, '{tab}');
  assert.equal(mergeSettings({ nameFormat: '{name}' }).nameFormat, '{name}');
});

test('isNewerVersion compares MAJOR.MINOR.PATCH numerically and ignores junk', () => {
  assert.equal(isNewerVersion('1.0.8', '1.0.7'), true);
  assert.equal(isNewerVersion('v1.10.0', '1.9.9'), true);
  assert.equal(isNewerVersion('2.0.0', '1.99.99'), true);
  assert.equal(isNewerVersion('1.0.7', '1.0.7'), false);
  assert.equal(isNewerVersion('1.0.6', '1.0.7'), false);
  assert.equal(isNewerVersion('1.0.8-beta', '1.0.7'), false);
  assert.equal(isNewerVersion('', '1.0.7'), false);
});

test('mergeSettings: the old ytH264 switch becomes ytMode; new installs default to the current page', () => {
  assert.equal(mergeSettings({}).ytMode, 'page');
  assert.equal(mergeSettings({ ytH264: true }).ytMode, 'page');
  assert.equal(mergeSettings({ ytH264: false }).ytMode, 'off');
  assert.equal(mergeSettings({ ytH264: false, ytMode: 'tab' }).ytMode, 'tab');
  assert.equal(mergeSettings({ ytMode: 'nonsense' }).ytMode, 'page');
  assert.ok(!('ytH264' in mergeSettings({ ytH264: true })));
});
