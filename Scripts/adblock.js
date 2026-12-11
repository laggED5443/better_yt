// adblock.js: layers 2 and 3 of ad blocking. Layer 1 (network blocking) is
// App/ContentRules.json.
//
// Layer 2: strip ad data out of YouTube's own JSON before the player or feed reads it.
// Layer 3: if an ad still starts playing, mute it, fast-forward it and press "Skip".
//
// When YouTube changes things, this is the file to edit. See README "Fixing the ad blocker".
(function () {
  'use strict';
  if (window.__bytAdblock) return;
  window.__bytAdblock = true;
  const log = function () {
    const args = ['[adblock]'].concat(Array.prototype.slice.call(arguments));
    (window.__bytLog || console.log).apply(null, args);
  };

  // Keys whose value is ad data -> deleted wherever they appear.
  // EXPERIMENT (v13): with these stripped, the player waits 3-16s before loading the video,
  // apparently for ads that never come. Set to true to strip them again; while false,
  // video ads are handled by layer 3 below (muted and skipped).
  const STRIP_PLAYER_ADS = false;
  const AD_KEYS = new Set(STRIP_PLAYER_ADS ? [
    'adPlacements', 'playerAds', 'adSlots', 'adBreakHeartbeatParams', 'adBreakParams',
  ] : []);
  // Renderer types that are ads/promos -> removed from arrays / objects.
  const AD_RENDERERS = new Set([
    'adSlotRenderer', 'promotedSparklesWebRenderer', 'promotedSparklesTextSearchRenderer',
    'compactPromotedVideoRenderer', 'promotedVideoRenderer', 'displayAdRenderer',
    'searchPyvRenderer', 'bannerPromoRenderer', 'statementBannerRenderer',
    'brandVideoShelfRenderer', 'brandVideoSingletonRenderer', 'inFeedAdLayoutRenderer',
    'adActionInterstitialRenderer', 'companionAdRenderer', 'actionCompanionAdRenderer',
    'merchandiseShelfRenderer', 'mealbarPromoRenderer',
  ]);

  let removed = 0;
  let removedNames = [];  // what the current clean() call removed, for the log

  // Which ad renderer is this array item? (null if it isn't an ad)
  function adItemName(item) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
    for (const k in item) {
      if (AD_RENDERERS.has(k)) return k;
    }
    // Home feed wraps ads as richItemRenderer -> content -> adSlotRenderer
    const content = item.richItemRenderer && item.richItemRenderer.content;
    if (content) {
      for (const k in content) if (AD_RENDERERS.has(k)) return k;
    }
    return null;
  }

  // The player's own data (what to play, and its ad schedule). Left alone unless
  // STRIP_PLAYER_ADS, because changing it makes the player stall.
  function isPlayerData(node) {
    return !STRIP_PLAYER_ADS && ('playabilityStatus' in node || 'streamingData' in node);
  }

  function prune(node, depth, key) {
    if (!node || typeof node !== 'object' || depth > 60) return;
    if (Array.isArray(node)) {
      for (let i = node.length - 1; i >= 0; i--) {
        const name = adItemName(node[i]);
        if (name) { node.splice(i, 1); removed++; removedNames.push(name + '@' + key); }
        else prune(node[i], depth + 1, key);
      }
      return;
    }
    if (isPlayerData(node)) return;
    for (const k in node) {
      if (!Object.prototype.hasOwnProperty.call(node, k)) continue;
      if (AD_KEYS.has(k) || AD_RENDERERS.has(k)) { delete node[k]; removed++; removedNames.push(k + '@' + key); continue; }
      const v = node[k];
      if (v && typeof v === 'object') prune(v, depth + 1, k);
    }
  }

  function relevant(obj) {
    return obj && typeof obj === 'object' &&
      ('responseContext' in obj || 'playerResponse' in obj || 'adPlacements' in obj || 'playerAds' in obj);
  }

  function clean(obj, where) {
    if (!relevant(obj)) return obj;
    const before = removed;
    removedNames = [];
    const t0 = performance.now();
    try { prune(obj, 0, 'root'); } catch (e) { log('prune error', e); }
    const ms = Math.round(performance.now() - t0);
    if (removed > before) log('removed', removed - before, 'ad entries from', where, 'in', ms + 'ms:', removedNames.slice(0, 6).join(', '));
    else if (ms > 30) log('prune of', where, 'took', ms + 'ms (nothing removed)');
    return obj;
  }

  // Quick text check: most responses contain no ad keys at all, so the (slow) walk over
  // the whole parsed object can be skipped. Big watch/Shorts responses are parsed on
  // every video switch, so this matters.
  const AD_TEXT = new RegExp('"(?:' + Array.from(AD_KEYS).concat(Array.from(AD_RENDERERS)).join('|') + ')"');

  // --- Hook 1: JSON.parse (covers XHR responseText and most fetch().text() paths)
  const origParse = JSON.parse;
  JSON.parse = function (text) {
    const result = origParse.apply(this, arguments);
    if (typeof text === 'string' && !AD_TEXT.test(text)) return result;
    return clean(result, 'JSON.parse');
  };

  // --- Hook 2: fetch Response.json(), routed through the text check above
  const origText = Response.prototype.text;
  Response.prototype.json = function () {
    return origText.call(this).then(function (t) {
      const r = origParse(t);
      return AD_TEXT.test(t) ? clean(r, 'fetch') : r;
    });
  };

  // --- Hook 3: initial data embedded in the page (var ytInitialPlayerResponse = {...})
  function trap(name) {
    let value;
    try {
      Object.defineProperty(window, name, {
        configurable: true,
        get: function () { return value; },
        set: function (v) { value = (v && typeof v === 'object') ? clean(v, name) : v; },
      });
    } catch (e) { log('trap failed', name, e); }
  }
  trap('ytInitialPlayerResponse');
  trap('ytInitialData');

  // --- Ad/tracking requests (v15 experiment). App/ContentRules.json blocks these at the
  // network level, which makes the request fail. The player seems to wait several seconds
  // (or forever) after an ad when its ad pings fail, so answer them here with an empty
  // "204 No Content" before they reach the blocker, and log every one so we can see them.
  const AD_URL = /doubleclick\.net|googlesyndication\.com|googleadservices\.com|youtube\.com\/(pagead\/|api\/stats\/ads|ptracking|get_midroll_)/;
  const adNetCounts = {};
  function adNetLog(via, url, what) {
    let key = url;
    try { const u = new URL(url, location.href); key = u.host + u.pathname; } catch (e) { /* keep */ }
    key = key.slice(0, 90);
    adNetCounts[key] = (adNetCounts[key] || 0) + 1;
    if (adNetCounts[key] <= 3) log('[adnet] ' + via + ' ' + key + ' -> ' + what);
  }
  const origFetch = window.fetch;
  window.fetch = function (input) {
    try {
      const url = typeof input === 'string' ? input : (input && input.url) || String(input || '');
      if (AD_URL.test(url)) {
        adNetLog('fetch', url, 'stubbed 204');
        return Promise.resolve(new Response(null, { status: 204 }));
      }
    } catch (e) { /* fall through */ }
    return origFetch.apply(window, arguments);
  };
  try {
    const origBeacon = navigator.sendBeacon && navigator.sendBeacon.bind(navigator);
    if (origBeacon) {
      navigator.sendBeacon = function (url) {
        if (AD_URL.test(String(url))) { adNetLog('beacon', String(url), 'stubbed'); return true; }
        return origBeacon.apply(null, arguments);
      };
    }
  } catch (e) { log('beacon hook failed', e); }
  const origXhrOpen = XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.open = function (method, url) {
    try {
      if (AD_URL.test(String(url))) {
        // Point it at an empty data: URL so it "succeeds" instead of being blocked.
        adNetLog('xhr', String(url), 'answered empty');
        const args = Array.prototype.slice.call(arguments);
        args[0] = 'GET';
        args[1] = 'data:text/plain,';
        return origXhrOpen.apply(this, args);
      }
    } catch (e) { /* fall through */ }
    return origXhrOpen.apply(this, arguments);
  };
  try {
    const srcDesc = Object.getOwnPropertyDescriptor(HTMLImageElement.prototype, 'src');
    Object.defineProperty(HTMLImageElement.prototype, 'src', {
      configurable: true, enumerable: srcDesc.enumerable,
      get: function () { return srcDesc.get.call(this); },
      set: function (v) {
        try {
          if (AD_URL.test(String(v))) {
            // A blank 1x1 GIF loads fine, so the ping "succeeds" and never reaches the blocker.
            adNetLog('img', String(v), 'answered blank gif');
            v = 'data:image/gif;base64,R0lGODlhAQABAAAAACH5BAEKAAEALAAAAAABAAEAAAICTAEAOw==';
          }
        } catch (e) { /* ignore */ }
        srcDesc.set.call(this, v);
      },
    });
  } catch (e) { log('img hook failed', e); }

  // --- Stuck-player watchdog: on /watch, if the main video started loading but has no data
  // after 6s (and no ad is showing), nudge the player; after 12s, reload the video in place.
  let watchLoad = null;
  function mainPlayer() { return document.querySelector('#movie_player'); }
  document.addEventListener('loadstart', function (e) {
    const v = e.target;
    if (!(v instanceof HTMLVideoElement) || location.pathname !== '/watch') return;
    const p = v.closest('#movie_player');
    if (!p || p.classList.contains('ad-showing')) return;
    const token = {};
    watchLoad = token;
    const vid = new URLSearchParams(location.search).get('v');
    [6000, 12000].forEach(function (ms, i) {
      setTimeout(function () {
        if (watchLoad !== token || location.pathname !== '/watch' || v.readyState > 0) return;
        const player = mainPlayer();
        if (!player || player.classList.contains('ad-showing')) return;
        let state = '?';
        try { state = player.getPlayerState ? player.getPlayerState() : 'no api'; } catch (err) { state = 'err'; }
        if (i === 0) {
          log('[watchdog] video stuck ' + ms + 'ms after loadstart (playerState=' + state + '), calling playVideo()');
          try { player.playVideo && player.playVideo(); } catch (err) { log('[watchdog] playVideo failed', err); }
        } else {
          log('[watchdog] still stuck (playerState=' + state + '), reloading video ' + vid);
          try {
            if (player.loadVideoById && vid) player.loadVideoById(vid);
            else location.reload();
          } catch (err) { log('[watchdog] reload failed', err); location.reload(); }
        }
      }, ms);
    });
  }, true);
  document.addEventListener('loadedmetadata', function (e) {
    if (watchLoad && e.target instanceof HTMLVideoElement && e.target.closest('#movie_player')) watchLoad = null;
  }, true);

  // --- Layer 3: if an ad plays anyway, mute it and fast-forward it at 16x (and press Skip).
  // Jumping straight to the end skipped the progress events the player expects and left
  // the real video stuck "unstarted" after some ads; playing it fast lets it finish normally.
  // Long ads are also stepped through their quarter marks (see below).
  const SKIP_BUTTONS = '.ytp-ad-skip-button, .ytp-ad-skip-button-modern, .ytp-skip-ad-button, .ytp-ad-skip-button-container button';
  let adStart = 0, adVideo = null, savedMuted = false, savedRate = 1;
  function fastForward(video) {
    const rates = [16, 8, 4, 2];
    for (let i = 0; i < rates.length; i++) {
      try { video.playbackRate = rates[i]; if (video.playbackRate === rates[i]) return rates[i]; } catch (e) { /* try lower */ }
    }
    return video.playbackRate;
  }
  setInterval(function () {
    const player = document.querySelector('#movie_player.ad-showing, .html5-video-player.ad-showing');
    if (!player) {
      if (adStart) {
        log('ad gone after', Math.round(performance.now() - adStart) + 'ms');
        adStart = 0;
        if (adVideo) {
          try { adVideo.playbackRate = savedRate; adVideo.muted = savedMuted; } catch (e) { /* ignore */ }
        }
        adVideo = null;
      }
      return;
    }
    const video = player.querySelector('video');
    if (!video) return;
    if (!adStart) {
      adStart = performance.now();
      adVideo = video;
      savedMuted = video.muted;
      savedRate = video.playbackRate > 2 ? 1 : (video.playbackRate || 1);
      log('ad showing -> fast-forwarding (layer 3)');
    }
    if (!video.muted) video.muted = true;
    if (video.playbackRate < 2) {
      const r = fastForward(video);
      if (performance.now() - adStart < 400) log('ad playback rate set to ' + r);
    }
    if (video.paused) { try { video.play(); } catch (e) { /* ignore */ } }
    // Long ads: once it's really playing, step through 25% / 50% / 75% / last second, one
    // step per tick, so the player still sees every progress milestone (a single jump to
    // the end skipped them and could leave the real video stuck).
    const d = video.duration;
    if (isFinite(d) && d > 3 && video.currentTime > 0.3 && !video.seeking) {
      const marks = [0.25, 0.5, 0.75].map(function (f) { return d * f + 0.2; }).concat([d - 1]);
      for (let i = 0; i < marks.length; i++) {
        if (video.currentTime < marks[i] - 0.3) {
          video.currentTime = marks[i];
          if (i === 0) log('stepping through a ' + Math.round(d) + 's ad');
          break;
        }
      }
    }
    document.querySelectorAll(SKIP_BUTTONS).forEach(function (b) { b.click(); });
  }, 250);

  // --- Cosmetic: hide leftover ad containers
  const css = [
    'ytm-promoted-sparkles-web-renderer', 'ytm-promoted-video-renderer', 'ytm-companion-ad-renderer',
    'ytm-ad-slot-renderer', 'ad-slot-renderer', 'ytm-statement-banner-renderer',
    'ytm-mealbar-promo-renderer', 'ytm-in-feed-ad-layout-renderer', 'ytm-display-ad-renderer',
    'ytm-rich-item-renderer:has(ytm-ad-slot-renderer)', 'ytm-item-section-renderer:has(ytm-ad-slot-renderer)',
    '.ytp-ad-overlay-container', '.ytp-ad-overlay-slot', '#player-ads',
  ].join(',\n') + ' { display: none !important; }';
  const style = document.createElement('style');
  style.textContent = css;
  (document.head || document.documentElement).appendChild(style);

  log('loaded');
})();
