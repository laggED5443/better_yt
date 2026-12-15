// background.js: keeps a video playing when the app leaves the screen. Going home (phone
// unlocked) puts it in Picture in Picture; locking the phone keeps the audio going.
//
// The app tells us its state through window.__bytApp(state):
//   'resign'     about to leave the foreground (home swipe, app switcher, lock, but also a
//                Control Center / notification pull-down)
//   'background' fully in the background
//   'lock'       the screen locked (may arrive before or after 'background', or not at all)
//   'active'     back in the foreground
//
// Why PiP starts on 'resign': WKWebView never auto-enters PiP from an inline <video> (only
// from Apple's native fullscreen player, which fullscreen.js deliberately blocks), and asking
// once the page is already hidden is too late. Native calls us through evaluateJavaScript,
// which WebKit runs as a user gesture, so webkitSetPresentationMode is allowed.
(function () {
  'use strict';
  if (window.__bytBackgroundPlay) return;
  window.__bytBackgroundPlay = true;

  function log() {
    const args = Array.prototype.slice.call(arguments);
    args.unshift('[background]');
    try { window.__bytLog.apply(null, args); } catch (e) { /* ignore */ }
  }

  // ---- 1. YouTube must not see the page go hidden: m.youtube pauses playback on it.
  // Our own scripts read the real state through window.__bytHidden() and listen for
  // 'byt-visibility' on window instead.
  try {
    const DP = Document.prototype;
    const realHiddenDesc = Object.getOwnPropertyDescriptor(DP, 'hidden');
    window.__bytHidden = function () {
      try { return realHiddenDesc && realHiddenDesc.get ? !!realHiddenDesc.get.call(document) : false; }
      catch (e) { return false; }
    };
    const fake = { hidden: false, webkitHidden: false, visibilityState: 'visible', webkitVisibilityState: 'visible' };
    Object.keys(fake).forEach(function (prop) {
      try {
        Object.defineProperty(DP, prop, { configurable: true, get: function () { return fake[prop]; } });
      } catch (e) { log('could not override document.' + prop, e); }
    });
    // Capture on window runs before any listener on document, and our scripts run before
    // YouTube's, so stopping it here hides the event from the page.
    ['visibilitychange', 'webkitvisibilitychange'].forEach(function (type) {
      window.addEventListener(type, function (e) {
        e.stopImmediatePropagation();
        if (type === 'visibilitychange') {
          try { window.dispatchEvent(new Event('byt-visibility')); } catch (err) { /* ignore */ }
        }
      }, true);
    });
  } catch (e) { log('visibility shield failed', e); }

  // ---- 2. Which video is "the" video
  // A real video only: the watch page, a Short or our fullscreen. Home's muted previews don't count.
  function realVideoPage() {
    return document.documentElement.classList.contains('byt-fs-active') ||
      /^\/(watch|shorts)/.test(location.pathname);
  }
  function playingVideo() {
    if (!realVideoPage()) return null;
    const vids = document.querySelectorAll('video');
    let best = null, bestArea = 0;
    for (let i = 0; i < vids.length; i++) {
      const v = vids[i];
      if (v.paused || v.ended || v.readyState < 2) continue;
      const r = v.getBoundingClientRect();
      const area = r.width * r.height;
      if (!best || area > bestArea) { best = v; bestArea = area; }
    }
    return best;
  }
  function mode(v) { return (v && v.webkitPresentationMode) || 'n/a'; }

  // ---- 3. PiP
  // Seen on the phone: PiP often opens and drops straight back to inline on the first request,
  // and leaving PiP on return finishes late (the mode still reads picture-in-picture a second
  // later). So we always re-request rather than trusting the reported mode, and try again on
  // 'background' (also a user gesture from native) if the first request fell back.
  const V = HTMLVideoElement.prototype;
  const origSetMode = V.webkitSetPresentationMode;
  let ours = false;     // true while we call webkitSetPresentationMode ourselves
  let pipVideo = null;  // the video we put (or want) in PiP
  let pipTries = 0;
  if (typeof origSetMode === 'function') {
    // Anyone else switching modes gets logged with a stack; while we're away from the
    // foreground, the page may not pull our PiP back inline.
    V.webkitSetPresentationMode = function (m) {
      if (!ours) {
        let stack = '';
        try { stack = (new Error().stack || '').split('\n').slice(1, 4).join(' | '); } catch (e) { /* ignore */ }
        if (m === 'inline' && appState !== 'active' && this === pipVideo) {
          log('PiP: page asked for inline while away, ignored: ' + stack);
          return;
        }
        log('PiP: page asked for ' + m + ': ' + stack);
      }
      return origSetMode.apply(this, arguments);
    };
  }
  function setMode(v, m) {
    ours = true;
    try { origSetMode.call(v, m); } finally { ours = false; }
  }
  function enterPip(v, why) {
    try {
      if (typeof origSetMode !== 'function') { log('PiP: webkitSetPresentationMode missing'); return; }
      if (v.webkitSupportsPresentationMode && !v.webkitSupportsPresentationMode('picture-in-picture')) {
        log('PiP: not supported for this video'); return;
      }
      if (v.disablePictureInPicture) v.disablePictureInPicture = false;
      v.removeAttribute('disablepictureinpicture');
      pipVideo = v;
      pipTries++;
      const before = mode(v);
      setMode(v, 'picture-in-picture');
      log('PiP: requested on ' + why + ', try ' + pipTries + ' (mode was ' + before + ')');
    } catch (e) { log('PiP: enter failed', e); }
  }
  function exitPip() {
    const v = pipVideo;
    pipVideo = null;
    pipTries = 0;
    if (!v) return;
    try {
      if (mode(v) !== 'inline') {
        setMode(v, 'inline');
        log('PiP: back inline');
      }
    } catch (e) { log('PiP: exit failed', e); }
  }
  document.addEventListener('webkitpresentationmodechanged', function (e) {
    log('presentation mode -> ' + mode(e.target) + (e.target.paused ? ' (paused)' : ' (playing)') +
      (appState !== 'active' ? ' while ' + appState : ''));
  }, true);

  // ---- 4. Resume after an involuntary pause
  // iOS (or the page) may pause the video as the app leaves the screen. A pause within
  // RESUME_WINDOW_MS of a resign/background/lock is treated as that, and undone; later pauses
  // are the user's (lock-screen controls, closing PiP) and are left alone.
  const RESUME_WINDOW_MS = 4000;
  let appState = 'active';
  let transitionAt = 0;
  let keepPlaying = null; // the video that was playing when we left the foreground

  function resume(v, attempt) {
    if (keepPlaying !== v || appState === 'active' || !v.paused || v.ended) return;
    const p = v.play();
    if (p && p.then) {
      p.then(function () { log('resumed (attempt ' + attempt + ')'); })
        .catch(function (err) {
          log('resume attempt ' + attempt + ' refused: ' + (err && err.name));
          if (attempt < 3) setTimeout(function () { resume(v, attempt + 1); }, 700);
        });
    }
  }
  document.addEventListener('pause', function (e) {
    const v = e.target;
    if (appState === 'active' || !(v instanceof HTMLVideoElement)) return;
    const since = Date.now() - transitionAt;
    if (v !== keepPlaying) return;
    if (since > RESUME_WINDOW_MS) { log('paused ' + since + ' ms after ' + appState + ', leaving it paused'); return; }
    log('paused ' + since + ' ms after ' + appState + ', resuming');
    setTimeout(function () { resume(v, 1); }, 250);
  }, true);

  // ---- 5. App state from native
  window.__bytAppState = function () { return appState; };
  window.__bytApp = function (state) {
    try {
      const prev = appState;
      appState = state;
      if (state === 'active') {
        keepPlaying = null;
        exitPip();
        log('active (was ' + prev + ')');
        // bridge.js re-checks the theme on this (the app-switcher snapshots flip it while away).
        try { window.dispatchEvent(new Event('byt-visibility')); } catch (e) { /* ignore */ }
        return;
      }
      transitionAt = Date.now();
      const v = playingVideo() || (keepPlaying && !keepPlaying.paused ? keepPlaying : null);
      if (v) keepPlaying = v;
      log(state + ': ' + (keepPlaying ? 'video ' + (keepPlaying.paused ? 'paused' : 'playing') + ', mode ' + mode(keepPlaying) : 'no video playing'));
      if (state === 'resign' && v) enterPip(v, 'resign');
      else if (state === 'background' && v && pipTries > 0 && pipTries < 2 && mode(v) !== 'picture-in-picture') {
        enterPip(v, 'background');
      }
    } catch (e) { log('state ' + state + ' failed', e); }
  };

  log('loaded');
})();
