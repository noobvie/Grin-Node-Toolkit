// Support dialog for the Global Grin Health pages: one button (#support-btn in
// _header.html) for every message to the site operator. A plain message goes to
// POST /support; when the sender picks a listing in "About", it goes to
// POST /report with that listing, so the inbox keeps the link.
//
// "About" lists the page's elements carrying data-listing="<address>"
// data-listing-name="<display name>" [data-listing-group="<section>"], read when
// the dialog opens; a page without them shows no "About" field.
// External on purpose: the pages keep no inline handlers for it.
// Every string reaches the DOM through textContent or a property, never HTML.
(function () {
  'use strict';

  var MAX_MESSAGE = 2000;
  var MAX_CONTACT = 200;
  var dialog = null;
  var opener = null;
  var busy = false;

  function h(tag, props, children) {
    var node = document.createElement(tag);
    Object.keys(props || {}).forEach(function (k) {
      if (k === 'text') node.textContent = props[k];
      else if (k === 'class') node.className = props[k];
      else node.setAttribute(k, props[k]);
    });
    (children || []).forEach(function (c) { if (c) node.appendChild(c); });
    return node;
  }

  function field(label, control, hint) {
    return h('label', { 'class': 'sp-field' },
      [h('span', { 'class': 'sp-label', text: label }), control,
       hint ? h('span', { 'class': 'sp-hint', text: hint }) : null]);
  }

  // Friendly text per outcome. A 400 carries a specific, safe message from the
  // server (too long, empty, bad token); a paused form and a flooded inbox
  // (429 with `busy`) carry their own wording.
  function failureText(status, data) {
    var serverMsg = data && typeof data.message === 'string' ? data.message : '';
    if (status === 503) return serverMsg || 'Submissions are temporarily closed. Please try again later.';
    if (status === 429 && data && data.busy && serverMsg) return serverMsg;
    if (status === 429) return 'You have sent several messages recently. Please try again tomorrow.';
    if (status === 409) return 'You already sent this message.';
    if (status === 403) return 'Your message could not be accepted from this connection.';
    if (status === 413) return 'That message is too large. Please shorten it.';
    if (status === 400 && serverMsg) return serverMsg;
    return 'Something went wrong. Please try again later.';
  }

  function close() {
    if (!dialog) return;
    if (dialog.open && dialog.close) dialog.close();
    else dialog.removeAttribute('open');
  }

  // [{group, items: [{url, name}]}] in page order, one entry per address.
  function pageListings() {
    // Null-prototype maps: a category is operator-typed text and may be
    // "constructor" or "__proto__", which a plain {} already "has".
    var groups = [];
    var byName = Object.create(null);
    var seen = Object.create(null);
    document.querySelectorAll('[data-listing]').forEach(function (el) {
      var url = el.getAttribute('data-listing') || '';
      if (!url || seen[url]) return;
      seen[url] = true;
      var g = el.getAttribute('data-listing-group') || 'Other';
      if (!byName[g]) { byName[g] = { group: g, items: [] }; groups.push(byName[g]); }
      byName[g].items.push({ url: url, name: el.getAttribute('data-listing-name') || url });
    });
    return groups;
  }

  function aboutSelect(groups) {
    var sel = h('select', { name: 'about', 'class': 'sp-input' },
      [h('option', { value: '', text: 'General message' })]);
    groups.forEach(function (g) {
      var og = h('optgroup', { label: g.group });
      g.items.forEach(function (it) { og.appendChild(h('option', { value: it.url, text: it.name })); });
      sel.appendChild(og);
    });
    return sel;
  }

  function build() {
    var title = h('h2', { id: 'sp-title', text: 'Contact the site operator' });
    var intro = h('p', { 'class': 'sp-intro',
      text: 'Messages go to the site operator. There is no email reply: if you want an answer, leave a way to reach you below (a forum name, Keybase or a Nostr npub). Never send passwords, seed words or private keys.' });
    var groups = pageListings();
    var about = groups.length ? aboutSelect(groups) : null;
    var message = h('textarea', { name: 'message', rows: '5', maxlength: String(MAX_MESSAGE), required: '',
      'class': 'sp-input', autocomplete: 'off' });
    var counter = h('span', { 'class': 'sp-hint', 'aria-live': 'off', text: '0 / ' + MAX_MESSAGE });
    message.addEventListener('input', function () {
      counter.textContent = message.value.length + ' / ' + MAX_MESSAGE;
    });
    var contact = h('input', { name: 'contact', type: 'text', maxlength: String(MAX_CONTACT),
      'class': 'sp-input', autocomplete: 'off', placeholder: 'optional' });
    // Honeypot: off-screen, out of the tab order and hidden from assistive tech.
    var trap = h('input', { name: 'website', type: 'text', tabindex: '-1', autocomplete: 'off' });
    var trapBox = h('div', { 'class': 'sp-trap', 'aria-hidden': 'true' }, [trap]);
    var status = h('p', { 'class': 'sp-status', role: 'status', 'aria-live': 'polite' });
    var cancel = h('button', { type: 'button', 'class': 'sp-btn sp-btn-ghost', text: 'Cancel' });
    var send = h('button', { type: 'submit', 'class': 'sp-btn', text: 'Send' });
    var form = h('form', { 'class': 'sp-form', novalidate: '' }, [
      title, intro,
      about ? field('About (optional)', about, 'Pick a listing to report a problem with it.') : null,
      field('Message', message), counter,
      field('Contact (optional)', contact, 'Without one the operator cannot reply.'),
      trapBox, status,
      h('div', { 'class': 'sp-actions' }, [cancel, send])]);
    var dlg = h('dialog', { 'class': 'sp-dialog', 'aria-labelledby': 'sp-title' }, [form]);

    cancel.addEventListener('click', close);
    dlg.addEventListener('close', function () {
      dlg.remove();
      dialog = null;
      busy = false;
      if (opener && document.contains(opener) && opener.focus) opener.focus();
      opener = null;
    });
    form.addEventListener('submit', function (ev) {
      ev.preventDefault();
      submit(form, { listing: about ? about.value : '', message: message, contact: contact, trap: trap,
        status: status, send: send, cancel: cancel });
    });
    return { dlg: dlg, message: message };
  }

  function showDone(form, text) {
    while (form.firstChild) form.removeChild(form.firstChild);
    var done = h('button', { type: 'button', 'class': 'sp-btn', text: 'Close' });
    done.addEventListener('click', close);
    form.appendChild(h('h2', { id: 'sp-title', text: 'Message sent' }));
    form.appendChild(h('p', { 'class': 'sp-intro', role: 'status', text: text }));
    form.appendChild(h('div', { 'class': 'sp-actions' }, [done]));
    done.focus();
  }

  function submit(form, c) {
    if (busy) return;
    var text = c.message.value.trim();
    if (!text) {
      c.status.textContent = 'Please write a message.';
      c.status.className = 'sp-status sp-err';
      c.message.focus();
      return;
    }
    busy = true;
    c.send.disabled = true;
    c.send.textContent = 'Sending…';
    c.status.textContent = '';
    c.status.className = 'sp-status';

    function fail(msg) {
      busy = false;
      c.send.disabled = false;
      c.send.textContent = 'Send';
      c.status.textContent = msg;
      c.status.className = 'sp-status sp-err';
    }

    // The token is single-purpose and short-lived, so fetch it right before sending.
    fetch('/submit-token').then(function (r) {
      if (!r.ok) throw new Error('offline');
      return r.json();
    }).then(function (t) {
      var body = new URLSearchParams();
      body.set('submit_token', t.token);
      body.set('message', text);
      body.set('contact', c.contact.value.trim());
      body.set('website', c.trap.value);
      if (c.listing) body.set('url_key', c.listing);
      return fetch(c.listing ? '/report' : '/support', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: body.toString()
      });
    }).then(function (resp) {
      return resp.json().catch(function () { return {}; }).then(function (data) {
        if (resp.ok && data.ok) {
          showDone(form, 'Thank you. The site operator will read your message. There is no email reply, so if you left a contact, that is where an answer would go.');
        } else {
          fail(failureText(resp.status, data));
        }
      });
    }).catch(function () {
      fail('Could not reach the server. Please try again later.');
    });
  }

  function open(trigger) {
    if (dialog) return;
    opener = trigger || document.activeElement;
    var built = build();
    dialog = built.dlg;
    document.body.appendChild(dialog);
    if (dialog.showModal) dialog.showModal();
    else dialog.setAttribute('open', '');
    built.message.focus();
  }

  document.addEventListener('click', function (ev) {
    var t = ev.target;
    if (!t || !t.closest) return;
    var support = t.closest('#support-btn');
    if (support) {
      ev.preventDefault();
      open(support);
    }
  });
})();
