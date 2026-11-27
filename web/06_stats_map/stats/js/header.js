// Shared header script (spliced into every page by nginx SSI). Kept out of
// the markup so the pages' Content-Security-Policy can refuse inline script.
// Loaded without defer, right after the header, so the active tab is marked
// before first paint.

(function () {
  var page = (location.pathname.split('/').pop() || 'index.html').toLowerCase();
  document.querySelectorAll('header nav .nav-btn').forEach(function (a) {
    if (a.getAttribute('data-nav') === page) a.classList.add('active');
  });
})();

// The logo comes from a third-party upload at install time and may be missing:
// hide the broken image rather than show its alt text in the bar. It may have
// failed before this script ran, hence decode() as well as the listener
// (naturalWidth cannot tell: an SVG without a set size reads 0 in some browsers).
(function () {
  var logo = document.querySelector("header .logo-img");
  if (!logo) return;
  function hide() { logo.style.display = "none"; }
  logo.addEventListener("error", hide);
  if (logo.complete && logo.decode) logo.decode().catch(hide);
})();
