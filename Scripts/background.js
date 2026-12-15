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
  // later). So we always re-request rather than trusting the reported mode. Never request it
  // on 'background': WebKit then reports picture-in-picture but iOS shows no window, and the
  // page shows "playing in Picture in Picture" with no video for ~4 s after returning.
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
    if (e.target === manualPip && mode(e.target) === 'inline') manualPip = null;
    log('presentation mode -> ' + mode(e.target) + (e.target.paused ? ' (paused)' : ' (playing)') +
      (appState !== 'active' ? ' while ' + appState : ''));
  }, true);

  // ---- 3b. PiP button next to the player's settings gear
  // A tap is a real user gesture while the app is fully active, which is what PiP needs:
  // unlike the attempt on 'resign', it works every time. A PiP started here belongs to the user,
  // so it stays open while the user browses inside the app. Once the app has really been in the
  // background, coming back returns it to the player (a Control Center pull-down doesn't count).
  let manualPip = null;
  let wasInBackground = false;
  // Built with DOM calls: YouTube enforces Trusted Types, so assigning an HTML string to
  // innerHTML throws.
  function pipIcon() {
    const NS = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(NS, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('width', '24');
    svg.setAttribute('height', '24');
    svg.setAttribute('aria-hidden', 'true');
    svg.style.fill = 'currentColor';
    ['M3 5h18a1 1 0 0 1 1 1v12a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1zm1 2v10h16V7H4z',
     'M12 11h7v6h-7z'].forEach(function (d) {
      const path = document.createElementNS(NS, 'path');
      path.setAttribute('d', d);
      svg.appendChild(path);
    });
    return svg;
  }
  function shown(el) {
    for (let n = el; n && n !== document.documentElement; n = n.parentElement) {
      const cs = getComputedStyle(n);
      if (cs.display === 'none' || cs.visibility === 'hidden' || parseFloat(cs.opacity) < 0.1) return false;
    }
    return true;
  }
  function playerVideo(btn) {
    const box = btn.closest('#player-container-id, ytm-player, .player-container') || document;
    return box.querySelector('video') || document.querySelector('#movie_player video, video');
  }
  // Handled on touchend as well as click: the player may cancel the touch (it uses taps to
  // show and hide its controls), and then no click arrives. Both count as user gestures.
  let tapX = 0, tapY = 0, lastTapAt = 0;
  function onPipTouchStart(e) {
    const t = e.touches[0];
    if (t) { tapX = t.clientX; tapY = t.clientY; }
  }
  function onPipTap(e) {
    const btn = e.currentTarget;
    // While the controls are faded out, a tap should just bring them back, as on YouTube's own buttons.
    if (!shown(btn)) return;
    if (e.type === 'touchend') {
      const t = e.changedTouches[0];
      if (!t || Math.abs(t.clientX - tapX) > 12 || Math.abs(t.clientY - tapY) > 12) return; // a drag
      lastTapAt = Date.now();
    } else if (Date.now() - lastTapAt < 700) {
      e.preventDefault(); e.stopPropagation(); return; // the click after a touchend we handled
    }
    e.preventDefault();
    e.stopPropagation();
    const v = playerVideo(btn);
    if (!v) { log('PiP button: no video'); return; }
    try {
      if (mode(v) === 'picture-in-picture') {
        manualPip = null;
        setMode(v, 'inline');
        log('PiP button: back inline');
      } else {
        if (v.disablePictureInPicture) v.disablePictureInPicture = false;
        v.removeAttribute('disablepictureinpicture');
        manualPip = v;
        setMode(v, 'picture-in-picture');
        log('PiP button: requested');
      }
    } catch (err) { log('PiP button failed', err); }
  }
  let noGearLogged = '';
  function ensurePipButton() {
    try {
      if (!/^\/watch/.test(location.pathname)) return;
      const gear = document.querySelector('.player-settings-icon');
      if (!gear || !gear.parentElement) {
        if (noGearLogged !== location.href) { noGearLogged = location.href; log('PiP button: no settings button to sit next to'); }
        return;
      }
      if (gear.parentElement.querySelector('.byt-pip-button')) return;
      const b = document.createElement('button');
      b.className = 'byt-pip-button';
      b.type = 'button';
      b.setAttribute('aria-label', 'Picture in Picture');
      b.appendChild(pipIcon());
      b.addEventListener('touchstart', onPipTouchStart, { capture: true, passive: true });
      b.addEventListener('touchend', onPipTap, true);
      b.addEventListener('click', onPipTap, true);
      gear.parentElement.insertBefore(b, gear);
      log('PiP button added');
    } catch (e) {
      // Once per page, not every second.
      if (noGearLogged !== 'failed ' + location.href) { noGearLogged = 'failed ' + location.href; log('PiP button insert failed', e); }
    }
  }
  setInterval(ensurePipButton, 1000);
  try {
    const style = document.createElement('style');
    style.textContent = '.byt-pip-button { display: inline-flex; align-items: center; justify-content: center;' +
      ' width: 48px; height: 48px; margin: 0; padding: 0; border: 0; background: transparent;' +
      ' color: #fff; -webkit-tap-highlight-color: transparent; flex: none; }' +
      ' .byt-pip-button svg { filter: drop-shadow(0 0 2px rgba(0,0,0,.6)); }';
    (document.head || document.documentElement).appendChild(style);
  } catch (e) { /* ignore */ }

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
        if (wasInBackground && manualPip) {
          const mv = manualPip;
          manualPip = null;
          try {
            if (mode(mv) !== 'inline') { setMode(mv, 'inline'); log('PiP button: back in the player on return'); }
          } catch (e) { log('PiP: return to player failed', e); }
        }
        wasInBackground = false;
        log('active (was ' + prev + ')');
        // bridge.js re-checks the theme on this (the app-switcher snapshots flip it while away).
        try { window.dispatchEvent(new Event('byt-visibility')); } catch (e) { /* ignore */ }
        return;
      }
      transitionAt = Date.now();
      if (state === 'background' || state === 'lock') wasInBackground = true;
      const v = playingVideo() || (keepPlaying && !keepPlaying.paused ? keepPlaying : null);
      if (v) keepPlaying = v;
      log(state + ': ' + (keepPlaying ? 'video ' + (keepPlaying.paused ? 'paused' : 'playing') + ', mode ' + mode(keepPlaying) : 'no video playing'));
      // Already in a PiP the user started with the button: it carries on by itself.
      if (state === 'resign' && v && !(v === manualPip && mode(v) === 'picture-in-picture')) enterPip(v, 'resign');
    } catch (e) { log('state ' + state + ' failed', e); }
  };

  log('loaded');
})();
