// fullscreen.js: keeps YouTube's own player (captions, quality, speed menus) in fullscreen.
//
// On iPhone, real fullscreen hands the <video> to Apple's player and YouTube's controls
// disappear. Here the Fullscreen API is replaced with a fake one: the player *container*
// (video + YouTube's control overlay) is stretched over the whole screen with CSS, and the
// app is told to hide the status bar and rotate to landscape (works even with rotation lock on).
(function () {
  'use strict';
  if (window.__bytFullscreen) return;
  window.__bytFullscreen = true;
  const log = function () {
    const args = ['[fullscreen]'].concat(Array.prototype.slice.call(arguments));
    (window.__bytLog || console.log).apply(null, args);
  };
  const send = function (obj) { if (window.__bytSend) window.__bytSend(obj); };

  const PLAYER = '#movie_player, .html5-video-player';
  // On m.youtube the controls overlay is a *sibling* of #movie_player, so we fullscreen
  // the nearest container that holds both.
  const CONTAINERS = '#player-container-id, ytm-player, .player-container';
  const CONTROLS = '#player-control-container, ytm-custom-control, #player-control-overlay, .player-controls-content';

  let fsEl = null;   // element we stretch (container)
  let reqEl = null;  // element YouTube asked to fullscreen (what fullscreenElement reports)
  let savedScroll = 0;
  let savedViewport = null;
  let fsPageKey = '';
  let relatedOpen = false; // user swiped up in fullscreen -> YouTube's "More videos" panel is open
  let noEnterUntil = 0;     // no re-entering fullscreen until then (after a swipe-down exit)
  let relatedCheck = null; // pending check after a swipe up in fullscreen
  const SWIPE_MAX_MS = 1000; // a slower drag isn't a swipe (v31: was 700)

  // Hide YouTube's fullscreen like/dislike/share/save bar. It sits over the seek bar and the
  // exit button and swallows their taps. Found via the like button and climbed up to the
  // largest wrapper that doesn't also contain the time display, seek bar or other controls.
  const KEEP = '.fullscreen-icon, .player-settings-icon, video, [role="slider"], [class*="progress-bar" i], ' +
    '[class*="ProgressBar"], [class*="time-display" i], [class*="TimeDisplay"], [class*="timestamp" i]';
  function hideActionBar() {
    if (!fsEl) return;
    const like = fsEl.querySelector('button[aria-label*="like" i], [class*="like-button" i], [class*="LikeButton"]');
    if (!like || like.closest('.byt-hidden')) return;
    let node = like;
    while (node.parentElement && node.parentElement !== fsEl && !node.parentElement.querySelector(KEEP)) {
      node = node.parentElement;
    }
    node.classList.add('byt-hidden');
    log('hid action bar: ' + describe(node));
  }
  setInterval(hideActionBar, 500);

  function pageKey() {
    return location.pathname + '|' + (new URLSearchParams(location.search).get('v') || '');
  }

  // Is YouTube's fullscreen "More videos" panel showing? (the small entry-point button doesn't count)
  function relatedPanelVisible() {
    const els = document.querySelectorAll('[class*="RelatedVideos"], [class*="relatedVideos"], [class*="related-videos"], [class*="WatchNext"], [class*="watch-next"]');
    for (let i = 0; i < els.length; i++) {
      const el = els[i];
      if (/EntryPoint|entrypoint/.test(el.className)) continue;
      const r = el.getBoundingClientRect();
      if (r.height > 120 && r.width > 120 && r.bottom > 0 && r.top < innerHeight) return true;
    }
    return false;
  }

  // ---- CSS for the fake fullscreen
  const style = document.createElement('style');
  style.textContent = `
    html.byt-fs-active, html.byt-fs-active body { overflow: hidden !important; }
    .byt-fs-ancestor { transform: none !important; filter: none !important; backdrop-filter: none !important;
      perspective: none !important; contain: none !important; will-change: auto !important;
      z-index: 2147483646 !important; }
    .byt-fs { position: fixed !important; top: 0 !important; left: 0 !important; right: 0 !important; bottom: 0 !important;
      width: 100vw !important; height: 100vh !important; height: 100dvh !important;
      max-width: none !important; max-height: none !important; min-height: 0 !important;
      margin: 0 !important; padding: 0 !important;
      z-index: 2147483000 !important; background: #000 !important; transform: none !important; }
    /* menus/sheets YouTube opens elsewhere in the page must sit above the fullscreen player */
    html.byt-fs-active .byt-fs-popup,
    html.byt-fs-active :is(bottom-sheet-container, ytm-bottom-sheet-renderer, .bottom-sheet-container,
      ytm-menu-popup-renderer, ytm-dialog, .dialog-container, ytm-popup-container, #popup-container,
      .player-settings-menu) { z-index: 2147483647 !important; }
    .byt-fs #player, .byt-fs .player-size, .byt-fs #movie_player, .byt-fs .html5-video-player,
    .byt-fs .html5-video-container, .byt-fs #player-control-container, .byt-fs ytm-custom-control,
    .byt-fs #player-control-overlay {
      width: 100% !important; height: 100% !important; max-width: none !important; max-height: none !important;
      min-height: 0 !important; padding: 0 !important; margin: 0 !important; top: 0 !important; left: 0 !important; }
    .byt-fs #player-control-container, .byt-fs ytm-custom-control, .byt-fs #player-control-overlay {
      position: absolute !important; z-index: 10 !important; }
    /* Keep the seek bar out of the iPhone home-bar gesture zone at the bottom edge */
    .byt-fs #player-control-container { height: calc(100% - 30px) !important; }
    /* Hide the "More videos" button (it covered the exit-fullscreen button). Swiping up still opens the panel. */
    .byt-fs .fullscreen-watch-next-entrypoint-wrapper,
    .byt-fs ytm-fullscreen-related-videos-entry-point-view-model { display: none !important; }
    .byt-fs .byt-hidden { display: none !important; }
    .byt-fs video { width: 100% !important; height: 100% !important; left: 0 !important; top: 0 !important;
      object-fit: contain !important; }
  `;
  (document.head || document.documentElement).appendChild(style);

  // ---- helpers
  function describe(el) {
    if (!el) return 'null';
    if (el === document) return 'document';
    const cls = (typeof el.className === 'string' && el.className) ? '.' + el.className.trim().split(/\s+/).slice(0, 3).join('.') : '';
    return el.tagName.toLowerCase() + (el.id ? '#' + el.id : '') + cls;
  }
  function videoAspect(root) {
    const v = (root || document).querySelector('video') || document.querySelector('video');
    return (v && v.videoWidth && v.videoHeight) ? v.videoWidth / v.videoHeight : 16 / 9;
  }

  function pickTarget(el) {
    if (!el || el === document.documentElement || el === document.body) el = document.querySelector(PLAYER);
    if (!el) return null;
    const container = el.closest(CONTAINERS);
    if (container) return container;
    // Fallback: climb until we find an ancestor that also holds the controls.
    for (let cur = el; cur && cur !== document.body; cur = cur.parentElement) {
      if (cur.matches(CONTROLS) || cur.querySelector(CONTROLS)) return cur;
    }
    return el;
  }

  // Pin page zoom at 1 while fullscreen; a zoomed page after rotation pushes controls off-screen.
  function lockViewport(on) {
    let meta = document.querySelector('meta[name="viewport"]');
    if (on) {
      if (!meta) { meta = document.createElement('meta'); meta.name = 'viewport'; (document.head || document.documentElement).appendChild(meta); }
      if (savedViewport === null) savedViewport = meta.getAttribute('content') || '';
      meta.setAttribute('content', 'width=device-width, initial-scale=1, minimum-scale=1, maximum-scale=1, user-scalable=no');
    } else if (meta && savedViewport !== null) {
      meta.setAttribute('content', savedViewport);
      savedViewport = null;
    }
  }

  function callerStack() {
    return (new Error().stack || '').split('\n').slice(2, 6).map(function (s) { return s.trim().slice(0, 120); }).join(' | ');
  }

  // While fullscreen: anything YouTube adds to <body> (settings sheet, menus) is lifted
  // above the player, and logged so we can see what it is.
  const popupObserver = new MutationObserver(function (records) {
    if (!fsEl) return;
    records.forEach(function (r) {
      r.addedNodes.forEach(function (n) {
        if (n.nodeType !== 1 || /^(STYLE|SCRIPT|LINK|META)$/.test(n.tagName)) return;
        n.classList.add('byt-fs-popup');
        log('popup added while fullscreen: ' + describe(n));
      });
    });
  });
  function watchBody(on) {
    if (on && document.body) popupObserver.observe(document.body, { childList: true });
    else popupObserver.disconnect();
  }

  function fire(target) {
    const t = (target && target.isConnected) ? target : document;
    ['fullscreenchange', 'webkitfullscreenchange'].forEach(function (type) {
      t.dispatchEvent(new Event(type, { bubbles: true, composed: true }));
    });
    // let the player re-measure itself (again after the rotation animation)
    [50, 400, 900].forEach(function (ms) {
      setTimeout(function () { window.dispatchEvent(new Event('resize')); }, ms);
    });
  }

  function enter(requested) {
    // v32: right after a swipe-down exit, YouTube's own handler for the same swipe saw "not
    // fullscreen" and toggled it back on (the video rotated to portrait and straight back).
    if (Date.now() < noEnterUntil) {
      log('enter blocked: just exited by swipe down (requested=' + describe(requested) + ') ' + callerStack());
      fire(requested);  // tell the page it's still not fullscreen
      return;
    }
    const target = pickTarget(requested);
    if (!target) { log('enter: no player element'); return; }
    if (fsEl === target) { log('enter ignored: already fullscreen'); return; }
    if (fsEl) exit('switching target');
    savedScroll = window.scrollY;
    window.scrollTo(0, 0);
    reqEl = requested || target;
    fsEl = target;
    fsPageKey = pageKey();
    relatedOpen = false;
    lockViewport(true);
    target.classList.add('byt-fs');
    for (let a = target.parentElement; a && a !== document.documentElement; a = a.parentElement) {
      a.classList.add('byt-fs-ancestor');
    }
    document.documentElement.classList.add('byt-fs-active');
    const aspect = videoAspect(target);
    send({ type: 'fullscreen', fs: true, landscape: aspect > 1.05 });
    log('enter requested=' + describe(requested) + ' target=' + describe(target) + ' aspect=' + aspect.toFixed(2));
    watchBody(true);
    fire(reqEl);
  }

  function exit(reason) {
    if (!fsEl) return;
    log('exit because: ' + (reason || 'unknown'));
    watchBody(false);
    const el = reqEl || fsEl;
    fsEl.classList.remove('byt-fs');
    fsEl = null;
    reqEl = null;
    document.querySelectorAll('.byt-fs-ancestor').forEach(function (a) { a.classList.remove('byt-fs-ancestor'); });
    document.documentElement.classList.remove('byt-fs-active');
    lockViewport(false);
    send({ type: 'fullscreen', fs: false });
    fire(el);
    setTimeout(function () { window.scrollTo(0, savedScroll); }, 400);
  }
  window.__bytExitFullscreen = function () { exit('app (navigation)'); };

  // ---- replace the Fullscreen API
  function getter(obj, prop, fn) {
    try { Object.defineProperty(obj, prop, { configurable: true, get: fn }); } catch (e) { /* ignore */ }
  }
  const D = Document.prototype;
  getter(D, 'fullscreenElement', function () { return reqEl; });
  getter(D, 'webkitFullscreenElement', function () { return reqEl; });
  getter(D, 'webkitCurrentFullScreenElement', function () { return reqEl; });
  getter(D, 'fullscreenEnabled', function () { return true; });
  getter(D, 'webkitFullscreenEnabled', function () { return true; });
  getter(D, 'fullscreen', function () { return !!fsEl; });
  getter(D, 'webkitIsFullScreen', function () { return !!fsEl; });

  Element.prototype.requestFullscreen = function () { enter(this); return Promise.resolve(); };
  Element.prototype.webkitRequestFullscreen = function () { enter(this); };
  Element.prototype.webkitRequestFullScreen = Element.prototype.webkitRequestFullscreen;
  D.exitFullscreen = function () { exit('page called exitFullscreen: ' + callerStack()); return Promise.resolve(); };
  D.webkitExitFullscreen = function () { exit('page called webkitExitFullscreen: ' + callerStack()); };
  D.webkitCancelFullScreen = D.webkitExitFullscreen;

  // Block the hand-off to Apple's native video player.
  const V = HTMLVideoElement.prototype;
  V.webkitEnterFullscreen = function () { enter(this.closest(PLAYER) || this.parentElement); };
  V.webkitEnterFullScreen = V.webkitEnterFullscreen;
  V.webkitExitFullscreen = function () { exit('video.webkitExitFullscreen: ' + callerStack()); };
  V.webkitExitFullScreen = V.webkitExitFullscreen;
  getter(V, 'webkitSupportsFullscreen', function () { return true; });
  getter(V, 'webkitDisplayingFullscreen', function () { return !!fsEl; });

  // iOS keeps reporting the portrait screen size after rotating; report the real
  // viewport while in fullscreen so YouTube sizes the player correctly.
  try {
    const S = Screen.prototype;
    ['width', 'availWidth', 'height', 'availHeight'].forEach(function (prop) {
      const orig = Object.getOwnPropertyDescriptor(S, prop);
      if (!orig || !orig.get) return;
      const wide = prop.toLowerCase().indexOf('width') >= 0;
      getter(S, prop, function () {
        if (fsEl) return wide ? window.innerWidth : window.innerHeight;
        return orig.get.call(this);
      });
    });
  } catch (e) { log('screen shim failed', e); }

  // YouTube may ask for an orientation lock itself; forward it to the app.
  try {
    if (window.screen && screen.orientation) {
      screen.orientation.lock = function (o) { send({ type: 'orientation', lock: String(o) }); return Promise.resolve(); };
      screen.orientation.unlock = function () { send({ type: 'orientation', lock: 'unlock' }); };
    }
  } catch (e) { log('orientation shim failed', e); }

  // Leave fullscreen if the player disappears (in-app navigation, back gesture...).
  setInterval(function () { if (fsEl && !fsEl.isConnected) exit('player removed from page'); }, 1000);
  // YouTube also pushes/pops history entries when opening menus (e.g. Playback Settings),
  // so only leave fullscreen if the page actually moved away from this video.
  window.addEventListener('popstate', function () {
    if (!fsEl) return;
    if (pageKey() !== fsPageKey) exit('navigated away (' + fsPageKey + ' -> ' + pageKey() + ')');
    else log('popstate ignored (same video, probably a menu)');
  });
  window.addEventListener('hashchange', function () { if (fsEl) log('hashchange while fullscreen: ' + location.hash); });

  // ---- swipe gestures on the player: up = enter fullscreen, down = exit
  // ---- exit-fullscreen button: handle the tap ourselves (by position, so it works even if
  // something transparent covers the button, and YouTube's own toggle can't re-enter).
  function visible(el) {
    for (let n = el; n && n !== document.documentElement; n = n.parentElement) {
      const cs = getComputedStyle(n);
      if (cs.display === 'none' || cs.visibility === 'hidden' || parseFloat(cs.opacity) < 0.1) return false;
    }
    return true;
  }
  function exitButtonAt(x, y) {
    if (!fsEl) return null;
    const btns = fsEl.querySelectorAll('.fullscreen-icon, button[aria-label*="xit full screen" i]');
    for (let i = 0; i < btns.length; i++) {
      const r = btns[i].getBoundingClientRect();
      if (r.width && x >= r.left - 6 && x <= r.right + 6 && y >= r.top - 6 && y <= r.bottom + 6) {
        return visible(btns[i]) ? btns[i] : null;
      }
    }
    return null;
  }
  let sx = 0, sy = 0, st = 0, startPlayer = null, startTarget = null;  // current touch
  let suppressClickUntil = 0;
  document.addEventListener('touchend', function (e) {
    if (!fsEl || e.changedTouches.length !== 1) return;
    const t = e.changedTouches[0];
    const btn = exitButtonAt(t.clientX, t.clientY);
    if (!btn) return;
    if (Math.abs(t.clientX - sx) > 15 || Math.abs(t.clientY - sy) > 15) return; // a drag, not a tap
    const onTop = document.elementsFromPoint(t.clientX, t.clientY).slice(0, 3).map(describe).join(' > ');
    suppressClickUntil = Date.now() + 600;
    e.preventDefault();
    e.stopImmediatePropagation();
    exit('exit button tapped (onTop=' + onTop + ')');
  }, { passive: false, capture: true });
  // Swallow the click that follows, so YouTube's handler doesn't toggle fullscreen back on.
  document.addEventListener('click', function (e) {
    if (Date.now() < suppressClickUntil) { e.preventDefault(); e.stopImmediatePropagation(); }
  }, true);

  // Swipes that start on a sheet/menu/dialog (Playback Settings, quality list...) belong to it.
  const SHEETS = '.byt-fs-popup, [role="dialog"], [role="menu"], [role="listbox"], ' +
    '[class*="sheet" i], [class*="popup" i], [class*="menu" i], [class*="dialog" i], [class*="overlay-panel" i]';
  document.addEventListener('touchstart', function (e) {
    startPlayer = null;
    startTarget = null;
    if (e.touches.length !== 1) return;
    const target = e.target;
    startTarget = target;
    startPlayer = target && target.closest ? (target.closest(CONTAINERS) || target.closest(PLAYER)) : null;
    // The panel was closed some other way (e.g. a tap): forget it, or the next swipe down is eaten.
    if (relatedOpen && fsEl) { try { if (!relatedPanelVisible()) relatedOpen = false; } catch (err) { /* ignore */ } }
    sx = e.touches[0].clientX; sy = e.touches[0].clientY; st = Date.now();
  }, { passive: true, capture: true });

  // On the watch page, a vertical drag on the player must not scroll the page (that triggers
  // the app's pull-to-refresh and reloads the video). Done with CSS touch-action instead of a
  // non-passive touchmove listener: such a listener makes every scroll and Shorts swipe in the
  // whole app wait for the page's JavaScript, which lags while YouTube loads a video.
  style.textContent += `
    html.byt-watch:not(.byt-fs-active) :is(${CONTAINERS}) {
      touch-action: pan-x pinch-zoom !important; }
    /* Shorts: pulling down on the first short must not bounce the page into pull-to-refresh.
       overscroll-behavior stops the Shorts scroller handing the pull to the page, and on the
       root it turns off the bounce the refresh control needs. */
    html.byt-shorts, html.byt-shorts body, html.byt-shorts * { overscroll-behavior-y: none !important; }
  `;
  function updateWatchClass() {
    const root = document.documentElement;
    root.classList.toggle('byt-watch', location.pathname === '/watch');
    root.classList.toggle('byt-shorts', location.pathname.indexOf('/shorts') === 0);
  }
  window.addEventListener('byt-navigate', updateWatchClass);
  window.addEventListener('popstate', updateWatchClass);
  updateWatchClass();

  // ---- Shorts black flash (v33). m.youtube plays every Short in the same <video>. On a swipe
  // it loads the next one and hides its thumbnail as soon as the video reports "playing", but
  // iOS draws the first frame ~200ms later, so the player's black background shows in between
  // (thumbnail -> black -> video). (v32's <video poster> wasn't drawn in that gap.) So: from
  // the moment the Short starts loading, cover the video with its own first frame
  // (frame0.jpg) and remove the cover only once a frame has actually been drawn.
  // v38: one cover per <video>. Sometimes a second <video> starts loading while the first is
  // still covered; with a single cover, the first lost it 3ms after it started playing,
  // before any frame was drawn, and flashed black.
  const COVER_ATTR = 'data-byt-cover';
  const covers = new Map();  // video -> { box, v, id, t0, img, played, others }
  function coverOff(c, how) {
    if (covers.get(c.v) !== c) return;
    covers.delete(c.v);
    c.box.removeAttribute(COVER_ATTR);
    c.box.style.removeProperty('--byt-cover');
    // Temporary (v36+): one line per cover, until the flash is confirmed gone.
    const now = performance.now();
    log('[shorts] cover ' + c.id + ' off via ' + how + ' after ' + Math.round(now - c.t0) + 'ms' +
      (c.played ? ' (' + Math.round(now - c.played) + 'ms after playing)' : ' (never playing)') +
      ', image ' + c.img + (c.others ? ', ' + c.others + ' other video(s) covered when it went on' : ''));
  }
  function coverOn(v) {
    const m = /^\/shorts\/([\w-]{6,})/.exec(location.pathname);
    if (!m) { covers.forEach(function (c) { coverOff(c, 'left Shorts'); }); return; }
    const box = v.closest('.html5-video-container') || v.parentElement;
    if (!box) return;
    const old = covers.get(v);
    if (old && old.id === m[1]) return;  // second emptied/loadstart of the same load
    if (old) coverOff(old, 'next Short');
    const src = 'https://i.ytimg.com/vi/' + m[1] + '/frame0.jpg';
    const c = { box: box, v: v, id: m[1], t0: performance.now(), img: 'not loaded yet', played: 0, others: covers.size };
    covers.set(v, c);
    // Same URL as the CSS background: starts the download right away, and the log shows
    // whether the cover had anything to show.
    const img = new Image();
    img.onload = function () { c.img = 'loaded in ' + Math.round(performance.now() - c.t0) + 'ms'; };
    img.onerror = function () { c.img = 'failed to load'; };
    img.src = src;
    box.style.setProperty('--byt-cover', 'url("' + src + '")');
    box.setAttribute(COVER_ATTR, '');
    setTimeout(function () { coverOff(c, '4s timeout'); }, 4000);
  }
  // A frame has been drawn: wait one more animation frame so it's on screen, then uncover.
  function frameShown(c, how) {
    requestAnimationFrame(function () { coverOff(c, how); });
  }
  style.textContent += `
    [${COVER_ATTR}]::after { content: ""; position: absolute; top: 0; left: 0; right: 0; bottom: 0;
      background: var(--byt-cover) center / cover no-repeat; z-index: 1; pointer-events: none; }
  `;
  ['emptied', 'loadstart'].forEach(function (type) {
    document.addEventListener(type, function (e) {
      if (!(e.target instanceof HTMLVideoElement)) return;
      try { coverOn(e.target); } catch (err) { log('[shorts] cover failed', err); }
    }, true);
  });
  document.addEventListener('playing', function (e) {
    const v = e.target;
    const c = covers.get(v);
    if (!c) return;
    if (!c.played) c.played = performance.now();
    if (v.requestVideoFrameCallback) {
      try { v.requestVideoFrameCallback(function () { frameShown(c, 'frame drawn'); }); } catch (err) { /* ignore */ }
    }
    // Fallbacks: time moving means frames are being drawn; never cover a playing video long.
    setTimeout(function () { coverOff(c, '1.5s after playing'); }, 1500);
  }, true);
  document.addEventListener('timeupdate', function (e) {
    const c = covers.get(e.target);
    if (c && e.target.currentTime > 0.05) frameShown(c, 'time moving');
  }, true);

  // Temporary (v39): how bright is each frame actually drawn in the first second of a Short?
  // The flash repeats on some Shorts more than others; if their first decoded frames are black,
  // this shows it (e.g. "brightness 2,3,2,88,90"). 0 = black, 255 = white. YouTube feeds the
  // video from a blob: URL, so reading its pixels from a canvas is allowed.
  const probe = document.createElement('canvas');
  probe.width = probe.height = 8;
  let probeCtx = null, probeBlocked = false;
  function brightness(v) {
    if (probeBlocked) return -1;
    try {
      if (!probeCtx) probeCtx = probe.getContext('2d', { willReadFrequently: true });
      probeCtx.drawImage(v, 0, 0, 8, 8);
      const d = probeCtx.getImageData(0, 0, 8, 8).data;
      let sum = 0;
      for (let i = 0; i < d.length; i += 4) sum += 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
      return Math.round(sum / 64);
    } catch (e) {
      probeBlocked = true;
      log('[shorts] frame probe blocked: ' + (e && e.name));
      return -1;
    }
  }
  const probing = new WeakSet();
  document.addEventListener('playing', function (e) {
    const v = e.target;
    const m = /^\/shorts\/([\w-]{6,})/.exec(location.pathname);
    if (!m || !(v instanceof HTMLVideoElement) || !v.requestVideoFrameCallback || probing.has(v) || probeBlocked) return;
    probing.add(v);
    const id = m[1], t0 = performance.now(), vals = [];
    let finished = false;
    const done = function () {
      if (finished) return;
      finished = true;
      probing.delete(v);
      if (vals.length) log('[shorts] ' + id + ' ' + v.videoWidth + 'x' + v.videoHeight + ' first frames brightness: ' + vals.join(','));
    };
    const onFrame = function () {
      if (finished) return;
      const b = brightness(v);
      if (b < 0) { finished = true; probing.delete(v); return; }
      vals.push(b);
      if (vals.length >= 15 || performance.now() - t0 > 1000) done();
      else v.requestVideoFrameCallback(onFrame);
    };
    setTimeout(done, 1500);  // paused or stalled: don't block probing this <video> for good
    try { v.requestVideoFrameCallback(onFrame); } catch (err) { done(); }
  }, true);

  document.addEventListener('touchend', function (e) {
    const player = startPlayer;
    startPlayer = null;
    if (!e.changedTouches.length) return;
    const dx = e.changedTouches[0].clientX - sx;
    const dy = e.changedTouches[0].clientY - sy;
    const ms = Date.now() - st;
    // v31: in fullscreen, log every downward drag we don't act on, so a swipe down that
    // "didn't work" shows why. (Taps and small drags are left out.)
    if (fsEl && dy >= 40) {
      const why = !player ? 'started outside the player (on ' + describe(startTarget) + ')' :
        ms > SWIPE_MAX_MS ? 'too slow (' + ms + 'ms)' :
        dy < 60 ? 'too short (' + Math.round(dy) + 'px)' :
        Math.abs(dy) < Math.abs(dx) * 1.5 ? 'too sideways (dx=' + Math.round(dx) + ' dy=' + Math.round(dy) + ')' : '';
      if (why) log('swipe down ignored: ' + why);
    }
    if (!player) return;
    if (ms > SWIPE_MAX_MS || Math.abs(dy) < 60 || Math.abs(dy) < Math.abs(dx) * 1.5) return;
    if (dy < 0 && !fsEl && location.pathname.indexOf('/shorts') === 0) {
      // v31: on Shorts a swipe up means "next short". Entering fake fullscreen here (which
      // YouTube then exits right away) re-laid out the player and flashed it black.
      return;
    } else if (dy < 0 && !fsEl) {
      // Prefer YouTube's own button so its internal state stays in sync.
      const btn = document.querySelector('.fullscreen-icon, button.ytp-fullscreen-button, button[aria-label*="ull screen"]');
      if (btn) btn.click();
      if (!fsEl) enter(player);
    } else if (dy > 0 && !fsEl && location.pathname === '/watch') {
      // Portrait swipe down: back to the previous page (m.youtube has no mini-player).
      log('swipe down on watch page -> back');
      history.back();
    } else if (dy < 0 && fsEl) {
      // YouTube may open its "More videos" panel on swipe up. v31: only remember that if the
      // panel actually shows up; before, every swipe up set the flag, and the next swipe down
      // was then swallowed as "closing More videos" even when no panel had opened.
      const token = {};
      relatedCheck = token;
      [300, 800].forEach(function (wait) {
        setTimeout(function () {
          if (relatedCheck !== token || !fsEl || relatedOpen) return;
          if (relatedPanelVisible()) { relatedOpen = true; log('swipe up opened More videos'); }
          else if (wait === 800) log('swipe up in fullscreen: no More videos panel opened');
        }, wait);
      });
    } else if (dy > 0 && fsEl) {
      const sheet = startTarget && startTarget.closest ? startTarget.closest(SHEETS) : null;
      if (sheet) {
        log('swipe down on ' + describe(sheet) + ', staying fullscreen');
        return;
      }
      // A swipe down that closes the "More videos" panel must not also exit fullscreen.
      const panel = relatedPanelVisible();
      if (relatedOpen || panel) {
        log('swipe down closed More videos (panel=' + panel + ', flag=' + relatedOpen + '), staying fullscreen');
        relatedOpen = false;
        return;
      }
      noEnterUntil = Date.now() + 1000;
      exit('swipe down (started on ' + describe(startTarget) + ')');
    }
  }, { passive: true, capture: true });

  log('loaded');
})();

// ---- Home feed: going back to Home shows the same feed, scrolled to where you were.
// m.youtube often fetches a brand-new feed when you go back, and always starts at the top.
// We keep copies of the Home feed responses (first page + each "load more" page, keyed by
// its continuation token) and, right after a back navigation to Home, answer YouTube's
// feed requests from those copies. Then we scroll back to where you tapped. Opening Home
// any other way (Home tab, logo, pull-to-refresh) still loads a fresh feed.
(function () {
  'use strict';
  if (window.__bytFeed) return;
  window.__bytFeed = true;
  const log = function () {
    const args = ['[feed]'].concat(Array.prototype.slice.call(arguments));
    (window.__bytLog || console.log).apply(null, args);
  };
  const isHome = function () { return location.pathname === '/'; };

  let home = null;          // response text of the first Home feed page
  let pages = {};           // continuation token -> response text
  let pageCount = 0;
  let backAt = 0;           // time of the last back navigation to Home
  let savedY = 0;           // Home scroll position when you last touched it
  let restoring = false;
  let reusedPages = 0;
  // Restoring very far down renders a huge feed at once; past this the page ran out of
  // memory and iOS killed it. Deeper than this, we restore to this depth instead.
  const MAX_RESTORE_Y = 25000;

  // Seed from the feed embedded in the page on first load (no fetch happens then).
  document.addEventListener('DOMContentLoaded', function () {
    try {
      if (isHome() && window.ytInitialData && !home) {
        home = JSON.stringify(window.ytInitialData);
        log('cached Home feed from page load (' + Math.round(home.length / 1024) + ' KB)');
      }
    } catch (e) { log('seed failed', e); }
  });

  // Read a request body as text, whatever form it's in (string, bytes, Blob, Request),
  // un-gzipping it if needed.
  function bodyKind(b) {
    if (b == null) return 'none';
    if (typeof b === 'string') return 'string';
    return (b.constructor && b.constructor.name) || typeof b;
  }
  function gunzipIfNeeded(buf) {
    const bytes = new Uint8Array(buf);
    if (bytes.length > 2 && bytes[0] === 0x1f && bytes[1] === 0x8b) {
      if (!window.DecompressionStream) throw new Error('gzip body, no DecompressionStream');
      return new Response(new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'))).text();
    }
    return new TextDecoder().decode(bytes);
  }
  let loggedKind = false;
  function requestInfo(input, init) {
    const url = typeof input === 'string' ? input : (input && input.url) || String(input || '');
    if (url.indexOf('/youtubei/v1/browse') < 0) return Promise.resolve(null);
    const initBody = init && init.body;
    let bufP;
    if (typeof initBody === 'string') bufP = Promise.resolve(initBody);
    else if (initBody != null) bufP = new Response(initBody).arrayBuffer().then(gunzipIfNeeded);
    else if (input && typeof input !== 'string' && input.clone) bufP = input.clone().arrayBuffer().then(gunzipIfNeeded);
    else bufP = Promise.resolve('');
    const kind = initBody != null ? 'init.' + bodyKind(initBody) : (input && input.clone ? 'Request' : 'none');
    return bufP.then(function (text) {
      const b = JSON.parse(text);
      if (!loggedKind) { loggedKind = true; log('browse request body: ' + kind + ' ok'); }
      if (b.continuation) return { token: b.continuation };
      if (b.browseId === 'FEwhat_to_watch') return { home: true };
      return null;
    }).catch(function (e) {
      log('could not read browse request (' + kind + '): ' + (e && e.message));
      return null;
    });
  }

  function replay(text) {
    return new Response(text, { status: 200, headers: { 'Content-Type': 'application/json; charset=UTF-8' } });
  }

  const origFetch = window.fetch;
  window.fetch = function (input, init) {
    const args = arguments;
    return requestInfo(input, init).then(function (info) {
      if (info && info.home && home && performance.now() - backAt < 3000) {
        log('back to Home: reusing the previous feed');
        return replay(home);
      }
      if (info && info.token && pages[info.token] && (restoring || performance.now() - backAt < 15000)) {
        reusedPages++;
        return replay(pages[info.token]);
      }
      const p = origFetch.apply(window, args);
      if (!info) return p;
      return p.then(function (res) {
        if (!res.ok) return res;
        res.clone().text().then(function (text) {
          if (info.home) {
            home = text; pages = {}; pageCount = 0;
            log('cached new Home feed');
          } else if (isHome() && pageCount < 30) {
            pages[info.token] = text; pageCount++;
          }
        }).catch(function () { /* ignore */ });
        return res;
      });
    });
  };

  // Notice XHR feed requests too (we can only replay fetch ones; log so we know).
  const origOpen = XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.open = function (method, url) {
    try { if (String(url).indexOf('/youtubei/v1/browse') >= 0) log('note: browse request via XHR (not replayable)'); } catch (e) { /* ignore */ }
    return origOpen.apply(this, arguments);
  };

  // Remember the scroll position when you touch Home (i.e. just before tapping a video).
  document.addEventListener('touchstart', function () {
    if (restoring) { restoring = false; log('scroll restore cancelled (you touched the screen)'); }
    if (isHome()) savedY = window.scrollY;
  }, { passive: true, capture: true });

  function restoreScroll() {
    const target = Math.min(savedY, MAX_RESTORE_Y);
    if (target < 50) return;
    reusedPages = 0;
    restoring = true;
    const t0 = performance.now();
    let doneAt = 0;
    (function step() {
      if (!restoring || !isHome()) { restoring = false; return; }
      const elapsed = performance.now() - t0;
      const maxY = document.documentElement.scrollHeight - innerHeight;
      if (maxY >= target) {
        if (Math.abs(window.scrollY - target) > 5) window.scrollTo(0, target);
        if (!doneAt) { doneAt = performance.now(); log('restored scroll to ' + Math.round(target) + (savedY > target ? ' (capped, was ' + Math.round(savedY) + ')' : '') + ' in ' + Math.round(elapsed) + 'ms, ' + reusedPages + ' cached pages'); }
        // YouTube sometimes jumps back to the top while it finishes rendering: hold briefly.
        if (performance.now() - doneAt > 1200) { restoring = false; return; }
      } else {
        window.scrollTo(0, maxY); // reach the bottom so YouTube loads the next (cached) page
      }
      if (elapsed > 8000) { restoring = false; log('scroll restore gave up at ' + Math.round(window.scrollY) + '/' + Math.round(target)); return; }
      setTimeout(step, 50);
    })();
  }

  let wasHome = isHome();
  window.addEventListener('popstate', function () {
    const nowHome = isHome();
    if (nowHome && !wasHome) {
      backAt = performance.now();
      setTimeout(restoreScroll, 300);
      // If the reused feed somehow didn't render, fall back to a normal reload.
      setTimeout(function () {
        if (isHome() && !document.querySelector('a[href*="/watch?v="]')) {
          log('Home is empty after going back, reloading');
          location.reload();
        }
      }, 4000);
    }
    wasHome = nowHome;
  });
  window.addEventListener('byt-navigate', function () { wasHome = isHome(); });

  log('loaded');
})();
