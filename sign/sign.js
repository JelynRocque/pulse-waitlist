// Pulse e-signature page. The link carries the signer's token (?t=...). Nothing here is trusted for the record:
// the esign Edge Function checks the token, the document hash and the consent, and stamps time, IP and device itself.
(function () {
  'use strict';
  var PILOT = 'https://bgagcxdsqnasgegazusf.supabase.co/functions/v1/esign';
  var STAGING = 'https://gvzavslftdfjgfcqilss.supabase.co/functions/v1/esign';
  var qs = new URLSearchParams(location.search);
  var API = window.PULSE_SIGN_API || (qs.get('env') === 'staging' ? STAGING : PILOT);
  var token = (qs.get('t') || '').toLowerCase();
  var $ = function (id) { return document.getElementById(id); };
  var doc = null, pdf = null;

  function show(id) {
    document.querySelectorAll('.screen').forEach(function (s) { s.classList.toggle('on', s.id === id); });
    window.scrollTo(0, 0);
  }
  function call(body) {
    body.t = token;
    return fetch(API, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
      .then(function (r) { return r.json(); });
  }

  // ---- Markdown subset -> DOM (headings, paragraphs, bullets, numbered lists, **bold**, *italic*). Text only, never HTML.
  function inline(el, text) {
    text.split(/(\*\*[^*]+\*\*|\*[^*]+\*)/g).forEach(function (part) {
      if (!part) return;
      var node;
      if (/^\*\*[^*]+\*\*$/.test(part)) { node = document.createElement('strong'); node.textContent = part.slice(2, -2); }
      else if (/^\*[^*]+\*$/.test(part)) { node = document.createElement('em'); node.textContent = part.slice(1, -1); }
      else node = document.createTextNode(part.replace(/\\([\[\]_*])/g, '$1'));
      el.appendChild(node);
    });
  }
  function render(md, root) {
    root.textContent = '';
    var list = null, listType = '';
    md.replace(/\r/g, '').split('\n').forEach(function (raw) {
      var l = raw.replace(/\s+$/, ''), m;
      if (!l.trim()) { list = null; return; }
      if ((m = l.match(/^(#{1,4})\s+(.*)$/))) {
        list = null; var h = document.createElement('h' + Math.min(m[1].length + 1, 4)); inline(h, m[2]); root.appendChild(h); return;
      }
      if ((m = l.match(/^\s*[-*]\s+(.*)$/)) || (m = l.match(/^\s*\d+\.\s+(.*)$/))) {
        var t = /^\s*\d+\./.test(l) ? 'ol' : 'ul';
        if (!list || listType !== t) { list = document.createElement(t); listType = t; root.appendChild(list); }
        var li = document.createElement('li'); inline(li, m[1]); list.appendChild(li); return;
      }
      list = null; var p = document.createElement('p'); inline(p, l); root.appendChild(p);
    });
  }

  // ---- signature pad
  var pad = $('pad'), ctx = pad.getContext('2d'), drawing = false, inked = false, last = null, bounds = null;
  function sizePad() {
    var r = pad.getBoundingClientRect(), d = window.devicePixelRatio || 1;
    if (!r.width) return;
    pad.width = Math.round(r.width * d); pad.height = Math.round(r.height * d);
    ctx.setTransform(d, 0, 0, d, 0, 0);
    ctx.lineCap = 'round'; ctx.lineJoin = 'round'; ctx.strokeStyle = '#1a1416'; ctx.lineWidth = 2.4;
    inked = false; bounds = null; $('pad-hint').hidden = false; update();
  }
  function pt(e) { var r = pad.getBoundingClientRect(); return { x: e.clientX - r.left, y: e.clientY - r.top }; }
  function grow(p) {
    if (!bounds) bounds = { x0: p.x, y0: p.y, x1: p.x, y1: p.y };
    bounds.x0 = Math.min(bounds.x0, p.x); bounds.y0 = Math.min(bounds.y0, p.y);
    bounds.x1 = Math.max(bounds.x1, p.x); bounds.y1 = Math.max(bounds.y1, p.y);
  }
  pad.addEventListener('pointerdown', function (e) {
    e.preventDefault(); pad.setPointerCapture(e.pointerId); drawing = true; last = pt(e); grow(last);
    ctx.beginPath(); ctx.arc(last.x, last.y, 1.1, 0, Math.PI * 2); ctx.fillStyle = '#1a1416'; ctx.fill();
  });
  pad.addEventListener('pointermove', function (e) {
    if (!drawing) return;
    var p = pt(e);
    ctx.beginPath(); ctx.moveTo(last.x, last.y); ctx.lineTo(p.x, p.y); ctx.stroke();
    last = p; grow(p);
    if (!inked && bounds && (bounds.x1 - bounds.x0 > 20 || bounds.y1 - bounds.y0 > 12)) { inked = true; $('pad-hint').hidden = true; update(); }
  });
  ['pointerup', 'pointercancel', 'pointerleave'].forEach(function (ev) { pad.addEventListener(ev, function () { drawing = false; }); });
  $('clear').addEventListener('click', function () { ctx.clearRect(0, 0, pad.width, pad.height); sizePad(); });
  window.addEventListener('resize', function () { if (!inked) sizePad(); });

  // Cropped to the ink, at most 600 px wide, transparent background.
  function signaturePng() {
    var d = window.devicePixelRatio || 1, pad8 = 8;
    var x = Math.max(0, (bounds.x0 - pad8) * d), y = Math.max(0, (bounds.y0 - pad8) * d);
    var w = Math.min(pad.width - x, (bounds.x1 - bounds.x0 + pad8 * 2) * d), h = Math.min(pad.height - y, (bounds.y1 - bounds.y0 + pad8 * 2) * d);
    var s = Math.min(1, 600 / w), out = document.createElement('canvas');
    out.width = Math.max(1, Math.round(w * s)); out.height = Math.max(1, Math.round(h * s));
    out.getContext('2d').drawImage(pad, x, y, w, h, 0, 0, out.width, out.height);
    return out.toDataURL('image/png');
  }

  function update() {
    $('sign').disabled = !($('consent').checked && $('typed').value.trim().length >= 2 && inked);
  }
  $('consent').addEventListener('change', update);
  $('typed').addEventListener('input', update);

  var ERR = {
    unknown_link: 'This link no longer works. Ask for a new one.',
    void: 'This document was withdrawn, so it can no longer be signed.',
    already_signed: 'You have already signed this document.',
    document_changed: 'The document changed after you opened it. Reload the page to read the current version.',
    bad_signature: 'Please type your full name and draw your signature.',
    consent_required: 'Please tick the box to agree to sign electronically.',
  };

  $('sign').addEventListener('click', function () {
    var btn = $('sign'); btn.disabled = true; btn.textContent = 'Signing…'; $('sign-err').hidden = true;
    call({ action: 'sign', consent: $('consent').checked, typed_name: $('typed').value.trim(), signature_png: signaturePng(), agreed_sha256: doc.body_sha256 })
      .then(function (r) {
        if (!r || !r.ok) throw new Error((r && ERR[r.error]) || 'Something went wrong. Please try again.');
        pdf = { name: r.file_name, b64: r.pdf_b64 };
        done(r.complete);
      })
      .catch(function (e) {
        $('sign-err').textContent = e.message || 'Something went wrong. Please try again.'; $('sign-err').hidden = false;
        btn.textContent = 'Sign document'; update();
      });
  });

  function done(complete) {
    $('done-title').textContent = 'Thank you, ' + (doc ? doc.signer_name.split(' ')[0] : '') + '.';
    $('done-msg').textContent = complete
      ? 'Everyone has signed "' + doc.title + '". Your signed copy is ready below.'
      : 'Your signature on "' + doc.title + '" is saved. Once everyone else signs, the final copy will be complete. You can download your copy now.';
    show('s-done');
  }

  function save(p) {
    var bin = atob(p.b64), bytes = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    var url = URL.createObjectURL(new Blob([bytes], { type: 'application/pdf' }));
    var a = document.createElement('a'); a.href = url; a.download = p.name || 'Signed document.pdf';
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(function () { URL.revokeObjectURL(url); }, 4000);
  }
  $('download').addEventListener('click', function () {
    $('done-err').hidden = true;
    call({ action: 'pdf' }).then(function (r) {   // always fetch the latest, so it includes anyone who signed since
      if (r && r.ok) { pdf = { name: r.file_name, b64: r.pdf_b64 }; save(pdf); }
      else if (pdf) save(pdf);
      else throw new Error();
    }).catch(function () { $('done-err').textContent = 'The PDF could not be downloaded. Please try again.'; $('done-err').hidden = false; });
  });

  // ---- start
  if (!/^[0-9a-f]{48}$/.test(token)) { show('s-gate'); return; }
  history.replaceState(null, '', location.pathname + (qs.get('env') ? '?env=' + qs.get('env') + '&t=' : '?t=') + token);
  call({ action: 'load' }).then(function (r) {
    if (!r || !r.ok) {
      if (r && r.error === 'void') $('gate-why').textContent = 'This document was withdrawn, so it can no longer be signed.';
      show('s-gate'); return;
    }
    doc = r;
    document.title = r.title + ' · Pulse';
    $('doc-title').textContent = r.title;
    $('who').textContent = 'For ' + r.signer_name + (r.role_label ? ', ' + r.role_label : '');
    var ul = $('signers'); ul.textContent = '';
    (r.signers || []).forEach(function (s) {
      var li = document.createElement('li');
      li.textContent = s.name + (s.signed ? ' · signed' : ' · waiting');
      if (s.signed) li.className = 'done';
      if (s.name === r.signer_name) li.className += ' you';
      ul.appendChild(li);
    });
    // The page title already shows the document's title, so a leading "# Title" line is not repeated.
    render(r.body_md.replace(/^#\s+.*\n+/, ''), $('doc-body'));
    if (r.signed_at) { done(r.envelope_status === 'completed'); return; }
    show('s-review'); sizePad();
  }).catch(function () {
    $('gate-why').textContent = 'The page could not reach Pulse. Check your connection and reload.'; show('s-gate');
  });
})();
