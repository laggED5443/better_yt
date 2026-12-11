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

  function fmt(args) {
    return Array.prototype.map.call(args, function (a) {
      if (a instanceof Error) return a.stack || a.message;
      if (a && typeof a === 'object') {
        try { return JSON.stringify(a).slice(0, 500); } catch (e) { return String(a); }
      }
      return String(a);
    }).join(' ');
  }

  window.__bytLog = function () { send({ type: 'log', level: 'byt', msg: fmt(arguments) }); };

  ['log', 'info', 'warn', 'error'].forEach(function (level) {
    const orig = console[level];
    console[level] = function () {
      send({ type: 'log', level: level, msg: fmt(arguments) });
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
