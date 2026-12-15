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
    // WebKit's stack has no "Name: message" first line, so add it.
    if (a instanceof Error) return (a.name + ': ' + a.message + ' @ ' + (a.stack || '')).slice(0, 800);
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

  // In-page navigation: other scripts listen for 'byt-navigate' instead of each wrapping
  // history.pushState/replaceState themselves. (Back/forward still fires 'popstate'.)
  ['pushState', 'replaceState'].forEach(function (name) {
    const orig = history[name];
    history[name] = function () {
      const r = orig.apply(this, arguments);
      try { window.dispatchEvent(new Event('byt-navigate')); } catch (e) { /* ignore */ }
      return r;
    };
  });

  // Theme: m.youtube follows prefers-color-scheme when its Appearance setting is "Use device theme",
  // but only at page load, and the server renders the theme stored in the PREF cookie (f6 flag
  // 0x40000000 = dark), which the page updates only after it loads. So a plain reload after a
  // dark -> light switch came back dark. On a switch: fix the cookie, then reload, waiting only
  // while a watch page / Short is playing or we're in fullscreen. The colors can't be switched
  // live (toggling the page's darker-dark-theme attribute doesn't restyle it).
  try {
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    const realHidden = function () { return window.__bytHidden ? window.__bytHidden() : document.hidden; };
    const away = function () {
      return realHidden() || (window.__bytAppState ? window.__bytAppState() !== 'active' : false);
    };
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
      if (away() || busy()) {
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
    // While the app leaves the screen, iOS renders its app-switcher snapshots in both
    // appearances, so the media query flips light -> dark (or back) within a second. Ignore
    // changes while away; a real switch (made in Settings) is caught on return below.
    let settle = 0;
    mq.addEventListener('change', function (e) {
      if (away()) {
        window.__bytLog('[theme] system switched to', e.matches ? 'dark' : 'light', 'while away, ignored');
        return;
      }
      clearTimeout(settle);
      settle = setTimeout(function () {
        if (away()) return;
        window.__bytLog('[theme] system switched to', mq.matches ? 'dark' : 'light');
        fixCookie();
        reloadWhenIdle();
      }, 600);
    });
    // Changing the theme from the Settings app backgrounds us; re-check on return.
    // background.js hides visibility changes from the page (YouTube pauses on them) and
    // re-announces them as 'byt-visibility'; without it, the plain event still arrives.
    const onVisibility = function () {
      if (!realHidden() && mismatch()) { fixCookie(); reloadWhenIdle(); }
    };
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('byt-visibility', onVisibility);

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
