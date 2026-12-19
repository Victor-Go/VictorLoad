import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseM3U8 } from '../src/hlsparse.js';
import { mergeFragmentedMp4 } from '../src/mp4flat.js';

// A tiny fragmented MP4 builder: enough boxes for mp4flat.js (one track, `samples` samples of `size` bytes)
const u32 = (n) => [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
const str = (s) => [...s].map((c) => c.charCodeAt(0));
const box = (type, ...kids) => {
  const body = kids.flat();
  return [...u32(8 + body.length), ...str(type), ...body];
};
const zeros = (n) => new Array(n).fill(0);

function init(trackId, handler, timescale) {
  const mvhd = box('mvhd', 0, 0, 0, 0, ...zeros(8), ...u32(1000), ...zeros(4), ...zeros(80), ...u32(2));
  const tkhd = box('tkhd', 0, 0, 0, 3, ...zeros(8), ...u32(trackId), ...zeros(4 + 4 + 8 + 2 + 2 + 2 + 2 + 36 + 8));
  const mdhd = box('mdhd', 0, 0, 0, 0, ...zeros(8), ...u32(timescale), ...zeros(4 + 4));
  const hdlr = box('hdlr', 0, 0, 0, 0, ...zeros(4), ...str(handler), ...zeros(12 + 1));
  const stsd = box('stsd', 0, 0, 0, 0, ...u32(0));
  const trak = box('trak', tkhd, box('mdia', mdhd, hdlr, box('minf', box('stbl', stsd))));
  const trex = box('trex', 0, 0, 0, 0, ...u32(trackId), ...u32(1), ...u32(0), ...u32(0), ...u32(0));
  return new Uint8Array([
    ...box('ftyp', ...str('isom'), ...u32(512), ...str('isom')),
    ...box('moov', mvhd, trak, box('mvex', trex)),
  ]);
}

function fragment(trackId, baseTime, samples, size, dur) {
  const tfhd = box('tfhd', 0, 2, 0, 0, ...u32(trackId));
  const tfdt = box('tfdt', 0, 0, 0, 0, ...u32(baseTime));
  const trunLen = 8 + 4 + 4 + 4 + samples * 12;
  const moofLen = 8 + 16 + 8 + tfhd.length + tfdt.length + trunLen;
  const trun = box(
    'trun',
    0,
    0,
    7,
    1, // flags: data offset, sample duration, size, flags
    ...u32(samples),
    ...u32(moofLen + 8),
    ...Array.from({ length: samples }, () => [...u32(dur), ...u32(size), ...u32(0x2000000)]).flat(),
  );
  const moof = box('moof', box('mfhd', 0, 0, 0, 0, ...u32(1)), box('traf', tfhd, tfdt, trun));
  assert.equal(moof.length, moofLen);
  return new Uint8Array([...moof, ...box('mdat', ...zeros(samples * size))]);
}

// Reads the track ids and sample counts out of the finished file
function summarize(parts) {
  const b = Buffer.concat(parts);
  const find = (type, s, e) => {
    for (let p = s; p + 8 <= e;) {
      const n = b.readUInt32BE(p);
      if (b.toString('latin1', p + 4, p + 8) === type) return { s: p, e: p + n };
      p += n;
    }
  };
  const all = (type, s, e) => {
    const out = [];
    for (let p = s; p + 8 <= e;) {
      const n = b.readUInt32BE(p);
      if (b.toString('latin1', p + 4, p + 8) === type) out.push({ s: p, e: p + n });
      p += n;
    }
    return out;
  };
  const moov = find('moov', 0, b.length);
  return all('trak', moov.s + 8, moov.e).map((tr) => {
    const tkhd = find('tkhd', tr.s + 8, tr.e);
    const stbl = (() => {
      const mdia = find('mdia', tr.s + 8, tr.e);
      const minf = find('minf', mdia.s + 8, mdia.e);
      return find('stbl', minf.s + 8, minf.e);
    })();
    const stsz = find('stsz', stbl.s + 8, stbl.e);
    return { id: b.readUInt32BE(tkhd.s + 20), samples: b.readUInt32BE(stsz.s + 16) };
  });
}

test('video and audio that both number their track 1 end up as two tracks of one MP4', () => {
  const parts = mergeFragmentedMp4(
    init(1, 'vide', 90000),
    [fragment(1, 0, 3, 100, 3000), fragment(1, 9000, 3, 100, 3000)],
    init(1, 'soun', 44100),
    [fragment(1, 0, 4, 20, 1024), fragment(1, 4096, 4, 20, 1024)],
  );
  assert.deepEqual(summarize(parts), [
    { id: 1, samples: 6 },
    { id: 2, samples: 8 },
  ]);
});

test('an audio track that already has a free number keeps it', () => {
  const parts = mergeFragmentedMp4(init(1, 'vide', 90000), [fragment(1, 0, 2, 50, 3000)], init(7, 'soun', 44100), [
    fragment(7, 0, 2, 10, 1024),
  ]);
  assert.deepEqual(
    summarize(parts).map((t) => t.id),
    [1, 7],
  );
});

test('a master playlist names the audio stream that belongs to each picture size', () => {
  const master = [
    '#EXTM3U',
    '#EXT-X-MEDIA:NAME="Audio",TYPE=AUDIO,GROUP-ID="audio-32000",URI="/pl/mp4a/32000/a.m3u8"',
    '#EXT-X-MEDIA:NAME="Audio",TYPE=AUDIO,GROUP-ID="audio-128000",URI="/pl/mp4a/128000/b.m3u8"',
    '#EXT-X-STREAM-INF:BANDWIDTH=457819,RESOLUTION=320x518,AUDIO="audio-32000"',
    '/pl/avc1/320x518/v1.m3u8',
    '#EXT-X-STREAM-INF:BANDWIDTH=1903636,RESOLUTION=720x1168,AUDIO="audio-128000"',
    '/pl/avc1/720x1168/v2.m3u8',
  ].join('\n');
  const p = parseM3U8(master, 'https://video.twimg.com/amplify_video/1/pl/m.m3u8');
  assert.equal(p.variants[0].audioUrl, 'https://video.twimg.com/pl/mp4a/32000/a.m3u8');
  assert.equal(p.variants[1].audioUrl, 'https://video.twimg.com/pl/mp4a/128000/b.m3u8');
  assert.equal(p.variants[1].externalAudio, true);
  assert.equal(p.variants[1].h, 1168);
});

test('the offscreen document downloads a video playlist and its audio playlist into one MP4', async () => {
  const nativeFetch = globalThis.fetch;
  const sent = [];
  let listener;
  globalThis.chrome = {
    runtime: {
      onMessage: { addListener: (fn) => (listener = fn) },
      sendMessage: async (m) => {
        sent.push(m);
        return { ok: true };
      },
    },
  };
  const base = 'https://video.twimg.com/amplify_video/1/';
  const files = {
    [base + 'pl/avc1/v.m3u8']:
      '#EXTM3U\n#EXT-X-MAP:URI="/amplify_video/1/vid/init.mp4"\n#EXTINF:3,\n/amplify_video/1/vid/s0.m4s\n#EXTINF:3,\n/amplify_video/1/vid/s1.m4s\n#EXT-X-ENDLIST',
    [base + 'pl/mp4a/a.m3u8']:
      '#EXTM3U\n#EXT-X-MAP:URI="/amplify_video/1/aud/init.mp4"\n#EXTINF:3,\n/amplify_video/1/aud/s0.m4s\n#EXT-X-ENDLIST',
    [base + 'vid/init.mp4']: init(1, 'vide', 90000),
    [base + 'vid/s0.m4s']: fragment(1, 0, 3, 100, 3000),
    [base + 'vid/s1.m4s']: fragment(1, 9000, 3, 100, 3000),
    [base + 'aud/init.mp4']: init(1, 'soun', 44100),
    [base + 'aud/s0.m4s']: fragment(1, 0, 4, 20, 1024),
  };
  const fetched = [];
  globalThis.fetch = async (url) => {
    fetched.push(url);
    assert.ok(files[url] !== undefined, `unexpected media request: ${url}`);
    return new Response(files[url]);
  };
  try {
    await import('../src/offscreen.js?x-hls=1');
    listener(
      {
        target: 'offscreen',
        type: 'hls-start',
        jobId: 'x',
        url: base + 'pl/avc1/v.m3u8',
        audioUrl: base + 'pl/mp4a/a.m3u8',
      },
      {},
      () => {},
    );
    const deadline = Date.now() + 2000;
    while (!sent.some((m) => m.type === 'hls-done' || m.type === 'hls-error')) {
      assert.ok(Date.now() < deadline, 'offscreen did not answer');
      await new Promise((r) => setTimeout(r, 5));
    }
    const result = sent.find((m) => m.type === 'hls-done' || m.type === 'hls-error');
    assert.equal(result.type, 'hls-done', result.error);
    assert.equal(result.ext, 'mp4');
    const file = Buffer.from(await (await nativeFetch(result.blobUrl)).arrayBuffer());
    assert.equal(file.toString('latin1', 4, 8), 'ftyp');
    assert.ok(file.includes(Buffer.from('soun')) && file.includes(Buffer.from('vide')));
    assert.equal(sent.at(-1).type, 'hls-done');
    assert.equal(sent.filter((m) => m.type === 'hls-progress').at(-1)?.pct, 100);
  } finally {
    globalThis.fetch = nativeFetch;
  }
});
