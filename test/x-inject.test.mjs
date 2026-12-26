import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const source = readFileSync(new URL('../src/inject.js', import.meta.url), 'utf8');

// Runs inject.js in a fake page whose fetch answers with `body`, and returns what it posted to the content script
async function postedFor(body, afterwards) {
  const posted = [];
  const listeners = [];
  const win = {
    postMessage: (m) => posted.push(m),
    addEventListener: (type, fn) => listeners.push([type, fn]),
    fetch: async () => new Response(JSON.stringify(body)),
  };
  win.window = win;
  win.XMLHttpRequest = function () {};
  win.XMLHttpRequest.prototype = { open() {}, send() {}, addEventListener() {} };
  vm.runInNewContext(source, win);
  await win.fetch('https://x.com/i/api/graphql/abc/TweetDetail');
  await new Promise((r) => setTimeout(r, 10));
  if (afterwards)
    afterwards({
      win,
      posted,
      ask: () =>
        listeners
          .filter(([t]) => t === 'message')
          .forEach(([, fn]) =>
            fn({ source: vm.runInContext('window', win), data: { __victorloadCmd: 1, cmd: 'tw-replay' } }),
          ),
    });
  return JSON.parse(JSON.stringify(posted)); // out of the fake page's realm, so deepEqual can compare it
}

const media = (id) => ({
  id_str: id,
  media_url_https: `https://pbs.twimg.com/amplify_video_thumb/${id}/img/abc.jpg`,
  type: 'video',
  original_info: { width: 720, height: 1280 },
  video_info: {
    duration_millis: 3000,
    variants: [
      { content_type: 'application/x-mpegURL', url: `https://video.twimg.com/amplify_video/${id}/pl/m.m3u8?tag=29` },
      {
        content_type: 'video/mp4',
        bitrate: 950000,
        url: `https://video.twimg.com/amplify_video/${id}/vid/avc1/480x852/a.mp4`,
      },
      {
        content_type: 'video/mp4',
        bitrate: 2176000,
        url: `https://video.twimg.com/amplify_video/${id}/vid/avc1/720x1280/b.mp4`,
      },
    ],
  },
});
const user = { result: { core: { screen_name: 'someone' } } };

test('the tweet layout X uses now (details.full_text, media_entities2) still names the tweet and its video', async () => {
  const posted = await postedFor({
    data: {
      result: {
        rest_id: '100',
        core: { user_results: user },
        details: { full_text: 'hello world' },
        legacy: { conversation_id_str: '100' },
        media_entities2: [media('555')],
      },
    },
  });
  const video = posted.find((m) => m.kind === 'tw-video').item;
  assert.equal(video.tweetId, '100');
  assert.equal(video.user, 'someone');
  assert.equal(video.text, 'hello world');
  assert.deepEqual(
    video.variants.map((v) => v.h),
    [852, 1280],
  );
  assert.equal(posted.find((m) => m.kind === 'tw-tweet').tweet.text, 'hello world');
});

test('the older tweet layout (legacy.full_text, legacy.extended_entities) keeps working', async () => {
  const posted = await postedFor({
    result: {
      rest_id: '200',
      core: { user_results: user },
      legacy: { full_text: 'old layout', extended_entities: { media: [media('777')] } },
    },
  });
  const video = posted.find((m) => m.kind === 'tw-video').item;
  assert.equal(video.tweetId, '200');
  assert.equal(video.text, 'old layout');
});

test('what was posted before content.js was listening is posted again when it asks', async () => {
  const body = {
    result: {
      rest_id: '300',
      core: { user_results: user },
      details: { full_text: 'early' },
      legacy: {},
      media_entities2: [media('888')],
    },
  };
  let before = 0;
  const posted = await postedFor(body, ({ posted: p, ask }) => {
    before = p.length;
    ask();
  });
  assert.ok(before >= 2);
  assert.equal(posted.length, before * 2, 'every message came once more');
  assert.equal(posted.filter((m) => m.kind === 'tw-video').length, 2);
});
