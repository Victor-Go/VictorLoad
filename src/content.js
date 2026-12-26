// Content script. Scans the page for images and videos, reports them to the background,
// puts a green check on the ones that were already downloaded and a blue download arrow on the others.
(() => {
  if (window.__victorloadContent) return;
  window.__victorloadContent = true;

  const HOST = location.hostname;
  const IS_TW = /(^|\.)(x|twitter)\.com$/.test(HOST);
  // The download tab (see mse.js) puts a [VL ...] marker in front of the title: it is not part of the video's name
  const cleanTitle = () => document.title.replace(/^[【[]VL[^】\]]*[】\]]\s*/, '');
  const IS_YT = /(^|\.)youtube\.com$/.test(HOST);
  const IS_PAGE_SITE = /(^|\.)(bilibili|youtube)\.com$/.test(HOST) || HOST === 'youtu.be';
  const IMG_EXT = /\.(jpe?g|png|webp|gif|avif|bmp)(\?|#|$)/i;
  const MAX_IMG = 600;
  const MAX_VID = 100;

  // ---- Utilities ----
  const abs = (u) => {
    // An empty address would resolve to the page itself
    if (!u) return '';
    try {
      return new URL(u, document.baseURI).href;
    } catch {
      return '';
    }
  };

  // Same as normKey / pageKeyOf in shared.js (a content script can't import modules)
  function normKey(u) {
    if (!u || typeof u !== 'string') return '';
    if (u.startsWith('data:')) return 'data:' + u.length + ':' + u.slice(5, 60);
    try {
      const x = new URL(u);
      if (x.hostname === 'pbs.twimg.com' && x.pathname.startsWith('/media/')) {
        return 'tw:' + x.pathname.split('/')[2].replace(/\.\w+$/, '');
      }
      if (x.hostname.endsWith('.twimg.com')) return x.origin + x.pathname;
      x.hash = '';
      return x.href;
    } catch {
      return u;
    }
  }

  function pageKeyOf(u) {
    try {
      const x = new URL(u);
      const h = x.hostname;
      if (/(^|\.)bilibili\.com$/.test(h)) {
        const p = x.searchParams.get('p');
        return 'page:' + x.origin + x.pathname + (p && p !== '1' ? '?p=' + p : '');
      }
      if (/(^|\.)youtube\.com$/.test(h) || h === 'youtu.be') {
        const v = x.searchParams.get('v') || x.pathname.split('/').filter(Boolean).pop();
        return 'page:yt:' + v;
      }
      return 'page:' + x.origin + x.pathname;
    } catch {
      return 'page:' + u;
    }
  }

  /**
   * Where an element sits in the page: itself plus its 3 closest ancestors, written as tag + data-testid
   * or class names. Classes with digits are skipped, they are usually generated.
   */
  function part(el) {
    const tag = el.tagName.toLowerCase();
    const tid = el.getAttribute('data-testid');
    if (tid) return `${tag}[${tid}]`;
    const cls = [...el.classList].filter((c) => c.length < 24 && !/\d/.test(c)).slice(0, 2);
    return tag + (cls.length ? '.' + cls.join('.') : '');
  }
  function sig(el) {
    const out = [];
    let e = el;
    for (let i = 0; i < 4 && e && e !== document.documentElement; i++) {
      out.push(part(e));
      e = e.parentElement;
    }
    return out.join('<');
  }

  function largestSrcset(srcset) {
    let best = '';
    let bestN = -1;
    for (const part of (srcset || '').split(',')) {
      const [u, d] = part.trim().split(/\s+/);
      if (!u) continue;
      const n = d ? parseFloat(d) || 1 : 1;
      if (n > bestN) {
        bestN = n;
        best = u;
      }
    }
    return best;
  }

  function upgradeTwitter(u) {
    try {
      const x = new URL(u);
      if (x.hostname === 'pbs.twimg.com' && x.pathname.startsWith('/media/')) {
        let fmt = x.searchParams.get('format');
        const m = x.pathname.match(/\.(\w+)$/);
        if (!fmt && m) fmt = m[1];
        x.pathname = x.pathname.replace(/\.\w+$/, '');
        x.search = '';
        x.searchParams.set('format', fmt || 'jpg');
        x.searchParams.set('name', 'orig');
        return x.href;
      }
    } catch {
      // Not a parseable URL: leave it as it is
    }
    return u;
  }

  function twitterSiteMain(img, url) {
    if (!IS_TW) return undefined;
    if (/profile_images|\/emoji\/|hashflags|profile_banners|ad_img|\/semantic_core_img\//.test(url)) return false;
    // X dropped most data-testid attributes: a tweet's media sits in an element whose id ends in -attachments,
    // and the photo viewer is a modal dialog
    if (
      img.closest(
        '[data-testid="tweetPhoto"], [data-testid="swipe-to-dismiss"], [id$="-attachments"], [role="dialog"][data-slot="xds-modal-surface"]',
      )
    )
      return true;
    if (img.closest('[data-testid^="UserAvatar"], [data-testid="Tweet-User-Avatar"]')) return false;
    return undefined;
  }

  /** The name of a tweet's media: "@user first words of the tweet" */
  function tweetTitle(user, text, id) {
    const t = (text || '')
      .replace(/https?:\/\/t\.co\/\w+/g, '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 60);
    return `${user ? '@' + user + ' ' : ''}${t || 'tweet ' + id}`.trim();
  }

  const statusOf = (href) => (href || '').match(/^(?:https?:\/\/[^/]+)?\/([^/]+)\/status\/(\d+)/);
  const TW_TEXT = '[data-testid="tweetText"], [dir="auto"][lang]';

  /** The tweet an <article> shows: the link behind its timestamp, else (layouts without one) its first status link */
  const articleStatus = (art) =>
    statusOf(
      (art?.querySelector('a[href*="/status/"] time')?.closest('a') || art?.querySelector('a[href*="/status/"]'))
        ?.getAttribute('href'),
    );

  /** The account name from a status link; links like /i/status/123 do not name one */
  const accountOf = (user) => (user && !/^(i|web)$/.test(user) ? user : '');

  /**
   * The title and account of the tweet an image belongs to, so a download from the timeline is named like one
   * made on the tweet's own page. null when the image is not part of a tweet.
   */
  function twImageInfo(img, url) {
    if (!/pbs\.twimg\.com\/(media|card_img|ext_tw_video_thumb|amplify_video_thumb|tweet_video_thumb)\//.test(url))
      return null;
    const art = img.closest('article');
    let m = null;
    if (art) {
      // The nearest status link: the image sits inside it, or (carousel slides) next to it
      for (let e = img; e && e !== art && !m; e = e.parentElement) {
        const a = e.matches('a[href*="/status/"]') ? e : e.querySelector('a[href*="/status/"]');
        m = statusOf(a?.getAttribute('href'));
      }
      m ||= articleStatus(art);
    } else m = statusOf(location.pathname); // photo viewer: the address names the tweet
    if (!m) return null;
    const [, user, id] = m;
    const known = twTweets.get(id);
    const info = (text) => ({ title: tweetTitle(known?.user || user, text, id), account: accountOf(known?.user || user) });
    if (known) return info(known.text);
    // No API data (e.g. the page was rendered by the server): read the text off the tweet itself.
    // Only when the article is that tweet, so a quoted picture does not get the quoting tweet's text.
    const own = art || [...document.querySelectorAll('article')].find((a) => articleStatus(a)?.[2] === id);
    const text = articleStatus(own)?.[2] === id ? own.querySelector(TW_TEXT)?.textContent : '';
    return info(text);
  }

  // ---- Scanning ----
  let badgeCandidates = []; // [{el, keys, quick}], used for the badges; quick = may get the one-click download arrow
  let downKeys = new Set();
  let settings = { showBadge: true, pageDlBtn: true };
  const twItems = new Map(); // Twitter videos (from the MAIN-world hook)
  const twTweets = new Map(); // tweet id -> {user, text} (from the MAIN-world hook), names the tweet's images
  let mseStatus = null; // YouTube segment-capture status (from mse.js)
  let lastPayload = '';
  let scanTimer = null;
  let forced = false;

  function collectImages() {
    const out = [];
    const seen = new Set();
    const push = (el, thumb, full, extra) => {
      if (out.length >= MAX_IMG) return;
      if (!full) return;
      // The same picture twice: on X the photo viewer shows what the page behind it already has, and the arrow
      // has to sit on the one in front. Elsewhere only the first copy counts.
      const dup = seen.has(full);
      if (dup && !IS_TW) return;
      if (full.startsWith('data:') && full.length < 3000) return;
      if (/^(blob:|about:|javascript:)/.test(full)) return;
      seen.add(full);
      const r = el.getBoundingClientRect();
      const url = IS_TW ? upgradeTwitter(full) : full;
      const keys = [normKey(url), normKey(thumb)].filter(Boolean);
      const siteMain = twitterSiteMain(el, full);
      // A tweet's picture is content even inside a <nav>, which X uses for its sideways strip of pictures
      const inChrome =
        siteMain !== true &&
        !!el.closest('nav,header,footer,aside,[role="navigation"],[role="banner"],[role="contentinfo"]');
      const tweet = IS_TW ? twImageInfo(el, url) : null;
      if (!dup) {
        out.push({
          ...(tweet ? { ...tweet, source: 'site' } : {}),
          url,
          thumb: thumb || url,
          w: 0,
          h: 0,
          rw: Math.round(r.width),
          rh: Math.round(r.height),
          sig: sig(el),
          inChrome,
          siteMain,
          keys,
          ...extra,
        });
      }
      // The still frame of an X video (media grid, search results) stands for the video: tie it to the video's
      // keys so the check shows once the video is downloaded and the arrow downloads the video, not the jpg.
      let badgeKeys = keys;
      let kind = 'image';
      let quick = !IS_YT && !inChrome && siteMain !== false && r.width >= 150 && r.height >= 150;
      if (IS_TW && /video_thumb\//.test(full)) {
        const tid = el
          .closest('a[href*="/status/"]')
          ?.getAttribute('href')
          ?.match(/\/status\/(\d+)/)?.[1];
        const vids = [...twItems.values()].filter((it) => tid && it.tweetId === tid);
        badgeKeys = [...keys, ...vids.flatMap((it) => ['tw-vid:' + it.id, normKey(it.thumb)])];
        if (!vids.length) quick = false; // the video is not known (yet): nothing but the still frame to fetch
        else kind = 'video';
      }
      badgeCandidates.push({ el, keys: badgeKeys, quick, kind });
    };

    for (const img of document.images) {
      // The attribute, not img.src: for src="" the property gives the page's own address
      let src = img.currentSrc || img.getAttribute('src') || '';
      if (!src || src.startsWith('data:image/gif;base64,R0lGOD') || (src.startsWith('data:') && src.length < 3000)) {
        src =
          abs(
            img.dataset.src || img.dataset.original || img.dataset.lazySrc || img.getAttribute('data-lazy-src') || '',
          ) || src;
      }
      if (!src) continue;
      const thumb = abs(src);
      let full = thumb;
      let upgraded = false;
      const a = img.closest('a[href]');
      if (a && IMG_EXT.test(a.getAttribute('href') || '')) {
        full = abs(a.getAttribute('href'));
        upgraded = full !== thumb;
      } else {
        const ss = largestSrcset(img.srcset);
        if (ss && abs(ss) !== thumb) {
          full = abs(ss);
          upgraded = true;
        }
      }
      push(img, thumb, full, {
        w: upgraded ? 0 : img.naturalWidth || 0,
        h: upgraded ? 0 : img.naturalHeight || 0,
        upgraded,
      });
      const last = out[out.length - 1];
      if (last && last.thumb === thumb && !last.w && !upgraded) {
        last.w = img.naturalWidth || 0;
        last.h = img.naturalHeight || 0;
      }
    }

    // Background images in inline styles
    for (const el of document.querySelectorAll('[style*="url("]')) {
      if (out.length >= MAX_IMG) break;
      const m = (el.getAttribute('style') || '').match(/url\((['"]?)(.+?)\1\)/);
      if (!m) continue;
      const u = abs(m[2]);
      const r = el.getBoundingClientRect();
      if (r.width < 80 || r.height < 80) continue;
      push(el, u, u, { bg: true });
    }
    return out;
  }

  function collectVideos() {
    const out = [];
    const ytPlayers = []; // YouTube players that could be the watched video: {c, area}
    for (const v of document.querySelectorAll('video')) {
      if (out.length >= MAX_VID) break;
      const r = v.getBoundingClientRect();
      const srcs = [];
      const add = (u, label, hint) => {
        if (!u) return;
        const a = abs(u);
        if (!a || /^(blob:|mediastream:|data:)/.test(a)) return;
        if (!srcs.some((s) => s.url === a)) srcs.push({ url: a, label, hint });
      };
      // Attributes, not .src: players leave src="" on unused sources, and the property then gives the page's
      // own address, which would be offered (and saved) as a video
      add(v.currentSrc || v.getAttribute('src'), '', 0);
      for (const s of v.querySelectorAll('source')) {
        const lbl =
          s.getAttribute('label') ||
          s.getAttribute('title') ||
          s.getAttribute('data-res') ||
          s.getAttribute('res') ||
          '';
        const size = parseInt(s.getAttribute('size') || '') || parseInt(lbl) || 0;
        add(s.getAttribute('src'), lbl, size);
      }
      const keys = [normKey(abs(v.poster || ''))].filter(Boolean);
      if (IS_PAGE_SITE && r.width >= 200) keys.push(pageKeyOf(location.href));
      if (!srcs.length) {
        // A video without a direct address (blob:, YouTube) has nothing to fetch, except where the background extracts it
        // A player that streams (blob:) still gets the arrow: the background downloads the stream it saw the page load
        const stream = !IS_PAGE_SITE && !IS_TW && r.width >= 200 && (v.currentSrc || '').startsWith('blob:');
        if (stream) keys.push('stream:' + location.href);
        const quick = stream || (IS_PAGE_SITE && !IS_YT && r.width >= 200);
        const c = { el: v, keys, quick, stream, kind: 'video' };
        // The watched YouTube video is recorded from the player: its arrow is offered once it is known which one it is
        const ytId = IS_YT && window === window.top && r.width >= 200 && !v.closest('ytd-video-preview') ? ytCurrentId() : '';
        if (ytId) {
          c.keys = [...keys, 'yt:' + ytId, normKey(`https://i.ytimg.com/vi/${ytId}/hqdefault.jpg`)];
          const w = Math.min(r.right, innerWidth) - Math.max(r.left, 0);
          const h = Math.min(r.bottom, innerHeight) - Math.max(r.top, 0);
          ytPlayers.push({ c, area: Math.max(0, w) * Math.max(0, h) });
        }
        if (c.keys.length) badgeCandidates.push(c);
        continue;
      }
      const vh = v.videoHeight || 0;
      const qualities = srcs.map((s) => {
        const hls = /\.m3u8(\?|$)/i.test(s.url);
        const height = s.hint || (srcs.length === 1 ? vh : 0);
        const ext = hls
          ? 'ts'
          : (s.url.split('?')[0].match(/\.(mp4|webm|m4v|mov|flv|mkv)$/i)?.[1] || 'mp4').toLowerCase();
        return {
          label: s.label || (height ? height + 'p' : hls ? 'HLS' : ext.toUpperCase()),
          height,
          url: s.url,
          ext,
          type: hls ? 'hls' : 'direct',
        };
      });
      for (const q of qualities) keys.push(normKey(q.url));
      badgeCandidates.push({ el: v, keys, quick: !IS_YT && r.width >= 200, kind: 'video' });
      out.push({
        source: 'dom',
        title: cleanTitle(),
        thumb: v.poster ? abs(v.poster) : '',
        w: v.videoWidth || 0,
        h: vh,
        rw: Math.round(r.width),
        rh: Math.round(r.height),
        duration: isFinite(v.duration) ? v.duration : 0,
        sig: sig(v),
        keys,
        qualities,
      });
    }
    // Shorts keep the neighbouring videos in the page: only the one that is on screen gets the arrow. It sits above
    // the player's control bar, which would otherwise be covered.
    const main = ytPlayers.sort((a, b) => b.area - a.area)[0];
    if (main && main.area > 0) {
      main.c.quick = true;
      main.c.lift = 58;
    }
    // With several streaming players there is no telling which stream belongs to which: no arrow then
    const streams = badgeCandidates.filter((c) => c.stream);
    if (streams.length > 1) for (const c of streams) c.quick = false;
    return out;
  }

  function collectTwitter() {
    if (!IS_TW || !twItems.size) return [];
    // Only list videos whose tweet is still on the page (the timeline drops tweets as you scroll)
    const ids = new Map(); // tweet id -> account named by a link to it ('' when none does)
    for (const a of document.querySelectorAll('a[href*="/status/"]')) {
      const href = a.getAttribute('href') || '';
      const m = href.match(/\/status\/(\d+)/);
      if (m && !ids.get(m[1])) ids.set(m[1], accountOf(statusOf(href)?.[1]));
    }
    // The poster's address is not always spelled like the API's thumbnail (X drops the .jpg and adds ?format=webp)
    const bare = (u) => normKey(u).replace(/\.(jpe?g|png|webp)$/i, '');
    const posters = new Map();
    for (const v of document.querySelectorAll('video[poster]')) posters.set(bare(v.poster), v);
    const out = [];
    for (const it of twItems.values()) {
      const tk = bare(it.thumb);
      const present = (it.tweetId && ids.has(it.tweetId)) || posters.has(tk);
      if (!present) continue;
      const vs = [...it.variants].sort((a, b) => b.bitrate - a.bitrate);
      const qualities = vs.map((v) => ({
        label: it.type === 'animated_gif' ? 'GIF' : v.h ? v.h + 'p' : Math.round(v.bitrate / 1000) + 'kbps',
        height: v.h,
        url: v.url,
        ext: 'mp4',
        type: 'direct',
        bitrate: v.bitrate,
      }));
      const el = posters.get(tk);
      const keys = ['tw-vid:' + it.id, normKey(it.thumb), tk];
      if (el) badgeCandidates.push({ el, keys, quick: true, kind: 'video' });
      out.push({
        key: 'tw-vid:' + it.id,
        source: 'site',
        title: tweetTitle(it.user, it.text, it.tweetId),
        account: it.user || ids.get(it.tweetId) || '',
        thumb: it.thumb,
        w: it.w,
        h: it.h,
        duration: it.duration,
        siteMain: true,
        sig: el ? sig(el) : '',
        keys,
        qualities,
      });
    }
    return out;
  }

  /**
   * X videos with no mp4 list in the page's API data (most of them now: the player streams HLS). They are told apart
   * by the id inside the poster's address, which is also in the playlist's address; the qualities are filled in by
   * the background once it has seen that playlist.
   */
  function collectTwitterHls() {
    if (!IS_TW) return [];
    const out = [];
    const seen = new Set();
    for (const el of document.querySelectorAll('video[poster]')) {
      const id = el.poster.match(/\/(?:amplify|ext_tw)_video_thumb\/(\d+)\//)?.[1];
      if (!id || seen.has(id)) continue;
      seen.add(id);
      if ([...twItems.values()].some((it) => (it.thumb || '').includes('/' + id + '/'))) continue;
      const info = twImageInfo(el, el.poster) || { title: '', account: '' };
      const keys = ['tw-hls:' + id, normKey(el.poster)];
      badgeCandidates.push({ el, keys, quick: true, kind: 'video' });
      out.push({
        key: 'tw-hls:' + id,
        source: 'site',
        title: info.title,
        account: info.account,
        thumb: el.poster,
        w: el.videoWidth || 0,
        h: el.videoHeight || 0,
        duration: el.duration > 0 && isFinite(el.duration) ? el.duration : 0,
        siteMain: true,
        sig: sig(el),
        keys,
        qualities: [],
      });
    }
    return out;
  }

  function ytCurrentId() {
    try {
      const u = new URL(location.href);
      return u.searchParams.get('v') || (u.pathname.match(/^\/(shorts|live|embed)\/([\w-]{6,})/) || [])[2] || '';
    } catch {
      return '';
    }
  }

  function collectCapture() {
    if (!IS_YT || !mseStatus || window !== window.top) return [];
    const s = mseStatus;
    const id = ytCurrentId();
    if (!id || s.videoId !== id) return [];
    const aud = [...s.audio].sort((a, b) => b.cov - a.cov)[0];
    const vids = s.video.filter((g) => g.cov > 0.01 || s.video.length === 1).sort((a, b) => b.h - a.h);
    const codecName = (c) => (/avc1/.test(c) ? 'H.264' : /vp0?9/.test(c) ? 'VP9' : /av01/.test(c) ? 'AV1' : '');
    const qualities = vids.map((g) => ({
      label: `${g.h ? g.h + 'p' : '视频'} ${codecName(g.codec)}`.trim(),
      codec: codecName(g.codec),
      height: g.h,
      type: 'capture',
      vgid: g.gid,
      agid: aud ? aud.gid : '',
      ext: 'mp4',
      cov: g.cov,
      holes: g.holes,
      gaps: g.gaps,
      size: g.bytes + (aud ? aud.bytes : 0),
    }));
    if (!qualities.length && aud) {
      qualities.push({
        label: '仅音频',
        codec: '',
        height: 0,
        type: 'capture',
        vgid: '',
        agid: aud.gid,
        ext: 'm4a',
        cov: aud.cov,
        holes: aud.holes,
        gaps: aud.gaps,
        size: aud.bytes,
      });
    }
    const bestV = vids.reduce((m, g) => Math.max(m, g.cov), 0);
    const thumb = `https://i.ytimg.com/vi/${id}/hqdefault.jpg`;
    return [
      {
        key: 'yt:' + id,
        source: 'site',
        title: s.title,
        thumb,
        duration: s.duration || 0,
        siteMain: true,
        posterOnly: true,
        keys: ['yt:' + id, pageKeyOf(location.href), normKey(thumb)],
        qualities,
        // Video coverage already accounts for the audio track's gaps (see status() in mse.js)
        capture: {
          cov: aud ? bestV : 0,
          filling: !!s.filling,
          fillResult: s.fillResult || '',
          hasAudio: !!aud,
          full: !!s.full,
          rejected: s.rejected | 0,
          captureErrors: s.captureErrors | 0,
        },
      },
    ];
  }

  /** then(error) is called once the background has the report; '' when it arrived */
  function scan(then) {
    scanTimer = null;
    badgeCandidates = [];
    const images = collectImages();
    const videos = collectVideos();
    const site = [...collectTwitter(), ...collectTwitterHls(), ...collectCapture()];
    const keys = [...new Set(badgeCandidates.flatMap((c) => c.keys))];
    const payload = { type: 'scan', pageUrl: location.href, title: cleanTitle(), images, videos, site, keys };
    const s = JSON.stringify(payload);
    if (s === lastPayload && !forced) {
      applyBadges();
      return;
    }
    lastPayload = s;
    forced = false;
    try {
      chrome.runtime.sendMessage(payload, (res) => {
        // No answer (the background was asleep or restarting): keep what is known, the arrows do not depend on it
        const error = chrome.runtime.lastError?.message || '';
        if (!error) downKeys = new Set(res?.down || []);
        else lastPayload = '';
        applyBadges();
        then?.(error);
      });
    } catch {
      // After an extension reload the old content script loses its connection
      then?.(RELOADED);
    }
  }

  /** Report everything again right now, even if nothing changed since the last report */
  function rescan(then) {
    clearTimeout(scanTimer);
    forced = true;
    scan(then);
  }

  function queueScan(delay = 300) {
    if (scanTimer) return;
    scanTimer = setTimeout(scan, delay);
  }

  // ---- Page badges: a green check on downloaded items, a blue download arrow on the rest ----
  let host = null;
  let layer = null;
  let badges = []; // {el, node, mode: 'done' | 'dl', keys, kind}
  let menu = null; // open category menu: {b, node, lostAt}
  const MENU_GRACE = 800; // ms an open menu survives without a visible arrow (re-render, controls fading in)
  const RELOADED = '扩展已更新，请刷新页面 / reload this page';

  const CHECK_SVG =
    '<svg viewBox="0 0 12 12" fill="none" stroke="#fff" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M2.2 6.4l2.6 2.6 5-5.6"/></svg>';
  const ARROW_SVG =
    '<svg viewBox="0 0 12 12" fill="none" stroke="#fff" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M6 2v6.2M3.2 5.6L6 8.4l2.8-2.8"/></svg>';

  // A player that changes size (theater mode, a side panel opening) moves its badge at once, not at the next tick
  const resizeWatch = new ResizeObserver(() => positionBadges());

  function ensureLayer() {
    if (layer && host.isConnected) return;
    host = document.createElement('div');
    host.id = '__victorload_badges';
    host.style.cssText = 'all:initial;position:fixed;inset:0;pointer-events:none;z-index:2147483647;';
    const root = host.attachShadow({ mode: 'open' });
    root.innerHTML = `<style>
      .b{position:fixed;left:0;top:0;width:15px;height:15px;border-radius:50%;background:#16a34a;
         box-shadow:0 0 0 1.5px #fff,0 1px 3px rgba(0,0,0,.45);display:none;align-items:center;justify-content:center}
      .b svg{width:9px;height:9px}
      .b.dl{background:#2563eb;pointer-events:auto;cursor:pointer}
      .b.dl:hover{background:#1d4ed8}
      .b.busy{opacity:.55;pointer-events:none}
      .b.fail{background:#dc2626}
      .m{position:fixed;left:0;top:0;box-sizing:border-box;min-width:120px;max-width:220px;max-height:250px;overflow-y:auto;
         overscroll-behavior:contain;scrollbar-width:thin;padding:4px;border-radius:10px;background:#fff;color:#16181d;
         pointer-events:auto;box-shadow:0 8px 24px rgba(0,0,0,.35),0 0 0 1px rgba(0,0,0,.08);font:13px/1.4 system-ui,sans-serif}
      .m button{display:block;width:100%;border:0;background:none;color:inherit;font:inherit;text-align:left;padding:6px 10px;
         border-radius:6px;cursor:pointer;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
      .m button.none{opacity:.7}
      .m button:hover,.m button:focus-visible{background:#2563eb;color:#fff;opacity:1}
      @media (prefers-color-scheme:dark){.m{background:#1f232b;color:#eceef3;color-scheme:dark}}
    </style><div id="l"></div>`;
    layer = root.getElementById('l');
    (document.documentElement || document.body).appendChild(host);
  }

  // Keep clicks away from the page (a video or tweet underneath would react to them)
  function isolate(node) {
    for (const ev of ['mousedown', 'mouseup', 'pointerdown', 'pointerup', 'click', 'dblclick'])
      node.addEventListener(ev, (e) => e.stopPropagation());
  }

  function closeMenu() {
    menu?.node.remove();
    menu = null;
  }

  function openMenu(b, cats, noneLabel) {
    closeMenu();
    const node = document.createElement('div');
    node.className = 'm';
    isolate(node);
    for (const cat of ['', ...cats]) {
      const item = document.createElement('button');
      item.textContent = cat || noneLabel;
      item.title = item.textContent;
      if (!cat) item.className = 'none';
      item.addEventListener('click', (e) => {
        e.preventDefault();
        const arrow = menu?.b || b; // the page may have replaced the element, and with it the arrow
        closeMenu();
        startQuickDownload(arrow, cat);
      });
      node.appendChild(item);
    }
    layer.parentNode.appendChild(node);
    menu = { b, node, lostAt: 0 };
    positionBadges();
  }

  function placeMenu() {
    // Above the arrow and right-aligned with it; below when there is no room above
    const { b, node } = menu;
    const a = b.node.getBoundingClientRect();
    const w = node.offsetWidth;
    const tall = node.offsetHeight;
    const x = Math.max(4, Math.min(a.right - w, innerWidth - w - 4));
    const y = a.top - tall - 4 >= 4 ? a.top - tall - 4 : Math.max(4, Math.min(a.bottom + 4, innerHeight - tall - 4));
    node.style.transform = `translate(${Math.round(x)}px,${Math.round(y)}px)`;
  }

  /** The arrow was clicked: download right away, or ask for a category first when that is turned on */
  function onArrow(b) {
    if (menu?.b === b) return closeMenu();
    closeMenu();
    const [on, list] = b.kind === 'image' ? ['imgCatOn', 'imgCats'] : ['vidCatOn', 'vidCats'];
    if (b.node.classList.contains('busy') || !settings[on] || !settings[list]?.length) return startQuickDownload(b);
    try {
      // The background answers with the names and the translated "no category" label
      chrome.runtime.sendMessage({ type: 'cat-menu', kind: b.kind }, (res) => {
        // Categories are on, so where the file goes is the user's choice: without the list, do not download
        const error = chrome.runtime.lastError?.message || (Array.isArray(res?.cats) ? '' : res?.error || 'no answer');
        if (error) return markFailed(b, error);
        if (!res.cats.length) return startQuickDownload(b);
        openMenu(b, res.cats, res.none);
      });
    } catch {
      markFailed(b, RELOADED);
    }
  }

  function markFailed(b, why) {
    // Hovering a failed arrow says why
    b.node.title = 'VictorLoad: ' + why;
    b.node.classList.add('fail');
    setTimeout(() => b.node.classList.remove('fail'), 1800);
  }

  function startQuickDownload(b, category = '') {
    if (b.node.classList.contains('busy')) return;
    b.node.classList.remove('fail');
    b.node.classList.add('busy');
    const done = (ok, why) => {
      b.node.classList.remove('busy');
      if (ok) b.node.title = 'VictorLoad';
      else markFailed(b, why);
    };
    const send = (retry) => {
      try {
        // The background downloads the highest quality through the same path as the panel's buttons
        chrome.runtime.sendMessage({ type: 'quick-download', keys: b.keys, category, stream: b.stream }, (res) => {
          if (chrome.runtime.lastError) return done(false, chrome.runtime.lastError.message);
          // The background was restarted and no longer knows what is on this page: tell it, then try once more
          if (res?.rescan && retry) return rescan((error) => (error ? done(false, error) : send(false)));
          done(!!res?.ok, res?.error || 'no answer');
        });
      } catch {
        done(false, RELOADED);
      }
    };
    send(true);
  }

  function applyBadges() {
    if (dropIfOrphaned()) return;
    // el -> {mode, keys}. A downloaded item always shows the check, never the arrow.
    const want = new Map();
    for (const c of badgeCandidates) {
      if (c.keys.some((k) => downKeys.has(k))) {
        if (settings.showBadge) want.set(c.el, { mode: 'done', keys: c.keys });
      } else if (settings.pageDlBtn && c.quick && c.keys.length && !want.has(c.el)) {
        want.set(c.el, { mode: 'dl', keys: c.keys, kind: c.kind, stream: c.stream, lift: c.lift || 0 });
      }
    }
    // Remove badges that are no longer needed (or changed from arrow to check)
    badges = badges.filter((b) => {
      const w = want.get(b.el);
      if (w && w.mode === b.mode && b.el.isConnected) {
        b.keys = w.keys;
        b.kind = w.kind;
        b.stream = w.stream;
        b.lift = w.lift;
        return true;
      }
      resizeWatch.unobserve(b.el);
      b.node.remove();
      return false;
    });
    if (want.size) ensureLayer();
    for (const [el, w] of want) {
      if (badges.some((b) => b.el === el)) continue;
      const node = document.createElement('div');
      node.className = w.mode === 'dl' ? 'b dl' : 'b';
      node.innerHTML = w.mode === 'dl' ? ARROW_SVG : CHECK_SVG;
      const b = { el, node, mode: w.mode, keys: w.keys, kind: w.kind, stream: w.stream, lift: w.lift };
      resizeWatch.observe(el);
      if (w.mode === 'dl') {
        node.title = 'VictorLoad';
        isolate(node);
        node.addEventListener('click', (e) => {
          e.preventDefault();
          onArrow(b);
        });
      }
      layer.appendChild(node);
      badges.push(b);
    }
    // The page re-rendered the element under an open menu: the menu moves on to the new arrow
    if (menu && !badges.includes(menu.b)) {
      const next = badges.find(
        (x) => x.mode === 'dl' && x.kind === menu.b.kind && x.keys.some((k) => menu.b.keys.includes(k)),
      );
      if (next) menu.b = next;
    }
    positionBadges();
  }

  /**
   * The badge layer is above the whole page, so without a check it would also show through whatever covers
   * the element (a photo viewer, a dialog, a sticky bar). Sample the page just beside the badge: the element
   * (or something inside the same card, like a link layer) must be what the user would see there.
   */
  function isOnTop(el, x, y) {
    const hit = document.elementFromPoint(Math.max(0, x), Math.max(0, y));
    if (!hit) return false;
    if (hit === host) return true; // our own category menu or another badge
    if (hit === el || el.contains(hit) || hit.contains(el)) return true;
    let a = hit.parentElement;
    while (a && !a.contains(el)) a = a.parentElement;
    if (!a) return false;
    const ar = a.getBoundingClientRect();
    const er = el.getBoundingClientRect();
    return ar.width * ar.height <= er.width * er.height * 2.5;
  }

  /**
   * The part of the element that can actually be seen: its box cut down by the window and by every ancestor
   * that clips (a carousel that shows only part of a picture, a cropped tall image).
   */
  function visibleRect(el, r) {
    let left = Math.max(r.left, 0);
    let top = Math.max(r.top, 0);
    let right = Math.min(r.right, innerWidth);
    let bottom = Math.min(r.bottom, innerHeight);
    let position = getComputedStyle(el).position;
    for (let p = el.parentElement; p && p !== document.body && p !== document.documentElement; p = p.parentElement) {
      if (position === 'fixed') break;
      const s = getComputedStyle(p);
      // An absolutely positioned box is not clipped by ancestors that are not positioned themselves
      if (position === 'absolute' && s.position === 'static') continue;
      position = s.position;
      const clipX = s.overflowX !== 'visible';
      const clipY = s.overflowY !== 'visible';
      if (!clipX && !clipY) continue;
      const c = p.getBoundingClientRect();
      if (clipX) {
        left = Math.max(left, c.left);
        right = Math.min(right, c.right);
      }
      if (clipY) {
        top = Math.max(top, c.top);
        bottom = Math.min(bottom, c.bottom);
      }
    }
    return { left, top, right, bottom };
  }

  /**
   * Where the picture itself is drawn. A picture that fills its box with object-fit: contain (X's photo viewer) is
   * letterboxed inside it, and the box is far larger than what the user sees: a badge on the box's corner lands on
   * the viewer's toolbar instead of on the picture.
   */
  function pictureRect(el, r) {
    if (el.tagName !== 'IMG' || !el.naturalWidth || !el.naturalHeight || !r.width || !r.height) return r;
    const fit = getComputedStyle(el).objectFit;
    if (fit !== 'contain' && fit !== 'scale-down') return r;
    let scale = Math.min(r.width / el.naturalWidth, r.height / el.naturalHeight);
    if (fit === 'scale-down') scale = Math.min(scale, 1);
    const width = el.naturalWidth * scale;
    const height = el.naturalHeight * scale;
    const left = r.left + (r.width - width) / 2;
    const top = r.top + (r.height - height) / 2;
    return { left, top, right: left + width, bottom: top + height, width, height };
  }

  function positionBadges() {
    for (const b of badges) {
      const r = pictureRect(b.el, b.el.getBoundingClientRect());
      const min = b.mode === 'dl' ? 120 : 24; // arrows only on content-sized elements, never on small icons
      let vis =
        b.el.isConnected &&
        r.width >= min &&
        r.height >= min &&
        r.bottom > 0 &&
        r.right > 0 &&
        r.top < innerHeight &&
        r.left < innerWidth;
      let x = 0;
      let y = 0;
      if (vis) {
        const v = visibleRect(b.el, r);
        vis = v.right - v.left >= 24 && v.bottom - v.top >= 24; // enough showing to hold a badge
        x = v.right - 15 - 5;
        y = v.bottom - 15 - 5 - (b.lift || 0);
      }
      // Probe 3px up-left of the badge: our own arrow sits at (x, y) and must not be what we hit
      if (vis && !isOnTop(b.el, x - 3, y - 3)) vis = false;
      b.node.style.display = vis ? 'flex' : 'none';
      if (vis) b.node.style.transform = `translate(${Math.round(x)}px,${Math.round(y)}px)`;
    }
    // The menu belongs to its arrow: it follows it, and goes only when the arrow stays away
    if (!menu) return;
    if (badges.includes(menu.b) && menu.b.node.style.display !== 'none') {
      menu.lostAt = 0;
      placeMenu();
    } else if (!menu.lostAt) menu.lostAt = Date.now();
    else if (Date.now() - menu.lostAt > MENU_GRACE) closeMenu();
  }

  /** After the extension is reloaded or updated, this copy of the script is cut off: its arrows would do nothing */
  function dropIfOrphaned() {
    if (chrome.runtime?.id) return false;
    closeMenu();
    host?.remove();
    badges = [];
    badgeCandidates = [];
    mo.disconnect();
    resizeWatch.disconnect();
    timers.forEach(clearInterval);
    return true;
  }

  document.addEventListener(
    'pointerdown',
    (e) => {
      const path = e.composedPath();
      // Events from inside the shadow root are retargeted to the host; the menu and arrows stop their own
      if (menu && !path.includes(host)) closeMenu();
    },
    true,
  );
  document.addEventListener('keydown', (e) => e.key === 'Escape' && closeMenu(), true);

  // ---- Events ----
  const pendingControls = new Map();
  window.addEventListener('message', (e) => {
    if (e.source !== window || !e.data || e.data.__victorload !== 1) return;
    if (e.data.kind === 'mse-control') {
      const control = pendingControls.get(e.data.requestId);
      if (control) {
        clearTimeout(control.timer);
        pendingControls.delete(e.data.requestId);
        control.respond({ ok: e.data.ok === true });
      }
    } else if (e.data.kind === 'tw-video') {
      const it = e.data.item;
      twItems.set(it.id, it);
      queueScan(200);
    } else if (e.data.kind === 'tw-tweet') {
      twTweets.set(e.data.tweet.id, e.data.tweet);
      queueScan(200);
    } else if (e.data.kind === 'mse-status') {
      mseStatus = e.data.status;
      queueScan(100);
    } else if (e.data.kind === 'mse-save') {
      const { jobId, state, pct, name, error, holes, gaps } = e.data;
      try {
        chrome.runtime.sendMessage({
          type: 'cap-result',
          jobId,
          state,
          pct,
          name,
          error,
          holes,
          gaps,
          pageUrl: location.href,
          title: cleanTitle(),
        });
      } catch (err) {
        // Catches synchronous send failures only. Async delivery failures remain a known issue.
        console.warn('[VictorLoad] could not report the save result; reload the page', err);
      }
    }
  });

  chrome.runtime.onMessage.addListener((msg, _sender, respond) => {
    if (msg?.type === 'rescan') {
      forced = true;
      queueScan(20);
      // Ask the MAIN-world capture script (YouTube only) to resend its status
      window.postMessage({ __victorloadCmd: 1, cmd: 'status' }, '*');
      replayTwitter();
    } else if (msg?.type === 'cap-save') {
      // auto: buffer the missing parts first, then save; otherwise save what is captured right now
      window.postMessage(
        {
          __victorloadCmd: 1,
          cmd: msg.auto ? 'autosave' : 'save',
          jobId: msg.jobId,
          vgid: msg.vgid,
          agid: msg.agid,
          name: msg.name,
        },
        '*',
      );
    } else if (msg?.type === 'cap-ctl') {
      // Only acknowledge after the MAIN-world script actually processed the command.
      const requestId = msg.requestId;
      const timer = setTimeout(() => {
        pendingControls.delete(requestId);
        respond({ ok: false });
      }, 4000);
      pendingControls.set(requestId, { timer, respond });
      window.postMessage({ __victorloadCmd: 1, cmd: msg.cmd, requestId }, '*');
      return true;
    }
  });

  chrome.storage.local.get('settings').then((r) => {
    settings = { showBadge: true, pageDlBtn: true, ...(r.settings || {}) };
    applyBadges();
  });
  chrome.storage.onChanged.addListener((ch, area) => {
    if (area === 'local' && ch.settings) {
      settings = { showBadge: true, pageDlBtn: true, ...(ch.settings.newValue || {}) };
      applyBadges();
    }
  });

  const mo = new MutationObserver(() => queueScan());
  mo.observe(document.documentElement, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ['src', 'srcset', 'poster', 'href', 'data-src'],
  });
  document.addEventListener('load', () => queueScan(400), true);
  document.addEventListener('loadedmetadata', () => queueScan(200), true);
  addEventListener('scroll', positionBadges, { capture: true, passive: true });
  addEventListener('resize', () => {
    positionBadges();
    queueScan(500);
  });
  const timers = [];
  timers.push(
    setInterval(() => {
      if (document.visibilityState === 'visible') queueScan(0);
    }, 1500),
  );
  // Layout can change without a scroll or resize event (a player animating, a menu opening)
  timers.push(
    setInterval(() => {
      if (dropIfOrphaned()) return;
      if (document.visibilityState === 'visible' && (badges.length || menu)) positionBadges();
    }, 500),
  );

  // In-page (SPA) navigation
  let lastHref = location.href;
  setInterval(() => {
    if (location.href !== lastHref) {
      lastHref = location.href;
      forced = true;
      queueScan(300);
    }
  }, 700);

  // inject.js (X only) posted what it read from the page's API responses before this script was listening: ask again
  function replayTwitter() {
    if (IS_TW) window.postMessage({ __victorloadCmd: 1, cmd: 'tw-replay' }, '*');
  }
  replayTwitter();

  queueScan(50);
})();
