// Google Analytics (gtag.js) setup, loaded only when the operator configured a
// measurement ID. The installer adds this script with data-ga-id right after the
// async gtag.js loader; it does what Google's inline snippet does, from a file,
// so the pages' Content-Security-Policy can refuse inline script.
(function () {
  var me = document.currentScript;
  var id = me && me.getAttribute("data-ga-id");
  if (!id || !/^G-[A-Z0-9]+$/.test(id)) return;
  window.dataLayer = window.dataLayer || [];
  // gtag must push the arguments object itself, not an array: gtag.js reads it so.
  function gtag() { window.dataLayer.push(arguments); }
  window.gtag = gtag;
  gtag("js", new Date());
  gtag("config", id);
})();
