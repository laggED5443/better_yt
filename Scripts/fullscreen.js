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
  const SWIPE_MAX_MS = 1000; // a slower drag isn't a swipe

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
  const RELATED = '[class*="RelatedVideos"], [class*="relatedVideos"], [class*="related-videos"], [class*="WatchNext"], [class*="watch-next"]';
  function relatedCandidates() {
    const out = [];
    const els = document.querySelectorAll(RELATED);
    for (let i = 0; i < els.length; i++) {
      const el = els[i];
      if (typeof el.className === 'string' && /EntryPoint|entrypoint/.test(el.className)) continue;
      const r = el.getBoundingClientRect();
      if (r.height > 120 && r.width > 120 && r.bottom > 0 && r.top < innerHeight && r.right > 0 && r.left < innerWidth) out.push(el);
    }
    return out;
  }
  // On screen isn't enough: it must be the topmost thing somewhere. After scrolling down
  // the watch page, the page's own recommended list sits in the viewport *behind* the
  // fullscreen player, and counted as an open panel, so every swipe down was swallowed.
  function onTopSomewhere(el) {
    const r = el.getBoundingClientRect();
    const l = Math.max(r.left, 0), t = Math.max(r.top, 0);
    const w = Math.min(r.right, innerWidth) - l, h = Math.min(r.bottom, innerHeight) - t;
    if (w <= 0 || h <= 0) return false;
    const pts = [[0.5, 0.5], [0.25, 0.25], [0.75, 0.25], [0.25, 0.75], [0.75, 0.75]];
    for (let i = 0; i < pts.length; i++) {
      const hit = document.elementFromPoint(l + w * pts[i][0], t + h * pts[i][1]);
      if (hit && el.contains(hit)) return true;
    }
    return false;
  }
  function relatedPanelVisible() {
    const els = relatedCandidates();
    for (let i = 0; i < els.length; i++) if (onTopSomewhere(els[i])) return true;
    return false;
  }
  // ---- YouTube's "More videos" panel (a horizontal carousel inside the player) opens on a
  // swipe up: it marks the player background fullscreen-recs-expanded. Our CSS hides the action
  // bar wrapper (player-fullscreen-controls, found by climbing up from the like button) and
  // the More videos button wrapper, and the carousel lives in one of them, so while the panel
  // is open those hides are switched off (html.byt-more-open).
  function moreIsOpen() { return !!(fsEl && fsEl.querySelector('.fullscreen-recs-expanded')); }
  function syncMore() {
    const open = moreIsOpen();
    const root = document.documentElement;
    if (open === root.classList.contains('byt-more-open')) return;
    root.classList.toggle('byt-more-open', open);
    log('More videos ' + (open ? 'opened' : 'closed') + ' by YouTube');
  }
  const moreObserver = new MutationObserver(syncMore);
  function watchMore(on) {
    if (on && fsEl) moreObserver.observe(fsEl, { subtree: true, attributes: true, attributeFilter: ['class'] });
    else moreObserver.disconnect();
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
    /* menus/sheets YouTube opens elsewhere in the page must sit above the fullscreen player.
       Not ytm-bottom-sheet-renderer: that is the three-dot button on every feed card
       (ytm-bottom-sheet-renderer.media-item-menu), so lifting it put the recommended cards'
       dots over the video. The sheet it opens is bottom-sheet-container. */
    html.byt-fs-active .byt-fs-popup,
    html.byt-fs-active :is(bottom-sheet-container, .bottom-sheet-container,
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
    html:not(.byt-more-open) .byt-fs .fullscreen-watch-next-entrypoint-wrapper,
    html:not(.byt-more-open) .byt-fs ytm-fullscreen-related-videos-entry-point-view-model { display: none !important; }
    /* not while More videos is open: the carousel lives in one of these */
    html:not(.byt-more-open) .byt-fs .byt-hidden { display: none !important; }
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
    // Right after a swipe-down exit, YouTube's own handler for the same swipe saw "not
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
    watchMore(true);
    fire(reqEl);
  }

  function exit(reason) {
    if (!fsEl) return;
    log('exit because: ' + (reason || 'unknown'));
    watchBody(false);
    watchMore(false);
    document.documentElement.classList.remove('byt-more-open');
    // Clear the marks, or those elements stay lifted above the player in every later fullscreen.
    const marked = document.querySelectorAll('.byt-fs-popup');
    marked.forEach(function (n) { n.classList.remove('byt-fs-popup'); });
    if (marked.length) log('cleared ' + marked.length + ' popup mark(s)');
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
    if (relatedOpen && fsEl) { try { if (!moreIsOpen() && !relatedPanelVisible()) relatedOpen = false; } catch (err) { /* ignore */ } }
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
    /* On the watch page the top bar is transparent at the top of the page, over its black
       background element, which sits *behind* the page (z-index -1). Scrolling up from the
       top moved the title, comments and cards over that background and they showed through
       the bar until YouTube faded it in (~0.3 s, longer when frames lag). Keep it solid in
       the same colour (#0f0f0f dark, white light: the theme follows the system). */
    html.byt-watch:not(.byt-fs-active) header.mobile-topbar-header { background-color: #fff !important; }
    @media (prefers-color-scheme: dark) {
      html.byt-watch:not(.byt-fs-active) header.mobile-topbar-header { background-color: #0f0f0f !important; }
    }
  `;
  function updateWatchClass() {
    const root = document.documentElement;
    root.classList.toggle('byt-watch', location.pathname === '/watch');
    root.classList.toggle('byt-shorts', location.pathname.indexOf('/shorts') === 0);
  }
  window.addEventListener('byt-navigate', updateWatchClass);
  window.addEventListener('popstate', updateWatchClass);
  updateWatchClass();

  // ---- Floating tab bar. The app's web view runs under the home indicator, so instead of a
  // flat bar with an empty strip below it, YouTube's Home/Shorts/Subscriptions/You bar becomes
  // a rounded pill floating just above the indicator, with the page visible around and behind it.
  // --byt-safe-bottom is the home-indicator height from the app; until it arrives (or in an
  // older build) the CSS falls back to env(), which is 0 without viewport-fit=cover.
  const safeStyle = document.createElement('style');
  window.__bytSetSafeBottom = function (px) {
    try {
      px = Number(px) || 0;
      // 0 can mean "not in a window yet"; keep the last real value rather than drop to 0.
      if (px <= 0 && safeStyle.textContent) return;
      safeStyle.textContent = ':root { --byt-safe-bottom: ' + px + 'px; }';
    } catch (err) { log('setSafeBottom failed', err && err.message); }
  };
  if (window.__BYT_SAFE_BOTTOM > 0) window.__bytSetSafeBottom(window.__BYT_SAFE_BOTTOM);
  (document.head || document.documentElement).appendChild(safeStyle);
  style.textContent += `
    ytm-pivot-bar-renderer {
      position: fixed !important;
      left: 12px !important; right: 12px !important; width: auto !important;
      bottom: calc(var(--byt-safe-bottom, env(safe-area-inset-bottom, 0px)) + 4px) !important;
      padding-bottom: 0 !important; margin: 0 !important;
      border: 0.5px solid rgba(0, 0, 0, 0.08) !important; border-radius: 26px !important;
      overflow: hidden !important;
      background: rgba(255, 255, 255, 0.66) !important;
      transition: transform 0.25s ease !important; will-change: transform;
      -webkit-backdrop-filter: saturate(180%) blur(20px); backdrop-filter: saturate(180%) blur(20px);
      box-shadow: 0 4px 18px rgba(0, 0, 0, 0.18) !important; }
    ytm-pivot-bar-renderer ytm-pivot-bar-item-renderer,
    ytm-pivot-bar-renderer .pivot-bar-item-tab { background: transparent !important; }
    @media (prefers-color-scheme: dark) {
      ytm-pivot-bar-renderer {
        background: rgba(39, 39, 39, 0.62) !important;
        border-color: rgba(255, 255, 255, 0.1) !important;
        box-shadow: 0 4px 18px rgba(0, 0, 0, 0.5) !important; }
    }
    /* Hidden while scrolling down: slides below the screen edge. */
    html.byt-bar-hidden ytm-pivot-bar-renderer {
      transform: translateY(calc(100% + var(--byt-safe-bottom, env(safe-area-inset-bottom, 0px)) + 12px)) !important; }
    /* The current page's tab gets a pill behind it. */
    ytm-pivot-bar-renderer .byt-tab-active { position: relative !important; }
    ytm-pivot-bar-renderer .byt-tab-active::before {
      content: ''; position: absolute; top: 4px; bottom: 4px; left: 4px; right: 4px;
      border-radius: 20px; background: rgba(0, 0, 0, 0.09); pointer-events: none; z-index: 0; }
    ytm-pivot-bar-renderer .byt-tab-active > * { position: relative; z-index: 1; }
    ytm-pivot-bar-renderer .byt-tab-active .pivot-bar-item-title { font-weight: 600 !important; }
    @media (prefers-color-scheme: dark) {
      ytm-pivot-bar-renderer .byt-tab-active::before { background: rgba(255, 255, 255, 0.16); }
    }
    /* Room below the last feed item so it can scroll clear of the floating bar. */
    html:not(.byt-watch):not(.byt-shorts):not(.byt-fs-active) body::after {
      content: ''; display: block; height: calc(var(--byt-safe-bottom, env(safe-area-inset-bottom, 0px)) + 16px); }
    /* Sheets (comments, three-dot menus) now reach the screen bottom: keep their last row
       out from under the home indicator. */
    :is(bottom-sheet-container, .bottom-sheet-container) {
      padding-bottom: var(--byt-safe-bottom, env(safe-area-inset-bottom, 0px)) !important; }
  `;

  // Which tab is the current page. YouTube's own selected state isn't reliably visible on the
  // bar, so the tab is matched from the URL: first by the item's own link, then by its label.
  const TABS = [
    { test: function (p) { return p === '/'; }, href: /^\/(\?|$)/, label: /^home$/i },
    { test: function (p) { return p.indexOf('/shorts') === 0; }, href: /^\/shorts/, label: /^shorts$/i },
    { test: function (p) { return p === '/feed/subscriptions'; }, href: /^\/feed\/subscriptions/, label: /^subscriptions$/i },
    { test: function (p) { return /^\/feed\/(you|library|history|playlists)/.test(p); }, href: /^\/feed\/(you|library)/, label: /^(you|library)$/i },
  ];
  let loggedTabs = false;
  function markActiveTab() {
    try {
      const bar = document.querySelector('ytm-pivot-bar-renderer');
      if (!bar) return;
      const items = Array.prototype.slice.call(bar.querySelectorAll('ytm-pivot-bar-item-renderer'));
      if (!loggedTabs && items.length) {
        loggedTabs = true;
        log('tab bar items: ' + items.map(function (it) {
          const a = it.querySelector('a[href]');
          return '"' + (it.textContent || '').trim() + '" ' + (a ? a.getAttribute('href') : '-');
        }).join(', '));
      }
      const path = location.pathname;
      const tab = TABS.filter(function (t) { return t.test(path); })[0];
      let active = null;
      if (tab) {
        active = items.filter(function (it) {
          const a = it.querySelector('a[href]');
          return a && tab.href.test(a.getAttribute('href') || '');
        })[0] || items.filter(function (it) {
          const t = it.querySelector('.pivot-bar-item-title');
          return tab.label.test(((t || it).textContent || '').trim());
        })[0] || null;
      }
      items.forEach(function (it) { it.classList.toggle('byt-tab-active', it === active); });
    } catch (err) { log('markActiveTab failed', err && err.message); }
  }
  // The bar is created and re-rendered by YouTube after we run, so re-check on navigation
  // and for a little while after it (the bar can appear late).
  function markSoon() {
    markActiveTab();
    [200, 800, 2000].forEach(function (ms) { setTimeout(markActiveTab, ms); });
  }
  window.addEventListener('byt-navigate', markSoon);
  window.addEventListener('popstate', markSoon);
  document.addEventListener('DOMContentLoaded', markSoon);
  window.addEventListener('load', markSoon);
  // A tap on a tab: mark it straight away rather than waiting for the URL to change.
  document.addEventListener('click', function (e) {
    const it = e.target && e.target.closest && e.target.closest('ytm-pivot-bar-item-renderer');
    if (!it) return;
    document.querySelectorAll('ytm-pivot-bar-renderer .byt-tab-active').forEach(function (x) { x.classList.remove('byt-tab-active'); });
    it.classList.add('byt-tab-active');
  }, true);

  // Hide the bar while scrolling down, bring it back on scroll up or near the top.
  // A plain scroll listener (never blocks scrolling, unlike a non-passive touchmove).
  let lastY = 0;
  let barQuietUntil = 0; // ignore scrolls we didn't cause (feed scroll restore after navigating)
  let scrollQueued = false;
  function setBarHidden(on) { document.documentElement.classList.toggle('byt-bar-hidden', on); }
  function onScroll() {
    scrollQueued = false;
    const y = window.scrollY || 0;
    const dy = y - lastY;
    if (Date.now() < barQuietUntil || y < 60) { setBarHidden(false); lastY = y; return; }
    if (dy > 8) { setBarHidden(true); lastY = y; } else if (dy < -8) { setBarHidden(false); lastY = y; }
  }
  window.addEventListener('scroll', function () {
    if (scrollQueued) return;
    scrollQueued = true;
    requestAnimationFrame(onScroll);
  }, { passive: true });
  function resetBar() {
    setBarHidden(false);
    barQuietUntil = Date.now() + 1500;
    lastY = window.scrollY || 0;
  }
  window.addEventListener('byt-navigate', resetBar);
  window.addEventListener('popstate', resetBar);

  // ---- Shorts black flash. On a swipe m.youtube loads the next Short and hides its thumbnail
  // as soon as the video reports "playing", but iOS draws the first frame ~200ms later, so the
  // player's black background shows in between (thumbnail -> black -> video). (A <video poster>
  // wasn't drawn in that gap.) So: from the moment the Short starts loading, cover the video
  // with its own first frame (frame0.jpg) and remove the cover only once a frame has actually
  // been drawn.
  // One cover per <video>: sometimes a second <video> starts loading while the first is
  // still covered; with a single cover, the first lost it 3ms after it started playing,
  // before any frame was drawn, and flashed black.
  // And never before HOLD_MS after "playing". Going back to a Short whose video is already
  // downloaded, "frame drawn" came 7-76ms after playing, but iOS still took ~200-300ms to put
  // the frame on screen, so the Short flashed black almost every time. (Brightness checks
  // showed the video's first frames weren't black.) Normal swipes take ~300ms anyway.
  const HOLD_MS = 300;
  const COVER_ATTR = 'data-byt-cover';
  const covers = new Map();  // video -> { box, v, id, played, uncovering }
  function coverOff(c) {
    if (covers.get(c.v) !== c) return;
    covers.delete(c.v);
    c.box.removeAttribute(COVER_ATTR);
    c.box.style.removeProperty('--byt-cover');
  }
  function coverOn(v) {
    const m = /^\/shorts\/([\w-]{6,})/.exec(location.pathname);
    if (!m) { covers.forEach(coverOff); return; }
    const box = v.closest('.html5-video-container') || v.parentElement;
    if (!box) return;
    const old = covers.get(v);
    if (old && old.id === m[1]) return;  // second emptied/loadstart of the same load
    if (old) coverOff(old);
    const src = 'https://i.ytimg.com/vi/' + m[1] + '/frame0.jpg';
    const c = { box: box, v: v, id: m[1], played: 0, uncovering: false };
    covers.set(v, c);
    new Image().src = src;  // start the download now (fewer flashes once this was added)
    box.style.setProperty('--byt-cover', 'url("' + src + '")');
    box.setAttribute(COVER_ATTR, '');
    setTimeout(function () { coverOff(c); }, 4000);
  }
  // A frame has been drawn: uncover once HOLD_MS have passed since "playing", on the next
  // animation frame.
  function frameShown(c) {
    if (c.uncovering) return;
    c.uncovering = true;
    const wait = c.played ? Math.max(0, HOLD_MS - (performance.now() - c.played)) : HOLD_MS;
    setTimeout(function () { requestAnimationFrame(function () { coverOff(c); }); }, wait);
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
      try { v.requestVideoFrameCallback(function () { frameShown(c); }); } catch (err) { /* ignore */ }
    }
    // Fallbacks: time moving means frames are being drawn; never cover a playing video long.
    setTimeout(function () { coverOff(c); }, 1500);
  }, true);
  document.addEventListener('timeupdate', function (e) {
    const c = covers.get(e.target);
    if (c && e.target.currentTime > 0.05) frameShown(c);
  }, true);

  document.addEventListener('touchend', function (e) {
    const player = startPlayer;
    startPlayer = null;
    if (!e.changedTouches.length) return;
    const dx = e.changedTouches[0].clientX - sx;
    const dy = e.changedTouches[0].clientY - sy;
    const ms = Date.now() - st;
    // In fullscreen, log every downward drag we don't act on, so a swipe down that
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
      // On Shorts a swipe up means "next short". Entering fake fullscreen here (which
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
      // YouTube may open its "More videos" panel on swipe up. Only remember that if the panel
      // actually shows up; otherwise the next swipe down is swallowed as "closing More videos".
      const token = {};
      relatedCheck = token;
      [300, 800].forEach(function (wait) {
        setTimeout(function () {
          if (relatedCheck !== token || !fsEl || relatedOpen) return;
          if (moreIsOpen() || relatedPanelVisible()) { relatedOpen = true; log('swipe up opened More videos'); }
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
      const panel = moreIsOpen() || relatedPanelVisible();
      if (relatedOpen || panel) {
        log('swipe down closed More videos (panel=' + panel + ', flag=' + relatedOpen + '), staying fullscreen');
        relatedOpen = false;
        // YouTube normally closes it on this swipe; if it hasn't, close it ourselves.
        setTimeout(function () {
          if (!moreIsOpen()) return;
          fsEl.querySelectorAll('.fullscreen-recs-expanded').forEach(function (n) { n.classList.remove('fullscreen-recs-expanded'); });
          log('More videos still open after swipe down: closed it ourselves');
        }, 600);
        return;
      }
      noEnterUntil = Date.now() + 1000;
      exit('swipe down (started on ' + describe(startTarget) + ')');
    }
  }, { passive: true, capture: true });

  log('loaded');
})();

// ---- Shorts: shorter slide to the next Short. YouTube moves Shorts with a CSS transform
// transition on the carousel (300ms) and only starts the next video when that slide ends
// (loadstart came 8-50ms after it), so a shorter slide starts the Short sooner.
// The slide must get the short duration when it starts. Changing it while it runs (Web
// Animations playbackRate) sped it up but sometimes froze it mid-slide and then snapped:
// iOS runs it off the main thread. So a CSS rule caps it, switched on by a class set on the
// earliest "finger lifted" event (pointerup, capture phase on window, which runs before
// YouTube's own handlers; a document touchend was too late). Only after the finger lifts:
// while dragging, the carousel must follow the finger.
// Not worth retrying: dispatching a synthetic transitionend when the slide starts, so
// YouTube would switch videos sooner. YouTube ignored it.
(function () {
  'use strict';
  if (window.__bytShortsSettle) return;
  window.__bytShortsSettle = true;
  const log = function () {
    const args = ['[shorts]'].concat(Array.prototype.slice.call(arguments));
    (window.__bytLog || console.log).apply(null, args);
  };
  const SETTLE_MS = 150;
  const CAROUSEL = '.ytShortsCarouselCarouselItems';
  const root = document.documentElement;
  const st = document.createElement('style');
  st.textContent = 'html.byt-shorts-settle ' + CAROUSEL + ' { transition-duration: ' + SETTLE_MS + 'ms !important; }';
  (document.head || document.documentElement).appendChild(st);

  let offTimer = 0, loggedDrag = false;
  const onShorts = function () { return location.pathname.indexOf('/shorts') === 0; };
  function fingerDown() {
    clearTimeout(offTimer);
    root.classList.remove('byt-shorts-settle');
  }
  function fingerUp() {
    if (!onShorts() || root.classList.contains('byt-shorts-settle')) return;
    // Once: how YouTube sets the carousel up during a drag (tells whether a permanent cap
    // would be safe while dragging).
    if (!loggedDrag) {
      const el = document.querySelector(CAROUSEL);
      if (el) {
        loggedDrag = true;
        const cs = getComputedStyle(el);
        log('carousel at finger up: transition ' + cs.transitionProperty + ' ' + cs.transitionDuration + ', inline "' + (el.getAttribute('style') || '') + '"');
      }
    }
    root.classList.add('byt-shorts-settle');
    clearTimeout(offTimer);
    offTimer = setTimeout(function () { root.classList.remove('byt-shorts-settle'); }, 1000);
  }
  window.addEventListener('pointerdown', fingerDown, { passive: true, capture: true });
  window.addEventListener('touchstart', fingerDown, { passive: true, capture: true });
  window.addEventListener('pointerup', fingerUp, { passive: true, capture: true });
  window.addEventListener('touchend', function (e) { if (!e.touches || !e.touches.length) fingerUp(); }, { passive: true, capture: true });

  // Log what each slide actually got (read only, nothing is changed).
  document.addEventListener('transitionrun', function (e) {
    if (!onShorts() || e.propertyName !== 'transform' || !e.target.matches || !e.target.matches(CAROUSEL)) return;
    try {
      const anims = e.target.getAnimations ? e.target.getAnimations() : [];
      for (let i = 0; i < anims.length; i++) {
        if (anims[i].transitionProperty !== 'transform') continue;
        const dur = Math.round(Number(anims[i].effect.getComputedTiming().duration) || 0);
        log('slide: ' + dur + 'ms' + (dur > SETTLE_MS ? ' (cap missed)' : ''));
      }
    } catch (err) { /* ignore */ }
  }, { passive: true, capture: true });
  log('slide cap loaded');
})();

// ---- Shorts start timing (diagnostic). For each Short you swipe to, logs one line saying
// where the wait went: when its player data was fetched (before the swipe means YouTube
// preloaded it), when its <video> started loading, how many video-data requests went out,
// and when it started playing. Used to decide what is worth preloading.
(function () {
  'use strict';
  if (window.__bytShortsTiming) return;
  window.__bytShortsTiming = true;
  const log = function () {
    const args = ['[shorts]'].concat(Array.prototype.slice.call(arguments));
    (window.__bytLog || console.log).apply(null, args);
  };
  const now = function () { return performance.now(); };
  const shortId = function () {
    const m = /^\/shorts\/([\w-]{6,})/.exec(location.pathname);
    return m ? m[1] : null;
  };

  const playerData = {};  // videoId -> { start, end }
  const media = [];       // start times of video-data requests (last 200)
  let visit = null;       // { id, t, logged }

  function noteMedia() { media.push(now()); if (media.length > 200) media.shift(); }
  function notePlayer(start, text) {
    const m = /"videoDetails"\s*:\s*\{\s*"videoId"\s*:\s*"([\w-]+)"/.exec(text || '');
    if (m && !playerData[m[1]]) playerData[m[1]] = { start: start, end: now() };
  }
  const isPlayer = function (u) { return u.indexOf('/youtubei/v1/player') >= 0; };
  const isMedia = function (u) { return u.indexOf('googlevideo.com') >= 0 || u.indexOf('/videoplayback') >= 0; };

  const origFetch = window.fetch;
  window.fetch = function (input) {
    const p = origFetch.apply(window, arguments);
    try {
      const url = typeof input === 'string' ? input : (input && input.url) || String(input || '');
      if (isMedia(url)) noteMedia();
      else if (isPlayer(url)) {
        const t = now();
        p.then(function (res) {
          res.clone().text().then(function (text) { notePlayer(t, text); }).catch(function () { /* ignore */ });
        }).catch(function () { /* ignore */ });
      }
    } catch (e) { /* ignore */ }
    return p;
  };
  const origOpen = XMLHttpRequest.prototype.open;
  const origSend = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.open = function (method, url) {
    try { this.__bytUrl = String(url); } catch (e) { /* ignore */ }
    return origOpen.apply(this, arguments);
  };
  XMLHttpRequest.prototype.send = function () {
    try {
      const url = this.__bytUrl || '';
      if (isMedia(url)) noteMedia();
      else if (isPlayer(url)) {
        const t = now();
        const xhr = this;
        xhr.addEventListener('loadend', function () {
          try { if (!xhr.responseType || xhr.responseType === 'text') notePlayer(t, xhr.responseText); } catch (e) { /* ignore */ }
        });
      }
    } catch (e) { /* ignore */ }
    return origSend.apply(this, arguments);
  };

  function onNavigate() {
    const id = shortId();
    if (!id) { visit = null; return; }
    if (visit && visit.id === id) return;
    visit = { id: id, t: now(), logged: false };
  }
  window.addEventListener('byt-navigate', onNavigate);
  window.addEventListener('popstate', onNavigate);
  onNavigate();

  // The swipe itself: when the finger lifted, and how the page moved afterwards (scrolling
  // or a CSS transition), to see whether YouTube waits for the movement to stop before it
  // starts the next video. Listeners are passive and only record times.
  let swipe = null;  // { up, scrolls, firstScroll, lastScroll, scrollEl, scrollEnd, trans, transEl }
  const describe = function (el) {
    if (!el || !el.tagName) return el === document ? 'document' : '?';
    const cls = typeof el.className === 'string' && el.className.trim() ? '.' + el.className.trim().split(/\s+/)[0] : '';
    return el.tagName.toLowerCase() + cls;
  };
  document.addEventListener('touchstart', function () {
    if (!shortId()) return;
    swipe = { up: 0, scrolls: 0, firstScroll: 0, lastScroll: 0, scrollEl: '', scrollEnd: 0, trans: 0, transEl: '',
      run: 0, gap: 0, gapAt: 0, json: null };
  }, { passive: true, capture: true });
  document.addEventListener('touchend', function () {
    if (!swipe || swipe.up) return;
    swipe.up = now();
    const jc = window.__bytJsonCost;
    if (jc) swipe.json = { ms: jc.ms, n: jc.n, max: jc.maxMs };
    if (jc) jc.maxMs = 0;  // so "max" below is the largest one during this swipe
    // Frame gaps for 1s after the finger lifts: a long gap means the page was busy
    // (nothing could be drawn or handled), not that YouTube chose to wait.
    const sw = swipe;
    let last = sw.up;
    (function frame() {
      const t = now();
      if (t - last > sw.gap) { sw.gap = t - last; sw.gapAt = last - sw.up; }
      last = t;
      if (swipe === sw && t - sw.up < 1000) requestAnimationFrame(frame);
    })();
  }, { passive: true, capture: true });
  document.addEventListener('transitionrun', function (e) {
    if (e.isTrusted && swipe && swipe.up && !swipe.run && e.propertyName === 'transform' && /carousel/i.test(describe(e.target))) swipe.run = now();
  }, { passive: true, capture: true });
  document.addEventListener('scroll', function (e) {
    if (!swipe || !swipe.up) return;
    const t = now();
    if (!swipe.firstScroll) { swipe.firstScroll = t; swipe.scrollEl = describe(e.target); }
    swipe.lastScroll = t; swipe.scrolls++;
  }, { passive: true, capture: true });
  document.addEventListener('scrollend', function () {
    if (swipe && swipe.up) swipe.scrollEnd = now();
  }, { passive: true, capture: true });
  ['transitionend', 'transitioncancel', 'animationend'].forEach(function (type) {
    document.addEventListener(type, function (e) {
      if (!e.isTrusted || !swipe || !swipe.up || !/carousel/i.test(describe(e.target))) return;
      swipe.trans = now();
      swipe.transEl = type + ' ' + (e.propertyName || e.animationName || '') + ' on ' + describe(e.target);
    }, { passive: true, capture: true });
  });

  const loadStart = new WeakMap();  // video -> time of its last loadstart
  document.addEventListener('loadstart', function (e) {
    if (e.target instanceof HTMLVideoElement) loadStart.set(e.target, now());
  }, true);

  const rel = function (t) {
    const d = Math.round(t - visit.t);
    return (d >= 0 ? '+' : '') + d + 'ms';
  };
  document.addEventListener('playing', function (e) {
    try {
      if (!visit || visit.logged || !(e.target instanceof HTMLVideoElement)) return;
      if (shortId() !== visit.id) return;
      visit.logged = true;
      const t = now();
      const pd = playerData[visit.id];
      const ls = loadStart.get(e.target);
      let before = 0, after = 0;
      for (let i = 0; i < media.length; i++) {
        if (media[i] < visit.t) { if (media[i] > visit.t - 15000) before++; } else if (media[i] <= t) after++;
      }
      log(visit.id + ': playing ' + rel(t) + ' after the swipe' +
        ' | player data ' + (pd ? 'requested ' + rel(pd.start) + ', done ' + rel(pd.end) : 'not seen') +
        ' | video loadstart ' + (ls ? rel(ls) : 'not seen') +
        ' | video requests: ' + before + ' in the 15s before, ' + after + ' after');
      // Same events, measured from the finger lifting (a swipe that ended after the URL
      // changed, or a Short opened without a swipe, has no finger-up time).
      const sw = swipe;
      if (sw && sw.up && sw.up <= visit.t + 2000) {
        const fu = function (x) { return x ? Math.round(x - sw.up) + 'ms' : 'none'; };
        log(visit.id + ' from finger up: url ' + fu(visit.t) +
          ' | scroll ' + (sw.scrolls ? fu(sw.firstScroll) + ' to ' + fu(sw.lastScroll) + ' (' + sw.scrolls + ' events on ' + sw.scrollEl + ')' : 'none') +
          ' | scrollend ' + fu(sw.scrollEnd) +
          ' | slide end ' + (sw.trans ? fu(sw.trans) + ' (' + sw.transEl + ')' : 'none') +
          ' | slide start ' + fu(sw.run) +
          ' | longest frame gap ' + Math.round(sw.gap) + 'ms at ' + Math.round(sw.gapAt) + 'ms' +
          (sw.json && window.__bytJsonCost ? ' | JSON hooks ' + Math.round(window.__bytJsonCost.ms - sw.json.ms) + 'ms in ' +
            (window.__bytJsonCost.n - sw.json.n) + ' parses (largest ' + Math.round(window.__bytJsonCost.maxMs) + 'ms, ' +
            Math.round(window.__bytJsonCost.maxLen / 1024) + ' KB)' : '') +
          ' | video loadstart ' + fu(ls) + ' | playing ' + fu(t));
      }
    } catch (err) { log('timing failed', err); }
  }, true);

  log('timing loaded');
})();

// ---- Feeds (Home, Subscriptions): going back shows the same feed, scrolled to where you were.
// m.youtube often fetches a brand-new feed when you go back, and always starts at the top.
// For each feed we keep copies of its responses (first page + each "load more" page, keyed
// by its continuation token) and, right after a back navigation to that feed, answer
// YouTube's feed requests from those copies. Then we scroll back to where you tapped.
// Opening a feed any other way (tab bar, logo, pull-to-refresh) still loads a fresh one.
//
// Scrolling feels like one continuous page in two ways:
// - Prefetch: when a "load more" page arrives, we fetch the page after it straight away, so
//   when YouTube asks for it the answer is already here (no network wait at the bottom).
// - Early trigger: YouTube loads more when its continuation element (the spinner at the end)
//   comes into view. We stretch that element's box two screens upward (negative margin plus
//   equal padding, so the layout doesn't move) so it "comes into view" before you get there.
(function () {
  'use strict';
  if (window.__bytFeed) return;
  window.__bytFeed = true;
  const log = function () {
    const args = ['[feed]'].concat(Array.prototype.slice.call(arguments));
    (window.__bytLog || console.log).apply(null, args);
  };
  // Page path -> browseId YouTube asks for when loading that feed.
  const FEEDS = { '/': 'FEwhat_to_watch', '/feed/subscriptions': 'FEsubscriptions' };
  const NAMES = { FEwhat_to_watch: 'Home', FEsubscriptions: 'Subscriptions' };
  const currentFeed = function () {
    return Object.prototype.hasOwnProperty.call(FEEDS, location.pathname) ? FEEDS[location.pathname] : null;
  };
  const isFeedId = function (id) { return Object.prototype.hasOwnProperty.call(NAMES, id); };

  // browseId -> { first: response text of page 1, pages: token -> text, count, savedY }
  const feeds = {};
  const feedState = function (id) {
    if (!feeds[id]) feeds[id] = { first: null, pages: {}, count: 0, savedY: 0 };
    return feeds[id];
  };
  let backAt = 0;           // time of the last back navigation to a feed
  let backFeed = null;      // which feed that was
  let restoring = false;
  let reusedPages = 0;
  // Restoring very far down renders a huge feed at once; past this the page ran out of
  // memory and iOS killed it. Deeper than this, we restore to this depth instead.
  const MAX_RESTORE_Y = 25000;

  // How far ahead of the bottom "load more" fires. Transparent and untappable, so the
  // stretched box over the cards above it is invisible.
  const EARLY_TRIGGER = '200vh';
  const earlyStyle = document.createElement('style');
  earlyStyle.textContent = 'html.byt-feed ytm-continuation-item-renderer { margin-top: -' + EARLY_TRIGGER +
    ' !important; padding-top: ' + EARLY_TRIGGER + ' !important; background: transparent !important; pointer-events: none !important; }';
  (document.head || document.documentElement).appendChild(earlyStyle);
  const markFeed = function () { document.documentElement.classList.toggle('byt-feed', !!currentFeed()); };
  markFeed();
  window.addEventListener('byt-navigate', markFeed);
  window.addEventListener('popstate', markFeed);

  // Seed from the feed embedded in the page on first load (no fetch happens then).
  document.addEventListener('DOMContentLoaded', function () {
    try {
      const id = currentFeed();
      if (id && window.ytInitialData && !feedState(id).first) {
        feedState(id).first = JSON.stringify(window.ytInitialData);
        log('cached ' + NAMES[id] + ' feed from page load (' + Math.round(feedState(id).first.length / 1024) + ' KB)');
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
  const loggedIds = {};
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
      if (b.continuation) return { token: b.continuation, body: b, url: url };
      if (isFeedId(b.browseId)) return { feed: b.browseId };
      // Unknown first-page request while on a feed page: log once so a renamed browseId shows up.
      if (b.browseId && currentFeed() && !loggedIds[b.browseId]) { loggedIds[b.browseId] = true; log('browse request for unknown feed ' + b.browseId + ' on ' + location.pathname); }
      return null;
    }).catch(function (e) {
      log('could not read browse request (' + kind + '): ' + (e && e.message));
      return null;
    });
  }

  function replay(text) {
    return new Response(text, { status: 200, headers: { 'Content-Type': 'application/json; charset=UTF-8' } });
  }

  // ---- Prefetch of the next "load more" page.
  const PREFETCH_MAX_AGE = 10 * 60 * 1000; // continuation tokens go stale; don't serve older
  const prefetched = {}; // token -> { feed, at, p: Promise<response text or null> }

  // The token YouTube will send for the page after this one: the continuation item at the
  // end of the appended items. Falls back to the last continuation token in the text.
  function nextToken(text) {
    try {
      const j = JSON.parse(text);
      const acts = j.onResponseReceivedActions || j.onResponseReceivedCommands || [];
      for (let i = 0; i < acts.length; i++) {
        const a = acts[i].appendContinuationItemsAction || acts[i].reloadContinuationItemsCommand;
        const items = a && a.continuationItems;
        const last = items && items[items.length - 1];
        const cmd = last && last.continuationItemRenderer && last.continuationItemRenderer.continuationEndpoint &&
          last.continuationItemRenderer.continuationEndpoint.continuationCommand;
        if (cmd && cmd.token) return cmd.token;
      }
    } catch (e) { /* fall through */ }
    const re = /"continuationCommand"\s*:\s*\{\s*"token"\s*:\s*"([^"]+)"/g;
    let m, t = null;
    while ((m = re.exec(text))) t = m[1];
    return t;
  }

  function requestHeaders(input, init) {
    const h = new Headers(input && typeof input !== 'string' && input.headers ? input.headers : undefined);
    if (init && init.headers) new Headers(init.headers).forEach(function (v, k) { h.set(k, v); });
    // We send the body as plain JSON even if YouTube gzipped its own.
    h.delete('content-encoding'); h.delete('content-length');
    h.set('content-type', 'application/json');
    return h;
  }

  // tpl: the continuation request YouTube just made ({url, headers, body}); same request,
  // next token.
  function prefetch(feed, tpl, token) {
    if (!token || prefetched[token]) return;
    Object.keys(prefetched).forEach(function (k) { if (prefetched[k].feed === feed) delete prefetched[k]; });
    let body;
    try { body = JSON.parse(JSON.stringify(tpl.body)); } catch (e) { return; }
    body.continuation = token;
    const t0 = performance.now();
    const entry = { feed: feed, at: Date.now(), p: null };
    entry.p = origFetch.call(window, tpl.url, { method: 'POST', headers: tpl.headers, body: JSON.stringify(body), credentials: 'same-origin' })
      .then(function (res) {
        if (!res.ok) { log('prefetch got HTTP ' + res.status); return null; }
        return res.text();
      })
      .then(function (text) {
        if (text) log(NAMES[feed] + ': next page prefetched in ' + Math.round(performance.now() - t0) + 'ms');
        return text;
      })
      .catch(function (e) { log('prefetch failed: ' + (e && e.message)); return null; });
    prefetched[token] = entry;
  }

  const origFetch = window.fetch;
  window.fetch = function (input, init) {
    const args = arguments;
    const headers = (function () { try { return requestHeaders(input, init); } catch (e) { return null; } })();
    return requestInfo(input, init).then(function (info) {
      if (info && info.feed && info.feed === backFeed && feedState(info.feed).first && performance.now() - backAt < 3000) {
        log('back to ' + NAMES[info.feed] + ': reusing the previous feed');
        return replay(feedState(info.feed).first);
      }
      if (info && info.token && backFeed && feedState(backFeed).pages[info.token] && (restoring || performance.now() - backAt < 15000)) {
        reusedPages++;
        return replay(feedState(backFeed).pages[info.token]);
      }
      const onFeed = currentFeed(); // the page this "load more" belongs to
      let p = null;
      if (info && info.token && onFeed) {
        // How far above the bottom YouTube asked: shows whether the early trigger works.
        const left = document.documentElement.scrollHeight - window.scrollY - innerHeight;
        const entry = prefetched[info.token];
        delete prefetched[info.token];
        if (entry && Date.now() - entry.at < PREFETCH_MAX_AGE) {
          const w0 = performance.now();
          p = entry.p.then(function (text) {
            if (text == null) return origFetch.apply(window, args);
            const waited = performance.now() - w0;
            log(NAMES[onFeed] + ': load more ' + Math.round(left) + 'px above the bottom, from prefetch' + (waited > 20 ? ' (waited ' + Math.round(waited) + 'ms)' : ''));
            return replay(text);
          });
        } else {
          log(NAMES[onFeed] + ': load more ' + Math.round(left) + 'px above the bottom, from network');
        }
      }
      if (!p) p = origFetch.apply(window, args);
      if (!info) return p;
      return p.then(function (res) {
        if (!res.ok) return res;
        res.clone().text().then(function (text) {
          if (info.feed) {
            const st = feedState(info.feed);
            st.first = text; st.pages = {}; st.count = 0;
            Object.keys(prefetched).forEach(function (k) { if (prefetched[k].feed === info.feed) delete prefetched[k]; });
            log('cached new ' + NAMES[info.feed] + ' feed');
          } else if (onFeed && onFeed === currentFeed()) {
            const st = feedState(onFeed);
            if (st.count < 30) { st.pages[info.token] = text; st.count++; }
            if (headers) prefetch(onFeed, { url: info.url, headers: headers, body: info.body }, nextToken(text));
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

  // Remember the scroll position when you touch a feed (i.e. just before tapping a video).
  document.addEventListener('touchstart', function () {
    if (restoring) { restoring = false; log('scroll restore cancelled (you touched the screen)'); }
    const id = currentFeed();
    if (id) feedState(id).savedY = window.scrollY;
  }, { passive: true, capture: true });

  function restoreScroll(id) {
    const savedY = feedState(id).savedY;
    const target = Math.min(savedY, MAX_RESTORE_Y);
    if (target < 50) return;
    reusedPages = 0;
    restoring = true;
    const t0 = performance.now();
    let doneAt = 0;
    (function step() {
      if (!restoring || currentFeed() !== id) { restoring = false; return; }
      const elapsed = performance.now() - t0;
      const maxY = document.documentElement.scrollHeight - innerHeight;
      if (maxY >= target) {
        if (Math.abs(window.scrollY - target) > 5) window.scrollTo(0, target);
        if (!doneAt) { doneAt = performance.now(); log(NAMES[id] + ': restored scroll to ' + Math.round(target) + (savedY > target ? ' (capped, was ' + Math.round(savedY) + ')' : '') + ' in ' + Math.round(elapsed) + 'ms, ' + reusedPages + ' cached pages'); }
        // YouTube sometimes jumps back to the top while it finishes rendering: hold briefly.
        if (performance.now() - doneAt > 1200) { restoring = false; return; }
      } else {
        window.scrollTo(0, maxY); // reach the bottom so YouTube loads the next (cached) page
      }
      if (elapsed > 8000) { restoring = false; log(NAMES[id] + ': scroll restore gave up at ' + Math.round(window.scrollY) + '/' + Math.round(target)); return; }
      setTimeout(step, 50);
    })();
  }

  let wasFeed = currentFeed();
  window.addEventListener('popstate', function () {
    const nowFeed = currentFeed();
    if (nowFeed && nowFeed !== wasFeed) {
      backAt = performance.now();
      backFeed = nowFeed;
      setTimeout(function () { restoreScroll(nowFeed); }, 300);
      // If the reused feed somehow didn't render, fall back to a normal reload.
      setTimeout(function () {
        if (currentFeed() === nowFeed && !document.querySelector('a[href*="/watch?v="], a[href*="/shorts/"]')) {
          log(NAMES[nowFeed] + ' is empty after going back, reloading');
          location.reload();
        }
      }, 4000);
    }
    wasFeed = nowFeed;
  });
  window.addEventListener('byt-navigate', function () { wasFeed = currentFeed(); });

  log('loaded');
})();
