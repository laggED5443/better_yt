// quality.js: picks the video quality when a video starts (watch page or fullscreen):
// 1440p, 1080p or 720p, from the connection type and the measured download speed.
//
// Connection type: WKWebView has no navigator.connection, so the app reports it from
// NWPathMonitor through window.__bytNet({type, expensive, constrained}) (also preset as
// window.__BYT_NET). type is wifi / cellular / wired / other / none; expensive is true on
// cellular and on a Personal Hotspot; constrained means Low Data Mode.
//
// Speed: measured from YouTube's own video downloads (Resource Timing on googlevideo
// requests), kept per connection type in localStorage. Before there is a measurement,
// YouTube's own bandwidth estimate (localStorage yt-player-bandwidth) is used, then a
// per-type default.
//
// Shorts are left alone: switching quality on every swipe would add a rebuffer to each one.
(function () {
  'use strict';
  if (window.__bytQuality) return;
  window.__bytQuality = true;
  function log() {
    const args = Array.prototype.slice.call(arguments);
    args.unshift('[quality]');
    try { window.__bytLog.apply(null, args); } catch (e) { /* ignore */ }
  }

  // Mbps needed to pick each level. YouTube's bitrates are roughly 2.5 (720p), 5 (1080p) and
  // 10 (1440p) Mbps at 30 fps and ~1.5x that at 60 fps, so these leave about 2x headroom.
  const NEED_1440 = 25;
  const NEED_1080 = 10;
  const METERED_MAX = 'hd1080';      // cellular / hotspot: never above this (data use)
  const LOW_DATA = 'hd720';          // Low Data Mode
  const NO_SPEED = { wifi: 'hd1080', wired: 'hd1080', cellular: 'hd720', other: 'hd720' };
  const SPEED_MAX_AGE = 2 * 60 * 60 * 1000;   // older measurements are ignored
  const STORE_KEY = 'bytSpeed';
  // Highest first. 'auto' is not a level.
  const ORDER = ['highres', 'hd2880', 'hd2160', 'hd1440', 'hd1080', 'hd720', 'large', 'medium', 'small', 'tiny'];
  const LABEL = { hd2160: '2160p', hd1440: '1440p', hd1080: '1080p', hd720: '720p', large: '480p', medium: '360p', small: '240p', tiny: '144p' };
  function label(q) { return LABEL[q] || q; }

  // ---- Connection type, from the app
  let net = window.__BYT_NET || null;
  window.__bytNet = function (info) {
    const before = net ? net.type : '?';
    net = info || null;
    log('network: ' + describeNet() + (before !== (net && net.type) ? ' (was ' + before + ')' : ''));
  };
  function netType() { return (net && net.type) || 'unknown'; }
  function describeNet() {
    if (!net) return 'unknown (app did not report it)';
    return net.type + (net.expensive ? ', metered' : '') + (net.constrained ? ', Low Data Mode' : '');
  }

  // ---- Speed
  function loadStore() {
    try { return JSON.parse(localStorage.getItem(STORE_KEY) || '{}') || {}; } catch (e) { return {}; }
  }
  const store = loadStore();   // { wifi: { mbps, at, n }, cellular: {...} }

  // Each sample is bytes over the whole request (latency included), so it errs low.
  // Small responses are mostly latency, so only big ones count.
  const MIN_BYTES = 256 * 1024;
  let sampleCount = 0, sizesHidden = 0;
  function addSample(mbps) {
    const t = netType();
    if (t === 'unknown' || t === 'none') return;
    const prev = store[t];
    const fresh = prev && Date.now() - prev.at < SPEED_MAX_AGE;
    // Moving average, weighted toward recent samples.
    const m = fresh ? prev.mbps * 0.7 + mbps * 0.3 : mbps;
    store[t] = { mbps: Math.round(m * 10) / 10, at: Date.now(), n: fresh ? (prev.n || 0) + 1 : 1 };
    sampleCount++;
    if (sampleCount <= 3 || sampleCount % 20 === 0) {
      log('speed sample ' + mbps.toFixed(1) + ' Mbps on ' + t + ' -> estimate ' + store[t].mbps + ' Mbps');
    }
    try { localStorage.setItem(STORE_KEY, JSON.stringify(store)); } catch (e) { /* ignore */ }
  }
  function onEntry(e) {
    if (!/googlevideo\.com\/videoplayback/.test(e.name)) return;
    const bytes = e.encodedBodySize || e.transferSize || 0;
    if (!bytes) {
      // Cross-origin sizes are hidden unless the server allows it.
      if (++sizesHidden === 5) log('googlevideo response sizes are hidden; using YouTube\'s estimate instead');
      return;
    }
    if (bytes < MIN_BYTES) return;
    const ms = e.responseEnd - (e.requestStart || e.startTime);
    if (!(ms > 20)) return;
    addSample(bytes * 8 / 1000 / ms);   // bits per ms / 1000 = Mbps
  }
  try {
    new PerformanceObserver(function (list) {
      try { list.getEntries().forEach(onEntry); } catch (e) { /* ignore */ }
    }).observe({ type: 'resource', buffered: true });
  } catch (e) { log('PerformanceObserver unavailable', e); }

  // YouTube keeps its own estimate: {"data":"{\"byterate\":...}","creation":ms,...}
  function youtubeEstimate() {
    try {
      const outer = JSON.parse(localStorage.getItem('yt-player-bandwidth') || 'null');
      if (!outer || !outer.data) return null;
      if (outer.creation && Date.now() - outer.creation > SPEED_MAX_AGE) return null;
      const inner = typeof outer.data === 'string' ? JSON.parse(outer.data) : outer.data;
      const rate = inner && inner.byterate;
      return rate > 0 ? Math.round(rate * 8 / 1e5) / 10 : null;
    } catch (e) { return null; }
  }

  // ---- Choice
  function speedNow() {
    const s = store[netType()];
    if (s && Date.now() - s.at < SPEED_MAX_AGE && s.n >= 2) return { mbps: s.mbps, from: 'measured' };
    const yt = youtubeEstimate();
    if (yt) return { mbps: yt, from: 'YouTube estimate' };
    return null;
  }
  function wanted() {
    const t = netType();
    if (net && net.constrained) return { q: LOW_DATA, why: 'Low Data Mode' };
    const speed = speedNow();
    let q, why;
    if (speed) {
      q = speed.mbps >= NEED_1440 ? 'hd1440' : speed.mbps >= NEED_1080 ? 'hd1080' : 'hd720';
      why = speed.mbps + ' Mbps (' + speed.from + ')';
    } else {
      q = NO_SPEED[t] || 'hd720';
      why = 'no speed yet';
    }
    if ((net && net.expensive) || t === 'cellular') {
      if (ORDER.indexOf(q) < ORDER.indexOf(METERED_MAX)) { q = METERED_MAX; why += ', capped on metered'; }
    }
    return { q: q, why: describeNet() + ', ' + why };
  }
  // The highest available level not above the target.
  function pick(target, available) {
    const ti = ORDER.indexOf(target);
    if (ti < 0) return null;
    for (let i = ti; i < ORDER.length; i++) {
      if (available.indexOf(ORDER[i]) >= 0) return ORDER[i];
    }
    return null;
  }

  // ---- Applying it when a video starts
  function eligible() {
    if (/^\/shorts/.test(location.pathname)) return false;
    return location.pathname === '/watch' || document.documentElement.classList.contains('byt-fs-active');
  }
  function videoId(player) {
    try { const d = player.getVideoData && player.getVideoData(); return (d && d.video_id) || ''; }
    catch (e) { return ''; }
  }
  const done = new WeakMap();   // player -> video id already handled
  const guard = { player: null, video: null, q: '', at: 0, stalls: 0, seekAt: 0 };

  function tryApply(player) {
    if (!player || !eligible() || player.classList.contains('ad-showing')) return;
    if (typeof player.getAvailableQualityLevels !== 'function') return;
    const vid = videoId(player);
    if (!vid || done.get(player) === vid) return;
    let levels = [];
    try { levels = player.getAvailableQualityLevels() || []; } catch (e) { return; }
    levels = levels.filter(function (l) { return l !== 'auto'; });
    if (!levels.length) return;   // not known yet; a later event retries
    done.set(player, vid);
    const w = wanted();
    const q = pick(w.q, levels);
    if (!q) { log(vid + ': nothing at or below ' + label(w.q) + ' in ' + levels.join(',')); return; }
    setQuality(player, q);
    log(vid + ': ' + label(q) + ' (wanted ' + label(w.q) + ': ' + w.why + '; offered ' + levels.map(label).join(',') + ')');
    guard.player = player; guard.video = player.querySelector('video'); guard.q = q;
    guard.at = performance.now(); guard.stalls = 0;
    setTimeout(function () {
      try {
        const now = player.getPlaybackQuality && player.getPlaybackQuality();
        if (now && now !== q && videoId(player) === vid) log(vid + ': player is on ' + label(now) + ', not ' + label(q));
      } catch (e) { /* ignore */ }
    }, 4000);
  }
  function setQuality(player, q) {
    try { if (player.setPlaybackQualityRange) player.setPlaybackQualityRange(q, q); } catch (e) { log('setPlaybackQualityRange failed', e); }
    try { if (player.setPlaybackQuality) player.setPlaybackQuality(q); } catch (e) { log('setPlaybackQuality failed', e); }
  }

  function onVideoEvent(e) {
    const v = e.target;
    if (!(v instanceof HTMLVideoElement)) return;
    const player = v.closest('.html5-video-player');
    try { tryApply(player); } catch (err) { log('apply failed', err); }
  }
  ['loadedmetadata', 'canplay', 'playing'].forEach(function (type) {
    document.addEventListener(type, onVideoEvent, true);
  });
  // The player can know its levels a moment after the media events; catch that too.
  setInterval(function () {
    if (!eligible()) return;
    try { tryApply(document.querySelector('#movie_player')); } catch (e) { /* ignore */ }
  }, 500);

  // ---- Stall guard: the quality is locked, so if the network can't keep up the player
  // won't step down by itself. Two rebuffers (not seeks) within a minute of starting ->
  // one level lower, unless the user changed the quality in the meantime.
  document.addEventListener('seeking', function (e) {
    if (e.target === guard.video) guard.seekAt = performance.now();
  }, true);
  document.addEventListener('waiting', function (e) {
    const v = e.target;
    if (v !== guard.video || !guard.player) return;
    const now = performance.now();
    if (v.seeking || now - guard.seekAt < 1500 || now - guard.at > 60000) return;
    if (guard.player.classList.contains('ad-showing')) return;
    if (++guard.stalls < 2) return;
    let cur = '';
    try { cur = guard.player.getPlaybackQuality(); } catch (err) { return; }
    if (cur !== guard.q) return;   // the user picked something else
    let levels = [];
    try { levels = guard.player.getAvailableQualityLevels() || []; } catch (err) { return; }
    const lower = pick(ORDER[ORDER.indexOf(cur) + 1], levels);
    if (!lower) return;
    log('rebuffered ' + guard.stalls + 'x at ' + label(cur) + ', stepping down to ' + label(lower));
    setQuality(guard.player, lower);
    guard.q = lower; guard.stalls = 0; guard.at = now;
  }, true);

  log('loaded, network: ' + describeNet());
})();
