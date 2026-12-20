// The blue page arrow and its category menu: src/content.js against a tiny fake DOM, plus the
// service worker side of a click that arrives after the worker was restarted.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import { createFakeChrome, createStorage } from './helpers/fake-chrome.mjs';

const source = readFileSync(new URL('../src/content.js', import.meta.url), 'utf8');

class El {
  constructor(tag, rect = { left: 0, top: 0, width: 0, height: 0 }) {
    Object.assign(this, { tagName: tag.toUpperCase(), rect, children: [], listeners: {}, attrs: {}, style: {} });
    Object.assign(this, { dataset: {}, parentNode: null, parentElement: null, isConnected: true, className: '' });
    Object.assign(this, { offsetWidth: 140, offsetHeight: 100 });
    const names = () => this.className.split(' ').filter(Boolean);
    this.classList = {
      add: (c) => void (this.className = [...new Set([...names(), c])].join(' ')),
      remove: (c) =>
        void (this.className = names()
          .filter((x) => x !== c)
          .join(' ')),
      contains: (c) => names().includes(c),
      [Symbol.iterator]: () => names()[Symbol.iterator](),
    };
  }
  getBoundingClientRect() {
    if (this.className.startsWith('b')) {
      const [x, y] = (this.style.transform?.match(/-?\d+/g) || [0, 0]).map(Number);
      return { left: x, top: y, right: x + 15, bottom: y + 15, width: 15, height: 15 };
    }
    const r = this.rect;
    return { ...r, right: r.left + r.width, bottom: r.top + r.height };
  }
  getAttribute(n) {
    return this.attrs[n] ?? null;
  }
  closest() {
    return null;
  }
  contains(x) {
    return x === this;
  }
  addEventListener(type, fn) {
    (this.listeners[type] ||= []).push(fn);
  }
  fire(type) {
    for (const fn of this.listeners[type] || []) fn({ preventDefault() {}, stopPropagation() {} });
  }
  appendChild(x) {
    x.parentNode = this;
    this.children.push(x);
  }
  remove() {
    if (this.parentNode) this.parentNode.children = this.parentNode.children.filter((c) => c !== this);
    this.parentNode = null;
  }
  attachShadow() {
    const root = new El('shadow');
    const layer = new El('div');
    root.appendChild(layer);
    root.getElementById = () => layer;
    return (this.shadow = root);
  }
}

function picture(top = 100) {
  const img = new El('img', { left: 100, top, width: 400, height: 300 });
  img.currentSrc = img.attrs.src = 'https://example.com/cat.jpg';
  Object.assign(img, { naturalWidth: 400, naturalHeight: 300, srcset: '' });
  return img;
}

/** Runs content.js in its own context. `reply(msg)` answers its messages; { lastError } makes one fail. */
function page({ settings = {}, reply = () => ({}), images, hit, objectFit, host = 'example.com' } = {}) {
  const sent = [];
  const intervals = [];
  let now = 1000;
  const html = new El('html');
  const img = picture();
  const document = {
    title: 'P',
    baseURI: 'https://example.com/',
    images: images || [img],
    visibilityState: 'visible',
    documentElement: html,
    body: null,
    querySelectorAll: () => [],
    createElement: (t) => new El(t),
    elementFromPoint: hit || (() => document.images[0] || null),
    addEventListener() {},
  };
  const runtime = {
    id: 'victorload',
    lastError: undefined,
    onMessage: { addListener() {} },
    sendMessage(msg, cb) {
      sent.push(msg);
      const res = reply(msg);
      runtime.lastError = res?.lastError && { message: res.lastError };
      cb(res);
      runtime.lastError = undefined;
    },
  };
  const Observer = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  const ctx = vm.createContext({
    URL,
    document,
    location: { hostname: host, href: `https://${host}/` },
    innerWidth: 1000,
    innerHeight: 800,
    Date: { now: () => now },
    getComputedStyle: () => ({ position: 'static', overflowX: 'visible', overflowY: 'visible', objectFit }),
    MutationObserver: Observer,
    ResizeObserver: Observer,
    addEventListener() {},
    postMessage() {},
    setTimeout: () => 0,
    clearTimeout() {},
    setInterval: (fn, ms) => intervals.push({ fn, ms, on: true }),
    clearInterval: (id) => void (intervals[id - 1].on = false),
    chrome: {
      runtime,
      storage: {
        local: { get: () => ({ then: (fn) => fn({ settings }) }) },
        onChanged: { addListener() {} },
      },
    },
  });
  ctx.window = ctx.top = ctx;
  // Expose the scan, which the script otherwise runs from timers
  vm.runInContext(source.replace(/\}\)\(\);\s*$/, 'window.__scan = scan;\n})();'), ctx);
  ctx.__scan();
  const root = () => html.children[0]?.shadow;
  return {
    sent,
    runtime,
    document,
    html,
    scan: () => ctx.__scan(),
    arrow: () => root()?.children[0].children.find((n) => n.classList.contains('dl')),
    menu: () => root()?.children.find((n) => n.className === 'm'),
    /** Let `ms` pass and run the half-second timer that keeps badges and the menu in place */
    pass(ms) {
      now += ms;
      for (const i of intervals) if (i.on && i.ms === 500) i.fn();
    },
  };
}

const cats = { imgCatOn: true, imgCats: ['travel'] };
const withCats = (msg) => (msg.type === 'cat-menu' ? { cats: ['travel'], none: 'None' } : { ok: true });
const downloadsOf = (p) => p.sent.filter((m) => m.type === 'quick-download');

test('a click the background cannot place reports the page again and retries once', () => {
  let known = false;
  const p = page({
    reply(msg) {
      if (msg.type === 'scan') return { down: [] };
      return known ? { ok: true } : { ok: false, rescan: true, error: 'not found' };
    },
  });
  known = true;
  const answer = p.runtime.sendMessage;
  let first = true;
  p.runtime.sendMessage = (msg, cb) => {
    if (msg.type === 'quick-download' && first) {
      first = false;
      p.sent.push(msg);
      return cb({ ok: false, rescan: true, error: 'not found' });
    }
    answer(msg, cb);
  };
  p.sent.length = 0;
  p.arrow().fire('click');
  assert.deepEqual(
    p.sent.map((m) => m.type),
    ['quick-download', 'scan', 'quick-download'],
  );
  assert.equal(p.arrow().classList.contains('fail'), false);
});

test('the retry happens once: a background that still cannot place the click turns the arrow red', () => {
  const p = page({ reply: (m) => (m.type === 'scan' ? {} : { ok: false, rescan: true, error: 'not found' }) });
  p.arrow().fire('click');
  assert.equal(downloadsOf(p).length, 2);
  assert.ok(p.arrow().classList.contains('fail'));
});

test('arrows left behind by a reloaded extension are removed', () => {
  const p = page();
  assert.ok(p.arrow());
  p.runtime.id = undefined;
  p.pass(500);
  assert.equal(p.html.children.length, 0);
});

test('the category menu follows its arrow when the picture moves', () => {
  const p = page({ settings: cats, reply: withCats });
  p.arrow().fire('click');
  const before = p.menu().style.transform;
  p.document.images[0].rect.top += 40;
  p.pass(500);
  assert.ok(p.menu());
  assert.notEqual(p.menu().style.transform, before);
});

test('the menu survives a short disappearance of the arrow, but not a long one', () => {
  const p = page({ settings: cats, reply: withCats });
  p.arrow().fire('click');
  const { rect } = p.document.images[0];
  rect.width = 0;
  p.pass(500);
  assert.ok(p.menu());
  rect.width = 400;
  p.pass(500);
  assert.ok(p.menu());
  rect.width = 0;
  p.pass(500);
  p.pass(1000);
  assert.equal(p.menu(), undefined);
});

test('the menu moves on to the new arrow when the page re-renders the picture', () => {
  const p = page({ settings: cats, reply: withCats });
  const old = p.arrow();
  old.fire('click');
  p.document.images[0].isConnected = false;
  p.document.images = [picture(140)];
  p.scan();
  assert.notEqual(p.arrow(), old);
  p.pass(2000);
  assert.ok(p.menu());
  p.menu().children[1].fire('click');
  assert.equal(downloadsOf(p).at(-1).category, 'travel');
});

for (const [name, answer] of [
  ['the message fails', { lastError: 'The message port closed' }],
  ['the background throws', { error: 'storage unavailable' }],
]) {
  test(`nothing is downloaded when the category list cannot be read: ${name}`, () => {
    const p = page({ settings: cats, reply: (m) => (m.type === 'cat-menu' ? answer : {}) });
    p.arrow().fire('click');
    assert.equal(downloadsOf(p).length, 0);
    assert.ok(p.arrow().classList.contains('fail'));
  });
}

test('a restarted service worker asks the frame to report again, then downloads', async () => {
  const storage = createStorage();
  const downloads = [];
  const fake = createFakeChrome({
    overrides: {
      ...storage.overrides,
      'runtime.sendMessage': async () => {},
      'tabs.sendMessage': async () => {},
      'tabs.get': async (id) => ({ id, url: 'https://example.com/p', title: 'P' }),
      'downloads.download': async (o) => downloads.push(o),
      'downloads.search': async () => [],
      'runtime.getContexts': async () => [],
      'scripting.getRegisteredContentScripts': async () => [],
    },
  });
  globalThis.chrome = fake.chrome;
  const info = console.info;
  console.info = () => {};
  const call = (msg) =>
    new Promise((res) => fake.handlers['runtime.onMessage'].at(-1)(msg, { tab: { id: 7 }, frameId: 0 }, res));
  const scan = {
    type: 'scan',
    pageUrl: 'https://example.com/p',
    title: 'P',
    videos: [{ keys: ['k'], qualities: [{ url: 'https://cdn.example.com/a.mp4', type: 'direct', ext: 'mp4' }] }],
  };
  const click = () => call({ type: 'quick-download', keys: ['k'] });
  try {
    await import('../src/background.js?first');
    await call(scan);
    assert.deepEqual(await click(), { ok: true });
    await import('../src/background.js?restarted'); // a new module instance has none of the in-memory state
    assert.equal((await click()).rescan, true);
    assert.equal(downloads.length, 1);
    await call(scan);
    assert.deepEqual(await click(), { ok: true });
    assert.equal(downloads.length, 2);
    assert.deepEqual(fake.unexpected, []);
  } finally {
    console.info = info;
  }
});

test('in a photo viewer the arrow sits on the picture, not on the corner of the box the picture is centred in', () => {
  // The <img> fills the whole viewer (object-fit: contain) but the 400x800 picture is drawn in its middle; the
  // viewer's toolbar covers the bottom of the box.
  const img = new El('img', { left: 0, top: 0, width: 1000, height: 800 });
  img.currentSrc = img.attrs.src = 'https://example.com/big.jpg';
  Object.assign(img, { naturalWidth: 400, naturalHeight: 800, srcset: '' });
  const toolbar = new El('div');
  const hit = (x, y) => (x >= 300 && x <= 700 ? img : toolbar);
  const p = page({ images: [img], hit, objectFit: 'contain' });
  p.pass(500);
  const arrow = p.arrow();
  assert.equal(arrow.style.display, 'flex');
  const [x, y] = arrow.style.transform.match(/-?\d+/g).map(Number);
  assert.ok(x >= 300 && x + 15 <= 700, `the arrow is over the picture (x=${x})`);
  assert.ok(y + 15 <= 800);
});

test("on X the arrow also goes on the photo viewer's copy of a picture the page behind it already shows", () => {
  const src = 'https://pbs.twimg.com/media/ABC?format=jpg&name=medium';
  const make = (left) => {
    const img = new El('img', { left, top: 100, width: 400, height: 300 });
    img.currentSrc = img.attrs.src = src;
    Object.assign(img, { naturalWidth: 400, naturalHeight: 300, srcset: '' });
    return img;
  };
  const behind = make(0);
  const viewer = make(500);
  const p = page({ images: [behind, viewer], hit: () => viewer, host: 'x.com' });
  p.pass(500);
  const arrows = p.html.children[0].shadow.children[0].children.filter((n) => n.classList.contains('dl'));
  const visible = arrows.filter((n) => n.style.display === 'flex');
  assert.equal(arrows.length, 2);
  assert.equal(visible.length, 1, 'only the arrow on the picture in front shows');
  const [x] = visible[0].style.transform.match(/-?\d+/g).map(Number);
  assert.ok(x > 500, `the visible arrow is on the viewer's picture (x=${x})`);
});
