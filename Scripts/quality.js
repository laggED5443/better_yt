// quality.js: picks the video quality when a video starts (watch page or fullscreen):
// 1440p, 1080p or 720p, from the connection type and its download speed.
//
// Connection type: WKWebView has no navigator.connection, so the app reports it from
// NWPathMonitor through window.__bytNet({type, expensive, constrained}) (also preset as
// window.__BYT_NET). type is wifi / cellular / wired / other / none; expensive is true on
// cellular and on a Personal Hotspot; constrained means Low Data Mode.
//
// Speed: YouTube's player keeps its own bandwidth estimate (localStorage yt-player-bandwidth),
// but one for all connections. We file each new value under the connection it was measured on
// (localStorage bytSpeed), so a Wi-Fi speed is never used on cellular. (Measuring it ourselves
// from Resource Timing doesn't work: WebKit hides googlevideo's response sizes.) With no
// speed for the current connection yet, a per-type default is used.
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
  const SPEED_MAX_AGE = 2 * 60 * 60 * 1000;   // older speeds are ignored
  const STORE_KEY = 'bytSpeed';
  const SINCE_KEY = 'bytNetSince';
  // Highest first. 'auto' is not a level.
  const ORDER = ['highres', 'hd2880', 'hd2160', 'hd1440', 'hd1080', 'hd720', 'large', 'medium', 'small', 'tiny'];
  const LABEL = { hd2160: '2160p', hd1440: '1440p', hd1080: '1080p', hd720: '720p', large: '480p', medium: '360p', small: '240p', tiny: '144p' };
  function label(q) { return LABEL[q] || q; }

  function loadJSON(key) {
    try { return JSON.parse(localStorage.getItem(key) || 'null'); } catch (e) { return null; }
  }
  function saveJSON(key, v) {
    try { localStorage.setItem(key, JSON.stringify(v)); } catch (e) { /* ignore */ }
  }
  const store = loadJSON(STORE_KEY) || {};   // { wifi: { mbps, at }, cellular: {...} }
  // Which connection we're on and since when, kept across launches: YouTube's estimate
  // counts for this connection only if it was written after we got on it.
  let since = loadJSON(SINCE_KEY) || { type: '', at: 0 };
  let lastRaw = null, harvested = 0;   // see harvest()

  // ---- Connection type, from the app
  let net = null;
  function netType() { return (net && net.type) || 'unknown'; }
  function describeNet() {
    if (!net) return 'unknown (app did not report it)';
    return net.type + (net.expensive ? ', metered' : '') + (net.constrained ? ', Low Data Mode' : '');
  }
  function setNet(info) {
    harvest();   // anything YouTube measured belongs to the connection we're leaving
    const before = net ? net.type : '?';
    net = info || null;
    const t = netType();
    if (t !== since.type) {
      since = { type: t, at: Date.now() };
      saveJSON(SINCE_KEY, since);
    }
    return before;
  }
  window.__bytNet = function (info) {
    const before = setNet(info);
    log('network: ' + describeNet() + (before !== netType() ? ' (was ' + before + ')' : ''));
  };
  setNet(window.__BYT_NET);

  // ---- Speed
  // YouTube's estimate: {"data":"{\"byterate\":...}","creation":ms,...} (byterate in bytes/s).
  function readYouTube() {
    try {
      const raw = localStorage.getItem('yt-player-bandwidth');
      if (!raw) return null;
      const outer = JSON.parse(raw);
      const inner = typeof outer.data === 'string' ? JSON.parse(outer.data) : outer.data;
      const rate = inner && inner.byterate;
      if (!(rate > 0)) return null;
      return { raw: raw, mbps: Math.round(rate * 8 / 1e5) / 10, at: outer.creation || 0 };
    } catch (e) { return null; }
  }
  // File YouTube's estimate under the current connection if it's new: changed while this
  // page watched, or written after we got on this connection.
  function harvest() {
    const t = netType();
    const yt = readYouTube();
    if (!yt) return;
    const changed = lastRaw !== null && yt.raw !== lastRaw;
    lastRaw = yt.raw;
    if (t === 'unknown' || t === 'none') return;
    if (!changed && !(yt.at && yt.at > since.at)) return;
    const prev = store[t];
    if (prev && prev.mbps === yt.mbps && prev.at >= (yt.at || 0)) return;
    store[t] = { mbps: yt.mbps, at: changed ? Date.now() : yt.at };
    saveJSON(STORE_KEY, store);
    if (++harvested <= 5 || harvested % 20 === 0) log('speed on ' + t + ': ' + yt.mbps + ' Mbps (YouTube estimate)');
  }
  setInterval(harvest, 5000);

  // ---- Choice
  function speedNow() {
    harvest();
    const s = store[netType()];
    if (s && Date.now() - s.at < SPEED_MAX_AGE) {
      return { mbps: s.mbps, from: Math.round((Date.now() - s.at) / 60000) + ' min old' };
    }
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
      why = 'no speed for ' + t + ' yet';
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
    check = { player: player, vid: vid, q: q, step: '' };
  }

  // Did the player take it? Checked 3 s after the video really plays (a video that had ads
  // is held ~5 s first; until then the player reports 'unknown').
  // - 'unknown': set it again.
  // - a lower level: the player was already playing when we asked (a video that starts at
  //   once, e.g. carried on from Home's preview). It then records our choice (the quality
  //   menu shows it ticked) but keeps playing the old level, so seek in place, which makes
  //   it fetch again at the chosen level. Checked once more after that.
  let check = null;
  function onPlaying(player) {
    const c = check;
    if (!c || c.player !== player || player.classList.contains('ad-showing')) return;
    check = null;
    guard.at = performance.now();   // the stall guard's minute starts with playback
    setTimeout(function () {
      try {
        if (videoId(player) !== c.vid) return;
        const now = player.getPlaybackQuality ? player.getPlaybackQuality() : '';
        if (now === c.q) {
          log(c.vid + ': playing at ' + label(now) + (c.step ? ' after ' + c.step : '') + ' (' + describe(player) + ')');
          return;
        }
        if (guard.q !== c.q) return;   // stepped down meanwhile
        const known = now && now !== 'unknown';
        let next = '';
        if (!known && c.step !== 'setting it again') next = 'setting it again';
        else if (known && c.step !== 'a seek in place') next = 'a seek in place';
        log(c.vid + ': player is on ' + label(now || '?') + ', not ' + label(c.q) + ' (' + describe(player) + ')' +
          (next ? ', trying ' + next : ', giving up'));
        if (!next) return;
        setQuality(player, c.q);
        if (next === 'a seek in place') {
          const t = player.getCurrentTime ? player.getCurrentTime() : 0;
          if (player.seekTo) player.seekTo(t, true);
        }
        c.step = next;
        check = c;
        onPlaying(player);
      } catch (e) { log('check failed', e); }
    }, 3000);
  }
  let ourCall = false;
  function setQuality(player, q) {
    watchPlayer(player);
    ourCall = true;
    try { if (player.setPlaybackQualityRange) player.setPlaybackQualityRange(q, q); } catch (e) { log('setPlaybackQualityRange failed', e); }
    try { if (player.setPlaybackQuality) player.setPlaybackQuality(q); } catch (e) { log('setPlaybackQuality failed', e); }
    ourCall = false;
  }

  // ---- Diagnostics. The player can report the chosen quality (the menu's checkmark) while
  // playing a lower one (the menu's summary line), so log what the <video> really decodes,
  // against the player's size on screen and fullscreen, plus quality calls that aren't ours
  // (the quality menu, if it goes through the public API).
  function describe(player) {
    const v = player.querySelector('video');
    const r = player.getBoundingClientRect();
    const dpr = window.devicePixelRatio || 1;
    let q = '?';
    try { q = label(player.getPlaybackQuality()); } catch (e) { /* ignore */ }
    return 'player says ' + q + ', decoding ' + (v ? v.videoWidth + 'x' + v.videoHeight : '?') +
      ', box ' + Math.round(r.width * dpr) + 'x' + Math.round(r.height * dpr) + ' px, ' +
      (document.documentElement.classList.contains('byt-fs-active') ? 'fullscreen' : 'inline');
  }
  const wrapped = new WeakSet();
  function watchPlayer(player) {
    if (wrapped.has(player)) return;
    wrapped.add(player);
    ['setPlaybackQualityRange', 'setPlaybackQuality'].forEach(function (name) {
      const orig = player[name];
      if (typeof orig !== 'function') return;
      player[name] = function () {
        if (!ourCall) {
          try { log('YouTube called ' + name + '(' + Array.prototype.slice.call(arguments, 0, 2).join(', ') + ')'); } catch (e) { /* ignore */ }
        }
        return orig.apply(this, arguments);
      };
    });
  }
  // The decoded size changes when the player switches formats.
  let lastDims = '';
  document.addEventListener('resize', function (e) {
    const v = e.target;
    const p = guard.player;
    if (!(v instanceof HTMLVideoElement) || !p || v.closest('.html5-video-player') !== p || !v.videoWidth) return;
    const dims = v.videoWidth + 'x' + v.videoHeight;
    if (dims === lastDims) return;
    lastDims = dims;
    log(videoId(p) + ': format switch (' + describe(p) + ')');
  }, true);
  // Entering or leaving fullscreen: did the quality follow the bigger player?
  let lastFs = false;
  setInterval(function () {
    const fs = document.documentElement.classList.contains('byt-fs-active');
    if (fs === lastFs) return;
    lastFs = fs;
    const p = guard.player;
    if (!p || !eligible()) return;
    setTimeout(function () {
      try {
        const vid = videoId(p);
        if (!vid || lastFs !== fs || !eligible()) return;   // already back, or left the video
        log(vid + ': ' + (fs ? 'in' : 'out of') + ' fullscreen for 5 s (' + describe(p) + ')');
      } catch (e) { /* ignore */ }
    }, 5000);
  }, 500);

  function onVideoEvent(e) {
    const v = e.target;
    if (!(v instanceof HTMLVideoElement)) return;
    const player = v.closest('.html5-video-player');
    try { tryApply(player); } catch (err) { log('apply failed', err); }
    if (e.type === 'playing' && player) onPlaying(player);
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
  // won't step down by itself. Two rebuffers of 1 s or more within a minute of starting ->
  // one level lower, not below FLOOR, unless the user changed the quality meanwhile.
  // Waits in the first 3 s and after seeks don't count: those are startup and seek loading.
  const FLOOR = 'hd720';
  document.addEventListener('seeking', function (e) {
    if (e.target === guard.video) guard.seekAt = performance.now();
  }, true);
  let waitingAt = 0;
  document.addEventListener('waiting', function (e) {
    const v = e.target;
    if (v !== guard.video || !guard.player) return;
    const now = performance.now();
    if (v.seeking || now - guard.seekAt < 1500 || now - guard.at < 3000 || now - guard.at > 60000) return;
    if (guard.player.classList.contains('ad-showing')) return;
    waitingAt = now;
  }, true);
  document.addEventListener('playing', function (e) {
    if (e.target !== guard.video || !waitingAt) return;
    const stalled = performance.now() - waitingAt;
    waitingAt = 0;
    if (stalled < 1000) return;
    if (++guard.stalls < 2) return;
    let cur = '';
    try { cur = guard.player.getPlaybackQuality(); } catch (err) { return; }
    if (cur !== guard.q) return;   // the user picked something else
    if (ORDER.indexOf(cur) >= ORDER.indexOf(FLOOR)) return;
    let levels = [];
    try { levels = guard.player.getAvailableQualityLevels() || []; } catch (err) { return; }
    const lower = pick(ORDER[ORDER.indexOf(cur) + 1], levels);
    if (!lower) return;
    log('rebuffered ' + guard.stalls + 'x (last ' + Math.round(stalled) + ' ms) at ' + label(cur) + ', stepping down to ' + label(lower));
    setQuality(guard.player, lower);
    guard.q = lower; guard.stalls = 0; guard.at = performance.now();
  }, true);

  log('loaded, network: ' + describeNet());
})();
