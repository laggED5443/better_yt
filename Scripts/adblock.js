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
  // On since v22. When YouTube schedules ads for a video, the real video starts ~4-5s after
  // opening whatever we do: ads stripped, or ads played and skipped at 16x (v19-v22 traces:
  // the player's first media request gets an instant answer, then nothing for ~4s). With
  // stripping you just never see the ad. v13 saw 3-16s stalls with it; if those come back,
  // set this to false and layer 3 handles ads alone. Videos with no ads aren't affected.
  const STRIP_PLAYER_ADS = true;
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

  const watch = { t: 0, vid: '', stripped: false, hadAd: false, slowLogged: false };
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
    if (removed > before && removedNames.some(function (n) { return /^(adPlacements|playerAds|adSlots)@/.test(n); })) {
      watch.stripped = true;
    }
    // adBreakHeartbeatParams alone comes with nearly every video; not worth a line each time.
    const notable = removedNames.some(function (n) { return n.indexOf('adBreakHeartbeatParams@') !== 0; });
    if (removed > before && notable) log('removed', removed - before, 'ad entries from', where, 'in', ms + 'ms:', removedNames.slice(0, 6).join(', '));
    else if (removed === before && ms > 30) log('prune of', where, 'took', ms + 'ms (nothing removed)');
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
  const AD_URL = /doubleclick\.net|googlesyndication\.com|googleadservices\.com|youtube\.com\/(pagead\/|api\/stats\/ads|ptracking|get_midroll_|ytcs\/)/;
  const adNetCounts = {};
  function shortUrl(url) {
    let key = String(url);
    try {
      const u = new URL(key, location.href);
      key = (/googlevideo\.com$/.test(u.host) ? 'googlevideo' : u.host) + u.pathname;
    } catch (e) { /* keep */ }
    return key.slice(0, 90);
  }
  function adNetLog(via, url, what) {
    const key = shortUrl(url);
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
  try {
    const origSetAttr = Element.prototype.setAttribute;
    Element.prototype.setAttribute = function (name, value) {
      try {
        if (this instanceof HTMLImageElement && String(name).toLowerCase() === 'src' && AD_URL.test(String(value))) {
          this.src = value;  // goes through the src hook above
          return;
        }
      } catch (e) { /* fall through */ }
      return origSetAttr.apply(this, arguments);
    };
  } catch (e) { log('setAttribute hook failed', e); }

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

  // --- Layer 3: if an ad plays anyway, mute it, fast-forward it at 16x and press Skip.
  // Jumping straight to the end skipped the progress events the player expects and left
  // the real video stuck "unstarted" after some ads; playing it fast lets it finish normally.
  // Long ads are also stepped through their quarter marks (see below).
  //
  // v18: event-driven. The video's own events (playing, timeupdate, seeked, ratechange...)
  // run the handler right away, so each step follows as soon as the previous seek has
  // played, instead of waiting for a 250ms timer. A timer still runs as a fallback, and
  // the ad is hidden behind a black "Skipping ad" cover (CSS below).
  const AD_STEP_MIN = 30;  // ads up to this many seconds are not jumped through
  const SKIP_BUTTONS = '.ytp-ad-skip-button, .ytp-ad-skip-button-modern, .ytp-skip-ad-button, .ytp-ad-skip-button-container button';
  const ad = {
    start: 0, video: null, savedMuted: false, savedRate: 1, savedDefaultRate: 1,
    dur: 0, target: -1, seeks: 0, count: 0, endedAt: 0, reloadedVid: '', stallStage: 0, lastT: -1, movedAt: 0,
  };
  function fastForward(video) {
    const rates = [16, 8, 4, 2];
    for (let i = 0; i < rates.length; i++) {
      try { video.playbackRate = rates[i]; if (video.playbackRate === rates[i]) break; } catch (e) { /* try lower */ }
    }
    // defaultPlaybackRate survives the next ad in a row loading into the same element.
    try { video.defaultPlaybackRate = video.playbackRate; } catch (e) { /* ignore */ }
    return video.playbackRate;
  }
  function adPlayer() {
    return document.querySelector('#movie_player.ad-showing, .html5-video-player.ad-showing');
  }

  function adGone() {
    log('ad gone after ' + Math.round(performance.now() - ad.start) + 'ms (' + ad.count + ' ad(s), ' + ad.seeks + ' seeks)');
    const v = ad.video;
    if (v) {
      try {
        v.defaultPlaybackRate = ad.savedDefaultRate;
        v.playbackRate = ad.savedRate;
        v.muted = ad.savedMuted;
      } catch (e) { /* ignore */ }
    }
    ad.start = 0; ad.video = null; ad.dur = 0; ad.target = -1; ad.seeks = 0; ad.count = 0;
    ad.endedAt = performance.now();
    // (v19-v21 tried playVideo()/seekTo()/reload after the ad to start the real video
    // sooner; none helped, the reload brought the ads back. The ~4s wait is YouTube's.)
  }

  function adTick() {
    const player = adPlayer();
    if (!player) { if (ad.start) adGone(); return; }
    const video = player.querySelector('video');
    if (!video) return;
    if (!ad.start) {
      ad.start = performance.now();
      ad.video = video;
      ad.savedMuted = video.muted;
      ad.savedRate = video.playbackRate > 2 ? 1 : (video.playbackRate || 1);
      ad.savedDefaultRate = video.defaultPlaybackRate > 2 ? 1 : (video.defaultPlaybackRate || 1);
      log('ad showing -> fast-forwarding (layer 3)');
    }
    if (!video.muted) video.muted = true;
    if (video.playbackRate < 2) {
      const r = fastForward(video);
      if (performance.now() - ad.start < 400) log('ad playback rate set to ' + r);
    }
    if (video.paused && !video.ended) {
      try { const p = video.play(); if (p && p.catch) p.catch(function () {}); } catch (e) { /* ignore */ }
    }
    // A new ad (next one in a row) has a different duration: start its steps over.
    const d = video.duration;
    if (isFinite(d) && d > 0 && !(Math.abs(d - ad.dur) < 1)) {
      ad.dur = d; ad.target = -1; ad.count++; ad.stallStage = 0; ad.lastT = -1;
      log('[ad] #' + ad.count + ' is ' + Math.round(d) + 's');
    }
    // Frozen ad (v20): in v19 an ad sat at t=19.0 of 20s for 30s, "playing" but not moving,
    // so it never ended. If time hasn't moved for 1.5s: jump over a gap in the buffered data,
    // or (near the end) to the very end. Still frozen at 4s: reload the video in place.
    const now = performance.now();
    if (video.seeking || video.currentTime !== ad.lastT) { ad.lastT = video.currentTime; ad.movedAt = now; }
    else if (!video.paused && isFinite(d) && now - ad.movedAt > 1500) {
      const t = video.currentTime;
      if (ad.stallStage === 0) {
        ad.stallStage = 1;
        let next = -1;
        try {
          for (let i = 0; i < video.buffered.length; i++) {
            if (video.buffered.start(i) > t + 0.01) { next = video.buffered.start(i) + 0.05; break; }
          }
        } catch (e) { /* ignore */ }
        if (next >= 0) { log('[ad] frozen at ' + t.toFixed(1) + 's, jumping gap to ' + next.toFixed(1) + 's'); video.currentTime = next; }
        else if (d - t < 2.5) { log('[ad] frozen at ' + t.toFixed(1) + 's of ' + Math.round(d) + 's, seeking to the end'); video.currentTime = d; }
        else { log('[ad] frozen at ' + t.toFixed(1) + 's of ' + Math.round(d) + 's, seeking 1s ahead'); video.currentTime = t + 1; }
        ad.movedAt = now;
      } else if (ad.stallStage === 1 && now - ad.movedAt > 2500) {
        ad.stallStage = 2;
        const vid = new URLSearchParams(location.search).get('v');
        if (location.pathname === '/watch' && vid && player.loadVideoById && ad.reloadedVid !== vid) {
          ad.reloadedVid = vid;
          log('[ad] still frozen at ' + t.toFixed(1) + 's, reloading video ' + vid);
          try { player.loadVideoById(vid); } catch (e) { log('[ad] loadVideoById failed', e); }
        } else {
          log('[ad] still frozen at ' + t.toFixed(1) + 's, no reload (already tried or not /watch)');
        }
      }
    }
    // Long ads: step through 25% / 50% / 75% / last second. Each step waits until the
    // previous one has actually played a little (so the player sees every progress
    // milestone; a single jump to the end could leave the real video stuck), but no longer.
    if (isFinite(d) && d > 3 && d < 900 && !video.seeking && video.readyState >= 2 &&
        video.currentTime > Math.max(ad.target, 0) + 0.1) {
      // v21: each jump costs ~0.5s (the decoder restarts), so short ads are faster played
      // straight through at 16x (15s ad: ~0.9s vs ~2.3s with 4 jumps). Jump only on long ads.
      const marks = d <= AD_STEP_MIN ? [] :
        [0.25, 0.5, 0.75].map(function (f) { return d * f + 0.2; }).concat([d - 1]);
      for (let i = 0; i < marks.length; i++) {
        if (video.currentTime < marks[i] - 0.3) {
          ad.target = marks[i];
          ad.seeks++;
          video.currentTime = marks[i];
          break;
        }
      }
    }
    document.querySelectorAll(SKIP_BUTTONS).forEach(function (b) { b.click(); });
  }

  // Run adTick soon after any video event, at most once per event-loop turn.
  let adTickQueued = false;
  function queueAdTick() {
    if (adTickQueued) return;
    adTickQueued = true;
    setTimeout(function () {
      adTickQueued = false;
      try { adTick(); } catch (e) { log('ad tick error', e); }
    }, 0);
  }
  ['loadstart', 'loadedmetadata', 'durationchange', 'canplay', 'playing', 'timeupdate',
   'seeked', 'ratechange', 'pause', 'ended'].forEach(function (type) {
    document.addEventListener(type, function (e) {
      if (e.target instanceof HTMLVideoElement) queueAdTick();
    }, true);
  });
  setInterval(queueAdTick, 100);  // fallback, and catches the ad-showing class appearing
  // Log how long the real video took to start after the ad, to see where the wait is.
  document.addEventListener('playing', function (e) {
    if (!ad.endedAt || ad.start || !(e.target instanceof HTMLVideoElement)) return;
    const p = e.target.closest('#movie_player');
    if (!p || p.classList.contains('ad-showing')) return;
    log('[ad] video playing ' + Math.round(performance.now() - ad.endedAt) + 'ms after ad ended');
    ad.endedAt = 0;
  }, true);

  // --- Watch-open timing: how long from opening a /watch page until the real video plays,
  // and whether ads were stripped from its player data or played (and were skipped).
  function onNavigate() {
    if (location.pathname !== '/watch') { watch.t = 0; watch.vid = ''; return; }
    const vid = new URLSearchParams(location.search).get('v') || '';
    if (vid === watch.vid) return;  // e.g. replaceState adding &ra=m
    watch.vid = vid; watch.t = performance.now(); watch.stripped = false; watch.hadAd = false; watch.slowLogged = false;
  }
  ['pushState', 'replaceState'].forEach(function (name) {
    const orig = history[name];
    history[name] = function () {
      const r = orig.apply(this, arguments);
      try { onNavigate(); } catch (e) { /* ignore */ }
      return r;
    };
  });
  window.addEventListener('popstate', function () { try { onNavigate(); } catch (e) { /* ignore */ } });
  try { onNavigate(); } catch (e) { /* ignore */ }
  document.addEventListener('playing', function (e) {
    if (!watch.t || !(e.target instanceof HTMLVideoElement)) return;
    const p = e.target.closest('#movie_player');
    if (!p) return;
    if (p.classList.contains('ad-showing')) { watch.hadAd = true; return; }
    log('[watch] video playing ' + Math.round(performance.now() - watch.t) + 'ms after opening ' + watch.vid +
      ' (player ads stripped: ' + (watch.stripped ? 'yes' : 'no') + ', ad played: ' + (watch.hadAd ? 'yes' : 'no') + ')');
    watch.t = 0;
    updateBadge();
  }, true);

  // --- Wait badge (v23): while a /watch video hasn't started yet, a small label on the
  // player says if that's because of an ad we removed or skipped (YouTube then holds the
  // video ~4-5s), so it can be told apart from a network/video problem. No label = no ad
  // was involved, so a long wait is something else. Past 8s it says so.
  const WAIT_SLOW_MS = 8000;
  let badgeEl = null, badgeText = '';
  function waitText() {
    if (!watch.t || location.pathname !== '/watch') return '';
    const reason = watch.hadAd ? 'Ad skipped' : watch.stripped ? 'Ad removed' : '';
    if (!reason) return '';
    const ms = performance.now() - watch.t;
    if (ms > 30000) return '';
    if (ms < WAIT_SLOW_MS) return reason + ' \u00b7 video starts in a few seconds';
    if (!watch.slowLogged) {
      watch.slowLogged = true;
      log('[watch] ' + watch.vid + ' still not playing after ' + WAIT_SLOW_MS + 'ms (' + reason.toLowerCase() + '): longer than the usual ad hold, likely network');
    }
    return reason + ' \u00b7 still loading, slower than usual';
  }
  function updateBadge() {
    try {
      const p = document.querySelector('#movie_player');
      const text = p ? waitText() : '';
      if (badgeEl && (badgeEl !== p || !text)) { badgeEl.removeAttribute('data-byt-wait'); badgeEl = null; badgeText = ''; }
      if (p && text && (badgeEl !== p || badgeText !== text)) {
        p.setAttribute('data-byt-wait', text); badgeEl = p; badgeText = text;
      }
    } catch (e) { /* ignore */ }
  }
  setInterval(updateBadge, 250);

  // --- Cosmetic: hide leftover ad containers
  const css = [
    'ytm-promoted-sparkles-web-renderer', 'ytm-promoted-video-renderer', 'ytm-companion-ad-renderer',
    'ytm-ad-slot-renderer', 'ad-slot-renderer', 'ytm-statement-banner-renderer',
    'ytm-mealbar-promo-renderer', 'ytm-in-feed-ad-layout-renderer', 'ytm-display-ad-renderer',
    'ytm-rich-item-renderer:has(ytm-ad-slot-renderer)', 'ytm-item-section-renderer:has(ytm-ad-slot-renderer)',
    '.ytp-ad-overlay-container', '.ytp-ad-overlay-slot', '#player-ads',
  ].join(',\n') + ' { display: none !important; }' +
    // Cover a playing ad while layer 3 fast-forwards it. Pointer-events off so the
    // player still works underneath.
    '\n#movie_player.ad-showing::after { content: "Skipping ad\u2026"; position: absolute;' +
    ' top: 0; left: 0; right: 0; bottom: 0; z-index: 2147483000; background: #000;' +
    ' color: #aaa; font: 14px -apple-system, sans-serif; display: flex;' +
    ' align-items: center; justify-content: center; pointer-events: none; }' +
    // Wait badge (see above).
    '\n#movie_player[data-byt-wait]:not(.ad-showing)::after { content: attr(data-byt-wait);' +
    ' position: absolute; left: 50%; bottom: 16px; transform: translateX(-50%);' +
    ' z-index: 2147483000; background: rgba(0,0,0,0.75); color: #fff;' +
    ' font: 13px -apple-system, sans-serif; padding: 6px 12px; border-radius: 14px;' +
    ' white-space: nowrap; pointer-events: none; }';
  const style = document.createElement('style');
  style.textContent = css;
  (document.head || document.documentElement).appendChild(style);

  log('loaded');
})();
