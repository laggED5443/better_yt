// adblock.js: layers 2 and 3 of ad blocking. Layer 1 (network blocking) is
// App/ContentRules.json.
//
// Layer 2: strip ad data out of YouTube's own JSON before the player or feed reads it.
// Layer 3: if an ad still starts playing, jump to its end and press "Skip".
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

  // --- Layer 3: if an ad plays anyway, mute it, jump to its end and press Skip.
  const SKIP_BUTTONS = '.ytp-ad-skip-button, .ytp-ad-skip-button-modern, .ytp-skip-ad-button, .ytp-ad-skip-button-container button';
  let adStart = 0, mutedByUs = null;
  setInterval(function () {
    const player = document.querySelector('#movie_player.ad-showing, .html5-video-player.ad-showing');
    if (!player) {
      if (adStart) {
        log('ad gone after', Math.round(performance.now() - adStart) + 'ms');
        adStart = 0;
        if (mutedByUs) { mutedByUs.muted = false; }
        mutedByUs = null;
      }
      return;
    }
    const video = player.querySelector('video');
    if (!adStart) { adStart = performance.now(); log('ad showing -> skipping (layer 3)'); }
    if (video && !video.muted) { video.muted = true; mutedByUs = video; }
    if (video && isFinite(video.duration) && video.duration > 0 && video.currentTime < video.duration - 0.2) {
      video.currentTime = video.duration - 0.1;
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
