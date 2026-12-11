// fullscreen.js: keeps YouTube's own player (captions, quality, speed menus) in fullscreen.
//
// On iPhone, real fullscreen hands the <video> to Apple's player and YouTube's controls
// disappear. Here the Fullscreen API is replaced with a fake one: the player element is
// stretched over the whole screen with CSS, and the app is told to hide the status bar
// and rotate to landscape (which works even with rotation lock on).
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
  let fsEl = null;
  let savedScroll = 0;

  // ---- CSS for the fake fullscreen
  const style = document.createElement('style');
  style.textContent = `
    html.byt-fs-active, html.byt-fs-active body { overflow: hidden !important; }
    .byt-fs-ancestor { transform: none !important; filter: none !important; contain: none !important;
      will-change: auto !important; z-index: 2147483646 !important; }
    .byt-fs { position: fixed !important; top: 0 !important; left: 0 !important; right: 0 !important; bottom: 0 !important;
      width: 100vw !important; height: 100vh !important; height: 100dvh !important;
      max-width: none !important; max-height: none !important; margin: 0 !important; padding: 0 !important;
      z-index: 2147483647 !important; background: #000 !important; transform: none !important; }
    .byt-fs .html5-video-player, .byt-fs.html5-video-player,
    .byt-fs .html5-video-container { width: 100% !important; height: 100% !important; }
    .byt-fs video { width: 100% !important; height: 100% !important; left: 0 !important; top: 0 !important;
      object-fit: contain !important; }
  `;
  (document.head || document.documentElement).appendChild(style);

  // ---- helpers
  function videoAspect(root) {
    const v = (root || document).querySelector('video') || document.querySelector('video');
    return (v && v.videoWidth && v.videoHeight) ? v.videoWidth / v.videoHeight : 16 / 9;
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

  function enter(el) {
    el = el || document.querySelector(PLAYER);
    if (!el) { log('enter: no player element'); return; }
    if (fsEl === el) return;
    if (fsEl) exit();
    savedScroll = window.scrollY;
    fsEl = el;
    el.classList.add('byt-fs');
    for (let a = el.parentElement; a && a !== document.documentElement; a = a.parentElement) {
      a.classList.add('byt-fs-ancestor');
    }
    document.documentElement.classList.add('byt-fs-active');
    const aspect = videoAspect(el);
    send({ type: 'fullscreen', fs: true, landscape: aspect > 1.05 });
    log('enter', el.id || el.className, 'aspect', aspect.toFixed(2));
    fire(el);
  }

  function exit() {
    if (!fsEl) return;
    const el = fsEl;
    fsEl = null;
    el.classList.remove('byt-fs');
    document.querySelectorAll('.byt-fs-ancestor').forEach(function (a) { a.classList.remove('byt-fs-ancestor'); });
    document.documentElement.classList.remove('byt-fs-active');
    send({ type: 'fullscreen', fs: false });
    log('exit');
    fire(el);
    setTimeout(function () { window.scrollTo(0, savedScroll); }, 400);
  }
  window.__bytExitFullscreen = exit; // called by the app (e.g. on navigation)

  // ---- replace the Fullscreen API
  function getter(obj, prop, fn) {
    try { Object.defineProperty(obj, prop, { configurable: true, get: fn }); } catch (e) { /* ignore */ }
  }
  const D = Document.prototype;
  getter(D, 'fullscreenElement', function () { return fsEl; });
  getter(D, 'webkitFullscreenElement', function () { return fsEl; });
  getter(D, 'webkitCurrentFullScreenElement', function () { return fsEl; });
  getter(D, 'fullscreenEnabled', function () { return true; });
  getter(D, 'webkitFullscreenEnabled', function () { return true; });
  getter(D, 'fullscreen', function () { return !!fsEl; });
  getter(D, 'webkitIsFullScreen', function () { return !!fsEl; });

  Element.prototype.requestFullscreen = function () { enter(this); return Promise.resolve(); };
  Element.prototype.webkitRequestFullscreen = function () { enter(this); };
  Element.prototype.webkitRequestFullScreen = Element.prototype.webkitRequestFullscreen;
  D.exitFullscreen = function () { exit(); return Promise.resolve(); };
  D.webkitExitFullscreen = function () { exit(); };
  D.webkitCancelFullScreen = D.webkitExitFullscreen;

  // Block the hand-off to Apple's native video player.
  const V = HTMLVideoElement.prototype;
  V.webkitEnterFullscreen = function () { enter(this.closest(PLAYER) || this.parentElement); };
  V.webkitEnterFullScreen = V.webkitEnterFullscreen;
  V.webkitExitFullscreen = function () { exit(); };
  V.webkitExitFullScreen = V.webkitExitFullscreen;
  getter(V, 'webkitSupportsFullscreen', function () { return true; });
  getter(V, 'webkitDisplayingFullscreen', function () { return !!fsEl; });

  // YouTube may ask for an orientation lock itself; forward it to the app.
  try {
    if (window.screen && screen.orientation) {
      screen.orientation.lock = function (o) { send({ type: 'orientation', lock: String(o) }); return Promise.resolve(); };
      screen.orientation.unlock = function () { send({ type: 'orientation', lock: 'unlock' }); };
    }
  } catch (e) { log('orientation shim failed', e); }

  // Leave fullscreen if the player disappears (in-app navigation, back gesture...).
  setInterval(function () { if (fsEl && !fsEl.isConnected) exit(); }, 1000);
  window.addEventListener('popstate', function () { if (fsEl) exit(); });

  // ---- swipe gestures on the player: up = enter fullscreen, down = exit
  let sx = 0, sy = 0, st = 0, startPlayer = null;
  document.addEventListener('touchstart', function (e) {
    startPlayer = null;
    if (e.touches.length !== 1) return;
    const target = e.target;
    startPlayer = target && target.closest ? target.closest(PLAYER) : null;
    sx = e.touches[0].clientX; sy = e.touches[0].clientY; st = Date.now();
  }, { passive: true, capture: true });

  document.addEventListener('touchend', function (e) {
    const player = startPlayer;
    startPlayer = null;
    if (!player || !e.changedTouches.length) return;
    const dx = e.changedTouches[0].clientX - sx;
    const dy = e.changedTouches[0].clientY - sy;
    if (Date.now() - st > 700 || Math.abs(dy) < 60 || Math.abs(dy) < Math.abs(dx) * 1.5) return;
    if (dy < 0 && !fsEl) {
      // Prefer YouTube's own button so its internal state stays in sync.
      const btn = document.querySelector('.fullscreen-icon, button.ytp-fullscreen-button, button[aria-label*="ull screen"]');
      if (btn) btn.click();
      if (!fsEl) enter(player);
    } else if (dy > 0 && fsEl) {
      exit();
    }
  }, { passive: true, capture: true });

  log('loaded');
})();
