// Scheduled notices for the Global Grin Health pages: reads data/notices.json
// and shows the banners whose window contains the visitor's current time, on
// the pages the notice names. Loaded by _header.html, so all three pages share it.
//
// The server leaves out notices that have ended or start much later; the check
// here repeats that against the visitor's clock, so a notice begins and ends on
// time between two server renders. A missing or broken notices.json shows
// nothing. The text is plain text: it reaches the page only through textContent.
(function () {
  'use strict';

  var LEVELS = ['info', 'warn'];
  var MAX_TEXT = 500;

  function isTime(v) {
    return typeof v === 'number' && isFinite(v) && Math.floor(v) === v && v > 0;
  }

  // The notices of `doc` to show on `page` ('stats' | 'index' | 'ecosystem') at
  // `nowSec` (epoch seconds): start <= now < end, a known level, plain text.
  function activeNotices(doc, page, nowSec) {
    var list = doc && Array.isArray(doc.notices) ? doc.notices : [];
    return list.filter(function (n) {
      return n && typeof n === 'object'
        && typeof n.text === 'string' && n.text.length > 0 && n.text.length <= MAX_TEXT
        && LEVELS.indexOf(n.level) >= 0
        && Array.isArray(n.pages) && n.pages.indexOf(page) >= 0
        && isTime(n.start_ts) && isTime(n.end_ts)
        && n.start_ts <= nowSec && nowSec < n.end_ts;
    });
  }

  function pageName(pathname) {
    var file = String(pathname || '').split('/').pop().toLowerCase();
    if (file === 'stats.html') return 'stats';
    if (file === 'ecosystem.html') return 'ecosystem';
    return 'index';
  }

  function render(notices) {
    var old = document.getElementById('site-notices');
    if (old) old.remove();
    if (!notices.length) return;
    var box = document.createElement('div');
    box.id = 'site-notices';
    box.className = 'site-notices';
    notices.forEach(function (n) {
      var row = document.createElement('div');
      row.className = 'site-notice site-notice-' + n.level;
      row.setAttribute('role', 'status');
      var tag = document.createElement('strong');
      tag.textContent = n.level === 'warn' ? 'Notice: ' : 'Info: ';
      var text = document.createElement('span');
      text.textContent = n.text;
      row.appendChild(tag);
      row.appendChild(text);
      box.appendChild(row);
    });
    var header = document.querySelector('header');
    if (header && header.parentNode) header.parentNode.insertBefore(box, header.nextSibling);
    else document.body.insertBefore(box, document.body.firstChild);
  }

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = { activeNotices: activeNotices, pageName: pageName };
  }
  if (typeof document === 'undefined') return;

  var doc = null;
  var page = pageName(location.pathname);

  function refresh() {
    render(activeNotices(doc, page, Math.floor(Date.now() / 1000)));
  }

  // Fetched again every 10 minutes, so a notice the operator deletes or edits
  // leaves a page that stays open instead of running to its end time.
  function load() {
    fetch('data/notices.json?t=' + Date.now(), { cache: 'no-store' })
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (d) {
        doc = d;
        refresh();
      })
      .catch(function () { /* no notices.json: keep what is shown */ });
  }

  load();
  // A notice that ends (or starts) while the page stays open.
  setInterval(refresh, 60 * 1000);
  setInterval(load, 10 * 60 * 1000);
})();
