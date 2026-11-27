// Public changelog on ecosystem.html: the latest changes to the listings, from
// data/changelog.json. Shown inside a collapsed <details id="changelog">, the
// ten latest first, with "Show more". A caution appears as "Caution set" /
// "Caution cleared" only: the reason stays on the listing row. A missing or
// broken changelog.json leaves the section hidden. Every string reaches the
// page through textContent.
(function () {
  'use strict';

  var PAGE_SIZE = 10;
  var LABELS = {
    added: 'Listing added',
    removed: 'Listing removed',
    hidden: 'Listing hidden',
    shown: 'Listing shown again',
    caution_set: 'Caution set',
    caution_cleared: 'Caution cleared',
    verified: 'Marked verified',
    unverified: 'Verification removed'
  };

  function str(v, max) {
    return typeof v === 'string' && v.length > 0 ? v.slice(0, max) : '';
  }

  // Valid entries of `doc`, newest first as sent. Unknown events and bad times
  // are dropped rather than shown.
  function entries(doc) {
    var list = doc && Array.isArray(doc.entries) ? doc.entries : [];
    return list.filter(function (e) {
      return e && typeof e === 'object' && Object.prototype.hasOwnProperty.call(LABELS, e.event)
        && typeof e.ts === 'number' && isFinite(e.ts) && e.ts > 0 && str(e.name, 120);
    });
  }

  function day(ts) {
    return new Date(ts * 1000).toISOString().slice(0, 10);
  }

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = { entries: entries, day: day, LABELS: LABELS };
  }
  if (typeof document === 'undefined') return;

  var section = document.getElementById('changelog');
  var list = document.getElementById('changelog-list');
  var more = document.getElementById('changelog-more');
  if (!section || !list || !more) return;

  var rows = [];
  var shown = 0;

  function draw() {
    rows.slice(shown, shown + PAGE_SIZE).forEach(function (e) {
      var li = document.createElement('li');
      var when = document.createElement('span');
      when.className = 'cl-date';
      when.textContent = day(e.ts);
      var what = document.createElement('span');
      what.className = 'cl-event cl-' + e.event;
      what.textContent = LABELS[e.event];
      var who = document.createElement('span');
      who.className = 'cl-name';
      who.textContent = str(e.name, 120);
      li.appendChild(when);
      li.appendChild(what);
      li.appendChild(who);
      list.appendChild(li);
    });
    shown = Math.min(rows.length, shown + PAGE_SIZE);
    more.hidden = shown >= rows.length;
  }

  more.addEventListener('click', draw);

  fetch('data/changelog.json?t=' + Date.now(), { cache: 'no-store' })
    .then(function (r) { return r.ok ? r.json() : null; })
    .then(function (d) {
      rows = entries(d);
      if (!rows.length) return;
      section.hidden = false;
      draw();
    })
    .catch(function () { /* no changelog.json: the section stays hidden */ });
})();
