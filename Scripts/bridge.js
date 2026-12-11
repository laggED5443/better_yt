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

  window.__bytLog('bridge loaded, scripts version', window.__BYT_VERSION, location.href);
})();
