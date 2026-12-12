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
  // but only at page load, and it renders from a remembered theme that it updates only after load.
  // Its dark theme is the `darker-dark-theme` attribute on <html>, so keep that attribute in step
  // with the system: on a theme switch (no reload needed) and whenever the page sets it itself
  // (fixes a page that loads in the stale theme). If the page still doesn't match, fall back to a
  // reload, waiting until no video is playing and we're not in fullscreen.
  try {
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    const ATTR = 'darker-dark-theme';
    const attrs = function () {
      const h = document.documentElement;
      return h ? Array.prototype.map.call(h.attributes, function (a) { return a.name; }).join(' ') : '';
    };
    window.__bytLog('[theme] system prefers', mq.matches ? 'dark' : 'light');

    // Diagnostics: toggling darker-dark-theme doesn't restyle the page, so find out what does.
    // Logs element attributes, the theme-related cookie, and the CSS rules behind the colors.
    const cut = function (x, n) { x = String(x); return x.length > n ? x.slice(0, n) + '…' : x; };
    const elInfo = function (el) {
      if (!el) return 'none';
      return Array.prototype.map.call(el.attributes, function (a) {
        return a.name + (a.value ? '=' + cut(a.value, 80) : '');
      }).join(' ') + ' | bg ' + getComputedStyle(el).backgroundColor;
    };
    const themeDiag = function (why) {
      try {
        const log = function () {
          const a = ['[theme-diag]'].concat(Array.prototype.slice.call(arguments));
          window.__bytLog.apply(null, a);
        };
        log('---', why, '| system', mq.matches ? 'dark' : 'light');
        log('html:', elInfo(document.documentElement));
        log('body:', elInfo(document.body));
        log('ytm-app:', elInfo(document.querySelector('ytm-app')));
        const pref = document.cookie.split('; ').filter(function (c) { return /^PREF=/.test(c); });
        log('PREF cookie:', pref.length ? pref[0] : 'none');
        const meta = document.querySelector('meta[name="theme-color"]');
        log('meta theme-color:', meta ? meta.getAttribute('content') : 'none');
        const rootVars = getComputedStyle(document.documentElement);
        log('--yt-spec-base-background:', rootVars.getPropertyValue('--yt-spec-base-background') || '(unset)',
          '| --yt-spec-general-background-a:', rootVars.getPropertyValue('--yt-spec-general-background-a') || '(unset)');
        // Walk the stylesheets for rules that mention dark or define the base background.
        const darkSel = [];
        const bgRules = [];
        let blocked = 0;
        let sheets = 0;
        const walk = function (rules, media) {
          for (let i = 0; i < rules.length; i++) {
            const rule = rules[i];
            if (rule.cssRules && !rule.selectorText) {
              walk(rule.cssRules, rule.conditionText || rule.media && rule.media.mediaText || media);
              continue;
            }
            const sel = rule.selectorText;
            if (!sel || !rule.style) continue;
            const where = media ? ' @' + cut(media, 60) : '';
            if (/dark/i.test(sel) && darkSel.length < 15) darkSel.push(cut(sel, 120) + where);
            const v = rule.style.getPropertyValue('--yt-spec-base-background');
            if (v && bgRules.length < 8) bgRules.push(cut(sel, 120) + where + ' => ' + v.trim());
          }
        };
        for (let i = 0; i < document.styleSheets.length; i++) {
          const sh = document.styleSheets[i];
          sheets++;
          try { walk(sh.cssRules, ''); } catch (e) { blocked++; }
        }
        log('stylesheets:', sheets, '| unreadable:', blocked);
        log('rules defining --yt-spec-base-background:', bgRules.length ? bgRules.join('  ||  ') : 'none found');
        log('selectors mentioning dark:', darkSel.length ? darkSel.join('  ||  ') : 'none found');
      } catch (e) { window.__bytLog('[theme-diag] failed', e); }
    };
    window.__bytThemeDiag = themeDiag;

    let fixes = 0;
    const apply = function (reason) {
      const h = document.documentElement;
      if (!h || h.hasAttribute(ATTR) === mq.matches) return;
      if (++fixes > 20) {
        if (fixes === 21) window.__bytLog('[theme] page keeps changing the theme back, giving up on the attribute');
        return;
      }
      if (mq.matches) h.setAttribute(ATTR, ''); else h.removeAttribute(ATTR);
      window.__bytLog('[theme] set page to', mq.matches ? 'dark' : 'light', '(' + reason + ')');
    };
    const watch = function () {
      const h = document.documentElement;
      if (!h) return false;
      apply('page load');
      new MutationObserver(function () { apply('page set its own theme'); })
        .observe(h, { attributes: true, attributeFilter: [ATTR] });
      return true;
    };
    if (!watch()) document.addEventListener('DOMContentLoaded', watch);

    const busy = function () {
      if (document.documentElement.classList.contains('byt-fs-active')) return true;
      const v = document.querySelector('video');
      return !!(v && !v.paused && !v.ended);
    };
    let timer = 0;
    const reloadWhenIdle = function () {
      const p = pageDark();
      if (p && p.dark === mq.matches) { clearInterval(timer); timer = 0; return; }
      if (document.hidden || busy()) {
        if (!timer) {
          window.__bytLog('[theme] reload waits until the video stops');
          timer = setInterval(reloadWhenIdle, 1000);
        }
        return;
      }
      clearInterval(timer); timer = 0;
      window.__bytLog('[theme] still', p ? (p.dark ? 'dark' : 'light') : 'unknown', 'after switching, reloading | html attrs:', attrs());
      themeDiag('before reload after switch');
      location.reload();
    };
    const switched = function (reason) {
      fixes = 0;
      apply(reason);
      // give the restyle a moment, then make sure it took
      setTimeout(function () {
        try {
          const p = pageDark();
          if (p && p.dark === mq.matches) window.__bytLog('[theme] switched live to', p.dark ? 'dark' : 'light');
          else reloadWhenIdle();
        } catch (e) { window.__bytLog('[theme] switch check failed', e); }
      }, 400);
    };
    mq.addEventListener('change', function (e) {
      window.__bytLog('[theme] system switched to', e.matches ? 'dark' : 'light');
      switched('system switched');
    });
    // Changing the theme from the Settings app backgrounds us; re-check on return.
    document.addEventListener('visibilitychange', function () {
      const h = document.documentElement;
      if (!document.hidden && h && h.hasAttribute(ATTR) !== mq.matches) switched('back in foreground');
    });

    // Safety net: after each load, compare the page's actual background with the system theme and
    // reload once on a mismatch (at most once per 20 s, so it can't loop).
    const parseDark = function (color) {
      const m = /rgba?\(([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:[,\s/]+([\d.]+))?/.exec(color || '');
      if (!m || (m[4] !== undefined && parseFloat(m[4]) === 0)) return null; // transparent / unknown
      return (0.299 * m[1] + 0.587 * m[2] + 0.114 * m[3]) < 128;
    };
    const pageDark = function () {
      const els = [document.body, document.documentElement, document.querySelector('ytm-app')];
      for (let i = 0; i < els.length; i++) {
        if (!els[i]) continue;
        const d = parseDark(getComputedStyle(els[i]).backgroundColor);
        if (d !== null) return { dark: d, from: els[i].nodeName.toLowerCase() };
      }
      const meta = document.querySelector('meta[name="theme-color"]');
      const c = meta && meta.getAttribute('content');
      if (c && c.charAt(0) === '#' && c.length >= 7) {
        const n = parseInt(c.slice(1, 7), 16);
        return { dark: parseDark('rgb(' + (n >> 16) + ',' + ((n >> 8) & 255) + ',' + (n & 255) + ')'), from: 'meta' };
      }
      return null;
    };
    window.addEventListener('load', function () {
      setTimeout(function () {
        try {
          const p = pageDark();
          const want = mq.matches;
          if (!p) { window.__bytLog('[theme] page theme unknown | html attrs:', attrs()); return; }
          if (p.dark === want) { themeDiag('page loaded in the right theme'); return; }
          const KEY = 'bytThemeFixAt';
          const last = parseInt(sessionStorage.getItem(KEY) || '0', 10);
          if (Date.now() - last < 20000 || document.documentElement.classList.contains('byt-fs-active')) {
            window.__bytLog('[theme] page is', p.dark ? 'dark' : 'light', 'but system is', want ? 'dark' : 'light', '- not reloading again');
            return;
          }
          sessionStorage.setItem(KEY, String(Date.now()));
          window.__bytLog('[theme] page came up', p.dark ? 'dark' : 'light', '(' + p.from + '), system is',
            want ? 'dark' : 'light', '- reloading once more | html attrs:', attrs());
          themeDiag('page came up in the wrong theme');
          location.reload();
        } catch (e) { window.__bytLog('[theme] page check failed', e); }
      }, 1500);
    });
  } catch (e) { window.__bytLog('[theme] check failed', e); }

  window.__bytLog('bridge loaded, scripts version', window.__BYT_VERSION, location.href);
})();
