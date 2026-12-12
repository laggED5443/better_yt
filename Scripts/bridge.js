// bridge.js: forwards console output and errors to the app's debug overlay
// (three-finger tap). Loaded first. Other scripts log with window.__bytLog(...).
(function () {
  'use strict';
  if (window.__bytBridge) return;
  window.__bytBridge = true;

  const handler = window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.byt;
  function send(obj) {
    try { if (handler) handler.postMessage(obj); } catch (e) { /* ignore */ }
  }
  window.__bytSend = send;

  // Cheap formatting: YouTube sometimes logs huge objects, and stringifying them whole
  // on every call costs real time on the phone. Objects get a shallow one-line summary.
  function short(a) {
    if (a instanceof Error) return String(a.stack || a.message).slice(0, 800);
    if (a && typeof a === 'object') {
      try {
        const keys = Object.keys(a);
        const name = (a.constructor && a.constructor.name) || 'Object';
        return name + '{' + keys.slice(0, 8).join(',') + (keys.length > 8 ? ',…' : '') + '}';
      } catch (e) { return '[object]'; }
    }
    return String(a).slice(0, 500);
  }
  function fmt(args) {
    return Array.prototype.map.call(args, short).join(' ');
  }

  window.__bytLog = function () {
    // our own logs may pass small objects on purpose: stringify those, bounded
    send({ type: 'log', level: 'byt', msg: Array.prototype.map.call(arguments, function (a) {
      if (a && typeof a === 'object' && !(a instanceof Error)) {
        try { return JSON.stringify(a).slice(0, 500); } catch (e) { return short(a); }
      }
      return short(a);
    }).join(' ') });
  };

  // YouTube's own console output: at most 20 messages per second go to the app.
  let windowStart = 0, sentInWindow = 0, dropped = 0;
  ['log', 'info', 'warn', 'error'].forEach(function (level) {
    const orig = console[level];
    console[level] = function () {
      const now = Date.now();
      if (now - windowStart > 1000) {
        if (dropped) send({ type: 'log', level: 'byt', msg: '[bridge] dropped ' + dropped + ' console messages' });
        windowStart = now; sentInWindow = 0; dropped = 0;
      }
      if (sentInWindow < 20) { sentInWindow++; send({ type: 'log', level: level, msg: fmt(arguments) }); }
      else dropped++;
      return orig.apply(this, arguments);
    };
  });

  window.addEventListener('error', function (e) {
    send({ type: 'log', level: 'error', msg: (e.message || 'error') + ' @ ' + (e.filename || '?') + ':' + (e.lineno || '?') });
  });
  window.addEventListener('unhandledrejection', function (e) {
    send({ type: 'log', level: 'error', msg: 'unhandled rejection: ' + fmt([e.reason]) });
  });

  // ---- Load-time diagnostics (temporary): why do videos and "back" sometimes take 15s?
  // Times are ms since the last page change (pushState / popstate / page load).
  try {
    let navT = performance.now(), navTo = location.pathname + location.search;
    const since = function () { return Math.round(performance.now() - navT) + 'ms'; };
    const perf = function () {
      window.__bytLog('[perf] ' + since() + ' ' + Array.prototype.join.call(arguments, ' '));
    };
    const pageChanged = function (how) {
      const to = location.pathname + location.search;
      if (to === navTo) return;
      navT = performance.now(); navTo = to;
      perf(how + ' -> ' + to.slice(0, 80));
    };
    ['pushState', 'replaceState'].forEach(function (name) {
      const orig = history[name];
      history[name] = function () {
        const r = orig.apply(this, arguments);
        try { pageChanged(name); } catch (e) { /* ignore */ }
        return r;
      };
    });
    window.addEventListener('popstate', function () { pageChanged('popstate'); });
    window.addEventListener('pageshow', function (e) { perf('pageshow persisted=' + e.persisted); });
    document.addEventListener('DOMContentLoaded', function () { perf('DOMContentLoaded'); });

    // Video milestones (capture phase: media events don't bubble).
    const seen = {};
    ['loadstart', 'loadedmetadata', 'canplay', 'playing', 'waiting', 'stalled', 'error', 'emptied'].forEach(function (type) {
      document.addEventListener(type, function (e) {
        const v = e.target;
        if (!(v instanceof HTMLMediaElement)) return;
        const key = type + '|' + navTo;
        if ((type === 'waiting' || type === 'stalled') && seen[key] && performance.now() - seen[key] < 2000) return;
        seen[key] = performance.now();
        const player = v.closest('.html5-video-player');
        perf('video ' + type + ' ready=' + v.readyState + ' t=' + v.currentTime.toFixed(1) +
          (player && player.classList.contains('ad-showing') ? ' AD-SHOWING' : '') +
          (type === 'error' && v.error ? ' code=' + v.error.code : ''));
      }, true);
    });

    // Network requests. In the first 6s after opening a /watch page every request is logged
    // (images skipped), to see what the player waits on. Otherwise: youtubei API calls
    // (e.g. browse = feed fetched again) and anything slower than 1.5s.
    if (window.PerformanceObserver) {
      new PerformanceObserver(function (list) {
        list.getEntries().forEach(function (en) {
          let host = '', path = en.name;
          try { const p = new URL(en.name); host = p.host; path = p.pathname; } catch (e) { /* keep */ }
          const start = Math.round(en.startTime - navT);
          const watchWindow = navTo.indexOf('/watch') === 0 && start >= -500 && start < 6000;
          const api = path.indexOf('/youtubei/') === 0;
          const image = en.initiatorType === 'img' || /ytimg|ggpht/.test(host);
          // (all-requests logging in the watch window is off now; flip to re-enable)
          const ALL_IN_WATCH_WINDOW = false;
          if (/\/youtubei\/v1\/(log_event|att\/|guide)/.test(path)) return;
          if (!(api || en.duration >= 1500 || (ALL_IN_WATCH_WINDOW && watchWindow && !image))) return;
          perf('req +' + start + 'ms took ' + Math.round(en.duration) + 'ms ' +
            (/googlevideo/.test(host) ? 'googlevideo' : host) + path.slice(0, 70));
        });
      }).observe({ type: 'resource', buffered: false });
    }

    // Did going back to Home keep the same feed? Compare the first videos before/after.
    const feedIds = function () {
      const ids = [];
      const links = document.querySelectorAll('a[href*="/watch?v="]');
      for (let i = 0; i < links.length && ids.length < 3; i++) {
        if (!links[i].getClientRects().length) continue; // hidden (e.g. the old watch page)
        const m = /[?&]v=([\w-]+)/.exec(links[i].getAttribute('href'));
        if (m && ids.indexOf(m[1]) < 0) ids.push(m[1]);
      }
      return ids.join(',');
    };
    let homeFeed = '';
    const isHome = function () { return location.pathname === '/'; };
    let wasHome = isHome();
    const checkHome = function () {
      const nowHome = isHome();
      if (!wasHome && nowHome && homeFeed) {
        const before = homeFeed;
        setTimeout(function () {
          const after = feedIds();
          perf('home feed ' + (after === before ? 'KEPT' : 'RELOADED') + ' before=' + before + ' after=' + after);
        }, 2000);
      }
      wasHome = nowHome;
    };
    ['pushState', 'replaceState'].forEach(function (name) {
      const orig = history[name];
      history[name] = function () {
        const r = orig.apply(this, arguments);
        try { checkHome(); } catch (e) { /* ignore */ }
        return r;
      };
    });
    window.addEventListener('popstate', checkHome);
    // snapshot the feed whenever you touch Home (i.e. right before tapping a video)
    document.addEventListener('touchstart', function () {
      if (isHome()) { try { homeFeed = feedIds() || homeFeed; } catch (e) { /* ignore */ } }
    }, { passive: true, capture: true });

    // Shorts flash (v30, temporary): opening or swiping to a Short shows its first frame,
    // flashes black, then the frame again before it plays. For 3s after a Short opens, sample
    // every animation frame what's stacked at the screen center and the state of the video
    // there, and log each change, to see which layer goes black and why.
    let shortsRun = null;
    const shortDesc = function (el) {
      if (!el || !el.tagName) return '-';
      let s = el.tagName.toLowerCase();
      if (el.id) s += '#' + el.id;
      const cls = typeof el.className === 'string' ? el.className.trim().split(/\s+/).slice(0, 2).join('.') : '';
      if (cls) s += '.' + cls;
      return s.slice(0, 50);
    };
    const shortsState = function () {
      const cx = window.innerWidth / 2, cy = window.innerHeight / 2;
      const stack = document.elementsFromPoint ? document.elementsFromPoint(cx, cy) : [];
      let v = null;
      for (let i = 0; i < stack.length; i++) {
        if (stack[i] instanceof HTMLVideoElement) { v = stack[i]; break; }
        const inner = stack[i].querySelector && stack[i].querySelector('video');
        if (inner && inner.getClientRects().length) { const r = inner.getBoundingClientRect(); if (r.top <= cy && r.bottom >= cy) { v = inner; break; } }
      }
      const top = stack.slice(0, 3).map(shortDesc).join(' > ');
      if (!v) return 'top=' + top + ' | no video';
      const cs = getComputedStyle(v);
      const player = v.closest('.html5-video-player');
      const src = v.currentSrc || v.src || '';
      return 'top=' + top + ' | video ' + (Array.prototype.indexOf.call(document.querySelectorAll('video'), v)) +
        ' rs=' + v.readyState + (v.currentTime > 0 ? ' t>0' : ' t=0') + (v.paused ? ' paused' : ' playing') +
        (v.seeking ? ' seeking' : '') + ' src=' + (src ? src.slice(-6) : 'none') +
        ' op=' + cs.opacity + ' vis=' + cs.visibility + ' disp=' + cs.display +
        (player && player.classList.contains('ad-showing') ? ' AD-SHOWING' : '') +
        (player && player.classList.contains('unstarted-mode') ? ' unstarted' : '');
    };
    const watchShort = function (why) {
      if (location.pathname.indexOf('/shorts') !== 0) return;
      const run = { t: performance.now(), last: '', lines: 0 };
      shortsRun = run;
      window.__bytLog('[shortsflash] start (' + why + ') ' + location.pathname.slice(0, 30));
      const step = function () {
        if (shortsRun !== run) return;
        const ms = performance.now() - run.t;
        if (ms > 3000 || run.lines >= 40) { window.__bytLog('[shortsflash] end'); return; }
        try {
          const s = shortsState();
          if (s !== run.last) { run.last = s; run.lines++; window.__bytLog('[shortsflash] +' + Math.round(ms) + 'ms ' + s); }
        } catch (e) { window.__bytLog('[shortsflash] error', e); run.lines = 99; }
        requestAnimationFrame(step);
      };
      requestAnimationFrame(step);
    };
    ['pushState', 'replaceState'].forEach(function (name) {
      const orig = history[name];
      history[name] = function () {
        const before = location.pathname;
        const r = orig.apply(this, arguments);
        try { if (location.pathname !== before) watchShort(name); } catch (e) { /* ignore */ }
        return r;
      };
    });
    window.addEventListener('popstate', function () { watchShort('popstate'); });
    document.addEventListener('DOMContentLoaded', function () { watchShort('page load'); });
    // Video events on Shorts that the milestone log above leaves out.
    ['seeking', 'seeked', 'pause', 'play', 'resize'].forEach(function (type) {
      document.addEventListener(type, function (e) {
        if (!(e.target instanceof HTMLVideoElement) || location.pathname.indexOf('/shorts') !== 0) return;
        perf('video ' + type + ' ready=' + e.target.readyState + ' t=' + e.target.currentTime.toFixed(2) +
          ' idx=' + Array.prototype.indexOf.call(document.querySelectorAll('video'), e.target));
      }, true);
    });

    // Main thread stalls: a 200ms timer that fires much later means JS was busy.
    let last = performance.now();
    setInterval(function () {
      const now = performance.now();
      const late = now - last - 200;
      last = now;
      if (late > 400 && !document.hidden) perf('main thread blocked ~' + Math.round(late) + 'ms');
    }, 200);
  } catch (e) { window.__bytLog('[perf] setup failed', e); }

  // Theme: m.youtube follows prefers-color-scheme when its Appearance setting is "Use device theme",
  // but only at page load, and the server renders the theme stored in the PREF cookie (f6 flag
  // 0x40000000 = dark), which the page updates only after it loads. So a plain reload after a
  // dark -> light switch came back dark. On a switch: fix the cookie, then reload, waiting only
  // while a watch page / Short is playing or we're in fullscreen. The colors can't be switched
  // live (toggling the page's darker-dark-theme attribute doesn't restyle it).
  try {
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    const DARK = 0x40000000;
    window.__bytLog('[theme] system prefers', mq.matches ? 'dark' : 'light');

    // Make the PREF cookie's dark flag match the system. Returns true if it changed.
    const fixCookie = function () {
      const m = /(?:^|; )PREF=([^;]*)/.exec(document.cookie);
      if (!m) return false;
      const parts = m[1].split('&');
      let idx = -1;
      for (let i = 0; i < parts.length; i++) if (parts[i].indexOf('f6=') === 0) idx = i;
      let n = idx >= 0 ? parseInt(parts[idx].slice(3), 16) || 0 : 0;
      const want = mq.matches;
      if (((n & DARK) !== 0) === want) return false;
      n = (want ? (n | DARK) : (n & ~DARK)) >>> 0;
      if (idx >= 0) parts.splice(idx, 1);
      if (n) {
        if (idx >= 0) parts.splice(idx, 0, 'f6=' + n.toString(16)); else parts.push('f6=' + n.toString(16));
      }
      document.cookie = 'PREF=' + parts.join('&') + '; domain=.youtube.com; path=/; max-age=34560000; secure';
      window.__bytLog('[theme] PREF cookie set to', want ? 'dark' : 'light');
      return true;
    };

    const parseDark = function (color) {
      const m = /rgba?\(([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:[,\s/]+([\d.]+))?/.exec(color || '');
      if (!m || (m[4] !== undefined && parseFloat(m[4]) === 0)) return null; // transparent / unknown
      return (0.299 * m[1] + 0.587 * m[2] + 0.114 * m[3]) < 128;
    };
    // The page's actual theme, from the <html> background (m.youtube paints it).
    const pageDark = function () {
      const els = [document.documentElement, document.body];
      for (let i = 0; i < els.length; i++) {
        if (!els[i]) continue;
        const d = parseDark(getComputedStyle(els[i]).backgroundColor);
        if (d !== null) return d;
      }
      return null;
    };
    const mismatch = function () { const d = pageDark(); return d !== null && d !== mq.matches; };

    // Only a real video (watch page, Shorts, fullscreen) is worth waiting for; Home's muted
    // preview is not.
    const busy = function () {
      if (document.documentElement.classList.contains('byt-fs-active')) return true;
      if (!/^\/(watch|shorts)/.test(location.pathname)) return false;
      const v = document.querySelector('video');
      return !!(v && !v.paused && !v.ended);
    };
    let timer = 0;
    const reloadWhenIdle = function () {
      if (!mismatch()) { clearInterval(timer); timer = 0; return; }
      if (document.hidden || busy()) {
        if (!timer) {
          window.__bytLog('[theme] reload waits until the video stops');
          timer = setInterval(reloadWhenIdle, 500);
        }
        return;
      }
      clearInterval(timer); timer = 0;
      fixCookie();
      window.__bytLog('[theme] reloading for', mq.matches ? 'dark' : 'light');
      location.reload();
    };
    mq.addEventListener('change', function (e) {
      window.__bytLog('[theme] system switched to', e.matches ? 'dark' : 'light');
      fixCookie();
      reloadWhenIdle();
    });
    // Changing the theme from the Settings app backgrounds us; re-check on return.
    document.addEventListener('visibilitychange', function () {
      if (!document.hidden && mismatch()) { fixCookie(); reloadWhenIdle(); }
    });

    // Opened after the theme changed while the app was closed: the page renders the stale
    // cookie theme. Fix the cookie now, and reload once if the page came up wrong (at most once
    // per 20 s, so it can't loop).
    fixCookie();
    document.addEventListener('DOMContentLoaded', function () {
      setTimeout(function () {
        try {
          if (!mismatch()) return;
          const KEY = 'bytThemeFixAt';
          const last = parseInt(sessionStorage.getItem(KEY) || '0', 10);
          if (Date.now() - last < 20000) {
            window.__bytLog('[theme] page still in the wrong theme after a reload, leaving it');
            return;
          }
          sessionStorage.setItem(KEY, String(Date.now()));
          window.__bytLog('[theme] page came up in the wrong theme');
          reloadWhenIdle();
        } catch (e) { window.__bytLog('[theme] page check failed', e); }
      }, 300);
    });
  } catch (e) { window.__bytLog('[theme] check failed', e); }

  window.__bytLog('bridge loaded, scripts version', window.__BYT_VERSION, location.href);
})();
