// ==UserScript==
// @name         MiniApps Story Manager
// @namespace    https://github.com/randommail5364-netizen/Story-Manager
// @version      4.25.1
// @description  Keeps a "story state" for MiniApps.ai stories (characters, relationships, threads, secrets, world) and feeds it back to the AI. Work in progress.
// @downloadURL  https://raw.githubusercontent.com/randommail5364-netizen/Story-Manager/claude/brave-mayer-u1eutx/story-manager.user.js
// @updateURL    https://raw.githubusercontent.com/randommail5364-netizen/Story-Manager/claude/brave-mayer-u1eutx/story-manager.user.js
// @match        https://miniapps.ai/*
// @match        https://*.miniapps.ai/*
// @run-at       document-start
// @grant        GM_xmlhttpRequest
// @grant        GM.xmlHttpRequest
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM.getValue
// @grant        GM.setValue
// @grant        unsafeWindow
// @grant        GM_registerMenuCommand
// @connect      api.anthropic.com
// @connect      api.openai.com
// @connect      openrouter.ai
// @connect      generativelanguage.googleapis.com
// @connect      api.github.com
// @connect      gist.githubusercontent.com
// @connect      *
// ==/UserScript==

/*
 * How it works
 * ------------
 * 1. A small hook runs inside the MiniApps page and watches the same API calls
 *    the website makes (endpoints documented by the MiniappsAI-API project:
 *    POST /chat, GET /conversations/{id}, GET /tools/s/{slug}).
 * 2. Whenever a chat's history is loaded or the AI finishes a reply, new
 *    messages are handed to a "memory keeper" AI, which merges them into a
 *    compact, per-chat STORY MEMORY (characters, relationships, plot, ...).
 * 3. Every time you send a message, the memory is silently attached to it, so
 *    the storyteller AI always has the important facts in front of it, even
 *    after old messages have fallen out of its context window.
 */

(function () {
  'use strict';
  // This script's version, recorded on each story it works on.
  const SM_VERSION = typeof GM_info !== 'undefined' && GM_info && GM_info.script && GM_info.script.version ? String(GM_info.script.version) : '';

  // If anything stops the script from starting, say where instead of failing silently.
  let stage = 'starting';
  let uiStarted = false;
  // (A slow page — common on phones — is not a fault: it is only reported if the page itself
  // loaded and Story Manager still did not start.)
  const startCheck = (n) => setTimeout(() => {
    if (uiStarted) return;
    if (stage === 'waiting for the page to load' && n < 20) { startCheck(n + 1); return; }
    alert('Story Manager did not finish starting (stuck at: ' + stage + '). Please send this message to Claude.');
  }, 15000);
  startCheck(0);

  const MEM_START = '[[STORY-MEMORY]]';
  const MEM_END = '[[/STORY-MEMORY]]';
  const MEM_BLOCK_RE = /\[\[STORY-MEMORY\]\][\s\S]*?\[\[\/STORY-MEMORY\]\]\s*/g;
  // The label Story Manager puts before the user's own text in the pinned
  // memory message (see memoryMessageText): not something the user wrote.
  const PINNED_LABEL_RE = /\(My earlier message from when this note was pinned\.[^)]*\)\s*/g;
  const ownText = (t) => String(t || '').replace(MEM_BLOCK_RE, '').replace(PINNED_LABEL_RE, '').trim();
  const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

  // ---------------------------------------------------------------------------
  // Page hook — runs in the website's own JavaScript world so it can see and
  // adjust the site's network requests. Talks to the rest of the script only
  // through DOM events / attributes, so it works in every userscript manager.
  // ---------------------------------------------------------------------------

  function pageHook(win, compose) {
    if (win.__smxHooked) return;
    win.__smxHooked = true;
    const doc = win.document;
    if (doc.documentElement) doc.documentElement.setAttribute('data-smx-hook', '1');

    // When this runs inside Firefox's userscript sandbox instead of the page,
    // functions and objects handed to the page must be exported / cloned.
    const sandboxed = typeof exportFunction === 'function' && typeof cloneInto === 'function';
    const expFn = (fn, target) => (sandboxed ? exportFunction(fn, target) : fn);
    const toPage = (obj) => (sandboxed ? cloneInto(obj, win) : obj);

    // MiniApps' own sounds (ringtones, notification sounds from /sounds/) and
    // audio channels it opens can take the phone's audio focus, pausing the
    // user's music. Unless turned off in Settings: those sounds never play,
    // and an audio channel only starts right after the user taps something
    // (so MiniApps' voice features still work when used).
    let blockSounds = true;
    try { blockSounds = win.localStorage.getItem('smx:blockSounds') !== '0'; } catch (e) { /* ignore */ }
    doc.addEventListener('smx:sounds', (ev) => { blockSounds = ev.detail !== '0'; });
    let gestureAt = 0;
    const gesture = () => { gestureAt = Date.now(); };
    win.addEventListener('pointerdown', expFn(gesture, win), true);
    win.addEventListener('keydown', expFn(gesture, win), true);
    const justTapped = () => Date.now() - gestureAt < 1500;
    try {
      const MP = win.HTMLMediaElement && win.HTMLMediaElement.prototype;
      if (MP && MP.play) {
        const origPlay = MP.play;
        MP.play = expFn(function () {
          try {
            const src = String(this.currentSrc || this.src || (this.querySelector && this.querySelector('source') && this.querySelector('source').src) || '');
            if (blockSounds && /\/sounds\//i.test(src)) { this.muted = true; return win.Promise.resolve(); }
          } catch (e) { /* play normally */ }
          return origPlay.apply(this, arguments);
        }, MP);
      }
      for (const name of ['AudioContext', 'webkitAudioContext']) {
        const AC = win[name];
        if (!AC || !AC.prototype || !AC.prototype.resume) continue;
        const origResume = AC.prototype.resume;
        AC.prototype.resume = expFn(function () {
          if (blockSounds && !justTapped()) return win.Promise.resolve();
          return origResume.apply(this, arguments);
        }, AC.prototype);
      }
    } catch (e) { /* the page's audio is left as it is */ }

    const origFetch = win.fetch.bind(win);
    const state = { headers: {}, apiBase: 'https://api.miniapps.ai' };

    // Counters shown in Diagnostics, to see whether the hook sees anything and
    // how late it started (API requests the page had already made by then).
    let earlier = 0;
    try {
      earlier = win.performance.getEntriesByType('resource')
        .filter((e) => /^https:\/\/([a-z0-9-]+\.)*miniapps\.ai\//i.test(e.name) && /api\./i.test(e.name)).length;
    } catch (e) { /* ignore */ }
    const stats = { mode: sandboxed ? 'sandbox' : 'page', startedWhile: doc.readyState, apiCallsBeforeStart: earlier, fetch: 0, xhr: 0, wsIn: 0, wsOut: 0 };
    function bump(k) { stats[k]++; }
    doc.addEventListener('smx:ping', function () { emit('stats', stats); });

    // The memory to attach, per chat; sent by the script whenever it changes.
    let injectMap = null;
    doc.addEventListener('smx:inject', function (ev) {
      try { injectMap = JSON.parse(ev.detail); } catch (e) { /* ignore */ }
    });

    function emit(type, data) {
      doc.dispatchEvent(new win.CustomEvent('smx:' + type, toPage({ detail: JSON.stringify(data) })));
    }

    function classify(method, url) {
      let u;
      try { u = new win.URL(String(url), win.location.href); } catch (e) { return null; }
      if (!/(^|\.)miniapps\.ai$/i.test(u.hostname)) return null;
      const path = u.pathname.replace(/\/+$/, '');
      let m;
      if (method === 'POST' && (m = path.match(/^(.*)\/chat$/))) {
        state.apiBase = u.origin + m[1];
        return { kind: 'send' };
      }
      if (method === 'GET' && (m = path.match(/^(.*)\/conversations\/([0-9a-f-]{36})$/i))) {
        state.apiBase = u.origin + m[1];
        return { kind: 'conv', id: m[2] };
      }
      return { kind: 'other', method, url: u.href };
    }

    function captureHeader(name, value) {
      const k = String(name).toLowerCase();
      if (k === 'x-csrf-token' || k === 'authorization') state.headers[k] = String(value);
    }

    function captureHeaders(h) {
      if (!h) return;
      try {
        if (typeof h.forEach === 'function' && !Array.isArray(h)) h.forEach((v, k) => captureHeader(k, v));
        else if (Array.isArray(h)) h.forEach((p) => captureHeader(p[0], p[1]));
        else Object.keys(h).forEach((k) => captureHeader(k, h[k]));
      } catch (e) { /* ignore */ }
    }

    // Attach the story memory to an outgoing chat message.
    function rewriteSend(bodyStr) {
      let body;
      try { body = JSON.parse(bodyStr); } catch (e) { return bodyStr; }
      if (!body || typeof body !== 'object') return bodyStr;
      return injectInto(body) ? JSON.stringify(body) : bodyStr;
    }

    // Returns true when the memory was added to `body` (modified in place).
    function injectInto(body) {
      const convId = body.conversationId || null;
      let injected = false;
      let included = [];
      let size = 0;
      let userText = '';
      const textEl = Array.isArray(body.elements)
        ? body.elements.find((e) => e && e.type === 'text' && typeof e.text === 'string')
        : null;
      userText = textEl ? textEl.text : (typeof body.text === 'string' ? body.text : '');
      // An edit (or edit and regenerate) of an earlier message gets no memory.
      const edit = !!body.overrideMessageId;
      if (convId && !edit) {
        let map = injectMap || {};
        if (!injectMap) {
          try { map = JSON.parse(doc.documentElement.getAttribute('data-smx-inject') || '{}'); } catch (e) { /* ignore */ }
        }
        const plan = map[convId];
        if (plan) {
          const made = compose(plan, userText);
          included = made.names;
          size = made.text.length;
          if (textEl) { textEl.text = made.text + '\n\n' + textEl.text; injected = true; }
          else if (typeof body.text === 'string') { body.text = made.text + '\n\n' + body.text; injected = true; }
        }
      }
      // The request's fields (names, IDs and flags; never message text), so
      // Diagnostics can show how e.g. an edit differs from a new message.
      const shape = {};
      for (const [k, v] of Object.entries(body)) {
        if (k === 'elements') shape[k] = Array.isArray(v) ? v.map((x) => (x && x.type) || '?').join(',') : typeof v;
        else if (typeof v === 'string') shape[k] = /text|content|message|prompt/i.test(k) || v.length > 64 ? 'text(' + v.length + ')' : v;
        else if (v === null || typeof v !== 'object') shape[k] = v;
        else shape[k] = Array.isArray(v) ? 'array[' + v.length + ']' : '{' + Object.keys(v).join(',') + '}';
      }
      emit('sent', { conversationId: convId, injected, userText, included, size, shape, edit });
      return injected;
    }

    function report(info, text, status) {
      if (info.kind === 'send') emit('sendResult', { text });
      else if (info.kind === 'conv') emit('conv', { id: info.id, text });
      // Everything else is reported too, so the script can learn which
      // request really carries a chat's messages.
      else if (info.kind === 'other') emit('api', { method: info.method, url: info.url, status, text: text && text.length < 3000000 ? text : '' });
    }

    // Story Manager's helper chats are left out of MiniApps' chat lists.
    let hidden = [];
    // Read at once from the site's storage: the chat list loads before the script's own storage.
    try { hidden = JSON.parse(win.localStorage.getItem('smx:hide') || doc.documentElement.getAttribute('data-smx-hide') || '[]'); } catch (e) { /* ignore */ }
    // While Story Manager creates a helper chat, announcements of new chats are
    // held back (its id is not known yet), then passed on unless they are it.
    let holdUntil = 0;
    let held = [];
    const releaseHeld = () => {
      const list = held;
      held = [];
      holdUntil = 0;
      for (const h of list) { try { h.fn.apply(h.self, h.args); } catch (e) { /* the site's own handler */ } }
    };
    doc.addEventListener('smx:hold', () => { holdUntil = Date.now() + 20000; setTimeout(() => { if (held.length && Date.now() >= holdUntil) releaseHeld(); }, 20500); });
    doc.addEventListener('smx:hide', (ev) => {
      try { hidden = JSON.parse(ev.detail); } catch (e) { /* ignore */ }
      if (held.length) {
        held = held.filter((h) => !hidden.some((id) => String(h.args[0] && h.args[0].data).toLowerCase().indexOf(id) >= 0));
        releaseHeld();
      } else holdUntil = 0;
    });
    const LIST_RE = /\/conversations\/quickAccess|\/tools\/[^/?]+\/conversations|\/projects\/[^/?]+\/conversations|\/conversations\/?(\?|$)/;
    function withoutHelpers(r) {
      if (!r.ok || !hidden.length) return r;
      return r.clone().text().then((t) => {
        let d;
        try { d = JSON.parse(t); } catch (e) { return r; }
        const here = pageChat();
        const keep = (x) => !(x && x.id && String(x.id).toLowerCase() !== here && hidden.includes(String(x.id).toLowerCase()));
        const list = Array.isArray(d) ? d : d && Array.isArray(d.items) ? d.items : null;
        if (!list) return r;
        const kept = list.filter(keep);
        if (kept.length === list.length) return r;
        if (Array.isArray(d)) d = kept;
        else {
          d.items = kept;
          if (typeof d.total === 'number') d.total = Math.max(0, d.total - (list.length - kept.length));
        }
        return new win.Response(JSON.stringify(d), { status: r.status, statusText: r.statusText, headers: r.headers });
      }).catch(() => r);
    }

    // The site must not switch to a helper chat on its own (e.g. when it hears
    // that a new chat was started). A page change the user did not just ask
    // for (no tap or key press in the last 2 seconds) is refused if it leads
    // to a helper chat, or to any chat while a helper chat is being created.
    let lastInput = 0;
    for (const t of ['pointerdown', 'touchstart', 'keydown', 'click']) {
      doc.addEventListener(t, () => { lastInput = Date.now(); }, true);
    }
    // The chat the page is on (never hidden or blocked: the site needs it).
    const pageChat = () => ((String(win.location.pathname).match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i) || [''])[0]).toLowerCase();
    const unwanted = (url) => {
      try {
        if (Date.now() - lastInput < 2000) return false;
        const u = String(url || '').toLowerCase();
        if (!/\/c\/[0-9a-f-]{36}/.test(u)) return false;
        const here = pageChat();
        if (here && u.indexOf(here) >= 0) return false; // the chat already open
        return Date.now() < holdUntil || hidden.some((id) => u.indexOf(id) >= 0);
      } catch (e) { return false; }
    };
    for (const name of ['pushState', 'replaceState']) {
      const orig = win.history[name];
      win.history[name] = expFn(function (state, title, url) {
        if (unwanted(url)) return undefined;
        return orig.apply(this, arguments);
      }, win.history);
    }

    // A chat's messages always come straight from MiniApps. MiniApps does not mark them "do not
    // store", so a phone that brings a tab back gives the page its saved copy from when the page was
    // first opened, without the replies since (seen in Diagnostics: "SAVED COPY … MISSING").
    const FRESH_RE = /\/conversations\/[0-9a-f-]{36}(\/messages[^?#]*)?([?#]|$)|\/chat-messages\//i;
    const freshOnly = (u) => { try { return /(^|\.)miniapps\.ai$/i.test(new win.URL(String(u), win.location.href).hostname) && FRESH_RE.test(String(u)); } catch (e) { return false; } };

    // --- fetch ---
    win.fetch = expFn(function (input, init) {
      let info = null;
      try {
        const fu = typeof input === 'string' ? input : (input && input.url) || String(input);
        const fm = String((init && init.method) || (input && input.method) || 'GET').toUpperCase();
        if (fm === 'GET' && freshOnly(fu) && !(init && init.cache)) { init = toPage(Object.assign({}, init, { cache: 'no-store' })); }
      } catch (e) { /* leave the request as it is */ }
      try {
        bump('fetch');
        const url = typeof input === 'string' ? input : (input && input.url) || String(input);
        const method = String((init && init.method) || (input && input.method) || 'GET').toUpperCase();
        info = classify(method, url);
        if (info) {
          if (input && typeof input === 'object' && input.headers) captureHeaders(input.headers);
          if (init) captureHeaders(init.headers);
          if (info.kind === 'send' && init && typeof init.body === 'string') {
            init = toPage(Object.assign({}, init, { body: rewriteSend(init.body) }));
          }
        }
      } catch (e) { info = null; }
      let p = origFetch(input, init);
      try {
        const u = typeof input === 'string' ? input : (input && input.url) || String(input);
        const m = String((init && init.method) || (input && input.method) || 'GET').toUpperCase();
        if (m === 'GET' && hidden.length && LIST_RE.test(u)) p = p.then(withoutHelpers);
      } catch (e) { /* leave the response as it is */ }
      if (info && (info.kind === 'send' || info.kind === 'conv')) {
        p.then((r) => (r.ok ? r.clone().text() : null))
          .then((t) => { if (t) report(info, t); })
          .catch(() => {});
      } else if (info && info.kind === 'other') {
        p.then((r) => (r.ok ? r.clone().text() : '').then((t) => report(info, t, r.status)))
          .catch(() => {});
      }
      return p;
    }, win);

    // --- XMLHttpRequest (axios etc.) ---
    const XP = win.XMLHttpRequest.prototype;
    const oOpen = XP.open;
    const oSend = XP.send;
    const oSet = XP.setRequestHeader;
    XP.open = expFn(function (method, url) {
      try { this.__smx = classify(String(method).toUpperCase(), url); } catch (e) { this.__smx = null; }
      return oOpen.apply(this, arguments);
    }, XP);
    XP.setRequestHeader = expFn(function (k, v) {
      if (this.__smx) captureHeader(k, v);
      return oSet.apply(this, arguments);
    }, XP);
    XP.send = expFn(function (body) {
      bump('xhr');
      const info = this.__smx;
      if (info) {
        try {
          if (info.kind === 'send' && typeof body === 'string') body = rewriteSend(body);
          const xhr = this;
          xhr.addEventListener('load', function () {
            try {
              const ok = xhr.status >= 200 && xhr.status < 300;
              if (!ok && info.kind !== 'other') return;
              let t = '';
              if (ok && (!xhr.responseType || xhr.responseType === 'text')) t = xhr.responseText;
              else if (ok && xhr.responseType === 'json') t = JSON.stringify(xhr.response);
              if (t || info.kind === 'other') report(info, t, xhr.status);
            } catch (e) { /* ignore */ }
          });
        } catch (e) { /* ignore */ }
      }
      return oSend.call(this, body);
    }, XP);

    // --- WebSocket (Socket.IO): the site may load and send chats over it ---
    // Socket.IO frames look like 42["event",{...}] (or 43<id>[...] for replies).
    function sioParse(data) {
      if (typeof data !== 'string') return null;
      const m = data.match(/^(4([23])(?:\/[^,]*,)?(\d*))(\[[\s\S]*\])$/);
      if (!m) return null;
      try {
        const arr = JSON.parse(m[4]);
        if (!Array.isArray(arr)) return null;
        return m[2] === '2'
          ? { prefix: m[1], event: String(arr[0]), args: arr.slice(1), ack: m[3] }
          : { prefix: m[1], event: 'reply', args: arr, ack: m[3] };
      } catch (e) { return null; }
    }

    function reportWs(dir, p) {
      let text = '';
      try { text = JSON.stringify(p.args); } catch (e) { /* ignore */ }
      emit('ws', { dir, event: p.event, ack: p.ack, text: text.length < 3000000 ? text : '' });
    }

    const onWsMessage = function (ev) {
      try {
        bump('wsIn');
        const p = sioParse(ev.data);
        if (p) reportWs('in', p);
      } catch (e) { /* ignore */ }
    };

    if (win.WebSocket && win.WebSocket.prototype) {
      const WP = win.WebSocket.prototype;
      // Live events about a helper chat (or one of Story Manager's own
      // requests, known before its chat exists) are not passed on to the site:
      // otherwise a new helper chat shows up in its lists, and the site may
      // even jump to it. Story Manager's own listener still gets them.
      const aboutHelper = (ev) => {
        try {
          const d = ev && ev.data;
          if (typeof d !== 'string' || !hidden.length || d.indexOf('42[') !== 0) return false;
          const low = d.toLowerCase();
          const path = String(win.location.pathname).toLowerCase();
          return hidden.some((id) => low.indexOf(id) >= 0 && path.indexOf(id) < 0);
        } catch (e) { return false; }
      };
      const wrapped = new WeakMap();
      const wrap = (fn) => {
        if (typeof fn !== 'function') return fn;
        if (!wrapped.has(fn)) {
          wrapped.set(fn, expFn(function (ev) {
            if (aboutHelper(ev)) return undefined;
            const d = ev && typeof ev.data === 'string' ? ev.data : '';
            if (Date.now() < holdUntil && d.indexOf('42["cu"') === 0 && d.indexOf('"conversation"') >= 0) {
              held.push({ fn, self: this, args: arguments });
              return undefined;
            }
            return fn.apply(this, arguments);
          }, win));
        }
        return wrapped.get(fn);
      };
      const oAdd = WP.addEventListener;
      const oRemove = WP.removeEventListener;
      WP.addEventListener = expFn(function (type, fn, opts) {
        return oAdd.call(this, type, type === 'message' ? wrap(fn) : fn, opts);
      }, WP);
      WP.removeEventListener = expFn(function (type, fn, opts) {
        return oRemove.call(this, type, type === 'message' && wrapped.has(fn) ? wrapped.get(fn) : fn, opts);
      }, WP);
      try {
        const om = Object.getOwnPropertyDescriptor(WP, 'onmessage');
        if (om && om.set && om.configurable) {
          Object.defineProperty(WP, 'onmessage', {
            configurable: true,
            enumerable: om.enumerable,
            get: om.get,
            set: expFn(function (fn) { om.set.call(this, wrap(fn)); }, WP),
          });
        }
      } catch (e) { /* the site keeps the unfiltered events */ }
      const oWsSend = WP.send;
      WP.send = expFn(function (data) {
        try {
          bump('wsOut');
          // Start listening to this socket the first time it sends anything.
          if (!this.__smxListening) {
            this.__smxListening = true;
            oAdd.call(this, 'message', sandboxed ? expFn(onWsMessage, win) : onWsMessage);
          }
          const p = sioParse(data);
          if (p) {
            const obj = p.args[0];
            // A chat message sent over the socket: attach the memory here too.
            if (obj && typeof obj === 'object' && Array.isArray(obj.elements) && (obj.conversationId || obj.toolId)) {
              if (injectInto(obj)) data = p.prefix + JSON.stringify([p.event].concat(p.args));
            }
            reportWs('out', p);
          }
        } catch (e) { /* ignore */ }
        return oWsSend.call(this, data);
      }, WP);
    }

    // --- RPC: lets the script call the MiniApps API with the user's session ---
    doc.addEventListener('smx:rpc', function (ev) {
      let req;
      try { req = JSON.parse(ev.detail); } catch (e) { return; }
      const headers = Object.assign({ Accept: 'application/json, text/plain, */*' }, state.headers);
      const opts = { method: req.method || 'GET', headers, credentials: 'include' };
      // Story Manager's own reads always come straight from MiniApps, never the browser's saved copy.
      opts.cache = req.cache || (opts.method === 'GET' ? 'no-store' : 'default');
      if (req.body !== undefined) {
        headers['Content-Type'] = 'application/json';
        opts.body = JSON.stringify(req.body);
      }
      // POSTs need a CSRF token; get one the way the site does if we have not seen it yet.
      const csrf = opts.method === 'GET' || state.headers['x-csrf-token']
        ? Promise.resolve()
        : origFetch(state.apiBase + '/auth/csrf', toPage({ credentials: 'include' }))
          .then((r) => r.json())
          .then((d) => { if (d && d.csrfToken) headers['x-csrf-token'] = state.headers['x-csrf-token'] = d.csrfToken; })
          .catch(() => {});
      const target = /^https:\/\/([a-z0-9-]+\.)*miniapps\.ai\//i.test(req.path) ? req.path : state.apiBase + req.path;
      csrf.then(() => origFetch(target, toPage(opts)))
        .then((r) => r.text().then((text) => emit('rpc:' + req.id, { ok: r.ok, status: r.status, text })))
        .catch((e) => emit('rpc:' + req.id, { ok: false, status: 0, text: String(e) }));
    });
  }

  // Builds the notes attached to a message from a plan (see buildPlan): the
  // story, the entries in play, entries the message mentions (while they
  // fit), then the newest reply summaries. Self-contained: the page hook gets
  // a copy of it.
  function composeMemory(plan, userText) {
    if (typeof plan === 'string') return { text: plan, names: [] };
    const mentionsKey = (text, key) => {
      const k = String(key || '').trim();
      if (k.length < 2) return false;
      const esc = k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      return new RegExp('(^|[^\\p{L}\\p{N}])' + esc + '($|[^\\p{L}\\p{N}])', 'iu').test(text);
    };
    const names = [];
    const blocks = [];
    let size = plan.head.length + (plan.tail || '').length;
    // Entries in play are always sent, but a very long one is shortened for
    // this message (its start and its newest facts) so the notes fit.
    const room = Math.max(4000, plan.budget - size);
    // Short entries go in whole; the space left is shared by the long ones.
    const space = Math.floor(room * 0.75);
    const lens = plan.core.map((e) => e.text.length).sort((a, b) => a - b);
    let share = Infinity;
    let left = space;
    for (let i = 0; i < lens.length; i++) {
      const even = Math.floor(left / (lens.length - i));
      if (lens[i] > even) { share = Math.max(1200, even); break; }
      left -= lens[i];
    }
    const trim = (t) => {
      if (t.length <= share) return t;
      const head = t.slice(0, Math.floor(share * 0.35));
      const tail = t.slice(t.length - Math.floor(share * 0.65));
      return head.slice(0, Math.max(head.lastIndexOf('\n'), 1)) + '\n[…]\n' + tail.slice(tail.indexOf('\n') + 1);
    };
    const add = (e, force) => {
      const t = '### ' + e.name + (e.kind ? ' (' + e.kind + ')' : '') + '\n' + (force ? trim(e.text) : e.text);
      if (!force && size + t.length > plan.budget) return;
      blocks.push(t);
      names.push(e.name);
      size += t.length + 2;
    };
    plan.core.forEach((e) => add(e, true));
    plan.extra.filter((e) => e.keys.some((k) => mentionsKey(userText, k))).forEach((e) => add(e, false));
    // The pinned memory message (no text of its own) fits in the others too, as far as there is room.
    if (!userText && plan.fillAll) plan.extra.filter((e) => !names.includes(e.name)).forEach((e) => add(e, false));
    const logs = [];
    for (let i = plan.log.length - 1; i >= 0; i--) {
      const t = '- ' + plan.log[i];
      if (size + t.length > plan.budget) break;
      logs.unshift(t);
      size += t.length + 1;
    }
    const parts = [];
    if (plan.head) parts.push(plan.head);
    if (blocks.length) parts.push('## ' + (plan.charTitle || 'Characters and details in play') + '\n' + blocks.join('\n\n'));
    if (plan.tail) parts.push(plan.tail);
    if (logs.length) parts.push('## Recent events in detail (oldest first)\n' + logs.join('\n'));
    if (logs.length) names.push(logs.length + ' reply summaries');
    return { text: plan.prefix + parts.join('\n\n') + plan.suffix, names };
  }

  function installPageHook() {
    const W = typeof unsafeWindow !== 'undefined' ? unsafeWindow : window;
    if (W === window) { pageHook(window, composeMemory); return; }
    if (W.__smxHooked) return;
    try {
      const s = document.createElement('script');
      s.textContent = '(' + pageHook.toString() + ')(window, ' + composeMemory.toString() + ');';
      (document.head || document.documentElement).appendChild(s);
      s.remove();
    } catch (e) { /* ignore */ }
    // Inline scripts can be blocked by a Content-Security-Policy; fall back to
    // patching the page directly through unsafeWindow.
    if (!document.documentElement || document.documentElement.getAttribute('data-smx-hook') !== '1') {
      try { pageHook(W, composeMemory); } catch (e) { console.warn('[Story Manager] could not hook the page', e); }
    }
  }

  stage = 'hooking the page';
  try { installPageHook(); } catch (e) { console.warn('[Story Manager] could not hook the page', e); }
  stage = 'loading storage';

  // ---------------------------------------------------------------------------
  // Storage
  // ---------------------------------------------------------------------------

  let hasGM = typeof GM !== 'undefined' && GM && typeof GM.getValue === 'function';
  let hasGMLegacy = typeof GM_getValue === 'function';

  // Some userscript managers never answer storage calls; fall back to the
  // browser's own storage instead of hanging.
  function withTimeout(promise, ms) {
    return Promise.race([promise, new Promise((resolve, reject) => setTimeout(() => reject(new Error('timeout')), ms))]);
  }

  // Saved data lives in Tampermonkey's storage. It is never swapped for the
  // browser's own storage (an old copy there once made a story look like a
  // helper chat and turned sync off): a slow read is waited for and tried
  // again; if it still fails, nothing is saved this visit and the panel says
  // to reload, so the real data is never overwritten with defaults.
  let storageFailed = '';
  const Store = {
    async get(key, def) {
      let raw;
      if (hasGM) {
        for (let attempt = 1; ; attempt++) {
          try { raw = await withTimeout(GM.getValue(key), 15000); break; }
          catch (e) {
            if (attempt >= 3) { storageFailed = 'could not read "' + key + '" from Tampermonkey (' + String(e.message || e) + ')'; console.warn('[Story Manager] ' + storageFailed); return def; }
          }
        }
      } else if (hasGMLegacy) raw = GM_getValue(key);
      else raw = localStorage.getItem('smx:' + key);
      if (raw === undefined || raw === null) return def;
      try { return typeof raw === 'string' ? JSON.parse(raw) : raw; } catch (e) { return def; }
    },
    async set(key, value) {
      if (storageFailed) return; // never overwrite the real data with what a failed read gave
      // Settings: another tab (or one that started before the key was entered) holds settings
      // without the API key or sync token; saving them must not wipe the ones stored here.
      // Only clearing the box in Settings removes a key.
      if (key === 'settings' && value && !value.keysCleared) {
        const old = await Store.get('settings', null).catch(() => null);
        if (old) for (const k of ['apiKey', 'githubToken', 'gistId']) if (!value[k] && old[k]) { value[k] = old[k]; if (value === settings) settings[k] = old[k]; }
      }
      if (key === 'settings' && value) delete value.keysCleared;
      const raw = JSON.stringify(value);
      try {
        if (hasGM) await withTimeout(GM.setValue(key, raw), 15000);
        else if (hasGMLegacy) GM_setValue(key, raw);
        else localStorage.setItem('smx:' + key, raw);
      } catch (e) { console.warn('[Story Manager] could not save', e); }
    },
  };

  const DEFAULT_SETTINGS = {
    provider: 'miniapps', // miniapps | gemini | anthropic | openai
    apiKey: '',
    githubToken: '',  // syncs every chat's memory to a private GitHub Gist when set
    model: '',
    baseUrl: 'https://openrouter.ai/api/v1',
    miniappsSlug: 'claude-37',
    helperRotate: 30, // start a new helper chat every N requests (0 = always the same one)
    updateEvery: 3,   // AI replies between summary requests
    holdBack: 2,      // newest AI replies left out until newer ones come (they may be redone)
    foldEvery: 9,     // AI replies between story & character updates
    chapterSize: 15,  // AI replies per chapter
    parallel: 1,      // summary requests that may run at the same time
    injectEvery: 3,   // attach memory to every Nth message (0 = never)
    detail: 'detailed', // how long summaries and entries are: standard | detailed | maximum
    logAttach: 15,    // detailed reply summaries attached to each message
    injectBudget: 16000, // most characters attached to one message
    pinMemory: true,  // keep the newest message carrying the memory pinned
    memoryMessage: true, // keep the memory in that pinned message, edited in place
    hideHelpers: true, // leave Story Manager's helper chats out of MiniApps' chat lists
    autoEnable: true, // manage new chats automatically
    newFormat: 'facts', // memory format for new stories: 'facts' or 'classic'
    director: 'lively', // "What could happen next" ideas in the pinned message: 'off', 'gentle' or 'lively'
    threadsShown: 'records', // Open Threads in the pinned message: 'records' (built from the goals) or 'keeper' (the keeper's own text)
    momentsShown: 'important', // key moments in the pinned message: 'important' or 'all'
    blockSounds: true, // keep MiniApps' own sounds from taking the phone's audio
    fixEditJump: true, // keep the chat still and the caret visible while editing a message
    buttonSide: 'right',
  };

  const DEFAULT_MODELS = {
    gemini: 'gemini-2.5-flash',
    anthropic: 'claude-haiku-5-5',
    openai: 'openai/gpt-4o-mini',
  };

  let settings = Object.assign({}, DEFAULT_SETTINGS);
  let chatIndex = [];           // ids of every chat we have state for
  let deletedChats = [];        // stories whose memory the user deleted (synced, so no device brings them back)
  // A small summary of every story (when it last changed, when it was synced, its bot, whether
  // it has a memory), so the stories need not all be loaded: only the one open is.
  let chatMeta = {};
  function noteMeta(c) {
    if (!c || !c.id) return;
    const m = { changedAt: c.changedAt || 0, syncedAt: c.syncedAt || 0, toolId: (c.tool && c.tool.toolId) || '', hasMemory: !!((c.log && c.log.length) || (c.processedIds && c.processedIds.length)) };
    const old = chatMeta[c.id];
    if (old && old.changedAt === m.changedAt && old.syncedAt === m.syncedAt && old.toolId === m.toolId && old.hasMemory === m.hasMemory) return;
    chatMeta[c.id] = m;
    Store.set('chatMeta', chatMeta);
  }
  // The bots the user writes stories with (from every story, loaded or not).
  const storyTool = (toolId) => !!toolId && Object.entries(chatMeta).some(([id, m]) => m.toolId === toolId && !helperIds.has(id)) ||
    Object.values(chats).some((c) => c.tool && c.tool.toolId === toolId && !helperIds.has(c.id));
  const chats = {};             // id -> chat state (cache)
  let currentId = null;
  const busy = {};              // id -> true while a memory update runs
  const progress = {};          // id -> { done, total } requests of the running update
  const stopRequested = {};     // id -> true when the user tapped Stop
  let activeChatId = null;      // chat whose memory is being updated right now

  function stopError() {
    const e = new Error('Stopped');
    e.stopped = true;
    return e;
  }

  function checkStop() {
    if (activeChatId && stopRequested[activeChatId]) throw stopError();
  }
  const polls = {};             // id -> poll token
  const helperIds = new Set();  // conversations created by the memory keeper itself

  function newChat(id) {
    return {
      id,
      title: '',
      enabled: settings.autoEnable,
      format: 'state',
      version: 3,
      memory: '',       // the story now: current scene, open threads, world & timeline
      entries: [],      // [{ name, kind, aliases, text, always, updated }]: characters, places, …
      ignored: [],      // lower-case names of entries the user deleted; never recreated
      // [{ id, text, facts, folded, chapter }]: a detailed summary of each AI
      // reply; folded = its facts are in the story and entries; chapter = the
      // index of the chapter it belongs to
      log: [],
      chapters: [],     // [{ title, text, ids }]: the story's history, chapter by chapter
      jobs: [],         // what the memory keeper did, newest first (Activity)
      pinned: '',
      processedIds: [],
      processedCount: 0,
      sentSinceInject: 0,
      lastUpdate: 0,
      lastError: '',
      history: [],
      knownMessages: 0,
    };
  }

  async function getChat(id, create) {
    if (chats[id]) return chats[id];
    const saved = await Store.get('chat:' + id, null);
    if (saved) {
      // Stories saved before the facts format existed stay classic until switched.
      const chat = chats[id] = toStateChat(Object.assign(newChat(id), { version: 0, format: 'classic' }, saved));
      // What it holds as stored: only a real change after this counts as newer.
      if (!chat.contentKey) chat.contentKey = contentKey(chat);
      if (chat.version < 3) await migrate(chat);
      // Stories saved by older versions get the current cleaning rules too.
      if (tidy(chat).length) await saveChat(chat);
      noteMeta(chat);
      return chats[id];
    }
    if (!create) return null;
    // A story whose memory the user deleted is not started again by itself.
    if (deletedChats.includes(id)) { chats[id] = Object.assign(newChat(id), { enabled: false, deletedByUser: true }); return chats[id]; }
    chats[id] = newChat(id);
    if (!chatIndex.includes(id)) {
      chatIndex.push(id);
      await Store.set('chatIndex', chatIndex);
    }
    await saveChat(chats[id]);
    return chats[id];
  }

  // Version 3 keeps the history in chapters instead of a "Story So Far"
  // section: the old section becomes the first chapter, and everything
  // already in the memory counts as folded into it.
  async function migrate(chat) {
    const history = sectionOf(chat.memory, 'Story So Far').trim();
    chat.chapters = chat.chapters || [];
    if (history) {
      chat.chapters.push({ title: 'The story until now', text: history, ids: chat.log.map((e) => e.id) });
      chat.memory = removeSection(chat.memory, 'Story So Far');
    }
    for (const e of chat.log) {
      e.folded = true;
      if (history) e.chapter = 0;
    }
    chat.version = 3;
    await saveChat(chat);
  }

  // fromSync: the chat was just loaded from the sync gist (not a local change).
  // What the memory holds (not when or where it was last looked at): a save
  // that changes none of it is not a newer version, so a device with an old
  // copy open cannot win the sync just by tidying or checking it.
  function contentKey(chat) {
    return hashText(JSON.stringify([chat.format, chat.memory, chat.pinned, chat.enabled, chat.title, chat.ignored, chat.chapters,
      chat.log.map((e) => [e.id, e.text, e.facts, e.records, e.folded, e.chapter, e.nofacts]),
      factsMode(chat) ? null : (chat.entries || []).map((e) => [e.name, e.kind, e.aliases, e.text, e.always]),
      chat.manualRecords, chat.hiddenRecords, chat.portraits, chat.keptMoments, chat.relMap, chat.reconRecords, chat.secretAlias, chat.commitReg, chat.commitAlias, chat.sortings, chat.commitChecked, chat.commitTier, chat.commitTierV2,
      // The story state (its history decides it: every change, edit and undo shows here), what is made
      // from it, and which device is writing — so all of it syncs, not only new replies.
      (chat.stateLog || []).length, ((chat.stateLog || [])[(chat.stateLog || []).length - 1] || {}).seenKey || '', (chat.stateLog || []).map((c) => c.run).filter((x, i, a) => a.indexOf(x) === i).join(','),
      Object.entries(chat.statePortraits || {}).map(([k, p]) => k + ':' + (p.text || '').length), chat.directorIdeas ? chat.directorIdeas.at + ':' + chat.directorIdeas.ideas.length : '',
      chat.reviewAt || 0, chat.rolesAt == null ? '' : chat.rolesAt, chat.memoryMsgHash || '', chat.awaitingRebuild ? 1 : 0, chat.writer ? chat.writer.device : '',
      // The reference files: what was read, the outline, every mark and the steering.
      chat.reference ? hashText(JSON.stringify([chat.reference.files, chat.reference.steer, Object.values(chat.reference.events).map((e) => e.id + e.status + (e.by || '')), chat.reference.arcs.length])) : '']));
  }

  // Deleting a story's memory: gone from this device, and (through the synced list) from the others
  // and from GitHub. The chat itself on MiniApps is not touched.
  async function forgetStory(id) {
    if (!deletedChats.includes(id)) { deletedChats.push(id); await Store.set('deletedChats', deletedChats); }
    delete chats[id];
    chatIndex = chatIndex.filter((x) => x !== id);
    await Store.set('chatIndex', chatIndex);
    if (chatMeta[id]) { delete chatMeta[id]; await Store.set('chatMeta', chatMeta); }
    await Store.set('chat:' + id, null);
    await Store.set('keeperTest:' + id, null);
  }
  async function saveChat(chat, fromSync) {
    if (chat.deletedByUser || deletedChats.includes(chat.id)) return; // (its memory was deleted)
    const key = contentKey(chat);
    if (fromSync) chat.contentKey = key; // as loaded from the other device: not a change made here
    else if (key !== chat.contentKey) {
      chat.contentKey = key;
      chat.changedAt = Date.now();
      // Which versions of Story Manager worked on this story, oldest first.
      const vs = chat.smVersions || (chat.smVersions = []);
      if (SM_VERSION && (!vs.length || vs[vs.length - 1].v !== SM_VERSION)) {
        vs.push({ v: SM_VERSION, at: Date.now() });
        if (vs.length > 30) vs.splice(0, vs.length - 30);
      }
    }
    // The facts format: the entries are built from the records, every time.
    if (factsMode(chat)) {
      const built = buildEntries(chat);
      // While some summaries still have no records (just switched), the
      // previous characters fill in for anyone not built from facts yet.
      if (chat.classicEntries && chat.log.some((e) => e.needsRecords && !e.records)) {
        for (const c of chat.classicEntries) if (!built.some((b) => b.name.toLowerCase() === c.name.toLowerCase() || sameButTitle(b.name, c.name))) built.push(Object.assign({}, c, { aliases: (c.aliases || []).slice(), fromClassic: true }));
      }
      chat.entries = built;
    }
    await Store.set('chat:' + chat.id, chat);
    noteMeta(chat);
    try { refreshAgo(); } catch (e) { /* the panel is not set up yet */ } // "updated … ago" shows the new time at once
    publishInjectMap();
    if (!fromSync) scheduleSync();
    schedulePinned(chat);
  }

  // The pinned memory message always follows the memory: whatever changed it
  // (an update, a tidy-up, an edit, Undo, a sync from another device), the
  // message is rewritten soon after, once no update is running.
  const pinnedTimers = {};
  function schedulePinned(chat, delay = 4000) {
    if (!chat.pinnedMemoryId || !settings.memoryMessage || !settings.pinMemory) return;
    clearTimeout(pinnedTimers[chat.id]);
    pinnedTimers[chat.id] = setTimeout(() => {
      if (busy[chat.id]) { schedulePinned(chat, 10000); return; }
      // Not while the page is still starting (MiniApps may still be logging in).
      if (performance.now() < 15000 * TIME_SCALE) { schedulePinned(chat, 5000); return; }
      refreshMemoryMessage(chat).catch(() => {});
    }, delay * TIME_SCALE);
  }

  // ---------------------------------------------------------------------------
  // Sync between devices: each chat's memory is kept in a private GitHub Gist
  // ("Story Manager sync", one file per chat). Changes are saved there a few
  // seconds after they happen; every couple of minutes, and when a chat is
  // opened, newer copies from other devices are loaded. The newest copy wins.
  // ---------------------------------------------------------------------------

  const GIST_DESC = 'Story Manager sync (private; memory of your MiniApps chats)';
  const sync = { state: 'off', at: 0, error: '', timer: null, running: null };

  function gh(method, path, body) {
    return requestJSON(method, 'https://api.github.com' + path, {
      Accept: 'application/vnd.github+json',
      Authorization: 'Bearer ' + settings.githubToken.trim(),
      'Content-Type': 'application/json',
    }, body);
  }

  async function syncGist() {
    if (settings.gistId) return settings.gistId;
    for (let page = 1; page <= 5; page++) {
      const list = await gh('GET', '/gists?per_page=100&page=' + page);
      const found = (list || []).find((g) => g && g.description === GIST_DESC);
      if (found) { settings.gistId = found.id; break; }
      if (!list || list.length < 100) break;
    }
    if (!settings.gistId) {
      const made = await gh('POST', '/gists', { description: GIST_DESC, public: false,
        files: { 'README.md': { content: 'Saved by the Story Manager userscript so its memories are the same on all your devices. Do not edit by hand.' } } });
      settings.gistId = made.id;
    }
    await Store.set('settings', settings);
    return settings.gistId;
  }


  // Settings that follow the user between devices (the memory keeper and how
  // it works). The GitHub token, the button position and API keys stay on
  // each device.
  const SHARED_SETTINGS = ['provider', 'model', 'miniappsSlug', 'detail', 'holdBack', 'updateEvery', 'foldEvery', 'chapterSize', 'parallel', 'helperRotate',
    'injectEvery', 'injectBudget', 'logAttach', 'pinMemory', 'memoryMessage', 'hideHelpers', 'autoEnable', 'newFormat', 'blockSounds', 'momentsShown', 'threadsShown', 'director'];
  function sharedSettings() {
    const v = {};
    for (const k of SHARED_SETTINGS) if (settings[k] !== undefined) v[k] = settings[k];
    return v;
  }

  // Is this story, as it is now and fully built, saved on GitHub? A plain yes, or no and why.
  function onGitHub(chat) {
    if (!settings.githubToken || !settings.githubToken.trim()) return { yes: false, why: 'sync is off' };
    if (storageFailed) return { yes: false, why: 'saved data could not be read' };
    if (busy[chat.id]) return { yes: false, why: 'still updating' };
    if (chat.awaitingRebuild) return { yes: false, why: 'waiting for a rebuild' };
    const hold = Math.max(0, Number(settings.holdBack) || 0);
    const waiting = waitingReplies(chat) - hold;
    if (waiting > 0) return { yes: false, why: waiting + ' repl' + (waiting === 1 ? 'y' : 'ies') + ' not read yet' };
    if (sync.state === 'error') return { yes: false, why: 'the last sync failed' };
    if ((chat.changedAt || 0) > (chat.syncedAt || 0)) return { yes: false, why: sync.running ? 'uploading' : 'changes waiting to upload' };
    return { yes: true, why: '' };
  }
  function scheduleSync() {
    if (!settings.githubToken || !settings.githubToken.trim()) return;
    clearTimeout(sync.timer);
    sync.timer = setTimeout(() => runSync().catch(() => {}), 8000 * TIME_SCALE);
  }

  // Loads newer chats from the gist, then saves chats changed here.
  async function runSync() {
    if (storageFailed) return; // saved data could not be read: never upload or load over it
    if (!settings.githubToken || !settings.githubToken.trim()) { sync.state = 'off'; return; }
    if (sync.running) return sync.running;
    sync.running = (async () => {
      try {
        let id = await syncGist();
        let gist;
        try {
          gist = await gh('GET', '/gists/' + id);
        } catch (e) {
          if (!/HTTP 404/.test(String(e.message))) throw e;
          settings.gistId = '';          // deleted on GitHub: make a new one
          id = await syncGist();
          gist = await gh('GET', '/gists/' + id);
        }
        // A big gist comes with some files' content cut off or missing (GitHub
        // limits the total): those are read from raw_url instead.
        const readFile = async (f) => (f.truncated || !f.content) && f.raw_url ? requestJSON('GET', f.raw_url, {}, undefined) : JSON.parse(f.content);
        // Which stories changed on GitHub (index.json; an older gist without it: every file is read).
        let remoteIndex = null;
        try { remoteIndex = gist.files['index.json'] ? await readFile(gist.files['index.json']) : null; } catch (e) { /* read them all */ }
        // Stories deleted on any device: dropped here too.
        let remoteDeleted = [];
        try { remoteDeleted = gist.files['deleted.json'] ? (await readFile(gist.files['deleted.json'])) || [] : []; } catch (e) { /* none */ }
        for (const cid of remoteDeleted) if (typeof cid === 'string' && !deletedChats.includes(cid)) await forgetStory(cid);
        const remote = {};
        for (const [name, f] of Object.entries(gist.files || {})) {
          const m = name.match(/^chat-([0-9a-f-]+)\.json$/i);
          if (!m || deletedChats.includes(m[1])) continue;
          const known = chatMeta[m[1]];
          if (remoteIndex && known && (remoteIndex[m[1]] || 0) <= (known.changedAt || 0)) continue; // (not newer: not downloaded)
          // Big files come without their content: it is read from raw_url.
          try { remote[m[1]] = await readFile(f); } catch (e) { /* unreadable: skip */ }
        }
        // Helper chats from every device, so all of them stay hidden everywhere.
        let remoteHelpers = [];
        try { remoteHelpers = gist.files['helpers.json'] ? (await readFile(gist.files['helpers.json'])) || [] : []; } catch (e) { /* ignore */ }
        let remoteNot = [];
        try { remoteNot = gist.files['not-helpers.json'] ? (await readFile(gist.files['not-helpers.json'])) || [] : []; } catch (e) { /* ignore */ }
        for (const h of remoteNot) if (typeof h === 'string' && !notHelpers.includes(h)) await notHelper(h);
        for (const h of remoteHelpers) if (typeof h === 'string' && !helperAll.includes(h)) rememberHelper(h);
        // Settings: the newest saved settings, from whichever device.
        let remoteSettings = null;
        try { remoteSettings = gist.files['settings.json'] ? await readFile(gist.files['settings.json']) : null; } catch (e) { /* ignore */ }
        sync.remoteSettings = remoteSettings ? { at: remoteSettings.at || 0, keeper: remoteSettings.values ? (remoteSettings.values.provider === 'miniapps' ? remoteSettings.values.miniappsSlug : remoteSettings.values.provider) : '?' } : null;
        let settingsLoaded = false;
        if (remoteSettings && remoteSettings.values && (remoteSettings.at || 0) > (settings.settingsAt || 0)) {
          for (const k of SHARED_SETTINGS) if (remoteSettings.values[k] !== undefined) settings[k] = remoteSettings.values[k];
          settings.settingsAt = remoteSettings.at;
          await Store.set('settings', settings);
          toolCache = null;
          publishSounds();
          settingsLoaded = true;
        }
        // Newer on GitHub: load it (unless the memory is being updated here).
        let loaded = 0;
        for (const [cid, r] of Object.entries(remote)) {
          if (!r || !r.id || busy[cid]) continue;
          // The newest real change wins (a device that only looked at or tidied
          // an old copy has not changed it, so it cannot win: see contentKey).
          const localAt = chats[cid] ? chats[cid].changedAt || 0 : chatMeta[cid] ? chatMeta[cid].changedAt || 0 : (await getChat(cid, false) || {}).changedAt || 0;
          if (localAt >= (r.changedAt || 0)) continue;
          // Updated in place, so an open panel keeps working on the same chat.
          const fresh = toStateChat(Object.assign(newChat(cid), { format: 'classic' }, r, { id: cid, syncedAt: r.changedAt || 0 }));
          if (chats[cid]) { for (const k of Object.keys(chats[cid])) delete chats[cid][k]; Object.assign(chats[cid], fresh); } else chats[cid] = fresh;
          if (!chatIndex.includes(cid)) { chatIndex.push(cid); await Store.set('chatIndex', chatIndex); }
          await saveChat(chats[cid], true);
          loaded++;
        }
        // Changed here since the last save to GitHub: save them.
        const files = {};
        for (const cid of chatIndex) {
          const meta = chatMeta[cid];
          if (!chats[cid] && meta && (meta.changedAt || 0) <= (meta.syncedAt || 0)) continue; // (unchanged here: not loaded)
          const c = chats[cid] || await getChat(cid, false);
          if (!c || busy[cid] || (c.changedAt || 0) <= (c.syncedAt || 0)) continue;
          const r = remote[cid];
          if (r && (r.changedAt || 0) > (c.changedAt || 0)) continue;
          files['chat-' + cid + '.json'] = { content: JSON.stringify(Object.assign({}, c, { syncedAt: undefined })) };
        }
        if (helperAll.some((h) => !remoteHelpers.includes(h)) || remoteHelpers.some((h) => notHelpers.includes(h))) files['helpers.json'] = { content: JSON.stringify(helperAll) };
        // Deleted stories: their files removed from GitHub, and the list kept there for the other devices.
        for (const cid of deletedChats) if (gist.files && gist.files['chat-' + cid + '.json']) files['chat-' + cid + '.json'] = null;
        if (deletedChats.some((x) => !remoteDeleted.includes(x))) files['deleted.json'] = { content: JSON.stringify([...new Set(remoteDeleted.concat(deletedChats))]) };
        // The index: when each story last changed (so other devices download only newer ones).
        const index = {};
        for (const cid of chatIndex) { const at = chats[cid] ? chats[cid].changedAt : chatMeta[cid] && chatMeta[cid].changedAt; if (at) index[cid] = Math.max(at, (remoteIndex && remoteIndex[cid]) || 0); }
        for (const [cid, at] of Object.entries(remoteIndex || {})) if (!(cid in index) && !deletedChats.includes(cid)) index[cid] = at;
        if (JSON.stringify(index) !== JSON.stringify(remoteIndex)) files['index.json'] = { content: JSON.stringify(index) };
        if (notHelpers.some((h) => !remoteNot.includes(h))) files['not-helpers.json'] = { content: JSON.stringify(notHelpers) };
        if ((settings.settingsAt || 0) > ((remoteSettings && remoteSettings.at) || 0)) files['settings.json'] = { content: JSON.stringify({ at: settings.settingsAt, values: sharedSettings() }) };
        const names = Object.keys(files).filter((n) => /^chat-/.test(n) && files[n]);
        if (Object.keys(files).length) {
          await gh('PATCH', '/gists/' + id, { files });
          if (files['settings.json']) sync.remoteSettings = { at: settings.settingsAt, keeper: settings.provider === 'miniapps' ? settings.miniappsSlug : settings.provider };
          for (const n of names) {
            const c = chats[n.slice(5, -5)];
            if (c) { c.syncedAt = c.changedAt; await Store.set('chat:' + c.id, c); noteMeta(c); }
          }
        }
        sync.state = 'ok';
        sync.at = Date.now();
        sync.error = '';
        if (names.length) renderPanel();
        if (loaded) { if (currentId && remote[currentId]) toast('Loaded the newer memory from your other device'); renderPanel(); }
        // Redrawn at once, so the Settings form shows them (and cannot save the old values back).
        if (settingsLoaded) { toast('Loaded your settings from your other device'); renderPanel(true); }
      } catch (e) {
        sync.state = 'error';
        sync.error = String(e.message || e).slice(0, 200);
        try { renderPanel(); } catch (x) { /* the panel is not set up yet */ }
      } finally {
        sync.running = null;
      }
    })();
    return sync.running;
  }
  setInterval(() => { if (!anyBusy()) runSync().catch(() => {}); }, 120000);

  // <state-core>
  // ---------------------------------------------------------------------------
  // The story state
  // ---------------------------------------------------------------------------
  // The state is the result of replaying its changes in order (the history, chat.stateLog):
  // nothing is stored that the history cannot rebuild, so a rewind to any reply needs no
  // keeper request.

  // Lasting things about a character. "Trait" fields need evidence from two different replies
  // before they count (one odd reaction is a moment, not a personality); the others are facts.
  const LASTING_FIELDS = ['basics', 'appearance', 'personality', 'values', 'motivations', 'fears', 'conflicts', 'style', 'patterns', 'skills', 'likes', 'dislikes', 'boundaries', 'backstory'];
  const TRAIT_FIELDS = new Set(['personality', 'values', 'motivations', 'fears', 'conflicts', 'style', 'patterns']); // (see established)
  // How they are now (each holds one current value, replaced when it changes).
  const NOW_FIELDS = ['where', 'doing', 'feeling', 'wants'];
  // Fields with one value (set replaces it); the rest are lists of items (note adds, drop retires).
  const SINGLE_FIELDS = new Set(['basics', 'appearance'].concat(NOW_FIELDS));
  const CHAR_FIELDS = new Set(LASTING_FIELDS.concat(NOW_FIELDS, ['development']));
  const CHAR_KINDS = new Set(['person', 'place', 'group', 'item', 'creature', 'other']);
  // One character's own view of another.
  const VIEW_PARTS = new Set(['feelings', 'trust', 'thinks', 'intends']);
  const GROUP_PARTS = new Set(['dynamic', 'roles', 'agreements', 'tensions', 'plans']);
  const THREAD_KINDS = new Set(['goal', 'promise', 'appointment', 'mystery']);
  const THREAD_LEVELS = new Set(['major', 'minor', 'routine']);
  const THREAD_STATUS = new Set(['active', 'waiting', 'done', 'failed', 'cancelled']); // ("dormant" is not set: see threadStatus)
  // "ended": a thread that belonged to a scene, closed by itself when that scene ended (never set by hand).
  const CLOSED_STATUS = new Set(['done', 'failed', 'cancelled', 'ended']);
  // How long a thread lives: for this scene only (a passing want inside it), or for the story.
  const THREAD_SCOPES = new Set(['scene', 'story']);
  const INFO_TYPES = new Set(['event', 'intention', 'belief', 'suspicion', 'hypothetical']);
  const CERTAINTY = new Set(['explicit', 'inferred', 'uncertain']);
  const KNOW_KINDS = new Set(['knows', 'suspects', 'believes']);
  const EDIT_MODES = new Set(['correction', 'locked']);
  // A thread untouched this many replies is shown as dormant (never closed for it).
  const DORMANT_AFTER = 50;

  function emptyState() {
    return { v: 1, chars: {}, groups: {}, threads: {}, secrets: {}, bonds: {}, world: {}, moments: [], rules: [], seen: {},
      // The story clock: story day (1 = the day the story starts), the date once the story gives one,
      // the part of the day (or an exact time), and how sure it is. "days" maps replies to story days.
      clock: { day: 1, date: null, part: null, time: null, certainty: 'unknown', at: 0 }, days: [{ at: 0, day: 1 }] };
  }
  // ---- The story clock (code does the arithmetic; the keeper only says what the story did) ----
  const DAY_PARTS = ['dawn', 'morning', 'midday', 'afternoon', 'evening', 'night', 'late night'];
  const TIME_KINDS = new Set(['set', 'advance', 'flashback']);
  const partRank = (p) => DAY_PARTS.indexOf(p);
  const isDate = (d) => typeof d === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(d) && !isNaN(Date.parse(d + 'T00:00:00Z'));
  const addDays = (d, n) => { const t = new Date(d + 'T00:00:00Z'); t.setUTCDate(t.getUTCDate() + n); return t.toISOString().slice(0, 10); };
  const daysBetween = (a, b) => Math.round((Date.parse(b + 'T00:00:00Z') - Date.parse(a + 'T00:00:00Z')) / 86400000);
  const weekday = (d) => ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'][new Date(d + 'T00:00:00Z').getUTCDay()];
  const partOfClock = (hhmm) => { const h = Number(String(hhmm).split(':')[0]); return h < 5 ? 'late night' : h < 8 ? 'dawn' : h < 11 ? 'morning' : h < 14 ? 'midday' : h < 17 ? 'afternoon' : h < 21 ? 'evening' : 'night'; };
  // The story day a reply happened on (from the clock's history).
  function storyDayOf(s, at) {
    let day = 1;
    for (const x of (s.days || [])) if (x.at <= at) day = x.day; else break;
    return day;
  }
  // "today", "yesterday", "3 days ago" — always computed, never written by the keeper.
  function agoText(s, at) {
    const n = ((s.clock || {}).day || 1) - storyDayOf(s, at);
    return n <= 0 ? 'today' : n === 1 ? 'yesterday' : n < 14 ? n + ' days ago' : n < 60 ? Math.round(n / 7) + ' weeks ago' : Math.round(n / 30) + ' months ago';
  }
  // ---- The schedule: when a thread is due (code works out due today / overdue / upcoming) ----
  const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
  const REPEATS = new Set(['daily', 'weekly']);
  const SCHEDULE_KEYS = ['dueDate', 'inDays', 'within', 'repeat', 'weekday', 'condition'];
  // The due fields a change gives, turned into the thread's schedule (at the clock as it is now).
  function makeDue(s, c, old) {
    const cl = s.clock || { day: 1 };
    const d = Object.assign({}, old || {});
    if (c.dueDate) { d.date = c.dueDate; d.day = cl.date ? cl.day + daysBetween(cl.date, c.dueDate) : null; delete d.condition; }
    if (Number(c.inDays) > 0) { d.day = cl.day + Number(c.inDays); d.date = cl.date ? addDays(cl.date, Number(c.inDays)) : null; delete d.condition; }
    if (Number(c.within) > 0) { d.day = cl.day + Number(c.within); d.date = cl.date ? addDays(cl.date, Number(c.within)) : null; d.deadline = true; delete d.condition; }
    if (c.repeat) d.repeat = c.repeat;
    if (c.weekday) d.weekday = c.weekday;
    if (c.condition) d.condition = String(c.condition);
    return d;
  }
  // When a thread is due, against the clock now: { when: text, state: 'today'|'overdue'|'soon'|'later'|'waiting', days }.
  function dueStatus(s, t) {
    const d = t.due;
    if (!d) return null;
    const cl = s.clock || { day: 1 };
    const dateOf = (n) => (cl.date ? addDays(cl.date, n) : null);
    const label = (n) => { const dt = dateOf(n); return dt ? weekday(dt) + ' ' + Number(dt.slice(8)) + ' ' + ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][Number(dt.slice(5, 7)) - 1] : 'story day ' + (cl.day + n); };
    if (d.repeat === 'daily') return { when: 'every day', state: 'today', days: 0 };
    if (d.repeat === 'weekly') {
      const wd = d.weekday || (d.date ? weekday(d.date) : null);
      if (!wd) return { when: 'every week', state: 'later', days: null };
      if (!cl.date) return { when: 'every ' + wd, state: 'later', days: null };
      const n = (WEEKDAYS.indexOf(wd) - new Date(cl.date + 'T00:00:00Z').getUTCDay() + 7) % 7;
      return { when: 'every ' + wd + (n === 0 ? ' — today' : n === 1 ? ' — tomorrow' : ' — next ' + label(n)), state: n === 0 ? 'today' : n <= 2 ? 'soon' : 'later', days: n };
    }
    const day = d.day != null ? d.day : d.date && cl.date ? cl.day + daysBetween(cl.date, d.date) : null;
    if (day == null) return d.condition ? { when: 'once ' + d.condition, state: 'waiting', days: null } : d.date ? { when: 'on ' + d.date, state: 'later', days: null } : null;
    const n = day - cl.day;
    if (n === 0) return { when: (d.deadline ? 'deadline ' : 'due ') + 'today', state: 'today', days: 0 };
    if (n < 0) return { when: (-n) + (n === -1 ? ' day' : ' days') + ' overdue (outcome unknown)', state: 'overdue', days: n };
    return { when: d.deadline ? 'within ' + (n === 1 ? '1 day' : n + ' days') + ' (by ' + label(n) + ')' : (n === 1 ? 'tomorrow' : 'in ' + n + ' days') + ' (' + label(n) + ')', state: n <= 3 ? 'soon' : 'later', days: n };
  }
  // The clock in words: "Saturday 14 June 2025, late morning (story day 47)".
  function clockText(s) {
    const c = s.clock || {};
    const when = c.date ? weekday(c.date) + ' ' + Number(c.date.slice(8)) + ' ' + ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'][Number(c.date.slice(5, 7)) - 1] + ' ' + c.date.slice(0, 4) : '';
    const tod = c.time ? c.time : c.part || '';
    return [when, tod].filter(Boolean).join(', ') + (when || tod ? ' ' : '') + '(story day ' + (c.day || 1) + (c.certainty === 'exact' ? '' : c.certainty === 'approx' ? ', approximate' : '') + ')';
  }
  const normText = (t) => String(t == null ? '' : t).toLowerCase().replace(/[’‘`]/g, "'").replace(/[“”]/g, '"').replace(/[^\p{L}\p{N}'" ]+/gu, ' ').replace(/\s+/g, ' ').trim();
  const slug = (t) => normText(t).replace(/['"]/g, '').split(' ').filter(Boolean).slice(0, 5).join('-').slice(0, 40) || 'item';
  function newId(taken, base) {
    let id = slug(base), i = 2;
    while (taken[id]) id = slug(base) + '-' + i++;
    return id;
  }
  const bondKey = (a, b) => [a, b].sort().join('|');
  // A trait counts when the story states it, when two different replies showed it, or when the
  // user set it; one the keeper only inferred from a single reaction does not count yet.
  const established = (item) => item.by === 'user' || item.certainty !== 'inferred' || new Set(item.from).size >= 2;

  // How a thread stands now: a long-untouched open one is dormant (still listed, never closed for it).
  function threadStatus(t, now) {
    if (CLOSED_STATUS.has(t.status) || t.status === 'waiting') return t.status;
    const last = Math.max(t.openedAt || 0, ...(t.steps || []).map((s) => s.at || 0));
    return now - last >= DORMANT_AFTER && t.level !== 'major' ? 'dormant' : t.status;
  }

  // Why a change is refused ('' = fine). ctx: { maxAt, replyText(at) }.
  function changeProblem(s, c, ctx) {
    const by = c.by === 'user' ? 'user' : 'keeper';
    const type = c.type || 'event';
    const cert = c.certainty || 'explicit';
    if (!c || typeof c.op !== 'string') return 'not a change';
    if (!Number.isInteger(c.at) || c.at < 0 || (ctx.maxAt != null && c.at > ctx.maxAt)) return 'no valid reply given';
    if (!INFO_TYPES.has(type)) return 'unknown information type "' + type + '"';
    if (!CERTAINTY.has(cert)) return 'unknown certainty "' + cert + '"';
    if (by === 'user' && c.mode && !EDIT_MODES.has(c.mode)) return 'unknown edit mode';
    if (type === 'hypothetical') return 'only talked about as a possibility';
    const event = type === 'event' && cert !== 'uncertain';
    const quoteOk = () => by === 'user' || (c.quote && ctx.replyText && normText(ctx.replyText(c.at)).includes(normText(c.quote)) && normText(c.quote).length >= 8);
    const ch = (id) => s.chars[id];
    // The keeper may not touch what the user locked; a user correction may only change with something newer.
    const guarded = (item) => {
      if (!item || by === 'user' || item.by !== 'user') return '';
      if (item.mode === 'locked') return 'locked by you';
      return c.at > (item.at || 0) ? '' : 'you corrected this; only something newer in the story can change it';
    };
    switch (c.op) {
      case 'addChar':
        if (!c.name || !String(c.name).trim()) return 'no name';
        if (c.kind && !CHAR_KINDS.has(c.kind)) return 'unknown kind "' + c.kind + '"';
        if (Object.values(s.chars).some((x) => [x.name].concat(x.aliases).some((n) => normText(n) === normText(c.name)))) return 'already exists';
        return type === 'event' || type === 'belief' ? '' : 'not a real character';
      case 'alias': case 'rename':
        if (!ch(c.char)) return 'no such character';
        if (!(c.name && String(c.name).trim())) return 'no name';
        // A name they already go by does not become their main name (a title or role the story uses
        // for them is an alias; renaming is for a real name coming out).
        if (c.op === 'rename' && by !== 'user' && ch(c.char).aliases.some((a) => normText(a) === normText(c.name))) return 'already one of their other names (an alias, not a new name)';
        return guarded(ch(c.char).nameBy);
      case 'set': case 'note': case 'drop': {
        const x = ch(c.char);
        if (!x) return 'no such character';
        if (!CHAR_FIELDS.has(c.field)) return 'unknown field "' + c.field + '"';
        if (c.op === 'set' && !SINGLE_FIELDS.has(c.field)) return '"' + c.field + '" is a list: use note';
        if (c.op === 'note' && SINGLE_FIELDS.has(c.field)) return '"' + c.field + '" has one value: use set';
        if (c.op !== 'drop' && !c.item && !String(c.text || '').trim()) return 'no text';
        if (NOW_FIELDS.includes(c.field)) { if (c.field !== 'wants' && type === 'intention') return 'a plan, not how things are'; }
        else if (!event && by !== 'user') return 'lasting things need something that happened';
        const items = x.fields[c.field] || [];
        if (c.op === 'drop') {
          // (On a one-value field, "drop" means its current value is no longer true.)
          const it = SINGLE_FIELDS.has(c.field) && !c.item ? items.find((i) => !i.retired) : items.find((i) => i.id === c.item && !i.retired);
          return it ? guarded(it) : 'no such item';
        }
        if (c.op === 'note' && c.item && !c.text) { const it = items.find((i) => i.id === c.item && !i.retired); if (!it) return 'no such item'; }
        if (c.op === 'set') { const cur = items.find((i) => !i.retired); if (cur) return guarded(cur); }
        return '';
      }
      case 'view':
        if (!ch(c.from) || !ch(c.to) || c.from === c.to) return 'no such pair of characters';
        if (!VIEW_PARTS.has(c.part)) return 'unknown part "' + c.part + '"';
        if (type === 'intention' && c.part !== 'intends') return 'a plan, not a feeling';
        return String(c.text || '').trim() ? guarded(((s.chars[c.from].views[c.to] || {})[c.part])) : 'no text';
      case 'bond':
        if (!ch(c.a) || !ch(c.b) || c.a === c.b) return 'no such pair of characters';
        if (c.part !== 'history' && c.part !== 'stands') return 'unknown part "' + c.part + '"';
        if (!event && by !== 'user') return 'shared history needs something that happened';
        return String(c.text || '').trim() ? guarded(c.part === 'stands' ? (s.bonds[bondKey(c.a, c.b)] || {}).stands : null) : 'no text';
      case 'addGroup':
        if (!String(c.name || '').trim()) return 'no name';
        return (c.members || []).every((m) => ch(m)) ? '' : 'a member is not a known character';
      case 'group':
        if (!s.groups[c.group]) return 'no such group';
        if (!GROUP_PARTS.has(c.part)) return 'unknown part "' + c.part + '"';
        return String(c.text || '').trim() ? '' : 'no text';
      case 'joinAll':
        if (!s.groups[c.group]) return 'no such group';
        return (c.chars || []).every((m) => ch(m)) ? '' : 'a member is not a known character';
      case 'join': case 'leave':
        if (!s.groups[c.group]) return 'no such group';
        if (!ch(c.char)) return 'no such character';
        return event || by === 'user' ? '' : 'needs something that happened';
      case 'schedule':
        if (!s.threads[c.thread]) return 'no such thread';
        if (s.threads[c.thread].by === 'user' && s.threads[c.thread].mode === 'locked' && by !== 'user') return 'locked by you';
        // falls through to the schedule's own checks
      case 'addThread':
        if (c.dueDate && !isDate(c.dueDate)) return 'not a date (YYYY-MM-DD)';
        if (c.repeat && !REPEATS.has(c.repeat)) return 'unknown repeat "' + c.repeat + '"';
        if (c.weekday && !WEEKDAYS.includes(c.weekday)) return 'unknown weekday "' + c.weekday + '"';
        if (c.op === 'schedule') return SCHEDULE_KEYS.some((k) => c[k]) ? '' : 'no schedule given';
        if (!THREAD_KINDS.has(c.kind || 'goal')) return 'unknown kind "' + c.kind + '"';
        if (c.scope && !THREAD_SCOPES.has(c.scope)) return 'unknown scope "' + c.scope + '"';
        if (c.level && !THREAD_LEVELS.has(c.level)) return 'unknown level "' + c.level + '"';
        if (!(c.owners || []).length || !c.owners.every((o) => ch(o))) return 'its owner is not a known character';
        if (!String(c.text || '').trim()) return 'no text';
        if (type === 'hypothetical' || (cert === 'uncertain' && by !== 'user')) return 'not a real plan';
        return '';
      case 'step': {
        const t = s.threads[c.thread];
        if (!t) return 'no such thread';
        if (CLOSED_STATUS.has(t.status)) return 'the thread is already closed';
        if (!event && by !== 'user') return 'a step needs something that happened';
        if (c.at < (t.openedAt || 0)) return 'before the thread existed';
        return String(c.text || '').trim() ? '' : 'no text';
      }
      case 'status': {
        const t = s.threads[c.thread];
        if (!t) return 'no such thread';
        if (!THREAD_STATUS.has(c.status)) return 'unknown status "' + c.status + '"';
        if (t.by === 'user' && t.mode === 'locked' && by !== 'user') return 'locked by you';
        if (CLOSED_STATUS.has(c.status)) {
          if (!event && by !== 'user') return 'only something that happened closes a thread (this was ' + type + (cert === 'uncertain' ? ', uncertain' : '') + ')';
          if (c.at < (t.openedAt || 0) && by !== 'user') return 'the evidence is from before the thread was opened';
          if (!quoteOk()) return c.quote ? 'the quote is not in that reply' : 'no quote from the reply';
        }
        return '';
      }
      case 'addSecret':
        if (!ch(c.owner) && !s.groups[c.owner]) return 'its owner is not a known character or group';
        if ((c.knowers || []).some((k) => !ch(k))) return 'someone who knows it is not a known character';
        return String(c.text || '').trim() ? '' : 'no text';
      case 'knows': {
        const sec = s.secrets[c.secret];
        if (!sec) return 'no such secret';
        if (!ch(c.who)) return 'no such character';
        const kind = c.kind || 'knows';
        if (!KNOW_KINDS.has(kind)) return 'unknown kind "' + kind + '"';
        if (kind === 'knows') {
          if (!event && by !== 'user') return 'knowing needs something that happened';
          if (!quoteOk()) return c.quote ? 'the quote is not in that reply' : 'no quote from the reply';
          if ((sec.knows[c.who] || {}).kind === 'knows' && by !== 'user') return 'already knows';
        }
        return '';
      }
      case 'moment':
        if (!(c.who || []).length || !c.who.every((w) => ch(w))) return 'someone in it is not a known character';
        if (!event && by !== 'user') return 'a moment needs something that happened';
        if (c.level && !THREAD_LEVELS.has(c.level)) return 'unknown level "' + c.level + '"';
        return String(c.text || '').trim() ? '' : 'no text';
      case 'momentAfter':
        if (!s.moments.some((m) => m.id === c.moment)) return 'no such moment';
        return ['impact', 'consequence', 'resolution', 'lingering'].includes(c.part) && String(c.text || '').trim() ? '' : 'unknown part or no text';
      case 'world':
        if (!String(c.key || '').trim() || !String(c.text || '').trim()) return 'no key or text';
        return guarded(s.world[slug(c.key)]);
      case 'worldDrop':
        return s.world[slug(c.key)] ? guarded(s.world[slug(c.key)]) : 'no such world fact';
      case 'merge':
        if (c.kind === 'thread') {
          const a = s.threads[c.from], b = s.threads[c.into];
          if (!a || !b || a === b) return 'no such pair of threads';
          // The same plan of the same people — or of a group that includes the other's people (Ana's plan
          // and Ana and Bo's plan for the same thing). Threads of different people stay separate.
          const inA = (x) => a.owners.includes(x), inB = (x) => b.owners.includes(x);
          if (!a.owners.every(inB) && !b.owners.every(inA)) return 'two people\'s separate threads are never merged';
          return '';
        }
        if (c.kind === 'char') {
          const a = ch(c.from), b = ch(c.into);
          if (!a || !b || a === b) return 'no such pair of characters';
          return a.kind === b.kind ? '' : 'not the same kind of thing';
        }
        return 'unknown kind "' + c.kind + '"';
      case 'rule':
        if (by !== 'user') return 'only you set rules';
        return String(c.text || '').trim() ? '' : 'no text';
      case 'newScene':
        return c.at >= ((s.scene || {}).at || 0) ? '' : 'before the current scene began';
      case 'time': {
        const k = c.kind || 'advance';
        if (!TIME_KINDS.has(k)) return 'unknown time change "' + k + '"';
        if (k === 'flashback') return '';
        if (c.date && !isDate(c.date)) return 'not a date (YYYY-MM-DD)';
        if (c.part && partRank(c.part) < 0) return 'unknown part of the day "' + c.part + '"';
        if (c.time && !/^([01]?\d|2[0-3]):[0-5]\d$/.test(c.time)) return 'not a time (HH:MM)';
        if ((Number(c.days) || 0) < 0 || (Number(c.hours) || 0) < 0) return 'time going backwards';
        if (by === 'user') return '';
        // Time never goes backwards unless it is a flashback (or the user says so).
        const cl = s.clock || {};
        if (k === 'set' && c.date && cl.date && c.date < cl.date) return 'time going backwards (an earlier date than the story is at)';
        const part = c.part || (c.time ? partOfClock(c.time) : null);
        const sameDay = k === 'set' ? !c.date || c.date === cl.date : !(Number(c.days) || 0) && (Number(c.hours) || 0) < 12;
        if (sameDay && part && cl.part && partRank(part) < partRank(cl.part)) return 'time going backwards (an earlier time of day on the same day; the next day is an "advance" of days 1)';
        return '';
      }
      case 'secretText':
        if (by !== 'user') return 'only you reword a secret';
        return s.secrets[c.secret] && String(c.text || '').trim() ? '' : 'no such secret or no text';
      case 'unknow':
        if (by !== 'user') return 'only you take someone off a secret';
        if (!s.secrets[c.secret]) return 'no such secret';
        if (s.secrets[c.secret].owner === c.who) return 'it is their own secret';
        return s.secrets[c.secret].knows[c.who] ? '' : 'they are not listed';
      case 'romance':
        if (!ch(c.char)) return 'no such character';
        return by !== 'user' && s.chars[c.char].romanceBy === 'user' ? 'you set this yourself' : '';
      case 'mc':
        if (!ch(c.char)) return 'no such character';
        return by !== 'user' && s.mc && s.mc.by === 'user' ? 'you set the main character yourself' : '';
      case 'ruleDrop':
        if (by !== 'user') return 'only you change rules';
        return s.rules.some((r) => normText(r.text) === normText(c.text)) ? '' : 'no such rule';
      case 'retext': {
        if (by !== 'user') return 'only you reword a thread';
        const t = s.threads[c.thread];
        if (!t) return 'no such thread';
        return String(c.text || '').trim() ? '' : 'no text';
      }
      default:
        return 'unknown change "' + c.op + '"';
    }
  }

  // Applies one change that passed its checks (also used when replaying the history).
  function applyChange(s, c) {
    const by = c.by === 'user' ? 'user' : 'keeper';
    const mark = (o) => Object.assign(o, { by, at: c.at }, by === 'user' ? { mode: c.mode || 'correction' } : {});
    switch (c.op) {
      case 'addChar': {
        const id = c.id && !s.chars[c.id] ? c.id : newId(s.chars, c.name);
        s.chars[id] = { id, name: String(c.name).trim(), aliases: (c.aliases || []).map(String), kind: c.kind || 'person', at: c.at, fields: {}, views: {} };
        return id;
      }
      case 'alias': { const x = s.chars[c.char]; if (!x.aliases.some((a) => normText(a) === normText(c.name))) x.aliases.push(String(c.name)); return c.char; }
      case 'rename': { const x = s.chars[c.char]; if (!x.aliases.includes(x.name)) x.aliases.push(x.name); x.name = String(c.name); x.nameBy = mark({}); return c.char; }
      case 'set': {
        const x = s.chars[c.char];
        const items = x.fields[c.field] || (x.fields[c.field] = []);
        for (const i of items) if (!i.retired) i.retired = c.at;
        // How someone is now is one moment: a newer reply's where/doing/feeling/wants makes the
        // ones from older replies out of date (the same reply's stand together).
        if (NOW_FIELDS.includes(c.field)) for (const f of NOW_FIELDS) for (const i of x.fields[f] || []) if (!i.retired && (i.from[0] || 0) < c.at) i.retired = c.at;
        const id = newId(Object.fromEntries(items.map((i) => [i.id, 1])), c.text);
        items.push(mark({ id, text: String(c.text), from: [c.at], type: c.type || 'event' }));
        return id;
      }
      case 'note': {
        const x = s.chars[c.char];
        const items = x.fields[c.field] || (x.fields[c.field] = []);
        const same = (c.item && items.find((i) => i.id === c.item && !i.retired)) || (c.text ? items.find((i) => !i.retired && normText(i.text) === normText(c.text)) : null);
        if (same) { if (!same.from.includes(c.at)) same.from.push(c.at); if (c.certainty !== 'inferred' && c.certainty !== 'uncertain') delete same.certainty; if (by === 'user') mark(same); if (c.text && by === 'user') same.text = String(c.text); return same.id; }
        const taken = Object.fromEntries(items.map((i) => [i.id, 1]));
        const id = c.item && !taken[slug(c.item)] ? slug(c.item) : newId(taken, c.text);
        items.push(mark(Object.assign({ id, text: String(c.text), from: [c.at] }, c.certainty === 'inferred' ? { certainty: 'inferred' } : {})));
        return id;
      }
      case 'drop': {
        const items = s.chars[c.char].fields[c.field];
        const it = SINGLE_FIELDS.has(c.field) && !c.item ? items.find((i) => !i.retired) : items.find((i) => i.id === c.item);
        it.retired = c.at;
        return it.id;
      }
      case 'view': {
        const v = s.chars[c.from].views[c.to] || (s.chars[c.from].views[c.to] = {});
        v[c.part] = mark({ text: String(c.text), type: c.type || 'event' });
        return c.from + '>' + c.to;
      }
      case 'bond': {
        const k = bondKey(c.a, c.b);
        const b = s.bonds[k] || (s.bonds[k] = { history: [], stands: null });
        if (c.part === 'history') b.history.push(mark({ text: String(c.text) }));
        else b.stands = mark({ text: String(c.text) });
        return k;
      }
      case 'addGroup': {
        const id = c.id && !s.groups[c.id] ? c.id : newId(s.groups, c.name);
        s.groups[id] = { id, name: String(c.name), members: (c.members || []).slice(), at: c.at, parts: {} };
        return id;
      }
      case 'group': { const g = s.groups[c.group]; (g.parts[c.part] || (g.parts[c.part] = [])).push(mark({ text: String(c.text) })); return c.group; }
      case 'join': { const g = s.groups[c.group]; if (!g.members.includes(c.char)) g.members.push(c.char); return c.group; }
      case 'joinAll': { const g = s.groups[c.group]; for (const m of c.chars) if (!g.members.includes(m)) g.members.push(m); return c.group; }
      case 'leave': { const g = s.groups[c.group]; g.members = g.members.filter((m) => m !== c.char); return c.group; }
      case 'addThread': {
        const id = c.id && !s.threads[c.id] ? c.id : newId(s.threads, c.text);
        s.threads[id] = mark({ id, kind: c.kind || 'goal', level: c.level || 'minor', scope: c.scope === 'scene' ? 'scene' : 'story', owners: c.owners.slice(), text: String(c.text), status: 'active', openedAt: c.at, steps: [], type: c.type || 'event' });
        if (SCHEDULE_KEYS.some((k) => c[k])) s.threads[id].due = makeDue(s, c);
        return id;
      }
      case 'schedule': { const t = s.threads[c.thread]; t.due = makeDue(s, c, t.due); return c.thread; }
      case 'step': { const t = s.threads[c.thread]; t.steps.push({ at: c.at, text: String(c.text) }); if (t.status === 'waiting') t.status = 'active'; return c.thread; }
      case 'status': {
        const t = s.threads[c.thread];
        t.status = c.status;
        if (CLOSED_STATUS.has(c.status)) { t.closedAt = c.at; t.how = String(c.how || ''); } else { delete t.closedAt; delete t.how; if (by === 'user') t.scope = 'story'; }
        if (by === 'user') mark(t);
        return c.thread;
      }
      case 'addSecret': {
        const id = c.id && !s.secrets[c.id] ? c.id : newId(s.secrets, c.text);
        s.secrets[id] = { id, owner: c.owner, text: String(c.text), at: c.at, knows: { [c.owner]: { kind: 'knows', at: c.at, how: 'theirs' } } };
        for (const k of c.knowers || []) if (!s.secrets[id].knows[k]) s.secrets[id].knows[k] = { kind: 'knows', at: c.at, how: 'there from the start' };
        return id;
      }
      case 'knows': {
        const kind = c.kind || 'knows';
        const sec = s.secrets[c.secret];
        // Knowing is not undone by a later suspicion or false belief (unless the user says so).
        if ((sec.knows[c.who] || {}).kind === 'knows' && kind !== 'knows' && by !== 'user') return c.secret;
        sec.knows[c.who] = { kind, at: c.at, how: String(c.how || ''), belief: kind === 'believes' ? String(c.belief || '') : undefined };
        return c.secret;
      }
      case 'moment': {
        const id = c.id && !s.moments.some((m) => m.id === c.id) ? c.id : newId(Object.fromEntries(s.moments.map((m) => [m.id, 1])), c.text);
        s.moments.push({ id, at: c.at, who: c.who.slice(), text: String(c.text), level: c.level || 'minor', impact: c.impact || '', consequence: c.consequence || '' });
        return id;
      }
      case 'momentAfter': { const m = s.moments.find((x) => x.id === c.moment); m[c.part] = String(c.text); return c.moment; }
      case 'world': { const k = slug(c.key); s.world[k] = mark({ key: String(c.key), text: String(c.text) }); return k; }
      case 'worldDrop': { delete s.world[slug(c.key)]; return slug(c.key); }
      case 'merge': {
        if (c.kind === 'thread') {
          const a = s.threads[c.from], b = s.threads[c.into];
          b.steps = b.steps.concat(a.steps).sort((x, y) => x.at - y.at);
          b.owners = [...new Set(b.owners.concat(a.owners))];
          b.openedAt = Math.min(a.openedAt, b.openedAt);
          (b.mergedFrom || (b.mergedFrom = [])).push(c.from);
        if (a.romance && b.romance !== false) { b.romance = true; b.romanceBy = b.romanceBy === 'user' || a.romanceBy === 'user' ? 'user' : 'keeper'; }
        if (s.mc && s.mc.id === c.from) s.mc.id = c.into;
          delete s.threads[c.from];
          return c.into;
        }
        const a = s.chars[c.from], b = s.chars[c.into];
        (b.mergedFrom || (b.mergedFrom = [])).push(c.from);
        for (const n of [a.name].concat(a.aliases)) if (!b.aliases.some((x) => normText(x) === normText(n)) && normText(n) !== normText(b.name)) b.aliases.push(n);
        for (const [f, items] of Object.entries(a.fields)) b.fields[f] = (b.fields[f] || []).concat(items);
        for (const [o, v] of Object.entries(a.views)) if (!b.views[o]) b.views[o] = v;
        delete s.chars[c.from];
        // Everything that pointed at the old one now points at the new one.
        const swap = (id) => (id === c.from ? c.into : id);
        for (const x of Object.values(s.chars)) if (x.views[c.from]) { if (!x.views[c.into]) x.views[c.into] = x.views[c.from]; delete x.views[c.from]; }
        for (const t of Object.values(s.threads)) t.owners = [...new Set(t.owners.map(swap))];
        for (const g of Object.values(s.groups)) g.members = [...new Set(g.members.map(swap))];
        for (const m of s.moments) m.who = [...new Set(m.who.map(swap))];
        for (const sec of Object.values(s.secrets)) { sec.owner = swap(sec.owner); if (sec.knows[c.from]) { if (!sec.knows[c.into]) sec.knows[c.into] = sec.knows[c.from]; delete sec.knows[c.from]; } }
        for (const k of Object.keys(s.bonds)) { const [p, q] = k.split('|'); if (p === c.from || q === c.from) { const nk = bondKey(swap(p), swap(q)); if (!s.bonds[nk]) s.bonds[nk] = s.bonds[k]; delete s.bonds[k]; } }
        return c.into;
      }
      case 'rule': s.rules.push({ text: String(c.text), at: c.at }); return s.rules.length - 1;
      case 'ruleDrop': s.rules = s.rules.filter((r) => normText(r.text) !== normText(c.text)); return null;
      // Marked (true), explicitly not (false, only from the user) or unmarked; who marked it.
      case 'romance': {
        const x = s.chars[c.char];
        if (c.on) x.romance = true; else if (by === 'user') x.romance = false; else delete x.romance;
        if (by === 'user' || c.on) x.romanceBy = by; else delete x.romanceBy;
        return c.char;
      }
      case 'mc': s.mc = { id: c.char, by }; return c.char;
      case 'secretText': s.secrets[c.secret].text = String(c.text); s.secrets[c.secret].by = 'user'; return c.secret;
      case 'time': {
        const k = c.kind || 'advance';
        if (k === 'flashback') return null; // (a memory: the clock does not move)
        const cl = s.clock || (s.clock = { day: 1, date: null, part: null, time: null, certainty: 'unknown', at: 0 });
        let days = 0;
        if (k === 'advance') {
          days = Math.floor(Number(c.days) || 0) + Math.floor((Number(c.hours) || 0) / 24);
          // An exact time moves by the hours; passing midnight is a new day.
          if (cl.time && Number(c.hours) && !c.time) { const [h, m] = cl.time.split(':').map(Number); const total = h * 60 + m + (Number(c.hours) % 24) * 60; days += Math.floor(total / 1440); const r = total % 1440; cl.time = String(Math.floor(r / 60)).padStart(2, '0') + ':' + String(r % 60).padStart(2, '0'); cl.part = partOfClock(cl.time); }
          else if (days) cl.time = null;
        } else if (c.date && cl.date) days = daysBetween(cl.date, c.date);
        if (c.date && !cl.date) cl.date = c.date;
        else if (cl.date && days) cl.date = addDays(cl.date, days);
        if (c.date) cl.date = c.date;
        cl.day = (cl.day || 1) + Math.max(0, days);
        if (c.time) { cl.time = c.time; cl.part = partOfClock(c.time); } else if (c.part) { cl.part = c.part; if (k === 'advance' || days) cl.time = null; }
        cl.certainty = c.certainty === 'uncertain' ? 'approx' : c.certainty === 'inferred' ? (cl.certainty === 'exact' && !days ? 'exact' : 'approx') : 'exact';
        cl.at = c.at;
        if (days > 0) { s.days = (s.days || [{ at: 0, day: 1 }]).filter((x) => x.at < c.at).concat({ at: c.at, day: cl.day }); }
        return cl.day;
      }
      // A new scene (the time or place clearly changed): the threads that belonged to the scenes
      // before it are over — closed as "ended with the scene", kept in the history.
      case 'newScene': {
        s.scene = { at: c.at, text: String(c.text || '') };
        for (const t of Object.values(s.threads)) {
          if (t.scope !== 'scene' || CLOSED_STATUS.has(t.status) || t.openedAt >= c.at || (t.by === 'user' && t.mode === 'locked')) continue;
          t.status = 'ended'; t.closedAt = c.at; t.how = 'ended with the scene';
        }
        return c.at;
      }
      case 'unknow': delete s.secrets[c.secret].knows[c.who]; return c.secret;
      case 'retext': { const t = s.threads[c.thread]; t.text = String(c.text); mark(t); return c.thread; }
      default: throw new Error('unknown change ' + c.op);
    }
  }

  // The keeper's wording, read leniently before the checks: kinds, fields and statuses in other
  // words ("character", "location", "completed"), and characters, threads, secrets, groups and
  // moments named by their name or a differently written ID instead of their exact ID.
  const SYNONYMS = {
    kind: { character: 'person', human: 'person', woman: 'person', man: 'person', girl: 'person', boy: 'person', people: 'person', location: 'place', building: 'place', room: 'place', object: 'item', thing: 'item', organization: 'group', organisation: 'group', band: 'group', team: 'group', animal: 'creature', pet: 'creature' },
    threadKind: { plan: 'goal', wish: 'goal', aim: 'goal', vow: 'promise', commitment: 'promise', deal: 'promise', event: 'appointment', date: 'appointment', meeting: 'appointment', plan_event: 'appointment', question: 'mystery', secret: 'mystery', unknown: 'mystery', routine: 'goal', task: 'goal', chore: 'goal', habit: 'goal', major: 'goal', minor: 'goal' },
    status: { open: 'active', ongoing: 'active', 'in progress': 'active', 'in-progress': 'active', pending: 'waiting', postponed: 'waiting', paused: 'waiting', completed: 'done', complete: 'done', resolved: 'done', fulfilled: 'done', achieved: 'done', kept: 'done', abandoned: 'cancelled', dropped: 'cancelled', canceled: 'cancelled', broken: 'failed' },
    field: { location: 'where', place: 'where', whereabouts: 'where', activity: 'doing', action: 'doing', mood: 'feeling', emotion: 'feeling', emotions: 'feeling', 'emotional state': 'feeling', emotional_state: 'feeling', state: 'feeling', want: 'wants', desire: 'wants', desires: 'wants', goal: 'wants', goals: 'wants',
      trait: 'personality', traits: 'personality', temperament: 'personality', value: 'values', motivation: 'motivations', ambition: 'motivations', ambitions: 'motivations', fear: 'fears', insecurities: 'fears', insecurity: 'fears', conflict: 'conflicts', speech: 'style', voice: 'style', communication: 'style', habits: 'patterns', habit: 'patterns', behaviour: 'patterns', behavior: 'patterns',
      skill: 'skills', abilities: 'skills', ability: 'skills', like: 'likes', dislike: 'dislikes', boundary: 'boundaries', limits: 'boundaries', history: 'backstory', background: 'backstory', past: 'backstory', age: 'basics', role: 'basics', job: 'basics', occupation: 'basics', identity: 'basics', looks: 'appearance', clothing: 'appearance', change: 'development', growth: 'development', arc: 'development' },
    part: { feeling: 'feelings', emotions: 'feelings', love: 'feelings', thoughts: 'thinks', perception: 'thinks', sees: 'thinks', opinion: 'thinks', intention: 'intends', intentions: 'intends', plans: 'intends', status: 'stands', current: 'stands', moment: 'history', past: 'history', relationship: 'stands' },
    know: { know: 'knows', learned: 'knows', told: 'knows', suspect: 'suspects', suspicion: 'suspects', believe: 'believes', belief: 'believes', thinks: 'believes' },
    type: { fact: 'event', happened: 'event', action: 'event', plan: 'intention', intent: 'intention', wish: 'intention', opinion: 'belief', thought: 'belief', guess: 'suspicion', possibility: 'hypothetical' },
    certainty: { certain: 'explicit', stated: 'explicit', implied: 'inferred', implicit: 'inferred', likely: 'inferred', unsure: 'uncertain', maybe: 'uncertain' },
  };
  const syn = (table, v) => { if (typeof v !== 'string') return v; const k = v.trim().toLowerCase(); return SYNONYMS[table][k] || SYNONYMS[table][k.replace(/\s+/g, ' ')] || k; };
  function findRef(map, ref, names) {
    if (ref == null || typeof ref !== 'string') return ref;
    if (map[ref]) return ref;
    const low = ref.trim().toLowerCase();
    if (map[low]) return low;
    const sl = slug(ref);
    if (map[sl]) return sl;
    if (names) for (const [id, x] of Object.entries(map)) if (names(x).some((n) => normText(n) === normText(ref))) return id;
    return ref;
  }
  function readChange(s, raw) {
    const c = Object.assign({}, raw);
    if (typeof c.op === 'string') c.op = c.op.trim();
    if (c.at != null) c.at = Number(c.at);
    // New IDs written the same way as the ones the state makes ("Jacek" → "jacek").
    if ((/^add/.test(c.op) || c.op === 'moment') && typeof c.id === 'string' && c.id.trim()) c.id = slug(c.id);
    if (c.type) c.type = syn('type', c.type);
    if (c.certainty) c.certainty = syn('certainty', c.certainty);
    if (c.op === 'addChar' && c.kind) c.kind = syn('kind', c.kind);
    if (c.op === 'addThread' && c.kind) c.kind = syn('threadKind', c.kind);
    if ((c.op === 'addThread' || c.op === 'schedule') && c.weekday) { const w = String(c.weekday).trim().toLowerCase(); c.weekday = WEEKDAYS.find((d) => d.toLowerCase().startsWith(w.slice(0, 3))) || c.weekday; }
    if ((c.op === 'addThread' || c.op === 'schedule') && c.repeat) c.repeat = ({ 'every day': 'daily', day: 'daily', week: 'weekly', 'every week': 'weekly' })[String(c.repeat).toLowerCase().trim()] || String(c.repeat).toLowerCase().trim();
    for (const k of ['inDays', 'within']) if (c[k] != null) c[k] = Number(c[k]);
    if (/^(when|due|reschedule|setdue|set_due)$/i.test(c.op)) c.op = 'schedule';
    if (c.op === 'addThread' && c.scope) c.scope = ({ moment: 'scene', now: 'scene', tonight: 'scene', current: 'scene', long: 'story', ongoing: 'story', future: 'story', later: 'story' })[String(c.scope).toLowerCase().trim()] || String(c.scope).toLowerCase().trim();
    if (/^(scene|scenechange|scene_change|new_scene|newscene)$/i.test(c.op)) c.op = 'newScene';
    if (/^(timechange|time_change|clock|timeskip|time_skip)$/i.test(c.op)) c.op = 'time';
    if (c.op === 'time') {
      if (c.kind) c.kind = ({ jump: 'advance', skip: 'advance', pass: 'advance', later: 'advance', establish: 'set', stated: 'set', memory: 'flashback', past: 'flashback', recall: 'flashback' })[String(c.kind).toLowerCase()] || String(c.kind).toLowerCase();
      const p = String(c.part || c.dayPart || '').toLowerCase().trim();
      if (p) c.part = ({ noon: 'midday', lunchtime: 'midday', 'early morning': 'dawn', sunrise: 'dawn', 'late morning': 'morning', 'early afternoon': 'afternoon', 'late afternoon': 'afternoon', dusk: 'evening', sunset: 'evening', 'early evening': 'evening', 'late evening': 'night', midnight: 'late night', 'after midnight': 'late night' })[p] || p;
      delete c.dayPart;
      for (const k of ['days', 'hours']) if (c[k] != null) c[k] = Number(c[k]);
    }
    if (c.status) c.status = syn('status', c.status);
    if (c.field) c.field = syn('field', c.field);
    if (c.part && (c.op === 'view' || c.op === 'bond')) c.part = syn('part', c.part);
    // A lasting trait, or where two people stand, is never "someone believes / plans it": marked
    // that way it is the keeper's own conclusion, so it is an inference (a trait then counts once a
    // second reply shows it too).
    if ((c.op === 'note' || (c.op === 'set' && LASTING_FIELDS.includes(c.field)) || (c.op === 'bond' && c.part === 'stands')) && (c.type === 'belief' || c.type === 'intention' || c.type === 'suspicion')) {
      c.type = 'event';
      c.certainty = 'inferred';
    }
    // Trust, feelings, what one thinks or intends belong to one side: on a bond they are A's view of B.
    if (c.op === 'bond' && VIEW_PARTS.has(c.part)) { c.op = 'view'; c.from = c.a; c.to = c.b; delete c.a; delete c.b; }
    // (Safety net — the instructions say new traits go in "text": an unknown item id with no text is
    // the trait in those words, "likes-being-cooked-for" → "likes being cooked for".)
    if (c.op === 'note' && c.item && !c.text && s.chars[c.char] && !((s.chars[c.char].fields[c.field] || []).some((i) => i.id === c.item && !i.retired))) {
      c.text = String(c.item).replace(/-\d+$/, '').replace(/[-_]+/g, ' ').trim();
      delete c.item;
    }
    // "note" on a one-value field is a "set", and "set" on a list is a "note".
    if (c.op === 'note' && SINGLE_FIELDS.has(c.field) && !c.item) c.op = 'set';
    else if (c.op === 'set' && c.field && CHAR_FIELDS.has(c.field) && !SINGLE_FIELDS.has(c.field)) c.op = 'note';
    // A "character" that is a group is the group (one entry, not two).
    if (c.op === 'addChar' && c.kind === 'group') { c.op = 'addGroup'; c.members = c.members || []; delete c.kind; delete c.aliases; }
    // Adding a group that is already there: only its new members join.
    if (c.op === 'addGroup' && c.name) {
      const id = findRef(s.groups, c.id || c.name, (g) => [g.name]);
      const known = s.groups[id] || Object.values(s.groups).find((g) => normText(g.name) === normText(c.name));
      if (known) {
        const joining = (c.members || []).map((m) => findRef(s.chars, m, (x) => [x.name].concat(x.aliases || []))).filter((m) => typeof m === 'string' && !known.members.includes(m) && !known.members.includes(slug(m)));
        return joining.length ? { op: 'joinAll', group: known.id, chars: joining, at: c.at, by: c.by, type: 'event' } : { op: 'known', at: c.at };
      }
    }
    // Adding someone who is already there: their new nicknames are added, nothing else.
    if (c.op === 'addChar' && c.name) {
      const id = findRef(s.chars, c.id || c.name, (x) => [x.name].concat(x.aliases || []));
      const known = s.chars[id] || Object.values(s.chars).find((x) => [x.name].concat(x.aliases).some((n) => normText(n) === normText(c.name)));
      if (known) {
        const fresh = (c.aliases || []).concat(normText(c.name) !== normText(known.name) ? [c.name] : []).filter((a) => ![known.name].concat(known.aliases).some((n) => normText(n) === normText(a)));
        return fresh.length ? { op: 'alias', char: known.id, name: fresh[0], at: c.at, by: c.by, type: 'event' } : { op: 'known', at: c.at };
      }
    }
    if (c.op === 'knows' && c.kind) c.kind = syn('know', c.kind);
    if (c.level) c.level = String(c.level).trim().toLowerCase();
    const charNames = (x) => [x.name].concat(x.aliases || []);
    const ch = (r) => findRef(s.chars, r, charNames);
    for (const k of ['char', 'from', 'to', 'a', 'b', 'owner', 'who']) if (typeof c[k] === 'string' && c.op !== 'merge') c[k] = ch(c[k]);
    if (c.op === 'merge' && c.kind === 'char') c.from = ch(c.from);
    // A merge's target: "into" (or "to": "merge A to B" means the same).
    if (c.op === 'merge' && !c.into && c.to) { c.into = c.to; delete c.to; }
    if (c.op === 'merge' && !c.kind) c.kind = s.threads[findRef(s.threads, c.from)] ? 'thread' : 'char';
    if (c.op === 'merge' && c.kind === 'thread') { c.from = findRef(s.threads, raw.from, (t) => [t.text]); c.into = findRef(s.threads, c.into, (t) => [t.text]); }
    // Merging what was already merged (a later review asking again): a repeat.
    if (c.op === 'merge' && c.kind === 'thread' && !s.threads[c.from] && Object.values(s.threads).some((t) => (t.mergedFrom || []).includes(c.from))) return { op: 'known', at: c.at };
    else if (c.op === 'merge') c.into = ch(c.into);
    if (c.op === 'merge' && c.kind === 'char' && ((!s.chars[c.from] && Object.values(s.chars).some((x) => (x.mergedFrom || []).includes(c.from))) || (c.from && c.from === c.into && s.chars[c.from]))) return { op: 'known', at: c.at };
    // A group named where people are expected stands for its members (a thread or moment of the
    // whole group); a secret can be a group's own.
    const groupOf = (r) => { const id = findRef(s.groups, r, (g) => [g.name]); return s.groups[id] ? s.groups[id] : null; };
    const people = (list) => [...new Set(list.flatMap((r) => { const g = !s.chars[ch(r)] && groupOf(r); return g ? g.members : [ch(r)]; }))];
    for (const k of ['owners', 'who', 'knowers']) if (Array.isArray(c[k])) c[k] = people(c[k]);
    if (Array.isArray(c.members)) c.members = c.members.map(ch);
    if (c.op === 'addThread' && !(c.owners || []).length && c.group && groupOf(c.group)) c.owners = groupOf(c.group).members.slice();
    if (c.op === 'addSecret' && typeof c.owner === 'string' && !s.chars[c.owner] && groupOf(c.owner)) c.owner = groupOf(c.owner).id;
    if (c.thread) c.thread = findRef(s.threads, c.thread, (t) => [t.text]);
    if (c.secret) c.secret = findRef(s.secrets, c.secret, (x) => [x.text]);
    if (c.group) c.group = findRef(s.groups, c.group, (g) => [g.name]);
    if (c.moment) c.moment = findRef(Object.fromEntries(s.moments.map((m) => [m.id, m])), c.moment, (m) => [m.text]);
    if (c.owners && typeof c.owners === 'string') c.owners = [ch(c.owners)];
    if (c.op === 'moment' && typeof c.who === 'string') c.who = [c.who];
    return c;
  }

  // The people a change refers to that are not in the state yet: added as characters (named as the
  // keeper wrote them). Only what looks like a name (no symbols, not a group's or thread's ID).
  function newPeople(s, c) {
    const refs = [];
    const single = { view: ['from', 'to'], bond: ['a', 'b'], set: ['char'], note: ['char'], knows: ['who'], join: ['char'], leave: ['char'], addSecret: ['owner'] }[c.op] || [];
    for (const k of single) if (typeof c[k] === 'string') refs.push(c[k]);
    for (const k of { addThread: ['owners'], moment: ['who'], addGroup: ['members'], joinAll: ['chars'], addSecret: ['knowers'] }[c.op] || []) if (Array.isArray(c[k])) refs.push(...c[k].filter((x) => typeof x === 'string'));
    const out = [];
    for (const r of refs) {
      const t = r.trim();
      if (!/^[\p{L}][\p{L}\p{N}'’. -]{0,40}$/u.test(t) || s.chars[t] || s.groups[t] || s.threads[t] || s.secrets[t]) continue;
      if (Object.values(s.chars).some((x) => [x.name].concat(x.aliases).some((n) => normText(n) === normText(t)))) continue;
      const name = /[A-Z\s]/.test(t) ? t : t.split(/[-_ ]+/).map((w) => w[0].toUpperCase() + w.slice(1)).join(' ');
      if (!out.some((o) => o.id === slug(t))) out.push({ op: 'addChar', id: slug(t), name, kind: 'person', at: c.at, type: 'event', certainty: 'inferred', by: 'keeper', mentioned: true });
    }
    return out;
  }

  // Applies one request's changes: each is checked against the state as it is at that point
  // (so a thread added earlier in the same answer can be closed later in it). Repeats of a
  // change already applied are skipped. All accepted changes go in together or none do.
  // ctx: { maxAt, replyText(at), run }. Returns { state, accepted, rejected, repeated, log }.
  const changeKey = (c) => JSON.stringify(Object.keys(c).filter((k) => k !== 'run' && k !== 'quote' && k !== 'how' && k !== 'seenKey' && k !== 'v').sort().map((k) => [k, c[k]]));
  function applyChanges(state, changes, ctx = {}) {
    const s = JSON.parse(JSON.stringify(state || emptyState()));
    const accepted = [], rejected = [], repeated = [], log = [];
    // What a change refers to is made first (the keeper does not always list "add" before its use);
    // otherwise the keeper's order is kept.
    const FIRST = { addChar: 0, addGroup: 1, addThread: 2, addSecret: 2, moment: 2 };
    const ordered = (changes || []).map((c, i) => [c, i]).sort((a, b) => ((FIRST[a[0] && a[0].op] ?? 3) - (FIRST[b[0] && b[0].op] ?? 3)) || a[1] - b[1]).map(([c]) => c);
    try {
      for (const raw of ordered) {
        const c = readChange(s, raw);
        if (c.op === 'known') { repeated.push(raw); continue; }
        // Someone a change is about but who is not in the state yet becomes a character, as the
        // story mentions them (the keeper need not add everyone first).
        for (const add of newPeople(s, c)) {
          const k = changeKey(add);
          if (s.seen[k] || changeProblem(s, add, ctx)) continue;
          add.id = applyChange(s, add);
          for (const key of ['char', 'from', 'to', 'a', 'b', 'who', 'owner']) if (typeof c[key] === 'string' && slug(c[key]) === add.id && !s.chars[c[key]]) c[key] = add.id;
          for (const key of ['owners', 'who', 'members', 'chars', 'knowers']) if (Array.isArray(c[key])) c[key] = c[key].map((x) => (typeof x === 'string' && slug(x) === add.id && !s.chars[x] ? add.id : x));
          s.seen[k] = 1;
          accepted.push(add);
          log.push(Object.assign({ run: ctx.run || '' }, add, { seenKey: k }, ctx.v ? { v: ctx.v } : {}));
        }
        const key = changeKey(c);
        if (s.seen[key]) { repeated.push(c); continue; }
        const why = changeProblem(s, c, ctx);
        if (why) { rejected.push([raw, why]); continue; }
        const id = applyChange(s, c);
        // Recorded with the IDs it made, so a replay builds exactly the same state.
        if (/^add/.test(c.op) || c.op === 'moment') c.id = id;
        s.seen[key] = 1;
        accepted.push(c);
        log.push(Object.assign({ run: ctx.run || '' }, c, { seenKey: key }, ctx.v ? { v: ctx.v } : {}));
      }
    } catch (e) {
      return { state, accepted: [], rejected: (changes || []).map((c) => [c, 'could not be applied: ' + (e.message || e)]), repeated: [], log: [], failed: true };
    }
    return { state: s, accepted, rejected, repeated, log };
  }

  // The state as it was before reply `before` (all of it when not given), from the history alone.
  function replayState(log, before) {
    const s = emptyState();
    for (const c of log || []) {
      if (before != null && c.at >= before) continue;
      applyChange(s, c);
      s.seen[c.seenKey || changeKey(c)] = 1;
    }
    return s;
  }
  // A rewind: the story goes on from before reply `n` (it was edited or redone, and what came
  // after it is gone). The changes from reply n on are dropped and the state rebuilt locally.
  function rewindState(chat, n) {
    // The keeper's changes from reply n on go; the user's own edits stay, moved to the last reply
    // kept, as long as what they are about still exists.
    const keep = (chat.stateLog || []).filter((c) => c.at < n);
    const mine = (chat.stateLog || []).filter((c) => c.at >= n && c.by === 'user');
    const s = replayState(keep);
    const kept = keep.slice();
    for (const c0 of mine) {
      const c = Object.assign({}, c0, { at: Math.max(0, n - 1) });
      if (changeProblem(s, c, {})) continue;
      applyChange(s, c);
      s.seen[c.seenKey || changeKey(c)] = 1;
      kept.push(c);
    }
    chat.stateLog = kept;
    chat.state = s;
    return chat.state;
  }
  // Undo one keeper request (its run).
  function undoRun(chat, run) {
    chat.stateLog = (chat.stateLog || []).filter((c) => c.run !== run);
    chat.state = replayState(chat.stateLog);
    return chat.state;
  }
  // </state-core>

  // ---------------------------------------------------------------------------
  // Reading the story into the state (the keeper answers with changes)
  // ---------------------------------------------------------------------------
  // How much story one request reads (a rebuild reads many replies per request; the keeper
  // must also be able to write all their changes back, so a request holds at most STATE_REPLIES).
  // One answer can hold only so many changes (DeepSeek writes at most ~8,000 tokens, and each change
  // in the strict format carries every field), so a request reads only as much story as its changes
  // fit in. An answer cut off by that limit is split and asked again (see readIntoState).
  const STATE_CHUNK_CHARS = 25000;
  const STATE_REPLIES = 5;
  const stateMode = (chat) => !!chat && chat.format === 'state';
  // The last release that changed how a story is read enough to make a rebuild worth it (raised only
  // for big changes, never small ones), and why — shown to stories built with an older version.
  const REBUILD_FROM = '4.18.0';
  const REBUILD_WHY = 'it records far more from each reply, finds the main character from your own messages, ends passing in-scene wants with their scene instead of leaving them open, and checks who knows each secret, and keeps a story clock (days, dates, how long ago things happened) and a schedule (what is due, upcoming or overdue)';
  const cmpVersion = (a, b) => { const x = String(a || '0').split('.').map(Number), y = String(b || '0').split('.').map(Number); for (let i = 0; i < 3; i++) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) - (y[i] || 0); return 0; };
  // A story whose memory an older reading built (the oldest version that read any reply still in it),
  // and the user has not put it off for this release.
  function rebuildDue(chat) {
    if (!stateMode(chat) || chat.awaitingRebuild || !chat.log.length || busy[chat.id]) return false;
    if (chat.rebuildPutOff === REBUILD_FROM) return false;
    return chat.log.some((e) => cmpVersion(e.v || '0', REBUILD_FROM) < 0);
  }
  // A story saved by the old version (Classic or Facts): it becomes a State story that waits for
  // "Rebuild from whole chat"; until then nothing is read into it and its pinned message stays.
  function toStateChat(chat) {
    if (chat.format !== 'state') { chat.format = 'state'; chat.awaitingRebuild = true; }
    if (!chat.state) chat.state = emptyState();
    if (!chat.stateLog) chat.stateLog = [];
    return chat;
  }

  function stateSystem() {
    return [
      'You keep the STATE of a long interactive story: its characters, relationships, groups, threads (goals, promises, appointments, mysteries), secrets, world and important moments.',
      'You get the state as it is now and the new story replies, numbered [R12] etc. Answer with the CHANGES the new replies make to the state, and one line per reply saying what happened in it.',
      '',
      'Answer with JSON only, exactly this shape:',
      '{"notes":[{"reply":12,"text":"one short line: what happened"}],',
      ' "changes":[ ...change objects... ]}',
      '',
      'Every change MUST have "op", "at" (the number of the reply it comes from, e.g. 12 for [R12]), "type" and "certainty":',
      '- type: "event" (it happened / was said or done in the story), "intention" (someone plans or wants it), "belief" (someone thinks it is so), "suspicion" (someone suspects it), "hypothetical" (only talked about as a possibility: do not record these).',
      '- certainty: "explicit" (the text says it), "inferred" (clearly implied), "uncertain" (a guess: avoid).',
      '',
      'The changes (use the IDs from the state; for something new give your own short lowercase id, e.g. "mira" or "lantern-trip", and use it in later changes):',
      '- {"op":"addChar","id":"mira","name":"Mira","aliases":["Mimi"],"kind":"person|place|group|item|creature|other"}  only for someone or something that matters again later.',
      '- {"op":"set","char":"mira","field":"basics|appearance|backstory|where|doing|feeling|wants","text":"..."}  replaces the value. "where/doing/feeling/wants" are how they are NOW (feeling with its cause).',
      '- {"op":"note","char":"mira","field":"personality|values|motivations|fears|conflicts|style|patterns|skills|likes|dislikes|boundaries|development","text":"..."}  adds to a list. If the state already has it, repeat it by its item id instead: {"op":"note","char":"mira","field":"personality","item":"short-tempered"} — a trait only counts once two different replies show it.',
      '- {"op":"drop","char":"mira","field":"likes","item":"<item id>"}  something that is no longer true.',
      '- {"op":"alias","char":"mira","name":"the healer"}  another name, nickname, title or role the story calls them by. {"op":"rename","char":"mira","name":"Mira Vale"}  ONLY when their real name comes out or they truly change it — never to a title, role or description (those are aliases).',
      '- {"op":"view","from":"mira","to":"ren","part":"feelings|trust|thinks|intends","text":"..."}  how ONE character sees another (each side separately; they can differ).',
      '- {"op":"bond","a":"mira","b":"ren","part":"history|stands","text":"..."}  history: a key moment between them; stands: where things stand between them now.',
      '- {"op":"addGroup","id":"band","name":"The Band","members":["mira","ren"]}, {"op":"group","group":"band","part":"dynamic|roles|agreements|tensions|plans","text":"..."}, {"op":"join"|"leave","group":"band","char":"ren"}',
      '- {"op":"time","kind":"advance","days":1,"part":"morning","text":"the next morning"}  EVERY time the story moves time on: "later that afternoon" (advance, part afternoon), "the next morning" (advance, days 1, part morning), "three weeks later" (advance, days 21), "an hour later" (advance, hours 1). part is one of dawn, morning, midday, afternoon, evening, night, late night.',
      '- {"op":"time","kind":"set","date":"2025-06-14","part":"evening","time":"19:30"}  when the story states the date, the day or the time outright. Give only what it says (no invented exact times); certainty "explicit" when stated, "inferred" when implied.',
      '- {"op":"time","kind":"flashback"}  a memory or flashback: the clock does not move. Never give an advance for something remembered or told about the past.',
      '- {"op":"newScene","text":"next morning, at his apartment"}  when a new scene begins: the time or the place clearly changes (the next day, someone leaves for somewhere else). Give it the reply it starts in.',
      '- {"op":"addThread","id":"lantern-trip","owners":["mira"],"kind":"goal|promise|appointment|mystery","level":"major|minor|routine","scope":"scene|story","text":"what they want or promised, with any day/time"}',
      '  When it has a time, add it: "dueDate":"2025-06-19" (a date), "inDays":3 (in three days), "within":14 (a deadline: within two weeks), "repeat":"weekly" with "weekday":"Friday" (every Friday), or "condition":"promotions end" (no date yet, waits on something). Only what the story says.',
      '- {"op":"schedule","thread":"lantern-trip","inDays":2}  when an open thread gets a time later, or its time changes ("moved to Saturday"). Same fields as above.',
      '  scope (always give it): "scene" = a want or plan that only lives inside the current scene (what to do next tonight, a turn, food, a shower); it ends by itself with the scene. "story" = something meant beyond this scene (a date, a promise for later, a goal, a secret to keep); it stays open until it is done, fails or is called off.',
      '- {"op":"step","thread":"lantern-trip","text":"progress made"}  only for an existing thread, named by its id. What simply happens in a scene is not a step (it goes in the reply\'s note, or a moment if it matters).',
      '- {"op":"status","thread":"lantern-trip","status":"active|waiting|done|failed|cancelled","how":"...","quote":"exact words from that reply"}  done/failed/cancelled ONLY when it really happened (type "event"), with a quote copied exactly from the reply.',
      '- {"op":"addSecret","id":"the-letter","owner":"mira","knowers":["ren"],"text":"..."}  (knowers: the others who already know it, e.g. who was there), {"op":"knows","secret":"the-letter","who":"ren","kind":"knows|suspects|believes","how":"...","quote":"exact words","belief":"what they wrongly believe (for believes)"}  "knows" needs a quote.',
      '- {"op":"moment","id":"the-fight","who":["mira","ren"],"level":"major|minor|routine","text":"what happened","impact":"how it hit them","consequence":"what it changed"}  important events only.',
      '- {"op":"momentAfter","moment":"the-fight","part":"resolution|lingering","text":"..."}  how an earlier important moment was resolved, or the feelings it still leaves.',
      '- {"op":"world","key":"the city","text":"..."}, {"op":"worldDrop","key":"..."}  setting, rules, places, the current date and time (key "time").',
      '- {"op":"merge","kind":"thread|char","from":"<id>","into":"<id>"}  two entries that are the same thing (threads only of the same people).',
      '',
      'Rules:',
      '- Only what the new replies show. Never invent. Leave anything unknown out (no empty or guessed fields).',
      '- Nothing closes because it was not mentioned (a scene thread ends with its scene). A suggestion ("maybe we should…") or plan is not an event.',
      '- One odd reaction is a moment, not a personality trait. For a trait, certainty "explicit" means the story states it outright; "inferred" means you concluded it from how they acted (it then counts once another reply shows it too).',
      '- Use the existing IDs; never add something the state already has (update it instead).',
      '- The user\'s own character is a character like the others.',
      '- Text in round brackets ( ) in the user\'s messages is the user\'s out-of-character information or correction, not something a character said or did: take it as true (type "event", certainty "explicit"), correct the state to match it (replace what it contradicts), and never record it as dialogue or as a scene event.',
      '- No text outside the JSON.',
    ].join('\n');
  }

  // The state as the keeper reads it: IDs and what is true now (not the history).
  function stateView(chat) {
    const s = chat.state || emptyState();
    const now = chat.log.length;
    const L = [];
    const live = (items) => (items || []).filter((i) => !i.retired);
    L.push('CHARACTERS');
    for (const c of Object.values(s.chars)) {
      L.push('- [' + c.id + '] ' + c.name + (c.aliases.length ? ' (also ' + c.aliases.join(', ') + ')' : '') + (c.kind !== 'person' ? ' — ' + c.kind : ''));
      for (const [f, items] of Object.entries(c.fields)) {
        const v = live(items);
        if (!v.length) continue;
        L.push('  ' + f + ': ' + v.map((i) => (SINGLE_FIELDS.has(f) ? '' : '[' + i.id + '] ') + i.text + (TRAIT_FIELDS.has(f) && !established(i) ? ' (inferred once: repeat it by its id if another reply shows it)' : '') + (i.by === 'user' ? ' (set by the user)' : '')).join('; '));
      }
      for (const [o, v] of Object.entries(c.views)) L.push('  → ' + o + ': ' + Object.entries(v).map(([p, x]) => p + ': ' + x.text).join('; '));
    }
    const bonds = Object.entries(s.bonds).filter(([, b]) => b.stands);
    if (bonds.length) { L.push('', 'WHERE THINGS STAND BETWEEN THEM'); for (const [k, b] of bonds) L.push('- ' + k.replace('|', ' & ') + ': ' + b.stands.text); }
    if (Object.keys(s.groups).length) { L.push('', 'GROUPS'); for (const g of Object.values(s.groups)) L.push('- [' + g.id + '] ' + g.name + ': ' + g.members.join(', ') + Object.entries(g.parts).map(([p, xs]) => '; ' + p + ': ' + xs.slice(-2).map((x) => x.text).join(' / ')).join('')); }
    const threads = Object.values(s.threads);
    L.push('', 'OPEN THREADS');
    L.splice(0, 0, 'STORY TIME NOW: ' + clockText(s), '');
    if (s.scene) L.push('(the current scene began in reply ' + s.scene.at + (s.scene.text ? ': ' + s.scene.text : '') + ')');
    for (const t of threads.filter((x) => !CLOSED_STATUS.has(x.status))) L.push('- [' + t.id + '] ' + t.owners.join(', ') + ' · ' + t.kind + ', ' + t.level + ', ' + (t.scope === 'scene' ? 'this scene only, ' : '') + threadStatus(t, now) + (dueStatus(s, t) ? ', ' + dueStatus(s, t).when : '') + ' · ' + t.text + (t.steps.length ? ' (latest: ' + t.steps[t.steps.length - 1].text + ')' : ''));
    const closed = threads.filter((x) => CLOSED_STATUS.has(x.status)).sort((a, b) => b.closedAt - a.closedAt).slice(0, 40);
    if (closed.length) { L.push('', 'RECENTLY CLOSED THREADS (do not add again)'); for (const t of closed) L.push('- [' + t.id + '] ' + t.status + ': ' + t.text); }
    if (Object.keys(s.secrets).length) {
      L.push('', 'SECRETS');
      for (const x of Object.values(s.secrets)) L.push('- [' + x.id + '] ' + x.owner + ': ' + x.text + ' · ' + Object.entries(x.knows).map(([w, k]) => w + (k.kind !== 'knows' ? ' (' + k.kind + ')' : '')).join(', '));
    }
    if (Object.keys(s.world).length) { L.push('', 'WORLD'); for (const w of Object.values(s.world)) L.push('- ' + w.key + ': ' + w.text); }
    const moments = s.moments.filter((m) => m.level === 'major').slice(-15).concat(s.moments.filter((m) => m.level !== 'major').slice(-10));
    if (moments.length) { L.push('', 'RECENT IMPORTANT MOMENTS'); for (const m of moments) L.push('- [' + m.id + '] (reply ' + m.at + ') ' + m.who.join(', ') + ': ' + m.text + (m.resolution ? ' — resolved: ' + m.resolution : '')); }
    if (s.rules.length) { L.push('', 'RULES FROM THE USER'); for (const r of s.rules) L.push('- ' + r.text); }
    return L.join('\n');
  }

  // DeepSeek's strict tool format: the API itself only lets through answers that fit it (every
  // change has a reply number; kinds, fields and statuses are only the allowed words). One flat
  // change shape with every field (strict mode needs them all); unused fields are "" or [].
  const enumOf = (xs) => ({ type: 'string', enum: [''].concat(xs) });
  // One set of field names for both forms. Fields that meant the same thing are merged:
  //   target — the thread, secret, moment or group a change is about (merge: the duplicate);
  //   to     — the other character (view, bond) or the one kept (merge);
  //   date / days — a time change's date and days, or a thread's due date and "in N days";
  //   name   — a character's or group's name, or a world fact's key;
  //   how    — how it ended or was learned (for "believes": what they wrongly believe);
  //   char   — the one character (who feels, who knows, whose secret, who joins);
  //   people — owners, members, who is in a moment, who else knows a secret.
  const STR = { type: 'string' };
  const STRS = { type: 'array', items: { type: 'string' } };
  const INT = { type: 'integer' };
  const FIELD_TYPES = {
    id: STR, name: STR, aliases: STRS, char: STR, people: STRS, to: STR, target: STR, item: STR, text: STR,
    date: STR, days: INT, hours: INT, dayPart: enumOf(DAY_PARTS), time: STR, within: INT, repeat: enumOf([...REPEATS]), weekday: enumOf(WEEKDAYS), condition: STR,
    field: enumOf([...CHAR_FIELDS]), status: enumOf([...THREAD_STATUS]), level: enumOf([...THREAD_LEVELS]), scope: enumOf([...THREAD_SCOPES]),
    how: STR, quote: STR, impact: STR, consequence: STR,
  };
  const AFTER_PARTS = ['impact', 'consequence', 'resolution', 'lingering'];
  // Each kind of change: its own fields (and its own allowed words for kind and part).
  const OP_FORMS = {
    newScene: { fields: ['text'] },
    time: { fields: ['date', 'days', 'hours', 'dayPart', 'time'], kind: [...TIME_KINDS] },
    schedule: { fields: ['target', 'date', 'days', 'within', 'repeat', 'weekday', 'condition'] },
    addChar: { fields: ['id', 'name', 'aliases'], kind: [...CHAR_KINDS] },
    alias: { fields: ['char', 'name'] }, rename: { fields: ['char', 'name'] },
    set: { fields: ['char', 'field', 'text'] }, note: { fields: ['char', 'field', 'item', 'text'] }, drop: { fields: ['char', 'field', 'item'] },
    view: { fields: ['char', 'to', 'text'], part: [...VIEW_PARTS] }, bond: { fields: ['char', 'to', 'text'], part: ['history', 'stands'] },
    addGroup: { fields: ['id', 'name', 'people'] }, group: { fields: ['target', 'text'], part: [...GROUP_PARTS] },
    join: { fields: ['target', 'char'] }, leave: { fields: ['target', 'char'] },
    addThread: { fields: ['id', 'people', 'level', 'scope', 'text', 'date', 'days', 'within', 'repeat', 'weekday', 'condition'], kind: [...THREAD_KINDS] },
    step: { fields: ['target', 'text'] }, status: { fields: ['target', 'status', 'how', 'quote'] },
    addSecret: { fields: ['id', 'char', 'people', 'text'] }, knows: { fields: ['target', 'char', 'how', 'quote'], kind: [...KNOW_KINDS] },
    moment: { fields: ['id', 'people', 'level', 'text', 'impact', 'consequence'] }, momentAfter: { fields: ['target', 'text'], part: AFTER_PARTS },
    world: { fields: ['name', 'text'] }, worldDrop: { fields: ['name'] },
    merge: { fields: ['target', 'to'], kind: ['thread', 'char'] },
  };
  const STRICT_OPS = Object.keys(OP_FORMS);
  // The tool: "perKind" = one small form per kind of change (anyOf); "single" = one form with every field.
  function strictTool(mode = 'single') {
    const base = { at: INT, type: { type: 'string', enum: [...INFO_TYPES] }, certainty: { type: 'string', enum: [...CERTAINTY] } };
    const form = (props) => ({ type: 'object', additionalProperties: false, properties: props, required: Object.keys(props) });
    let item;
    if (mode === 'perKind') {
      item = { anyOf: Object.entries(OP_FORMS).map(([op, f]) => form(Object.assign({ op: { type: 'string', enum: [op] } }, base,
        Object.fromEntries(f.fields.map((k) => [k, FIELD_TYPES[k]])), f.kind ? { kind: { type: 'string', enum: f.kind } } : {}, f.part ? { part: { type: 'string', enum: f.part } } : {}))) };
    } else {
      const kinds = [...new Set(Object.values(OP_FORMS).flatMap((f) => f.kind || []))];
      const parts = [...new Set(Object.values(OP_FORMS).flatMap((f) => f.part || []))];
      item = form(Object.assign({ op: { type: 'string', enum: STRICT_OPS } }, base, FIELD_TYPES, { kind: enumOf(kinds), part: enumOf(parts) }));
    }
    return {
      type: 'function',
      function: {
        name: 'record_changes', strict: true,
        description: 'Record the changes the new replies make to the story state, and one line per reply.',
        parameters: form({
          notes: { type: 'array', items: form({ reply: INT, text: STR }) },
          changes: { type: 'array', items: item },
        }),
      },
    };
  }
  const STRICT_NOTE = [
    '',
    'You answer through the record_changes tool, with these field names:',
    '"char" = the one character a change is about (who feels it in a view, who knows in knows, whose secret in addSecret, who joins in join/leave); "to" = the other character (view, bond) or, in merge, the one to keep;',
    '"target" = the thread (step, status, schedule), the secret (knows), the moment (momentAfter), the group (group, join, leave) or, in merge, the duplicate;',
    '"people" = owners of a thread, members of a group, who is in a moment, or everyone else who already knows a new secret;',
    '"name" = a name, or a world fact\'s key; "date"/"days" = a time change\'s date and days, or a thread\'s due date and "in N days"; "how" = how it ended or was learned (for "believes": what they wrongly believe).',
    'Leave fields a change does not use empty ("" or [] or 0). "item" is ONLY the id of a trait already in the state that another reply shows again; anything new goes in "text". A "step" must name an existing thread in "target".',
  ].join('\n');
  // The tool's change → the change the state's checks read (unused fields dropped, merged fields placed).
  function fromStrict(x) {
    const c = {};
    for (const [k, v] of Object.entries(x || {})) if (v !== '' && !(Array.isArray(v) && !v.length) && !(['days', 'hours', 'within'].includes(k) && v === 0)) c[k] = v;
    const people = c.people || [];
    delete c.people;
    const take = (from, to) => { if (c[from] !== undefined) { c[to] = c[from]; delete c[from]; } };
    switch (c.op) {
      case 'view': take('char', 'from'); break;
      case 'bond': take('char', 'a'); take('to', 'b'); break;
      case 'addThread': c.owners = people; take('date', 'dueDate'); take('days', 'inDays'); break;
      case 'schedule': take('target', 'thread'); take('date', 'dueDate'); take('days', 'inDays'); break;
      case 'step': case 'status': case 'retext': take('target', 'thread'); break;
      case 'addGroup': c.members = people; break;
      case 'group': case 'join': case 'leave': take('target', 'group'); break;
      case 'moment': c.who = people; break;
      case 'momentAfter': take('target', 'moment'); break;
      case 'knows': take('target', 'secret'); take('char', 'who'); if (c.kind === 'believes') take('how', 'belief'); break;
      case 'addSecret': take('char', 'owner'); if (people.length) c.knowers = people; break;
      case 'world': case 'worldDrop': take('name', 'key'); break;
      case 'merge': take('target', 'from'); take('to', 'into'); break;
      case 'time': take('dayPart', 'part'); break;
      default: break;
    }
    return c;
  }
  // The strict format is used with DeepSeek's own API: the small per-kind forms first; if DeepSeek
  // refuses those, the single form; if it refuses that too, plain JSON (read leniently).
  let strictLevel = 2; // 2: per-kind forms, 1: single form, 0: plain JSON
  const useStrict = () => strictLevel > 0 && settings.provider === 'openai' && /(^|\/\/)api\.deepseek\.com/i.test(settings.baseUrl || '');

  // The keeper's answer: the JSON object in it (some models wrap it in text or ``` fences).
  // The complete JSON objects in a text, in order (braces inside strings are skipped). DeepSeek
  // sometimes sends its answer object and then more: a second object with the rest of the answer,
  // or stray characters (e.g. an extra "}"). Each object is read on its own.
  function jsonObjects(t) {
    const out = [];
    let depth = 0, start = -1, inStr = false, esc = false;
    for (let i = 0; i < t.length; i++) {
      const ch = t[i];
      if (inStr) { if (esc) esc = false; else if (ch === '\\') esc = true; else if (ch === '"') inStr = false; continue; }
      if (ch === '"') { if (depth) inStr = true; continue; }
      if (ch === '{') { if (!depth) start = i; depth++; }
      else if (ch === '}' && depth) { depth--; if (!depth) out.push([start, i + 1]); }
    }
    return out;
  }
  function parseStateAnswer(out) {
    const t = String(out || '');
    const a = t.indexOf('{'), b = t.lastIndexOf('}');
    if (a < 0 || b <= a) throw new Error('the keeper gave no JSON');
    let objs;
    try { objs = [JSON.parse(t.slice(a, b + 1))]; } catch (e) {
      // Not one object: every complete object in it; the answer's parts (notes, changes) are put together.
      objs = [];
      for (const [x, y] of jsonObjects(t)) { try { objs.push(JSON.parse(t.slice(x, y))); } catch (e2) { /* a broken piece */ } }
      objs = objs.filter((j) => j && (Array.isArray(j.notes) || Array.isArray(j.summaries) || Array.isArray(j.changes)));
      if (!objs.length) throw e;
      const used = jsonObjects(t).reduce((n, [x, y]) => n + (y - x), 0);
      parseStateAnswer.quirks = (parseStateAnswer.quirks || 0) + 1;
      parseStateAnswer.last = objs.length + ' answer object' + (objs.length === 1 ? '' : 's') + ', ' + (t.trim().length - used) + ' stray characters (' + String(e.message || e).slice(0, 80) + ')';
    }
    const notes = [], changes = [];
    for (const j of objs) {
      notes.push(...(Array.isArray(j.notes) ? j.notes : Array.isArray(j.summaries) ? j.summaries : []));
      changes.push(...(Array.isArray(j.changes) ? j.changes : []));
    }
    return { notes, changes };
  }

  // Groups the replies to read into requests: in order, within STATE_CHUNK_CHARS and STATE_REPLIES.
  function stateChunks(items) {
    const out = [];
    let cur = [], size = 0;
    for (const it of items) {
      const len = it.text.length + (it.prompt || '').length;
      if (cur.length && (cur.length >= STATE_REPLIES || size + len > STATE_CHUNK_CHARS)) { out.push(cur); cur = []; size = 0; }
      cur.push(it); size += len;
    }
    if (cur.length) out.push(cur);
    return out;
  }

  // One request: the state and some replies in; summaries and changes out, checked and applied.
  const repliesText = (items) => items.map((it) => (it.prompt ? '[R' + it.at + ' — the user wrote before it]\n' + it.prompt + '\n\n' : '') + '[R' + it.at + ']\n' + it.text).join('\n\n');
  async function readIntoState(chat, items, slot = 0) {
    const first = items[0].at, last = items[items.length - 1].at;
    const user = 'THE STATE NOW:\n<<<\n' + stateView(chat) + '\n>>>\n\nNEW REPLIES (' + (first === last ? 'R' + first : 'R' + first + '–R' + last) + '):\n<<<\n' + repliesText(items) + '\n>>>\n\nAnswer with the JSON now.';
    let got;
    try { got = await askChanges(chat, stateSystem(), user, items, slot); }
    catch (e) {
      if (!e.cutOff) throw e;
      // Too much for one answer: the two halves, in order, each against the state the first left.
      const half = Math.ceil(items.length / 2);
      const a = await readIntoState(chat, items.slice(0, half), slot);
      const b = await readIntoState(chat, items.slice(half), slot);
      return { accepted: a.accepted.concat(b.accepted), rejected: a.rejected.concat(b.rejected), repeated: a.repeated.concat(b.repeated), log: a.log.concat(b.log) };
    }
    const { r, ans, run } = got;
    for (const it of items) {
      const note = ans.notes.find((x) => Number(x.reply) === it.at);
      chat.log.push(Object.assign({ id: it.id, at: it.at, text: String((note && note.text) || '').trim() || '(no note)', folded: true, run, len: (it.prompt || '').length + it.text.length }, SM_VERSION ? { v: SM_VERSION } : {}));
    }
    reportChanges(chat, first === last ? 'reply ' + first : 'replies ' + first + '–' + last, r);
    return r;
  }
  function reportChanges(chat, what, r) {
    chat.stateReport = { at: Date.now(), replies: what, applied: r.accepted.length, repeated: r.repeated.length,
      rejected: r.rejected.slice(0, 40).map(([c, why]) => [JSON.stringify(c).slice(0, 300), why]) };
    // Every refused change, for checking what the keeper gets wrong (the newest 1,000; not part of the memory).
    chat.stateRefused = (chat.stateRefused || []).concat(r.rejected.map(([c, why]) => ({ why, change: c, during: what }))).slice(-1000);
  }
  // One keeper request for changes about the given replies: asked (the strict format with DeepSeek),
  // read, checked and applied to the state. Returns { r, ans, run }.
  async function askChanges(chat, system, user, items, slot = 0, opts = {}) {
    const last = items[items.length - 1].at;
    let ans, err;
    for (let attempt = 0; attempt < 2; attempt++) {
      const strict = useStrict();
      const again = attempt ? '\n\n(Your last answer could not be read: ' + err + '.' + (strict ? ')' : ' Answer with valid JSON only.)') : '';
      let out;
      const callOpts = strict ? { tool: strictTool(strictLevel === 2 ? 'perKind' : 'single') } : { json: true };
      try {
        out = await callLLM(system + (strict ? STRICT_NOTE : ''), user + again, slot, callOpts);
      } catch (e) {
        // The API refused this form: the next simpler one from now on (per-kind → single → plain JSON).
        if (strict && /HTTP (400|404|422)\b/.test(String(e.message || e)) && !e.stopped) { strictLevel--; attempt--; err = 'that answer form is not available'; continue; }
        throw e;
      }
      checkStop();
      // Cut off by the answer-length limit: its changes are incomplete. With several replies the
      // request is split (readIntoState); a single reply is asked once more.
      if (callOpts.finish === 'length') {
        chat.cutOffs = (chat.cutOffs || 0) + 1; // (for Diagnostics: answers that ran out of room)
        if (items.length > 1) throw Object.assign(new Error('the answer was cut off (too many changes for one answer)'), { cutOff: true });
        err = 'your answer was cut off by the length limit; give only the most important changes';
        continue;
      }
      try {
        ans = parseStateAnswer(out);
        if (strict) ans.changes = ans.changes.map(fromStrict);
        if (opts.allow) ans.changes = ans.changes.filter((c) => c && opts.allow.has(c.op)); // (only the kinds asked for)
        break;
      } catch (e) { err = String(e.message || e).slice(0, 120); }
    }
    // Still unreadable: with several replies, they are asked again in smaller parts (as a cut-off answer is).
    if (!ans && items.length > 1) throw Object.assign(new Error('the keeper\'s answer could not be read (' + err + ')'), { cutOff: true });
    if (!ans) throw new Error('the keeper\'s answer could not be read (' + err + ')');
    const byAt = new Map(items.map((it) => [it.at, it]));
    const run = (opts.runPrefix || 'r') + Date.now().toString(36) + Math.random().toString(36).slice(2, 5);
    // Which reply a change comes from. Without a usable "at" (the keeper often leaves it out):
    // the reply its quote is in, else the only reply read, else the last one (what is true after them).
    const inChunk = (at) => byAt.has(at);
    const findAt = (c) => {
      const n = Number(String(c.at == null ? '' : c.at).replace(/^\s*R/i, ''));
      if (Number.isInteger(n) && inChunk(n)) return n;
      if (c.quote) { const q = normText(c.quote); const hit = items.find((it) => normText((it.prompt || '') + ' ' + it.text).includes(q)); if (hit) return hit.at; }
      return last;
    };
    const changes = ans.changes.map((c) => Object.assign({}, c, { at: findAt(c), by: 'keeper' }));
    const r = applyChanges(chat.state, changes, { maxAt: last, run, v: SM_VERSION, replyText: (at) => { const it = byAt.get(at); return it ? (it.prompt || '') + '\n' + it.text : ''; } });
    if (r.failed) throw new Error(r.rejected[0] ? r.rejected[0][1] : 'the changes could not be applied');
    chat.state = r.state;
    chat.stateLog = (chat.stateLog || []).concat(r.log);
    return { r, ans, run };
  }

  // The review: every REVIEW_EVERY replies, the keeper re-reads those replies (the original text)
  // against the whole state and fixes it: adds what was missed, merges duplicates, updates what
  // is out of date, makes long-quiet threads waiting. Closing still needs a quote from those replies.
  const REVIEW_EVERY = 25;
  // Pacing by amount of story, not only by number of replies (a reply stretched with "keep going"
  // can hold as much as ten ordinary ones): whichever comes first.
  const CHAPTER_CHARS = 40000;      // a chapter: chapterSize() replies, or this much text
  const REVIEW_CHARS = 150000;      // a review: REVIEW_EVERY replies, or this much text
  const REVIEW_REQUEST_CHARS = 120000; // one review request reads at most this much (more is split)
  const DIRECTOR_CHARS = 60000;     // new ideas: DIRECTOR_EVERY replies, or this much text
  const REPLY_GUESS = 5000;         // a reply read by an older version (its length not recorded)
  const replyLen = (e) => e.len || REPLY_GUESS;
  // The first reply (after `after`) at which `count` replies or `chars` characters are reached; 0 if not yet.
  function paceDue(chat, after, count, chars) {
    let n = 0, size = 0;
    for (const e of chat.log) {
      if (e.at <= after) continue;
      n++; size += replyLen(e);
      if (n >= count || size >= chars) return e.at;
    }
    return 0;
  }
  function reviewSystem() {
    return stateSystem() + '\n\n' + [
      'THIS REQUEST IS A REVIEW, not new replies. You get the whole state, the story so far by chapter, and the original text of the replies since the last review.',
      'Compare the state with those replies and fix it:',
      '- Add what the state is missing from these replies: people, lasting traits the story shows, relationships (each side), threads, secrets and who knows them, important moments.',
      '- Merge entries that are the same person, group or thread (written differently, or a duplicate). Check every pair of open threads of the same people: two for one plan or promise (e.g. a plan and its start date, a favour and its follow-up) are one — merge them.',
      '- Update or drop what these replies show is no longer true (where people are, feelings, likes, relationships).',
      '- Close a thread only if these replies show it was done, failed or cancelled (with a quote). A thread nobody mentions stays open.',
      '- Fix a wrong owner, a wrong group description, or text written as an id.',
      '- Check EVERY secret\'s "who knows" against these replies: whoever was there when it came out, was told it, overheard it or worked it out now knows it (a "knows" with a quote); whoever only guesses suspects it. Never take anyone off a secret.',
      '- Check that each new scene (the time or place clearly changed) is marked with newScene in the reply it starts; threads that only lived in an earlier scene then end by themselves.',
      'Every change\'s "at" is the reply (from these) that shows it. Only changes; "notes" stays empty. If nothing needs fixing, answer with no changes.',
    ].join('\n');
  }
  async function reviewState(chat, raw, upto, from) {
    from = from || Math.max(1, upto - REVIEW_EVERY + 1);
    const all = chat.log.filter((e) => e.at >= from && e.at <= upto).map((e) => {
      const t = raw.get(e.id);
      return { id: e.id, at: e.at, text: t || '(only a note is at hand) ' + e.text, prompt: '' };
    });
    if (!all.length) return null;
    const story = chat.chapters.map((c, i) => 'Chapter ' + (i + 1) + ': ' + c.title + '\n' + cleanChapterText(c.short || c.text)).join('\n\n');
    // Too much text for one request: reviewed in parts, in order (each against the state as the parts before left it).
    const parts = [];
    let cur = [], size = 0;
    for (const it of all) { if (cur.length && size + it.text.length > REVIEW_REQUEST_CHARS) { parts.push(cur); cur = []; size = 0; } cur.push(it); size += it.text.length; }
    if (cur.length) parts.push(cur);
    let r = null;
    for (const items of parts) {
      const last = items[items.length - 1].at;
      const user = 'THE STATE NOW:\n<<<\n' + stateView(chat) + '\n>>>\n\n' + (story ? 'THE STORY SO FAR, BY CHAPTER:\n<<<\n' + story + '\n>>>\n\n' : '') +
        'THE REPLIES TO REVIEW (R' + items[0].at + '–R' + last + '):\n<<<\n' + repliesText(items) + '\n>>>\n\nReview the state against them now.';
      try { ({ r } = await askChanges(chat, reviewSystem(), user, items)); }
      catch (e) {
        if (!e.cutOff) throw e;
        // Too many fixes for one answer: the part is reviewed in two halves.
        const half = Math.ceil(items.length / 2);
        parts.splice(parts.indexOf(items) + 1, 0, items.slice(0, half), items.slice(half));
        continue;
      }
      reportChanges(chat, 'review of replies ' + items[0].at + '–' + last, r);
    }
    chat.reviewAt = upto;
    chat.reviewEnds = (chat.reviewEnds || []).concat(upto);
    return r;
  }

  // Portraits: who a main character is NOW, in a few sentences, written from the state (not a
  // second source of truth: written again when the character has changed a lot). Main characters:
  // the cast's main ones and anyone the story keeps coming back to.
  const PORTRAIT_CHANGES = 20;
  function stateMainChars(chat) {
    const s = chat.state;
    const count = {};
    for (const c of chat.stateLog || []) for (const k of ['char', 'from', 'to', 'a', 'b', 'who', 'owner']) if (typeof c[k] === 'string' && s.chars[c[k]]) count[c[k]] = (count[c[k]] || 0) + 1;
    const cast = new Set(((chat.setupCast && chat.setupCast.cast) || []).filter((c) => c.main).map((c) => slug(c.name)));
    return Object.values(s.chars).filter((c) => c.kind === 'person' && (cast.has(c.id) || (count[c.id] || 0) >= PORTRAIT_CHANGES)).map((c) => [c, count[c.id] || 0]);
  }
  function portraitInput(chat, c) {
    const s = chat.state;
    const name = (id) => (s.chars[id] ? s.chars[id].name : id);
    const L = ['CHARACTER: ' + c.name];
    for (const [f, items] of Object.entries(c.fields)) { const v = items.filter((i) => !i.retired); if (v.length) L.push(f + ': ' + v.map((i) => i.text).join('; ')); }
    for (const [o, v] of Object.entries(c.views)) L.push('towards ' + name(o) + ': ' + Object.entries(v).map(([p, x]) => p + ': ' + x.text).join('; '));
    for (const x of Object.values(s.chars)) if (x.views[c.id]) L.push(name(x.id) + ' towards them: ' + Object.entries(x.views[c.id]).map(([p, v]) => p + ': ' + v.text).join('; '));
    for (const m of s.moments.filter((m) => m.who.includes(c.id))) L.push('moment (reply ' + m.at + '): ' + m.text + (m.impact ? '; impact: ' + m.impact : '') + (m.lingering ? '; still: ' + m.lingering : ''));
    return L.join('\n');
  }
  async function writeStatePortraits(chat, job) {
    chat.statePortraits = chat.statePortraits || {};
    for (const [c, n] of stateMainChars(chat)) {
      const p = chat.statePortraits[c.id];
      const must = (chat.pinned || '').trim();
      if (p && p.must === must && !(n >= p.changes * 1.25 && n - p.changes >= 10)) continue;
      checkStop();
      const text = await job('portrait', 'Wrote the portrait of ' + c.name, async () => {
        // The user's own instructions for the story (Must remember) come first: a portrait never
        // describes what they asked to drop.
        const must = (chat.pinned || '').trim();
        const out = cleanOutput(await callLLM(updateSystem(), (must ? 'THE USER\'S INSTRUCTIONS FOR THE STORY (follow them; do not describe habits, words or styles they ask to drop):\n<<<\n' + must + '\n>>>\n\n' : '') +
          'EVERYTHING KNOWN ABOUT ' + c.name.toUpperCase() + ' NOW:\n<<<\n' + portraitInput(chat, c) + '\n>>>\n\n' +
          'JOB: PORTRAIT. Write who ' + c.name + ' is NOW, in 4 to 8 plain sentences of prose: their personality and how they have changed, what they want and fear, how they act and talk, and where they stand with the people closest to them. Use only what is given; never invent. No headings, no lists. Output only the portrait.'));
        checkStop();
        const t = out.replace(/^\s*[#*=].*$/gm, '').replace(/\s+/g, ' ').trim();
        if (t.length < 120) throw new Error('the memory keeper did not write a usable portrait of ' + c.name);
        return t;
      });
      chat.statePortraits[c.id] = { text, changes: n, at: chat.log.length, must: (chat.pinned || '').trim(), v: SM_VERSION };
      await saveChat(chat);
    }
  }

  // The replies of a chat with their numbers (the bot's greeting is not one) and the user message before each.
  function storyReplies(chat, msgs) {
    const out = [];
    let prompt = '';
    for (const m of msgs) {
      if (m.role === 'user') { prompt = String(m.text || '').replace(MEM_BLOCK_RE, '').trim(); continue; }
      if (m.role !== 'assistant' || m.id === chat.greetingId) continue;
      out.push({ id: m.id, text: String(m.text || ''), prompt });
      prompt = '';
    }
    return out;
  }

  // How many keeper requests reading these replies will take (for a rebuild: all of them, from
  // nothing), counted the way the update really works. Returns { low, high, parts } — high allows
  // for busy stretches whose answers have to be split.
  function stateEstimate(chat, replies, rebuild) {
    const items = replies.map((r) => ({ id: r.id, text: r.text, prompt: r.prompt || '' }));
    const len = (r) => r.text.length + (r.prompt || '').length;
    const read = stateChunks(items).length;
    const startLog = rebuild ? [] : chat.log;
    // Chapters: every chapterSize() replies or CHAPTER_CHARS of story (counting those waiting).
    let chapters = 0, n = rebuild ? 0 : startLog.filter((e) => e.chapter == null).length, size = rebuild ? 0 : startLog.filter((e) => e.chapter == null).reduce((a, e) => a + replyLen(e), 0);
    for (const r of items) { n++; size += len(r); if (n >= chapterSize() || size >= CHAPTER_CHARS) { chapters++; n = 0; size = 0; } }
    const after = (rebuild ? 0 : chat.chapters.length) + chapters;
    const shorts = settings.momentsShown === 'all' ? 0 : Math.max(0, after - FULL_CHAPTERS - (rebuild ? 0 : chat.chapters.filter((c) => c.short).length));
    // Reviews: every REVIEW_EVERY replies or REVIEW_CHARS of story; each split by REVIEW_REQUEST_CHARS.
    let reviews = 0, rn = 0, rsize = 0, part = 0;
    const pending = rebuild ? [] : startLog.filter((e) => e.at > (chat.reviewAt || 0));
    for (const e of pending) { rn++; rsize += replyLen(e); }
    for (const r of items) {
      rn++; rsize += len(r);
      if (rn >= REVIEW_EVERY || rsize >= REVIEW_CHARS) { reviews += Math.max(1, Math.ceil(rsize / REVIEW_REQUEST_CHARS)); part++; rn = 0; rsize = 0; }
    }
    const roles = part + (rebuild || chat.rolesAt == null ? 1 : 0);
    const mains = Math.max(1, ((chat.setupCast && chat.setupCast.cast) || []).filter((c) => c.main).length || (rebuild ? 3 : stateMainChars(chat).length));
    const portraits = rebuild ? mains : Math.min(mains, Math.ceil(items.length / 25));
    const totalChars = items.reduce((a, r) => a + len(r), 0);
    const ideas = (settings.director || 'lively') === 'off' ? 0 : Math.max(items.length ? 1 : 0, Math.floor(Math.max(items.length / DIRECTOR_EVERY, totalChars / DIRECTOR_CHARS)));
    const cast = !chat.setupCast || rebuild ? 1 : 0;
    const low = read + chapters + shorts + reviews + roles + portraits + ideas + cast;
    // Busy stretches: some reading answers run out of room and are split (about one in five, from use).
    const high = low + Math.ceil(read * 0.25);
    return { low, high, parts: { read, chapters, shorts, reviews, roles, portraits, ideas, cast } };
  }

  // ---------------------------------------------------------------------------
  // Reference files: background, rules and reference storylines (an outside or planned storyline
  // that may happen later). Kept apart from what has happened: background becomes what is true
  // when the story begins (never later developments), rules become the user's rules, and a
  // reference storyline becomes an outline of events that are only planning material until the
  // story itself makes them happen.
  // ---------------------------------------------------------------------------
  const REF_TYPES = { characters: 'Characters', background: 'World & background', rules: 'Rules', both: 'Background & rules', prompt: 'Whole story prompt', storyline: 'Reference storyline' };
  // What each type is for (shown under each file's choice when importing).
  const REF_TYPE_HELP = {
    characters: 'Character sheets or a character bible: who they are, looks, personality, backstory, skills, relationships. Only what is true when the story begins goes into the memory; anything that happens to them later becomes a possible future event.',
    background: 'World lore and setting: places, history, factions, how the world works. Only what is true when the story begins goes into the memory; later developments become possible future events.',
    rules: 'What the story must keep to: changes from the original (your AU), storytelling rules, how magic or abilities work. They become your Rules, which the manager never changes.',
    both: 'A document with background AND rules mixed (e.g. your fanfiction notes): the keeper sorts each part into characters/world facts or rules.',
    prompt: 'A complete story prompt: the setting, characters, rules, how the story should be written AND where it starts (the opening situation, time, who is where, goals already in play). Everything is sorted: characters and world into the memory, instructions into your Rules, the opening situation into Now and open threads, anything planned for later into your plans.',
    storyline: 'Events that may happen later: the original story you are following, or your planned plot. Kept as an outline that is never counted as happened until your story makes it happen.',
  };
  const REF_STATUS = { coming: '○ coming', progress: '◐ in progress', happened: '✓ happened', changed: '✎ happened differently', deferred: '⏸ deferred', skipped: '✗ won\'t happen' };
  const REF_OPEN = new Set(['coming', 'progress', 'deferred']);
  const REF_STEER = { aware: 'Awareness only', adaptive: 'Adaptive steering', strong: 'Strong adherence' };
  const REF_CHUNK = 12000; // characters of a reference file per keeper request (detail is kept, so answers are long)
  const REF_CHECK_MAX = 30; // events looked at in one tracking check (only the relevant ones)
  const emptyRef = () => ({ files: [], arcs: [], events: {}, seq: 0, steer: 'adaptive', checks: 0, checkedAt: 0, lastCheck: null });
  const refOf = (chat) => chat.reference || (chat.reference = emptyRef());
  const hasRef = (chat) => !!(chat.reference && (chat.reference.arcs.length || chat.reference.files.length));
  const refEvents = (ref, arc) => arc.events.map((id) => ref.events[id]).filter(Boolean);

  // The parts of a reference file to read, each within REF_CHUNK (whole chapters and paragraphs).
  function refChunks(text) {
    const out = [];
    let cur = '';
    for (const p of splitStory(text)) {
      if (cur && cur.length + p.length > REF_CHUNK) { out.push(cur); cur = ''; }
      cur += (cur ? '\n\n' : '') + p;
    }
    if (cur.trim()) out.push(cur);
    return out;
  }

  // A plain JSON answer from the keeper (every complete object in it, put together).
  function mergeAnswers(objs) {
    const out = {};
    for (const o of objs) for (const [k, v] of Object.entries(o || {})) {
      if (Array.isArray(v)) out[k] = (Array.isArray(out[k]) ? out[k] : []).concat(v);
      else if (!(k in out)) out[k] = v;
    }
    return out;
  }
  async function askJSON(system, user, slot = 0) {
    let err = '';
    for (let attempt = 0; attempt < 2; attempt++) {
      const opts = { json: true };
      const out = String(await callLLM(system, user + (attempt ? '\n\n(Your last answer could not be read: ' + err + '. Answer with valid JSON only.)' : ''), slot, opts) || '');
      checkStop();
      if (opts.finish === 'length') throw Object.assign(new Error('the answer was cut off'), { cutOff: true });
      const objs = jsonObjects(out).map(([a, b]) => { try { return JSON.parse(out.slice(a, b)); } catch (e) { return null; } }).filter((o) => o && typeof o === 'object');
      if (objs.length) return mergeAnswers(objs);
      err = 'no JSON object';
    }
    throw new Error('the keeper\'s answer could not be read (' + err + ')');
  }

  const REF_EVENT_FORM = '{"title":"short name","text":"what happens, in full detail","who":["names"],"where":"where and when","why":"motivations","needs":"what must be true first","reveals":"what comes out","then":"what follows from it"}';
  const refStorylineSystem = () => [
    'You turn part of a REFERENCE STORYLINE into an outline. A reference storyline is an outside or planned storyline (for example the original story a fanfiction follows, or the author\'s plans): its events MAY happen later in the user\'s story. They have NOT happened.',
    'Keep the detail. For every event give what happens, where and when, who takes part and why (their motivations), what must be true first, what is revealed and what follows from it. A long, detailed passage stays long: never squeeze a quest or a chapter into one line; make one event per meaningful step, in the order the text gives them.',
    'Group the events into arcs (a quest, a chapter, a story arc). "continues": true when the first arc of your answer carries on the last arc already in the outline (named below) instead of starting a new one.',
    'Answer with JSON only: {"arcs":[{"title":"arc name","summary":"two or three sentences on the whole arc","continues":false,"events":[' + REF_EVENT_FORM + ']}]}',
  ].join('\n');
  const refBackgroundSystem = (rules) => [
    'From a BACKGROUND document for a story (character notes, world notes, the author\'s notes), list:',
    rules ? '- "rules": what the story must keep to — alternate-universe changes from the original, storytelling constraints, and how things work (abilities, magic, technology, mechanics). One clear sentence each.' : '- "rules": always [] for this document.',
    '- "future": everything the document says happens LATER, after the story begins: later growth or changes in a character, relationships, affiliations or ranks that come later, planned or original-story events. Each in full detail: ' + REF_EVENT_FORM + '.',
    'Leave out what is already true when the story begins (that is recorded separately). Answer with JSON only: {"rules":[],"future":[]}',
  ].join('\n');
  const REF_BACKGROUND_NOTE = [
    '',
    'THIS IS NOT A STORY REPLY. "R0" is a BACKGROUND DOCUMENT (character notes, world notes) for the story, describing things as they are BEFORE the story\'s events. Record only what is TRUE WHEN THE STORY BEGINS:',
    '- historical facts: who the characters are (addChar, with the names and titles they go by as aliases), basics, appearance, backstory, personality, values, skills, likes and dislikes, groups, world facts;',
    '- starting facts: how characters see each other and where they stand AT THE START, where someone is when it begins;',
    '- facts that are already true but not yet discovered (hidden identities, secrets, unknown pasts): addSecret, with only those who already know.',
    'Leave out completely anything that happens LATER in the document (later growth, relationships or affiliations that come later, future events) — it is recorded separately as possible future developments. No moments, threads, time or scene changes. Every change has "at": 0; in "notes" give one line for reply 0 on what the document covers.',
  ].join('\n');
  // A whole story prompt also sets where the story starts: the time, who is where, what is already under way.
  const REF_PROMPT_NOTE = [
    '',
    'This document is a WHOLE STORY PROMPT, so it may also say how the story OPENS. Record that opening situation too, still with "at": 0: the starting time (time), where each character is and what they are doing or feeling at the start (set), and goals, problems or promises already under way at the start (addThread). Instructions on how to write the story are not facts: leave them out here (they are recorded as rules).',
  ].join('\n');
  const REF_PROMPT_OPS = new Set(['addChar', 'alias', 'set', 'note', 'view', 'bond', 'addGroup', 'group', 'join', 'leave', 'world', 'addSecret', 'knows', 'merge', 'time', 'addThread', 'schedule']);
  const REF_BACKGROUND_OPS = new Set(['addChar', 'alias', 'set', 'note', 'view', 'bond', 'addGroup', 'group', 'join', 'leave', 'world', 'addSecret', 'knows', 'merge']);

  // Events from the keeper's answer into the outline (an arc of their own, or the last one carried on).
  function addRefArc(ref, a, src, file, continues) {
    let arc = continues ? ref.arcs.filter((x) => x.file === file && x.src === src).pop() : null;
    if (!arc) { arc = { id: 'a' + (++ref.seq), title: String(a.title || 'Untitled').trim(), summary: String(a.summary || '').trim(), src, file, events: [] }; ref.arcs.push(arc); }
    else if (a.summary && !arc.summary.includes(String(a.summary).trim())) arc.summary = (arc.summary + ' ' + String(a.summary).trim()).trim();
    const str = (v) => (Array.isArray(v) ? v.join(', ') : String(v == null ? '' : v)).trim();
    for (const e of a.events || []) {
      if (!e || !str(e.text || e.title)) continue;
      const id = 'e' + (++ref.seq);
      ref.events[id] = { id, arc: arc.id, title: str(e.title) || str(e.text).slice(0, 60), text: str(e.text), who: (Array.isArray(e.who) ? e.who : str(e.who).split(/,\s*/)).map(str).filter(Boolean),
        where: str(e.where), why: str(e.why), needs: str(e.needs), reveals: str(e.reveals), then: str(e.then), src, status: 'coming', hist: [] };
      arc.events.push(id);
    }
    return arc;
  }

  // Reads the given reference files into a story: background and rules first, then the storylines.
  // files: [{ name, text, type, mine }]. Each part done is remembered, so a stopped import goes on.
  async function importReference(chat, files, onStep = () => {}) {
    const ref = refOf(chat);
    const order = { characters: 0, background: 0, both: 0, prompt: 0, rules: 1, storyline: 2 };
    const list = files.filter((f) => REF_TYPES[f.type]).sort((a, b) => order[a.type] - order[b.type] || a.name.localeCompare(b.name, undefined, { numeric: true }));
    for (const [doc, f] of list.entries()) {
      let rec = ref.files.find((x) => x.name === f.name && x.type === f.type);
      const parts = refChunks(importText(f.name, f.text));
      if (!rec) { rec = { name: f.name, type: f.type, mine: !!f.mine, parts: parts.length, done: 0, chars: f.text.length, at: Date.now() }; ref.files.push(rec); }
      rec.parts = parts.length;
      const src = f.mine ? 'plan' : 'canon';
      for (let i = rec.done; i < parts.length; i++) {
        const part = parts[i];
        onStep({ doc: doc + 1, docs: list.length, name: f.name, part: i + 1, parts: parts.length });
        if (f.type === 'storyline') {
          const last = ref.arcs.filter((x) => x.file === f.name).pop();
          const user = 'THE OUTLINE SO FAR: ' + (ref.arcs.filter((x) => x.file === f.name).map((x) => x.title).join(' · ') || 'empty') + (last ? '\nTHE LAST ARC: ' + last.title + ' — ' + last.summary : '') +
            (f.mine ? '\n(This is the user\'s OWN PLAN for their story.)' : '') + '\n\nTHE TEXT:\n<<<\n' + part + '\n>>>\n\nAnswer with the JSON now.';
          const ans = await askJSON(refStorylineSystem(), user);
          (Array.isArray(ans.arcs) ? ans.arcs : []).forEach((a, k) => addRefArc(ref, a, src, f.name, k === 0 && a.continues === true));
        } else {
          if (f.type !== 'rules' && !((rec.factsDone || 0) > i)) {
            const items = [{ id: 'ref-' + rec.at + '-' + i, at: 0, text: part }];
            const user = 'THE STATE NOW:\n<<<\n' + stateView(chat) + '\n>>>\n\nBACKGROUND DOCUMENT (R0):\n<<<\n' + part + '\n>>>\n\nAnswer with the JSON now.';
            const isPrompt = f.type === 'prompt';
            const got = await askChanges(chat, stateSystem() + REF_BACKGROUND_NOTE + (isPrompt ? REF_PROMPT_NOTE : ''), user, items, 0, { allow: isPrompt ? REF_PROMPT_OPS : REF_BACKGROUND_OPS, runPrefix: 'ref' });
            rec.facts = (rec.facts || 0) + got.r.accepted.length;
            rec.factsDone = i + 1; // (a stop after this goes on with the second step, not the facts again)
            if (!chat.id.startsWith('import-')) await saveChat(chat);
          }
          const ans = await askJSON(refBackgroundSystem(f.type === 'both' || f.type === 'rules' || f.type === 'prompt'), 'THE DOCUMENT:\n<<<\n' + part + '\n>>>\n\nAnswer with the JSON now.');
          const rules = !(f.type === 'both' || f.type === 'rules' || f.type === 'prompt') ? [] : (Array.isArray(ans.rules) ? ans.rules : []).map((x) => String(typeof x === 'string' ? x : (x && x.text) || '').trim()).filter(Boolean);
          if (rules.length) {
            const r = applyChanges(chat.state, rules.map((text) => ({ op: 'rule', text, at: 0, by: 'user', type: 'event', certainty: 'explicit' })), { maxAt: 0, run: 'ref-rules', v: SM_VERSION });
            if (!r.failed) { chat.state = r.state; chat.stateLog = (chat.stateLog || []).concat(r.log); rec.rules = (rec.rules || 0) + r.accepted.length; }
          }
          const future = Array.isArray(ans.future) ? ans.future : [];
          if (future.length) addRefArc(ref, { title: (f.mine ? 'Your plans' : 'Later developments') + ' (' + f.name.replace(/\.(md|txt)$/i, '') + ')', summary: '', events: future }, src, f.name, true);
        }
        rec.done = i + 1;
        if (!chat.id.startsWith('import-')) await saveChat(chat);
      }
    }
    return ref;
  }

  // Where the story stands in the outline: the arc it is in, the next one, the ones before and after.
  // (Your own plans are kept apart: they are always shown while they can still happen.)
  function refPosition(ref) {
    const arcs = ref.arcs.filter((a) => a.src !== 'plan');
    const started = (a) => refEvents(ref, a).some((e) => e.status !== 'coming' && e.status !== 'deferred');
    const finished = (a) => refEvents(ref, a).every((e) => !REF_OPEN.has(e.status));
    let cur = -1;
    arcs.forEach((a, i) => { if (started(a)) cur = i; });
    if (cur < 0) cur = 0;
    while (cur < arcs.length - 1 && finished(arcs[cur])) cur++;
    return { arcs, cur, before: arcs.slice(0, cur), now: arcs[cur] || null, next: arcs[cur + 1] || null, later: arcs.slice(cur + 2), plans: ref.arcs.filter((a) => a.src === 'plan') };
  }
  const refEventText = (e) => e.title + ': ' + e.text + [['Who', e.who.join(', ')], ['Where/when', e.where], ['Why', e.why], ['Needs first', e.needs], ['Reveals', e.reveals], ['Then', e.then]].filter(([, v]) => v).map(([k, v]) => ' ' + k + ': ' + v + '.').join('');
  const refEventLine = (e, full) => '- ' + REF_STATUS[e.status] + ' ' + (full && REF_OPEN.has(e.status) ? refEventText(e) : e.title + (e.note ? ' (' + e.note + ')' : '')) + (full && REF_OPEN.has(e.status) && e.note ? ' [' + e.note + ']' : '');
  const REF_STEER_TEXT = {
    aware: 'Background knowledge only: an outside storyline, for keeping the world and the characters consistent. Do not steer the story towards it.',
    adaptive: 'Planning material, NOT events: nothing here has happened unless it is marked ✓ or ✎. When the story allows, let it move naturally towards the next events, adapted to everything that is different in this story (who is there, what the user\'s character has changed). Events may come in another order. Never force one, never decide what the user\'s character does, and let go of events the story has made impossible.',
    strong: 'Follow this storyline closely: actively steer the story towards the next events, in turn, adapting them only where this story has already gone another way (✎, ✗ or clear from the story). Never decide what the user\'s character does.',
  };
  // The pinned message's section: arcs done in brief, the current and the next arc in full, the rest previewed.
  function refPinned(chat) {
    if (!hasRef(chat)) return '';
    const ref = chat.reference;
    const p = refPosition(ref);
    const L = [];
    if (p.now) {
      L.push('## Ahead in the reference storyline\n(' + REF_STEER_TEXT[ref.steer || 'adaptive'] + ' What has actually happened in the story always comes first: where this disagrees with the story, the story is right.)');
      const count = (a) => { const n = {}; for (const e of refEvents(ref, a)) n[e.status] = (n[e.status] || 0) + 1; return Object.entries(n).map(([k, v]) => v + ' ' + REF_STATUS[k].slice(2)).join(', '); };
      if (p.before.length) L.push('Done so far:\n' + p.before.map((a) => '- ' + a.title + (a.summary ? ': ' + a.summary : '') + ' (' + count(a) + ')').join('\n'));
      const left = p.before.flatMap((a) => refEvents(ref, a)).filter((e) => REF_OPEN.has(e.status));
      if (left.length) L.push('Still possible from earlier arcs:\n' + left.map((e) => refEventLine(e, true)).join('\n'));
      L.push('Now — ' + p.now.title + (p.now.summary ? ' (' + p.now.summary + ')' : '') + ':\n' + refEvents(ref, p.now).map((e) => refEventLine(e, true)).join('\n'));
      if (p.next) L.push('Next — ' + p.next.title + (p.next.summary ? ' (' + p.next.summary + ')' : '') + ':\n' + refEvents(ref, p.next).map((e) => refEventLine(e, true)).join('\n'));
      if (p.later.length) L.push('Later (previews):\n' + p.later.map((a) => '- ' + a.title + (a.summary ? ': ' + a.summary : '')).join('\n'));
    }
    const plans = p.plans.flatMap((a) => refEvents(ref, a));
    if (plans.length) {
      L.push((p.now ? '' : '') + '## The user\'s own plans for this story\n(Written by the user: they come before the reference storyline. ' + (ref.steer === 'aware' ? 'Keep them in mind.' : 'Work towards them when the story allows, without forcing them or deciding what the user\'s character does.') + ' Nothing here has happened unless it is marked ✓ or ✎.)\n' +
        plans.map((e) => refEventLine(e, true)).join('\n'));
    }
    return L.join('\n\n');
  }

  // The events worth checking after some replies: what is going on or was put off, the open events
  // of the current and the next arc, your plans, and any open event the new replies seem to touch.
  function refRelevant(ref, text) {
    const p = refPosition(ref);
    const words = new Set(normText(text).split(' ').filter((w) => w.length > 3));
    const touches = (e) => { let n = 0; for (const w of normText(e.title + ' ' + e.who.join(' ')).split(' ')) if (w.length > 3 && words.has(w)) n++; return n >= 2 || e.who.some((w) => words.has(normText(w).split(' ')[0])); };
    const all = Object.values(ref.events).filter((e) => REF_OPEN.has(e.status) && e.by !== 'user');
    const pick = [];
    const add = (e) => { if (e && !pick.includes(e) && pick.length < REF_CHECK_MAX) pick.push(e); };
    all.filter((e) => e.status === 'progress').forEach(add);
    [p.now, p.next].filter(Boolean).forEach((a) => refEvents(ref, a).filter((e) => all.includes(e)).forEach(add));
    p.plans.forEach((a) => refEvents(ref, a).filter((e) => all.includes(e)).forEach(add));
    all.filter((e) => e.status === 'deferred' && touches(e)).forEach(add);
    all.filter(touches).forEach(add);
    return pick;
  }
  const REF_CHECK_SYSTEM = [
    'You keep track of where a story stands against a REFERENCE STORYLINE (events that may happen in it; they are not events until the story makes them happen).',
    'For each listed event, say only if the NEW REPLIES change its status:',
    '"progress" — it has started in the story but is not finished; "happened" — it happened much as described; "changed" — it happened, but differently (say how);',
    '"deferred" — still possible, but its timing has moved; "skipped" — the story has made it impossible or it clearly will not happen (say why); "coming" — not started after all.',
    'Events may happen in any order. Only what really happens in the story counts — plans, talk and hints do not. Leave out events the new replies do not change.',
    'Answer with JSON only: {"updates":[{"id":"e12","status":"happened","note":"short: what happened, or why"}]}',
  ].join('\n');
  // After replies are read: one small check of the relevant events (none when nothing is relevant).
  async function checkReference(chat, items, r) {
    if (!hasRef(chat)) return null;
    const ref = chat.reference;
    const last = items[items.length - 1].at;
    // Every reply since the last check that went through (a check that failed, e.g. for want of
    // credit, is made up for here), not only the ones just read.
    const since = Math.min(items[0].at, (ref.checkedAt || 0) + 1);
    const first = since;
    const notes = chat.log.filter((e) => e.at >= since && e.at <= last).map((e) => 'R' + e.at + ': ' + e.text);
    const happened = (r ? r.accepted : []).filter((c) => /^(moment|addThread|step|status|addSecret|knows|newScene|time)$/.test(c.op)).map((c) => '- ' + c.op + ': ' + (c.text || c.how || c.name || c.status || '')).filter((x) => x.length > 10);
    const text = notes.join('\n') + '\n' + happened.join('\n');
    const pick = refRelevant(ref, text);
    if (!pick.length) return null;
    const user = 'WHAT THE NEW REPLIES (R' + first + (last !== first ? '–R' + last : '') + ') DO:\n' + text + '\n\nTHE EVENTS TO CHECK:\n' + pick.map((e) => e.id + ' [' + e.status + '] ' + refEventText(e)).join('\n') + '\n\nAnswer with the JSON now.';
    const ans = await askJSON(REF_CHECK_SYSTEM, user);
    let n = 0;
    for (const u of Array.isArray(ans.updates) ? ans.updates : []) {
      const e = u && ref.events[String(u.id)];
      if (!e || !REF_STATUS[u.status] || e.status === u.status || e.by === 'user' || !pick.includes(e)) continue;
      e.hist.push({ from: e.status, to: u.status, at: last, note: String(u.note || '').trim(), prevNote: e.note || '' });
      e.status = u.status;
      e.note = String(u.note || '').trim();
      n++;
    }
    ref.checks = (ref.checks || 0) + 1;
    ref.checkedAt = last;
    ref.lastCheck = { at: Date.now(), reply: last, looked: pick.length, changed: n, total: Object.keys(ref.events).length };
    return n;
  }
  // You mark an event yourself: it is kept as you set it (the checks leave it alone).
  function setRefStatus(chat, id, status) {
    const e = chat.reference && chat.reference.events[id];
    if (!e || !REF_STATUS[status]) return;
    e.hist.push({ from: e.status, to: status, at: chat.log.length, note: 'set by you', prevNote: e.note || '', by: 'user' });
    e.status = status;
    e.note = 'set by you';
    e.by = 'user';
  }
  // A rewind: marks that came from replies that are gone are taken back (yours stay).
  function refRewind(chat, n) {
    if (!hasRef(chat)) return;
    for (const e of Object.values(chat.reference.events)) {
      while (e.hist.length && e.hist[e.hist.length - 1].at >= n && !e.hist[e.hist.length - 1].by) { const h = e.hist.pop(); e.status = h.from; e.note = h.prevNote || ''; }
    }
    if ((chat.reference.checkedAt || 0) >= n) chat.reference.checkedAt = n - 1;
  }
  // A rebuild from the whole chat: every mark the checks made is undone (they are made again).
  function refReset(chat) {
    if (!hasRef(chat)) return;
    for (const e of Object.values(chat.reference.events)) {
      if (e.by === 'user') continue;
      if (e.hist.length) { e.status = e.hist[0].from; e.note = ''; }
      e.hist = [];
    }
    chat.reference.checkedAt = 0;
  }
  // For Diagnostics (no story text).
  function refDiagnostics(chat) {
    if (!hasRef(chat)) return 'Reference files: none';
    const ref = chat.reference;
    const n = {};
    for (const e of Object.values(ref.events)) n[e.status] = (n[e.status] || 0) + 1;
    const p = refPosition(ref);
    const lc = ref.lastCheck;
    return 'Reference files: ' + ref.files.map((f) => REF_TYPES[f.type] + (f.mine ? ' (yours)' : '') + ' ' + f.done + '/' + f.parts + ' parts, ' + Math.round(f.chars / 1000) + 'k chars' + (f.facts ? ', ' + f.facts + ' facts' : '') + (f.rules ? ', ' + f.rules + ' rules' : '')).join(' · ') +
      ' · steering: ' + REF_STEER[ref.steer || 'adaptive'] + ' · outline: ' + ref.arcs.length + ' arcs, ' + Object.keys(ref.events).length + ' events (' + Object.entries(n).map(([k, v]) => v + ' ' + k).join(', ') + '), ' + Object.values(ref.events).filter((e) => e.src === 'plan').length + ' yours, ' + Object.values(ref.events).filter((e) => e.by === 'user').length + ' marked by you' +
      ' · position: arc ' + (p.cur + 1) + ' of ' + p.arcs.length + ' · checks: ' + (ref.checks || 0) + (lc ? ', last after reply ' + lc.reply + ' (looked at ' + lc.looked + ' of ' + lc.total + ' events, ' + lc.changed + ' changed) ' + ago(lc.at) : '');
  }

  // Reads what is new (or, for a rebuild, the whole chat from the start) into the state.
  async function updateState(id, msgs, { force = false, noHold = false } = {}) {
    const chat = await getChat(id, true);
    if (busy[id] || compare.running || (!chat.enabled && !force)) return 'skipped';
    if (chat.awaitingRebuild && !force) return 'skipped';
    if (force) delete chat.awaitingRebuild;
    if (!chat.processedIds.length && !chat.log.length && msgs.length) chat.greetingId = greetingOf(msgs);
    let replies = storyReplies(chat, msgs);
    const raw = new Map(replies.map((r) => [r.id, (r.prompt ? 'THE USER WROTE: ' + r.prompt + '\n\n' : '') + 'THE STORY REPLY:\n' + r.text]));
    const hold = noHold ? 0 : Math.max(0, Number(settings.holdBack) || 0);
    if (hold) replies = replies.slice(0, Math.max(0, replies.length - hold));
    if (force) {
      // (What the reference files' background and rules gave is kept: it is not from the replies.)
      chat.stateLog = (chat.stateLog || []).filter((c) => /^ref/.test(c.run || '')); chat.state = replayState(chat.stateLog); refReset(chat); chat.log = []; chat.chapters = []; chat.processedIds = []; chat.stateRefused = []; chat.reviewAt = 0; chat.reviewEnds = []; chat.statePortraits = {}; chat.directorIdeas = null; chat.rolesAt = null;
    }
    const done = new Set(chat.log.map((e) => e.id));
    const todo = replies.filter((r) => !done.has(r.id));
    if (!todo.length && !(stages(chat).unchaptered >= chapterSize())) return 'skipped';
    let next = chat.log.length;
    for (const t of todo) t.at = ++next;
    busy[id] = true;
    keepAwake(true);
    stopRequested[id] = false;
    activeChatId = id;
    setStatus();
    const chunks = stateChunks(todo);
    const runStart = Date.now();
    progress[id] = { done: 0, total: stateEstimate(chat, todo, force).low, step: 'Starting…' };
    renderPanel();
    const job = async (kind, label, fn) => {
      const t0 = Date.now();
      setStep(id, label + '…');
      try { const r = await fn(); logJob(chat, { kind, label, ok: true, ms: Date.now() - t0 }); progress[id].done++; return r; }
      catch (e) { if (!e.stopped) logJob(chat, { kind, label, ok: false, ms: Date.now() - t0, error: String(e.message || e).slice(0, 200) }); throw e; }
    };
    // The cast from the user's first message (who the main characters are), once per story.
    await ensureSetupCast(chat, msgs).catch((e) => { if (e.stopped) throw e; });
    // Chapters are written in a second helper slot while the next replies are read.
    let chapters = Promise.resolve();
    let chapterError = null;
    // A chapter that fails does not stop the story being read: it is written at the next update
    // (its replies stay waiting for a chapter). Only a stop ends the run.
    const moreChapters = () => { chapters = chapters.then(() => writeStateChapters(chat, job, raw)).catch((e) => { if (e.stopped) chapterError = chapterError || e; }); };
    try {
      for (const ch of chunks) {
        let chunkResult = null;
        const range = ch.length === 1 ? 'reply ' + ch[0].at : 'replies ' + ch[0].at + '–' + ch[ch.length - 1].at;
        await job('summarise', 'Read ' + range + ' into the story state', async () => {
          const r = await readIntoState(chat, ch);
          chunkResult = r;
          return r.accepted.length + ' changes';
        });
        // Where the story stands against the reference storyline (only the relevant events).
        if (hasRef(chat) && Object.keys(chat.reference.events).length) {
          try { await job('check', 'Checked the reference storyline against ' + range, async () => { const n = await checkReference(chat, ch, chunkResult); return n == null ? 'nothing relevant' : n + ' changed'; }); } catch (e) { if (e.stopped) throw e; }
        }
        chat.processedIds = chat.processedIds.concat(ch.map((x) => x.id)).slice(-300);
        chat.lastUpdate = Date.now();
        chat.lastError = '';
        // Saved after every request: a stopped or failed run goes on from here.
        await saveChat(chat);
        renderPanel();
        moreChapters();
        if (chapterError) throw chapterError;
        // The review, every REVIEW_EVERY replies (after a rebuild's chunks too).
        for (let upto; (upto = paceDue(chat, chat.reviewAt || 0, REVIEW_EVERY, REVIEW_CHARS));) {
          const from = (chat.reviewAt || 0) + 1;
          await job('check', 'Reviewed the story state against replies ' + from + '–' + upto, async () => { const r = await reviewState(chat, raw, upto, from); return r && r.accepted.length; });
          await saveChat(chat);
        }
      }
      moreChapters();
      await chapters;
      if (chapterError) throw chapterError;
      if (chat.rolesAt == null || (chat.reviewAt || 0) > chat.rolesAt) {
        try { await job('check', 'Suggested who the main character and the romantic interests are', () => suggestRoles(chat, msgs)); await saveChat(chat); } catch (e) { if (e.stopped) throw e; }
      }
      try { await writeStatePortraits(chat, job); } catch (e) { if (e.stopped) throw e; } // (a failed portrait does not stop the update)
      const lastIdeas = chat.directorIdeas || {};
      const stallNow = stallSigns(chat);
      if ((settings.director || 'lively') !== 'off' && (paceDue(chat, lastIdeas.at || 0, DIRECTOR_EVERY, DIRECTOR_CHARS) ||
          (stallNow.key && stallNow.key !== lastIdeas.stallKey && chat.log.length - (lastIdeas.at || 0) >= 3))) {
        try { await job('update', 'Wrote ideas for what could happen next', () => writeDirectorIdeas(chat)); await saveChat(chat); } catch (e) { if (e.stopped) throw e; }
      }
      await shortenChapters(chat, job);
      chat.lastError = ''; // (this run finished: an older error no longer applies)
      chat.lastRun = { at: Date.now(), ms: Date.now() - runStart, replies: todo.length, requests: progress[id] ? progress[id].done : 0, rebuild: !!force };
      await saveChat(chat);
      await refreshMemoryMessage(chat);
      return 'done';
    } catch (e) {
      await chapters.catch(() => {});
      if (e.stopped) { await saveChat(chat); toast('Stopped. What was finished is kept; tap "Update now" to continue.'); return 'stopped'; }
      chat.lastError = String(e.message || e);
      chat.lastErrorV = SM_VERSION;
      await saveChat(chat);
      toast('Story update failed: ' + chat.lastError, true);
      return 'failed';
    } finally {
      busy[id] = false;
      if (!anyBusy()) keepAwake(false);
      delete progress[id];
      setStatus();
      renderPanel();
    }
  }

  // Chapters from the replies themselves (not from notes about them): every chapterSize() replies
  // read into the state become a chapter. raw: reply id → its text (with the user message before it).
  // A reply no longer at hand (an older page of the chat) falls back to its one-line note.
  async function writeStateChapters(chat, job, raw) {
    for (;;) {
      const ready = chat.log.filter((e) => e.chapter == null);
      // chapterSize() replies, or fewer when they already hold CHAPTER_CHARS of story.
      const items = [];
      let size = 0;
      for (const e of ready) { items.push(e); size += replyLen(e); if (items.length >= chapterSize() || size >= CHAPTER_CHARS) break; }
      if (items.length < chapterSize() && size < CHAPTER_CHARS) return;
      checkStop();
      const ch = await job('chapter', 'Wrote chapter ' + (chat.chapters.length + 1) + ' (' + replyRange(chat, items) + ')',
        () => makeChapter(chat, items.map((e) => ({ id: e.id, text: raw.get(e.id) || e.text })), undefined, undefined, 1));
      // (A rewind meanwhile may have dropped these replies: then the chapter is not kept.)
      if (!items.every((e) => chat.log.includes(e))) return;
      if (SM_VERSION) ch.v = SM_VERSION;
      chat.chapters.push(ch);
      for (const e of items) e.chapter = chat.chapters.length - 1;
      await saveChat(chat);
      renderPanel();
    }
  }

  // ---------------------------------------------------------------------------
  // "What could happen next": ideas for the story AI, so things happen without the user asking.
  // Every DIRECTOR_EVERY replies: who has been missing (and has a reason to show up), what is
  // due, old threads that could come back, consequences, complications. Ideas only: never part
  // of the state; only what then happens in the story is recorded.
  // ---------------------------------------------------------------------------
  const DIRECTOR_EVERY = 10;
  const DIRECTOR_KINDS = ['missing', 'due', 'comeback', 'relationship', 'independent', 'payoff', 'consequence', 'complication', 'offscreen', 'world', 'newstory', 'surprise'];
  // Gentle: small nudges. Lively: also bigger developments.
  const GENTLE_KINDS = new Set(['missing', 'due', 'comeback', 'relationship', 'independent']);
  // Signs the story is standing still, from the state (no request). Returns lines, and a key that
  // changes when the signs do (so a new stall gets new ideas at once, the same one not every reply).
  const STALL_AFTER = 30;
  function stallSigns(chat) {
    const s = chat.state;
    const now = chat.log.length;
    const me = centralChar(chat);
    const name = (id) => (s.chars[id] ? s.chars[id].name : id);
    const out = [];
    const keys = [];
    // Open threads with no progress for a long time.
    for (const t of Object.values(s.threads)) {
      if (CLOSED_STATUS.has(t.status)) continue;
      const last = Math.max(t.openedAt || 0, ...(t.steps || []).map((x) => x.at || 0));
      if (now - last >= STALL_AFTER) { out.push('- No progress for ' + (now - last) + ' replies: ' + t.text + ' (' + t.owners.map(name).join(', ') + ')'); keys.push('t:' + t.id); }
    }
    // The MC and a romantic interest: nothing between them has changed for a long time.
    if (me) {
      const lastTouch = {};
      for (const c of chat.stateLog || []) {
        const pair = c.op === 'view' ? [c.from, c.to] : c.op === 'bond' ? [c.a, c.b] : c.op === 'moment' ? (c.who || []) : [];
        if (pair.includes(me)) for (const x of pair) if (x !== me) lastTouch[x] = Math.max(lastTouch[x] || 0, c.at);
      }
      for (const c of Object.values(s.chars)) if (c.romance && now - (lastTouch[c.id] || 0) >= STALL_AFTER) { out.push('- ' + c.name + ' and ' + name(me) + ': their relationship has not moved for ' + (now - (lastTouch[c.id] || 0)) + ' replies'); keys.push('r:' + c.id); }
    }
    // Side characters who are around but have done nothing of their own lately (they only react).
    const own = {};
    for (const c of chat.stateLog || []) {
      if ((c.op === 'set' && (c.field === 'doing' || c.field === 'wants')) || c.op === 'addThread') for (const x of [c.char].concat(c.owners || [])) if (x) own[x] = Math.max(own[x] || 0, c.at);
    }
    const seen = lastSeen(chat);
    const idle = Object.values(s.chars).filter((c) => c.kind === 'person' && c.id !== me && now - (seen[c.id] || 0) < 10 && now - (own[c.id] || 0) >= 20);
    if (idle.length >= 2) { out.push('- Around, but doing nothing of their own for 20+ replies (they only react to ' + (me ? name(me) : 'the main character') + '): ' + idle.map((c) => c.name).join(', ')); keys.push('i:' + idle.map((c) => c.id).sort().join(',')); }
    // The same kind of scene again and again (from the one-line notes of the newest replies).
    const notes = chat.log.slice(-10).map((e) => new Set(normText(e.text).split(' ').filter((w) => w.length > 3)));
    if (notes.length >= 8) {
      let sim = 0, pairs = 0;
      for (let i = 0; i < notes.length; i++) for (let j = i + 1; j < notes.length; j++) { let n = 0; for (const w of notes[i]) if (notes[j].has(w)) n++; sim += n / Math.max(1, Math.min(notes[i].size, notes[j].size)); pairs++; }
      if (sim / pairs >= 0.35) { out.push('- The last ' + notes.length + ' replies are much the same kind of scene: ' + chat.log.slice(-3).map((e) => e.text).join(' / ')); keys.push('rep:' + Math.floor(now / 10)); }
    }
    return { lines: out, key: keys.sort().join('|') };
  }
  // When each character last took part in the story (the newest change about them).
  function lastSeen(chat) {
    const seen = {};
    const s = chat.state;
    const note = (id, at) => { if (s.chars[id] && at > (seen[id] || 0)) seen[id] = at; };
    for (const c of chat.stateLog || []) {
      for (const k of ['char', 'from', 'to', 'a', 'b', 'who', 'owner']) if (typeof c[k] === 'string') note(c[k], c.at);
      for (const k of ['owners', 'who', 'members', 'knowers']) if (Array.isArray(c[k])) for (const x of c[k]) note(x, c.at);
      if (c.op === 'addChar' && c.id) note(c.id, c.at);
    }
    return seen;
  }
  // When each character last had a proper scene of their own: somewhere doing something, in an
  // important moment, or showing their own feelings — not when others only mention them.
  function lastScene(chat) {
    const at = {};
    const s = chat.state;
    const note = (id, n) => { if (s.chars[id] && n > (at[id] || 0)) at[id] = n; };
    for (const c of chat.stateLog || []) {
      if (c.op === 'set' && NOW_FIELDS.includes(c.field)) note(c.char, c.at);
      if (c.op === 'view') note(c.from, c.at);
      if (c.op === 'moment') for (const w of c.who || []) note(w, c.at);
      if (c.op === 'addChar' && c.id) note(c.id, c.at);
    }
    return at;
  }
  // Spotlight: the characters the user marked as romantic interests (not the MC), quietest first —
  // by the last reply where they themselves did, felt or wanted something, showed how they see
  // someone, or were part of a story moment. Only being where others are, or being mentioned,
  // does not count. Used by the pinned message so shared scenes lean towards whoever has had the
  // least attention, without adding anyone to a private scene.
  const SPOTLIGHT_MIN = 4, SPOTLIGHT_SHOW = 3;
  function spotlight(chat) {
    const s = chat.state;
    const me = (s.mc || {}).id;
    const marked = Object.values(s.chars).filter((c) => c.kind === 'person' && c.romance === true && c.id !== me);
    if (marked.length < SPOTLIGHT_MIN) return { marked: marked.length, quiet: [] };
    const at = {};
    const note = (id, n) => { if (s.chars[id] && n > (at[id] || 0)) at[id] = n; };
    for (const c of chat.stateLog || []) {
      if (c.op === 'addChar' && c.id) note(c.id, c.at);
      if (c.op === 'set' && ['doing', 'feeling', 'wants'].includes(c.field)) note(c.char, c.at);
      if (c.op === 'view') note(c.from, c.at);
      if (c.op === 'moment') for (const w of c.who || []) note(w, c.at);
    }
    const now = chat.log.length;
    const all = marked.map((c) => ({ c, at: at[c.id] || 0, ago: now - (at[c.id] || 0) })).sort((a, b) => b.ago - a.ago || a.c.name.localeCompare(b.c.name));
    // Something of their own to come back with: their newest open thread, else what they want now.
    const hook = (id) => {
      const t = Object.values(s.threads).filter((x) => !CLOSED_STATUS.has(x.status) && (x.owners || []).includes(id)).sort((a, b) => (b.openedAt || 0) - (a.openedAt || 0))[0];
      if (t) return t.text;
      const w = (s.chars[id].fields.wants || []).filter((i) => !i.retired)[0];
      return w ? 'wants ' + w.text : '';
    };
    return { marked: marked.length, all, quiet: all.slice(0, SPOTLIGHT_SHOW).filter((x) => x.ago > 0).map((x) => Object.assign(x, { hook: hook(x.c.id) })) };
  }
  // Everyone (but the central character) with their last proper scene and how they and the central
  // character see each other, for the keeper to tell who the romantic interests are.
  function castByLastScene(chat) {
    const s = chat.state;
    const me = centralChar(chat);
    const at = lastScene(chat);
    const now = chat.log.length;
    const both = (c) => {
      const out = [];
      if (me && c.views[me]) out.push(c.name + ' towards ' + s.chars[me].name + ': ' + Object.entries(c.views[me]).map(([p, x]) => p + ': ' + x.text).join('; '));
      if (me && s.chars[me].views[c.id]) out.push(s.chars[me].name + ' towards ' + c.name + ': ' + Object.entries(s.chars[me].views[c.id]).map(([p, x]) => p + ': ' + x.text).join('; '));
      const b = me && s.bonds[bondKey(c.id, me)];
      if (b && b.stands) out.push('where they stand: ' + b.stands.text);
      return out.join(' | ');
    };
    return Object.values(s.chars).filter((c) => c.kind === 'person' && c.id !== me).sort((a, b) => (at[a.id] || 0) - (at[b.id] || 0))
      .map((c) => '- ' + c.name + (c.romance ? ' [MARKED AS A ROMANTIC INTEREST]' : '') + ': last proper scene in reply ' + (at[c.id] || '?') + ' (' + (now - (at[c.id] || 0)) + ' replies ago)' + (both(c) ? '. ' + both(c) : '')).join('\n');
  }
  // Who the manager thinks the main character (the user's) and the romantic interests are — a
  // suggestion the user can fix; what the user set is never changed.
  async function suggestRoles(chat, msgs) {
    const s = chat.state;
    const people = Object.values(s.chars).filter((c) => c.kind === 'person');
    if (people.length < 2) return null;
    const n = {};
    for (const c of chat.stateLog || []) for (const k of ['char', 'from', 'to', 'a', 'b', 'who']) if (typeof c[k] === 'string' && s.chars[c[k]]) n[c[k]] = (n[c[k]] || 0) + 1;
    const list = people.sort((a, b) => (n[b.id] || 0) - (n[a.id] || 0)).map((c) => '- ' + c.name + ' (' + (n[c.id] || 0) + ' changes)' +
      Object.entries(c.views).map(([o, v]) => '; towards ' + (s.chars[o] ? s.chars[o].name : o) + ': ' + Object.entries(v).map(([p, x]) => p + ' ' + x.text).join(', ')).join('')).join('\n');
    const cast = ((chat.setupCast && chat.setupCast.cast) || []).map((c) => c.name + (c.main ? ' (main)' : '')).join(', ');
    // Who "I" is: the user writes as their character, so their own messages (the first one, which
    // sets the story up, and the newest ones) show who the MC is.
    const mine = (msgs || []).filter((m) => m.role === 'user').map((m) => String(m.text || '').replace(MEM_BLOCK_RE, '').trim()).filter(Boolean);
    const first = (chat.setupCast && chat.setupCast.text) || mine[0] || '';
    const recent = mine.slice(-8);
    const userSide = (first ? 'THE USER\'S FIRST MESSAGE (it sets the story up):\n<<<\n' + first.slice(0, 3000) + '\n>>>\n' : '') +
      (recent.length ? 'THE USER\'S NEWEST MESSAGES:\n<<<\n' + recent.map((t) => '- ' + t.slice(0, 400)).join('\n') + '\n>>>\n' : '');
    const out = await callLLM('You read a story\'s characters and say who the user\'s own character is (the main character, MC) and who are that character\'s romantic interests (girlfriends, boyfriends, partners, spouses, lovers, love interests; not friends or family). ' +
      'The MC is the character the USER plays: the user\'s own messages speak as them ("I", "me", "my") — so whoever "I" is in the user\'s messages is the MC, even if another character appears in the story more. The MC is never one of their own romantic interests. Answer with JSON only: {"mc":"Name","romantic":["Name"]}',
      userSide + '\nCHARACTERS (most involved first, with how each sees the others):\n<<<\n' + list + '\n>>>\n' + (cast ? '\nTHE CAST FROM THE USER\'S FIRST MESSAGE: ' + cast + '\n' : '') + '\nWho is the MC (the character the user writes as), and who are the MC\'s romantic interests?', 0, { json: true });
    const t = String(out || '');
    const j = JSON.parse(t.slice(t.indexOf('{'), t.lastIndexOf('}') + 1));
    const changes = [];
    if (j.mc) changes.push({ op: 'mc', char: j.mc });
    const want = new Set((Array.isArray(j.romantic) ? j.romantic : []).map((x) => normText(x)));
    const mcRef = j.mc ? normText(j.mc) : '';
    for (const c of people) {
      const isMc = mcRef && [c.name].concat(c.aliases).some((x) => normText(x) === mcRef);
      const yes = !isMc && [c.name].concat(c.aliases).some((x) => want.has(normText(x)));
      if (yes && !c.romance) changes.push({ op: 'romance', char: c.id, on: true });
      if (!yes && c.romance && c.romanceBy !== 'user') changes.push({ op: 'romance', char: c.id, on: false });
    }
    if (!changes.length) { chat.rolesAt = chat.log.length; return 0; }
    const at = chat.log.length;
    const r = applyChanges(s, changes.map((c) => Object.assign({ by: 'keeper', at, type: 'event', certainty: 'inferred' }, c)), { maxAt: at, run: 'roles-' + Date.now().toString(36), v: SM_VERSION });
    chat.state = r.state;
    chat.stateLog = (chat.stateLog || []).concat(r.log);
    chat.rolesAt = at;
    return r.accepted.length;
  }
  // A character's times with the MC, from the history and the clock: first met (the first change
  // that has both of them), and their last proper scene.
  function charTimes(chat, id) {
    const s = chat.state;
    const me = centralChar(chat);
    if (!me || id === me || !s.chars[id]) return '';
    let first = null;
    for (const c of chat.stateLog || []) {
      const ppl = [c.char, c.from, c.to, c.a, c.b, c.who].concat(c.owners || [], Array.isArray(c.who) ? c.who : []).filter((x) => typeof x === 'string');
      if (ppl.includes(id) && ppl.includes(me)) { first = c.at; break; }
    }
    const last = lastScene(chat)[id];
    const out = [];
    if (first != null) out.push('first with ' + s.chars[me].name + ' ' + agoText(s, first));
    if (last != null) out.push('last in a scene ' + agoText(s, last));
    return out.join('; ');
  }
  // The story's central character: the one the most changes are about (usually the user's).
  function centralChar(chat) {
    if (chat.state.mc && chat.state.chars[chat.state.mc.id]) return chat.state.mc.id;
    const n = {};
    for (const c of chat.stateLog || []) for (const k of ['char', 'from', 'to', 'a', 'b', 'who']) if (typeof c[k] === 'string' && chat.state.chars[c[k]]) n[c[k]] = (n[c[k]] || 0) + 1;
    return Object.entries(n).sort((a, b) => b[1] - a[1]).map(([id]) => id)[0] || null;
  }
  // What the manager itself sees, for the keeper to turn into ideas.
  function directorSignals(chat) {
    const s = chat.state;
    const now = chat.log.length;
    const seen = lastSeen(chat);
    const me = centralChar(chat);
    const live = (x, f) => (x.fields[f] || []).filter((i) => !i.retired && (!TRAIT_FIELDS.has(f) || established(i))).map((i) => i.text);
    const L = [];
    const missing = Object.values(s.chars).filter((c) => c.kind === 'person' && c.id !== me && now - (seen[c.id] || 0) >= 8)
      .sort((a, b) => (seen[a.id] || 0) - (seen[b.id] || 0));
    if (missing.length) {
      L.push('NOT IN THE STORY FOR A WHILE (newest replies: ' + now + '):');
      for (const c of missing) {
        const towards = me && c.views[me] ? Object.entries(c.views[me]).map(([p, x]) => p + ': ' + x.text).join('; ') : '';
        const traits = ['personality', 'patterns', 'wants', 'feeling', 'fears'].flatMap((f) => live(c, f)).slice(0, 6).join('; ');
        L.push('- ' + c.name + ': last in reply ' + (seen[c.id] || '?') + ' (' + (now - (seen[c.id] || 0)) + ' replies ago)' + (traits ? '. Is: ' + traits : '') + (towards ? '. Towards ' + s.chars[me].name + ': ' + towards : ''));
      }
    }
    const open = Object.values(s.threads).filter((t) => !CLOSED_STATUS.has(t.status));
    const due = open.filter((t) => t.kind === 'appointment' || t.kind === 'promise' || t.due);
    if (due.length) { L.push('', 'PLANS, PROMISES AND APPOINTMENTS STILL OPEN:'); for (const t of due) { const d = dueStatus(s, t); L.push('- ' + t.owners.map((o) => (s.chars[o] || {}).name || o).join(', ') + ': ' + t.text + ' (' + threadStatus(t, now) + ', opened in reply ' + t.openedAt + (d ? ', ' + d.when.toUpperCase() : '') + ')'); } }
    const quiet = open.filter((t) => threadStatus(t, now) === 'dormant' && !due.includes(t));
    if (quiet.length) { L.push('', 'QUIET THREADS (could come back):'); for (const t of quiet) L.push('- ' + t.text + ' (since reply ' + t.openedAt + ')'); }
    const recent = s.moments.slice(-6);
    if (recent.length) { L.push('', 'RECENT IMPORTANT MOMENTS (may have consequences):'); for (const m of recent) L.push('- (reply ' + m.at + ') ' + m.text + (m.consequence ? '; since then: ' + m.consequence : '')); }
    if (s.world.time) L.push('', 'TIME NOW: ' + s.world.time.text);
    const stall = stallSigns(chat);
    if (stall.lines.length) L.push('', 'SIGNS THE STORY IS STANDING STILL (the ideas should answer these):', ...stall.lines);
    return L.join('\n');
  }
  function directorSystem(lively) {
    return [
      'You help a long interactive story stay alive: characters have their own lives and things happen without the user asking.',
      'From the story state and the signals given, write 3 to 5 IDEAS for what could happen next, for the story AI to bring in when a scene allows.',
      'Kinds: "missing" (someone not seen for a while comes looking, calls, texts or turns up, in a way that fits who they are — an affectionate, jealous one might come find him and pout; a shy one might text), ' +
        '"due" (an appointment, deadline or promise that is now due), "comeback" (an old or quiet thread returns), "relationship" (a relationship naturally moves a step: closer, a tension surfaces, something unsaid is said), "independent" (a side character makes their own decision or acts on their own goal, without waiting for the user\'s character)' +
        (lively ? ', "payoff" (something set up long ago is resolved or pays off), "consequence" (something earlier has an effect now), "complication" (an obstacle, a misunderstanding, a jealousy flare-up, someone noticing something), "offscreen" (what a character has been doing meanwhile shows), "world" (something happens in the wider world that touches them), "newstory" (the start of a new storyline that fits the world and the characters), "surprise" (something unexpected that fits the world).' : '.'),
      lively ? '- Lively: include at least one BIG development (a new storyline, a real complication, a payoff), not only small nudges.' : '- Gentle: small, natural nudges only; nothing that changes the story\'s direction.',
      '- If the signals show the story standing still, answer that first: move the stuck relationship, the neglected thread, the idle characters, or break the repeating pattern.',
      '- Each idea: 1 or 2 sentences, concrete, with names, and why it fits (their traits, how long they have been away, what is open).',
      '- Only from what the state and signals say. Never invent big new facts; never decide what the user\'s character does, says or feels.',
      '- Prefer the people missing longest who would mind most, and things that are due. Vary the kinds.',
      'Answer with JSON only: {"ideas":[{"kind":"missing","text":"...","why":"short reason, e.g. not seen for 30 replies"}]}',
    ].join('\n');
  }
  async function writeDirectorIdeas(chat) {
    const mode = settings.director || 'lively';
    if (mode === 'off' || !Object.keys(chat.state.chars).length) return null;
    const user = 'THE STORY STATE:\n<<<\n' + stateView(chat) + '\n>>>\n\nWHAT THE STORY MANAGER NOTICED:\n<<<\n' + (directorSignals(chat) || '(nothing in particular)') + '\n>>>\n\n' +
      ((chat.pinned || '').trim() ? 'THE USER\'S INSTRUCTIONS FOR THE STORY (follow them):\n<<<\n' + chat.pinned.trim() + '\n>>>\n\n' : '') + 'Write the ideas now.';
    const out = await callLLM(directorSystem(mode === 'lively'), user, 0, { json: true });
    checkStop();
    const t = String(out || '');
    const j = JSON.parse(t.slice(t.indexOf('{'), t.lastIndexOf('}') + 1));
    const ideas = (Array.isArray(j.ideas) ? j.ideas : []).map((x) => ({ kind: String(x.kind || '').toLowerCase().trim(), text: String(x.text || '').trim(), why: String(x.why || '').trim() }))
      .filter((x) => x.text && DIRECTOR_KINDS.includes(x.kind) && (mode === 'lively' || GENTLE_KINDS.has(x.kind)));
    chat.directorIdeas = { at: chat.log.length, ideas, stallKey: stallSigns(chat).key };
    return ideas;
  }

  // A rewind: the reply numbered n (or a message before it) was deleted, edited or redone, so the
  // story goes on from there. Everything from reply n on is dropped and the state rebuilt from
  // its history, with no keeper request; the new replies are read as they come.
  function rewindToReply(chat, n) {
    rewindState(chat, n);
    refRewind(chat, n);
    // Back to the last review that ended before reply n (the ones after it are done again).
    chat.reviewEnds = (chat.reviewEnds || []).filter((x) => x < n);
    if ((chat.reviewAt || 0) >= n) chat.reviewAt = chat.reviewEnds.length ? chat.reviewEnds[chat.reviewEnds.length - 1] : 0;
    // Portraits written from replies that are gone are written again later.
    for (const [id, p] of Object.entries(chat.statePortraits || {})) if ((p.at || 0) >= n) delete chat.statePortraits[id];
    if (chat.directorIdeas && chat.directorIdeas.at >= n) chat.directorIdeas = null; // (written from replies that are gone)
    const gone = new Set(chat.log.filter((e) => e.at >= n).map((e) => e.id));
    // The first chapter that held a dropped reply (chapters can be of different lengths).
    const hit = chat.log.filter((e) => e.at >= n && e.chapter != null).map((e) => e.chapter);
    chat.log = chat.log.filter((e) => e.at < n);
    chat.processedIds = chat.processedIds.filter((x) => !gone.has(x));
    // A chapter that held a dropped reply is written again once its replies are back.
    const firstBad = hit.length ? Math.min(...hit) : -1;
    if (firstBad >= 0) {
      chat.chapters = chat.chapters.slice(0, firstBad);
      for (const e of chat.log) if (e.chapter != null && e.chapter >= firstBad) e.chapter = null;
    }
    logJob(chat, { kind: 'check', label: 'Went back to before reply ' + n + ': ' + gone.size + ' later repl' + (gone.size === 1 ? 'y' : 'ies') + ' and their changes dropped (no keeper requests)', ok: true, ms: 0 });
  }

  // ---------------------------------------------------------------------------
  // The pinned message, built from the state
  // ---------------------------------------------------------------------------
  function statePinned(chat) {
    const s = chat.state || emptyState();
    const now = chat.log.length;
    const name = (id) => (s.chars[id] ? s.chars[id].name : s.groups[id] ? s.groups[id].name : id);
    const live = (items) => (items || []).filter((i) => !i.retired);
    const out = [];
    // The user's own notes and rules come before everything else: before the rest of these notes,
    // the story so far, the setup and the story AI's own knowledge. They open the notes and close them
    // (the end is what the story AI reads last).
    const must = (chat.pinned || '').trim();
    const rules = s.rules.map((r) => '- ' + r.text).join('\n');
    const PRIORITY = '(These are the user\'s own instructions. They come FIRST: if anything else — the notes below, the story so far, the story\'s setup or your own knowledge — says otherwise, follow these.)';
    // The user's (bracketed) notes in their messages: information and corrections, not story.
    const BRACKETS = 'Text the user writes in round brackets ( ) in their messages is out-of-character information or a correction for you: take it as true and follow it, but never mention it, quote it or reply to it in the story.';
    out.push('## How to read the user\'s messages\n' + BRACKETS);
    if (must) out.push('## Must remember\n' + PRIORITY + '\n' + must);
    if (rules) out.push('## Rules\n' + (must ? '' : PRIORITY + '\n') + rules);
    const time = s.world.time;
    // Everyone's latest known state (where, doing, feeling), newest first, with the reply it is
    // from, so the story AI can tell who is in the current scene and what is older.
    const nowOf = (c) => ['where', 'doing', 'feeling'].map((f) => [f, live(c.fields[f])[0]]).filter(([, i]) => i);
    const here = Object.values(s.chars).filter((c) => c.kind === 'person' && nowOf(c).length)
      .map((c) => [c, Math.max(...nowOf(c).map(([, i]) => i.from[0] || 0))]).sort((a, b) => b[1] - a[1]);
    const nowLines = [];
    // The clock (computed), and the keeper's own words for the time when it gave some.
    const clk = s.clock && (s.clock.date || s.clock.part || s.clock.time || (s.clock.day || 1) > 1);
    if (clk) nowLines.push('- Time: ' + clockText(s) + (time ? ' — ' + time.text : ''));
    else if (time) nowLines.push('- Time: ' + time.text);
    for (const [c, at] of here) nowLines.push('- ' + c.name + ' (as of reply ' + at + (clk ? ', ' + agoText(s, at) : '') + '): ' + nowOf(c).map(([f, i]) => (f === 'feeling' ? 'feeling ' : '') + i.text).join('; '));
    if (nowLines.length) out.push('## Now\n' + nowLines.join('\n'));
    const spot = spotlight(chat).quiet;
    if (spot.length) out.push('## Spotlight\n(The romantic interests who have had the least of the story lately. In a shared scene — work, a meal, a group outing — everyone who would naturally be there is there, but give these more of the moment: more of their own dialogue (they speak up, ask, tease, disagree, talk to each other, not only answer), their own actions and feelings. Every few replies, one of them takes the lead with the user\'s character on their own: asks for a date, suggests time alone, flirts openly, makes a romantic or intimate move, or starts a plan of their own; the user\'s character still decides how to answer. In a private scene the user chose with someone, do not add anyone. Never bring someone in without a reason, never make it a roll call, and being mentioned is not being in the story.)\n' +
      spot.map((x) => '- ' + x.c.name + ' (last in the spotlight ' + x.ago + ' repl' + (x.ago === 1 ? 'y' : 'ies') + ' ago' + (x.hook ? '; their own: ' + x.hook : '') + ')').join('\n'));
    const order = { active: 0, waiting: 1, dormant: 2 };
    const open = Object.values(s.threads).filter((t) => !CLOSED_STATUS.has(t.status)).map((t) => [t, threadStatus(t, now)])
      .sort((a, b) => order[a[1]] - order[b[1]] || ({ major: 0, minor: 1, routine: 2 }[a[0].level] - { major: 0, minor: 1, routine: 2 }[b[0].level]) || a[0].openedAt - b[0].openedAt);
    if (open.length) out.push('## Open threads\n' + open.map(([t, st]) => '- ' + t.owners.map(name).join(', ') + ' (' + t.kind + (st !== 'active' ? ', ' + st : '') + (t.level === 'major' ? ', major' : '') + (clk ? ', since ' + agoText(s, t.openedAt) : '') + (dueStatus(s, t) ? ', ' + dueStatus(s, t).when : '') + '): ' + t.text + (t.steps.length ? ' — so far: ' + t.steps[t.steps.length - 1].text : '')).join('\n'));
    const sched = open.map(([t]) => [t, dueStatus(s, t)]).filter(([, d]) => d && (d.state !== 'later' || (d.days != null && d.days <= 14)));
    const ORDER = { overdue: 0, today: 1, soon: 2, later: 3, waiting: 4 };
    if (sched.length) out.push('## Coming up\n(Worked out from the story clock. Something overdue has NOT happened off-screen: bring it up, or let the characters notice it was missed.)\n' +
      sched.sort((a, b) => ORDER[a[1].state] - ORDER[b[1].state] || (a[1].days || 0) - (b[1].days || 0)).map(([t, d]) => '- ' + d.when[0].toUpperCase() + d.when.slice(1) + ': ' + t.text + ' (' + t.owners.map(name).join(', ') + ')').join('\n'));
    const refText = refPinned(chat);
    if (refText) out.push(refText);
    const ideas = ((settings.director || 'lively') !== 'off' && chat.directorIdeas && chat.directorIdeas.ideas) || [];
    if (ideas.length) out.push('## What could happen next\n(Ideas, not events. When a scene allows, bring in one of them naturally — or something like it — so the story moves without waiting for the user. Never force one, never use several at once, never decide what the user\'s character does.)\n' + ideas.map((x) => '- ' + x.text + (x.why ? ' (' + x.why + ')' : '')).join('\n'));
    const secrets = Object.values(s.secrets);
    if (secrets.length) {
      out.push('## Who knows what\n(Characters only know the secrets listed for them; never let anyone act on a secret they do not know.)\n' + secrets.map((x) => {
        const k = Object.entries(x.knows);
        const who = (kind) => k.filter(([, v]) => v.kind === kind).map(([w, v]) => name(w) + (v.belief ? ' (wrongly believes ' + v.belief + ')' : '')).join(', ');
        return '- ' + x.text + ' (' + name(x.owner) + '\'s). Knows: ' + who('knows') + (who('suspects') ? '. Suspects: ' + who('suspects') : '') + (who('believes') ? '. Believes otherwise: ' + who('believes') : '');
      }).join('\n'));
    }
    const LABEL = { basics: 'Basics', appearance: 'Appearance', personality: 'Personality', values: 'Values', motivations: 'Motivations', fears: 'Fears & insecurities', conflicts: 'Inner conflicts', style: 'How they talk & show affection', patterns: 'Usual reactions', skills: 'Skills', likes: 'Likes', dislikes: 'Dislikes', boundaries: 'Boundaries', backstory: 'Backstory', development: 'How they have changed', wants: 'Wants now' };
    const chars = Object.values(s.chars).filter((c) => c.kind === 'person');
    if (chars.length) {
      out.push('## Characters\n' + chars.map((c) => {
        const L = ['### ' + c.name + (c.aliases.length ? ' (' + c.aliases.join(', ') + ')' : '')];
        const portrait = (chat.statePortraits || {})[c.id];
        if (portrait) L.push('Who they are now: ' + portrait.text);
        const times = clk ? charTimes(chat, c.id) : '';
        if (times) L.push('- Time: ' + times);
        for (const f of Object.keys(LABEL)) {
          const v = live(c.fields[f]).filter((i) => !TRAIT_FIELDS.has(f) || established(i));
          if (v.length) L.push('- ' + LABEL[f] + ': ' + v.map((i) => i.text).join('; '));
        }
        for (const [o, v] of Object.entries(c.views)) {
          const b = s.bonds[bondKey(c.id, o)];
          if (!Object.keys(v).length) continue;
          L.push('- Towards ' + name(o) + ': ' + Object.entries(v).map(([p, x]) => ({ feelings: 'feels', trust: 'trust', thinks: 'sees it as', intends: 'intends' }[p] + ' ' + x.text)).join('; ') + (b && b.stands ? ' (where they stand: ' + b.stands.text + ')' : ''));
        }
        return L.length > 1 ? L.join('\n') : '';
      }).filter(Boolean).join('\n\n'));
    }
    const groups = Object.values(s.groups);
    if (groups.length) out.push('## Groups\n' + groups.map((g) => '- ' + g.name + ': ' + g.members.map(name).join(', ') + Object.entries(g.parts).map(([p, xs]) => '. ' + p[0].toUpperCase() + p.slice(1) + ': ' + xs.map((x) => x.text).join('; ')).join('')).join('\n'));
    const things = Object.values(s.chars).filter((c) => c.kind !== 'person');
    const world = Object.values(s.world).filter((w) => w !== time);
    if (world.length || things.length) out.push('## World\n' + world.map((w) => '- ' + w.key + ': ' + w.text).concat(things.map((c) => '- ' + c.name + ' (' + c.kind + ')' + ['basics', 'appearance', 'backstory'].map((f) => live(c.fields[f])[0]).filter(Boolean).map((i) => ': ' + i.text).join(''))).join('\n'));
    const moments = s.moments.filter((m) => m.level === 'major' || m.at > now - 30);
    if (moments.length) out.push('## Story moments\n' + moments.map((m) => '- (reply ' + m.at + (clk ? ', ' + agoText(s, m.at) : '') + ') ' + m.who.map(name).join(', ') + ': ' + m.text +
      [['impact', 'it left'], ['consequence', 'since then'], ['resolution', 'resolved'], ['lingering', 'still']].filter(([k]) => m[k]).map(([k, w]) => '; ' + w + ': ' + m[k]).join('')).join('\n'));
    if (chat.chapters.length) out.push('## History, chapter by chapter\n' + chaptersText(chat, Infinity));
    out.push('## Remember: the user\'s instructions come first\n' + [must, rules, BRACKETS].filter(Boolean).join('\n'));
    return out.join('\n\n');
  }
  // How big things are (for watching growth; nothing is cut by them). Tokens ≈ characters / 3.5.
  const KEEPER_CONTEXT_TOKENS = 128000;
  function stateSizes(chat) {
    const tok = (n) => Math.round(n / 3.5).toLocaleString();
    const pinned = (statePinned(chat) || '').length;
    const view = stateView(chat).length;
    const n = chat.log.length || 1;
    return 'pinned message ' + pinned.toLocaleString() + ' characters (about ' + tok(pinned) + ' tokens) · keeper\'s view of the state ' + tok(view) + ' tokens (' +
      Math.round(view / 3.5 / KEEPER_CONTEXT_TOKENS * 100) + '% of its context before any replies) · growth about ' + Math.round(pinned / n * 100).toLocaleString() + ' characters per 100 replies · ' +
      (chat.stateLog || []).length + ' changes, ' + Object.keys(chat.statePortraits || {}).length + ' portraits, last review after reply ' + (chat.reviewAt || 0) +
      ' · keeper answer form: ' + (!useStrict() ? (strictLevel === 0 ? 'plain JSON (the strict forms were refused)' : 'plain JSON') : strictLevel === 2 ? 'small per-kind forms' : 'single form (the per-kind forms were refused)');
  }
  // Everything about a State story that helps find problems (Diagnostics; no story text).
  function stateDiagnostics(chat) {
    const s = chat.state || {};
    const L = [];
    const name = (id) => (s.chars && s.chars[id] ? s.chars[id].name : id);
    // Refusals: recent count and the top reasons.
    const ref = (chat.stateRefused || []).slice(-200);
    const why = {};
    for (const x of ref) why[x.why] = (why[x.why] || 0) + 1;
    L.push('Refused (newest ' + ref.length + '): ' + (Object.entries(why).sort((a, b) => b[1] - a[1]).slice(0, 6).map(([w, n]) => n + '× ' + w).join(' · ') || 'none') +
      ' · answers cut off and split so far: ' + (chat.cutOffs || 0) + ' · answers with extra text after the JSON read anyway (this page): ' + (parseStateAnswer.quirks || 0) + (parseStateAnswer.last ? ' (last: ' + parseStateAnswer.last + ')' : ''));
    // The clock, the scene, the schedule.
    const open = Object.values(s.threads || {}).filter((t) => !CLOSED_STATUS.has(t.status));
    const ds = open.map((t) => dueStatus(s, t)).filter(Boolean);
    L.push('Clock: ' + clockText(s) + ' · set in reply ' + ((s.clock || {}).at || 0) + ' · current scene since reply ' + ((s.scene || {}).at || '—') +
      ' · threads: ' + open.length + ' open (' + open.filter((t) => t.scope === 'scene').length + ' of this scene), ' + Object.values(s.threads || {}).filter((t) => t.status === 'ended').length + ' ended with their scene · schedule: ' +
      ds.filter((d) => d.state === 'overdue').length + ' overdue, ' + ds.filter((d) => d.state === 'today').length + ' due today, ' + ds.filter((d) => d.state === 'soon' || d.state === 'later').length + ' upcoming, ' + ds.filter((d) => d.state === 'waiting').length + ' waiting on something');
    // Roles.
    const rom = Object.values(s.chars || {}).filter((c) => c.romance !== undefined);
    L.push('Roles: MC ' + (s.mc ? name(s.mc.id) + ' (' + (s.mc.by === 'user' ? 'set by you' : 'suggested') + ')' : 'none yet') + ' · romantic interests: ' +
      (rom.map((c) => c.name + (c.romance ? '' : ' (marked NOT)') + (c.romanceBy === 'user' ? ' (you)' : ' (suggested)')).join(', ') || 'none') + ' · last suggestion after reply ' + (chat.rolesAt == null ? '—' : chat.rolesAt) +
      ' · spotlight: ' + (() => { const sp = spotlight(chat); return sp.marked < SPOTLIGHT_MIN ? 'off (' + sp.marked + ' marked, needs ' + SPOTLIGHT_MIN + ')' : sp.all.map((x) => x.c.name + ' ' + x.ago).join(', ') + ' (replies since; pinned: ' + (sp.quiet.map((x) => x.c.name).join(', ') || 'none') + ')'; })() +
      ' · cast from the first message: ' + (((chat.setupCast || {}).cast || []).length) + ' (' + (((chat.setupCast || {}).cast || []).filter((c) => c.main).map((c) => c.name).join(', ') || 'no main') + ')');
    // Devices and sync.
    L.push('Devices: this one ' + (deviceId || '?') + ' · writing device for this story: ' + (chat.writer ? chat.writer.device + (chat.writer.device === deviceId ? ' (this one)' : '') + ', claimed ' + ago(chat.writer.at) : 'none yet') +
      ' · this device ' + (isWriter(chat) ? 'updates it' : 'only shows the synced copy') + ' · stories deleted: ' + deletedChats.length +
      ' · pinned message: last written ' + ago(chat.memoryMsgAt) + ' by ' + (chat.memoryMsgBy ? chat.memoryMsgBy + (chat.memoryMsgBy === deviceId ? ' (this one)' : '') : '?') + ', ' + (pinnedUpToDate(chat) ? 'up to date' : 'out of date') + ', since this page opened: ' + pinWrites + ' written here, ' + pinSkipped + ' left to the writing device');
    // Rebuild status: the oldest reading in the story, and the badge.
    const vs = chat.log.map((e) => e.v || '');
    const oldest = vs.length ? vs.reduce((a, b) => (cmpVersion(a || '0', b || '0') <= 0 ? a : b)) : '';
    L.push('Rebuild: ' + (rebuildDue(chat) ? 'RECOMMENDED (↻ badge showing)' : chat.rebuildPutOff === REBUILD_FROM ? 'put off with "Not now"' : 'not needed') + ' · oldest reading in the story: ' + (oldest ? 'v' + oldest : vs.length ? 'unrecorded (older than 4.7.4)' : '—') +
      ' · last big change: v' + REBUILD_FROM + (chat.rebuiltWith ? ' · rebuilt with v' + chat.rebuiltWith : ''));
    // Timing and the ideas.
    const lr = chat.lastRun;
    const reads = (chat.jobs || []).filter((j) => /^Read /.test(j.label || '') && j.ok);
    L.push('Last update: ' + (lr ? ago(lr.at) + ', ' + Math.round(lr.ms / 1000) + ' s for ' + lr.replies + ' repl' + (lr.replies === 1 ? 'y' : 'ies') + ' (' + lr.requests + ' steps' + (lr.rebuild ? ', a rebuild' : '') + ')' : '—') +
      ' · reading requests lately: ' + (reads.length ? Math.round(reads.reduce((a, j) => a + (j.ms || 0), 0) / reads.length / 1000) + ' s on average (' + reads.length + ')' : '—') +
      ' · ideas: ' + (chat.directorIdeas ? chat.directorIdeas.ideas.length + ' written after reply ' + chat.directorIdeas.at : 'none yet') + ' (' + (settings.director || 'lively') + ')' +
      ' · stall signs now: ' + (stallSigns(chat).lines.length) + ' · hold back: ' + (Number(settings.holdBack) || 0));
    return L.join('\n') + '\n';
  }
  function buildStatePlan(chat) {
    if (chat.awaitingRebuild) return null;
    const head = statePinned(chat);
    if (!head.trim()) return null;
    return {
      prefix: MEM_START + '\n(Background notes for story continuity. Use them silently; do not quote, mention or reply to them.)\n\n',
      suffix: '\n' + MEM_END, head, tail: '', charTitle: 'Characters', core: [], extra: [], log: [], budget: Infinity,
    };
  }


  // ---------------------------------------------------------------------------
  // Memory injection
  // ---------------------------------------------------------------------------

  // Does `text` mention `key` as a whole word (any language, any case)?
  function mentions(text, key) {
    const k = String(key || '').trim();
    if (k.length < 2) return false;
    const esc = k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp('(^|[^\\p{L}\\p{N}])' + esc + '($|[^\\p{L}\\p{N}])', 'iu').test(text);
  }

  function entryKeys(e) {
    return [e.name].concat(e.aliases || []);
  }

  function sectionOf(text, title) {
    const m = String(text || '').match(new RegExp('^##\\s*' + title + '[^\\n]*\\n([\\s\\S]*?)(?=^##\\s|$(?![\\s\\S]))', 'im'));
    return m ? m[1] : '';
  }

  // Entries that are part of what is happening now: marked "always", named in
  // the current scene, or mentioned in the latest messages.
  function entriesInPlay(chat) {
    const recent = [sectionOf(chat.memory, 'Current Scene')];
    if (seenMsgs[chat.id]) recent.push(...[...seenMsgs[chat.id].values()].slice(-3).map((m) => m.text));
    recent.push(...chat.log.slice(-2).map((e) => e.text));
    const text = recent.join('\n');
    return chat.entries.filter((e) => e.always || entryKeys(e).some((k) => mentions(text, k)));
  }

  // What may be attached to the next message in a chat. The page hook picks
  // from it when the message is sent, adding entries the message mentions.
  // The history for the storyteller: the newest chapters in full, older ones
  // by title only once they no longer fit.
  // The newest chapters are in the pinned message in full; older ones short.
  const FULL_CHAPTERS = 8;
  const SHORTEN_PER_UPDATE = 6;
  // The keeper's format lines ("=== CHAPTER: … ===", "=== CAST === …") are not
  // part of a chapter: taken out when it is written, and from older ones here.
  function cleanChapterText(t) {
    return String(t || '').replace(/\n?[^\S\n]*=+[^\S\n]*CAST\b[\s\S]*$/i, '')
      // A bare list of names (the cast written without its heading) on its own line.
      .replace(/^[^\S\n]*(?:[A-Z\u00C0-\u024F\uAC00-\uD7A3][\p{L}'’-]*(?: [A-Z][\p{L}'’-]*)?\s*,\s*){2,}[A-Z\u00C0-\u024F\uAC00-\uD7A3][\p{L}'’-]*(?: [A-Z][\p{L}'’-]*)?\.?[^\S\n]*$/gmu, '').replace(/^[^\S\n]*[*#_]*[^\S\n]*=+[^\S\n]*CHAPTER\b[^=\n]*=+[^\S\n]*/gim, '').trim();
  }
  function chaptersText(chat, budget) {
    const lines = [];
    let size = 0;
    // A chapter that tells the same events as one of the two before it (a
    // rebuild can write one twice) is left out of the pinned message.
    const sig = chat.chapters.map((c) => sigWords(cleanChapterText(c.short || c.text)));
    const repeat = (i) => [i - 1, i - 2].some((j) => { if (j < 0) return false; const a = sig[i], b = sig[j]; if (a.size < 8 || b.size < 8) return false; let n = 0; for (const w of a) if (b.has(w)) n++; return n / Math.min(a.size, b.size) >= 0.7; });
    for (let i = chat.chapters.length - 1; i >= 0; i--) {
      const c = chat.chapters[i];
      if (settings.momentsShown !== 'all' && repeat(i)) continue;
      // Older chapters: their short version (the full one stays stored).
      const old = c.short && i < chat.chapters.length - FULL_CHAPTERS && settings.momentsShown !== 'all';
      const full = 'Chapter ' + (i + 1) + ': ' + c.title + '\n' + cleanChapterText(old ? c.short : c.text);
      const short = 'Chapter ' + (i + 1) + ': ' + c.title;
      const t = size + full.length <= budget ? full : short;
      lines.unshift(t);
      size += t.length + 2;
    }
    return lines.join('\n\n');
  }

  function buildPlan(chat, size) {
    if (stateMode(chat)) return buildStatePlan(chat);
    if (factsMode(chat)) return buildFactsPlan(chat, size);
    const head = [];
    const budget = size || Math.max(2000, Number(settings.injectBudget) || DEFAULT_SETTINGS.injectBudget);
    if (chat.pinned.trim()) head.push('## Must remember\n' + chat.pinned.trim());
    if (chat.chapters.length) head.push('## The story so far, chapter by chapter\n' + chaptersText(chat, Math.round(budget * 0.3)));
    if (chat.memory.trim()) head.push('## The story now\n' + chat.memory.trim());
    const inPlay = new Set(entriesInPlay(chat));
    // A slimmed-down entry (made with "Slim down") is what the AI reads; the full one stays here.
    const pack = (e) => ({ name: e.name, kind: e.kind || '', keys: entryKeys(e), text: e.slim && e.slim.text ? e.slim.text : e.text });
    const plan = {
      prefix: MEM_START + '\n(Background notes for story continuity. Use them silently; do not quote, mention or reply to them.)\n\n',
      suffix: '\n' + MEM_END,
      head: head.join('\n\n'),
      // With no size limit (the pinned memory message) every entry goes in, in full.
      core: chat.entries.filter((e) => size === Infinity || inPlay.has(e)).map(pack),
      extra: chat.entries.filter((e) => size !== Infinity && !inPlay.has(e)).map(pack),
      // Everything since the last chapter (or at least the newest logAttach),
      // newest first as far as the space allows.
      log: chat.log.slice(-Math.max(Math.max(0, Number(settings.logAttach) || 0), chat.log.filter((e) => e.chapter == null).length))
        .map((e) => e.text),
      budget,
    };
    return plan.head || plan.core.length || plan.extra.length || plan.log.length ? plan : null;
  }

  // The facts format's layout: Must remember → Now → Characters, places &
  // things (main characters first) → World → Story moments → History,
  // chapter by chapter → Recent events.
  // "Story moments": one list for the whole story in place of each
  // character's key moments. The newest STORY_MAJOR major moments (turning
  // points count as major), STORY_MINOR minor and STORY_ROUTINE routine ones,
  // plus each character's newest major moment so no one is left without one.
  // The same event under several people is listed once, with all their names.
  const STORY_MAJOR = 40, STORY_MINOR = 15, STORY_ROUTINE = 5;
  function storyMoments(chat) {
    const skip = new Set((chat.ignored || []).map((n) => n.toLowerCase()));
    const recs = allRecords(chat).filter((r) => r.k === 'moment' && r.s && !skip.has(r.s.toLowerCase()) && !PLACEHOLDER_SUBJECT_RE.test(r.s.trim()));
    const tiered = recs.some((r) => r.tier || r.imp);
    const kept = chat.keptMoments || [];
    const tierOf = (r) => (r.manual || kept.includes(r.id) || r.tier === 'turning' || r.imp ? 'major'
      : tiered ? (r.tier === 'major' ? 'major' : r.tier || 'minor') : (BIG_MOMENT_RE.test(r.v) ? 'major' : 'minor'));
    const list = [];
    for (const r of recs) {
      const w = sigWords(r.v);
      const twin = list.find((m) => m.at === r.at && (() => { let n = 0; for (const a of w) if (m.w.has(a)) n++; return n >= 2 && n / Math.min(w.size, m.w.size || 1) >= 0.5; })());
      const t = tierOf(r);
      if (twin) {
        if (!twin.who.some((x) => x.toLowerCase() === r.s.toLowerCase())) twin.who.push(r.s);
        if (r.v.length > twin.v.length) { twin.v = r.v; twin.w = w; }
        if (['major', 'minor', 'routine'].indexOf(t) < ['major', 'minor', 'routine'].indexOf(twin.t)) twin.t = t;
      } else list.push({ at: r.at, v: r.v, w, who: [r.s], t });
    }
    const order = (a, b) => (a.at === Infinity ? 1e9 : a.at) - (b.at === Infinity ? 1e9 : b.at);
    list.sort(order);
    const pick = new Set();
    const newest = (t, n) => list.filter((m) => m.t === t).slice(-n).forEach((m) => pick.add(m));
    newest('major', STORY_MAJOR); newest('minor', STORY_MINOR); newest('routine', STORY_ROUTINE);
    const covered = new Set();
    for (const m of pick) for (const n of m.who) covered.add(n.toLowerCase());
    for (let i = list.length - 1; i >= 0; i--) {
      const m = list[i];
      if (m.t !== 'major' || pick.has(m)) continue;
      if (m.who.some((n) => !covered.has(n.toLowerCase()))) { pick.add(m); for (const n of m.who) covered.add(n.toLowerCase()); }
    }
    const shown = list.filter((m) => pick.has(m));
    return { left: list.length - shown.length, lines: shown.map((m) => '- ' + (m.at !== Infinity ? '(reply ' + m.at + ') ' : '') + m.who.join(', ') + ': ' + m.v) };
  }
  // A section the keeper kept adding to: the same point said again in other
  // words is kept once (the first, which is the keeper's newest wording), and
  // in the world only the first "Time:" line (older times are out of date).
  function tidyBullets(text, world) {
    const lines = String(text || '').split('\n');
    const kept = [];
    const seen = [];
    let time = false;
    for (const l of lines) {
      const b = l.match(/^\s*[-*•]\s+(.*)$/);
      if (!b) { kept.push(l); continue; }
      if (world && /^\**\s*(time|date|when)\s*\**\s*:/i.test(b[1])) { if (time) continue; time = true; }
      const w = sigWords(b[1]);
      if (w.size >= 3 && seen.some((o) => { let n = 0; for (const a of w) if (o.has(a)) n++; return n / Math.min(w.size, o.size) >= 0.7; })) continue;
      seen.push(w);
      kept.push(l);
    }
    return kept.join('\n');
  }
  function buildFactsPlan(chat, size) {
    const budget = size || Math.max(2000, Number(settings.injectBudget) || DEFAULT_SETTINGS.injectBudget);
    const head = [];
    if (chat.pinned.trim()) head.push('## Must remember\n' + chat.pinned.trim());
    const commits = factsMode(chat) ? commitState(chat) : null;
    const threads = (t) => commits && settings.threadsShown !== 'keeper' ? commits.openThreads(t) : tidyBullets(t).split('\n').filter((l) => !(commits && /^\s*[-*•]\s/.test(l) && commits.closedThread(l))).join('\n');
    const now = ['Current Scene', 'Open Threads'].map((t) => [t, t === 'Open Threads' ? threads(sectionOf(chat.memory, t).trim()) : sectionOf(chat.memory, t).trim()]).filter(([, x]) => x);
    // Any other section the keeper wrote (except the world) belongs to "now" too.
    const others = (chat.memory.match(/^##\s*(.+?)\s*$/gm) || []).map((h) => h.replace(/^##\s*/, '').trim())
      .filter((t) => !/^(current scene|open threads|world & timeline|story so far)$/i.test(t)).map((t) => [t, sectionOf(chat.memory, t).trim()]).filter(([, x]) => x);
    if (now.length || others.length) head.push('## Now\n' + now.concat(others).map(([t, x]) => '### ' + t + '\n' + x).join('\n\n'));
    // Right after "Now": so a character never knows what they should not.
    const secrets = secretsText(chat);
    if (secrets) head.push('## Who knows what\n(Characters only know the secrets listed for them; never let anyone act on a secret they do not know.)\n' + secrets);
    const tail = [];
    let world = tidyBullets(sectionOf(chat.memory, 'World & Timeline').trim(), true);
    // The keeper's old "Turning points:" list is left out: the story moments replace it.
    if (settings.momentsShown !== 'all') {
      world = world.replace(/\n*\**turning points:?\**[\s\S]*$/i, '').trim();
      if (world) tail.push('## World\n' + world);
      const sm = storyMoments(chat);
      if (sm.lines.length) tail.push('## Story moments (oldest first)\n' + (sm.left ? '(' + sm.left + ' older moments are left out here; History covers them.)\n' : '') + sm.lines.join('\n'));
    } else if (world) tail.push('## World & Timeline\n' + world);
    if (chat.chapters.length) tail.push('## History, chapter by chapter\n' + chaptersText(chat, Math.round(budget * 0.3)));
    const inPlay = new Set(entriesInPlay(chat));
    const main = new Set(mainCharacters(chat));
    const order = chat.entries.slice().sort((a, b) => (main.has(b) - main.has(a)) || ((a.kind || 'character') === 'character' ? 0 : 1) - ((b.kind || 'character') === 'character' ? 0 : 1) || (b.records || 0) - (a.records || 0));
    // The pinned message's shorter versions (the full entries stay stored):
    // main characters and anyone in the current scene get the pinned version,
    // other characters only their few lines (unless "All" is chosen in Settings).
    const pinnedText = (e) => {
      if (settings.momentsShown === 'all') return e.text;
      if (!main.has(e) && !inPlay.has(e) && e.miniText) return e.miniText;
      // (An empty pinned version — e.g. only unsorted facts — means nothing to show.)
      return e.pinText != null ? e.pinText : e.text;
    };
    const pack = (e) => ({ name: e.name, kind: e.kind || '', keys: entryKeys(e), text: pinnedText(e) });
    const plan = {
      prefix: MEM_START + '\n(Background notes for story continuity. Use them silently; do not quote, mention or reply to them.)\n\n',
      suffix: '\n' + MEM_END,
      head: head.join('\n\n'),
      tail: tail.join('\n\n'),
      charTitle: 'Characters, places & things',
      core: order.filter((e) => size === Infinity || inPlay.has(e)).map(pack).filter((x) => x.text.trim()),
      extra: order.filter((e) => size !== Infinity && !inPlay.has(e)).map(pack).filter((x) => x.text.trim()),
      log: chat.log.slice(-Math.max(Math.max(0, Number(settings.logAttach) || 0), chat.log.filter((e) => e.chapter == null).length)).map((e) => e.text),
      budget,
    };
    return plan.head || plan.tail || plan.core.length || plan.extra.length || plan.log.length ? plan : null;
  }

  function publishInjectMap() {
    const map = {};
    const every = Number(settings.injectEvery) || 0;
    for (const id of Object.keys(chats)) {
      const c = chats[id];
      if (!c.enabled || memoryInMessage(c)) continue;
      // No pinned memory message (none yet, or it was deleted when the user went
      // back): the very next message carries the memory, so it can be pinned,
      // whatever "attach the memory every N messages" says.
      const needsPin = settings.memoryMessage && settings.pinMemory && !c.pinnedMemoryId;
      if (!needsPin) {
        if (!(every > 0)) continue;
        if (c.sentSinceInject > 0 && c.sentSinceInject < every) continue;
      }
      {
        const plan = buildPlan(c);
        if (plan) map[id] = plan;
      }
    }
    // Sent as an event (the site may rewrite <html> attributes), plus an
    // attribute as a fallback. At document-start <html> may not exist yet.
    document.dispatchEvent(new CustomEvent('smx:inject', { detail: JSON.stringify(map) }));
    if (document.documentElement) document.documentElement.setAttribute('data-smx-inject', JSON.stringify(map));
    else setTimeout(publishInjectMap, 50);
  }

  // ---------------------------------------------------------------------------
  // Conversation parsing
  // ---------------------------------------------------------------------------

  const ROLE_KEYS = ['origin', 'role', 'sender', 'author', 'from', 'senderType', 'isBot', 'isUser', 'fromUser', 'byUser'];
  const TEXT_KEYS = ['elements', 'text', 'content', 'message', 'body', 'markdown'];
  const ROLE_WORD = /^(user|human|assistant|bot|ai|model|character|system)$/i;

  function looksLikeMessage(o) {
    return !!o && typeof o === 'object' && !Array.isArray(o) &&
      (ROLE_KEYS.some((k) => k in o) || (typeof o.type === 'string' && ROLE_WORD.test(o.type))) &&
      TEXT_KEYS.some((k) => k in o);
  }

  function findMessageArray(data) {
    if (!data || typeof data !== 'object') return [];
    for (const k of ['messages', 'chatMessages', 'items']) {
      if (Array.isArray(data[k]) && data[k].some(looksLikeMessage)) return data[k];
    }
    if (Array.isArray(data) && data.some(looksLikeMessage)) return data;
    const queue = [[data, 0]];
    while (queue.length) {
      const [node, depth] = queue.shift();
      if (depth > 4 || !node || typeof node !== 'object') continue;
      for (const v of Object.values(node)) {
        if (Array.isArray(v) && v.some(looksLikeMessage)) return v;
        if (v && typeof v === 'object') queue.push([v, depth + 1]);
      }
    }
    return [];
  }

  function textOf(m) {
    if (Array.isArray(m.elements)) {
      const t = m.elements.filter((e) => e && typeof e.text === 'string').map((e) => e.text).join('\n');
      if (t) return t;
    }
    for (const k of ['text', 'content', 'message', 'body', 'markdown']) {
      const v = m[k];
      if (typeof v === 'string') return v;
      if (Array.isArray(v)) return v.map((p) => (typeof p === 'string' ? p : (p && p.text) || '')).join('\n');
    }
    return '';
  }

  function roleOf(m) {
    if (m.isUser === true || m.fromUser === true || m.byUser === true) return 'user';
    if (m.isBot === true || m.isUser === false || m.fromUser === false) return 'assistant';
    const typeRole = typeof m.type === 'string' && ROLE_WORD.test(m.type) ? m.type : '';
    const r = String(m.origin || m.role || m.sender || m.author || m.from || m.senderType || typeRole || '').toLowerCase();
    if (/system/.test(r)) return 'system';
    if (/user|human/.test(r)) return 'user';
    return 'assistant';
  }

  function hashText(t) {
    let h = 5381;
    for (let i = 0; i < t.length; i++) h = ((h << 5) + h + t.charCodeAt(i)) | 0;
    return (h >>> 0).toString(36);
  }

  // Every version of every message seen per chat (regenerated replies
  // included), for the count of all versions.
  const versionsSeen = {};

  function extractMessages(data) {
    const arr = findMessageArray(data);
    for (const m of arr) {
      if (!m || !m.id || !m.conversationId) continue;
      const cid = String(m.conversationId).toLowerCase();
      (versionsSeen[cid] = versionsSeen[cid] || new Set()).add(String(m.id));
    }
    const out = arr.filter(looksLikeMessage).map((m) => ({
      id: String(m.id || m._id || m.chatMessageId || m.uuid || ('h-' + roleOf(m) + '-' + hashText(textOf(m)))),
      role: roleOf(m),
      text: ownText(textOf(m)),
      t: Date.parse(m.createdAt || m.created_at || '') || 0,
      index: typeof m.index === 'number' ? m.index : null,
      version: typeof m.version === 'number' ? m.version : 0,
    })).filter((m) => m.role !== 'system' && m.text);
    if (out.length > 1 && out.every((m) => m.t)) out.sort((a, b) => a.t - b.t);
    return latestVersions(out);
  }

  // MiniApps lists every version of a regenerated (or re-edited) message at
  // the same index, each with its own version number; only the newest is part
  // of the story. The index can start again within a chat, so messages that
  // share an index but not a version history (same version) are all kept.
  function latestVersions(msgs) {
    // In time order, a higher version replaces the most recent earlier message
    // with the same index and role (the one it is a new version of).
    const order = msgs.slice().sort((a, b) => (a.t || 0) - (b.t || 0));
    const drop = new Set();
    const kept = [];
    for (const m of order) {
      if (m.index != null && m.version > 0) {
        for (let i = kept.length - 1; i >= 0; i--) {
          const k = kept[i];
          if (k.index === m.index && k.role === m.role && k.version < m.version) { drop.add(k); kept.splice(i, 1); break; }
        }
      }
      kept.push(m);
    }
    return msgs.filter((m) => !drop.has(m));
  }

  function titleOf(data) {
    if (!data || typeof data !== 'object') return '';
    const c = data.conversation || data;
    return String(c.title || (c.tool && c.tool.title) || (data.tool && data.tool.title) || '').slice(0, 80);
  }

  // Messages that come after the last one we already folded into memory.
  function unprocessed(chat, msgs) {
    const done = new Set(chat.processedIds);
    let last = -1;
    for (let i = msgs.length - 1; i >= 0; i--) {
      if (done.has(msgs[i].id)) { last = i; break; }
    }
    return msgs.slice(last + 1);
  }

  // ---------------------------------------------------------------------------
  // Talking to the MiniApps API through the page hook
  // ---------------------------------------------------------------------------

  function rpc(method, path, body, cache) {
    return new Promise((resolve, reject) => {
      const id = Math.random().toString(36).slice(2);
      const evName = 'smx:rpc:' + id;
      const timer = setTimeout(() => { document.removeEventListener(evName, onRes); reject(new Error('MiniApps request timed out')); }, 60000);
      function onRes(ev) {
        clearTimeout(timer);
        document.removeEventListener(evName, onRes);
        let d;
        try { d = JSON.parse(ev.detail); } catch (e) { reject(new Error('Bad response')); return; }
        let json = null;
        try { json = d.text ? JSON.parse(d.text) : {}; } catch (e) { /* not JSON */ }
        if (!d.ok) {
          const msg = (json && json.message) || d.text || 'request failed';
          reject(new Error('MiniApps HTTP ' + d.status + ': ' + String(msg).slice(0, 200)));
          return;
        }
        resolve(json);
      }
      document.addEventListener(evName, onRes);
      document.dispatchEvent(new CustomEvent('smx:rpc', { detail: JSON.stringify({ id, method, path, body, cache }) }));
    });
  }

  // Tests can make every wait shorter (smx:timeScale in the page's storage).
  const TIME_SCALE = (() => { try { return Math.min(1, Math.max(0.05, Number(localStorage.getItem('smx:timeScale')) || 1)); } catch (e) { return 1; } })();
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms * TIME_SCALE));

  function uuid4() {
    if (typeof crypto !== 'undefined' && crypto.randomUUID) return crypto.randomUUID();
    return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
      const r = Math.random() * 16 | 0;
      return (c === 'x' ? r : (r & 0x3 | 0x8)).toString(16);
    });
  }

  // ---------------------------------------------------------------------------
  // Memory-keeper AI
  // ---------------------------------------------------------------------------

  function gmRequest() {
    if (typeof GM !== 'undefined' && GM && typeof GM.xmlHttpRequest === 'function') return GM.xmlHttpRequest;
    if (typeof GM_xmlhttpRequest === 'function') return GM_xmlhttpRequest;
    return null;
  }

  // Memory-keeper requests may take long on a local model (Ollama on a home PC): up to 15 minutes.
  function postJSON(url, headers, body) {
    return requestJSON('POST', url, headers, body, 900000);
  }

  async function requestJSON(method, url, headers, body, timeout = 180000) {
    const gm = gmRequest();
    let res;
    if (gm) {
      res = await new Promise((resolve, reject) => {
        gm({
          method, url, headers, data: body === undefined ? undefined : JSON.stringify(body), timeout,
          onload: (r) => resolve({ status: r.status, text: r.responseText }),
          onerror: () => reject(new Error('Network error contacting ' + new URL(url).hostname)),
          ontimeout: () => reject(new Error('Timed out contacting ' + new URL(url).hostname)),
        });
      });
    } else {
      const r = await fetch(url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
      res = { status: r.status, text: await r.text() };
    }
    let json = null;
    try { json = JSON.parse(res.text); } catch (e) { /* ignore */ }
    if (res.status < 200 || res.status >= 300) {
      const msg = (json && json.error && (json.error.message || json.error)) || res.text;
      throw new Error('HTTP ' + res.status + ': ' + String(typeof msg === 'string' ? msg : JSON.stringify(msg)).slice(0, 300));
    }
    if (!json) throw new Error('The AI service returned something that was not JSON');
    return json;
  }

  // slot: which helper chat to use when several requests run at once.
  // While bots are being compared, every keeper request goes to the bot under
  // test (in its own helper chat), and its raw answer is kept for the report.
  const compare = { slug: null, slot: 0, raw: null, running: false };
  // The memory keeper's account has run out of money or credits (e.g. DeepSeek's "HTTP 402:
  // Insufficient Balance"): said plainly at the top of the panel until a keeper request works again.
  let keeperOut = null;
  const OUT_OF_CREDIT_RE = /HTTP 402\b|insufficient[ _](balance|quota|credit|funds)|out of credits|credit balance is too low|billing/i;
  function keeperOutText() {
    const ds = /deepseek/i.test(settings.baseUrl || '') || /deepseek/i.test(settings.model || '');
    return '⚠ Your ' + (ds ? 'DeepSeek' : 'memory keeper\'s') + ' balance is empty' + (ds ? ': top up at platform.deepseek.com' : ': top up that account') +
      '. Nothing is lost: the story goes on, and every waiting reply is read once it works again (or tap Update now after topping up).';
  }
  async function callLLM(system, user, slot = 0, opts = {}) {
    let out;
    try { out = compare.slug ? await callMiniApps(system + '\n\n' + user, compare.slot) : await callLLMWith(system, user, slot, opts); }
    catch (e) {
      if (OUT_OF_CREDIT_RE.test(String(e && e.message || e))) {
        const was = keeperOut;
        keeperOut = { at: Date.now(), since: was ? was.since : Date.now(), error: String(e.message || e).slice(0, 160) };
        if (!was) { try { renderPanel(true); } catch (x) { /* the panel is not set up yet */ } }
        throw Object.assign(new Error(keeperOutText().replace(/^⚠ /, '')), { stopped: e.stopped });
      }
      throw e;
    }
    if (keeperOut) { keeperOut = null; try { renderPanel(true); } catch (x) { /* the panel is not set up yet */ } }
    if (compare.raw) compare.raw.push(String(out || ''));
    return out;
  }

  async function callLLMWith(system, user, slot = 0, opts = {}) {
    const s = settings;
    const model = s.model || DEFAULT_MODELS[s.provider] || '';
    // (This tab may have started before the key was saved, or in another tab: look again.)
    if (s.provider !== 'miniapps' && !s.apiKey) { const st = await Store.get('settings', {}); if (st && st.apiKey) settings.apiKey = st.apiKey; }
    if (s.provider !== 'miniapps' && !s.apiKey) throw new Error('No API key on this device: API keys are not synced between devices; paste it in Story Manager → Settings here');
    if (s.provider === 'anthropic') {
      const d = await postJSON('https://api.anthropic.com/v1/messages', {
        'Content-Type': 'application/json',
        'x-api-key': s.apiKey,
        'anthropic-version': '2023-06-01',
        'anthropic-dangerous-direct-browser-access': 'true',
      }, { model, max_tokens: 8192, system, messages: [{ role: 'user', content: user }] });
      return (d.content || []).filter((b) => b.type === 'text').map((b) => b.text).join('');
    }
    if (s.provider === 'openai' && opts.tool) {
      // A strict tool call (DeepSeek's beta address): the answer is the tool's arguments.
      const base = (s.baseUrl || '').replace(/\/+$/, '').replace(/\/v1$/, '') + '/beta';
      const d = await postJSON(base + '/chat/completions', {
        'Content-Type': 'application/json',
        Authorization: 'Bearer ' + s.apiKey,
      }, { model, max_tokens: 8192, messages: [{ role: 'system', content: system }, { role: 'user', content: user }], tools: [opts.tool], tool_choice: { type: 'function', function: { name: opts.tool.function.name } } });
      const m = d.choices && d.choices[0] && d.choices[0].message;
      const call = m && m.tool_calls && m.tool_calls[0];
      opts.finish = d.choices && d.choices[0] && d.choices[0].finish_reason;
      return call && call.function ? call.function.arguments || '' : (m && m.content) || '';
    }
    if (s.provider === 'openai') {
      const base = (s.baseUrl || 'https://api.openai.com/v1').replace(/\/+$/, '');
      const d = await postJSON(base + '/chat/completions', {
        'Content-Type': 'application/json',
        Authorization: 'Bearer ' + s.apiKey,
      }, Object.assign({ model, max_tokens: 8192, messages: [{ role: 'system', content: system }, { role: 'user', content: user }] }, opts.json ? { response_format: { type: 'json_object' } } : {}));
      opts.finish = d.choices && d.choices[0] && d.choices[0].finish_reason;
      return (d.choices && d.choices[0] && d.choices[0].message && d.choices[0].message.content) || '';
    }
    if (s.provider === 'gemini') {
      const url = 'https://generativelanguage.googleapis.com/v1beta/models/' + encodeURIComponent(model) +
        ':generateContent?key=' + encodeURIComponent(s.apiKey);
      const d = await postJSON(url, { 'Content-Type': 'application/json' }, {
        systemInstruction: { parts: [{ text: system }] },
        contents: [{ role: 'user', parts: [{ text: user }] }],
      });
      const parts = (d.candidates && d.candidates[0] && d.candidates[0].content && d.candidates[0].content.parts) || [];
      return parts.map((p) => p.text || '').join('');
    }
    return callMiniApps(system + '\n\n' + user, slot);
  }

  // Uses one of the site's own chatbots as the memory keeper (costs MiniApps credits).
  let toolCache = null;
  // Requests go to a helper chat with the bot (remembered across visits), so
  // they don't each add a chat to the user's MiniApps history. Requests that
  // run at the same time each get their own helper chat (slot).
  const helperChats = [];  // slot -> { slug, id, uses }
  const helperTag = [];    // slot -> { chat, pos } of the latest answer
  const helperKey = (slot) => (slot ? 'helperChat' + slot : 'helperChat');

  // Every helper chat ever used (also old ones after a fresh one was started),
  // so they stay hidden from MiniApps' chat lists.
  let helperAll = [];
  function rememberHelper(cid) {
    if (notHelpers.includes(cid)) return;
    helperIds.add(cid);
    if (location.href.toLowerCase().indexOf(cid) >= 0) setTimeout(() => renderPanel(true), 0);
    if (!helperAll.includes(cid)) { helperAll.push(cid); Store.set('helperAll', helperAll); scheduleSync(); }
    publishHidden();
  }
  const helperRequests = []; // request ids of Story Manager's own messages, hidden before their chat is known
  // The user says a chat is theirs, not a helper chat: forget it everywhere.
  async function notHelper(cid) {
    helperIds.delete(cid);
    helperAll = helperAll.filter((h) => h !== cid);
    await Store.set('helperAll', helperAll);
    for (let slot = 0; slot < helperChats.length; slot++) {
      if (helperChats[slot] && helperChats[slot].id === cid) { helperChats[slot] = null; await Store.set(helperKey(slot), null); }
    }
    notHelpers = [...new Set(notHelpers.concat(cid))];
    await Store.set('notHelpers', notHelpers);
    publishHidden();
    scheduleSync();
  }
  let notHelpers = []; // chats the user said are theirs (synced, so other devices forget them too)

  // The page part reads this at once when the page loads (before the
  // script's own storage is ready), and hears changes as an event.
  function publishSounds() {
    const v = settings.blockSounds === false ? '0' : '1';
    try { localStorage.setItem('smx:blockSounds', v); } catch (e) { /* private mode etc. */ }
    document.dispatchEvent(new CustomEvent('smx:sounds', { detail: v }));
  }

  function publishHidden() {
    const ids = settings.hideHelpers === false ? [] : [...new Set(helperAll.concat([...helperIds], helperRequests))].filter((h) => !notHelpers.includes(h));
    document.dispatchEvent(new CustomEvent('smx:hide', { detail: JSON.stringify(ids) }));
    if (document.documentElement) document.documentElement.setAttribute('data-smx-hide', JSON.stringify(ids));
    try { localStorage.setItem('smx:hide', JSON.stringify(ids)); } catch (e) { /* private mode etc. */ }
  }
  const lastActivity = {}; // chat id -> when the live connection last showed activity in it
  let helperWait = null;   // what the last wait for the bot saw, for Diagnostics
  const chatErrors = {};   // chat id -> { error, code, at }: the site's "ce" (chat error) events
  let lastChatError = null;

  const helperStream = {};  // chat id -> { requestId, text, at }: a reply as it is being written

  // If the bot fails (reports an error, never answers, or rambles on), try
  // again in a fresh helper chat, up to 3 tries in all.
  async function callMiniApps(prompt, slot = 0) {
    for (let attempt = 1; ; attempt++) {
      try {
        return await callMiniAppsOnce(prompt, slot);
      } catch (e) {
        if (!e.botError || attempt >= 3) throw e;
        toast(e.message + ' Trying again in a fresh helper chat…', true);
        helperChats[slot] = null;
        await Store.set(helperKey(slot), null);
        for (let i = 0; i < 15; i++) { await sleep(1000); checkStop(); }
      }
    }
  }

  // Where a reply starts repeating the same passage over and over (at
  // least 2,000 characters of repeats at the end), or -1.
  function loopStart(t) {
    const L = 200;
    if (t.length < 2500) return -1;
    const idx = t.lastIndexOf(t.slice(-L), t.length - L - 1);
    if (idx < 0) return -1;
    const p = t.length - L - idx; // length of the repeated passage
    const n = Math.max(2000, 3 * p);
    if (p > 3000 || t.length < n + p || t.slice(-n) !== t.slice(-n - p, -p)) return -1;
    let at = t.length - n - p;
    while (at > 0 && t[at - 1] === t[at - 1 + p]) at--;
    return at;
  }

  // A MiniApps bot by its slug (the name in its page address): its id, revision and model.
  async function toolBySlug(slug) {
    const tool = await rpc('GET', '/tools/s/' + encodeURIComponent(slug) + '?lang=en');
    if (!tool || !tool.id) throw new Error('MiniApps bot "' + slug + '" not found');
    const t = { slug, id: tool.id, title: tool.title || tool.name || slug, revision: tool.revision || 1, modelId: tool.modelId || (tool.model && tool.model.id) || tool.defaultModelId || '' };
    // A bot without a model of its own uses MiniApps' default for it (as the site does).
    if (!t.modelId) {
      try {
        const d = await rpc('GET', '/ai-models/defaults/by-tool/' + encodeURIComponent(tool.id) + '?revision=' + encodeURIComponent(t.revision));
        t.modelId = (d && d.model && (d.model.id || (typeof d.model === 'string' ? d.model : ''))) || (d && d.modelId) || '';
      } catch (e) { /* tried without one */ }
    }
    return t;
  }
  // The bot whose own page is open (its address is /<slug>, with no chat in it yet), or null.
  const NOT_BOT_PAGES = /^(c|explore|search|settings|account|profile|login|signup|register|pricing|create|projects?|community|notifications|favorites|chats?|tools?|apps?|about|terms|privacy|help|blog|api)$/i;
  function botPageSlug() {
    if (UUID_RE.test(location.href)) return null;
    const parts = location.pathname.split('/').filter(Boolean);
    // The bot's page, or its new-chat page (the bot's name, then e.g. "c" or "new", and no chat yet).
    const ok = parts.length === 1 || (parts.length === 2 && /^(c|chat|chats|new)$/i.test(parts[1]));
    return ok && !NOT_BOT_PAGES.test(parts[0]) && /^[\w.-]{2,100}$/.test(parts[0]) ? parts[0] : null;
  }

  async function callMiniAppsOnce(prompt, slot) {
    const helperChat = helperChats[slot];
    const slug = (compare.slug || settings.miniappsSlug || 'claude-37').trim();
    if (!toolCache || toolCache.slug !== slug) toolCache = await toolBySlug(slug);
    // A tag finds this request's answer among the earlier ones in the chat.
    const tag = 'Request ' + uuid4().slice(0, 8);
    const body = {
      toolId: toolCache.id,
      revision: toolCache.revision,
      modelId: toolCache.modelId,
      requestId: uuid4(),
      elements: [{ type: 'text', text: tag + '. This is a new, separate task: ignore all earlier messages in this chat.\n\n' + prompt }],
      language: 'en',
    };
    helperRequests.push(body.requestId.toLowerCase());
    if (helperRequests.length > 50) helperRequests.shift();
    Store.set('helperRequests', helperRequests);
    publishHidden();
    const rotate = Number(settings.helperRotate) || 0;
    let reuse = !!(helperChat && helperChat.slug === slug && !(rotate && helperChat.uses >= rotate));
    // With the same bot as one of the user's stories, asking MiniApps for a
    // new chat can hand back the user's own (new) story chat. So never start a
    // new helper chat then: keep using an existing one, or stop.
    const storyBot = storyTool(toolCache.id);
    if (!reuse && storyBot) {
      const existing = helperChats.find((h) => h && h.slug === slug);
      if (!existing) {
        publishHidden();
        throw new Error('The memory-keeper bot "' + slug + '" is the bot you write stories with, so Story Manager will not start a chat with it ' +
          '(MiniApps could hand back one of your stories). Pick a different bot in Settings → MiniApps bot.');
      }
      helperChats[slot] = existing;
      reuse = true;
    }
    const usedChat = helperChats[slot];
    if (reuse) body.conversationId = usedChat.id;
    // Messages already in the helper chat are not the answer. (The request
    // itself may not be readable: MiniApps can store long messages as files.)
    const before = new Set();
    if (reuse) {
      try { (await fetchMessages(usedChat.id, { cache: false, mode: 'latest' })).forEach((m) => before.add(m.id)); } catch (e) { /* see below */ }
      if (seenMsgs[usedChat.id]) for (const k of seenMsgs[usedChat.id].keys()) before.add(k);
    }
    let res;
    // Everything the bot sends from here on belongs to this request.
    let sentAt = Date.now();
    if (!reuse) document.dispatchEvent(new CustomEvent('smx:hold'));
    try {
      res = await rpc('POST', '/chat', body);
    } catch (e) {
      if (!reuse) { publishHidden(); throw e; }
      if (storyBot) {
        helperChats[slot] = null;
        await Store.set(helperKey(slot), null);
        throw new Error('The helper chat is gone, and the memory-keeper bot "' + slug + '" is the bot you write stories with, so Story Manager will not start a new chat with it. Pick a different bot in Settings → MiniApps bot.');
      }
      // The helper chat is gone (e.g. deleted); start a new one.
      delete body.conversationId;
      reuse = false;
      before.clear();
      document.dispatchEvent(new CustomEvent('smx:hold'));
      sentAt = Date.now();
      try { res = await rpc('POST', '/chat', body); } catch (e2) { publishHidden(); throw e2; }
    }
    const cid = res && res.conversationId;
    if (!cid) throw new Error('MiniApps did not start a conversation');
    // A new chat starts with our request (maybe after a greeting). If MiniApps
    // put it into a chat that already had messages (e.g. a chat the user just
    // started with the same bot), that chat is the user's, not a helper chat.
    if (!reuse) {
      // Read the chat: a new one holds only what this request added (and
      // maybe a greeting). Message numbers are not used: they can start again.
      const added = new Set((Array.isArray(res.addedMessages) ? res.addedMessages : []).map((m) => m && String(m.id)).concat(String(res.chatMessageId || '')));
      let others = 0;
      try { others = (await fetchMessages(cid, { cache: false, mode: 'latest' })).filter((m) => !added.has(m.id)).length; } catch (e) { /* unknown: trust it */ }
      const known = chats[String(cid).toLowerCase()];
      if (others > 1 || (known && (known.log.length || known.processedIds.length))) {
        rpc('POST', '/chat/abort', { conversationId: cid, requestId: body.requestId }).catch(() => {});
        publishHidden();
        const err = new Error('MiniApps put the memory keeper\'s request into one of your chats (' + String(cid).slice(0, 8) +
          ') instead of a new one. It was stopped; you can delete that request from the chat. Using a different bot as the memory keeper (Settings) avoids this.');
        err.botError = true;
        throw err;
      }
    }
    rememberHelper(cid);
    helperChats[slot] = reuse && cid === usedChat.id ? Object.assign({}, usedChat, { uses: usedChat.uses + 1 }) : { slug, id: cid, uses: 1 };
    // Which helper chat answered, and how many requests it had seen: to measure
    // whether the keeper gets worse the longer a helper chat runs.
    helperTag[slot] = { chat: String(cid).slice(0, 8), pos: helperChats[slot].uses };
    await Store.set(helperKey(slot), helperChats[slot]);
    // The send reply lists the messages it added (our request, maybe a
    // greeting); the answer comes after our request's position.
    let requestIndex = -1;
    for (const m of (res && Array.isArray(res.addedMessages) ? res.addedMessages : [])) {
      if (!m || typeof m !== 'object') continue;
      if (m.id) before.add(String(m.id));
      if (typeof m.index === 'number' && roleOf(m) === 'user') requestIndex = Math.max(requestIndex, m.index);
    }
    if (res && res.chatMessageId) before.add(String(res.chatMessageId));
    // Long answers can take many minutes to write. Wait while the bot is
    // still typing (live connection activity), up to 20 minutes; give up
    // after 3 minutes without any sign of it.
    const started = Date.now();
    let prev = null;
    for (;;) {
      await sleep(2000);
      if (activeChatId && stopRequested[activeChatId]) {
        // Ask MiniApps to stop writing the answer (endpoint from MiniappsAI-API).
        rpc('POST', '/chat/abort', { conversationId: cid, requestId: body.requestId }).catch(() => {});
        throw stopError();
      }
      // A reply that loops or never ends: stop it and use what is usable.
      const st = helperStream[cid];
      const streamed = st && st.at >= sentAt ? st.text : '';
      const loopAt = loopStart(streamed);
      if (activeChatId && progress[activeChatId]) {
        const w = progress[activeChatId].writing = progress[activeChatId].writing || [];
        w[slot] = streamed.length;
        renderPanel();
      }
      const tooLong = Date.now() - started > 30 * 60000;
      if (loopAt >= 0 || tooLong) {
        rpc('POST', '/chat/abort', { conversationId: cid, requestId: body.requestId }).catch(() => {});
        let part = loopAt >= 0 ? streamed.slice(0, loopAt) : streamed;
        // The last section was cut off mid-way: leave it out rather than save half of it.
        const heads = [...part.matchAll(/^[^\S\n]*[*#_]*[^\S\n]*(?:=+[^\S\n]*(?:STORY|LOG|ENTRY|SECTION|CAST|CHAPTER)|\[?R\d+\b)/gim)];
        if (heads.length > 1) part = part.slice(0, heads[heads.length - 1].index);
        if (/===\s*(STORY|LOG|ENTRY|SECTION|CAST|CHAPTER)|^\W*\[?R\d+\b/im.test(part)) return part;
        const err = new Error(loopAt >= 0 ? 'The MiniApps bot got stuck repeating itself.' : 'The MiniApps bot was still writing after 30 minutes.');
        err.botError = true;
        throw err;
      }
      const ce = chatErrors[cid];
      if (ce && ce.at >= sentAt) {
        const err = new Error('The MiniApps bot reported an error' + (ce.error ? ': ' + ce.error : '') + (ce.code ? ' (' + ce.code + ')' : '') + '.');
        // A fresh chat doesn't help when the request itself is too long.
        err.botError = !TOO_LONG_RE.test(ce.error || '');
        throw err;
      }
      let msgs = [];
      let readOk = true;
      try { msgs = await fetchMessages(cid, { cache: false, mode: 'latest' }); } catch (e) { readOk = false; }
      // Whole messages pushed over the live connection count too.
      if (seenMsgs[cid]) msgs = mergeMsgs(msgs, [...seenMsgs[cid].values()]).filter((m) => !deletedMsgs.has(m.id));
      let at = -1;
      msgs.forEach((m, j) => { if (m.role === 'user' && m.text.includes(tag)) at = j; });
      let answers;
      if (at >= 0) {
        const after = msgs.slice(at + 1);
        const next = after.findIndex((m) => m.role === 'user');
        answers = (next < 0 ? after : after.slice(0, next)).filter((m) => m.role === 'assistant');
      } else {
        answers = msgs.filter((m) => m.role === 'assistant' && !before.has(m.id) &&
          (requestIndex < 0 || typeof m.index !== 'number' || m.index > requestIndex));
      }
      // Keep only the newest answer if several new ones turned up.
      const newest = answers.length ? answers[answers.length - 1] : null;
      const reply = newest ? newest.text : '';
      // MiniApps pushes a reply over the live connection only once it is finished.
      const pushed = !!(newest && seenMsgs[cid] && seenMsgs[cid].has(newest.id));
      helperWait = {
        started,
        roles: msgs.map((m) => (m.role === 'user' ? 'u' : 'a')).join(''),
        requestFound: at >= 0,
        newAnswers: answers.length,
        readOk,
        answerChars: (reply || '').length,
        lastActivity: lastActivity[cid] || 0,
      };
      // Done when the answer stopped changing and the bot stopped typing.
      const quiet = Date.now() - (lastActivity[cid] || 0) > 6000;
      if (reply && (pushed || (reply === prev && quiet))) { helperWait.done = true; return reply; }
      prev = reply || null;
      const idle = Date.now() - Math.max(started, lastActivity[cid] || 0);
      if (!reply && idle > 3 * 60000) break;
    }
    if (prev) return prev;
    const err = new Error('The MiniApps bot did not answer (no activity for 3 minutes).');
    err.botError = true;
    throw err;
  }

  // The memory keeper has three jobs, each with its own instructions:
  //   SUMMARISE: one detailed summary (plus lasting facts) per AI reply
  //   UPDATE:    fold new summaries into the story sections and the entries
  //   CHAPTER:   roll a run of summaries into a short chapter summary
  const RECAP_RULES = [
    'Recaps:',
    '- Some messages are RECAPS: summaries of earlier events, often written to continue the story in a new chat. They are marked [RECAP], but also recognise unmarked ones (e.g. "Previously…", "So far…", "Last time…", or a long summary of past events at the start of a chat).',
    '- A recap describes the PAST, not something happening now. A recap often repeats what is already known, and recaps can contain older recaps: record each event once and use the recap to fill gaps and correct details.',
    '- If a recap written by the USER disagrees with what is known, trust the recap. If one written by the STORY AI disagrees, keep what is known unless the recap is clearly more detailed and accurate. Anything that happens after a recap overrides it.',
  ];

  // The FACTS part of a summary in the facts format: one record per line.
  const RECORD_RULES = [
    '- After each summary write FACTS: and then, one per line, the lasting facts this reply revealed or changed, as records: "- Subject | kind | fact".',
    '  Subject: the exact name of the person, place or item the fact is about (one record per subject; never a pronoun or "unnie"/"oppa").',
    '  Kind: one of full name, age, role, type (character/place/item/group), status, location, appearance, personality, ability, likes, dislikes, boundary, backstory, ' +
      'relationship: <other person>, where things stand: <other person>, possession, promise, secret, knows, does not know, cover story, goal, scheduled, done, progress, postponed, cancelled, want, nickname, learned, believes, condition, major moment, minor moment, routine moment.',
    '  "where things stand: X" is the state of their relationship with X NOW (what changed, what each needs, what was promised) — never where they are or what they did in this scene.',
    '  "relationship: X" is a lasting fact about the two of them (dating, engaged, rivals, what they call each other), not a scene; a scene is a key moment. Outfits worn in a scene are not possessions.',
    '  Secrets: give each secret a short name in square brackets and use the same name every time. "- Person | secret | [short name] what the secret is" for whose secret it is;',
    '  "- Person | knows | [short name] how they found out" when someone learns, is told or overhears it; "- Person | does not know | [short name]" for someone it is kept from;',
    '  "- Everyone | knows | [short name]" when it comes out (e.g. confessed in the group chat); when someone is told or confesses it to someone, a knows record for each person who now knows; reuse the exact short name already used for that secret; "- Public | cover story | [short name] what others are told". Write these whenever this reply changes who knows.',
    '  A goal or promise is only an explicit commitment (a promise, an appointment, an order, a vow) or a stated intention (decided to, means to, sets out to). A wish, a hope, an interest or a figure of speech is "want" ("- Lena | want | to see the sea again"), never a goal.',
    '  "scheduled": something set for a later time (an appointment, a session, a date, a meeting), with a [short name] and when: "- Lena | scheduled | [council] council meeting on Thursday at noon". It has not happened yet: never a moment. When it happens, write "done" with its [short name]; moved: "postponed"; called off: "cancelled".',
    '  Give each goal, promise or scheduled event a level: "major goal" (matters for the whole story: a life goal, a quest, a vow, a mystery), "minor goal" (matters for a while: a date, plans for the coming days), "routine goal" (over within a scene: fetch a drink, go to class now) — e.g. "- Lena | major goal | [retake Varn] …". When unsure, minor.',
    '  A joke, a passing remark or a casual wish is never a goal; something already done when it is mentioned is a moment, not a goal.',
    '  A standing agreement, rule or signal between people (a code word, a house rule, how one will comfort the other) is not a goal: write it as "relationship: Other Person".',
    '  Goals and promises (a plan, a quest, a mission, a vow) get a short name in square brackets, like secrets: "- Person | goal | [short name] what they mean to do". Reuse the [short name] given in OPEN GOALS AND PROMISES when it is the same one.',
    '  What becomes of one, always with its [short name]: "done" only when it actually happened or was kept in this reply ("- Person | done | [short name] what happened"); "progress" for one step of it; "postponed" when it was moved to later; "cancelled" when it was dropped or broken. Planning, scheduling, agreeing to it, confirming it, being reminded of it or promising it again is NOT done (that is "progress", e.g. "progress | [visit] set for Thursday"); a part of it is "progress" too ("wrote three pages" of an essay to finish). Something someone did that completes no goal is a moment, never "done".',
    '  Times: write the story day or date ("the day of the tournament", "Saturday"), never "today", "tomorrow" or "tonight" (they are wrong a day later).',
    '  Moments (a short line saying what happened to or because of them in this reply) have three levels; choose one:',
    '  For a major moment, write what happened and, when the story shows a lasting change, what is different since: "quarrelled over the broken oath → since then he no longer trusts her with the watch (affects: Tomas & Lena)". Leave out the arrow part when nothing lasting changed.',
    '  "major moment": only when it changes something that lasts: a relationship starts, changes or ends, a secret comes out, a first time, a confession, a promise or vow, a fight or making up, a move, a big decision. Rare: most replies have none. Hugs, kisses, meals, teasing, coffee and dozing off are never major.',
    '  "minor moment": worth remembering but changes little (a date, a gift, a small plan, a meaningful talk).',
    '  Use all three moment levels: most everyday replies have routine moments.',
    '  "routine moment": everyday things (meals, chores, banter, sleeping, texts, an intimate scene with nothing new in it). Every reply has at least one moment for the main characters in it (minor or routine when nothing major happened).',
    '  A secret is something a character hides from someone in the story, always with what it is after its [short name]; an intimate scene is a key moment, not a secret.',
    '  "knows" is ONLY for a secret: it always starts with the secret\'s [short name]. Anything else someone found out or was told (not a secret) is "learned". Something that happened is a moment, never "knows".',
    '  "condition": a person\'s lasting condition until it changes (dead, badly wounded, missing, captured, pregnant, cursed), not a passing state.',
    '  When a secret is told to a group (a group chat, a council, a crew), write "knows" with the group as subject ("- The group chat | knows | [x] he posted it there"); "Everyone" only when the whole world knows.',
    '  In a RECAP reply, write facts only for what is new or corrected; never repeat facts about earlier events.',
    '  "believes": what a character thinks is true, which may be wrong ("- Lena | believes | [the king] the king is loyal"). Write what is really true as its own fact; never present a belief or a claim as true.',
    '  "where things stand: X" is how things are between them now, never what one of them did in the scene (that is a moment).',
    '  Only lasting facts: not where someone is, what they wear, or how they look or feel at this moment (no "bound", "in tears", "naked"). Appearance is their lasting looks (body, hair, eyes, usual style). "status" is only for things (e.g. a gift: delivered).',
    '  One subject per record: never "Lena and Tomas" — write a record for each of them. To say what a place or thing is, use kind "type" (place, item, group) or "basics". Write FACTS: none if there are none.',
    '  Example (a made-up story; use your story\'s own names):',
    '  FACTS:',
    '  - Lena | relationship: Tomas | sworn sister-in-arms since the siege of Varn',
    '  - Lena | where things stand: Tomas | trusting again after their quarrel; she promised to stop testing his loyalty',
    '  - Lena | minor moment | mended Tomas\'s cloak by the fire and told him about her brother',
    '  - Tomas | major moment | confessed he deserted at Varn → since then Lena keeps the truth from the council',
    '  - Tomas | secret | [Varn] he deserted his post at the siege of Varn',
    '  - Lena | knows | [Varn] Tomas confessed it to her at the campfire',
    '  - Lena | learned | the eastern pass is closed by snow until spring',
    '  - Captain Orrin | believes | [Varn] Tomas held the gate to the end',
    '  - Orrin | role | captain of the city watch',
    '  - The silver key | status | hidden under the chapel floor',
    '  - Lena | goal | [retake Varn] lead the Ember Circle back to Varn before winter',
    '  - Lena | progress | [retake Varn] won the council\'s vote for the march',
    '  Wrong: "- Lena | done | [retake Varn] planned the march" (planning is not done). Wrong: "- Lena | done | cooked supper for the camp" (completes no goal: a moment). Wrong: "- Lena | knows | Tomas kissed her by the fire" (a moment, not a secret). Wrong: "- Lena | where things stand: Tomas | he mended her cloak" (a scene, not a state).',
  ];
  // Version B of the fact rules, for the Keeper test only: the same kinds in
  // a compact table, one example each (a made-up story).
  const RECORD_RULES_COMPACT = [
    '- After each summary write FACTS: and then one fact per line: "- Subject | kind | fact". Subject: one exact name (never a pronoun; one person per line).',
    '  Kinds (use the one that fits; each fact once):',
    '  moment major / moment minor / moment routine — something that happened (major: changes something lasting) — "- Lena | moment minor | mended Tomas\'s cloak by the fire"',
    '  learned — something found out that is not a secret — "- Lena | learned | the eastern pass is closed until spring"',
    '  secret / knows / does not know — only for a secret, always with its [short name] — "- Tomas | secret | [Varn] he deserted at Varn", "- Lena | knows | [Varn] he told her"',
    '  believes — what someone thinks is true (may be wrong) — "- Orrin | believes | [Varn] Tomas held the gate"',
    '  relationship: Other — a lasting fact about the two — "- Lena | relationship: Tomas | sworn sister-in-arms"',
    '  where things stand: Other — how things are between them NOW, never a scene — "- Lena | where things stand: Tomas | trusting again after the quarrel"',
    '  goal / promise — only a stated commitment or intention, with a [short name] — "- Lena | goal | [retake Varn] lead the Circle back to Varn"',
    '  progress / done / postponed / cancelled — what became of a goal, with its [short name]; done only when it actually happened — "- Lena | progress | [retake Varn] won the council vote"',
    '  want — a wish or interest, not a commitment — "- Lena | want | to see the sea again"',
    '  personality / likes / dislikes / appearance / ability / backstory / role / location / condition / possession / nickname / type — lasting facts about someone or something',
    '  Not: "knows" for anything but a secret; a scene as "where things stand"; a plan as "done". Dates as the story names them, never "today/tomorrow". Write FACTS: none if there are none.',
  ];
  function summarySystem(facts, rules) {
    return [
      'You are the continuity editor for a long-running interactive story / roleplay chat.',
      'Your job now: write a detailed summary of EACH story reply in the messages, so the storyteller AI can remember exactly what happened.',
      '',
      'Rules:',
      '- Story replies are numbered [R1], [R2], … Write exactly one summary for EACH of them, starting a new line with its label.',
      '- Each summary is past-tense prose describing what happened in that reply and what the user did just before it, step by step in order: actions, important dialogue (short quotes are fine), decisions, revelations, emotions and reactions, changes in relationships, injuries, clothing and items, where and when it happened. Use names, be concrete; no vague phrases like "they talked" or "things got intense".',
      '- Each [R…] label gives the MOST its summary should be (longer replies get longer summaries). A short reply gets a short summary: never pad, never discuss the length. Cover the whole reply, including its end.',
      '- A story reply may begin with the storyteller AI\'s own planning or thinking (e.g. "Okay, the user wants…", notes on how to write the scene). That is not part of the story: ignore it and summarise only the story itself.',
      '- Write only the summaries and FACTS lines. Never write your own planning, questions about the task, notes on the format or the length, or what you are about to do.',
    ].concat(facts ? (rules || RECORD_RULES) : [
      '- After each summary, on its own line, write FACTS: followed by the lasting facts this reply revealed or changed, separated by " | ": names and nicknames, relationships and feelings, confessions, promises, secrets (and who knows them), injuries and condition, possessions, appearance changes, places, rules of the world, dates and times. Write FACTS: none if there are none.',
    ], [
      '- A reply that is a recap gets a summary starting with "Recap of earlier events:".',
      '- Never invent anything. Use the names in KNOWN NAMES for people and places that already have them.',
      '',
    ], RECAP_RULES, [
      '',
      'No commentary, no warnings, no questions. Answer in exactly this format and nothing else:',
      '[R1] (summary)',
      facts ? 'FACTS:\n- (Subject | kind | fact)\n- (…)' : 'FACTS: (facts)',
      '[R2] (summary)',
      facts ? 'FACTS:\n- (…)' : 'FACTS: (facts)',
    ]).join('\n');
  }

  function updateSystem() {
    return [
      'You are the continuity editor for a long-running interactive story / roleplay chat.',
      'You keep a knowledge base up to date so the storyteller AI never forgets anything. Your job now: fold NEW EVENTS (summaries of the latest story replies, with their lasting FACTS) into it.',
      'The knowledge base has STORY sections (the situation now) and ENTRIES (one per character, and per important place, item, group or piece of lore). The history of events is kept separately, in chapters; do not write it here.',
      '',
      'STORY rules:',
      '- Every line of every entry must be a fact in the entry format ("### Heading", "- bullet", or "Label: value"). Never write your working-out (which fact goes where, what is already covered, what you will output).',
      '- ## Current Scene must describe the situation after the NEWEST event (later events override earlier ones, e.g. a punishment that was changed). Rewrite it fully each time it changes; never keep outdated parts.',
      '- Sections: ## Current Scene (where and when it is, who is present, what is happening right now), ## Open Threads (only what is still unresolved: plans, promises, mysteries, things that must be followed up — remove a thread once it is resolved; never finished events, never what someone is doing right now (that is the Current Scene), never secrets (they are kept separately, with who knows them)), ## World & Timeline (world rules, the date and time (name days and times as the story does, never just "tomorrow" — it is wrong a day later), how much time has passed, important background; no list of events — they are kept separately).',
      '- Output only the sections that change, each as === SECTION: Name === followed by its complete new text, keeping every fact that is still true. Leave out sections that did not change. If a section is empty, write it in full.',
      '- Keep each section short, at most about 1,500 characters : it is sent with every message. What happened belongs in the history (chapters), details about characters, places and items in their entries.',
      '- Details about a character, place or item belong in its entry, not here.',
      '',
      'ENTRY rules:',
      '- EVERY named character gets an entry, including the user\'s character and side characters, even if they only appear briefly. List them all in CAST.',
      '- Places, groups and lore get an entry when the story keeps coming back to them. Items get an entry only when they are important to the plot over several scenes (e.g. a weapon, a gift, an heirloom, a key); never for props, clothing or objects used within a scene.',
      '- A character entry covers: who they are; appearance, clothing and distinguishing features; personality, mannerisms and how they talk; abilities; likes, dislikes and boundaries; backstory; their relationship with each other character and the moments that shaped it; feelings; current condition, injuries and whereabouts; what they carry or own; goals, promises and secrets (and who knows them); nicknames and running jokes. Be detailed and specific, with bullet points.',
      CHARACTER_LAYOUT,
      '- Length: main characters ' + detail().mainChar + ' characters each, growing as the story reveals more; side characters and places as long as their facts need. Record specifics, not general impressions.',
      '- Every FACT in the new events must end up in the right entry or story section.',
      '- Header format: === ENTRY: Name | kind | aliases: other names, nicknames, titles === where kind is character, place, item, group or lore. Aliases are every other way the story refers to it.',
      '- Output ONLY entries that are new or changed by the new events. Do not output unchanged entries, or entries listed by name only. Use the exact existing name for an existing entry.',
      '- For an EXISTING entry, do NOT rewrite it: write === ENTRY: Name | add === followed by ONLY the new bullet points (new facts, new developments). Never repeat what the entry already says. New nicknames go in the header: === ENTRY: Name | add | aliases: new nickname ===.',
      '- Only when something the entry says is no longer true (e.g. a relationship, condition or whereabouts changed), write the entry complete instead, with the normal header and every fact that is still true.',
      '- A NEW entry is written complete with the normal header.',
      '- Never remove a fact unless the story changed it; then update it. When something changes, update every entry it affects (e.g. both sides of a relationship).',
      '- Never invent anything. Only record what actually happened or was stated. Never write guesses ("assumed", "presumed", "probably"): if something is not known, leave it out.',
      '- Write ONLY facts about the story. Never write notes about your task, the request, the events list, the timeline or what you will output: no "But note", "We have", "So we output".',
      '- Where everyone is NOW lives only in ## Current Scene, never in entries: its "Where everyone is" list has one line per main character (and anyone else in the scene): "- Name: place — what they are doing, mood, what they wear". Characters not in the scene get their last known place and when. Rewrite the whole list each time; never keep old states.',
      '- Personality & Voice describes who the character is NOW, including how they have changed: when the story deepens or changes a trait, rewrite that line instead of only adding events.',
      '- For secrets, private moments, cover stories and hidden relationships, say WHO KNOWS (and who must not find out).',
      '- Use plain words for feelings and motives. Do not repeat the story\'s pet metaphors (e.g. "anchor", "sanctuary", "storm", "spark") as labels.',
      '- One person, one entry: "Ms. Choi" and "Choi" are the same entry; give a person one role and correct it when the story changes it.',
      '- Give every NEW entry its kind in the header: character (people and animals only), place, item, group or lore. Objects such as plushies, clothes, jewellery, vehicles are items; venues and rooms are places.',
      '- When something changes (a role, an item delivered, a plan cancelled), rewrite that line: the old version may stay only as history ("was …, until …"), never as a second current fact.',
      '',
    ].concat(RECAP_RULES, [
      '',
      'If the STORY still holds character, place or item details (from an older format), move them into entries.',
      'No commentary, no warnings, no questions. Answer in exactly this format and nothing else:',
      '=== SECTION: Current Scene ===',
      '(complete section; repeat for each changed section)',
      '=== CAST ===',
      '(every named character in the STORY, ENTRIES and NEW EVENTS, comma-separated)',
      '=== ENTRY: Name | add ===',
      '(only the new bullet points for an existing entry)',
      '=== ENTRY: Name | kind | aliases: … ===',
      '(a new entry, or one whose old facts changed, complete; repeat for each)',
    ]).join('\n');
  }

  function chapterSystem() {
    return [
      'You are the continuity editor for a long-running interactive story / roleplay chat.',
      'Your job now: turn the EVENTS (consecutive story replies, or summaries of them) into one chapter of the story\'s history.',
      '- Give the chapter a short title (3 to 8 words) naming what it is about.',
      '- Then write 600 to 1,500 characters of past-tense prose covering, in order, every important event and turning point, who was involved, what changed between the characters, and how the chapter ends. Use names. Skip small talk; keep anything that will matter later.',
      '- Never invent anything.',
      'No commentary. Answer in exactly this format and nothing else:',
      '=== CHAPTER: Title ===',
      '(chapter summary)',
    ].join('\n');
  }

  // Messages that summarise earlier events, e.g. "Recap: …", "Previously, …",
  // "Story so far: …", "Last time …", "Quick recap of what happened".
  const RECAP_START = /^[\s*_#>()[\]~-]*(ooc\W*)?(recap\b|previously\s*(on\b|[:,.…—–-])|summary\s*[:—–-]|(the )?story so far\b|so far\s*[:—–-]|last time\s*(on\b|[:,…—–-])|catch(ing)?[ -]?up\s*[:—–-]|what happened (so far|before|previously)\b|in the (last|previous) (chapter|session|part|chat)\b)/i;
  const RECAP_EARLY = /\b(recap\s*(of\b|:)|summary of (the )?(story|events|previous|what happened|our))/i;

  function isRecap(text) {
    return RECAP_START.test(text) || RECAP_EARLY.test(text.slice(0, 150));
  }

  // Messages are passed on whole; this cap only guards against absurd sizes.
  function textLimit() {
    return 60000;
  }

  // How long a reply's log entry should be: a share of the reply's length,
  // within limits that depend on the detail setting.
  function entryTarget(m) {
    const d = detail();
    return Math.max(d.logMin, Math.min(d.logMax, Math.round(m.text.length * d.logShare / 50) * 50));
  }

  // Story replies are numbered [R1], [R2], … so the log entries can be matched.
  function formatMessages(msgs, botName) {
    let n = 0;
    return msgs.map((m) => {
      const who = m.role === 'user' ? 'USER' : (botName ? 'STORY AI (' + botName + ')' : 'STORY AI');
      let t = m.text;
      if (t.length > textLimit(m)) t = t.slice(0, textLimit(m)) + ' […]';
      const num = m.role === 'assistant' ? '[R' + (++n) + ', summary about ' + entryTarget(m) + ' characters] ' : '';
      return num + (isRecap(m.text) ? '[RECAP] ' : '') + who + ': ' + t;
    }).join('\n\n');
  }

  // Longer summaries mean longer answers, so fewer replies fit in one request.
  // How a character entry is laid out, so it stays organised and detailed.
  const CHARACTER_LAYOUT = '- Lay out a COMPLETE character entry under these headings, in this order, leaving out headings with nothing known: ' +
    '### Basics (full name, age, role, what they are) · ### Appearance (body, face, hair, eyes, height, build, scars, tattoos, usual and current clothing) · ' +
    '### Personality & Voice (traits, habits, mannerisms, how they talk, typical phrases) · ### Abilities & Skills · ### Likes, Dislikes & Boundaries · ' +
    '### Backstory · ### Relationships (one bullet per other character: what they are to each other, how they feel, the key moments between them, in order; and for each important one a "Where things stand:" line — the state of the RELATIONSHIP: what last changed between them, what each needs, what was promised, what is still unresolved; never where they are or what they are doing at this moment — rewritten whenever it changes) · ' +
    '### Key Moments (the important things that happened to or because of them, in order, with specifics) · ' +
    '### Goals, Promises & Secrets (and who knows each secret). In "add" updates, start each bullet with its topic, e.g. "- Relationships – Lena: …" or "- Key Moments: …". ' +
    'Leave out headings with nothing known: never write "None stated" or "Unknown". ' +
    'Entries hold LASTING facts only: never where someone is, what they are doing, wearing or feeling at this moment — that is written once, in the Current Scene. ' +
    'Be concrete: exact names, numbers, words said, places and objects, not vague impressions like "they grew closer".';

  const DETAIL = {
    standard: { label: 'Standard', logMin: 300, logShare: 0.15, logMax: 1500, perChunk: 8, mainChar: '800–1,500' },
    detailed: { label: 'Detailed', logMin: 700, logShare: 0.3, logMax: 3000, perChunk: 5, mainChar: '2,000–4,000' },
    maximum: { label: 'Maximum', logMin: 1200, logShare: 0.5, logMax: 5000, perChunk: 3, mainChar: '4,000–8,000' },
  };
  function detail() {
    return DETAIL[settings.detail] || DETAIL.detailed;
  }

  // How much chat text goes to the memory keeper in one summary request. At
  // most detail().perChunk story replies go in one, so the answer (one
  // summary per reply) stays a manageable length.
  const CHUNK_CHARS = 40000;

  function chunk(msgs, maxChars) {
    const out = [];
    let cur = [];
    let size = 0;
    let replies = 0;
    for (const m of msgs) {
      const len = Math.min(m.text.length, textLimit(m)) + 40;
      const full = size + len > maxChars || (m.role === 'assistant' && replies >= detail().perChunk);
      if (cur.length && full) { out.push(cur); cur = []; size = 0; replies = 0; }
      cur.push(m);
      size += len;
      if (m.role === 'assistant') replies++;
    }
    if (cur.length) out.push(cur);
    return out;
  }

  // Removes text the keeper repeated over and over (a bot stuck in a loop):
  // a passage repeated back to back, and lines or sentences that already
  // appeared earlier in the same text. Normal text is left as it is.
  function squashRepeats(t) {
    t = String(t || '');
    if (t.length < 300) return t;
    if (t.length < 300000) t = t.replace(/([^\n]{8,300}?)(?:\s*\1){2,}/g, '$1');
    const lines = new Set();
    const sentences = new Set();
    const keep = (set, x, min) => {
      const k = x.trim().toLowerCase();
      if (k.length < min) return true;
      if (set.has(k)) return false;
      set.add(k);
      return true;
    };
    return t.split('\n')
      .filter((line) => keep(lines, line, 15))
      .map((line) => (line.length < 200 ? line : line.split(/(?<=[.!?…])\s+/).filter((x) => keep(sentences, x, 25)).join(' ')))
      .join('\n').replace(/\n{3,}/g, '\n\n');
  }

  // Cleans repeated text out of a chat's saved memory. Returns true if anything changed.
  // The cleaning rules, applied every time the memory is tidied (cleaning
  // twice changes nothing): the keeper's own notes and guesses go, an entry
  // keeps only its newest "Current State", and looping text is squashed.
  // Returns what it fixed.
  function cleanChat(chat) {
    const size = () => chat.memory.length + chat.entries.reduce((n, e) => n + e.text.length, 0) +
      (chat.chapters || []).reduce((n, c) => n + c.text.length, 0) + chat.log.reduce((n, e) => n + e.text.length, 0);
    const was = size();
    const noted = (t) => t.split('\n').some((l) => REASONING_RE.test(l) || REASONING_WORDS_RE.test(l)) || ASIDE_RE.test(t) || GUESS_RE.test(t);
    const clean = (t) => { ASIDE_RE.lastIndex = 0; GUESS_RE.lastIndex = 0; const n = noted(t); ASIDE_RE.lastIndex = 0; GUESS_RE.lastIndex = 0; return n ? dropReasoning(t) : t; };
    chat.memory = dedupeSections(squashRepeats(dropJunk(clean(chat.memory))));
    let kinds = 0;
    const moved = [];
    for (const e of chat.entries) {
      const split = splitStates(dropEmpty(dropJunk(clean(e.text), true)));
      if (split.states.length && (e.kind || 'character') === 'character') moved.push({ name: e.name, states: ['last known — ' + split.states[split.states.length - 1]] });
      e.text = squashRepeats(split.text);
      // Objects and places filed as characters.
      // (Entries built from facts already got their kind from the facts; never guessed again from text.)
      if (e.fromFacts) { /* kind decided in buildEntries */ }
      else if ((e.kind || 'character') === 'character') { const k = guessKind(e.name, [], e.text); if (k && k !== 'character') { e.kind = k; kinds++; } }
      // A person filed as a place or item (e.g. "Park Ji-won" as a park).
      else if (/^(place|item)$/.test(e.kind) && PERSON_RE.test(e.text) && !ITEM_WORDS.test(e.name)) { e.kind = 'character'; kinds++; }
    }
    for (const c of chat.chapters || []) c.text = squashRepeats(dropJunk(clean(c.text)));
    const tmpl = chat.entries.filter((e) => TEMPLATE_NAME_RE.test(e.name) && !e.always);
    if (tmpl.length) chat.entries = chat.entries.filter((e) => !tmpl.includes(e));
    if (moved.length) placeStates(chat, moved);
    for (const e of chat.log) e.text = squashRepeats(e.text);
    const gone = was - size();
    const fixes = gone > 0 ? ['removed ' + gone.toLocaleString() + ' characters of keeper notes, guesses, out-of-date states or repeated text'] : [];
    if (kinds) fixes.push('corrected the kind of ' + kinds + ' entr' + (kinds === 1 ? 'y' : 'ies') + ' (objects or places filed as characters)');
    return fixes;
  }

  // Some bots write their thinking into the answer ("Looking at the example…
  // So I think we can do:"). Those lines are not facts about the story.
  const REASONING_RE = /^\s*[(\[]?\s*(looking at|so,? i think|i think we|i think i|let me|let's|wait[,.]|hmm|okay,? so|ok,? so|alright,? so|now,? i|we (need|should|can|could|must|have|had|don't|do not|did|will|'ll|are|were|only|already)\b|we'll|i('ll| will| need| should| can| must)\b|first,? i|the (user|instructions?|example|task|knowledge base|entry format|format|context|request)\b|they (used|didn't|did not|updated|changed|want)|but they|this (means|entry|update)|actually,|but note|note:? (that )?(the|i|we)|so we\b|how can we|in the provided|therefore,? we|since we|however,? (we|the user)|but wait)/i;
  const REASONING_WORDS_RE = /knowledge base|the example|"add"|\badd mode\b|=== ?entry|rewrite the (entire|whole) entry|the instructions|\brequest [0-9a-f]{8}\b|entries only|output only|\b(previous|new|this|earlier) (request|update)\b|\bS\d+\s*[-–]\s*S\d+\b|the user (also )?(says|said|is now|asks|wants)|ignore all earlier messages/i;
  // Notes in brackets inside a fact, e.g. "(But note the timeline: …)", and
  // guesses marked "(assumed)" / "(presumed)": the guessed part is removed.
  const ASIDE_RE = /\s*\((?:but )?(?:note|n\.b\.|we |i |actually|the timeline|however)[^()]*\)/gi;
  const GUESS_RE = /[^.;\n]*\((?:assumed|presumed|probably|likely|guess(?:ed)?|unconfirmed|inferred)\)[^.;\n]*[.;]?/gi;
  function dropReasoning(t) {
    const text = String(t || '').replace(/<think(ing)?>[\s\S]*?<\/think(ing)?>/gi, '');
    return text.split('\n').filter((l) => !(REASONING_RE.test(l) || REASONING_WORDS_RE.test(l)))
      .map((l) => l.replace(ASIDE_RE, '').replace(GUESS_RE, '').replace(/\s+$/, ''))
      .join('\n').replace(/\n{3,}/g, '\n\n').trim();
  }

  // An entry's "right now" lines (Current State, whereabouts, mood, clothing):
  // only the newest of each kind is true, so older ones are removed.
  const STATE_RE = /^\s*[-*•]?\s*(?:\*\*)?\s*(current state|current location|whereabouts|location now|current mood|mood now|current clothing|wearing now|currently wearing|current condition)\s*(?:\*\*)?\s*(?:[:–—-]|\*\*)/i;
  function latestState(text) {
    const lines = String(text || '').split('\n');
    const last = new Map();
    lines.forEach((l, i) => { const m = l.match(STATE_RE); if (m) last.set(m[1].toLowerCase(), i); });
    return lines.filter((l, i) => { const m = l.match(STATE_RE); return !m || last.get(m[1].toLowerCase()) === i; }).join('\n');
  }

  function cleanOutput(t) {
    return String(t || '').replace(/<think(ing)?>[\s\S]*?<\/think(ing)?>/gi, '').replace(/^```[a-z]*\s*\n?/i, '').replace(/\n?```\s*$/i, '').replace(MEM_BLOCK_RE, '').trim();
  }

  function formatEntries(entries) {
    if (!entries.length) return '(none yet)';
    return entries.map((e) => '=== ENTRY: ' + e.name + ' | ' + (e.kind || 'character') +
      (e.aliases && e.aliases.length ? ' | aliases: ' + e.aliases.join(', ') : '') + ' ===\n' + e.text).join('\n\n');
  }

  function knowledgeSize(story, entries) {
    return story.length + entries.reduce((n, e) => n + e.text.length, 0);
  }

  // Errors that mean the request was too long for the bot.
  const TOO_LONG_RE = /context (length|window)|maximum context|too many tokens|reduce the length|prompt is too long|input is too long/i;

  // When the entries are very long (or the bot said the request is too
  // long), only the entries the new events involve are sent in full.
  function entriesForRequest(chat, text, compact) {
    const all = formatEntries(chat.entries);
    if (!compact && all.length <= 40000) return all;
    const about = sectionOf(chat.memory, 'Current Scene') + '\n' + text;
    const shown = chat.entries.filter((e) => e.always || entryKeys(e).some((k) => mentions(about, k)));
    const others = chat.entries.filter((e) => !shown.includes(e)).map((e) => e.name);
    return formatEntries(shown) + (others.length
      ? '\n\nOTHER ENTRIES (not involved in the new events; listed by name only; do not output them): ' + others.join(', ')
      : '');
  }

  // Each story reply with the user message just before it, for asking about
  // only some replies.
  function withPrompts(msgs, replies) {
    const parts = [];
    for (const r of replies) {
      const i = msgs.indexOf(r);
      const prevUser = msgs.slice(0, i).reverse().find((m) => m.role === 'user');
      if (prevUser && !parts.includes(prevUser)) parts.push(prevUser);
      parts.push(r);
    }
    return parts;
  }

  // Job 1: a detailed summary and the lasting facts of each AI reply.
  // Summaries the keeper skipped (or that were cut off) are asked for again.
  async function summarise(chat, msgs, slot = 0) {
    // The bot's greeting is not a story reply.
    const replies = msgs.filter((m) => m.role === 'assistant' && m.id !== chat.greetingId);
    if (chat.greetingId && msgs.some((m) => m.id === chat.greetingId)) msgs = msgs.filter((m) => m.id !== chat.greetingId);
    // Only user messages (e.g. the newest one, still waiting for its reply): nothing to summarise.
    if (!replies.length) return [];
    const names = chat.entries.map((e) => e.name + (e.aliases && e.aliases.length ? ' (' + e.aliases.join(', ') + ')' : ''));
    // The current scene only when it is really where the story stood just before these replies
    // (new replies, none summarised yet); never for older replies being redone.
    const logIds = new Set(chat.log.map((e) => e.id));
    const fresh = replies.every((m) => !logIds.has(m.id));
    const scene = fresh ? sectionOf(chat.memory, 'Current Scene').trim() : '';
    // Only the open goals of people these messages mention, at most 15 (a long list made the
    // keeper extract much less — Keeper test).
    const batchText = msgs.map((m) => m.text || '').join('\n').toLowerCase();
    const openCommits = factsMode(chat) ? (chat.commitReg || []).filter((c) => c.state !== 'done' && c.state !== 'cancelled' && batchText.includes(String(c.who || c.owner).toLowerCase())).slice(-15)
      .map((c) => (c.who || c.owner) + ': [' + c.id + '] ' + c.text) : [];
    const ask = async (list) => {
      const user = (names.length ? 'KNOWN NAMES: ' + names.join('; ') + '\n\n' : '') +
        (openCommits.length ? 'OPEN GOALS AND PROMISES (use these [short names] for their done / progress / postponed / cancelled):\n' + openCommits.join('\n') + '\n\n' : '') +
        (scene ? 'WHERE THE STORY STOOD BEFORE THESE MESSAGES:\n<<<\n' + scene + '\n>>>\n\n' : '') +
        'MESSAGES (oldest first):\n<<<\n' + formatMessages(list, chat.title) + '\n>>>\n\n' +
        (factsMode(chat) ? 'JOB: SUMMARISE. Write one summary and its FACTS records for each [R…] reply now.' : 'JOB: SUMMARISE. Write one summary and one FACTS line for each [R…] reply now.');
      const out = cleanOutput(await callLLM(summarySystem(factsMode(chat)), user, slot));
      checkStop();
      const tag = helperTag[slot] && !compare.slug ? Object.assign({}, helperTag[slot]) : null;
      const log = /^\W*=+\s*LOG\s*=+/im.test(out) ? out : '=== LOG ===\n' + out;
      // Working-out inside a summary is removed; a summary that is mostly
      // working-out counts as missing, so it is asked for again.
      const entries = parseKeeperAnswer(log, list.filter((m) => m.role === 'assistant')).entries.filter((e) => {
        const c = cleanSummary(e.text);
        e.text = c.text;
        if (tag) { e.hc = tag.chat; e.hp = tag.pos; }
        return !c.bad;
      });
      return { out, entries };
    };
    const first = await ask(msgs);
    let got = first.entries;
    // No [R…] summaries at all is unusable; summaries that were only working-out are asked for again below.
    if (!got.length && replies.length && !/\[?R\d+/.test(first.out)) throw new Error('Memory keeper gave an unusable answer: "' + first.out.slice(0, 120) + '"');
    for (let round = 0; round < 3; round++) {
      const have = new Set(got.map((e) => e.id));
      const missing = replies.filter((r) => !have.has(r.id));
      if (!missing.length) break;
      const count = got.length;
      for (let i = 0; i < missing.length; i += 3) {
        checkStop();
        got = got.concat((await ask(withPrompts(msgs, missing.slice(i, i + 3)))).entries);
      }
      // A keeper that won't write them at all is not asked forever.
      if (got.length === count) break;
    }
    got = dedupeEntries(got);
    // Summaries without a FACTS line (or, in the facts format, without
    // usable records): ask once more, for their facts only.
    const noLine = got.filter((e) => e.nofacts === 'missing' || (factsMode(chat) && e.facts && !e.records));
    for (let i = 0; i < noLine.length; i += 3) {
      checkStop();
      const batch = noLine.slice(i, i + 3);
      let again = [];
      try { again = (await ask(withPrompts(msgs, replies.filter((r) => batch.some((e) => e.id === r.id))))).entries; } catch (e) { if (e.stopped) throw e; }
      mergeFacts(batch, again);
    }
    const order = new Map(replies.map((r, i) => [r.id, i]));
    return got.sort((a, b) => order.get(a.id) - order.get(b.id));
  }

  // Replies whose summaries were removed here (deleted, redone, or gone from
  // the chat), with when: a merge with another device's copy never brings
  // them back.
  function forget(chat, ids) {
    const now = Date.now();
    chat.removed = Object.assign({}, chat.removed);
    for (const id of ids) chat.removed[id] = now;
    const keys = Object.keys(chat.removed);
    if (keys.length > 600) for (const k of keys.sort((x, y) => chat.removed[x] - chat.removed[y]).slice(0, keys.length - 600)) delete chat.removed[k];
  }

  // A summary whose facts are already in the story & characters, for a reply
  // that was deleted or redone: kept until the memory is corrected.
  function markStale(chat, e) {
    if (!e || !e.folded) return;
    chat.stale = (chat.stale || []).filter((x) => x.id !== e.id);
    chat.stale.push({ id: e.id, text: e.text, facts: e.facts || '', chapter: e.chapter != null ? e.chapter : null, at: Date.now() });
    if (chat.stale.length > 40) chat.stale.splice(0, chat.stale.length - 40);
  }

  // Takes only the facts from a second answer into existing summaries.
  // Still without a FACTS line: kept as "missing" and not asked again.
  function mergeFacts(items, again) {
    let n = 0;
    for (const e of items) {
      const a = again.find((x) => x.id === e.id);
      if (a && a.facts) { e.facts = a.facts; if (a.records) e.records = a.records; delete e.nofacts; n++; } else if (a && a.nofacts === 'none') e.nofacts = 'none';
      else e.nofacts = 'missing';
      e.factsAsked = true;
    }
    return n;
  }

  // Summaries as the keeper sees them in UPDATE and CHAPTER jobs.
  function formatEvents(items) {
    return items.map((e, i) => '[S' + (i + 1) + '] ' + e.text + (e.facts ? '\nFACTS: ' + e.facts : '')).join('\n\n');
  }

  // Job 2: fold new summaries into the story sections and the entries.
  async function fold(chat, items, compact) {
    try {
      return await foldOnce(chat, items, compact);
    } catch (e) {
      if (compact || !TOO_LONG_RE.test(String(e.message || e))) throw e;
      toast('The request was too long for the bot; sending only the entries these events involve.', true);
      return foldOnce(chat, items, true);
    }
  }

  async function foldOnce(chat, items, compact) {
    const events = formatEvents(items);
    const user = 'STORY (' + chat.memory.trim().length + ' characters):\n<<<\n' + (chat.memory.trim() || '(empty — this is the start)') + '\n>>>\n\n' +
      (chat.chapters.length ? 'CHAPTERS SO FAR (history, kept separately): ' + chat.chapters.map((c, i) => (i + 1) + '. ' + c.title).join('; ') + '\n\n' : '') +
      'CURRENT ENTRIES:\n<<<\n' + entriesForRequest(chat, events, compact) + '\n>>>\n\n' +
      (chat.pinned.trim() ? 'FACTS THE USER PINNED (always true, do not repeat them):\n<<<\n' + chat.pinned.trim() + '\n>>>\n\n' : '') +
      (chat.ignored.length ? 'NEVER write entries for (the user removed them): ' + chat.ignored.join(', ') + '\n\n' : '') +
      'NEW EVENTS (oldest first):\n<<<\n' + events + '\n>>>\n\n' +
      (chat.memory.length > 6000 ? 'The STORY is ' + chat.memory.length + ' characters, which is too long: rewrite every section in full, at most 1,500 characters each, and move details about characters, places and items into their entries (with | add).\n\n' : '') +
      'JOB: UPDATE. Write the changed STORY sections, the CAST, and every new or changed ENTRY now.';
    const before = knowledgeSize(chat.memory.trim(), chat.entries);
    let result = null;
    for (let attempt = 1; attempt <= 2; attempt++) {
      const extra = attempt === 1 ? '' : '\n\nIMPORTANT: your previous answer left out much of what is already known. Keep EVERY fact; only add and update.';
      const out = cleanOutput(await callLLM(updateSystem(), user + extra));
      checkStop();
      const parsed = parseKeeperAnswer(out, []);
      // The history lives in chapters, not in the story sections.
      const sections = parsed.sections.filter((x) => !/^story so far$/i.test(x.title));
      if (!parsed.memory.trim() && !sections.length && !parsed.updates.length && !parsed.cast.length) {
        throw new Error('Memory keeper gave an unusable answer: "' + out.slice(0, 120) + '"');
      }
      let memory = sections.length ? applySections(chat.memory, sections) : chat.memory;
      // An older-style complete STORY replaces it all, without its history part.
      if (parsed.memory.trim() && !sections.length) memory = dedupeSections(dropJunk(removeSection(parsed.memory, 'Story So Far')));
      result = { memory, updates: parsed.updates, cast: parsed.cast };
      // Much less knowledge than before means facts were dropped (or the answer was cut off).
      const after = knowledgeSize(memory.trim(), applyUpdates(cloneEntries(chat.entries), parsed.updates, chat.ignored).entries);
      if (!(before > 1500 && after < before * 0.6)) break;
      if (attempt === 2) {
        result = { memory: chat.memory, updates: [], cast: [] };
        toast('The memory keeper tried to drop facts, so the story and entries were kept as they were.', true);
      }
    }
    // Characters in the cast without an entry are asked for explicitly.
    for (let round = 0; round < 2; round++) {
      const known = applyUpdates(cloneEntries(chat.entries), result.updates, chat.ignored).entries;
      const skip = new Set(chat.ignored.map((n) => n.toLowerCase()));
      const missing = [...new Set(result.cast)].filter((n) => !findEntry(known, n) && !skip.has(n.toLowerCase()));
      if (!missing.length) break;
      const count = result.updates.length;
      for (let i = 0; i < missing.length; i += 4) {
        checkStop();
        result.updates = result.updates.concat(await entriesFor(chat, events, result.memory, missing.slice(i, i + 4)));
      }
      if (result.updates.length === count) break;
    }
    return result;
  }

  // Ask only for entries about some characters the keeper left out.
  async function entriesFor(chat, events, story, names) {
    const user = 'STORY:\n<<<\n' + (story.trim() || chat.memory.trim() || '(empty)') + '\n>>>\n\n' +
      'EXISTING ENTRIES (for context):\n<<<\n' + entriesForRequest(chat, events, false) + '\n>>>\n\n' +
      'NEW EVENTS:\n<<<\n' + events + '\n>>>\n\n' +
      'ENTRIES ONLY: write a complete character entry for each of these characters, who have none yet: ' + names.join(', ') +
      '. Use everything the story, entries and events say about them. Use the "=== ENTRY: Name | character | aliases: … ===" format. Nothing else.';
    const out = cleanOutput(await callLLM(updateSystem(), user));
    return parseKeeperAnswer(out, []).updates;
  }

  // Job 3: a run of summaries becomes a chapter of the story's history.
  async function makeChapter(chat, items, at, notes, slot = 0) {
    const idx = at == null ? chat.chapters.length : at;
    const prev = chat.chapters[idx - 1];
    const n = idx + 1;
    const user = (prev ? 'PREVIOUS CHAPTER (' + prev.title + '):\n<<<\n' + prev.text + '\n>>>\n\n' : '') +
      'EVENTS (oldest first):\n<<<\n' + formatEvents(items) + '\n>>>\n\n' +
      (notes ? 'A REVIEW OF THE PREVIOUS VERSION OF THIS CHAPTER FOUND THESE PROBLEMS (avoid them; follow the EVENTS exactly):\n<<<\n' + notes + '\n>>>\n\n' : '') +
      'JOB: CHAPTER. Write chapter ' + n + ' now.';
    const out = cleanOutput(await callLLM(chapterSystem(), user, slot));
    checkStop();
    // The heading "=== CHAPTER: Title ===" — the text may start on the same line after it.
    const m = out.match(/^[^\S\n]*[*#_]*[^\S\n]*=+[^\S\n]*CHAPTER\b[^\S\n]*:?([^\n=]*?)[^\S\n]*=+[*#_]*/im);
    const title = (m ? m[1] : '').replace(/^\s*\d+\s*[:.–—-]\s*/, '').replace(/[*_#]/g, '').trim();
    const text = cleanChapterText(squashRepeats(dropReasoning((m ? out.slice(m.index + m[0].length) : out).trim())));
    if (text.length < 80) throw new Error('Memory keeper gave an unusable chapter: "' + out.slice(0, 120) + '"');
    return { title: title || 'Chapter ' + n, text, ids: items.map((e) => e.id) };
  }

  function cloneEntries(entries) {
    return entries.map((e) => Object.assign({}, e, { aliases: (e.aliases || []).slice() }));
  }

  // Is this answer's entry the one we asked about? Only by its name (or a
  // real nickname of it, or the name with a title), never a shared term of
  // address: while consolidating Karina, an entry for Yujin ("unnie" too)
  // must not replace hers.
  function isEntryFor(e, u) {
    const n = String(u.name || '').trim().toLowerCase();
    if (!n || isGeneric(n)) return false;
    return n === e.name.toLowerCase() || sameButTitle(e.name, u.name) || (e.aliases || []).some((a) => !isGeneric(a) && a.toLowerCase() === n);
  }

  // Terms of address the characters use for each other ("unnie", "oppa",
  // "little one"): they are not names, and never identify one person.
  const GENERIC_ALIAS_RE = /^(the )?(unnie|eonni|eonnie|onnie|oppa|hyung|hyungnim|noona|nuna|sunbae|sunbaenim|hoobae|maknae|babe|baby|bae|honey|hon|sweetheart|sweetie|sugar|darling|darlin'?|dear|dearest|love|my love|lover|little one|little bird|princess|prince|queen|king|kitten|pet|puppy|angel|beautiful|gorgeous|pretty|sir|ma'?am|madam|boss|leader|captain|master|mistress|daddy|mommy|sis|sister|bro|brother|girl|boy|kid|you|her|him|them)$/i;
  const isGeneric = (a) => GENERIC_ALIAS_RE.test(String(a || '').trim());
  // An entry by its name; by a nickname only when that nickname is a real
  // name for it (not a term of address) and belongs to no other entry.
  function findEntry(entries, name) {
    const n = String(name).trim().toLowerCase();
    const byName = entries.find((e) => e.name.toLowerCase() === n);
    if (byName || !n || isGeneric(n)) return byName;
    const byAlias = entries.filter((e) => (e.aliases || []).some((a) => a.toLowerCase() === n));
    return byAlias.length === 1 ? byAlias[0] : undefined;
  }

  // Apply the keeper's new or changed entries. An "add" update appends its new
  // lines (ones the entry already has are skipped). A rewrite that is much
  // shorter than a long existing entry probably lost details, so it is not applied.
  // State lines the keeper put in entries go to the Current Scene's
  // "Where everyone is" list, for anyone the scene does not mention yet.
  function placeStates(chat, updates) {
    const scene = sectionOf(chat.memory, 'Current Scene');
    const lines = [];
    for (const u of updates) {
      if (!u.states || !u.states.length) continue;
      if (mentions(scene, u.name)) continue;
      lines.push('- ' + u.name + ': ' + u.states[u.states.length - 1]);
    }
    if (lines.length) chat.memory = applySections(chat.memory, [{ title: 'Current Scene', add: true, text: lines.join('\n') }]);
  }

  // A block inside an entry that is headed by another entry's name
  // ("Ningning:", "**Ningning**", "### Ningning") belongs to that entry: the
  // keeper left out its header. Returns the updates with such blocks split off.
  function splitMisplaced(entries, updates) {
    const names = new Map();
    for (const e of entries) for (const k of entryKeys(e)) if (k.length > 2) names.set(k.toLowerCase(), e.name);
    for (const u of updates) names.set(u.name.toLowerCase(), u.name);
    const out = [];
    for (const u of updates) {
      const own = new Set([u.name].concat(u.aliases || []).map((n) => n.toLowerCase()));
      let cur = { u, lines: [] };
      const parts = [cur];
      for (const l of String(u.text || '').split('\n')) {
        const h = l.trim().replace(/^#{1,4}\s*/, '').replace(/^\*\*|\*\*$/g, '').replace(/\*\*/g, '').replace(/[:\s]+$/, '').trim().toLowerCase();
        const target = h && h.length <= 40 && !own.has(h) ? names.get(h) : null;
        if (target) { cur = { u: { name: target, aliases: [], add: true, text: '', states: [] }, lines: [] }; parts.push(cur); continue; }
        cur.lines.push(l);
      }
      for (const p of parts) {
        p.u.text = p.lines.join('\n').trim();
        if (p.u === u || p.u.text) out.push(p.u);
      }
    }
    return out;
  }

  // A nickname that is (or contains) another entry's name, e.g. "Giselle" or
  // "Yujin-unnie" on Karina, belongs to that other person.
  function aliasOfOther(entries, e, alias) {
    const a = String(alias || '').toLowerCase();
    return entries.some((x) => x !== e && x.name.length > 2 && (a === x.name.toLowerCase() || new RegExp('(^|[^\\p{L}])' + x.name.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '($|[^\\p{L}])', 'u').test(a)));
  }

  function applyUpdates(entries, updates, ignored) {
    updates = splitMisplaced(entries, updates);
    const refused = [];
    const skip = new Set((ignored || []).map((n) => n.toLowerCase()));
    for (const u of updates) {
      u.text = dropReasoning(u.text);
      if (!u.text) continue;
      // Entries the user deleted stay deleted.
      if ([u.name].concat(u.aliases).some((n) => skip.has(n.toLowerCase()))) continue;
      // A nickname only leads to an entry when it is not another update's
      // name and the update's own name is not a different known character.
      const others = new Set(updates.filter((x) => x !== u).map((x) => x.name.toLowerCase()));
      const e = findEntry(entries, u.name) || u.aliases.filter((a) => !others.has(a.toLowerCase())).map((a) => findEntry(entries, a)).find(Boolean);
      if (!e) {
        if (!u.text) continue;
        entries.push({ name: u.name, kind: (u.add ? u.newKind : u.kind) || guessKind(u.name, [], u.text) || 'lore', aliases: u.aliases, text: latestState(u.text), always: false, updated: Date.now() });
        continue;
      }
      if (!u.text) continue;
      if (u.add) {
        const have = new Set(e.text.split('\n').map((l) => l.trim().toLowerCase()).filter(Boolean));
        const lines = u.text.split('\n').filter((l) => l.trim() && !have.has(l.trim().toLowerCase()));
        if (lines.length) {
          e.text = latestState((e.text.trim() ? e.text.replace(/\s+$/, '') + '\n' : '') + lines.join('\n'));
          e.updated = Date.now();
        }
      } else if (e.text.length > 800 && u.text.length < e.text.length * 0.5) {
        refused.push(e.name);
      } else {
        e.text = latestState(u.text);
        e.updated = Date.now();
      }
      if (u.kind && !u.add) e.kind = u.kind;
      const names = new Set([e.name.toLowerCase()].concat(e.aliases.map((a) => a.toLowerCase())));
      for (const a of u.aliases.concat(u.name)) {
        if (!names.has(a.toLowerCase()) && !aliasOfOther(entries, e, a)) { e.aliases.push(a); names.add(a.toLowerCase()); }
      }
    }
    return { entries, refused };
  }

  // Keeps a chat's memory tidy and consistent; returns what it fixed.
  //  - entries for the same thing (one's name is the other's alias) are merged
  //  - aliases that repeat the entry's own name or another entry's name go
  //  - entries the user deleted that came back are removed
  //  - entries are sorted: characters, places, items, groups, lore
  //  - a reply has one summary (the longer one), with a valid chapter link
  // Lines that are the keeper's working-out, not story facts: references to
  // its input ("F9:", "S3", "[R12]"), notes on where facts are filed
  // ("already in Karina's entry", "-> covered"), plans ("we can add…"),
  // and questions. Quoted speech is ignored when checking.
  const JUNK_RE = /(^|[\s(])(F|S)\d+\s*[:|\]\-–)]|\[R\d+|\balready (in|covered|recorded|reflected|has|have|listed|noted|captured)\b|\bin (his|her|their|its|the [\w'’ ]{1,40}?|[A-Z][\w-]*(?: [A-Z][\w-]*)?['’]s?|[\w-]+['’]s) entr(y|ies)\b|\b(the )?entry for\b|(->|→)\s*(in|covered|skip|temporary|same|already|not)\b|\b(we|i) (can|should|must|need|will|could|might|have to|do not|don't|already)\b|\bwe['’](ll|ve|d)\b|\bfor brevity\b|^\s*[-*•]?\s*similarly,? (for|with) (the )?(others|rest|remaining)\b|\b(headings?|sections?) (with nothing|that (are|is) empty)\b|\btoken limit\b|\b(output|write) (only|the|this|that|these)\b.*\bentr(y|ies)\b|^\s*[-*•]?\s*(implementation|correction|after review|summary of changes|changes|plan|reasoning|analysis)\s*:\s*$|\b(the )?(new events|events list|this request|previous request|previous update|knowledge base|the instructions)\b|[:\-–]\s*(temporary|skip|none)\s*\.?$|\bnot recorded\b|\bremains? unchanged\b|^\s*[-*•]?\s*(in )?(the )?[\w'’ ]{1,40}?['’]s? entr(y|ies)\s*[:.]|\bentry\s*:\s*(add|update|include|record)\b|^\s*[-*•]?\s*in (the )?[\w'’ ]{1,40}?(entry|entries)\.?\s*$|\bin the key moments of\b|\b(add|include) (a |the )?bullets?\b|^\s*(we update|now,? we (write|update|output|add)|let me|first,? we)\b|\b(this|that) (is|counts as|isn't|is not) a (lasting )?fact\b|\b(recorded|covered|captured|reflected|noted|listed|kept|stored|mentioned) in (the |his |her |their |its )?([\w'’ ]{1,30} )?(entr(y|ies)|sections?|timeline|key moments)\b|^\s*[-*•]?\s*JOB\s*:|\bwrite the (changed|new|complete) (story )?sections?\b|\b(and|write) the CAST\b|^\s*[-*•]?\s*=+\s*(SECTION|CAST|CHAPTER|ENTRY)\b|^\s*(entries|entry|cast|no entries)\.?\s*$/i;
  const unquoted = (l) => l.replace(/"[^"]*"|“[^”]*”/g, '""');
  const isJunk = (l, questions) => { const u = unquoted(l); return JUNK_RE.test(u) || (questions && u.trim().length < 300 && /\?\s*$/.test(u.trim())); };
  // Removes the keeper's working-out from any text. Once two such lines are
  // found in a part, the plain lines after them (up to the next "###"
  // heading) are working-out too and go as well; bullet points stay.
  // questions: also drop lines that end in a question (only in entries; an
  // Open Thread or a chapter may rightly ask one).
  function dropJunk(t, questions) {
    const out = [];
    let bad = 0;
    let skipping = false;
    for (const l of String(t || '').split('\n')) {
      if (/^\s*#{1,4}\s/.test(l)) { skipping = false; bad = 0; out.push(l); continue; }
      if (isJunk(l, questions)) { bad++; if (bad >= 2) skipping = true; continue; }
      // In a run of working-out, unlabelled plain lines are part of it;
      // bullets and "Label: value" lines are facts, each judged on its own.
      if (skipping && !/^\s*[-*•]\s+\S/.test(l) && !/^\s*\*{0,2}[A-Z][\w &,'’/()-]{1,40}?\*{0,2}\s*:\s*\S/.test(l)) continue;
      out.push(l);
    }
    return out.join('\n').replace(/\n{3,}/g, '\n\n').trim();
  }
  // An entry written by the keeper: its working-out is dropped (see
  // dropJunk), and so are bare labels with nothing after them
  // ("Implementation:", "Correction: the takeoff ritual:").
  function structuredOnly(t) {
    return dropJunk(t, true).split('\n').filter((l) => {
      const s = l.trim().replace(/^[-*•]\s*/, '');
      if (!s || /^#{1,4}\s/.test(l.trim())) return true;
      return !/:\s*$/.test(s) || /^\*{0,2}[A-Z][\w'’ &/,()-]{0,40}\*{0,2}:\s*$/.test(s) && false;
    }).join('\n').replace(/\n{3,}/g, '\n\n').trim();
  }
  // Takes the "right now" state out of an entry ("Current State:" lines and
  // a "### Current State" part): it belongs in the Current Scene, so there
  // is one "now" for everyone. Returns the entry text and the state lines.
  function splitStates(t) {
    const keep = [];
    const states = [];
    // Under a "Current State" heading only the state lines right below it
    // count (at most a few): older entries had their later facts added
    // after it, and those are not states. A labelled line ("Key Moments:")
    // or a blank line ends the part.
    const LABEL = /^\s*[-*•]?\s*\*{0,2}[A-Z][\w &,'’/()-]{1,40}?\*{0,2}\s*:/;
    let inState = 0;
    for (const l of String(t || '').split('\n')) {
      if (/^\s*#{1,4}\s/.test(l)) { inState = /^\s*#{1,4}\s*(current state|right now|currently|whereabouts)\b/i.test(l) ? 1 : 0; if (!inState) keep.push(l); continue; }
      if (inState) {
        if (!l.trim() || (LABEL.test(l) && !STATE_RE.test(l)) || inState > 4) inState = 0;
        else { states.push(l.trim().replace(/^[-*•]\s*/, '')); inState++; continue; }
      }
      if (STATE_RE.test(l)) { states.push(l.trim().replace(STATE_RE, '').trim()); continue; }
      keep.push(l);
    }
    return { text: keep.join('\n').replace(/\n{3,}/g, '\n\n').trim(), states: states.filter(Boolean) };
  }

  // What an entry is when the keeper did not say: a name in its CAST list is
  // a character; otherwise its words decide; anything else is lore.
  const PLACE_WORDS = /\b(villa|house|home|penthouse|apartment|flat|room|bedroom|suite|pavilion|alcove|garage|bar|club|speakeasy|lounge|beach|city|town|village|island|studio|office|building|tower|street|park|hotel|resort|restaurant|cafe|café|terrace|pool|forest|jungle|cove|dorm|dormitory|school|hospital|kitchen|bathroom|garden|lake|river|mountain|castle|palace|church|temple|mansion|cabin|yacht club|airport|hangar|stage|arena|venue|hall|auditorium|annex|university|college|campus|library|lab|laboratory|classroom|lecture hall|dorm room|gym|theatre|theater|cinema|mall|market|shop|store|station)\b/i;
  const ITEM_WORDS = /\b(plushie|plush|toy|doll|hammock|jacket|coat|dress|gown|necklace|choker|bracelet|anklet|earrings?|ring|watch|car|motorcycle|ducati|jet|plane|boeing|helicopter|sikorsky|yacht|boat|van|phone|notebook|diary|letter|photo|key|keys|sword|gun|book|gift|box|collar|blanket|pillow|snow ?globe|perfume|bag|scarf|rig|speaker|guitar|piano|microphone|camera|laptop|preset|lights?|projector)\b/i;
  const GROUP_WORDS = /\b(team|crew|band|family|company|agency|entertainment|members|group|gang|club members|staff|board)\b/i;
  // Signs that an entry is about a person: "She …", a full name or role.
  const PERSON_RE = /^\s*[-*•]?\s*(she|he)\b|\b(full name|role|age|birthday|her (role|job|title)|his (role|job|title)|personality)\s*[:\-–]|\b(she|he) (is|was|has|delivered|said)\b/im;
  function guessKind(name, cast, text) {
    const n = String(name || '');
    if ((cast || []).some((c) => c.toLowerCase() === n.toLowerCase())) return 'character';
    if (text && PERSON_RE.test(text)) return 'character';
    if (TITLE_RE.test(n) && /^\S+\s+[A-Z]/.test(n)) return 'character'; // "CEO Lee", "CFO Park Ji-won"
    if (ITEM_WORDS.test(n)) return 'item';
    // A place or group word as the first word of a name may be a surname ("Park Ji-won").
    const rest = n.replace(/^\S+\s*/, '');
    if (PLACE_WORDS.test(rest) || (PLACE_WORDS.test(n) && !/^[A-Z][a-z]+ [A-Z][a-z]+(-[a-z]+)?$/.test(n))) return 'place';
    if (GROUP_WORDS.test(n)) return 'group';
    return '';
  }

  // A summary is one paragraph, so the keeper's working-out is found sentence
  // by sentence: planning ("Need around 5000 chars", "Let's draft"),
  // questions about the task, and talk about labels, format or length.
  const SUMMARY_JUNK_RE = /^\s*(summary\s*:\s*)?(need|needs|we need|we should|we can|we must|we'll|we will|let'?s|let me|i need|i will|i'll|i should|must|should|okay|ok|so,? (we|i)|but (wait|note|the instruction)|wait|actually|hmm|however,? (the|we|i)|therefore,? (we|i)|maybe|perhaps (we|i)|now,? (we|i|let))\b|\[R\d+[^\]]*\]|\b(\d[\d,]* ?chars?\b|characters? long|summary target|the (instruction|instructions|format|label|messages block)\b|story repl(y|ies) (is|are|in)\b|(R\d+)\b (is|was|has|contains)|we (have|need|should|must|can)\b|draft|outline:)/i;
  function cleanSummary(t) {
    const text = String(t || '').trim();
    // "Let's outline: Jacek joined…": the lead-in is planning, the rest may be the summary.
    const split = text.replace(/((?:let'?s|let me|we'?ll|now,? (?:we|i)|i'?ll)\s+(?:outline|draft|write|summari[sz]e|start|begin)[^:.!?]{0,40}|(?:summary|outline|draft)(?: for \[?R\d+\]?)?)\s*:\s*/gi, '$1.\n');
    const parts = split.split(/(?<=[.!?…]["”’']?)\s+(?=["“A-Z(\[])|\n+/);
    const kept = parts.filter((x) => x.trim() && !SUMMARY_JUNK_RE.test(unquoted(x)) && !/^\s*facts?\s*:/i.test(x) && !/^\s*(summary|outline|draft)( for \[?R\d+\]?)?\.?\s*$/i.test(x));
    const out = kept.join(' ').replace(/^\s*summary\s*:\s*/i, '').trim();
    // Mostly working-out: not a usable summary (it is asked for again).
    const bad = out.length < 40 || out.length < text.length * 0.5;
    return { text: out, bad };
  }

  // An entry whose name is the template's ("Name", "kind", "Title", …): the
  // keeper copied the format instead of writing an entry.
  const TEMPLATE_NAME_RE = /^\s*(name|names|title|kind|entry|character|person|place|item|thing|group|lore|n\/?a|\.{2,}|…|\(.*\)|<.*>|\[.*\])\s*$/i;
  const TEMPLATE_ALIAS_RE = /^(other names|nicknames|titles|aliases?|…|\.{2,})$/i;

  // "None stated" and the like are not facts; a heading with nothing under
  // it is dropped too.
  const EMPTY_FACT_RE = /^\s*[-*•]?\s*(\*{0,2}[A-Za-z][\w &,'’/()-]{0,40}\*{0,2}\s*:\s*)?(none|nothing|n\/?a|unknown|not (stated|mentioned|known|specified|given)|none (stated|known|yet|mentioned|specified|given|so far))\.?\s*$/i;
  function dropEmpty(t) {
    const lines = String(t || '').split('\n').filter((l) => !EMPTY_FACT_RE.test(l));
    return lines.filter((l, i) => {
      if (!/^\s*#{1,4}\s/.test(l)) return true;
      const next = lines.slice(i + 1).find((x) => x.trim());
      return !!next && !/^\s*#{1,4}\s/.test(next);
    }).join('\n').replace(/\n{3,}/g, '\n\n').trim();
  }

  // The bot's greeting (an AI message before the user's first message) is
  // not a story reply: it is not summarised.
  function greetingOf(msgs) {
    const first = (msgs || []).find((m) => m.role === 'user' || m.role === 'assistant');
    return first && first.role === 'assistant' ? first.id : null;
  }

  // The story's "## Title" sections: one per title (the first; a repeat is
  // usually the keeper's planning), without "none" lines or empty sections.
  function dedupeSections(memory) {
    const text = String(memory || '');
    const parts = text.split(/^(?=##\s)/m);
    const seen = new Set();
    const out = [];
    for (const p of parts) {
      const m = p.match(/^##\s*(.+?)\s*$/m);
      if (!m || !/^##\s/.test(p)) { if (p.trim()) out.push(p.trim()); continue; }
      const key = m[1].toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      const body = p.slice(m[0].length).split('\n').filter((l) => !EMPTY_FACT_RE.test(l.replace(/^\s*\(|\)\s*$/g, ''))).join('\n').trim();
      if (body) out.push('## ' + m[1] + '\n' + body);
    }
    return out.join('\n\n');
  }

  // ---------------------------------------------------------------------------
  // The "facts" memory format (per story; see docs/REDESIGN.md)
  // ---------------------------------------------------------------------------
  // Each reply's summary carries fact records: "Subject | kind | value"
  // (kind may name a target: "relationship: Winter"). Story Manager builds
  // the entries from all records itself; the AI never edits entries, so
  // facts cannot move to the wrong person, contradictions are settled by
  // "the newest wins", and a redone or deleted reply takes its facts along.
  const RECORD_KINDS = [
    ['fullname', /^(full name|real name|birth name|name)$/],
    ['age', /^(age|born|birthday)$/],
    ['role', /^(role|job|occupation|position|title|profession|rank)$/],
    ['type', /^(type|is a|what it is|category)$/],
    ['status', /^(status|condition of item|state of item)$/],
    ['condition', /^(condition|health|alive|injur(y|ies)|wounds?|fate)$/],
    ['location', /^(location|lives|home|lives in|based in)$/],
    ['basics', /^(basics?|identity|info|about)$/],
    ['appearance', /^(appearance|looks?|body|build|hair|eyes|face|features?|scar|tattoo)$/],
    ['personality', /^(personality|traits?|voice|manner|mannerisms?|habits?|speech|temperament|character)$/],
    ['ability', /^(abilit(y|ies)|skills?|talents?|power)$/],
    ['likes', /^(likes?|loves?|preferences?|favou?rites?|enjoys)$/],
    ['dislikes', /^(dislikes?|hates?|fears?)$/],
    ['boundary', /^(boundar(y|ies)|limits?|consent)$/],
    ['backstory', /^(backstory|history|past|origin)$/],
    ['stands', /^(where things stand|stands|relationship status|status with)$/],
    ['relationship', /^(relationships?|relation|bond|feelings? (for|about|toward))$/],
    ['possession', /^(possessions?|owns|gifts?|items?|belongings?)$/],
    ['promise', /^(promises?|vows?|agreements?|commitments?|deals?)$/],
    ['secret', /^(secrets?)$/],
    ['notknows', /^(does not know|doesn'?t know|does not know about|doesn'?t know about|unaware of|must not know|must not find out|kept from|not told|in the dark about)$/],
    ['knows', /^(knows|knows about|is aware of|aware of|in on)$/],
    ['learned', /^(learned|learnt|found out|was told|overheard|discovered|realized|realised|heard)$/],
    ['believes', /^(believes?|thinks?|suspects?|assumes?|is convinced|convinced|claims?)$/],
    ['cover', /^(cover story|cover|public story|official story|what others are told|what outsiders are told|alibi)$/],
    ['goal', /^(goals?|plans?|intentions?|missions?|quests?|tasks?|orders?)$/],
    ['scheduled', /^(scheduled|appointments?|upcoming|set for|planned for|booked)$/],
    ['want', /^(wants?|desires?|wishes|wish|hopes?|dreams? of|longs? for|ambitions?|motivations?|interested in|curious about|drawn to)$/],
    ['done', /^(done|completed|complete|kept|fulfilled|resolved|goal done|promise kept|finished|achieved|accomplished)$/],
    ['cancelled', /^(dropped|cancelled|canceled|abandoned|no longer|called off|broken|promise broken|failed)$/],
    ['postponed', /^(postponed|delayed|rescheduled|put off|on hold)$/],
    ['progress', /^(progress|partly done|partial|step done|underway|in progress|step)$/],
    ['nickname', /^(nicknames?|alias(es)?|called|also known as|pet names?)$/],
    ['moment', /^(key moments?|moments?|events?|did|milestones?|turning points?|(major|important|big|key major|minor|routine|small) (key )?moments?)$/],
  ];
  // Kinds that hold one value at a time: the newest is true, older ones are history.
  const SINGLE_KINDS = new Set(['fullname', 'age', 'role', 'type', 'status', 'condition', 'location', 'stands']);
  function recordKind(k) {
    // "relationship with Winter", "Relationship to Winter", "where things stand with Winter" → kind and target.
    let raw = String(k || '').replace(/\([^)]*\)/g, '').replace(/\*+/g, '').trim();
    raw = raw.replace(/^(relationships?|relation|bond|where things stand|stands|feelings?)\s+(?:with|to|toward|towards|for|about)\s+(.+)$/i, '$1: $2');
    const m = raw.match(/^([^:]+?)\s*(?::\s*(.+))?$/);
    if (!m) return null;
    let name = m[1].trim().toLowerCase();
    // "major goal", "routine promise", "minor scheduled": a goal with its level.
    const lv = name.match(/^(major|minor|routine)\s+(goals?|promises?|plans?|scheduled|appointments?|upcoming)$/);
    if (lv) name = lv[2];
    const hit = RECORD_KINDS.find(([, re]) => re.test(name));
    return Object.assign({ kind: hit ? hit[0] : 'other', target: (m[2] || '').trim(), label: name }, lv ? { level: lv[1] } : {});
  }
  // "- Karina | relationship: Winter | close friends since the dorm night"
  function parseRecords(block) {
    const out = [];
    for (const l of String(block || '').split('\n')) {
      // (Some keepers wrap a line in quotes: "- Mira | done | …".)
      const wrapped = /^\s*["“']+\s*[-*•]?\s*[^|]+\|/.test(l);
      const m = (wrapped ? l.replace(/^\s*["“']+\s*/, '').replace(/\s*["”']+\s*$/, '') : l).match(/^\s*[-*•]?\s*([^|\n]{1,60}?)\s*\|\s*([^|\n]{1,60}?)\s*\|\s*(.+?)\s*$/);
      if (!m) continue;
      const k = recordKind(m[2]);
      const s = m[1].replace(/^\*+|\*+$/g, '').replace(/\s*\([^)]*\)\s*$/, '').trim();
      const v = m[3].replace(/\s*\|\s*/g, '; ').trim();
      if (!k || !s || !v || TEMPLATE_NAME_RE.test(s) || isGeneric(s) || isJunk(v, true) || EMPTY_FACT_RE.test(v)) continue;
      // A record's subject is a name and its kind a short label. "Mira is a
      // healer | Ash is a dragon | …" (old-style facts on one line) is not a record.
      // (A group that learns a secret — "The council | knows | [x]" — may start with "the".)
      const groupKnower = (k.kind === 'knows' || k.kind === 'notknows') && /^the\s+\S/i.test(s) && s.split(/\s+/).length <= 4;
      if (s.split(/\s+/).length > 5 || /\b(is|was|are|were|has|had|did|does|became|got|gave|said|told)\b/i.test(s) || (!groupKnower && /^(the|a|an|they|she|he|it|we|i)\b/i.test(s))) continue;
      // A kind Story Manager does not know is kept (as "unclassified"), never dropped.
      if (k.kind === 'other' && k.label.split(/\s+/).length > 3) k.kind = 'unclassified';
      // "done | dropped: …" (older check-ups): a cancellation.
      if (k.kind === 'done' && /^\s*(\[[^\]]+\]\s*)?(dropped|cancelled|canceled|abandoned)\s*:/i.test(m[3])) k.kind = 'cancelled';
      // Learning a named secret is knowing it.
      if (k.kind === 'learned' && /^\s*\[[^\]]+\]/.test(m[3])) k.kind = 'knows';
      // "Lecture Hall B | place | a raked auditorium…": the kind says what it IS.
      const isA = k.label.match(/^(place|location type|venue|building|room|item|object|thing|group|organisation|organization|lore|event)$/);
      if (isA) {
        out.push({ s, k: 'type', t: '', v: ({ venue: 'place', building: 'place', room: 'place', 'location type': 'place', object: 'item', thing: 'item', organisation: 'group', organization: 'group', event: 'lore' })[isA[1]] || isA[1], label: 'type' });
        out.push({ s, k: 'basics', t: '', v, label: 'basics' });
        continue;
      }
      const rec = Object.assign({ s, k: k.kind, t: k.target, v, label: k.label }, k.level ? { level: k.level } : {});
      // Moments come in four levels (see RECORD_RULES).
      if (k.kind === 'moment') {
        rec.tier = /turning/.test(k.label) ? 'turning' : /^(major|important|big|key major)\b/.test(k.label) ? 'major' : /^(routine|small)\b/.test(k.label) ? 'routine' : /^minor\b/.test(k.label) ? 'minor' : undefined;
        if (!rec.tier) delete rec.tier; // a plain "key moment" (older keepers): no level
        if (rec.tier === 'turning' || rec.tier === 'major') rec.imp = true;
      }
      out.push(rec);
    }
    return out;
  }

  // Commitments: goals and promises (a quest, a mission, a date, a vow — any
  // story). Each gets a permanent id from Story Manager when it first appears,
  // kept in chat.commitReg, so it survives rebuilds: a rebuilt goal with
  // another name or wording is matched to the one it already is. The keeper
  // refers to it by its [short name]; a "done" must name a real commitment of
  // that person and say it happened — a statement of intent never completes
  // anything, and an action that completes nothing is a moment filed wrongly.
  const INTENT_RE = /^\s*(plan(s|ned|ning)?|intend(s|ed)?|will|would|shall|wants? to|wanted to|decided to|agreed to(?! (the|a|an|his|her|their|its|our|terms)\b)|promised to|vowed to|swore to|is going to|was going to|hopes? to|hoped to|prepar(es|ed|ing) to|set out to|aims? to|means? to|offered to|asked to|tried to|plans? for)\b/i;
  // A plan, wish or promise, with or without a subject first ("he will …", "Mira wants to …", "she vowed …").
  const isIntent = (t) => { const x = String(t).replace(/^\s*["“']+/, ''); return INTENT_RE.test(x) || INTENT_RE.test(x.replace(/^\s*(he|she|they|i|we|it|[A-Z][\p{L}'’-]+)\s+(?:(?:is|was|has|had)\s+)?/u, '')) || /^\s*(he|she|they|[A-Z][\p{L}'’-]+)\s+(wants?|wished?|hopes?|vowed|swore|promised|reaffirmed|is thinking|was thinking|thinks|plans?|will|would)\b/u.test(x); };
  const STALE_ROUTINE = 10; // replies without a mention after which a routine goal is probably over
  const STALE_MINOR = 50;   // … and a minor one
  const LIFE_KINDS = new Set(['done', 'progress', 'cancelled', 'postponed']);
  // A "done" is judged against what the goal asks for:
  //  - setting it up (scheduled, arranged, agreed, confirmed, promised again,
  //    reminded, accepted, booked) is progress — unless setting it up IS the
  //    goal ("secure an agreement", "book the hall");
  //  - a goal to finish or complete something needs the event to say it was
  //    finished; a part of it ("wrote three pages") is progress.
  // English wording; a story in another language is judged by the keeper and
  // the check-up alone.
  const SETUP_RE = /^\s*(scheduled|rescheduled|arranged|set up|booked|agreed|confirmed|reconfirmed|promised|reminded|accepted|planned|organi[sz]ed|reserved|invited|was invited|made plans|made an appointment|signed up)\b/i;
  const SETUP_GOAL_RE = /\b(agree|agreement|treaty|deal|truce|arrange|book|schedule|confirm|invite|accept|sign|reserve|organi[sz]e|appointment|consent|permission)/i;
  const FINISH_GOAL_RE = /^\s*(finish|complete|completing|finishing|write the (whole|rest|entire)|read the (whole|rest|entire))\b/i;
  const FINISHED_RE = /\b(finish|finished|completed?|done|wrapped up|handed in|turned in|submitted|delivered|the last|in full|all of it)\b/i;
  function doneMeans(goal, event) {
    if (SETUP_RE.test(event) && !SETUP_GOAL_RE.test(goal)) return 'setup';
    if (FINISH_GOAL_RE.test(goal) && !FINISHED_RE.test(event)) return 'partial';
    return 'done';
  }
  const commitName = (v) => (String(v || '').match(/^\s*\[([^\]]{1,60})\]\s*/) || [])[1] || '';
  const commitText = (v) => String(v || '').replace(/^\s*\[[^\]]{1,60}\]\s*/, '').trim();
  function commitState(chat, persist) {
    const recs = allRecords(chat);
    const sim = (a, b) => { const x = sigWords(a), y = sigWords(b); if (x.size < 2 || y.size < 2) return 0; let n = 0; for (const w of x) if (y.has(w)) n++; return n < 2 ? 0 : n / Math.min(x.size, y.size); };
    const reg = (chat.commitReg || []).map((x) => Object.assign({}, x, { names: (x.names || []).slice(), state: 'open', events: [], at: Infinity }));
    const ids = new Set(reg.map((x) => x.id));
    const newId = (owner, nm, text) => {
      const base = (normValue(nm) || normValue(text).split(' ').filter((w) => w.length > 2 && !STOP_WORDS.has(w)).slice(0, 4).join(' ') || 'goal').replace(/ /g, '-').slice(0, 40);
      let id = base, i = 2;
      while (ids.has(id)) id = base + '-' + i++;
      ids.add(id);
      return id;
    };
    const ownerOf = (r) => r.s.trim().toLowerCase();
    // Wording alone merges two goals only when it is nearly the same AND no
    // specifics differ (a day, a date, a time, a number, a name): "visit her on
    // Monday" and "visit her on Friday" are two commitments. When unsure they
    // stay separate — a wrong merge could silently erase an obligation.
    const SPECIFIC_RE = /\b(monday|tuesday|wednesday|thursday|friday|saturday|sunday|january|february|march|april|may|june|july|august|september|october|november|december|\d+(:\d+)?(st|nd|rd|th|am|pm)?|[A-Z][\p{L}'-]+)\b/gu;
    const specifics = (t) => new Set((String(t).replace(/^\s*\S+/, '').match(SPECIFIC_RE) || []).map((w) => w.toLowerCase().replace(/['’]s$/, '')));
    const conflict = (a, b) => { const x = specifics(a), y = specifics(b); return [...x].some((w) => !y.has(w)) && [...y].some((w) => !x.has(w)); };
    const sameByWords = (a, b) => sim(a, b) >= 0.75 && !conflict(a, b);
    const ownName = (owner, nm) => { const k = secretKeyOf(nm); return k ? reg.find((x) => x.owner === owner && (x.names.includes(k) || secretKeyOf(x.id) === k)) : null; };
    const byName = (owner, nm) => { const k = secretKeyOf(nm); if (!k) return null; return reg.find((x) => x.owner === owner && (x.names.includes(k) || secretKeyOf(x.id) === k)) || (() => { const all = reg.filter((x) => x.names.includes(k) || secretKeyOf(x.id) === k); return all.length === 1 ? all[0] : null; })(); };
    const ofRecord = new Map();
    for (const r of recs) {
      if (r.k !== 'goal' && r.k !== 'promise' && r.k !== 'scheduled') continue;
      const owner = ownerOf(r), nm = commitName(r.v), text = commitText(r.v);
      let c = (nm && ownName(owner, nm)) || reg.filter((x) => x.owner === owner && sameByWords(x.text, text)).map((x) => [x, sim(x.text, text)]).sort((a, b) => b[1] - a[1]).map(([x]) => x)[0];
      if (!c) { c = { id: newId(owner, nm, text), owner, who: r.s.trim(), names: [], text, kind: r.k, at: r.at, state: 'open', events: [] }; reg.push(c); }
      if (nm && !c.names.includes(secretKeyOf(nm))) c.names.push(secretKeyOf(nm));
      if (text.length > (c.text || '').length && sameByWords(c.text, text)) c.text = text;
      if (!c.at || r.at < c.at) c.at = r.at;
      // Its level: the most important one given for it.
      const order = ['routine', 'minor', 'major'];
      if (r.level && order.indexOf(r.level) > order.indexOf(c.level || '')) { c.level = r.level; c.levelFromRecord = true; }
      c.seen = true;
      ofRecord.set(r.id, { status: 'ok', c });
    }
    // Two goals the check-up said are one ("[a] = [b]", same person): merged.
    for (const [from, to] of Object.entries(chat.commitAlias || {})) {
      const a = reg.find((x) => x.id === from), b = reg.find((x) => x.id === to);
      if (!a || !b || a === b || a.owner !== b.owner) continue;
      for (const n of a.names) if (!b.names.includes(n)) b.names.push(n);
      b.names.push(secretKeyOf(a.id));
      for (const [k, v] of ofRecord) if (v.c === a) ofRecord.set(k, { status: 'ok', c: b });
      if (a.at && (!b.at || a.at < b.at)) b.at = a.at;
      reg.splice(reg.indexOf(a), 1);
    }
    for (const r of recs) {
      if (!LIFE_KINDS.has(r.k)) continue;
      const owner = ownerOf(r), nm = commitName(r.v), text = commitText(r.v);
      if (r.k === 'done' && isIntent(text)) { ofRecord.set(r.id, { status: 'intent' }); continue; }
      let c = nm ? byName(owner, nm) : null;
      // Without a name: only a near-identical goal of the same person, nothing specific in conflict.
      if (!c && !nm) c = reg.filter((x) => x.owner === owner && (x.at || 0) <= r.at && sameByWords(x.text, text)).map((x) => [x, sim(x.text, text)]).sort((a, b) => b[1] - a[1]).map(([x]) => x)[0];
      // A step can only belong to a goal that already exists at that point in the story.
      if (!c || (c.at !== undefined && r.at < c.at)) { ofRecord.set(r.id, { status: 'unmatched' }); continue; }
      let k = r.k;
      // What a "done" means depends on what the goal asks for (see doneMeans).
      if (k === 'done') { const m = doneMeans(c.text, text); if (m !== 'done') { k = 'progress'; ofRecord.set(r.id, { status: 'ok', c, downgraded: m }); c.events.push({ k, at: r.at, v: text }); continue; } }
      ofRecord.set(r.id, { status: 'ok', c });
      c.events.push({ k, at: r.at, v: text });
    }
    // Levels set by a check-up for goals the keeper wrote without one; unsure ones count as minor.
    // A promise or something with a set time is never routine.
    const tiers = chat.commitTier || {};
    const now = chat.log.length;
    const logWords = chat.log.map((e) => ({ t: String(e.text || '').toLowerCase(), w: sigWords(e.text) }));
    for (const c of reg) {
      c.level = tiers[c.id] === 'arrangement' || tiers[c.id] === 'none' ? tiers[c.id] : c.level || tiers[c.id] || 'minor';
      if (c.level === 'routine' && (c.kind === 'promise' || c.kind === 'scheduled')) c.level = 'minor';
      // When the story last touched it: a step, or a reply that names its person and its words.
      let last = c.at || 0;
      for (const ev of c.events) if (ev.at !== Infinity && ev.at > last) last = ev.at;
      if (c.seen && c.level !== 'major') {
        const w = sigWords(c.text), who = String(c.who || c.owner || '').toLowerCase();
        for (let i = now - 1; i >= last; i--) { const x = logWords[i]; if (!x || !x.t.includes(who)) continue; let m = 0; for (const a of w) if (x.w.has(a)) m++; if (m >= 2) { last = i + 1; break; } }
      }
      c.lastSeen = last;
    }
    for (const c of reg) {
      c.events.sort((a, b) => a.at - b.at);
      for (const ev of c.events) {
        if (ev.k === 'done') { c.state = 'done'; c.doneAt = ev.at; c.how = ev.v; }
        else if (ev.k === 'cancelled') { c.state = 'cancelled'; c.doneAt = ev.at; c.how = ev.v; }
        else if (c.state !== 'done' && c.state !== 'cancelled') { if (ev.k === 'postponed') { c.state = 'postponed'; c.note = ev.v; } else c.note = ev.v; }
      }
      // (Not closed, but long untouched: see below, after goals closed together.)
    }
    // Goals set up in the same moment for the same thing close together: when one is done or
    // cancelled, another open goal from within a few replies that shares its specific words (not
    // just names) — three of them, or two for the same person — closes with it.
    {
      const people = knownPeople(chat);
      for (const x of reg) people.add(String(x.owner || '').toLowerCase()); // (whoever has a goal is a person)
      const words = (t) => new Set([...sigWords(t)].filter((w) => !people.has(w.replace(/['’]s$/, ''))));
      const specNoPeople = (t) => new Set([...specifics(t)].filter((w) => !people.has(w)));
      const specConflict = (a, b) => { const p = specNoPeople(a), q = specNoPeople(b); return [...p].some((w) => !q.has(w)) && [...q].some((w) => !p.has(w)); };
      const closed = reg.filter((x) => x.seen && (x.state === 'done' || x.state === 'cancelled') && x.level !== 'arrangement');
      for (const x of reg) {
        if (!x.seen || x.state === 'done' || x.state === 'cancelled' || !x.at || x.level === 'arrangement' || x.level === 'none') continue; // (standing agreements never close with something else)
        const wx = words(x.text);
        const by = closed.find((c) => { if (!c.at || Math.abs(c.at - x.at) > 3 || !(c.doneAt >= x.at) || specConflict(c.text, x.text)) return false; let m = 0; for (const w of words(c.text)) if (wx.has(w)) m++; return m >= (c.owner === x.owner ? 2 : 3); });
        if (by) { x.state = by.state; x.doneAt = by.doneAt; x.how = by.how; x.closedWith = by.id; }
      }
    }
    for (const c of reg) {
      // Not closed, but long untouched: probably over (kept, marked; back as soon as it is mentioned).
      if (c.state !== 'done' && c.state !== 'cancelled' && c.level !== 'major' && c.level !== 'arrangement' && c.level !== 'none' && now - (c.lastSeen || 0) >= (c.level === 'routine' ? STALE_ROUTINE : STALE_MINOR)) c.stale = true;
    }
    // …unless something still ahead covers it: an open major goal or upcoming event, or a line of
    // the story's Open Threads, about the same thing (a wedding and its preparations).
    const ahead = reg.filter((x) => x.seen && !x.stale && x.state !== 'done' && x.state !== 'cancelled' && (x.level === 'major' || x.kind === 'scheduled')).map((x) => sigWords(x.text))
      .concat(String((chat.memory || '').split(/^##\s*Open Threads\s*$/m)[1] || '').split(/^##\s/m)[0].split('\n').filter((l) => /^\s*[-*•]/.test(l)).map((l) => sigWords(l)));
    for (const c of reg) {
      if (!c.stale) continue;
      const w = sigWords(c.text);
      if (ahead.some((a) => { let m = 0; for (const x of w) if (a.has(x)) m++; return m >= 2; })) c.stale = false;
    }
    if (persist) {
      const keep = reg.filter((x) => x.seen || (chat.commitReg || []).some((y) => y.id === x.id)).map((x) => { const old = (chat.commitReg || []).find((y) => y.id === x.id) || {}; return { id: x.id, owner: x.owner, who: x.who, names: x.names, text: x.text, kind: x.kind, at: x.seen ? x.at : old.at, state: x.seen ? (x.stale ? 'stale' : x.state) : old.state }; });
      if (JSON.stringify(keep) !== JSON.stringify(chat.commitReg || [])) chat.commitReg = keep;
    }
    // Open Threads must not contradict the goals (until threads are built from
    // records): a thread that clearly is one goal now done or cancelled — and
    // like no open goal — is left out. When unsure it stays.
    const closedThread = (line) => {
      const t = String(line).replace(/^\s*[-*•]\s*/, '');
      const near = reg.filter((x) => x.seen).map((x) => [x, sim(x.text, t)]).filter(([, v]) => v >= 0.5);
      if (near.some(([x]) => x.state !== 'done' && x.state !== 'cancelled')) return null;
      const strong = near.filter(([x, v]) => v >= 0.75 && !conflict(x.text, t));
      return strong.length === 1 ? strong[0][0] : null;
    };
    // Open Threads built from the records: what is still open and still matters (major goals,
    // upcoming events, promises, and any open goal one of the keeper's thread lines is about),
    // each with where it stands now. A keeper line about no goal at all (a mystery, a danger)
    // is kept as it is, marked "not checked"; one about a goal is replaced by that goal.
    // (Word stems, so "paint" and "painting" agree; three shared stems are enough on long lines.)
    const whoSet = new Set([...knownPeople(chat)].concat(reg.map((x) => String(x.owner || '').toLowerCase())));
    const stems = (t) => new Set([...sigWords(t)].map((w) => w.replace(/['’]s$/, '')).filter((w) => !whoSet.has(w)).map((w) => w.slice(0, 5)));
    const stemSim = (a, b) => { const x = stems(a), y = stems(b); let n = 0; for (const w of x) if (y.has(w)) n++; return n < 2 ? 0 : n >= 3 ? Math.max(0.4, n / Math.min(x.size, y.size)) : n / Math.min(x.size, y.size); };
    const noteOf = (v) => String(v || '').replace(/\s*\(repl(?:y|ies)[^)]*\)\s*quote:[\s\S]*$/i, '').replace(/\s*\(repl(?:y|ies)[^)]*\)\s*$/i, '').trim();
    const openThreads = (prose) => {
      const live = reg.filter((x) => x.seen && !x.stale && x.state !== 'done' && x.state !== 'cancelled' && x.level !== 'none' && x.level !== 'arrangement'); // (standing agreements have their own place)
      const pick = new Set(live.filter((x) => x.level === 'major' || x.kind === 'scheduled' || x.kind === 'promise'));
      const loose = [];
      for (const l of String(prose || '').split('\n')) {
        const b = l.match(/^\s*[-*•]\s+(.*)$/);
        if (!b) continue;
        const near = reg.filter((x) => x.seen).map((x) => [x, stemSim(x.text, b[1])]).filter(([, v]) => v >= 0.4).sort((a, c) => c[1] - a[1]);
        if (!near.length) { loose.push('- ' + b[1].replace(/\s*\(not checked\)\s*$/, '') + ' (not checked)'); continue; }
        for (const [x] of near) if (live.includes(x)) pick.add(x); // (a thread about closed goals is simply over)
      }
      const order = { major: 0, minor: 1, arrangement: 2, routine: 3 };
      const lines = [...pick].sort((a, c) => (order[a.level] ?? 1) - (order[c.level] ?? 1) || (a.at || 0) - (c.at || 0)).map((x) =>
        '- ' + x.who + ': ' + x.text + ' [' + x.id + ']' + (x.state === 'postponed' ? ' (postponed' + (x.note ? ': ' + noteOf(x.note) : '') + ')' : x.note ? ' (so far: ' + noteOf(x.note) + ')' : ''));
      return lines.concat(tidyBullets(loose.join('\n')).split('\n').filter(Boolean)).join('\n');
    };
    return { reg: reg.filter((x) => x.seen), ofRecord, closedThread, openThreads };
  }

  // Fact quality: each record checked against its kind. Nothing is dropped —
  // a record that fails is kept (in the full entry, under "Unsorted") with
  // why, so it can be sorted later. Statuses:
  //   ok · unclassified (a kind Story Manager does not know) · no-secret
  //   ("knows" that names no secret: a moment or something learned, filed
  //   wrongly) · unresolved ("knows [x]" where no secret [x] exists yet — it
  //   may come later, or be another name for one) · suspect-state ("where
  //   things stand" that reads like a scene; flagged only, still used).
  const SCENE_STATE_RE = /^\s*(he|she|they|i|we)\s+\w+ed\b|^\s*\w+ed (him|her|them|his|the)\b|\b(tomorrow|tonight|today|this (morning|afternoon|evening)|right now|at the moment|for now|next (day|morning)|no schedule)\b/i;
  function factStatus(r, secretKeys, keyOf, commits) {
    if (r.keptAsIs) return 'ok';
    if (r.k === 'unclassified') return 'unclassified';
    if (LIFE_KINDS.has(r.k) && commits) {
      const s = (commits.ofRecord.get(r.id) || {}).status;
      if (s === 'intent') return 'intent-not-done';
      if (s === 'unmatched') return 'unmatched-done';
    }
    if (r.k === 'knows' || r.k === 'notknows') {
      const m = String(r.v).match(/^\s*\[([^\]]+)\]/);
      if (!m) return r.k === 'knows' ? 'no-secret' : 'ok';
      return secretKeys.has(keyOf(m[1])) ? 'ok' : 'unresolved';
    }
    if (r.k === 'stands' && SCENE_STATE_RE.test(r.v)) return 'suspect-state';
    return 'ok';
  }
  const secretKeyOf = (n) => normValue(n).split(' ').filter((w) => w && !STOP_WORDS.has(w) && !/^(on|of|to|a|an|in|at|by|is|my|me)$/.test(w)).sort().join(' ');
  function factQuality(chat) {
    const recs = allRecords(chat);
    const alias = chat.secretAlias || {};
    const keys = new Set();
    for (const r of recs) if (r.k === 'secret') { const m = String(r.v).match(/^\s*\[([^\]]+)\]/); if (m) keys.add(secretKeyOf(m[1])); }
    for (const k of Object.keys(alias)) keys.add(k);
    const commits = commitState(chat);
    const out = recs.map((r) => ({ r, status: factStatus(r, keys, secretKeyOf, commits) }));
    return out;
  }

  // ---- Step B: sorting facts the checks set aside (see factQuality) ----
  // chat.sortings: { key: { key, reply, s, k, v (the original), to: {k, t, v, tier}, decision, batch, at, why } }
  // decision: sorted (counts as "to") · dropped (left out of memory, kept in the log) · kept (the
  // original kind was right) · unsure / failed (stays unsorted).
  // A decision is tied to the original fact by its reply, subject, kind and wording, so a rebuild that
  // writes the same fact again keeps it; one reworded only a little keeps it too; one reworded
  // more is listed for review, never guessed.
  const sortKey = (reply, r) => [reply, String(r.s).trim().toLowerCase(), r.k, normValue(r.v)].join('|');
  const QUANTITY_RE = /\b(\d+|one|two|three|four|five|six|seven|eight|nine|ten|both|all|none|neither|either|single|pair|couple|dozen|half|twice|once|several|many|few)\b/gi;
  const quantityConflict = (a, b) => { const q = (t) => (String(t).toLowerCase().match(QUANTITY_RE) || []).sort().join(' '); return q(a) !== q(b); };
  function sortingFor(chat, reply, r, index) {
    const all = chat.sortings || {};
    const exact = all[sortKey(reply, r)];
    if (exact) return { d: exact, sure: true };
    const same = (index && index.get(reply)) || [];
    let best = null, bestV = 0;
    for (const d of same) {
      if (d.s !== String(r.s).trim().toLowerCase() || d.k !== r.k) continue;
      const a = sigWords(d.v), b = sigWords(r.v);
      let n = 0; for (const w of a) if (b.has(w)) n++;
      const v = a.size && b.size ? n / Math.max(a.size, b.size) : 0;
      if (v > bestV) { bestV = v; best = d; }
    }
    // A close match must also agree on numbers and quantities ("both" / "all three").
    if (best && bestV >= 0.8 && !quantityConflict(best.v, r.v)) return { d: best, sure: true, reworded: true };
    if (best && bestV >= 0.5) return { d: best, sure: false };
    return null;
  }
  const decisionValid = (d) => !(d.decision === 'sorted' && d.to && d.to.k === 'stands') && d.decision !== 'kept';
  function applySortings(chat, recs) {
    const all = Object.values(chat.sortings || {});
    if (!all.length) return recs;
    const index = new Map();
    for (const d of all) { if (!index.has(d.reply)) index.set(d.reply, []); index.get(d.reply).push(d); }
    const out = [];
    const review = [];
    for (const r of recs) {
      if (r.manual || r.recon || r.at === Infinity) { out.push(r); continue; }
      const reply = String(r.id).split('#')[0];
      const hit = sortingFor(chat, reply, r, index);
      if (!hit) { out.push(r); continue; }
      if (!hit.sure) { review.push(hit.d.key); out.push(r); continue; }
      const d = hit.d;
      if (d.decision === 'dropped') continue;
      // Decisions the current rules no longer allow (into "where things stand", or "kept") are not applied.
      if (!decisionValid(d)) { out.push(r); continue; }
      // On a reworded fact only the kind carries over; the fact keeps its own (new) wording.
      if (d.decision === 'sorted' && d.to) out.push(Object.assign({}, r, { k: d.to.k, t: d.to.t || '', v: hit.reworded ? (d.to.k === 'progress' || d.to.k === 'done' || d.to.k === 'knows' ? String(d.to.v).match(/^\s*\[[^\]]+\]/)[0] + ' ' + commitText(r.v) : r.v) : d.to.v, label: d.to.label || d.to.k, orig: { k: r.k, t: r.t, v: r.v }, sortedBy: d.key }, d.to.tier ? { tier: d.to.tier, imp: d.to.tier === 'major' } : {}));
      else out.push(Object.assign({}, r, d.decision === 'kept' ? { keptAsIs: true } : {}, { sortDecision: d.decision }));
    }
    Object.defineProperty(chat, '__sortReview', { value: review, configurable: true, enumerable: false, writable: true });
    return out;
  }
  // The keeper's answer for one fact, checked at three levels: structure (kind, ids), evidence
  // (the quote is in the source summary) and meaning (stays close to the original, no new names,
  // no flipped "not"). Returns { decision, to, why }.
  const SORT_KINDS = ['moment major', 'moment minor', 'moment routine', 'learned', 'knows', 'stands', 'progress', 'done', 'want', 'personality', 'keep', 'drop', 'unsure'];
  // Opposite outcomes (refused / accepted, wounded / killed …): an answer may not swap one for the other.
  const REVERSALS = [['refus', 'accept|agree'], ['won', 'lost'], ['alive|surviv', 'dead|died|killed'], ['wounded|injured', 'killed|dead'], ['arriv', 'left|depart'],
    ['succeed|success', 'fail'], ['kept', 'broke'], ['admit', 'den(y|ie)'], ['remember', 'forg[eo]t'], ['love', 'hate'], ['start|began|begin', 'stop|ended|quit'],
    ['open', 'clos'], ['join', 'left|quit'], ['trust', 'distrust|suspect'], ['forgave|forgive', 'blame'], ['found', 'lost'], ['captured', 'escaped|freed']]
    .map(([a, b]) => [new RegExp('\\b(' + a + ')', 'i'), new RegExp('\\b(' + b + ')', 'i')]);
  const NEGATION_RE = /\b(not|never|no|refused|refuses|didn['’]t|doesn['’]t|won['’]t|wouldn['’]t|cannot|can['’]t|without|failed to|declined)\b/i;
  function judgeSorting(fact, answer, source, ctx) {
    const kind = String(answer.kind || '').toLowerCase().replace(/\s+/g, ' ').trim();
    const base = /^moment\b/.test(kind) ? 'moment' : kind.split(':')[0].trim();
    if (!SORT_KINDS.includes(base) && base !== 'moment' && !/^(moment|stands|knows|progress|done)\b/.test(base)) return { decision: 'failed', why: 'unknown kind "' + kind + '"' };
    if (base === 'unsure') return { decision: 'unsure', why: 'the keeper was unsure' };
    if (base === 'drop') return { decision: 'dropped', why: 'not worth keeping' };
    // "keep" is not proof: a flagged fact stays as it was (still used, still flagged), not marked right.
    if (base === 'keep') return { decision: 'unsure', why: 'the keeper kept the original kind; left as it was' };
    // "Where things stand" is the one kind code cannot check (a state, not a scene): never a sorting result.
    if (base === 'stands') return { decision: 'unsure', why: 'sorting never files a fact as "where things stand" (a scene is a moment)' };
    const v = String(answer.value || '').trim();
    if (v.length < 4) return { decision: 'failed', why: 'no value' };
    const src = normValue(source);
    const quote = normValue(answer.quote || '');
    // Evidence: a quote, when given, must be in the source summary.
    if (quote && (quote.length < 12 || !src.includes(quote))) return { decision: 'failed', why: 'the quote is not in the source summary' };
    // Lasting things need evidence.
    if (/^(personality|stands|done)$/.test(base) && !quote) return { decision: 'unsure', why: base + ' needs a quote from the summary' };
    // Meaning: close to the original fact (or the quote), no new names, no flipped negation.
    const near = (a, b) => { const x = sigWords(a), y = sigWords(b); if (!x.size) return 0; let n = 0; for (const w of x) if (y.has(w)) n++; return n / x.size; };
    const support = Math.max(near(v, fact.r.v), near(v, answer.quote || ''), near(v, source) * 0.9);
    if (support < 0.5) return { decision: 'unsure', why: 'reads like something new, not the same fact' };
    const names = (v.match(/\b[A-Z][\p{L}'’-]{2,}\b/gu) || []).filter((n, i) => i > 0 || !/^[A-Z]/.test(v));
    const newName = names.find((n) => !String(source).includes(n) && !String(fact.r.v).includes(n) && n !== fact.r.s);
    if (newName) return { decision: 'unsure', why: 'names someone not in the source ("' + newName + '")' };
    if (NEGATION_RE.test(v) !== NEGATION_RE.test(fact.r.v)) return { decision: 'unsure', why: 'a "not" was added or lost' };
    const flip = REVERSALS.find(([a, b]) => (a.test(v) && b.test(fact.r.v) && !b.test(v)) || (b.test(v) && a.test(fact.r.v) && !a.test(v)));
    if (flip) return { decision: 'unsure', why: 'the outcome was reversed' };
    const to = { v };
    if (base === 'moment') { const tier = (kind.match(/major|minor|routine/) || ['minor'])[0]; Object.assign(to, { k: 'moment', tier, label: tier + ' moment' }); }
    else if (base === 'stands') { const t = (kind.split(':')[1] || answer.target || '').trim(); if (!t) return { decision: 'failed', why: '"where things stand" without the other person' }; Object.assign(to, { k: 'stands', t, label: 'where things stand' }); }
    else if (base === 'knows') { const m = v.match(/^\s*\[([^\]]+)\]/); if (!m || !ctx.secretKeys.has(secretKeyOf(m[1]))) return { decision: 'unsure', why: 'knows a secret that does not exist' }; to.k = 'knows'; }
    else if (base === 'progress' || base === 'done') {
      const m = v.match(/^\s*\[([^\]]+)\]/);
      const c = m && ctx.goals.find((g) => g.id === m[1].trim() && g.owner === String(fact.r.s).trim().toLowerCase());
      if (!c) return { decision: 'unsure', why: 'names no goal of this person' };
      if (c.at !== undefined && fact.r.at < c.at) return { decision: 'unsure', why: 'the goal only appears later' };
      if (base === 'done' && (isIntent(commitText(v)) || doneMeans(c.text, commitText(v)) !== 'done')) return { decision: 'unsure', why: 'not a completion' };
      to.k = base;
    } else to.k = base;
    if (!to.label) to.label = to.k;
    return { decision: 'sorted', to, why: '' };
  }

  // Every record of the story, oldest first: from the summaries (in story
  // order), then the ones the user added. Hidden ones (deleted by the user)
  // are left out. Each gets an id: "<reply id>#<n>" or "manual#<n>".
  function allRecords(chat) {
    const hidden = new Set(chat.hiddenRecords || []);
    const out = [];
    // A recap retells earlier events: its facts count only when they are new (nothing like them
    // was recorded before for that person and kind). The rest stays in the log, unused.
    const seenFacts = [];
    const isRecap = (e) => /^\W*recap of earlier events/i.test(e.text || '');
    chat.log.forEach((e, i) => (e.records || []).forEach((r, n) => {
      const rec = Object.assign({ id: e.id + '#' + n, at: i + 1 }, r);
      if (isRecap(e)) {
        const w = sigWords(r.v);
        const dup = seenFacts.some((x) => x.s === String(r.s).toLowerCase() && x.k === r.k && (() => { let m = 0; for (const a of w) if (x.w.has(a)) m++; return w.size && m / Math.min(w.size, x.w.size || 1) >= 0.6; })());
        if (dup) return;
        rec.fromRecap = true;
      }
      seenFacts.push({ s: String(r.s).toLowerCase(), k: r.k, w: sigWords(r.v) });
      out.push(rec);
    }));
    (chat.manualRecords || []).forEach((r, n) => out.push(Object.assign({ id: 'manual#' + (r.n != null ? r.n : n), at: Infinity, manual: true }, r)));
    // Corrections from the check-ups (see reconcileFacts), placed at the reply they were made after.
    (chat.reconRecords || []).forEach((r, n) => {
      r = Object.assign({}, r, { v: String(r.v || '').replace(/\s*\((reply \d+[^)]*)\)\s*$/i, '') });
      if ((r.k === 'done' && NOT_DONE_RE.test(r.v)) || (r.k === 'knows' && NO_NEWS_RE.test(r.v)) || ((r.k === 'location' || r.k === 'role') && NOT_HOME_RE.test(r.v))) return;
      out.push(Object.assign({ id: 'recon#' + n, recon: true }, r));
    });
    // Sorting decisions (step B, see sortFacts) are a layer over the original
    // facts: the original is never changed and stays in r.orig. Facts the user
    // hid stay hidden; check-up and hand-added facts are never re-sorted.
    // Subjects saved with stray quotes or list marks ("\"- Miyeon") by older versions: cleaned.
    for (const r of out) if (/^["“'\s*•-]|["”']$/.test(r.s || '')) r.s = String(r.s).replace(/^["“'\s*•-]+|["”'\s]+$/g, '');
    const sorted = applySortings(chat, out.filter((r) => !hidden.has(r.id)));
    return sorted;
  }

  // An "appearance" fact about a passing moment (what someone is wearing or
  // how they look in one scene) is not their lasting look. Keepers write
  // these despite being told not to, so they are filtered here.
  const MOMENT_LOOK_RE = /^\s*(now|currently|still|wearing|wore|dressed in|in (her|his|their|a|an|the) (\w+ )?(bra|panties|underwear|lingerie|robe|towel|dress|shirt)\b)|\b(exposed|undone|unzipped|unbuttoned|torn|ripped|naked|nude|topless|bound|tied|taped|cuffed|gagged|blindfolded|covered in|dripping|soaked|smeared|disheveled|dishevelled|flushed|trembling|panting|after (her|his|their|the|being)|left (her|him|them) in|pulled (up|down|off|aside)|removed)\b/i;
  // A "role" that is really an activity ("has an afternoon class to teach").
  const NOT_ROLE_RE = /^\s*(has|have|had|is|was|will|going to|needs? to|must|wants? to|plans? to|about to|just|currently|now)\b/i;
  // Subjects that are not a person, place or thing of their own; the story's
  // World & Timeline section covers them.
  const PLACEHOLDER_SUBJECT_RE = /^(the )?(setting|scene|location|world|story|timeline|narrator|narration|user|you|me|everyone|everybody|all|the group|group|others|them|they)$/i;
  // The relationships list's lines first (it is the authority on the dynamic);
  // pairs it does not cover keep their lines from the facts.
  function mergeRel(mapped, rel, which) {
    if (!mapped) return rel.map((x) => x[which]);
    const has = (t) => mapped.find((l) => l.toLowerCase().startsWith('- ' + t.toLowerCase() + ':'));
    return mapped.concat(rel.filter((x) => !has(x.t)).map((x) => x[which]));
  }
  // The relationships list: "- Winter: dating — close again after the fight".
  function relationsOf(chat, p) {
    const list = chat.relMap && chat.relMap.list;
    if (!list || !list.length) return null;
    const names = [p.name].concat(p.aliases || []).map((n) => n.toLowerCase());
    // Each pair in full once: under the person with fewer relationships (Shuhua
    // holds "Jacek: …"); the one with more (Jacek) gets the status only.
    const pairsOf = {};
    for (const x of list) for (const n of [x.a, x.b]) pairsOf[n.toLowerCase()] = (pairsOf[n.toLowerCase()] || 0) + 1;
    const out = [];
    for (const x of list) {
      const a = names.includes(x.a.toLowerCase()), b = names.includes(x.b.toLowerCase());
      if (a === b) continue;
      const me = (a ? x.a : x.b).toLowerCase(), other = a ? x.b : x.a;
      if (/,|&/.test(other)) continue; // a group, not one relationship
      const mine = pairsOf[me] || 0, theirs = pairsOf[other.toLowerCase()] || 0;
      if (mine > theirs || (mine === theirs && me < other.toLowerCase())) { out.push('- ' + other + ': ' + x.status + ' (more under ' + other + ')'); continue; }
      out.push('- ' + other + ': ' + x.status + (x.now ? ' — ' + x.now : '') + (x.dynamic ? '. ' + x.dynamic.replace(/\.$/, '') : '') +
        (x.shaped ? '. Shaped by: ' + x.shaped.replace(/\.$/, '') : '') + (x.understood && !/^(none|none stated|not stated|n\/?a|nothing)\.?$/i.test(x.understood) ? '. Understandings: ' + x.understood.replace(/\.$/, '') : '') + (x.dynamic || x.shaped || x.understood ? '.' : ''));
    }
    return out;
  }
  // Key moments: how many of the newest always go into the pinned message.
  const MOMENTS_RECENT = 15;
  const MINOR_PINNED = 15;   // minor moments per character in the pinned message
  const ROUTINE_PINNED = 5;  // routine moments per character in the pinned message
  // The pinned message: lasting facts per relationship, possessions.
  const RELATION_FACTS = 3;
  const POSSESSIONS_PINNED = 10;
  const STOP_WORDS = new Set('that this with from into their there they them then than were have been what when where which while about after before over under again just very also only your more most some such each other back down onto upon his her hers him she he it its the and for was are but not all any one two'.split(' '));
  function sigWords(t) {
    return new Set(normValue(t).split(' ').filter((w) => w.length > 3 && !STOP_WORDS.has(w) && !/^\d+$/.test(w)));
  }
  // Two facts that say the same thing in other words ("Obsidian cuff bracelet
  // engraved 'Mine'" / "Obsidian bracelet engraved 'Mine' worn prominently"):
  // the longer one is kept.
  // Profile consolidation for the pinned version: facts that say the same thing in other words
  // (half or more of the shorter one's key words shared) count once — the NEWEST wording, at the
  // position of the newest. Nothing is removed from the full entry.
  function consolidate(list) {
    const out = [];
    for (const r of list) {
      const w = sigWords(r.v);
      const i = out.findIndex((x) => { const o = sigWords(x.v); if (!w.size || !o.size) return normValue(x.v) === normValue(r.v); let n = 0; for (const a of w) if (o.has(a)) n++; return n >= 2 && n / Math.min(w.size, o.size) >= 0.5; });
      if (i >= 0) out.splice(i, 1);
      out.push(r);
    }
    return out;
  }
  function alike(list, share) {
    const kept = [];
    for (const r of list) {
      const w = sigWords(r.v);
      const twin = kept.findIndex((x) => {
        const o = sigWords(x.v);
        let n = 0; for (const a of w) if (o.has(a)) n++;
        return n >= 2 && n / Math.min(w.size, o.size) >= share;
      });
      if (twin < 0) kept.push(r);
      else if (r.v.length > kept[twin].v.length) kept[twin] = Object.assign({}, r, { at: kept[twin].at });
    }
    return kept;
  }
  // Words that make a key moment important even when the keeper did not mark it.
  const BIG_MOMENT_RE = /\b(first (time|kiss|date|night)|for the first time|confess(ed|ion|es)?|propos(ed|al)|engaged|married|wedding|pregnan|vow(ed|s)?|promis(ed|e)|reveal(ed|s)?|found out|discover(ed|s)|learn(ed|s|t) (that|about|the truth)|exposed|broke up|break-?up|made up|reconcil|forgave|betray|moved (in|out|to)|quit|fired|died|death|virginity|deflower|i love you|in love|became (his|her|their)|agreed to|decided to|pact|killed|captured|escaped|rescued|kidnapped|arrested|exiled|crowned|defeated|won the|lost the|battle|war|alliance|treaty|oath|sworn|swore|surrender(ed)?|invaded|conquered|solved|accused|framed|cursed|awakened|transformed)\b/i;
  function importantMoment(chat, p, r, turning, weighty) {
    if (r.imp || r.manual || (chat.keptMoments || []).includes(r.id)) return true;
    if (r.at !== Infinity && (p.records.some((x) => x.at === r.at && /^(promise|secret)$/.test(x.k)) ||
      [p.name].concat(p.aliases).some((n) => weighty.has(n.toLowerCase() + '#' + r.at)))) return true;
    if (BIG_MOMENT_RE.test(r.v)) return true;
    const w = sigWords(r.v);
    return turning.some((t) => { let n = 0; for (const a of w) if (t.has(a)) n++; return n >= 3 || (n >= 2 && n / Math.min(w.size, t.size) >= 0.5); });
  }
  // Check-up lines that say the opposite of what they are ("done … (still open)"),
  // or only repeat what is known ("knows … already knows"): never used.
  const NOT_DONE_RE = /\b(still open|not done|not yet|in progress|ongoing|remains? (open|pending|unresolved)|still pending|no change|unchanged|not completed|underway|is happening|happening now|upcoming|still ahead|in progress|currently)\b/i;
  const NO_NEWS_RE = /\b(already knows?|already known|already listed|no change|unchanged)\b/i;
  // English word lists like this one are only a fallback for stories in
  // English; the kind checks (factQuality, commitState) do the real work and
  // do not depend on the story's language, genre or names.
  const NOT_HOME_RE = /\b(left|went|walked|arrived|returned|headed|was in|is in|was at|is at|passed|sitting|lying|doing|waiting|standing|leaning|parked|sat|stood|at the moment|for now|now at|no longer|currently at|with him|with her|\d{1,2}(:\d\d)?\s*(am|pm)|today|tonight|yesterday|this morning|right now|currently|arriving|leaving|playing|laughing|asleep|fell asleep|sleeping|surrounded by|then (her|his|the)|(late |early )?(monday|tuesday|wednesday|thursday|friday|saturday|sunday) (night|morning|afternoon|evening)|in the (master suite )?bed|away|travel(l)?ing|on (a|his|her|their) (trip|tour)|trip|abroad|visiting|on business|for (the )?(meetings?|conference|tour))\b/i;
  const GROUP_HINT_RE = /\b(magazine|tabloid|outlet|media|news|newspaper|label|girl group|boy group|idol group|company|agency|entertainment|corporation|firm|fund|brand|network|channel|team|band|crew|army|guild|clan|tribe|council|faction|legion|squad|regiment|cult|gang|fleet|order of|house of)\b/i;
  const normValue = (v) => String(v || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  // Builds the entries from the records. Returns [{ name, kind, aliases, text, … }].
  function buildEntries(chat) {
    // Knowledge records ("knows", "does not know", "cover story") are not facts
    // of their own: they make a person exist and feed "Who knows what".
    const records = allRecords(chat).filter((r) => r.k !== 'cover');
    // Records that failed the fact check (see factQuality) stay in the full entry, under "Unsorted".
    const unsortedIds = new Set(factQuality(chat).filter((x) => /^(no-secret|unresolved|unclassified|intent-not-done|unmatched-done)$/.test(x.status)).map((x) => x.r.id));
    const commits = commitState(chat, true);
    // Secrets are put together once; each person's entry lists what they know.
    Object.defineProperty(chat, '__secrets', { value: buildSecrets(chat), configurable: true, enumerable: false, writable: true });
    const skip = new Set((chat.ignored || []).map((n) => n.toLowerCase()));
    // Who is who: names, titles ("Ms. Choi"), first/full names and real
    // nicknames lead to one person; terms of address ("unnie") never do.
    const people = [];
    const find = (name) => {
      const n = String(name).trim();
      const l = n.toLowerCase();
      return people.find((p) => p.name.toLowerCase() === l || sameButTitle(p.name, n) || p.aliases.some((a) => a.toLowerCase() === l) ||
        (n.includes(' ') !== p.name.includes(' ') && !/\band\b|&|,/i.test(n + ' ' + p.name) && (n.toLowerCase().startsWith(p.name.toLowerCase() + ' ') || p.name.toLowerCase().startsWith(l + ' '))));
    };
    // "Tiffany and Irene | …": the fact belongs to each of them.
    const NAMEISH = /^[A-Z\u00C0-\u024F\uAC00-\uD7A3][^\s,&]*(?: [A-Z\u00C0-\u024F][^\s,&]*){0,2}$/;
    const split = [];
    for (const r of records) {
      const parts = r.s.split(/\s*(?:,|&|\band\b)\s*/).map((x) => x.trim()).filter(Boolean);
      if (parts.length > 1 && parts.every((x) => NAMEISH.test(x))) for (const x of parts) split.push(Object.assign({}, r, { s: x }));
      else split.push(r);
    }
    // Every subject's name is known before any nickname is accepted, so a
    // nickname that names (or contains) someone else is never taken.
    const subjects = [...new Set(split.map((r) => r.s.trim()).filter((x) => x.length > 2))];
    const namesOther = (a, own) => subjects.some((x) => x.toLowerCase() !== own.toLowerCase() && !sameButTitle(x, own) &&
      new RegExp('(^|[^\\p{L}])' + x.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '($|[^\\p{L}])', 'u').test(a.toLowerCase()));
    for (const r of split) {
      if (skip.has(r.s.toLowerCase()) || PLACEHOLDER_SUBJECT_RE.test(r.s.trim())) continue;
      if (r.k === 'appearance' && MOMENT_LOOK_RE.test(r.v)) continue;
      if (r.k === 'role' && NOT_ROLE_RE.test(r.v)) continue;
      if ((r.k === 'knows' || r.k === 'notknows') && EVERYONE_RE.test(r.s.trim())) continue;
      let p = find(r.s);
      if (!p) { p = { name: r.s, aliases: [], records: [] }; people.push(p); }
      if ((r.k === 'knows' || r.k === 'notknows') && !unsortedIds.has(r.id)) { p.knowsOnly = true; continue; }
      // The fuller name is the entry's name ("Jacek Kowalski" over "Jacek").
      if (r.s.length > p.name.length && r.s.toLowerCase().startsWith(p.name.toLowerCase() + ' ')) { p.aliases.push(p.name); p.name = r.s; }
      p.records.push(r);
      if (r.k === 'nickname') for (const a of r.v.split(/[,;]|\band\b/).map((x) => x.replace(/["“”]/g, '').trim()).filter(Boolean)) {
        if (!isGeneric(a) && a.length <= 40 && !namesOther(a, r.s) && !people.some((q) => q !== p && q.name.toLowerCase() === a.toLowerCase()) && !p.aliases.some((x) => x.toLowerCase() === a.toLowerCase())) p.aliases.push(a);
      }
    }
    const before = new Map((chat.entries || []).map((e) => [e.name.toLowerCase(), e]));
    // For choosing key moments: the turning points, and which replies brought a
    // promise, secret, change in who knows or in where things stand, per person.
    const turning = (sectionOf(chat.memory, 'World & Timeline').split(/turning points?:/i)[1] || '').split('\n').map((x) => sigWords(x)).filter((w) => w.size >= 2);
    // A story whose keeper sorts moments into levels (v3.31+), or marked major ones.
    const tiered = allRecords(chat).some((r) => r.k === 'moment' && (r.tier || r.imp));
    const weighty = new Set(allRecords(chat).filter((r) => /^(promise|secret|knows|notknows)$/.test(r.k)).map((r) => r.s.toLowerCase() + '#' + r.at));
    const built = people.filter((p) => !p.aliases.some((a) => skip.has(a.toLowerCase()))).map((p) => {
      const by = (k) => p.records.filter((r) => r.k === k);
      const mineName = (n) => [p.name].concat(p.aliases, p.records.map((r) => r.s.trim())).some((x) => x.toLowerCase() === String(n).toLowerCase());
      const uniq = (list) => {
        const kept = [];
        for (const r of list) {
          const n = normValue(r.v);
          const twin = kept.findIndex((x) => { const m = normValue(x.v); return m === n || m.includes(n) || n.includes(m); });
          if (twin < 0) kept.push(r);
          else if (r.v.length > kept[twin].v.length) kept[twin] = r;
        }
        return kept;
      };
      // One value at a time: the newest, with the older ones as history.
      const single = (list) => {
        if (!list.length) return null;
        const last = list[list.length - 1];
        const older = uniq(list.slice(0, -1)).filter((r) => normValue(r.v) !== normValue(last.v));
        return last.v + (older.length ? ' (before: ' + older.map((r) => r.v + (r.at !== Infinity ? ', until reply ' + list[list.indexOf(r) + 1].at : '')).join('; ') + ')' : '');
      };
      // L: the full entry (panel, storage). P: the pinned message's shorter
      // version (no "before" histories, relationships in one line, important
      // key moments). M: a minor character's few lines.
      const L = [];
      const P = [];
      const M = [];
      const section = (title, lines, pin = lines, mini) => {
        if (lines.length) L.push('### ' + title, ...lines);
        if (pin && pin.length) P.push('### ' + title, ...pin);
        if (mini && mini.length) M.push('### ' + title, ...mini);
      };
      const now = (list) => (list.length ? list[list.length - 1].v : null);
      // "Who they are now": the keeper's short portrait of a main character.
      const portrait = (chat.portraits || {})[p.name.toLowerCase()];
      if (portrait && portrait.text) section('Who they are now', [portrait.text], [portrait.text], [portrait.text]);
      const basics = [], basicsNow = [];
      const one = (label, k) => {
        const v = single(by(k));
        if (v) { basics.push('- ' + label + ': ' + v); basicsNow.push('- ' + label + ': ' + now(by(k))); }
      };
      one('Full name', 'fullname'); one('Age', 'age'); one('Role', 'role'); one('Condition', 'condition');
      // "Lives / based" is a place, not where they went at some moment.
      const isThing = by('type').length ? !/character|person/i.test(single(by('type'))) : /^(item|place|group)$/.test(guessKind(p.name, [], '') || '');
      // (Where a thing is may be temporary; for a person only a home counts.)
      if (!isThing) p.records = p.records.filter((r) => r.k !== 'location' || !NOT_HOME_RE.test(r.v));
      one(isThing ? 'Where it is' : 'Lives / based', 'location');
      // "Status" is for things ("delivered"); for a person it is only the moment.
      const isPerson = by('type').length ? /character|person/i.test(single(by('type'))) : p.records.some((r) => /^(fullname|age|personality|relationship|stands|nickname)$/.test(r.k));
      if (!isPerson) one('Status', 'status');
      const extraBasics = uniq(by('basics')).map((r) => '- ' + r.v);
      section('Basics', basics.concat(extraBasics), basicsNow.concat(extraBasics), basicsNow.concat(extraBasics.slice(-2)));
      section('Appearance', alike(uniq(by('appearance')), 0.75).map((r) => '- ' + r.v));
      // Minor characters keep who they are (personality, likes, boundaries) in the pinned message.
      const persona = uniq(by('personality')).map((r) => '- ' + r.v);
      // Pinned: the same trait said again in other words counts once (the full entry keeps every wording).
      const personaPin = consolidate(by('personality')).map((r) => '- ' + r.v);
      section('Personality & Voice', persona, personaPin, personaPin.slice(-6));
      section('Abilities & Skills', uniq(by('ability')).map((r) => '- ' + r.v));
      const likes = [].concat(uniq(by('likes')).map((r) => '- Likes: ' + r.v), uniq(by('dislikes')).map((r) => '- Dislikes: ' + r.v), uniq(by('boundary')).map((r) => '- Boundary: ' + r.v));
      const likesPin = [].concat(consolidate(by('likes')).map((r) => '- Likes: ' + r.v), consolidate(by('dislikes')).map((r) => '- Dislikes: ' + r.v), consolidate(by('boundary')).map((r) => '- Boundary: ' + r.v));
      section('Likes, Dislikes & Boundaries', likes, likesPin, likesPin.filter((x) => /^- Boundary/.test(x)).concat(likesPin.filter((x) => !/^- Boundary/.test(x)).slice(-4)));
      section('Backstory', alike(uniq(by('backstory')), 0.6).map((r) => '- ' + r.v));
      // Relationships: one line per person, with where things stand now. The
      // pinned message keeps where things stand and the 3 newest lasting facts.
      const targets = [];
      // "Miyeon, Yujin, Chaewon: …" is a group event, not one relationship: left out.
      const groupTarget = (t) => /,|&|\band\b/i.test(t) && t.split(/\s*(?:,|&|\band\b)\s*/i).filter(Boolean).length > 1;
      for (const r of p.records) if ((r.k === 'relationship' || r.k === 'stands') && r.t && !groupTarget(r.t) && !targets.some((t) => t.toLowerCase() === r.t.toLowerCase())) targets.push(r.t);
      const rel = targets.map((t) => {
        const of = (k) => p.records.filter((r) => r.k === k && r.t.toLowerCase() === t.toLowerCase());
        const hist = uniq(of('relationship')).map((r) => r.v);
        const full = single(of('stands'));
        // A "where things stand" that reads like a scene is kept in the full entry only.
        const last = now(of('stands').filter((r) => !SCENE_STATE_RE.test(r.v)));
        const short = alike(uniq(of('relationship')), 0.85).slice(-RELATION_FACTS).map((r) => r.v);
        return {
          t,
          full: '- ' + t + ': ' + hist.join('; ') + (full ? (hist.length ? '. ' : '') + 'Where things stand: ' + full : ''),
          pin: '- ' + t + ': ' + (short.length ? short.join('; ') + (last ? '. ' : '') : '') + (last ? 'Where things stand: ' + last : ''),
          mini: '- ' + t + ': ' + (last ? last : short.slice(-1).join('')),
        };
      });
      const loose = uniq(by('relationship').filter((r) => !r.t));
      // Written once at the end of a rebuild (see writeRelationships): only what
      // they are to each other and a short note on how things stand.
      const mapped = relationsOf(chat, p);
      section('Relationships', rel.map((x) => x.full).concat(loose.map((r) => '- ' + r.v)),
        mergeRel(mapped, rel, 'pin').concat(loose.slice(-RELATION_FACTS).map((r) => '- ' + r.v)), mergeRel(mapped, rel, 'mini'));
      const things = alike(uniq(by('possession')), 0.5);
      section('Possessions', things.map((r) => '- ' + r.v), things.slice(-POSSESSIONS_PINNED).map((r) => '- ' + r.v));
      // What they know (from "Who knows what"): the secrets' short names.
      const knownNames = (chat.__secrets || []).filter((x) => x.knows.some((k) => k.who.toLowerCase() === p.name.toLowerCase() || p.aliases.some((a) => a.toLowerCase() === k.who.toLowerCase()))).map((x) => '[' + x.name + ']');
      const unknownNames = (chat.__secrets || []).filter((x) => x.notKnows.some((k) => k.who.toLowerCase() === p.name.toLowerCase())).map((x) => '[' + x.name + ']');
      // A goal or promise marked done later (a "done" record) leaves the pinned
      // message; the full entry keeps it, marked done.
      // Their goals and promises, once each, with where each stands (see commitState).
      const mine = new Set([p.name].concat(p.aliases, p.records.map((r) => r.s.trim())).map((n) => n.toLowerCase()));
      void mine;
      const own = commits.reg.filter((c) => mine.has(c.owner)).sort((a, b) => (a.at || 0) - (b.at || 0));
      const gpWord = (c) => (c.level === 'none' ? 'Not a goal (a remark or joke)' : c.level === 'arrangement' ? 'Standing agreement' : c.kind === 'promise' ? 'Promise' : c.kind === 'scheduled' ? 'Upcoming' : 'Goal');
      const atTxt = (n) => (n && n !== Infinity ? ', reply ' + n : '');
      // The full entry keeps every step (progress, postponements) as history.
      const steps = (c) => { const l = (c.events || []).filter((ev) => ev.k === 'progress' || ev.k === 'postponed').map((ev) => ev.k + ' ' + atTxt(ev.at).slice(2) + ': ' + ev.v); return l.length ? ' [history: ' + l.join('; ') + ']' : ''; };
      const gpFull = own.map((c) => '- ' + gpWord(c) + ' [' + c.id + ']' + (c.stale && c.state !== 'done' && c.state !== 'cancelled' ? ' (probably over — not mentioned since reply ' + c.lastSeen + ')' : '') + (c.state === 'done' ? ' (done' + atTxt(c.doneAt) + (c.how ? ': ' + c.how : '') + ')' : c.state === 'cancelled' ? ' (cancelled' + atTxt(c.doneAt) + (c.how ? ': ' + c.how : '') + ')' : c.state === 'postponed' ? ' (postponed' + (c.note ? ': ' + c.note : '') + ')' : c.note ? ' (progress: ' + c.note + ')' : '') + ': ' + c.text + steps(c));
      const gpOpen = own.filter((c) => c.state !== 'done' && c.state !== 'cancelled' && !c.stale && c.level !== 'arrangement' && c.level !== 'none').map((c) => '- ' + gpWord(c) + ' [' + c.id + ']' + (c.state === 'postponed' ? ' (postponed' + (c.note ? ': ' + c.note : '') + ')' : c.note ? ' (progress: ' + c.note + ')' : '') + ': ' + c.text);
      // Their secrets, once each (merged in "Who knows what").
      const ownSecrets = (chat.__secrets || []).filter((x) => (x.owners || []).some((o) => [p.name].concat(p.aliases).some((n) => n.toLowerCase() === o.toLowerCase())))
        .map((x) => '- Secret: [' + x.name + '] ' + x.text);
      const secretLines = ownSecrets.length ? ownSecrets : uniq(by('secret')).map((r) => '- Secret: ' + r.v);
      const goals = [].concat(gpFull, secretLines,
        knownNames.length ? ['- Knows: ' + knownNames.join(', ')] : [], unknownNames.length ? ['- Does NOT know: ' + unknownNames.join(', ')] : []);
      // Standing agreements (a signal, a rule between them) are kept as they are, never "over".
      const agreements = own.filter((c) => c.level === 'arrangement' && c.state !== 'cancelled').map((c) => '- Standing agreement: ' + c.text);
      const openGoals = [].concat(gpOpen, agreements, goals.slice(gpFull.length));
      section('Goals, Promises & Secrets', goals, openGoals, openGoals.filter((x) => /^- (Promise|Secret|Does NOT know)/.test(x)));
      const moments = uniq(by('moment'));
      const momentLine = (r) => '- ' + (r.at !== Infinity ? '(reply ' + r.at + ') ' : '') + (r.tier === 'turning' ? 'Turning point: ' : '') + r.v;
      // The pinned message: turning points, major moments and the ones the user
      // kept in full; minor ones the newest MINOR_PINNED, routine ones the newest
      // ROUTINE_PINNED. Stories from before the levels: see importantMoment.
      const tierOf = (r) => (r.manual || (chat.keptMoments || []).includes(r.id) ? 'major' : tiered ? (r.tier || (r.imp ? 'major' : 'minor')) : (importantMoment(chat, p, r, turning, weighty) ? 'major' : 'minor'));
      const newest = (t, n) => new Set(moments.filter((r) => tierOf(r) === t).slice(-n));
      const minorShown = newest('minor', MINOR_PINNED), routineShown = newest('routine', ROUTINE_PINNED);
      const shown = moments.filter((r) => { const t = tierOf(r); return t === 'turning' || t === 'major' || minorShown.has(r) || routineShown.has(r); });
      // The pinned message has one "Story moments" list instead (see storyMoments).
      void shown;
      section('Key Moments', moments.map(momentLine), []);
      // What they want: wishes, ambitions, interests — not commitments.
      const wants = alike(uniq(by('want')), 0.6).map((r) => '- ' + r.v);
      section('Motivations & Desires', wants, wants.slice(-5), wants.slice(-2));
      // What they found out (not a secret) and what they believe (may be wrong).
      const learned = alike(uniq(by('learned')), 0.6).map((r) => '- Learned: ' + r.v);
      const believes = alike(uniq(by('believes')), 0.6).map((r) => '- Believes (may not be true): ' + r.v);
      // A belief about a secret they have since come to know is out of date (full entry keeps it).
      const knownTopics = new Set((chat.__secrets || []).filter((x) => x.knows.some((k) => mineName(k.who))).map((x) => secretKeyOf(x.name)));
      const believesNow = consolidate(by('believes').filter((r) => { const m = String(r.v).match(/^\s*\[([^\]]+)\]/); return !(m && knownTopics.has(secretKeyOf(m[1]))); })).map((r) => '- Believes (may not be true): ' + r.v);
      section('Knowledge & Beliefs', learned.concat(believes), consolidate(by('learned')).slice(-3).map((r) => '- Learned: ' + r.v).concat(believesNow), believesNow);
      // Facts the keeper filed under a wrong or unknown kind: kept, not shown in the pinned message.
      const unsorted = p.records.filter((r) => unsortedIds.has(r.id));
      section('Unsorted (kind unclear; kept for sorting later)', unsorted.map((r) => '- ' + (r.at !== Infinity ? '(reply ' + r.at + ') ' : '') + (r.label || r.k) + ': ' + r.v), []);
      section('Other', alike(uniq(by('other')), 0.6).map((r) => '- ' + (r.label && r.label !== 'other' ? r.label + ': ' : '') + r.v));
      const typed = single(by('type'));
      const kindWord = typed && (typed.match(/\b(character|person|place|item|object|group|lore)\b/i) || [])[1];
      // Without a type: a person only if something personal is known about them.
      // Someone who acts in the story (moments), has a personality, relationships, plans or knows things is a person.
      const nameSaysThing = (typed && !/character|person|human|woman|man|girl|boy/i.test(typed)) || !!guessKind(p.name, [], '') || /^(setting|world|story|scene|timeline|monday|tuesday|wednesday|thursday|friday|saturday|sunday|today|tonight|morning|evening)$/i.test(p.name);
      const personal = p.knowsOnly || p.records.some((r) => /^(fullname|age|role|personality|ability|likes|dislikes|boundary|relationship|stands|promise|secret|goal|nickname|backstory|learned|believes|want|condition|scheduled)$/.test(r.k)) || !!portrait ||
        (!nameSaysThing && p.records.some((r) => r.k === 'moment'));
      // A name in capitals ("BABYMONSTER", "IVE") is a group, even with personal facts.
      const capsGroup = /^[A-Z0-9()&' -]{3,20}$/.test(p.name) && /[A-Z]{3}/.test(p.name);
      // A chat, channel or board where people post is a group, not a person.
      const chatGroup = /\b(group chat|chat|channel|forum|server|board)$/i.test(p.name);
      // A "type: place/item" for a person (the keeper describing their apartment) does not make them a place.
      const typedThing = kindWord && /^(place|item|object)$/i.test(kindWord) && personal && p.records.some((r) => /^(personality|likes|relationship|stands|moment|goal|learned)$/.test(r.k));
      const inCast = !chatGroup && castOf(chat, p);
      const kind = inCast ? 'character' : chatGroup ? 'group' : capsGroup && !kindWord ? 'group' : kindWord && !typedThing ? ({ person: 'character', object: 'item' }[kindWord.toLowerCase()] || kindWord.toLowerCase()) : typedThing ? 'character'
        : (guessKind(p.name, [], personal ? L.join('\n') : '') || (personal ? 'character' : GROUP_HINT_RE.test(p.name + '\n' + L.join('\n')) || /^[A-Z0-9]{2,6}$/.test(p.name) ? 'group' : (/^(setting|world|story|scene|timeline|monday|tuesday|wednesday|thursday|friday|saturday|sunday)$/i.test(p.name) ? 'lore' : 'item')));
      const old = before.get(p.name.toLowerCase());
      const pinText = P.join('\n');
      const miniText = M.join('\n');
      return { name: p.name, kind, aliases: p.aliases, text: L.join('\n'), pinText: pinText !== L.join('\n') ? pinText : undefined, miniText, always: !!(old && old.always), updated: Date.now(), records: p.records.length, recordIds: p.records.map((r) => r.id), fromFacts: true };
    }).filter((e) => e.text.trim()); // an entry with nothing but its type says nothing
    // The tidy-up's nickname rules, applied here so built entries are already
    // tidy (otherwise every save would "clean" the same nickname again).
    for (const e of built) {
      const seen = new Set([e.name.toLowerCase()]);
      e.aliases = e.aliases.filter((a) => { const k = a.toLowerCase(); if (!a || seen.has(k) || aliasOfOther(built, e, a)) return false; seen.add(k); return true; });
    }
    return built.sort((a, b) => KIND_ORDER.indexOf(a.kind) - KIND_ORDER.indexOf(b.kind) || b.records - a.records);
  }

  // "Who knows what": every secret of the story, put together from the
  // records of all replies. A secret has a short name in brackets
  // ("[SM ownership] …") so the same secret is found again later; the newest
  // record per person wins ("does not know" in reply 40, "knows" in reply 90
  // → knows since reply 90). Returns [{ name, text, knows, notKnows, cover }].
  const SECRET_NAME_RE = /^\s*\[([^\]]{1,60})\]\s*[:–—-]?\s*/;
  const EVERYONE_RE = /^(everyone|everybody|the public|public|all|the world|the whole group)$/i;
  function buildSecrets(chat) {
    const recs = allRecords(chat).filter((r) => /^(secret|knows|notknows|cover)$/.test(r.k));
    const secrets = [];
    // "[crush on Minsoo]" and "[minsoo-crush]" are one name: same words, any order.
    const keyOf = (name, text) => (name ? normValue(name).split(' ').filter((w) => w && !STOP_WORDS.has(w) && !/^(on|of|to|a|an|in|at|by|is|my|me)$/.test(w)).sort().join(' ') : normValue(text).split(' ').slice(0, 8).join(' '));
    const find = (key, text) => secrets.find((x) => x.key === key) ||
      (text ? secrets.find((x) => { const a = normValue(x.text); const b = normValue(text); return a && b && (a.includes(b) || b.includes(a)); }) : null);
    const alias = chat.secretAlias || {};
    // Whose secret each name is: two secrets of different people are never
    // merged, whatever the keeper said ("Jacek wants to be a father" is not
    // "Yujin wants his child").
    const ownersOf = {};
    for (const r of recs) if (r.k === 'secret') { const m = r.v.match(SECRET_NAME_RE); if (m) { const k = keyOf(m[1].trim(), ''); (ownersOf[k] = ownersOf[k] || new Set()); for (const w of r.s.split(/\s*(?:,|&|\band\b)\s*/)) if (w.trim()) ownersOf[k].add(w.trim().toLowerCase()); } }
    const sameOwners = (a, b) => { const x = ownersOf[a], y = ownersOf[b]; return !x || !y || [...x].some((w) => y.has(w)); };
    const ensure = (name, text) => {
      if (name && alias[keyOf(name, '')] && sameOwners(keyOf(name, ''), keyOf(alias[keyOf(name, '')], ''))) name = alias[keyOf(name, '')];
      const key = keyOf(name, text);
      let x = find(key, name ? '' : text);
      if (!x) { x = { key, name: name || '', text: '', people: new Map(), cover: '', at: 0 }; secrets.push(x); }
      if (name && !x.name) x.name = name;
      return x;
    };
    // Who: split "Karina and Winter"; one name per person.
    const whoOf = (sub) => sub.split(/\s*(?:,|&|\band\b)\s*/).map((p) => p.trim()).filter(Boolean);
    for (const r of recs) {
      const m = r.v.match(SECRET_NAME_RE);
      const name = m ? m[1].trim() : '';
      const rest = m ? r.v.slice(m[0].length).trim() : r.v.trim();
      if (r.k === 'secret') {
        const x = ensure(name, rest);
        if (rest) x.text = rest;
        x.at = r.at;
        for (const p of whoOf(r.s)) x.people.set(p.toLowerCase(), { who: p, knows: true, at: r.at, how: 'their secret' });
      } else if (r.k === 'cover') {
        const x = ensure(name, rest);
        if (rest) x.cover = rest;
      } else {
        // "knows [name] how they found out" / "does not know [name]"; without a name, the first secret it matches.
        const x = name ? ensure(name, '') : find(keyOf('', rest), rest);
        if (!x) continue;
        // "Everyone knows … (posted in the group chat)": that group knows, not the whole world.
        const viaGroup = r.k === 'knows' && EVERYONE_RE.test(String(r.s).trim()) && (String(rest).match(/\b(group chat|chat|channel|forum|group|household|council|crew|team|class)\b/i) || [])[1];
        for (const p of viaGroup ? ['The ' + viaGroup.toLowerCase()] : whoOf(r.s)) {
          const prev = x.people.get(p.toLowerCase());
          if (prev && prev.at > r.at) continue; // the newest record about this person wins
          if (prev && prev.how === 'their secret') continue; // their own secret: they always know it
          // Knowing is not undone by a later "does not know" — only by forgetting, said plainly.
          if (prev && prev.knows && r.k === 'notknows' && !/\b(forg[eo]t|forgotten|amnesia|lost (his|her|their) memor)/i.test(rest)) continue;
          if (prev && r.recon && r.k === 'knows' && prev.knows) continue; // a check-up only adds new knowers
          // "knows … does not know the secret": the keeper contradicting itself.
          if (r.k === 'knows' && /\b(does not|doesn['’]t|did not|didn['’]t) know\b|\bunaware of (it|the secret)\b/i.test(rest)) continue;
          x.people.set(p.toLowerCase(), { who: p, knows: r.k === 'knows', at: r.at, how: r.k === 'knows' ? rest : '' });
        }
      }
    }
    // The same secret under different names ("[giselle-ningning-fantasy]",
    // "[shared fantasies]"): one secret, with everyone from all of them.
    for (let a = 0; a < secrets.length; a++) {
      const wa = sigWords(secrets[a].text);
      if (wa.size < 3) continue;
      for (let b = secrets.length - 1; b > a; b--) {
        const wb = sigWords(secrets[b].text);
        if (wb.size < 3) continue;
        let n = 0; for (const w of wa) if (wb.has(w)) n++;
        // Two secrets of the same person (and only theirs) about the same thing
        // ("wants Jacek's baby" / "said yes to a child with Jacek") merge with less in common.
        const own = (x) => [...x.people.values()].filter((p) => p.how === 'their secret').map((p) => p.who.toLowerCase()).sort().join('|');
        const sameOwner = own(secrets[a]) && own(secrets[a]) === own(secrets[b]);
        // One without an owner ("[my dumbass]") joins its owned twin the same way.
        const oneUnowned = !own(secrets[a]) !== !own(secrets[b]);
        if (n / Math.min(wa.size, wb.size) < 0.6 && !((sameOwner || oneUnowned) && n >= 3 && n / Math.min(wa.size, wb.size) >= 0.35)) continue;
        const x = secrets[a], y = secrets[b];
        for (const [k, v] of y.people) { const prev = x.people.get(k); if (prev && prev.how === 'their secret') continue; if (!prev || prev.at <= v.at || v.how === 'their secret') x.people.set(k, v); }
        if (y.text.length > x.text.length) x.text = y.text;
        x.cover = x.cover || y.cover;
        secrets.splice(b, 1);
      }
    }
    // A secret that is only a label ("[car play]") says nothing to the story AI.
    return secrets.filter((x) => x.text && normValue(x.text) !== normValue(x.name) && !/\b(no|not an?y?|does not (seem to )?have an?y?|doesn['’]t have an?y?) secret\b/i.test(x.text)).map((x) => {
      const people = [...x.people.values()];
      const everyone = people.some((p) => p.knows && EVERYONE_RE.test(p.who));
      // Whoever the secret belongs to knows it, whatever a later record says.
      const ownerSet = new Set(people.filter((p) => p.how === 'their secret').map((p) => p.who.toLowerCase()));
      for (const p of people) if (ownerSet.has(p.who.toLowerCase())) { p.knows = true; if (p.how !== 'their secret') p.how = 'their secret'; }
      return {
        name: x.name || x.text.split(/[.;,]/)[0].split(/\s+/).slice(0, 5).join(' '),
        text: x.text,
        owners: people.filter((p) => p.how === 'their secret').map((p) => p.who),
        everyone,
        knows: people.filter((p) => p.knows && !EVERYONE_RE.test(p.who)),
        notKnows: everyone ? [] : people.filter((p) => !p.knows),
        cover: x.cover,
      };
    });
  }
  // The "Who knows what" text for the pinned message.
  function secretsText(chat) {
    const all = buildSecrets(chat);
    // Secrets the whole world knows are no longer secrets: one short line, not a full entry.
    const pub = all.filter((x) => x.everyone);
    return all.filter((x) => !x.everyone).map((x) => {
      const knows = x.everyone ? 'everyone (no longer a secret)' : x.knows.map((p) => p.who + (p.how && p.how !== 'their secret' ? ' (' + p.how + (p.at !== Infinity ? ', reply ' + p.at : '') + ')' : '')).join(', ');
      return '- [' + x.name + '] ' + (x.owners && x.owners.length ? x.owners.join(' and ') + '’s secret: ' : '') + (x.text || '') + '\n  Knows: ' + (knows || 'not recorded') +
        (x.notKnows.length ? ' · Does NOT know: ' + x.notKnows.map((p) => p.who).join(', ') : '') +
        (x.cover ? ' · Cover story: ' + x.cover : '');
    }).concat(pub.length ? ['- No longer secret (everyone knows): ' + pub.map((x) => '[' + x.name + ']').join(', ')] : []).join('\n');
  }

  const factsMode = (chat) => chat && chat.format === 'facts';

  // "Choi" and "Ms. Choi" are the same person; "Mr. Kim" and "Ms. Kim" may not be.
  const TITLE_RE = /^(?:ms|mr|mrs|miss|mx|dr|prof|sir|madam|madame|lady|lord|director|manager|ceo|cfo|coo|cto|cmo|chairman|chairwoman|chair|vp|president|executive|producer|coach|teacher|officer|detective|agent|captain|inspector|constable|sheriff|sergeant|sgt|corporal|lieutenant|lt|major|colonel|col|general|gen|commander|admiral|marshal|king|queen|prince|princess|duke|duchess|count|countess|baron|baroness|emperor|empress|professor|doctor|nurse|judge|senator|minister|governor|mayor|priest|chief|commissioner)\.?\s+/i;
  function sameButTitle(a, b) {
    const ta = TITLE_RE.test(a);
    const tb = TITLE_RE.test(b);
    if (ta === tb) return false;
    return a.replace(TITLE_RE, '').trim().toLowerCase() === b.replace(TITLE_RE, '').trim().toLowerCase();
  }
  const KIND_ORDER = ['character', 'place', 'item', 'group', 'lore'];
  function organize(chat) {
    const fixes = [];
    // Entries
    const skip = new Set((chat.ignored || []).map((n) => n.toLowerCase()));
    const kept = [];
    for (const e of chat.entries) {
      e.aliases = e.aliases || [];
      if (!e.always && entryKeys(e).some((k) => skip.has(k.toLowerCase()))) { fixes.push('removed deleted entry ' + e.name); continue; }
      // Only a name counts: two characters may share a nickname like "babe".
      const keys = entryKeys(e).map((k) => k.toLowerCase());
      // Characters merge only on clear evidence: the same name, the same name
      // with a title ("Ms. Choi"), a first name and the full name ("Jacek" /
      // "Jacek Kowalski"), or one's full name (two or more words) as the
      // other's nickname when neither mentions the other (two people who do are not one person; the wrong
      // nickname is removed below).
      const person = (e.kind || 'character') === 'character';
      const firstAndFull = (a, b) => { const A = a.toLowerCase().split(/\s+/); const B = b.toLowerCase().split(/\s+/); return A.length !== B.length && (A.length < B.length ? B.slice(0, A.length).join(' ') === A.join(' ') : A.slice(0, B.length).join(' ') === B.join(' ')); };
      const twin = kept.find((x) => (x.kind || 'character') === (e.kind || 'character') &&
        (x.name.toLowerCase() === e.name.toLowerCase() || sameButTitle(x.name, e.name) ||
          ((keys.includes(x.name.toLowerCase()) || entryKeys(x).some((k) => k.toLowerCase() === e.name.toLowerCase())) &&
            // Two people who mention each other ("Relationships – Giselle: …") are not one person.
            (!person || (!mentions(e.text, x.name) && !mentions(x.text, e.name) && (x.name.trim().includes(' ') || e.name.trim().includes(' '))))) ||
          (person && firstAndFull(x.name, e.name))));
      if (!twin) { kept.push(e); continue; }
      // Merge: keep the longer text, add lines only the other one has.
      const [main, other] = twin.text.length >= e.text.length ? [twin.text, e.text] : [e.text, twin.text];
      const have = new Set(main.split('\n').map((l) => l.trim()).filter(Boolean));
      const extra = other.split('\n').filter((l) => l.trim() && !have.has(l.trim()));
      twin.text = main + (extra.length ? '\n' + extra.join('\n') : '');
      twin.aliases = twin.aliases.concat(entryKeys(e));
      twin.always = twin.always || e.always;
      twin.updated = Math.max(twin.updated || 0, e.updated || 0);
      fixes.push('merged ' + e.name + ' into ' + twin.name);
    }
    const names = new Set(kept.map((e) => e.name.toLowerCase()));
    for (const e of kept) {
      const seen = new Set([e.name.toLowerCase()]);
      const before = e.aliases.length;
      e.aliases = e.aliases.map((a) => String(a).trim()).filter((a) => {
        const k = a.toLowerCase();
        if (!a || seen.has(k) || names.has(k) || aliasOfOther(kept, e, a)) return false;
        seen.add(k);
        return true;
      });
      if (e.aliases.length < before && fixes.length < 50) fixes.push('cleaned aliases of ' + e.name);
    }
    const rank = (e) => { const r = KIND_ORDER.indexOf(e.kind || 'character'); return r < 0 ? KIND_ORDER.length : r; };
    const sorted = kept.map((e, i) => [e, i]).sort((a, b) => rank(a[0]) - rank(b[0]) || a[1] - b[1]).map((x) => x[0]);
    if (sorted.length !== chat.entries.length || sorted.some((e, i) => e !== chat.entries[i])) chat.entries = sorted;
    // Summaries
    const best = new Map();
    for (const e of chat.log) if (!best.has(e.id) || e.text.length > best.get(e.id).text.length) best.set(e.id, e);
    if (best.size < chat.log.length) {
      fixes.push('removed ' + (chat.log.length - best.size) + ' duplicate summaries');
      chat.log = chat.log.filter((e) => best.get(e.id) === e);
    }
    for (const e of chat.log) {
      if (typeof e.folded !== 'boolean') e.folded = !!e.folded;
      if (e.chapter != null && !(e.chapter >= 0 && e.chapter < chat.chapters.length)) { delete e.chapter; fixes.push('fixed a chapter link'); }
    }
    return fixes;
  }

  function removeSection(memory, title) {
    return String(memory || '').replace(new RegExp('^##[^\\S\\n]*' + title + '[^\\n]*\\n[\\s\\S]*?(?=^##\\s|$(?![\\s\\S]))', 'im'), '').trim();
  }

  // Split the keeper's answer into the story, new or changed entries, and
  // log entries matched to the replies they describe:
  //   === STORY === … === ENTRY: Name | kind | aliases: … === … === LOG === [R1] …
  function parseKeeperAnswer(out, replies) {
    // Headers may come wrapped in markdown (**=== LOG ===**, ### === LOG ===).
    const HEADER = /^[^\S\n]*[*#_]*[^\S\n]*=+[^\S\n]*(STORY|(?:STORY[^\S\n]+)?MEMORY|LOG|CAST|ENTRY[^\S\n]*:[^\n=]*?|SECTION[^\S\n]*:[^\n=]*?)[^\S\n]*=+[^\S\n]*[*_]*[^\S\n]*$/gim;
    const marks = [];
    let m;
    while ((m = HEADER.exec(out))) marks.push({ at: m.index, end: m.index + m[0].length, head: m[1].trim() });
    let memory = '';
    const updates = [];
    const entries = [];
    let cast = [];
    const sections = [];
    // Text before any header counts as the story (older answers had no headers).
    if (!marks.length || marks[0].at > 0) memory = out.slice(0, marks.length ? marks[0].at : out.length);
    marks.forEach((mk, i) => {
      const body = out.slice(mk.end, i + 1 < marks.length ? marks[i + 1].at : out.length).trim();
      if (/^(STORY|(STORY\s+)?MEMORY)$/i.test(mk.head)) {
        memory = body;
      } else if (/^SECTION\s*:/i.test(mk.head)) {
        const fields = mk.head.replace(/^SECTION\s*:\s*/i, '').split('|').map((x) => x.trim());
        const title = fields[0].replace(/^#+\s*/, '');
        // The keeper may repeat the "## Title" line inside the section.
        const text = body.replace(new RegExp('^#+\\s*' + title.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\s*\\n', 'i'), '').trim();
        if (title && text) sections.push({ title, add: fields.slice(1).some((f) => /^add/i.test(f)), text });
      } else if (/^CAST$/i.test(mk.head)) {
        cast = body.split(/[,\n;]/).map((n) => n.replace(/^[\s*•-]+|[\s.]+$/g, '').replace(/\s*\(.*\)$/, '').trim())
          .filter((n) => n && n.length < 60 && !/^(you|user|the user|narrator|\{\{user\}\}|none)$/i.test(n));
      } else if (/^LOG$/i.test(mk.head)) {
        // Each entry starts a line with its label: [R1], R1, **R1**, R1:, - [R1, …] …
        const LABEL = /^[^\S\n]*(?:[-*•][^\S\n]+)?[*_]{0,2}(?:\[R(\d+)[^\]\n]*\]|R(\d+)(?![\w]))[*_]{0,2}[^\S\n]*[:.)\-–—]?[*_]{0,2}[^\S\n]*/gim;
        const labels = [];
        let r;
        while ((r = LABEL.exec(body))) labels.push({ n: Number(r[1] || r[2]), at: r.index, end: r.index + r[0].length });
        labels.forEach((l, k) => {
          const reply = replies[l.n - 1];
          const raw = body.slice(l.end, k + 1 < labels.length ? labels[k + 1].at : body.length);
          // "FACTS: …" after the summary: the reply's lasting facts.
          const f = raw.match(/^[^\S\n]*[*_]*\s*(?:lasting\s+)?facts?(?:\s+to\s+remember)?[*_]*\s*:[*_]*/im);
          const text = (f ? raw.slice(0, f.index) : raw).replace(/\s+/g, ' ').trim();
          const block = f ? raw.slice(f.index + f[0].length) : '';
          // The facts format: one "Subject | kind | value" record per line.
          const records = parseRecords(block);
          let facts = records.length ? records.map((r) => r.s + ' — ' + r.label + (r.t ? ': ' + r.t : '') + ': ' + r.v).join(' | ')
            : block.replace(/\s*\n\s*[-*•]?\s*/g, ' | ').replace(/\s+/g, ' ').replace(/^[\s|]+|[\s|]+$/g, '').trim();
          if (/^(none|n\/?a|nothing( new)?|-+|—)\.?$/i.test(facts)) facts = '';
          // No facts: the keeper said so ("none"), or left the FACTS line out ("missing").
          if (reply && text) entries.push(Object.assign(facts ? { id: reply.id, text, facts } : { id: reply.id, text, nofacts: f ? 'none' : 'missing' }, records.length ? { records } : {}));
        });
      } else {
        const fields = mk.head.replace(/^ENTRY\s*:\s*/i, '').split('|').map((x) => x.trim());
        const name = fields[0];
        let kind = '';
        let aliases = [];
        let add = false;
        for (const f of fields.slice(1)) {
          if (/^(add|additions?|new facts?)$/i.test(f)) add = true;
          else if (/^aliases?\s*:/i.test(f)) {
            aliases = f.replace(/^aliases?\s*:/i, '').split(',').map((a) => a.trim())
              .filter((a) => a && a.toLowerCase() !== name.toLowerCase() && !/^(none|n\/?a|null|nil|-+|—|no aliases?|unknown)$/i.test(a));
          }
          else if (f) kind = f.toLowerCase();
        }
        if (name && body) updates.push(add ? { name, kind, aliases, text: body, add } : { name, kind, aliases, text: body });
      }
    });
    // One section per title: a second one is usually the keeper's planning.
    for (let i = sections.length - 1; i >= 0; i--) if (sections.findIndex((x) => x.title.toLowerCase() === sections[i].title.toLowerCase()) < i) sections.splice(i, 1);
    sections.forEach((x) => { x.text = dropJunk(squashRepeats(x.text)).split('\n').filter((l) => !EMPTY_FACT_RE.test(l.replace(/^\(|\)$/g, ''))).join('\n').trim(); });
    for (let i = updates.length - 1; i >= 0; i--) if (TEMPLATE_NAME_RE.test(updates[i].name)) updates.splice(i, 1);
    updates.forEach((u) => {
      u.aliases = (u.aliases || []).filter((a) => !TEMPLATE_ALIAS_RE.test(a));
      const split = splitStates(dropEmpty(structuredOnly(squashRepeats(u.text))));
      u.text = split.text;
      u.states = split.states;
      if (!u.kind && !u.add) u.kind = guessKind(u.name, cast, u.text);
      if (!u.kind && u.add) u.newKind = guessKind(u.name, cast, u.text);
    });
    for (let i = updates.length - 1; i >= 0; i--) if (!updates[i].text && !updates[i].states.length) updates.splice(i, 1);
    entries.forEach((e) => { e.text = squashRepeats(e.text); if (e.facts) e.facts = squashRepeats(e.facts); });
    return { memory: squashRepeats(cleanOutput(memory)), sections, updates, entries: dedupeEntries(entries), cast };
  }

  // The story is "## Title" sections. Applies the keeper's changed sections:
  // an "add" section gets new lines at its end, any other replaces it.
  const SECTION_ORDER = ['story so far', 'current scene', 'open threads', 'world & timeline'];
  function applySections(memory, edits) {
    edits = edits.map((x) => Object.assign({}, x, { text: dropReasoning(x.text) })).filter((x) => x.text);
    const text = String(memory || '').trim();
    const parts = [];
    const re = /^##[^\S\n]*(.+?)[^\S\n]*$/gm;
    const heads = [];
    let m;
    while ((m = re.exec(text))) heads.push({ at: m.index, end: m.index + m[0].length, title: m[1] });
    const intro = text.slice(0, heads.length ? heads[0].at : text.length).trim();
    heads.forEach((h, i) => parts.push({ title: h.title, text: text.slice(h.end, i + 1 < heads.length ? heads[i + 1].at : text.length).trim() }));
    for (const e of edits) {
      const key = e.title.toLowerCase();
      let sec = parts.find((p) => p.title.toLowerCase() === key);
      if (!sec) {
        sec = { title: e.title, text: '' };
        const rank = (t) => { const r = SECTION_ORDER.indexOf(t.toLowerCase()); return r < 0 ? SECTION_ORDER.length : r; };
        const at = parts.findIndex((p) => rank(p.title) > rank(e.title));
        parts.splice(at < 0 ? parts.length : at, 0, sec);
      }
      if (e.add && sec.text) {
        // Lines the keeper repeated instead of only adding new ones are dropped.
        const have = new Set(sec.text.split('\n').map((l) => l.trim()).filter(Boolean));
        const added = e.text.split('\n').filter((l) => !l.trim() || !have.has(l.trim())).join('\n').trim();
        if (added) sec.text += '\n' + added;
      } else {
        sec.text = e.text;
      }
    }
    return [intro].concat(parts.map((p) => '## ' + p.title + '\n' + p.text)).filter(Boolean).join('\n\n');
  }

  // One entry per reply; if the keeper wrote two, keep the longer one.
  function dedupeEntries(entries) {
    const best = new Map();
    for (const e of entries) if (!best.has(e.id) || e.text.length > best.get(e.id).text.length) best.set(e.id, e);
    return entries.filter((e) => best.get(e.id) === e);
  }

  // Story order: entries for older messages (not in this list) first, as they
  // were; then the rest in the order their replies appear in the chat.
  function sortLog(log, msgs) {
    const pos = new Map(msgs.map((m, i) => [m.id, i]));
    const older = log.filter((e) => !pos.has(e.id));
    const known = log.filter((e) => pos.has(e.id)).sort((a, b) => pos.get(a.id) - pos.get(b.id));
    return older.concat(known);
  }

  // For "Undo last change": the story, all entries and chapters as they were.
  function snapshot(chat) {
    return { memory: chat.memory, entries: cloneEntries(chat.entries), chapters: chat.chapters.map((c) => Object.assign({}, c)) };
  }

  function restore(chat, snap) {
    if (typeof snap === 'string') { chat.memory = snap; return; } // older versions kept only the text
    chat.memory = snap.memory;
    chat.entries = cloneEntries(snap.entries || []);
    if (snap.chapters) chat.chapters = snap.chapters.map((c) => Object.assign({}, c));
  }

  // Keeps the phone screen on while an update runs, so it isn't interrupted
  // by the screen turning off (Screen Wake Lock API; Firefox 126+).
  const wake = { lock: null, want: false, state: 'not used yet' };
  async function keepAwake(on) {
    wake.want = on;
    if (!on) {
      if (wake.lock) { try { await wake.lock.release(); } catch (e) { /* already gone */ } }
      wake.lock = null;
      return;
    }
    if (wake.lock || document.visibilityState !== 'visible') return;
    const wl = navigator.wakeLock;
    if (!wl || !wl.request) { wake.state = 'not supported by this browser'; return; }
    try {
      wake.lock = await wl.request('screen');
      wake.state = 'kept on during updates';
      wake.lock.addEventListener('release', () => { wake.lock = null; });
      if (!wake.want) keepAwake(false);
    } catch (e) {
      wake.state = 'refused (' + String(e.message || e).slice(0, 60) + ')';
    }
  }
  // The browser drops the lock when the tab is hidden; take it again on return.
  document.addEventListener('visibilitychange', () => { if (wake.want) keepAwake(true); });
  function anyBusy() {
    return Object.values(busy).some(Boolean);
  }

  // ---------------------------------------------------------------------------
  // The memory pipeline. Every AI reply goes through three stages, and each
  // log entry records how far it got:
  //   1. summarised: it has a log entry (summary + facts)
  //   2. folded:     its facts are in the story sections and entries
  //   3. chaptered:  it is part of a chapter of the story's history
  // Each request is a job; finished jobs are saved at once, so stopping or a
  // failure never loses work, and "Update now" carries on where it stopped.
  // ---------------------------------------------------------------------------

  const FOLD_MAX = 20;          // summaries folded in one request at most
  const FOLD_CHARS = 40000;     // …and at most this many characters of them

  function foldEvery() { return Math.max(1, Number(settings.foldEvery) || DEFAULT_SETTINGS.foldEvery); }
  function chapterSize() { return Math.max(4, Number(settings.chapterSize) || DEFAULT_SETTINGS.chapterSize); }
  function parallel() { return Math.min(MAX_PARALLEL, Math.max(1, Number(settings.parallel) || 1)); }
  const MAX_PARALLEL = 5; // helper chats used side by side (slots 0–4)

  // Where each stage stands.
  function stages(chat) {
    return {
      summaries: chat.log.length,
      unfolded: chat.log.filter((e) => !e.folded).length,
      unchaptered: chat.log.filter((e) => e.folded && e.chapter == null).length,
      chapters: chat.chapters.length,
    };
  }

  // The next run of summaries to fold: in story order, within the limits.
  function nextFold(chat) {
    const out = [];
    let size = 0;
    for (const e of chat.log) {
      if (e.folded) continue;
      const len = e.text.length + (e.facts || '').length;
      if (out.length && (out.length >= FOLD_MAX || size + len > FOLD_CHARS)) break;
      out.push(e);
      size += len;
    }
    return out;
  }

  // Roughly how many requests a run will take, for the progress display and
  // the "catch up?" question.
  // How many requests a run takes, for the progress count: summaries, story
  // updates (as many as the summaries' size needs), chapters, the older
  // chapters' short versions, portraits and a correction after redone replies.
  function estimate(chat, todo, force) {
    const summaries = chunk(todo, CHUNK_CHARS).length;
    const replies = todo.filter((m) => m.role === 'assistant').length;
    const unfolded = stages(chat).unfolded + replies;
    const recent = chat.log.slice(-20);
    const avg = recent.length ? recent.reduce((n, e) => n + (e.text || '').length, 0) / recent.length : 1500;
    const perFold = Math.max(1, Math.min(FOLD_MAX, Math.floor(FOLD_CHARS / Math.max(1, avg))));
    const folds = Math.ceil(unfolded / Math.min(perFold, Math.max(1, force || summaries > parallel() ? perFold : foldEvery())));
    const chapters = Math.floor((stages(chat).unchaptered + unfolded) / chapterSize());
    const facts = factsMode(chat);
    const after = chat.chapters.length + chapters;
    const shortened = chat.chapters.filter((c) => c.short).length;
    const shorts = facts && settings.momentsShown !== 'all' ? Math.max(0, after - FULL_CHAPTERS - shortened) : 0;
    const portraits = facts ? Math.min(force ? 8 : PORTRAITS_PER_UPDATE, Math.max(1, mainCharacters(chat).length)) : 0;
    const correction = (chat.stale || []).length ? 1 : 0;
    return { summaries, folds, chapters, shorts, portraits, total: summaries + folds + chapters + shorts + portraits + correction };
  }

  // Runs organize() and records what it fixed in the Activity list.
  function tidy(chat) {
    if (stateMode(chat)) return []; // (the State format keeps itself tidy through its rules)
    const fixes = cleanChat(chat).concat(organize(chat));
    chat.checked = Date.now();
    if (fixes.length) logJob(chat, { kind: 'check', label: 'Tidied the memory: ' + fixes.slice(0, 8).join('; ') + (fixes.length > 8 ? '; …' : ''), ok: true, ms: 0 });
    return fixes;
  }

  // A record of each job, newest first, for the Activity list.
  function logJob(chat, job) {
    chat.jobs = [Object.assign({ at: Date.now() }, job)].concat(chat.jobs || []).slice(0, 40);
  }

  function setStep(id, text) {
    if (progress[id]) { progress[id].step = text; progress[id].writing = []; }
    renderPanel();
  }

  // Positions of log entries as numbers people can read (#1 = first reply).
  function replyRange(chat, items) {
    const at = (e) => chat.log.indexOf(e) + 1;
    const a = at(items[0]);
    const b = at(items[items.length - 1]);
    return a === b ? 'reply ' + a : 'replies ' + a + '–' + b;
  }

  // Runs the whole pipeline for a chat: summarise new replies, fold them in,
  // write chapters. all = fold everything waiting now (not only every
  // foldEvery replies). Returns 'done', 'stopped', 'failed' or 'skipped'.
  async function updateMemory(id, msgs, { force = false, noHold = false } = {}) {
    if (stateMode(await getChat(id, true))) return updateState(id, msgs, { force, noHold });
    const chat = await getChat(id, true);
    if (busy[id] || compare.running || (!chat.enabled && !force)) return 'skipped';
    // A first read of the chat starts at its beginning: note the greeting.
    if (!chat.processedIds.length && !chat.log.length && msgs.length) chat.greetingId = greetingOf(msgs);
    let todo = unprocessed(chat, msgs);
    // The newest replies wait: the user often has them redone.
    const hold = noHold ? 0 : Math.max(0, Number(settings.holdBack) || 0);
    if (hold) {
      const replies = msgs.filter((m) => m.role === 'assistant');
      if (replies.length >= hold) {
        let cut = msgs.indexOf(replies[replies.length - hold]);
        while (cut > 0 && msgs[cut - 1].role === 'user') cut--;
        todo = todo.filter((m) => msgs.indexOf(m) < cut);
      } else {
        todo = [];
      }
    }
    // Replies that changed after they were summarised (see overwritten()).
    // One of the newest (held back) replies is not summarised again yet: its
    // old summary goes now (that version no longer exists) and the new one is
    // summarised like any other reply once newer ones follow.
    const held = new Set(hold ? msgs.filter((m) => m.role === 'assistant').slice(-hold).map((m) => m.id) : []);
    const heldRedo = (chat.redo || []).filter((x) => held.has(x));
    if (heldRedo.length) {
      for (const e of chat.log) if (heldRedo.includes(e.id)) markStale(chat, e);
      forget(chat, heldRedo);
      chat.log = chat.log.filter((e) => !heldRedo.includes(e.id));
      chat.processedIds = chat.processedIds.filter((x) => !heldRedo.includes(x));
      chat.redo = chat.redo.filter((x) => !heldRedo.includes(x));
      logJob(chat, { kind: 'check', label: 'A held-back reply was redone: its old summary is removed, and the new version is summarised once newer replies follow', ok: true, ms: 0 });
    }
    const redo = (chat.redo || []).map((x) => msgs.find((m) => m.id === x && m.role === 'assistant')).filter(Boolean);
    const st = stages(chat);
    const foldDue = st.unfolded && (force || st.unfolded >= foldEvery() || !chat.memory.trim());
    const staleDue = (chat.stale || []).length && !(chat.redo || []).length;
    if (!todo.length && !redo.length && !foldDue && !staleDue && st.unchaptered < chapterSize()) return 'skipped';
    busy[id] = true;
    keepAwake(true);
    stopRequested[id] = false;
    activeChatId = id;
    chat.backlog = null;
    setStatus();
    const before = snapshot(chat);
    progress[id] = { done: 0, total: estimate(chat, todo, force).total, step: 'Starting…' };
    renderPanel();
    const job = async (kind, label, fn) => {
      const t0 = Date.now();
      setStep(id, label + '…');
      try {
        const r = await fn();
        logJob(chat, { kind, label, ok: true, ms: Date.now() - t0 });
        progress[id].done++;
        return r;
      } catch (e) {
        if (!e.stopped) logJob(chat, { kind, label, ok: false, ms: Date.now() - t0, error: String(e.message || e).slice(0, 200) });
        throw e;
      }
    };
    try {
      // The cast from the first message, once (inside the run, so two updates never read it at once).
      if (factsMode(chat)) await ensureSetupCast(chat, msgs).catch((e) => { if (e.stopped) throw e; });
      // 0. Changed replies get a new summary in place of the old one.
      if (redo.length) {
        const got = await job('summarise', 'Summarised ' + redo.length + ' changed repl' + (redo.length === 1 ? 'y' : 'ies') + ' again',
          () => summarise(chat, withPrompts(msgs, redo)));
        const ids = new Set(got.map((e) => e.id));
        for (const e of chat.log) if (ids.has(e.id)) markStale(chat, e);
        chat.log = chat.log.map((e) => (ids.has(e.id) ? Object.assign(got.find((g) => g.id === e.id), { folded: false, at: Date.now() }, SM_VERSION ? { v: SM_VERSION } : {}, e.chapter != null ? { chapter: e.chapter } : {}) : e));
        chat.redo = chat.redo.filter((x) => !redo.some((m) => m.id === x));
        await saveChat(chat);
      }
      // 1. Summaries, a few requests at a time when allowed.
      const parts = chunk(todo, CHUNK_CHARS);
      let next = chat.log.length;
      // Read every time, so a change in Settings applies to a run already going.
      for (let i = 0, P = parallel(); i < parts.length; i += P, P = parallel()) {
        checkStop();
        const wave = parts.slice(i, i + P);
        const labels = wave.map((part) => {
          const n = part.filter((m) => m.role === 'assistant').length;
          const label = 'Summarised ' + (n ? (n === 1 ? 'reply ' + (next + 1) : 'replies ' + (next + 1) + '–' + (next + n)) : 'messages');
          next += n;
          return label;
        });
        const running = wave.map((part, k) => (part.some((m) => m.role === 'assistant')
          ? job('summarise', labels[k], () => summarise(chat, part, k)) : Promise.resolve([])));
        const first = (labels[0].match(/\d+/) || [''])[0];
        if (wave.length > 1 && first && next > Number(first)) setStep(id, 'Summarising replies ' + first + '–' + next + ' (' + wave.length + ' at once)…');
        const results = await Promise.allSettled(running);
        // Kept in order up to the first failure, so nothing is skipped.
        let failure = null;
        for (let k = 0; k < wave.length; k++) {
          if (results[k].status === 'rejected') { failure = results[k].reason; break; }
          const got = results[k].value.map((e) => Object.assign(e, { folded: false, at: Date.now() }, SM_VERSION ? { v: SM_VERSION } : {}));
          const ids = new Set(got.map((e) => e.id));
          // A regenerated or re-read reply replaces its old summary.
          for (const e of chat.log) if (ids.has(e.id)) markStale(chat, e);
          chat.log = sortLog(chat.log.filter((e) => !ids.has(e.id)).concat(got), msgs);
          chat.processedIds = chat.processedIds.concat(wave[k].map((m) => m.id)).slice(-300);
          chat.processedCount = msgs.indexOf(wave[k][wave[k].length - 1]) + 1;
          chat.readCount = (chat.readCount || 0) + wave[k].length;
          chat.lastUpdate = Date.now();
          chat.lastError = '';
        }
        await saveChat(chat);
        renderPanel();
        if (failure) throw failure;
        // During a long catch-up, keep the story and entries up to date as it goes.
        await foldAndChapter(chat, FOLD_MAX, job, true);
      }
      // 2 + 3. Fold what is due (all of it when asked, or for a new story),
      // then write the chapters that are complete.
      await foldAndChapter(chat, force || !chat.memory.trim() ? 1 : foldEvery(), job);
      // After a rebuild or a long catch-up: every older chapter's short version now.
      if (force || parts.length > parallel()) await shortenChapters(chat, job, Infinity);
      // The facts format: portraits of main characters that have grown.
      // (After a rebuild or "Update now", every main character that needs one.)
      if (factsMode(chat)) { try { await updatePortraits(chat, job, null, force ? 8 : PORTRAITS_PER_UPDATE); } catch (e) { if (e.stopped) throw e; } }
      // Short portraits of the other recurring characters (all after a rebuild, else one request at a time).
      if (factsMode(chat) && shortPortraitsDue(chat).length) { try { await writeShortPortraits(chat, job, force ? Infinity : 1); } catch (e) { if (e.stopped) throw e; } }
      // After a rebuild: the relationships, once.
      // The relationships: all after a rebuild; at each check-up, the pairs with new facts.
      if (factsMode(chat) && (force || chat.log.length - (chat.reconAt || 0) >= RECONCILE_EVERY)) {
        try { await job('update', force ? 'Wrote the relationships' : 'Updated the relationships with new facts', () => writeRelationships(chat, force, force ? Infinity : 2)); } catch (e) { if (e.stopped) throw e; }
      }
      // The check-up: after a rebuild, and every RECONCILE_EVERY replies.
      if (factsMode(chat) && (force || chat.log.length - (chat.reconAt || 0) >= RECONCILE_EVERY)) {
        try { const n = await job('check', 'Check-up of what is out of date', () => reconcileFacts(chat)); if (n) logJob(chat, { kind: 'check', label: 'Check-up: ' + n + ' fact' + (n === 1 ? '' : 's') + ' brought up to date', ok: true, ms: 0 }); } catch (e) { if (e.stopped) throw e; }
      }
      // 4. Replies that were deleted or redone after their facts went in:
      // take what only they said back out, and rewrite their chapters.
      if ((chat.stale || []).length && !(chat.redo || []).length) await correctAfterRedo(chat, job);
      tidy(chat);
      if (JSON.stringify(before) !== JSON.stringify(snapshot(chat))) {
        chat.history = [before].concat(chat.history).slice(0, 5);
      }
      await saveChat(chat);
      await refreshMemoryMessage(chat);
      return 'done';
    } catch (e) {
      if (JSON.stringify(before) !== JSON.stringify(snapshot(chat))) {
        chat.history = [before].concat(chat.history).slice(0, 5);
      }
      if (e.stopped) {
        await saveChat(chat);
        toast('Stopped. What was finished is kept; tap "Update now" to continue.');
        return 'stopped';
      }
      chat.lastError = String(e.message || e);
      await saveChat(chat);
      toast('Story memory update failed: ' + chat.lastError, true);
      return 'failed';
    } finally {
      busy[id] = false;
      if (!anyBusy()) keepAwake(false);
      stopRequested[id] = false;
      if (activeChatId === id) activeChatId = null;
      delete progress[id];
      setStatus();
      renderPanel();
    }
  }

  // Folds waiting summaries into the story and entries once at least
  // `threshold` are waiting, then writes the chapters that are complete.

  // "Who they are now": for the main characters (the most facts), a short
  // portrait written from their facts, so the AI knows who they have become,
  // not only a list. Rewritten when a character has a quarter more facts than
  // when it was written (unless the user wrote it); at most PORTRAITS_PER_UPDATE
  // per update.
  const PORTRAIT_MIN_FACTS = 12;
  const PORTRAITS_PER_UPDATE = 2;
  // The cast named in the user's first message (the story setup): who is a character, and
  // who the main ones are. Only for Story Manager's own decisions; nothing of it is pinned.
  function castWords(n) { return String(n || '').toLowerCase().replace(/['’]s\b/g, '').split(/[^\p{L}\p{N}]+/u).filter((w) => w.length > 1); }
  function castOf(chat, e) {
    const cast = (chat.setupCast && chat.setupCast.cast) || [];
    const names = [e.name].concat(e.aliases || []).map((n) => castWords(n).join(' '));
    return cast.find((c) => { const k = castWords(c.name).join(' '); return k && names.some((n) => n && (n === k || k.split(' ').includes(n))); }) || null;
  }
  function mainCharacters(chat) {
    const byFacts = chat.entries.filter((e) => e.fromFacts && (e.kind || 'character') === 'character' && (e.records || 0) >= PORTRAIT_MIN_FACTS)
      .sort((a, b) => (b.records || 0) - (a.records || 0)).slice(0, 8);
    // The setup's main characters always count, once the story has said something about them.
    const fromSetup = chat.entries.filter((e) => e.fromFacts && (e.kind || 'character') === 'character' && (e.records || 0) >= 1 && (castOf(chat, e) || {}).main);
    return fromSetup.concat(byFacts.filter((e) => !fromSetup.includes(e)));
  }
  async function readSetupCast(chat, text) {
    const user = 'THE USER\'S FIRST MESSAGE (it sets up the story):\n<<<\n' + String(text).slice(0, 60000) + '\n>>>\n\n' +
      'JOB: CAST. List every person or character this message names (people only: never places, groups, companies, items or the setting). ' +
      'One per line, exactly "Name | main" or "Name | side". "main" is only for the user\'s own character and the few the story is centred on (usually 1 to 6); ' +
      'everyone else, including members of a big group or cast who are only listed or described, is "side". Side characters are still characters. Use the name the message uses most. Output only the lines; "NONE" if there are none.';
    const out = cleanOutput(await callLLM(updateSystem(), user));
    checkStop();
    const cast = [];
    for (const l of out.split('\n')) {
      const m = l.replace(/^\s*[-*•\d.)]+\s*/, '').match(/^([^|]{2,60}?)\s*\|\s*(main|side)\b/i);
      if (m && !cast.some((c) => c.name.toLowerCase() === m[1].trim().toLowerCase())) cast.push({ name: m[1].trim().replace(/^["'*]+|["'*]+$/g, ''), main: /main/i.test(m[2]) });
    }
    return cast;
  }
  // Once per story (and again if the first message is edited): read the cast from it.
  async function ensureSetupCast(chat, msgs) {
    if (chat.setupCast && chat.setupCast.imported) return; // (an imported story: its first message is not a setup)
    let first = firstUserMessage(chat, msgs);
    if (!first && !(chat.setupCast && chat.setupCast.text)) {
      // Reading the whole chat is slow on a long story: at most once a day when it fails.
      if (Date.now() - (chat.setupCastTried || 0) < 86400000) return;
      chat.setupCastTried = Date.now();
      try { first = firstUserMessage(chat, await fetchMessages(chat.id, { cache: false, mode: 'full' })); } catch (e) { return; }
    }
    if (!first) { if (!chat.setupCast) chat.setupCast = { text: '', cast: [] }; return; }
    const t = String(first.text || '').trim();
    if (chat.setupCast && chat.setupCast.text === t) return;
    try {
      const cast = t ? await readSetupCast(chat, t) : [];
      chat.setupCast = { text: t, cast, at: Date.now() };
      await saveChat(chat); // (saved now: the update may stop before it saves, and it would be read again)
      logJob(chat, { kind: 'update', label: 'Read the cast from your first message (' + cast.filter((c) => c.main).length + ' main, ' + cast.filter((c) => !c.main).length + ' others)', ok: true, ms: 0 });
    } catch (e) { if (e.stopped) throw e; } // (tried again next update)
  }
  // The user's first message: the first one in the chat, if the list starts at the chat's start.
  function firstUserMessage(chat, msgs) {
    const list = (msgs || []).filter((m) => m.role === 'user' || m.role === 'assistant');
    if (!list.length) return null;
    const startsAtStart = list[0].role === 'user' || list[0].id === chat.greetingId || list[0].id === greetingOf(msgs);
    if (!startsAtStart) return null;
    const u = list.find((m) => m.role === 'user' && String(m.text || '').replace(MEM_BLOCK_RE, '').trim());
    return u ? { id: u.id, text: String(u.text).replace(MEM_BLOCK_RE, '') } : null;
  }
  function portraitDue(chat, e) {
    const p = (chat.portraits || {})[e.name.toLowerCase()];
    return !p || (!p.manual && (e.records || 0) >= (p.records || 0) * 1.25);
  }
  async function writePortrait(chat, e) {
    const facts = e.text.replace(/### Who they are now\n[\s\S]*?(?=\n### |$)/, '').trim();
    const user = 'STORY NOW:\n<<<\n' + (sectionOf(chat.memory, 'Current Scene').trim() || '(not known)') + '\n>>>\n\n' +
      'EVERYTHING KNOWN ABOUT ' + e.name.toUpperCase() + ' (built from the story, oldest facts first):\n<<<\n' + facts.slice(-30000) + '\n>>>\n\n' +
      'JOB: PORTRAIT. Write who ' + e.name + ' is NOW, in 4 to 8 plain sentences of prose: their personality as it is now and how they have changed since the start, ' +
      'what they want and fear, how they act and talk, and where they stand with the people closest to them. Use only what the facts say; never invent. ' +
      'No headings, no lists, no notes. Output only the portrait.';
    const out = cleanOutput(await callLLM(updateSystem(), user));
    checkStop();
    const c = cleanSummary(out.replace(/^\s*[#*=].*$/gm, '').replace(/\s+/g, ' '));
    if (c.bad || c.text.length < 120) throw new Error('the memory keeper did not write a usable portrait of ' + e.name);
    return c.text;
  }
  // Short portraits for every recurring character who is not a main one, a few
  // characters per request: who they are, how they talk and act, what they want,
  // how they show affection; only what their facts show.
  const SHORT_PORTRAIT_MIN_FACTS = 6;
  const SHORT_PORTRAITS_PER_REQUEST = 6;
  function shortPortraitsDue(chat) {
    const main = new Set(mainCharacters(chat));
    return chat.entries.filter((e) => e.fromFacts && !main.has(e) && (e.kind || 'character') === 'character' && (e.records || 0) >= SHORT_PORTRAIT_MIN_FACTS && portraitDue(chat, e));
  }
  async function writeShortPortraits(chat, job, maxRequests = 1) {
    const due = shortPortraitsDue(chat);
    let n = 0;
    for (let i = 0, req = 0; i < due.length && req < maxRequests; i += SHORT_PORTRAITS_PER_REQUEST, req++) {
      checkStop();
      const batch = due.slice(i, i + SHORT_PORTRAITS_PER_REQUEST);
      const label = 'Wrote short portraits of ' + batch.map((e) => e.name).join(', ');
      const out = await job('update', label, async () => cleanOutput(await callLLM(updateSystem(),
        'CHARACTERS (everything known about each, built from the story):\n<<<\n' +
        batch.map((e) => '=== ' + e.name + ' ===\n' + e.text.replace(/### Who they are now\n[\s\S]*?(?=\n### |$)/, '').slice(-6000)).join('\n\n') + '\n>>>\n\n' +
        'JOB: SHORT PORTRAITS. For each character write 2 to 4 sentences of plain prose: their core personality, how they talk, how they typically act, what they want, and how they show affection. ' +
        'Use only what the facts show; if something is only suggested, say "seems". Where an experience changed them, say what changed. No lists, no headings inside.\n' +
        'Answer in exactly this form, for every character:\n=== PORTRAIT: Name ===\n(portrait)')));
      for (const part of out.split(/^\s*=+\s*PORTRAIT\s*:\s*/im).slice(1)) {
        const m = part.match(/^([^\n=]{1,60}?)\s*=*\s*\n([\s\S]*)$/);
        if (!m) continue;
        const e = batch.find((x) => x.name.toLowerCase() === m[1].trim().toLowerCase());
        const text = cleanSummary(m[2].replace(/^\s*[#*=].*$/gm, '').replace(/\s+/g, ' ')).text;
        if (!e || text.length < 60) continue;
        chat.portraits = chat.portraits || {};
        const prev = chat.portraits[e.name.toLowerCase()];
        if (prev && prev.manual) continue;
        if (prev && text.length < prev.text.length * 0.5) { prev.records = e.records || 0; continue; } // never a less informative one
        chat.portraits[e.name.toLowerCase()] = { text, at: Date.now(), records: e.records || 0, short: true };
        n++;
      }
      await saveChat(chat);
    }
    return n;
  }
  async function updatePortraits(chat, job, names, max = PORTRAITS_PER_UPDATE) {
    const todo = names ? names.map((n) => chat.entries.find((e) => e.name === n)).filter(Boolean)
      : mainCharacters(chat).filter((e) => portraitDue(chat, e)).slice(0, max);
    for (const e of todo) {
      checkStop();
      const text = await job('update', 'Wrote who ' + e.name + ' is now', () => writePortrait(chat, e));
      chat.portraits = chat.portraits || {};
      const prev = chat.portraits[e.name.toLowerCase()];
      // Never a less informative portrait (e.g. after a long absence): the fuller one stays.
      if (!names && prev && !prev.manual && text.length < prev.text.length * 0.5) prev.records = e.records || 0;
      else chat.portraits[e.name.toLowerCase()] = { text, at: Date.now(), records: e.records || 0 };
      await saveChat(chat);
    }
    return todo.length;
  }

  // "Shorten old chapters now" (all), and a few whenever a story is opened.
  async function runShortenChapters(id, max) {
    const chat = await getChat(id, true);
    if (!chaptersToShorten(chat) || busy[id]) return 'nothing';
    return withBusy(id, Math.min(max, chaptersToShorten(chat)), async () => {
      const job = async (kind, label, fn) => {
        const t0 = Date.now();
        setStep(id, label + '…');
        try { const r = await fn(); logJob(chat, { kind, label, ok: true, ms: Date.now() - t0 }); progress[id].done++; return r; }
        catch (e) { if (!e.stopped) logJob(chat, { kind, label, ok: false, ms: Date.now() - t0, error: String(e.message || e).slice(0, 200) }); throw e; }
      };
      try {
        await shortenChapters(chat, job, max);
        return 'done';
      } catch (e) {
        await saveChat(chat);
        if (max > SHORTEN_PER_UPDATE) toast(e.stopped ? 'Stopped. The short chapters written so far are kept.' : 'Could not shorten the chapters: ' + (e.message || e), !e.stopped);
        return e.stopped ? 'stopped' : 'failed';
      }
    });
  }

  // The relationships, once at the end of a rebuild (and with the button):
  // what each pair is to each other, plus a short note on how things stand.
  // The relationships: for each important pair, what they are, how they are
  // together, what shaped them and what they have agreed. Only pairs with new
  // facts are rewritten (with their previous description to build on), so the
  // list is consolidated, never appended to; "all" rewrites every pair.
  const REL_MIN_FACTS = 3;
  const REL_PER_REQUEST = 15;
  function relationPairs(chat) {
    const pairs = new Map();
    const recs = allRecords(chat);
    for (const r of recs) {
      if (!/^(relationship|stands)$/.test(r.k) || !r.t || isGeneric(r.t) || /,|\band\b/.test(r.t)) continue;
      const key = [r.s, r.t].map((x) => x.toLowerCase()).sort().join(' & ');
      const x = pairs.get(key) || { a: r.s, b: r.t, rel: [], stands: [], moments: [], count: 0 };
      if (r.k === 'stands') x.stands.push(r.s + ' about ' + r.t + ': ' + r.v + (r.at !== Infinity ? ' (reply ' + r.at + ')' : ''));
      else x.rel.push(r.s + ' → ' + r.t + ': ' + r.v + (r.at !== Infinity ? ' (reply ' + r.at + ')' : ''));
      x.count++;
      pairs.set(key, x);
    }
    for (const r of recs) {
      if (r.k !== 'moment') continue;
      for (const x of pairs.values()) {
        const other = r.s.toLowerCase() === x.a.toLowerCase() ? x.b : r.s.toLowerCase() === x.b.toLowerCase() ? x.a : null;
        if (other && new RegExp('\\b' + other.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\b', 'i').test(r.v)) x.moments.push((r.tier ? r.tier + ': ' : '') + r.s + ' ' + r.v + (r.at !== Infinity ? ' (reply ' + r.at + ')' : ''));
      }
    }
    return pairs;
  }
  async function writeRelationships(chat, all, maxRequests = Infinity) {
    const pairs = relationPairs(chat);
    const old = new Map(((chat.relMap && chat.relMap.list) || []).map((x) => [[x.a, x.b].map((n) => n.toLowerCase()).sort().join(' & '), x]));
    const todo = [...pairs.entries()].filter(([k, x]) => x.count >= REL_MIN_FACTS && (all || !old.has(k) || x.count >= (old.get(k).count || 0) + REL_MIN_FACTS))
      .sort((a, b) => b[1].count - a[1].count);
    if (!todo.length) return [];
    const written = [];
    for (let i = 0, req = 0; i < todo.length && req < maxRequests; i += REL_PER_REQUEST, req++) {
      checkStop();
      const batch = todo.slice(i, i + REL_PER_REQUEST);
      const facts = batch.map(([k, x]) => {
        const prev = old.get(k);
        return '=== ' + x.a + ' & ' + x.b + ' ===\n' + (prev && prev.dynamic ? 'PREVIOUS DESCRIPTION: status: ' + prev.status + ' · dynamic: ' + prev.dynamic + ' · shaped by: ' + (prev.shaped || '') + ' · understandings: ' + (prev.understood || '') + '\n' : '') +
          'FACTS:\n' + x.rel.slice(-10).map((l) => '- ' + l).join('\n') + (x.stands.length ? '\n' + x.stands.slice(-3).map((l) => '- now: ' + l).join('\n') : '') +
          (x.moments.length ? '\nMOMENTS BETWEEN THEM:\n' + x.moments.slice(-8).map((l) => '- ' + l).join('\n') : '');
      }).join('\n\n').slice(-60000);
      const user = 'PAIRS (facts oldest first):\n<<<\n' + facts + '\n>>>\n\n' +
        'JOB: RELATIONSHIPS. For each pair, describe the relationship AS IT IS NOW, using only the facts (and building on the previous description, correcting what newer facts changed). Answer for every pair in exactly this form:\n' +
        '=== Name & Name ===\nStatus: what they are to each other and its state now (a few words: "girlfriend, close and trusting")\n' +
        'Dynamic: how they normally treat, talk to and behave around each other (one sentence)\nShaped by: the one or two experiences that changed them, each with what changed (one sentence)\n' +
        'Understandings: private agreements, promises, boundaries, habits or pet names between them ("none" if there are none)\n' +
        'Never describe a single scene as the dynamic. Never invent. No commentary.';
      const out = cleanOutput(await callLLM(updateSystem(), user));
      for (const part of out.split(/^\s*=+\s*/m)) {
        const head = part.match(/^([^\n=]{1,60}?)\s*&\s*([^\n=]{1,60}?)\s*=+\s*\n([\s\S]*)$/);
        if (!head) continue;
        const field = (n) => ((head[3].match(new RegExp('^\\s*[-*]?\\s*' + n + '\\s*:\\s*(.+)$', 'im')) || [])[1] || '').trim();
        const k = [head[1], head[2]].map((n) => n.trim().toLowerCase()).sort().join(' & ');
        const x = pairs.get(k);
        if (!x || !field('Status')) continue;
        const understood = field('Understandings');
        written.push({ a: x.a, b: x.b, status: field('Status'), dynamic: field('Dynamic'), shaped: field('Shaped by'), understood: /^(none|none stated|not stated|n\/?a|nothing)\.?$/i.test(understood) ? '' : understood, count: x.count, at: Date.now() });
      }
    }
    if (!written.length) throw new Error('the memory keeper did not write a usable list of relationships');
    for (const w of written) old.set([w.a, w.b].map((n) => n.toLowerCase()).sort().join(' & '), w);
    chat.relMap = { at: Date.now(), list: [...old.values()] };
    return written;
  }
  async function runRelationships(id) {
    if (stateMode(await getChat(id, false))) { toast('Not needed any more: the story state keeps this up to date itself.'); return 'skipped'; }
    const chat = await getChat(id, true);
    return withBusy(id, 1, async () => {
      const t0 = Date.now();
      setStep(id, 'Writing the relationships…');
      try {
        const list = await writeRelationships(chat, true);
        logJob(chat, { kind: 'update', label: 'Wrote the relationships (' + list.length + ')', ok: true, ms: Date.now() - t0 });
        await saveChat(chat);
        toast('Relationships written. The pinned message updates in a few seconds.');
        return 'done';
      } catch (e) {
        if (!e.stopped) logJob(chat, { kind: 'update', label: 'Writing the relationships', ok: false, ms: Date.now() - t0, error: String(e.message || e).slice(0, 200) });
        await saveChat(chat);
        toast(e.stopped ? 'Stopped.' : 'Could not write the relationships: ' + (e.message || e), !e.stopped);
        return e.stopped ? 'stopped' : 'failed';
      }
    });
  }

  // The check-up: the keeper compares what is still listed as open (goals,
  // promises, where people are, who knows each secret) with the story now, and
  // says what is done, out of date or now known. Story Manager adds those as
  // facts; nothing is deleted (the full entries keep the history).
  const RECONCILE_EVERY = 10;
  // A step may cite a reply from shortly before its goal was written down (the keeper often records a goal a few replies late).
  const EVIDENCE_GAP = 3;
  const GOALS_PER_CHECK = 25;
  // A check-up "done" or "cancelled" for a goal must show its evidence: a quote that really is in
  // the summary of the reply it cites, and that names the other people the goal is about (a
  // completion involves them). Returns why it is refused, or ''.
  // First names (and aliases) of the story's characters, lower-case.
  function knownPeople(chat) {
    const out = new Set();
    for (const c of (chat.setupCast && chat.setupCast.cast) || []) for (const w of castWords(c.name)) out.add(w);
    for (const e of chat.entries || []) {
      if ((e.kind || 'character') !== 'character') continue;
      for (const n of [e.name].concat(e.aliases || [])) for (const w of String(n || '').split(/\s+/)) if (w.length > 1) out.add(w.toLowerCase().replace(/['’]s$/, ''));
    }
    return out;
  }
  function closureProblem(chat, r, line) {
    const nm = commitName(r.v);
    const c = nm && (chat.commitReg || []).find((x) => secretKeyOf(x.id) === secretKeyOf(nm) || (x.names || []).includes(secretKeyOf(nm)));
    if (!c) return '';
    const q = (String(line).match(/quote:\s*["“]([^"”]{8,})["”]/i) || [])[1];
    if (!q) return 'no quote from the reply as evidence';
    const n = evidenceReply(line);
    const e = chat.log[n - 1];
    if (!e || !normValue(e.text).includes(normValue(q))) return 'the quote is not in that reply';
    const owner = String(c.who || c.owner || '').toLowerCase();
    const said = (q + ' ' + commitText(r.v)).toLowerCase(); // (not the [name], which may mention them)
    // The other people the goal is about: only known characters (not places or things), and
    // they may be named anywhere in the cited reply, not only in the short quote.
    // A capitalised word with no entry counts as a person unless it reads like a place or thing
    // ("from the Hongdae market", "Bay 3", "at Lotte").
    const people = knownPeople(chat);
    const things = new Set((chat.entries || []).filter((x) => (x.kind || 'character') !== 'character').flatMap((x) => String(x.name || '').toLowerCase().split(/\s+/)));
    const looksLikePlace = (w) => new RegExp('\\b(the|at|in|from|on|near|inside)\\s+' + w + '\\b|\\b' + w + '\\s+(\\d|street|market|station|building|hall|park|bay|district|cafe|café|bar|restaurant|hotel|mall|tower|university)', 'i').test(c.text);
    const PLACE_WORD = /^(street|market|station|building|hall|park|bay|district|cafe|café|bar|restaurant|hotel|mall|tower|university|square|garden|gardens|bridge|river|lake|mountain|temple|palace|castle|village|city|town)$/i;
    const isPerson = (w) => people.has(w.toLowerCase()) || (!things.has(w.toLowerCase()) && !PLACE_WORD.test(w) && !looksLikePlace(w));
    const others = (String(c.text).match(/\b[A-Z][\p{L}'’-]{2,}\b/gu) || []).map((w) => w.replace(/['’]s$/, '')).filter((w, i, a) => a.indexOf(w) === i && w.toLowerCase() !== owner && !/^(I|The|A|An|He|She|They|His|Her|Their|Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday)$/.test(w) && isPerson(w));
    const replyText = (said + ' ' + String(e.text || '')).toLowerCase();
    const missing = others.find((w) => !replyText.includes(w.toLowerCase()));
    if (missing) return 'the evidence does not mention ' + missing + ', whom the goal is about';
    // …and it must be about the same thing: at least one of the goal's own words (not a name).
    const stem = (w) => w.slice(0, 4);
    const goalWords = new Set([...sigWords(c.text)].filter((w) => !others.some((o) => o.toLowerCase() === w) && w !== owner).map(stem));
    const evWords = new Set([...sigWords(said)].map(stem));
    if (goalWords.size && ![...goalWords].some((w) => evWords.has(w))) return 'the evidence is not about this goal';
    return '';
  }
  // The reply a check-up line cites: "(reply 12)", or the newest of "(reply 51, 265)" / "(replies 3 and 9)".
  const evidenceReply = (line) => { const m = String(line).match(/\(repl(?:y|ies)\s+([\d\s,and&–-]+)\)/i); if (!m) return NaN; const ns = (m[1].match(/\d+/g) || []).map(Number); return ns.length ? Math.max(...ns) : NaN; };
  async function reconcileFacts(chat, options) {
    const opts = options || {};
    const runId = 'c' + Date.now().toString(36);
    const at = chat.log.length;
    const recs = allRecords(chat);
    const open = [];
    for (const e of chat.entries.filter((x) => (x.kind || 'character') === 'character')) {
      const lines = (e.pinText || e.text).split('\n').filter((l) => /^- (Goal|Promise)( \[[^\]]*\])?( \([^)]*\))?:|^- (Lives \/ based|Role):/.test(l));
      if (lines.length) open.push(e.name + '\n' + lines.map((l) => '  ' + l).join('\n'));
    }
    const secrets = (chat.__secrets || buildSecrets(chat)).map((x) => '[' + x.name + '] ' + x.text + ' — knows: ' + (x.everyone ? 'everyone' : x.knows.map((k) => k.who).join(', ') || 'nobody listed'));
    if (!open.length && !secrets.length) return 0;
    const recent = chat.log.slice(-8).map((e, i) => '[reply ' + (at - Math.min(8, at) + i + 1) + '] ' + e.text).join('\n\n');
    // Older evidence: the replies where each secret and open goal or promise was
    // recorded (so a confession far back can still be seen), and the chapters.
    const shownIds = new Set(chat.entries.flatMap((e) => e.recordIds || []));
    const wantAt = [...new Set(recs.filter((r) => r.at !== Infinity && !r.recon && r.at <= at - 8 && (/^(secret|knows|notknows)$/.test(r.k) || (/^(goal|promise)$/.test(r.k) && shownIds.has(r.id)))).map((r) => r.at))].sort((a, b) => a - b);
    let older = '';
    for (const n of wantAt) { const e = chat.log[n - 1]; if (!e) continue; const t = '[reply ' + n + '] ' + e.text + '\n\n'; if (older.length + t.length > 40000) break; older += t; }
    const chapters = (chat.chapters || []).map((c, i) => 'Chapter ' + (i + 1) + ': ' + cleanChapterText(c.short || c.text)).join('\n').slice(-20000);
    const user = 'THE STORY NOW:\n<<<\n' + (chat.memory.trim() || '(empty)') + '\n>>>\n\nTHE STORY SO FAR (chapters):\n<<<\n' + chapters + '\n>>>\n\n' +
      (older ? 'OLDER REPLIES WHERE THE OPEN ITEMS AND SECRETS WERE RECORDED (summaries):\n<<<\n' + older + '\n>>>\n\n' : '') +
      'THE LATEST REPLIES (summaries):\n<<<\n' + recent.slice(-30000) + '\n>>>\n\n' +
      'STILL LISTED AS OPEN:\n<<<\n' + open.join('\n').slice(-30000) + '\n>>>\n\nSECRETS AND WHO KNOWS THEM:\n<<<\n' + secrets.join('\n').slice(-15000) + '\n>>>\n\n' +
      'JOB: CHECK-UP. Using only what the texts above show, list ONLY real changes, one per line, each ending with the reply that shows it as "(reply N)":\n' +
      '- "- Person | progress | [its short name] what step was taken (reply N)" when it was scheduled, confirmed, agreed, promised again or partly done — these are never "done".\n' +
      '- "- Person | done | [its short name as listed] what happened (reply N) quote: \"words copied exactly from that reply\'s summary\"" only when the thing itself happened or was kept, dropped or replaced. Not when planning for it moved on, it is underway or still ahead (a party in 20 days is not done because its plan is locked), and never because it is not mentioned. Also, for a plan set for a day or time the story has clearly passed (a lunch "tomorrow at 1 PM" when the story is days later) that never happened: "- Person | postponed | [its short name] the day passed and it never happened (reply N)" with the reply that shows the later day; "- Person | cancelled | [its short name] why (reply N)" only when the story shows it was dropped.\n' +
      '- "- Person | location | their new home or base (reply N)" only when they moved house; never where they are at the moment (that is the scene). "- Person | role | new role (reply N)" only when their job or role changed.\n' +
      '- "- Person | knows | [exact listed secret name] how they learned it (reply N)" only for a person NOT already listed as knowing it, who clearly learned it (told, confessed to, overheard, said in the group chat; "Everyone" when everyone knows).\n' +
      '- "- [secret name] = [other secret name]" when two listed secrets are the same secret (use the listed names exactly).\n' +
      '- "- [goal name] = [other goal name]" when two goals or promises listed for the SAME person are one and the same commitment. Never for two that differ in when, where or with whom (a visit on Monday and a visit on Friday are two).\n' +
      'Never write lines that change nothing (no "already knows", "still open", "no change"). Never guess or invent. Write "none" if nothing changed. Output only those lines.';
    const keyOfName = (n) => normValue(n).split(' ').filter((w) => w && !STOP_WORDS.has(w) && !/^(on|of|to|a|an|in|at|by|is|my|me)$/.test(w)).sort().join(' ');
    const out1 = cleanOutput(await callLLM(updateSystem(), user));
    // The secrets on their own (one focused question works better): for each,
    // the reply where it was recorded; who knows it, and which are the same.
    let out2 = '';
    const secs = chat.__secrets || buildSecrets(chat);
    if (secs.length) {
      const firstAt = (x) => { const r = recs.find((y) => y.k === 'secret' && !y.recon && y.at !== Infinity && (y.v.match(/\[([^\]]+)\]/) || [])[1] && keyOfName((y.v.match(/\[([^\]]+)\]/) || [])[1]) === keyOfName(x.name)); return r ? r.at : 0; };
      let ev = '';
      const lines = secs.map((x) => {
        const n = firstAt(x);
        const e = n ? chat.log[n - 1] : null;
        if (e && ev.length < 45000) ev += '[reply ' + n + '] ' + e.text + '\n\n';
        return '[' + x.name + '] ' + (x.owners && x.owners.length ? x.owners.join(' and ') + '\'s secret: ' : '') + x.text + ' — recorded in reply ' + (n || '?') + ' — listed as knowing: ' + (x.everyone ? 'everyone' : x.knows.map((k) => k.who).join(', ') || 'nobody');
      });
      const user2 = 'SECRETS:\n<<<\n' + lines.join('\n') + '\n>>>\n\nTHE REPLIES WHERE THEY WERE RECORDED (summaries):\n<<<\n' + ev + '\n>>>\n\nTHE LATEST REPLIES (summaries):\n<<<\n' + recent.slice(-20000) + '\n>>>\n\n' +
        'JOB: SECRETS CHECK. For each secret, who really knows it? Think of the person it was confided to, revealed to, or who was part of it (e.g. a secret someone showed or confessed to another character: that character knows it).\n' +
        '- "- Person | knows | [exact secret name] how they know (reply N)" for each person who knows a secret but is not listed as knowing it.\n' +
        '- "- [secret name] = [other secret name]" for two listed secrets that are the same secret (the same fact about the same person, worded differently, or one is a later step of the other, e.g. wanting something and then saying yes to it). Check every secret of the same person against each other.\n' +
        'Only what the texts show; never guess. Write "none" if nothing is missing. Output only those lines.';
      out2 = cleanOutput(await callLLM(updateSystem(), user2));
    }
    let levelsAnswer = '';
    // Levels for goals written without one (older summaries): one request, up to 100 at a time.
    // (Goals labelled before "arrangement" existed are asked about once more.)
    const levelless = commitState(chat).reg.filter((c) => !c.levelFromRecord && (!(chat.commitTier || {})[c.id] || !chat.commitTierV2) && c.state !== 'done' && c.state !== 'cancelled').slice(0, 100);
    if (levelless.length) {
      const userL = 'GOALS, PROMISES AND UPCOMING EVENTS:\n' + levelless.map((c) => '[' + c.id + '] ' + (c.who || c.owner) + ': ' + c.text).join('\n') + '\n\n' +
        'JOB: LEVELS. For each, how much it matters for the story: major (matters for the whole story: a life goal, a quest, a vow, a mystery), minor (matters for a while: a date, a plan for the coming days), routine (over within a scene: fetch a drink, go to class now), or arrangement (not something to do but a standing agreement, rule or signal between people, e.g. a code word, a house rule), or none (not a commitment at all: a joke, a passing remark, a wish, or something already done when it was said). One line each: "[id] major" / "[id] minor" / "[id] routine" / "[id] arrangement" / "[id] none". When unsure, minor.';
      const outL = cleanOutput(await callLLM(updateSystem(), userL));
      levelsAnswer = outL;
      const tiers = Object.assign({}, chat.commitTier);
      for (const l of outL.split('\n')) { const m = l.match(/\[([^\]]+)\]\s*[:\-–]?\s*(major|minor|routine|arrangement|none)\b/i); if (m && levelless.some((c) => c.id === m[1].trim())) tiers[m[1].trim()] = m[2].toLowerCase(); }
      chat.commitTier = tiers;
      if (!commitState(chat).reg.some((c) => !c.levelFromRecord && !tiers[c.id] && c.state !== 'done' && c.state !== 'cancelled')) chat.commitTierV2 = true;
    }
    // The goals check (third request): the oldest open goals, promises and upcoming events not
    // checked lately, each with the later summaries that mention its person and its words, asked
    // one by one: done, cancelled, postponed, progress or still open — with the reply that shows it.
    let out3 = '';
    const reg = commitState(chat).reg.filter((c) => c.state !== 'done' && c.state !== 'cancelled' && (c.at || 0) <= at - 3);
    const checked = chat.commitChecked || {};
    const rank = (c) => (c.stale ? 3 : c.level === 'major' ? 0 : c.level === 'minor' ? 1 : 2);
    // Automatic check-ups look at GOALS_PER_CHECK goals; one asked for by hand looks at all of them, in batches.
    const dueAll = reg.filter((c) => c.level !== 'none' && (opts.allGoals || !checked[c.id] || checked[c.id] <= at - 30)).sort((a, b) => rank(a) - rank(b) || (a.at || 0) - (b.at || 0));
    const batchesG = [];
    for (let i = 0; i < dueAll.length && (opts.allGoals || i < GOALS_PER_CHECK); i += GOALS_PER_CHECK) batchesG.push(dueAll.slice(i, i + GOALS_PER_CHECK));
    chat.commitChecked = Object.assign({}, checked);
    for (const due of batchesG) {
      checkStop();
      let ev = '';
      const used = new Set();
      const blocks = due.map((c) => {
        const w = sigWords(c.text);
        const later = chat.log.map((e, i) => ({ e, n: i + 1 })).filter((x) => x.n > (c.at || 0) && String(x.e.text).toLowerCase().includes(String(c.who || c.owner).toLowerCase()))
          .map((x) => { let m = 0; const o = sigWords(x.e.text); for (const a of w) if (o.has(a)) m++; return Object.assign(x, { score: m }); })
          .filter((x) => x.score >= 2).sort((a, b) => b.score - a.score).slice(0, 3);
        for (const x of later) if (!used.has(x.n) && ev.length < 40000) { used.add(x.n); ev += '[reply ' + x.n + '] ' + x.e.text + '\n\n'; }
        return '[' + c.id + '] ' + (c.who || c.owner) + ' — ' + (c.kind === 'scheduled' ? 'upcoming: ' : c.kind === 'promise' ? 'promise: ' : 'goal: ') + c.text + ' (since reply ' + (c.at || '?') + ')' +
          (later.length ? ' — see replies ' + later.map((x) => x.n).join(', ') : ' — not mentioned again');
      });
      const user3 = 'OPEN GOALS, PROMISES AND UPCOMING EVENTS:\n<<<\n' + blocks.join('\n') + '\n>>>\n\nLATER REPLIES (summaries):\n<<<\n' + ev + '\n>>>\n\n' +
        'JOB: GOALS CHECK. For each listed one, using only the replies above, write one line if something changed:\n' +
        '- "- Person | done | [exact id] what happened (reply N) quote: \"words copied exactly from that reply\"" only when the reply shows it actually happened or was kept.\n' +
        '- "- Person | cancelled | [exact id] why (reply N) quote: \"words copied exactly from that reply\"" when it was dropped or broken; "- Person | postponed | [exact id] to when (reply N)"; "- Person | progress | [exact id] the step (reply N)".\n' +
        '- "- [id] = [other id]" when two listed ones of the SAME person are one and the same commitment.\n' +
        'Talking about it, planning it, agreeing to it or being reminded of it is not done. But when the reply shows it FINISHED (carried out, paid, delivered, attended, kept), write done — never progress. Nothing for ones that are still open. Never guess. Output only those lines, or "none".';
      out3 += (out3 ? '\n' : '') + cleanOutput(await callLLM(updateSystem(), user3));
      for (const c of due) chat.commitChecked[c.id] = at;
    }
    const out = out1 + (out2 ? '\n' + out2 : '') + (out3 ? '\n' + out3 : '');
    const got = [];
    const alias = Object.assign({}, chat.secretAlias || {});
    // A report of what the keeper said and what was done with it (Diagnostics).
    const applied = [], skipped = [];
    const have = new Set((chat.reconRecords || []).map((r) => [r.s, r.k, normValue(r.v)].join('|').toLowerCase()));
    for (const l of out.split('\n')) {
      const line = l.trim();
      if (!line || /^none\.?$/i.test(line)) continue;
      const same = line.match(/\[([^\]]{1,60})\]\s*=\s*\[([^\]]{1,60})\]/);
      // Two listed goals that are one: merged by id (never across people).
      const goalIds = new Set((chat.commitReg || []).map((c) => c.id));
      if (same && goalIds.has(same[1].trim()) && goalIds.has(same[2].trim())) {
        const ga = chat.commitReg.find((c) => c.id === same[1].trim()), gb = chat.commitReg.find((c) => c.id === same[2].trim());
        if (ga.owner !== gb.owner) skipped.push([line, 'goals of different people']);
        else if ((chat.commitAlias || {})[gb.id] === ga.id) skipped.push([line, 'already merged']);
        else { chat.commitAlias = Object.assign({}, chat.commitAlias, { [gb.id]: ga.id }); applied.push(line); }
        continue;
      }
      if (same) {
        if (keyOfName(same[1]) === keyOfName(same[2])) skipped.push([line, 'already the same name']);
        else if (alias[keyOfName(same[2])] === same[1].trim()) skipped.push([line, 'already merged']);
        else if ((() => { const own = (n) => ((chat.__secrets || []).find((x) => keyOfName(x.name) === keyOfName(n)) || {}).owners || []; const o1 = own(same[1]).map((w) => w.toLowerCase()), o2 = own(same[2]).map((w) => w.toLowerCase()); return o1.length && o2.length && !o1.some((w) => o2.includes(w)); })()) skipped.push([line, 'secrets of different people']);
        else { alias[keyOfName(same[2])] = same[1].trim(); applied.push(line); }
        continue;
      }
      const recs = parseRecords(line);
      if (!recs.length) { skipped.push([line, 'not a fact line']); continue; }
      for (const r of recs) {
        const key = [r.s, r.k, normValue(r.v)].join('|').toLowerCase();
        const sec = r.k === 'knows' ? (chat.__secrets || []).find((x) => { const m = r.v.match(/\[([^\]]+)\]/); return m && keyOfName(x.name) === keyOfName(alias[keyOfName(m[1])] || m[1]); }) : null;
        if (!/^(done|cancelled|postponed|progress|role|location|knows)$/.test(r.k)) skipped.push([line, 'kind "' + (r.label || r.k) + '" is not a check-up correction']);
        else if (!(evidenceReply(line) <= at)) skipped.push([line, 'no reply given as evidence']);
        else if (r.k === 'done' && NOT_DONE_RE.test(r.v)) skipped.push([line, 'says it is not done']);
        else if (r.k === 'done' && isIntent(commitText(r.v))) skipped.push([line, 'a plan, not something done']);
        else if (r.k === 'knows' && NO_NEWS_RE.test(r.v)) skipped.push([line, 'nothing new']);
        else if (r.k === 'knows' && !sec) skipped.push([line, 'no such secret']);
        else if (r.k === 'knows' && (sec.everyone || sec.knows.some((k) => k.who.toLowerCase() === r.s.toLowerCase()))) skipped.push([line, 'already listed as knowing']);
        else if ((r.k === 'location' || r.k === 'role') && NOT_HOME_RE.test(r.v)) skipped.push([line, 'where they are now, not a home or role']);
        else if (/^(done|cancelled)$/.test(r.k) && closureProblem(chat, r, line)) skipped.push([line, closureProblem(chat, r, line)]);
        else if (/^(done|cancelled|postponed|progress)$/.test(r.k) && (() => { const nm = commitName(r.v); const c = nm && (chat.commitReg || []).find((x) => secretKeyOf(x.id) === secretKeyOf(nm) || (x.names || []).includes(secretKeyOf(nm))); const n = evidenceReply(line); return c && c.at && (r.k === 'progress' ? n < c.at - EVIDENCE_GAP : n <= c.at); })()) skipped.push([line, 'the evidence is from before the goal existed']);
        else if (have.has(key)) skipped.push([line, 'already applied before']);
        else { have.add(key); got.push(Object.assign(r, { at, run: runId })); applied.push(line); }
      }
    }
    chat.reconReport = { at: Date.now(), open: open.length, secrets: secrets.length, answer: out.slice(0, 6000), applied, skipped, levels: levelsAnswer.slice(0, 4000) };
    chat.reconRecords = (chat.reconRecords || []).concat(got);
    chat.lastReconRun = runId;
    chat.secretAlias = alias;
    chat.reconAt = at;
    return got.length;
  }
  // Step B: "Sort unsorted facts". Only when the user asks. Small batches (at most
  // SORT_BATCH facts and SORT_CHARS characters of input, each source summary
  // once); after every batch the decisions are saved, so a stopped run goes on
  // where it stopped. Facts already decided are skipped; "unsure" ones get one
  // more try.
  const SORT_BATCH = 40;
  const SORT_CHARS = 14000;
  function sortCandidates(chat) {
    const all = chat.sortings || {};
    return factQuality(chat).filter((x) => /^(no-secret|unresolved|unclassified|intent-not-done|unmatched-done|suspect-state)$/.test(x.status) &&
      !x.r.manual && !x.r.recon && x.r.at !== Infinity && !x.r.keptAsIs &&
      (() => { const d = all[sortKey(String(x.r.id).split('#')[0], x.r)]; // (Decisions made under older rules — no "rule" mark — that were unsure or failed get one try under the current ones.)
      return !d || !decisionValid(d) || (d.decision === 'unsure' && (d.tries || 1) < 2) || (!d.rule && (d.decision === 'unsure' || d.decision === 'failed')); })());
  }
  async function sortFacts(chat, job) {
    const todo = sortCandidates(chat);
    if (!todo.length) return { sorted: 0, batches: 0 };
    const keys = new Set();
    for (const r of allRecords(chat)) if (r.k === 'secret') { const m = String(r.v).match(/^\s*\[([^\]]+)\]/); if (m) keys.add(secretKeyOf(m[1])); }
    const secretNames = [...new Set(allRecords(chat).filter((r) => r.k === 'secret').map((r) => (String(r.v).match(/^\s*\[([^\]]+)\]/) || [])[1]).filter(Boolean))];
    const goals = commitState(chat).reg;
    // Batches: facts of the same reply together; each summary once.
    const byReply = new Map();
    for (const x of todo) { const rep = String(x.r.id).split('#')[0]; if (!byReply.has(rep)) byReply.set(rep, []); byReply.get(rep).push(x); }
    const batches = [];
    let cur = { facts: [], chars: 0 };
    for (const [rep, facts] of byReply) {
      const e = chat.log.find((l) => l.id === rep);
      const size = (e ? e.text.length : 0) + facts.reduce((n, x) => n + String(x.r.v).length + 40, 0);
      if (cur.facts.length && (cur.facts.length + facts.length > SORT_BATCH || cur.chars + size > SORT_CHARS)) { batches.push(cur); cur = { facts: [], chars: 0 }; }
      cur.facts.push(...facts.slice(0, SORT_BATCH));
      cur.chars += size;
    }
    if (cur.facts.length) batches.push(cur);
    let sorted = 0;
    const batchId = 'b' + Date.now().toString(36);
    for (let bi = 0; bi < batches.length; bi++) {
      checkStop();
      const b = batches[bi];
      const replies = [...new Set(b.facts.map((x) => String(x.r.id).split('#')[0]))];
      const src = new Map(replies.map((rep, i) => [rep, { tag: 'S' + (i + 1), text: (chat.log.find((l) => l.id === rep) || {}).text || '' }]));
      const people = new Set(b.facts.map((x) => String(x.r.s).trim().toLowerCase()));
      const goalLines = goals.filter((g) => people.has(g.owner) && g.state !== 'done' && g.state !== 'cancelled').map((g) => (g.who || g.owner) + ': [' + g.id + '] ' + g.text);
      const user = 'SOURCE SUMMARIES:\n<<<\n' + [...src.values()].map((x) => '[' + x.tag + '] ' + x.text).join('\n\n') + '\n>>>\n\n' +
        (secretNames.length ? 'SECRETS (by name): ' + secretNames.map((n) => '[' + n + ']').join(', ') + '\n\n' : '') +
        (goalLines.length ? 'OPEN GOALS AND PROMISES:\n' + goalLines.join('\n') + '\n\n' : '') +
        'FACTS TO SORT (each was filed under a kind that does not fit):\n' + b.facts.map((x, i) => 'F' + (i + 1) + ' (' + src.get(String(x.r.id).split('#')[0]).tag + ') ' + x.r.s + ' | ' + (x.r.label || x.r.k) + (x.r.t ? ': ' + x.r.t : '') + ' | ' + x.r.v).join('\n') + '\n\n' +
        'JOB: SORT FACTS. For each fact F#, choose its right kind using only its source summary. Do not add anything the summary does not say; keep the fact\'s meaning and wording close; never turn one action into a lasting trait. One line per fact:\n' +
        'F# | kind | the fact | quote: "words copied exactly from its source summary"\n' +
        'Kinds: moment major / moment minor / moment routine (something that happened) · learned (non-secret knowledge) · knows ([secret name] from SECRETS) · stands: Other Person (how things are between them now — never a scene) · progress ([goal] a step towards it) · done ([goal] it actually happened) · want (a wish or interest) · personality (a lasting trait, shown more than once) · keep (the original kind was right) · drop (not worth keeping) · unsure.\n' +
        'A quote is required for personality, stands and done. When in doubt, write unsure.';
      const out = cleanOutput(await job('sort', 'Sorting facts, batch ' + (bi + 1) + ' of ' + batches.length, () => callLLM(updateSystem(), user)));
      const seen = new Set();
      const answers = new Map();
      for (const l of out.split('\n')) {
        const m = l.match(/^\s*[-*•]?\s*F(\d+)\s*\|\s*([^|]+?)\s*\|\s*(.+?)(?:\s*\|\s*quote:\s*["“]?(.+?)["”]?\s*)?$/i);
        if (!m) continue;
        const n = Number(m[1]);
        if (seen.has(n)) { answers.set(n, null); continue; } // the same fact twice: not used
        seen.add(n);
        answers.set(n, { kind: m[2], value: m[3], quote: m[4] || '' });
      }
      const ctx = { secretKeys: keys, goals };
      chat.sortings = Object.assign({}, chat.sortings);
      b.facts.forEach((x, i) => {
        const rep = String(x.r.id).split('#')[0];
        const key = sortKey(rep, x.r);
        const a = answers.get(i + 1);
        const prev = chat.sortings[key];
        const res = !a ? { decision: 'unsure', why: a === null ? 'answered twice' : 'no answer' } : judgeSorting(x, a, src.get(rep).text, ctx);
        chat.sortings[key] = { key, reply: rep, s: String(x.r.s).trim().toLowerCase(), k: x.r.k, v: x.r.v, status: x.status, to: res.to || null, decision: res.decision, why: res.why, batch: batchId + '-' + (bi + 1), at: Date.now(), tries: (prev && prev.tries || 0) + 1, answer: a ? (a.kind + ' | ' + a.value + (a.quote ? ' | quote: "' + a.quote + '"' : '')).slice(0, 600) : '', rule: 2 };
        if (res.decision === 'sorted') sorted++;
      });
      await saveChat(chat);
    }
    return { sorted, batches: batches.length };
  }
  // Undo: one fact, one batch, or all. The originals were never changed.
  function undoSortings(chat, which) {
    const all = Object.assign({}, chat.sortings || {});
    for (const [k, d] of Object.entries(all)) if (which.all || (which.key && k === which.key) || (which.batch && String(d.batch).startsWith(which.batch))) delete all[k];
    chat.sortings = all;
  }
  function sortingCounts(chat) {
    const c = { sorted: 0, dropped: 0, kept: 0, unsure: 0, failed: 0 };
    for (const d of Object.values(chat.sortings || {})) c[d.decision] = (c[d.decision] || 0) + 1;
    return c;
  }
  async function runSortFacts(id) {
    if (stateMode(await getChat(id, false))) { toast('Not needed any more: the story state keeps this up to date itself.'); return 'skipped'; }
    const chat = await getChat(id, true);
    return withBusy(id, 1, async () => {
      const t0 = Date.now();
      const job = async (kind, label, fn) => { setStep(id, label + '…'); const t = Date.now(); try { const r = await fn(); logJob(chat, { kind, label, ok: true, ms: Date.now() - t }); return r; } catch (e) { if (!e.stopped) logJob(chat, { kind, label, ok: false, ms: Date.now() - t, error: String(e.message || e).slice(0, 200) }); throw e; } };
      try {
        const r = await sortFacts(chat, job);
        logJob(chat, { kind: 'sort', label: 'Sorted ' + r.sorted + ' facts in ' + r.batches + ' batches', ok: true, ms: Date.now() - t0 });
        await saveChat(chat);
        const c = sortingCounts(chat);
        toast('Sorted ' + r.sorted + ' facts. Dropped ' + c.dropped + ', unsure ' + c.unsure + ', failed checks ' + c.failed + '. Nothing was deleted.');
        return 'done';
      } catch (e) {
        await saveChat(chat);
        toast(e.stopped ? 'Stopped. Pressing the button again goes on where it stopped.' : 'Sorting stopped: ' + (e.message || e) + '. Pressing the button again goes on where it stopped.', !e.stopped);
        return e.stopped ? 'stopped' : 'failed';
      }
    });
  }

  // Keeper test (A/B): the same replies summarised with the current fact rules
  // (A) and the compact ones (B). Read-only: nothing in the story's memory,
  // sortings, goals or processing changes; the result is kept separately.
  // 10 early, 10 middle and 10 late replies, 3 per request, identical input
  // for both. Scores: right-kind share, how much each extracts (coverage of
  // the names in the story's own summary of each reply), serious errors.
  const KEEPER_TEST_EACH = 10;
  const keeperTestCache = {};
  async function keeperTest(chat, job, mode = 'rules') {
    const all = await fetchMessages(chat.id, { mode: 'full' });
    const replies = all.filter((m) => m.role === 'assistant' && m.id !== chat.greetingId && chat.log.some((e) => e.id === m.id));
    if (replies.length < 6) throw new Error('The story needs more replies for a keeper test.');
    const n = Math.min(KEEPER_TEST_EACH, Math.floor(replies.length / 3));
    const mid = Math.floor(replies.length / 2) - Math.floor(n / 2);
    const picks = [].concat(replies.slice(0, n), replies.slice(mid, mid + n), replies.slice(-n));
    const parts = { early: replies.slice(0, n), middle: replies.slice(mid, mid + n), late: replies.slice(-n) };
    const names = chat.entries.map((e) => e.name + (e.aliases && e.aliases.length ? ' (' + e.aliases.join(', ') + ')' : ''));
    const batches = [];
    for (const [part, list] of Object.entries(parts)) for (let i = 0; i < list.length; i += 3) batches.push({ part, replies: list.slice(i, i + 3) });
    const result = { at: Date.now(), story: chat.id.slice(0, 8), replies: picks.length, variants: {}, mode };
    // The context normal processing sends with each request: the current scene and the open goals.
    const scene = sectionOf(chat.memory, 'Current Scene').trim();
    const openCommits = (chat.commitReg || []).filter((c) => c.state !== 'done' && c.state !== 'cancelled').slice(-80).map((c) => (c.who || c.owner) + ': [' + c.id + '] ' + c.text);
    const context = (scene ? 'WHERE THE STORY STOOD BEFORE THESE MESSAGES:\n<<<\n' + scene + '\n>>>\n\n' : '') +
      (openCommits.length ? 'OPEN GOALS AND PROMISES (use these [short names] for their done / progress / postponed / cancelled):\n' + openCommits.join('\n') + '\n\n' : '');
    const variants = mode === 'context'
      ? [['A', RECORD_RULES, ''], ['A+context', RECORD_RULES, context]]
      : [['A', RECORD_RULES, ''], ['B', RECORD_RULES_COMPACT, '']];
    const keys = new Set();
    for (const r of allRecords(chat)) if (r.k === 'secret') { const m = String(r.v).match(/^\s*\[([^\]]+)\]/); if (m) keys.add(secretKeyOf(m[1])); }
    const commits = commitState(chat);
    for (const [variant, rules, extra] of variants) {
      const v = { facts: 0, byKind: {}, byStatus: {}, perPart: {}, outputChars: 0, answers: [], coverage: { names: 0, found: 0 } };
      for (let bi = 0; bi < batches.length; bi++) {
        checkStop();
        const b = batches[bi];
        const list = withPrompts(all, b.replies);
        const user = (names.length ? 'KNOWN NAMES: ' + names.join('; ') + '\n\n' : '') + extra +
          'MESSAGES (oldest first):\n<<<\n' + formatMessages(list, chat.title) + '\n>>>\n\nJOB: SUMMARISE. Write one summary and its FACTS records for each [R…] reply now.';
        const out = cleanOutput(await job('test', 'Keeper test ' + variant + ', ' + (bi + 1) + ' of ' + batches.length, () => callLLM(summarySystem(true, rules), user)));
        v.outputChars += out.length;
        const got = parseKeeperAnswer(/^\W*=+\s*LOG\s*=+/im.test(out) ? out : '=== LOG ===\n' + out, b.replies).entries;
        for (const rep of b.replies) {
          const g = got.find((x) => x.id === rep.id);
          const recs = (g && g.records) || [];
          const idx = chat.log.findIndex((e) => e.id === rep.id) + 1;
          const pp = v.perPart[b.part] = v.perPart[b.part] || { facts: 0, ok: 0, moments: 0, replies: 0, noMoment: 0 };
          pp.replies++;
          if (!recs.some((r) => r.k === 'moment')) pp.noMoment++;
          for (const r of recs) {
            const st = factStatus(Object.assign({ id: 'kt#0', at: idx }, r), keys, secretKeyOf, null);
            const status = r.k === 'done' && INTENT_RE.test(commitText(r.v)) ? 'intent-not-done' : st;
            v.facts++; pp.facts++;
            v.byKind[r.k] = (v.byKind[r.k] || 0) + 1;
            v.byStatus[status] = (v.byStatus[status] || 0) + 1;
            if (status === 'ok') pp.ok++;
            if (r.k === 'moment') pp.moments++;
          }
          // Coverage: the known names in the story's own summary of this reply that the facts mention.
          const own = (chat.log.find((e) => e.id === rep.id) || {}).text || '';
          const factText = recs.map((r) => r.s + ' ' + r.v + ' ' + (r.t || '')).join(' ').toLowerCase();
          for (const e of chat.entries) if ((e.kind || 'character') === 'character' && new RegExp('\\b' + e.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\b').test(own)) { v.coverage.names++; if (factText.includes(e.name.toLowerCase())) v.coverage.found++; }
          v.answers.push({ reply: idx, id: rep.id, part: b.part, summary: g ? g.text : '', facts: recs.map((r) => r.s + ' | ' + (r.label || r.k) + (r.t ? ': ' + r.t : '') + ' | ' + r.v) });
        }
      }
      result.variants[variant] = v;
    }
    void commits;
    result.replyTexts = picks.map((m) => ({ id: m.id, reply: chat.log.findIndex((e) => e.id === m.id) + 1, text: String(m.text || m.content || '').slice(0, 12000) }));
    await Store.set('keeperTest:' + chat.id, result);
    keeperTestCache[chat.id] = result;
    return result;
  }
  function keeperTestText(r) {
    if (!r) return '';
    const line = (k) => {
      const v = r.variants[k];
      const ok = v.byStatus.ok || 0;
      const serious = (v.byStatus['no-secret'] || 0) + (v.byStatus['intent-not-done'] || 0) + (v.byStatus.unclassified || 0);
      const parts = ['early', 'middle', 'late'].map((p) => { const x = v.perPart[p]; return x ? p + ' ' + Math.round(100 * x.ok / Math.max(1, x.facts)) + '% ok, ' + (x.moments / x.replies).toFixed(1) + ' moments/reply' : ''; }).filter(Boolean).join(' · ');
      return '  ' + k + ': ' + v.facts + ' facts (' + (v.facts / r.replies).toFixed(1) + ' per reply), right kind ' + Math.round(100 * ok / Math.max(1, v.facts)) + '%, serious errors ' + serious + ', names covered ' + v.coverage.found + '/' + v.coverage.names +
        ', ' + Math.round(v.outputChars / Math.max(1, v.facts)) + ' answer characters per fact\n     ' + parts + '\n     kinds: ' + Object.entries(v.byKind).sort((a, b) => b[1] - a[1]).map(([k2, n]) => k2 + ' ' + n).join(', ');
    };
    const names = Object.keys(r.variants);
    return 'Keeper test (' + new Date(r.at).toLocaleString() + ', ' + r.replies + ' replies, ' + (r.mode === 'context' ? 'A = current rules without context, A+context = with the scene and open goals normal processing sends' : 'A = current rules, B = compact rules') + '):\n' + names.map(line).join('\n') + '\n';
  }
  async function runKeeperTest(id, mode) {
    const chat = await getChat(id, true);
    return withBusy(id, 1, async () => {
      const job = async (kind, label, fn) => { setStep(id, label + '…'); const t = Date.now(); try { return await fn(); } catch (e) { if (!e.stopped) logJob(chat, { kind, label, ok: false, ms: Date.now() - t, error: String(e.message || e).slice(0, 200) }); throw e; } };
      try {
        const r = await keeperTest(chat, job, mode);
        logJob(chat, { kind: 'test', label: 'Keeper test (A/B) on ' + r.replies + ' replies', ok: true, ms: Date.now() - r.at });
        toast('Keeper test done. See Diagnostics, and use "Download keeper test" to send it.');
        return 'done';
      } catch (e) {
        toast(e.stopped ? 'Stopped.' : 'The keeper test failed: ' + (e.message || e), !e.stopped);
        return e.stopped ? 'stopped' : 'failed';
      }
    });
  }

  // Undo the last check-up: its corrections stop counting (they were only ever added, never
  // changed anything else). Older check-ups (before runs were marked) are found by their reply.
  // Check-ups, each with its corrections (older ones, made before runs were marked, by the reply they ran after).
  const checkupKey = (r) => r.run || 'at' + r.at;
  function checkupRuns(chat) {
    const runs = [];
    for (const r of chat.reconRecords || []) {
      const k = checkupKey(r);
      let x = runs.find((y) => y.key === k);
      if (!x) { x = { key: k, after: r.at, n: 0, sample: r.s + ' | ' + r.k + ' | ' + String(r.v).slice(0, 60) }; runs.push(x); }
      x.n++;
    }
    return runs;
  }
  function undoCheckup(chat, key) {
    const all = chat.reconRecords || [];
    chat.reconRecords = all.filter((r) => checkupKey(r) !== key);
    if (chat.lastReconRun === key) chat.lastReconRun = null;
    return all.length - chat.reconRecords.length;
  }

  async function runReconcile(id) {
    if (stateMode(await getChat(id, false))) { toast('Not needed any more: the story state keeps this up to date itself.'); return 'skipped'; }
    const chat = await getChat(id, true);
    return withBusy(id, 1, async () => {
      const t0 = Date.now();
      setStep(id, 'Checking what is out of date…');
      try {
        const n = await reconcileFacts(chat, { allGoals: true });
        logJob(chat, { kind: 'check', label: 'Check-up: ' + (n ? n + ' fact' + (n === 1 ? '' : 's') + ' brought up to date' : 'nothing out of date'), ok: true, ms: Date.now() - t0 });
        await saveChat(chat);
        toast(n ? 'Brought ' + n + ' out-of-date fact' + (n === 1 ? '' : 's') + ' up to date.' : 'Nothing was out of date.');
        return 'done';
      } catch (e) {
        if (!e.stopped) logJob(chat, { kind: 'check', label: 'Check-up', ok: false, ms: Date.now() - t0, error: String(e.message || e).slice(0, 200) });
        await saveChat(chat);
        toast(e.stopped ? 'Stopped.' : 'The check-up failed: ' + (e.message || e), !e.stopped);
        return e.stopped ? 'stopped' : 'failed';
      }
    });
  }

  async function runPortrait(id, name) {
    const chat = await getChat(id, true);
    return withBusy(id, 1, async () => {
      const job = async (kind, label, fn) => {
        const t0 = Date.now();
        setStep(id, label + '…');
        try { const r = await fn(); logJob(chat, { kind, label, ok: true, ms: Date.now() - t0 }); progress[id].done++; return r; }
        catch (e) { if (!e.stopped) logJob(chat, { kind, label, ok: false, ms: Date.now() - t0, error: String(e.message || e).slice(0, 200) }); throw e; }
      };
      try {
        await updatePortraits(chat, job, [name]);
        toast('Wrote who ' + name + ' is now.');
        return 'done';
      } catch (e) {
        await saveChat(chat);
        toast(e.stopped ? 'Stopped.' : 'Could not write the portrait: ' + (e.message || e), !e.stopped);
        return e.stopped ? 'stopped' : 'failed';
      }
    });
  }

  // In the facts format the AI only keeps the story sections (Current Scene,
  // Open Threads, World & Timeline); the entries are built from the records.
  function sceneSystem() {
    const all = updateSystem().split('\n');
    const start = all.findIndex((l) => /^STORY rules:/.test(l));
    const end = all.findIndex((l) => /^ENTRY rules:/.test(l));
    return all.slice(0, 1).concat([
      'You keep the STORY sections of a knowledge base up to date: the situation now. Characters, places and items are kept separately (do not write entries).',
      '',
    ], all.slice(start, end), [
      'Answer in exactly this format and nothing else:',
      '=== SECTION: Current Scene ===',
      '(complete section; repeat for each changed section)',
      '=== CAST ===',
      '(every named character in the STORY and NEW EVENTS, comma-separated)',
    ]).join('\n');
  }
  async function foldScene(chat, items) {
    const user = 'STORY:\n<<<\n' + (chat.memory.trim() || '(empty — this is the start)') + '\n>>>\n\n' +
      (chat.entries.length ? 'PEOPLE AND THINGS IN THE STORY: ' + chat.entries.map((e) => e.name).join(', ') + '\n\n' : '') +
      (chat.pinned.trim() ? 'FACTS THE USER PINNED (always true):\n<<<\n' + chat.pinned.trim() + '\n>>>\n\n' : '') +
      'NEW EVENTS (oldest first):\n<<<\n' + formatEvents(items) + '\n>>>\n\n' +
      'JOB: SCENE. Write the changed STORY sections and the CAST now. No entries.';
    const out = cleanOutput(await callLLM(sceneSystem(), user));
    checkStop();
    const parsed = parseKeeperAnswer(out, []);
    const sections = parsed.sections.filter((x) => !/^story so far$/i.test(x.title));
    if (!sections.length && !parsed.memory.trim() && !parsed.cast.length) throw new Error('Memory keeper gave an unusable answer: "' + out.slice(0, 120) + '"');
    const memory = sections.length ? applySections(chat.memory, sections) : (parsed.memory.trim() ? dedupeSections(dropJunk(removeSection(parsed.memory, 'Story So Far'))) : chat.memory);
    return { memory, updates: [], cast: parsed.cast };
  }

  // catchingUp: in the middle of a long catch-up (a rebuild): short chapters
  // wait for the end, so they do not hold up the summaries.
  async function foldAndChapter(chat, threshold, job, catchingUp) {
    while (stages(chat).unfolded && stages(chat).unfolded >= threshold) {
      const items = nextFold(chat);
      checkStop();
      if (factsMode(chat)) {
        // The facts format: the AI updates the story sections only.
        const r = await job('update', 'Updated the story from ' + replyRange(chat, items), () => foldScene(chat, items));
        chat.memory = r.memory;
        for (const e of items) e.folded = true;
      } else {
        const r = await job('update', 'Updated story & characters from ' + replyRange(chat, items), () => fold(chat, items));
        chat.memory = r.memory;
        const applied = applyUpdates(chat.entries, r.updates, chat.ignored);
        placeStates(chat, r.updates);
        if (applied.refused.length) toast('Kept the fuller version of: ' + applied.refused.join(', '));
        for (const e of items) e.folded = true;
      }
      chat.lastUpdate = Date.now();
      chat.lastError = '';
      await saveChat(chat);
      renderPanel();
      await writeChapters(chat, job, catchingUp);
    }
    await writeChapters(chat, job, catchingUp);
  }

  // "Check for missing facts": every summary's facts not checked yet, in
  // batches, against the entries and story.
  // Asks again for the FACTS lines of summaries that have none and are not
  // known to be "none" (skipped lines, and summaries from older versions).
  async function runMissingFacts(id) {
    const chat = await getChat(id, true);
    if (busy[id]) return 'skipped';
    const want = chat.log.filter((e) => !e.facts && e.nofacts !== 'none');
    if (!want.length) return 'nothing';
    busy[id] = true;
    keepAwake(true);
    stopRequested[id] = false;
    activeChatId = id;
    setStatus();
    progress[id] = { done: 0, total: 1, step: 'Reading the chat…' };
    renderPanel();
    let got = 0;
    let asked = 0;
    try {
      const msgs = await fetchMessages(id, { mode: 'full' });
      const byId = new Map(msgs.map((m) => [m.id, m]));
      const todo = want.filter((e) => byId.has(e.id));
      const per = Math.max(1, detail().perChunk);
      progress[id].total = Math.ceil(todo.length / per) || 1;
      for (let i = 0; i < todo.length; i += per) {
        checkStop();
        const batch = todo.slice(i, i + per);
        const label = 'Got the facts of ' + replyRange(chat, batch);
        setStep(id, label + '…');
        const t0 = Date.now();
        const again = await summarise(chat, withPrompts(msgs, batch.map((e) => byId.get(e.id))));
        const n = mergeFacts(batch, again);
        got += n;
        asked += batch.length;
        logJob(chat, { kind: 'check', label: label + ': ' + n + ' of ' + batch.length + ' had facts', ok: true, ms: Date.now() - t0 });
        progress[id].done++;
        await saveChat(chat);
        renderPanel();
      }
      toast('Asked again for ' + asked + ' facts lists: ' + got + ' had facts' + (asked - got ? ', ' + (asked - got) + ' had none' : '') +
        (got ? '. Tap "Check for missing facts" to add them to the characters & story.' : '.'));
      return 'done';
    } catch (e) {
      await saveChat(chat);
      if (e.stopped) { toast('Stopped. What was done is kept.'); return 'stopped'; }
      toast('Could not get the facts lists: ' + (e.message || e), true);
      return 'failed';
    } finally {
      busy[id] = false;
      if (!anyBusy()) keepAwake(false);
      stopRequested[id] = false;
      if (activeChatId === id) activeChatId = null;
      delete progress[id];
      setStatus();
      renderPanel(true);
    }
  }


  // Runs a user-started job on a chat: marks it busy (so updates wait),
  // keeps the screen on, shows progress, and always cleans up.
  async function withBusy(id, total, fn) {
    if (busy[id]) return 'skipped';
    busy[id] = true;
    keepAwake(true);
    stopRequested[id] = false;
    activeChatId = id;
    setStatus();
    progress[id] = { done: 0, total, step: 'Starting…' };
    renderPanel();
    try {
      return await fn();
    } finally {
      busy[id] = false;
      if (!anyBusy()) keepAwake(false);
      stopRequested[id] = false;
      if (activeChatId === id) activeChatId = null;
      delete progress[id];
      setStatus();
      renderPanel(true);
    }
  }

  // "Check summaries": each summary is compared with the actual reply. A wrong
  // one is replaced by a corrected summary; if its facts were already in the
  // story & characters, the correction step takes the wrong ones out and the
  // new ones are folded in; its chapter is marked for a check.
  const SUMMARY_CHECK_LATEST = 30;
  async function runCheckSummaries(id, all) {
    const chat = await getChat(id, true);
    if (busy[id]) return 'skipped';
    let msgs;
    try { msgs = await fetchMessages(id, { mode: 'full' }); } catch (e) { toast('Could not read the chat: ' + (e.message || e), true); return 'failed'; }
    const byId = new Map(msgs.map((m) => [m.id, m]));
    let todo = chat.log.filter((e) => !e.inherited && byId.has(e.id) && (all || !e.verified));
    if (!all) todo = todo.slice(-SUMMARY_CHECK_LATEST);
    if (!todo.length) return 'nothing';
    const per = Math.max(1, detail().perChunk);
    const batches = [];
    for (let i = 0; i < todo.length; i += per) batches.push(todo.slice(i, i + per));
    let fine = 0;
    const fixed = [];
    let factsAdded = 0;
    const status = await withBusy(id, batches.length, async () => {
      const before = snapshot(chat);
      try {
        for (const batch of batches) {
          checkStop();
          const label = 'Checked the summaries of ' + replyRange(chat, batch);
          setStep(id, label + '…');
          const t0 = Date.now();
          const replies = batch.map((e) => byId.get(e.id));
          const part = withPrompts(msgs, replies);
          const user = 'MESSAGES (oldest first):\n<<<\n' + formatMessages(part, chat.title) + '\n>>>\n\n' +
            'SUMMARIES TO CHECK:\n<<<\n' + batch.map((e, i) => '[R' + (i + 1) + '] ' + e.text + (e.facts ? '\nFACTS: ' + e.facts : '')).join('\n\n') + '\n>>>\n\n' +
            'JOB: VERIFY. Compare each summary [R…] with its reply in MESSAGES. Check: the events and their order, WHO said and did each thing, ' +
            'names, details that were left out, and anything the summary says that the reply does not. ' +
            'For a correct summary write "[R#] OK". For a wrong or incomplete one write "[R#]" followed by the corrected, complete summary, and on the next line ' +
            'FACTS: with its complete facts list. Answer in this format only, one line per correct summary.';
          const out = cleanOutput(await callLLM(summarySystem(factsMode(chat)), user));
          checkStop();
          const got = parseKeeperAnswer(/^\W*=+\s*LOG\s*=+/im.test(out) ? out : '=== LOG ===\n' + out, replies).entries;
          let n = 0;
          for (const e of batch) {
            const g = got.find((x) => x.id === e.id);
            e.verified = Date.now();
            if (!g || /^ok\b/i.test(g.text) || g.text.length < 40) { fine++; continue; }
            if (e.folded) markStale(chat, e);
            if (!e.facts && g.facts) factsAdded++;
            e.text = g.text;
            if (SM_VERSION) e.v = SM_VERSION;
            e.at = Date.now();
            if (g.facts) { e.facts = g.facts; delete e.nofacts; } else if (g.nofacts === 'none') e.nofacts = 'none';
            if (g.records) e.records = g.records; else delete e.records;
            delete e.checked;
            if (e.folded) e.folded = false;
            if (e.chapter != null && chat.chapters[e.chapter]) chat.chapters[e.chapter].needsCheck = true;
            fixed.push(chat.log.indexOf(e) + 1);
            n++;
          }
          logJob(chat, { kind: 'check', label: label + (n ? ': corrected ' + n : ': all correct'), ok: true, ms: Date.now() - t0 });
          progress[id].done++;
          await saveChat(chat);
          renderPanel();
        }
        if (JSON.stringify(before) !== JSON.stringify(snapshot(chat))) chat.history = [before].concat(chat.history).slice(0, 5);
        await saveChat(chat);
        return 'done';
      } catch (e) {
        await saveChat(chat);
        if (e.stopped) { toast('Stopped. What was checked is kept.'); return 'stopped'; }
        toast('Checking the summaries failed: ' + (e.message || e), true);
        return 'failed';
      }
    });
    if (status === 'done' || status === 'stopped') {
      const checked = fine + fixed.length;
      toast('Checked ' + checked + ' summaries: ' + fine + ' correct' + (fixed.length ? ', ' + fixed.length + ' corrected (repl' + (fixed.length === 1 ? 'y ' : 'ies ') + fixed.join(', ') + ')' : '') +
        (factsAdded ? ', ' + factsAdded + ' facts list' + (factsAdded === 1 ? '' : 's') + ' added' : '') + '.' +
        (fixed.length ? ' Updating the story & characters…' : ''));
      // The corrected summaries go into the story & characters (and what only
      // the wrong ones said comes out).
      if (fixed.length) await updateMemory(id, msgs, { force: true });
    }
    return status;
  }

  // "Check chapters": each chapter is compared with the summaries it was
  // written from, and graded; problems are listed, and a flagged chapter can
  // be rewritten from its summaries with the problems pointed out.
  const CHAPTERS_PER_CHECK = 3;
  function chapterFlagged(c) {
    return !!(c.check && (c.check.score < 8 || c.check.wrong || c.check.missing));
  }
  async function runCheckChapters(id, all) {
    const chat = await getChat(id, true);
    if (busy[id]) return 'skipped';
    const idxs = chat.chapters.map((c, i) => i).filter((i) => all || !chat.chapters[i].check || chat.chapters[i].needsCheck)
      .filter((i) => chat.log.some((e) => e.chapter === i));
    if (!idxs.length) return 'nothing';
    const batches = [];
    for (let i = 0; i < idxs.length; i += CHAPTERS_PER_CHECK) batches.push(idxs.slice(i, i + CHAPTERS_PER_CHECK));
    return withBusy(id, batches.length, async () => {
      try {
        for (const batch of batches) {
          checkStop();
          const label = 'Checked chapter' + (batch.length === 1 ? ' ' + (batch[0] + 1) : 's ' + (batch[0] + 1) + '–' + (batch[batch.length - 1] + 1));
          setStep(id, label + '…');
          const t0 = Date.now();
          const user = batch.map((i) => '=== CHAPTER ' + (i + 1) + ': ' + chat.chapters[i].title + ' ===\n' + chat.chapters[i].text +
            '\n\nWHAT HAPPENED (the summaries this chapter was written from, oldest first):\n<<<\n' + formatEvents(chat.log.filter((e) => e.chapter === i)) + '\n>>>').join('\n\n') +
            '\n\nJOB: GRADE. For each chapter, compare it with WHAT HAPPENED. Answer for each, in this format only:\n' +
            '=== CHAPTER n ===\nSCORE: (0–10: how accurate and complete it is)\nWRONG: (events, people, who said or did what, or order that differ from what happened; or none)\n' +
            'MISSING: (important events, reveals, promises or changes left out; or none)\nPADDING: (repeated phrases, recurring metaphors or filler; or none)';
          const out = cleanOutput(await callLLM(chapterSystem(), user));
          checkStop();
          const parts = out.split(/^[^\S\n]*[*#_]*[^\S\n]*=+[^\S\n]*CHAPTER[^\S\n]*(\d+)[^\n]*$/im);
          const field = (t, k) => { const m = t.match(new RegExp('^\\W*' + k + '\\W*:\\s*([\\s\\S]*?)(?=^\\W*(SCORE|WRONG|MISSING|PADDING)\\W*:|$(?![\\s\\S]))', 'im')); const v = m ? m[1].trim() : ''; return /^(none|n\/?a|nothing|-)\.?$/i.test(v) ? '' : v; };
          const flagged = [];
          for (let k = 1; k < parts.length; k += 2) {
            const i = Number(parts[k]) - 1;
            if (!batch.includes(i)) continue;
            const t = parts[k + 1] || '';
            const score = Number((t.match(/SCORE\W*:\s*(\d+(?:\.\d+)?)/i) || [])[1]);
            if (!(score >= 0)) continue;
            const c = chat.chapters[i];
            c.check = { score: Math.min(10, score), wrong: field(t, 'WRONG'), missing: field(t, 'MISSING'), padding: field(t, 'PADDING'), at: Date.now() };
            delete c.needsCheck;
            if (chapterFlagged(c)) flagged.push(i + 1);
          }
          logJob(chat, { kind: 'check', label: label + (flagged.length ? ': chapter' + (flagged.length === 1 ? ' ' : 's ') + flagged.join(', ') + ' need' + (flagged.length === 1 ? 's' : '') + ' work' : ': all good'), ok: true, ms: Date.now() - t0 });
          progress[id].done++;
          await saveChat(chat);
          renderPanel();
        }
        const checked = chat.chapters.filter((c) => c.check);
        const bad = chat.chapters.map((c, i) => (chapterFlagged(c) ? i + 1 : 0)).filter(Boolean);
        toast('Checked ' + idxs.length + ' chapter' + (idxs.length === 1 ? '' : 's') + '. Average score ' +
          (checked.reduce((n, c) => n + c.check.score, 0) / Math.max(1, checked.length)).toFixed(1) + '/10' +
          (bad.length ? '; chapter' + (bad.length === 1 ? ' ' : 's ') + bad.join(', ') + ' could be rewritten (see Chapters).' : '; none need rewriting.'));
        return 'done';
      } catch (e) {
        await saveChat(chat);
        if (e.stopped) { toast('Stopped. What was checked is kept.'); return 'stopped'; }
        toast('Checking the chapters failed: ' + (e.message || e), true);
        return 'failed';
      }
    });
  }

  // Rewrites one chapter from its summaries, with its check's problems.
  async function rewriteChapter(id, i) {
    const chat = await getChat(id, true);
    const c = chat.chapters[i];
    const items = chat.log.filter((e) => e.chapter === i);
    if (!c || !items.length || busy[id]) return 'skipped';
    return withBusy(id, 1, async () => {
      const t0 = Date.now();
      const label = 'Rewrote chapter ' + (i + 1) + ' from its summaries';
      setStep(id, label + '…');
      try {
        const notes = c.check ? ['wrong: ' + (c.check.wrong || 'none'), 'missing: ' + (c.check.missing || 'none'), 'padding: ' + (c.check.padding || 'none')].join('\n') : '';
        const before = snapshot(chat);
        const ch = await makeChapter(chat, items, i, notes);
        chat.chapters[i] = Object.assign(ch, { needsCheck: true });
        chat.history = [before].concat(chat.history).slice(0, 5);
        logJob(chat, { kind: 'chapter', label, ok: true, ms: Date.now() - t0 });
        await saveChat(chat);
        toast('Chapter ' + (i + 1) + ' rewritten. "Check chapters" grades it again.');
        return 'done';
      } catch (e) {
        if (!e.stopped) logJob(chat, { kind: 'chapter', label, ok: false, ms: Date.now() - t0, error: String(e.message || e).slice(0, 200) });
        await saveChat(chat);
        toast(e.stopped ? 'Stopped.' : 'Could not rewrite chapter ' + (i + 1) + ': ' + (e.message || e), !e.stopped);
        return e.stopped ? 'stopped' : 'failed';
      }
    });
  }



  // "Compare bots": each bot gets the same two jobs on the FIRST replies of
  // the story, as if the story were just starting (a dry run: the memory is
  // not touched): summarise them, then write the story & characters from the
  // summaries. The result is one report with every bot's output and numbers.
  async function runCompare(chat, slugs, count) {
    if (busy[chat.id] || compare.running) { toast('The memory is being updated right now — try again in a moment'); return null; }
    let msgs;
    try { msgs = await fetchMessages(chat.id, { mode: 'full' }); } catch (e) { toast('Could not read the chat: ' + (e.message || e), true); return null; }
    const greeting = greetingOf(msgs);
    const replies = msgs.filter((m) => m.role === 'assistant' && m.id !== greeting).slice(0, count);
    if (!replies.length) { toast('This chat has no AI replies yet.'); return null; }
    const part = withPrompts(msgs, replies);
    const results = [];
    compare.running = true;
    try {
      await withBusy(chat.id, slugs.length * 2, async () => {
        for (let i = 0; i < slugs.length; i++) {
          const slug = slugs[i];
          const r = { slug, ok: false, error: '', times: [], raw: [], summaries: [], memory: '', entries: [] };
          results.push(r);
          compare.slug = slug;
          compare.slot = 8 + i;
          // A fresh helper chat each time: the bot must not see earlier runs.
          helperChats[compare.slot] = null;
          await Store.set(helperKey(compare.slot), null);
          compare.raw = r.raw;
          toolCache = null;
          const temp = Object.assign(newChat(chat.id), { title: chat.title, greetingId: greetingOf(msgs) });
          try {
            setStep(chat.id, slug + ': summarising replies 1–' + replies.length + '…');
            let t0 = Date.now();
            r.summaries = await summarise(temp, part);
            r.times.push(Date.now() - t0);
            progress[chat.id].done++;
            checkStop();
            setStep(chat.id, slug + ': writing the story & characters…');
            t0 = Date.now();
            // The facts format (what new stories use): the story from the
            // summaries, the characters built from their records.
            temp.log = r.summaries.map((e) => Object.assign({}, e, { folded: false }));
            const f = await foldScene(temp, temp.log);
            r.times.push(Date.now() - t0);
            progress[chat.id].done++;
            temp.memory = f.memory;
            temp.entries = buildEntries(temp);
            r.records = allRecords(temp).length;
            r.memory = temp.memory;
            r.entries = temp.entries;
            r.ok = true;
          } catch (e) {
            if (e.stopped) throw e;
            r.error = String(e.message || e).slice(0, 300);
            progress[chat.id].done = (i + 1) * 2;
          }
        }
      });
    } catch (e) {
      if (!e.stopped) toast('The comparison stopped: ' + (e.message || e), true);
    } finally {
      compare.slug = null;
      compare.raw = null;
      compare.running = false;
      toolCache = null;
    }
    if (!results.length) return null;
    const report = compareReport(chat, part, replies.length, results);
    const saved = { at: Date.now(), slugs, count: replies.length, report, rows: results.map(compareRow) };
    await Store.set('comparison:' + chat.id, saved);
    renderPanel(true);
    return saved;
  }

  // The numbers that can be measured fairly for one bot.
  function compareRow(r) {
    // Lines of the answer format itself ("[R1] …", "=== ENTRY … ===", "FACTS:", "### …") are not working-out.
    const FORMAT_RE = /^\s*(\[R\d+[^\]]*\]|[*#_]*\s*=+\s*\w|\*{0,2}facts?\*{0,2}\s*:|#{1,4}\s)/i;
    const junk = r.raw.join('\n').split('\n').filter((l) => l.trim() && !FORMAT_RE.test(l) && (isJunk(l, true) || REASONING_RE.test(l) || REASONING_WORDS_RE.test(l)));
    const n = { facts: 0, none: 0, missing: 0 };
    for (const e of r.summaries) n[e.facts ? 'facts' : e.nofacts === 'none' ? 'none' : 'missing']++;
    const factCount = r.summaries.reduce((k, e) => k + (e.facts ? e.facts.split('|').filter((x) => x.trim()).length : 0), 0);
    return {
      slug: r.slug, ok: r.ok, error: r.error,
      summaries: r.summaries.length,
      facts: n, factCount,
      avgSummary: r.summaries.length ? Math.round(r.summaries.reduce((k, e) => k + e.text.length, 0) / r.summaries.length) : 0,
      sections: (r.memory.match(/^##\s/gm) || []).length,
      entries: r.entries.length,
      entryChars: r.entries.reduce((k, e) => k + e.text.length, 0),
      junk: junk.length, junkLines: junk.slice(0, 15),
      seconds: r.times.map((t) => Math.round(t / 1000)),
      requests: r.raw.length,
    };
  }

  function compareReport(chat, part, count, results) {
    const rows = results.map(compareRow);
    const L = [];
    L.push('# Memory-keeper comparison: ' + (chat.title || chat.id.slice(0, 8)));
    L.push('');
    L.push('Made ' + new Date().toLocaleString() + ' by Story Manager v' + (SM_VERSION || '?') + '. Each bot got the same two jobs on the FIRST ' + count +
      ' AI repl' + (count === 1 ? 'y' : 'ies') + ' of this chat, as if the story were just starting: (1) summarise each reply with its facts, ' +
      '(2) write the story from those summaries, in the facts format: the characters are built by Story Manager from the facts in the summaries. Summary detail: ' + detail().label + '. Nothing in the real memory was changed.');
    L.push('');
    L.push('## Results');
    L.push('');
    L.push('| Bot | Worked | Summaries | Facts lists (with / none / skipped) | Facts found | Avg summary length | Story sections | Entries (characters) | Lines of working-out removed | Requests | Seconds (summaries, story) |');
    L.push('|---|---|---|---|---|---|---|---|---|---|---|');
    for (const r of rows) {
      L.push('| ' + [r.slug, r.ok ? 'yes' : 'no: ' + r.error.replace(/\|/g, '/'), r.summaries + ' of ' + count, r.facts.facts + ' / ' + r.facts.none + ' / ' + r.facts.missing,
        r.factCount, r.avgSummary, r.sections, r.entries + ' (' + r.entryChars + ')', r.junk, r.requests, r.seconds.join(', ') || '-'].join(' | ') + ' |');
    }
    L.push('');
    L.push('"Lines of working-out removed": lines of the bot\'s own notes and planning that Story Manager had to throw away (fewer is better). ' +
      '"Skipped" facts lists: the bot left out the FACTS line and was asked again. Accuracy is not scored: compare each bot\'s summaries with the replies below.');
    L.push('');
    L.push('## The replies tested');
    L.push('');
    L.push(formatMessages(part, chat.title));
    for (const r of results) {
      const row = rows.find((x) => x.slug === r.slug);
      L.push('');
      L.push('---');
      L.push('');
      L.push('## Bot: ' + r.slug);
      L.push('');
      L.push('### Diagnostics');
      L.push('- Worked: ' + (r.ok ? 'yes' : 'no — ' + r.error));
      L.push('- Requests: ' + row.requests + ' · seconds: ' + (row.seconds.join(', ') || '-') + ' · raw answer sizes: ' + r.raw.map((x) => x.length).join(', '));
      L.push('- Summaries: ' + row.summaries + ' of ' + count + ' · facts lists: ' + row.facts.facts + ' with, ' + row.facts.none + ' "none", ' + row.facts.missing + ' skipped · facts found: ' + row.factCount);
      L.push('- Story sections: ' + row.sections + ' · entries: ' + row.entries + ' (' + row.entryChars + ' characters)');
      L.push('- Lines of working-out removed: ' + row.junk + (row.junkLines.length ? ':' : ''));
      for (const l of row.junkLines) L.push('  - ' + l.trim().slice(0, 200));
      L.push('');
      L.push('### Summaries');
      L.push('');
      if (!r.summaries.length) L.push('(none)');
      r.summaries.forEach((e, k) => { L.push('[R' + (k + 1) + '] ' + e.text); L.push(e.facts ? 'FACTS: ' + e.facts : 'FACTS: ' + (e.nofacts === 'none' ? 'none' : '(skipped)')); L.push(''); });
      L.push('### Story & characters');
      L.push('');
      L.push(r.memory.trim() || '(none)');
      L.push('');
      L.push(r.entries.length ? formatEntries(r.entries) : '(no entries)');
    }
    L.push('');
    L.push('---');
    L.push('');
    L.push('## Story Manager diagnostics');
    L.push('');
    L.push(diagnosticsText());
    return L.join('\n');
  }

  function downloadText(name, text) {
    try {
      const a = document.createElement('a');
      a.href = URL.createObjectURL(new Blob([text], { type: 'text/markdown;charset=utf-8' }));
      a.download = name;
      (document.body || document.documentElement).appendChild(a);
      a.click();
      setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 5000);
      return true;
    } catch (e) { return false; }
  }

  // Settings: the comparison panel.
  function compareBox() {
    const chat = currentId && chats[currentId];
    const box = el('div', {});
    const names = el('input', { value: [(settings.miniappsSlug || '').trim()].filter(Boolean).join(', '), placeholder: 'e.g. er-8, another-bot, third-bot' });
    const count = el('input', { type: 'number', min: '1', max: '10', value: '3' });
    const out = el('div', {});
    const show = (saved) => {
      if (!saved) { out.replaceChildren(); return; }
      const best = (r) => (r.ok ? 1000 : 0) - r.junk * 10 + r.factCount + (r.facts.missing ? -5 : 0);
      out.replaceChildren(
        el('div', { class: 'hint' }, 'Last comparison: ' + ago(saved.at) + ', on replies 1–' + saved.count + '.'),
        ...saved.rows.map((r) => el('div', { class: r.ok ? 'status' : 'error' },
          el('b', {}, r.slug), r.ok ? '' : ' — failed: ' + r.error,
          r.ok ? el('div', {}, r.summaries + '/' + saved.count + ' summaries · ' + r.factCount + ' facts (' + r.facts.missing + ' facts lists skipped) · ' +
            r.entries + ' entries · ' + r.junk + ' lines of working-out · ' + r.seconds.reduce((a, b) => a + b, 0) + ' s') : null,
          r.ok && r.slug !== (settings.miniappsSlug || '').trim() ? el('div', { class: 'btns' }, el('button', { class: 'btn', onclick: async () => {
            if (!confirm('Use "' + r.slug + '" as your memory keeper from now on?')) return;
            settings.miniappsSlug = r.slug;
            settings.provider = 'miniapps';
            settings.settingsAt = Date.now();
            scheduleSync();
            await Store.set('settings', settings);
            toolCache = null;
            toast('The memory keeper is now ' + r.slug);
            renderPanel(true);
          } }, 'Use this bot')) : null)),
        el('div', { class: 'hint' }, 'Most promising by these numbers: ' + saved.rows.slice().sort((a, b) => best(b) - best(a))[0].slug + '. Read the report to judge accuracy.'),
        el('div', { class: 'btns' },
          el('button', { class: 'btn primary', onclick: () => {
            const name = 'story-manager-bot-comparison-' + new Date(saved.at).toISOString().slice(0, 10) + '.md';
            if (downloadText(name, saved.report)) toast('Report downloaded: ' + name); else toast('Could not download; use Copy report', true);
          } }, 'Download report'),
          el('button', { class: 'btn', onclick: async () => {
            try { await navigator.clipboard.writeText(saved.report); toast('Report copied (' + saved.report.length.toLocaleString() + ' characters)'); } catch (e) { toast('Could not copy; use Download report', true); }
          } }, 'Copy report')));
    };
    if (chat) Store.get('comparison:' + chat.id, null).then(show).catch(() => {});
    box.append(
      el('label', {}, 'Compare memory-keeper bots'),
      el('div', { class: 'hint' }, 'Up to 4 MiniApps bots (slugs from their URLs, comma-separated). Each gets the same jobs on the FIRST replies of the open story — summaries, then story & characters — without changing your memory. About 2 requests per bot (MiniApps credits). The result is one report with every bot\'s output and the diagnostics.'),
      names,
      el('label', {}, 'How many of the first AI replies to use'), count,
      el('div', { class: 'btns' }, el('button', { class: 'btn', onclick: async () => {
        const c = currentId && chats[currentId];
        if (!c) { toast('Open your story chat first.'); return; }
        const slugs = [...new Set(names.value.split(/[,\s]+/).map((x) => x.trim().replace(/^https?:\/\/[^/]+\//, '').split('/')[0]).filter(Boolean))].slice(0, 4);
        if (!slugs.length) { toast('Enter at least one bot.'); return; }
        const n = Math.max(1, Math.min(10, parseInt(count.value, 10) || 3));
        if (!confirm('Compare ' + slugs.join(', ') + ' on the first ' + n + ' replies of "' + (c.title || 'this story') + '"? About ' + slugs.length * 2 + ' requests; your memory is not changed. Keep this tab open until it finishes.')) return;
        tab = 'memory';
        renderPanel(true);
        const saved = await runCompare(c, slugs, n);
        if (saved) toast('Comparison done. Open Settings → Compare memory-keeper bots for the results and the report.');
      } }, 'Start comparison')),
      out);
    return box;
  }


  // "Slim down": the keeper writes a compact version of a big entry for the
  // pinned message (and attached memory), keeping everything that still
  // matters. The full entry stays in Story Manager and keeps growing; the
  // slim one is only remade when the user presses the button again.
  // An answer cut into its "[R1]", "[R2]" … parts: { 1: text, 2: text }.
  function splitByLabel(out) {
    const parts = {};
    const re = /^[^\S\n]*[-*•]?[^\S\n]*[*_]{0,2}\[?R(\d+)\b[^\]\n]*\]?[*_]{0,2}[:.]?/gim;
    const marks = [];
    let m;
    while ((m = re.exec(out))) marks.push({ n: Number(m[1]), at: m.index, end: m.index + m[0].length });
    marks.forEach((x, k) => { parts[x.n] = out.slice(x.end, k + 1 < marks.length ? marks[k + 1].at : out.length); });
    return parts;
  }

  // Fact records for summaries that have none (made before the facts format,
  // or by a keeper that wrote plain FACTS): read from the summaries
  // themselves, 8 at a time, without reading the chat again.
  const EXTRACT_PER = 8;
  async function runExtractRecords(id) {
    const chat = await getChat(id, true);
    const todo = chat.log.filter((e) => !e.records && e.text);
    if (!todo.length) return 'nothing';
    const batches = [];
    for (let i = 0; i < todo.length; i += EXTRACT_PER) batches.push(todo.slice(i, i + EXTRACT_PER));
    let got = 0;
    const status = await withBusy(id, batches.length, async () => {
      try {
        for (const batch of batches) {
          checkStop();
          const label = 'Took the facts out of the summaries of ' + replyRange(chat, batch);
          setStep(id, label + '…');
          const t0 = Date.now();
          const names = [...new Set(allRecords(chat).map((r) => r.s))];
          const user = (names.length ? 'KNOWN NAMES: ' + names.join('; ') + '\n\n' : '') +
            'SUMMARIES (oldest first):\n<<<\n' + batch.map((e, i) => '[R' + (i + 1) + '] ' + e.text + (e.facts ? '\nFACTS SO FAR: ' + e.facts : '')).join('\n\n') + '\n>>>\n\n' +
            'JOB: RECORDS. Do not repeat the summaries. For each summary write only its label on its own line, then its lasting facts as records, one per line ("- Subject | kind | fact"), or "none".';
          const out = cleanOutput(await callLLM(summarySystem(true), user));
          checkStop();
          const parsed = splitByLabel(out);
          let n = 0;
          batch.forEach((e, i) => {
            const part = parsed[i + 1];
            if (part == null) return;
            const recs = parseRecords(part);
            if (recs.length) { e.records = recs; n++; } else if (/\bnone\b/i.test(part)) e.records = [];
            if (e.records) delete e.needsRecords;
          });
          got += n;
          logJob(chat, { kind: 'check', label: label + ': ' + n + ' of ' + batch.length, ok: true, ms: Date.now() - t0 });
          progress[id].done++;
          await saveChat(chat);
          renderPanel();
        }
        return 'done';
      } catch (e) {
        await saveChat(chat);
        if (e.stopped) { toast('Stopped. What was done is kept.'); return 'stopped'; }
        toast('Could not take the facts out of the summaries: ' + (e.message || e), true);
        return 'failed';
      }
    });
    if (status === 'done') toast('Took ' + allRecords(chat).length + ' facts out of ' + got + ' summaries; the characters are built from them.');
    return status;
  }

  // Switching a story to the facts format (and back).
  async function switchFormat(chat, to) {
    const before = snapshot(chat);
    chat.history = [before].concat(chat.history).slice(0, 5);
    if (to === 'facts') {
      chat.classicEntries = cloneEntries(chat.entries);
      chat.format = 'facts';
      // The summaries made so far have no records yet ("Take facts from summaries").
      for (const e of chat.log) if (!e.records) e.needsRecords = true;
      logJob(chat, { kind: 'check', label: 'Switched this story to the facts format (the previous characters are kept for switching back)', ok: true, ms: 0 });
    } else {
      chat.format = 'classic';
      if (chat.classicEntries) chat.entries = cloneEntries(chat.classicEntries);
      logJob(chat, { kind: 'check', label: 'Switched this story back to the classic format', ok: true, ms: 0 });
    }
    await saveChat(chat);
    renderPanel(true);
  }

  async function correctAfterRedo(chat, job) {
    const stale = chat.stale.slice();
    const removed = stale.map((e, i) => '[OLD' + (i + 1) + '] ' + e.text + (e.facts ? '\nFACTS: ' + e.facts : '')).join('\n\n');
    const now = chat.log.slice(-8);
    const what = stale.length === 1 ? 'a reply that was' : stale.length + ' replies that were';
    // The facts format: the removed replies took their records along, so only
    // the story sections and the chapters need correcting.
    const r = await job('update', 'Corrected the memory after ' + what + ' redone or deleted', async () => {
      const user = 'STORY:\n<<<\n' + (chat.memory.trim() || '(empty)') + '\n>>>\n\n' +
        'CURRENT ENTRIES:\n<<<\n' + entriesForRequest(chat, removed, false) + '\n>>>\n\n' +
        (chat.pinned.trim() ? 'FACTS THE USER PINNED (always true):\n<<<\n' + chat.pinned.trim() + '\n>>>\n\n' : '') +
        'EVENTS THAT NO LONGER HAPPENED (the user deleted or redid these replies, so they are not part of the story any more):\n<<<\n' + removed + '\n>>>\n\n' +
        'WHAT THE STORY SAYS NOW (the newest replies, oldest first):\n<<<\n' + (now.length ? formatEvents(now) : '(nothing yet)') + '\n>>>\n\n' +
        (factsMode(chat) ? 'JOB: CORRECT. The ENTRIES are already correct; output only STORY sections. ' : '') +
        'JOB: CORRECT. Some facts in the STORY and ENTRIES came only from the events that no longer happened. Remove or fix those facts, ' +
        'and keep everything that is still true (including facts the current story also says). Output every changed STORY section in full, ' +
        'and every changed ENTRY complete with its normal header (never "| add"). Leave out what does not need to change. If nothing needs to change, answer NO CHANGES.';
      const out = cleanOutput(await callLLM(updateSystem(), user));
      checkStop();
      if (/^\W*no changes\W*$/i.test(out)) return { sections: [], updates: [] };
      const parsed = parseKeeperAnswer(out, []);
      parsed.updates = parsed.updates.filter((u) => !u.add);
      return parsed;
    });
    if (r.sections.length) chat.memory = applySections(chat.memory, r.sections.filter((x) => !x.add));
    if (factsMode(chat)) r.updates = [];
    const applied = applyUpdates(chat.entries, r.updates, chat.ignored);
    if (applied.refused.length) toast('Kept the fuller version of: ' + applied.refused.join(', '));
    // Chapters that held a removed reply: written again from what is left.
    const touched = [...new Set(stale.map((e) => e.chapter).filter((c) => c != null && c < chat.chapters.length))].sort((a, b) => b - a);
    for (const idx of touched) {
      const items = chat.log.filter((e) => e.chapter === idx);
      if (!items.length) {
        chat.chapters.splice(idx, 1);
        for (const e of chat.log) if (e.chapter != null && e.chapter > idx) e.chapter--;
        continue;
      }
      checkStop();
      const ch = await job('chapter', 'Rewrote chapter ' + (idx + 1) + ' without the removed replies', () => makeChapter(chat, items, idx));
      chat.chapters[idx] = ch;
    }
    chat.stale = (chat.stale || []).filter((x) => !stale.some((y) => y.id === x.id));
    if (!chat.stale.length) chat.staleFacts = false;
    await saveChat(chat);
  }

  // Consolidation: an entry that grew by adding lines is rewritten once in
  // full, so contradictions are settled (the newest is true; an older
  // version stays only as labelled history), duplicates are merged and facts
  // sit under the right headings. Up to CONSOLIDATE_MAX entries a time, the
  // ones changed longest ago first, so every entry gets its turn.
  async function writeChapters(chat, job, catchingUp, shortMax) {
    for (;;) {
      const ready = chat.log.filter((e) => e.folded && e.chapter == null);
      if (ready.length < chapterSize()) break;
      const items = ready.slice(0, chapterSize());
      checkStop();
      const ch = await job('chapter', 'Wrote chapter ' + (chat.chapters.length + 1) + ' (' + replyRange(chat, items) + ')', () => makeChapter(chat, items));
      chat.chapters.push(ch);
      for (const e of items) e.chapter = chat.chapters.length - 1;
      await saveChat(chat);
      renderPanel();
    }
    if (!catchingUp) await shortenChapters(chat, job, shortMax);
  }

  // A short version of each older chapter for the pinned message: what still
  // matters later, in a few sentences. Written once; a rewritten chapter gets
  // a new one. A few per update, oldest first.
  function shortChapterSystem() {
    return [
      'You are the continuity editor for a long-running interactive story / roleplay chat.',
      'Your job now: shorten one CHAPTER of the story\'s history to what still matters later.',
      '- Write 2 to 4 sentences (at most about 500 characters) of past-tense prose.',
      '- Keep only what later chapters depend on: turning points, relationships that began, changed or ended, promises and vows, secrets made or revealed, moves, new characters, big decisions, and how the chapter ends.',
      '- Leave out scene detail, banter, outfits and the details of intimate scenes (say only that they happened if it mattered).',
      '- Use names. Never invent anything.',
      'No commentary. Answer with the short version only.',
    ].join('\n');
  }
  const chaptersToShorten = (chat) => ((factsMode(chat) || stateMode(chat)) && settings.momentsShown !== 'all' ? chat.chapters.filter((c, i) => !c.short && i < chat.chapters.length - FULL_CHAPTERS).length : 0);
  async function shortenChapters(chat, job, max = SHORTEN_PER_UPDATE) {
    if (!(factsMode(chat) || stateMode(chat)) || settings.momentsShown === 'all') return;
    let n = 0;
    for (let i = 0; i < chat.chapters.length - FULL_CHAPTERS && n < max; i++) {
      const c = chat.chapters[i];
      if (c.short) continue;
      checkStop();
      const text = await job('chapter', 'Wrote the short version of chapter ' + (i + 1), async () => {
        const out = cleanChapterText(squashRepeats(dropReasoning(cleanOutput(await callLLM(shortChapterSystem(), 'CHAPTER ' + (i + 1) + ': ' + c.title + '\n<<<\n' + c.text + '\n>>>\n\nJOB: SHORT CHAPTER. Write the short version now.')).trim())));
        if (out.length < 60) throw new Error('the memory keeper gave an unusable short chapter');
        return out.length < c.text.length ? out : c.text;
      });
      c.short = text;
      n++;
      await saveChat(chat);
    }
  }

  // Starts a new chat with the same bot that carries on the story: its first
  // message holds the memory and the last AI reply, and the new chat gets a
  // copy of this chat's memory. For chats that got too long for the AI.
  async function continueInNewChat(chat, opts = {}) {
    // (An imported story: the bot is the one of the chat it was imported from, and its last part is the "last reply".)
    // (A bot given directly — importing on a bot's own page — or the one an existing chat uses.)
    const conv = opts.tool ? { toolId: opts.tool.id, toolRevision: opts.tool.revision, modelId: opts.tool.modelId } : await rpc('GET', '/conversations/' + (opts.botChatId || chat.id));
    const toolId = conv && (conv.toolId || (conv.tool && conv.tool.id));
    if (!toolId) throw new Error('Could not find which bot this chat uses');
    const last = opts.opening != null ? null : opts.lastText != null ? { text: opts.lastText } : [...(await fetchMessages(chat.id, { mode: 'latest' }))].reverse().find((m) => m.role === 'assistant');
    const plan = buildPlan(chat);
    // The first message may carry more than usual: it is the only one at first.
    const memory = plan ? composeMemory(Object.assign(plan, { budget: Math.max(plan.budget, 30000) }), '').text : '';
    const text = opts.opening != null ? memory + '\n\n(OOC: The notes above are the background for a new story: nothing in them has happened yet unless they say so. Begin the story from my message below.)\n\n' + opts.opening : memory + '\n\n(OOC: ' + (opts.lastText != null ? 'We are continuing a story that was written elsewhere. ' : 'We are continuing our story from a previous chat that became too long. ') +
      'The notes above hold everything important so far.' + (last ? ' This was your last reply there:)\n\n' + last.text.slice(-6000) +
      '\n\n(OOC: Continue the story from exactly this point, in the same style.)' : ' Continue the story from where it left off.)');
    const res = await rpc('POST', '/chat', {
      toolId,
      revision: conv.toolRevision || (conv.tool && conv.tool.revision) || 1,
      modelId: conv.modelId || (conv.model && conv.model.id) || '',
      requestId: uuid4(),
      elements: [{ type: 'text', text }],
      language: 'en',
    });
    const id = res && res.conversationId && String(res.conversationId).toLowerCase();
    if (!id) throw new Error('MiniApps did not start a new chat');
    const copy = Object.assign(JSON.parse(JSON.stringify(chat)), {
      id, processedIds: [], processedCount: 0, readCount: 0, knownMessages: 0, backlog: null, lastError: '',
      sentSinceInject: 1, history: [], continuedFrom: chat.id.startsWith('import-') ? null : chat.id,
    });
    // These summaries are of replies in the old chat, not missing ones.
    for (const e of copy.log) e.inherited = true;
    copy.inheritedMarked = true;
    delete copy.importedFrom;
    logJob(copy, { kind: 'continue', label: opts.opening != null ? 'Started a new story with reference files' : opts.lastText != null ? 'Continued the imported story (' + (chat.importedFrom || 'files') + ')' : 'Continued the story from chat ' + chat.id.slice(0, 8), ok: true, ms: 0 });
    chats[id] = copy;
    if (!chatIndex.includes(id)) chatIndex.push(id);
    await Store.set('chatIndex', chatIndex);
    await saveChat(copy);
    const opener = (Array.isArray(res.addedMessages) ? res.addedMessages : []).filter((m) => m && roleOf(m) === 'user').pop();
    const openerId = (opener && opener.id) || res.chatMessageId;
    copy.pinnedMemoryId = null;
    copy.tool = { toolId, revision: conv.toolRevision || (conv.tool && conv.tool.revision) || 1, modelId: conv.modelId || (conv.model && conv.model.id) || '' };
    if (openerId) await pinMemory(copy, String(openerId), text.replace(MEM_BLOCK_RE, ''));
    if (opts.lastText != null || opts.opening != null) return id; // (the import's working copy is not a chat of its own)
    chat.continuedIn = id;
    logJob(chat, { kind: 'continue', label: 'Story continued in a new chat (' + id.slice(0, 8) + ')', ok: true, ms: 0 });
    await saveChat(chat);
    return id;
  }

  // Importing a story written elsewhere (.txt or .md files, read in name order): it is split
  // into parts (its chapters, or about IMPORT_PART characters each), each part read like one
  // AI reply, the memory built from them all, and the story continued in a new chat with the
  // same bot as the chat open now.
  const IMPORT_PART = 6000;
  function importText(name, raw) {
    let t = String(raw || '').replace(/\r\n?/g, '\n');
    if (/\.md$/i.test(name)) {
      t = t.replace(/^---\n[\s\S]*?\n---\n/, '') // (front matter)
        .replace(/!\[[^\]]*\]\([^)]*\)/g, '').replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
        .replace(/^\s{0,3}(?:[-*_]\s*){3,}$/gm, '').replace(/^\s{0,3}>\s?/gm, '')
        .replace(/(\*\*|__)(.+?)\1/g, '$2').replace(/(^|[^*\w])[*_]([^*_\n]+)[*_](?=[^*\w]|$)/g, '$1$2').replace(/`+/g, '');
    }
    return t.replace(/\n{3,}/g, '\n\n').trim();
  }
  const CHAPTER_HEAD_RE = /^\s{0,3}(?:#{1,3}\s+.+|(?:chapter|part|ch\.?)\s*[\divxlc]+\b.*)$/gim;
  function splitStory(text) {
    // By chapter headings when there are any, then long chapters by paragraphs.
    const heads = [...text.matchAll(CHAPTER_HEAD_RE)].map((m) => m.index);
    const chapters = [];
    if (heads.length >= 2) { if (heads[0] > 0) chapters.push(text.slice(0, heads[0])); heads.forEach((h, i) => chapters.push(text.slice(h, heads[i + 1]))); } else chapters.push(text);
    const parts = [];
    for (const ch of chapters.map((c) => c.trim()).filter(Boolean)) {
      if (ch.length <= IMPORT_PART * 1.5) { parts.push(ch); continue; }
      let cur = '';
      for (const para of ch.split(/\n\s*\n/)) {
        if (cur && cur.length + para.length > IMPORT_PART) { parts.push(cur.trim()); cur = ''; }
        cur += (cur ? '\n\n' : '') + para;
      }
      if (cur.trim()) parts.push(cur.trim());
    }
    return parts.map((p) => p.replace(/^\s{0,3}#{1,6}\s+/gm, '')); // (markdown headings: kept until here to find the chapters)
  }
  async function importStory(bot, files) {
    const list = [...files].filter((f) => /\.(txt|md)$/i.test(f.name)).sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
    if (!list.length) throw new Error('choose .txt or .md files');
    const texts = [];
    for (const f of list) texts.push(importText(f.name, await f.text()));
    const parts = splitStory(texts.filter(Boolean).join('\n\n'));
    if (!parts.length) throw new Error('the files have no text');
    const id = 'import-' + uuid4();
    const imp = Object.assign(newChat(id), { format: 'state', enabled: true, importedFrom: list.map((f) => f.name).join(', '), setupCast: { text: '', cast: [], imported: true } });
    chats[id] = imp;
    const msgs = [];
    parts.forEach((p, i) => { msgs.push({ id: id + '-u' + i, role: 'user', text: '(continue)' }); msgs.push({ id: id + '-a' + i, role: 'assistant', text: p }); });
    try {
      // Until everything is read (an update stops between steps; each run goes on where it stopped).
      for (let round = 0; round < 50; round++) {
        const r = await updateMemory(id, msgs, { force: true, noHold: true });
        if (r === 'stopped') throw Object.assign(new Error('stopped'), { stopped: true });
        if (r === 'failed') throw new Error(imp.lastError || 'the memory update failed');
        if (r === 'skipped' || imp.log.length >= parts.length) break;
      }
      if (imp.log.length < parts.length) throw new Error('only ' + imp.log.length + ' of ' + parts.length + ' parts could be read');
      return await continueInNewChat(imp, Object.assign({ lastText: parts[parts.length - 1] }, typeof bot === 'string' ? { botChatId: bot } : { tool: bot }));
    } finally {
      delete chats[id];
      await Store.set('chat:' + id, null);
      delete chatMeta[id];
      await Store.set('chatMeta', chatMeta);
    }
  }

  // ---------------------------------------------------------------------------
  // Finding a chat's messages. MiniApps has no public API, so besides the
  // documented GET /conversations/{id} the script learns which request the
  // site itself uses to load messages, and reads the chat the same way.
  // ---------------------------------------------------------------------------

  let learned = null;               // { template: 'https://…{id}…' }
  const seenMsgs = {};              // chat id -> Map(message id -> message), this page visit only
  const deletedMsgs = new Set();    // messages MiniApps reported deleted on this page visit
  const siteLog = new Map();        // the site's own requests, for Diagnostics
  const ownLog = new Map();         // Story Manager's requests, for Diagnostics
  const sockLog = new Map();        // Socket.IO events, for Diagnostics

  function mergeMsgs(...lists) {
    const map = new Map();
    for (const list of lists) for (const m of list) map.set(m.id, m);
    const out = [...map.values()];
    if (out.length > 1 && out.every((m) => m.t)) out.sort((a, b) => a.t - b.t);
    return latestVersions(out);
  }

  function remember(id, msgs) {
    const prev = seenMsgs[id] ? [...seenMsgs[id].values()] : [];
    const all = mergeMsgs(prev, msgs).filter((m) => !deletedMsgs.has(m.id));
    seenMsgs[id] = new Map(all.map((m) => [m.id, m]));
    return all;
  }

  function shortUrl(url) {
    try {
      const u = new URL(url, location.href);
      const q = [...u.searchParams.keys()].join(',');
      return u.pathname.replace(new RegExp(UUID_RE.source, 'gi'), '{id}') + (q ? '?' + q : '');
    } catch (e) { return String(url).slice(0, 80); }
  }

  function describe(data) {
    if (data === null || data === undefined) return 'no data';
    if (Array.isArray(data)) {
      return 'array[' + data.length + ']' + (data[0] && typeof data[0] === 'object' ? ' item keys: ' + Object.keys(data[0]).slice(0, 12).join(',') : '');
    }
    if (typeof data !== 'object') return typeof data;
    const parts = ['keys: ' + Object.keys(data).slice(0, 14).join(',')];
    for (const [k, v] of Object.entries(data)) {
      if (Array.isArray(v) && v.length) parts.push(k + '[' + v.length + ']' + (v[0] && typeof v[0] === 'object' ? ' {' + Object.keys(v[0]).slice(0, 12).join(',') + '}' : ''));
    }
    return parts.join(' | ');
  }

  function addTo(map, key, entry, max) {
    const prev = map.get(key);
    map.delete(key);
    map.set(key, Object.assign(entry, { count: prev ? prev.count + 1 : 1 }));
    while (map.size > max) map.delete(map.keys().next().value);
  }

  function logApi(method, url, status, data, note) {
    let found = 0;
    try { found = extractMessages(data).length; } catch (e) { /* ignore */ }
    const entry = { method, url: shortUrl(url), status, info: describe(data), found, note: note || '' };
    if (note === 'site') {
      addTo(siteLog, method + ' ' + entry.url + ' ' + status + ' ' + entry.info, entry, 40);
    } else {
      addTo(ownLog, method + ' ' + entry.url + ' ' + status + ' ' + entry.note + ' ' + entry.info, entry, 20);
    }
  }

  function logSocket(dir, event, args) {
    let found = 0;
    try { found = extractMessages(args).length; } catch (e) { /* ignore */ }
    let info = describe(args && args.length === 1 ? args[0] : args);
    const pl = args && args[0] && args[0].payload;
    if (pl && typeof pl === 'object') info += ' | payload: ' + describe(pl);
    addTo(sockLog, dir + ' ' + event + ' ' + info, { dir, event, info, found }, 30);
  }

  // Which chat does a message list belong to?
  function convIdFor(url, data, arr) {
    const cands = [];
    const first = arr && arr[0];
    if (first && typeof first === 'object') cands.push(first.conversationId, first.conversation_id, first.conversation && first.conversation.id);
    if (data && typeof data === 'object') cands.push(data.conversationId, data.conversation && data.conversation.id);
    let decoded = url;
    try { decoded = decodeURIComponent(url); } catch (e) { /* ignore */ }
    const inUrl = (decoded.match(new RegExp(UUID_RE.source, 'gi')) || []).map((x) => x.toLowerCase());
    const ids = cands.filter((c) => typeof c === 'string' && UUID_RE.test(c)).map((c) => c.toLowerCase());
    const pick = ids.find((c) => inUrl.includes(c)) || inUrl.find((c) => c === currentId || chats[c]) || ids[0] || (inUrl.length === 1 ? inUrl[0] : null);
    return pick ? { id: pick, inUrl: inUrl.includes(pick) } : null;
  }

  // Ask the learned endpoint for every page of a chat's messages.
  // Query parameters that point at a position in the chat (a "cursor").
  // A saved cursor is only valid once, so they are never kept in the address.
  const CURSOR_PARAM = /before|after|cursor/i;
  // Addresses that return some messages but are not the chat's message list.
  const NOT_MESSAGE_LIST = /\/(pinned|alternatives|changes|status|context|run-state)(\/|\?|$)/i;

  function cleanTemplate(t) {
    const i = t.indexOf('?');
    if (i < 0) return t;
    const q = new URLSearchParams(t.slice(i + 1));
    for (const k of [...q.keys()]) if (CURSOR_PARAM.test(k)) q.delete(k);
    const qs = q.toString().replace(/%7Bid%7D/gi, '{id}');
    return t.slice(0, i) + (qs ? '?' + qs : '');
  }

  // Read a chat through the learned address, newest page first.
  //   mode 'latest': only the newest page
  //   mode 'full':   every page, back to the start of the chat
  //   stopAt:        stop paging once a page holds one of these message ids
  async function fetchLearned(id, { mode = 'latest', stopAt = null } = {}) {
    const u = new URL(cleanTemplate(learned.template).split('{id}').join(id));
    let opts = null;
    try { opts = JSON.parse(u.searchParams.get('options') || 'null'); } catch (e) { /* ignore */ }
    const paged = opts && typeof opts === 'object' && 'page' in opts;
    const plainPaged = !paged && u.searchParams.has('page');
    // Ask for bigger pages; fall back to the site's own size if refused.
    const siteLimit = u.searchParams.get('limit');
    if (siteLimit && Number(siteLimit) < 50) u.searchParams.set('limit', '50');
    let all = [];
    for (let page = 1; page <= 200; page++) {
      if (paged) { opts.page = page; u.searchParams.set('options', JSON.stringify(opts)); }
      else if (plainPaged) u.searchParams.set('page', String(page));
      let data;
      try {
        data = await rpc('GET', u.href);
      } catch (e) {
        if (page === 1 && siteLimit && u.searchParams.get('limit') !== siteLimit) {
          u.searchParams.set('limit', siteLimit);
          page--;
          continue;
        }
        throw e;
      }
      const msgs = extractMessages(data);
      logApi('GET', u.href, 200, data, 'Story Manager, page ' + page);
      const before = all.length;
      all = mergeMsgs(all, msgs);
      if (mode === 'latest' || !msgs.length || all.length === before) break;
      if (stopAt && msgs.some((m) => stopAt.has(m.id))) break;
      if (paged || plainPaged) {
        const per = Number((paged ? opts.itemsPerPage : u.searchParams.get('itemsPerPage')) || 0);
        if (per && findMessageArray(data).length < per) break;
        continue;
      }
      // Cursor paging: follow the "next…" value the server hands back, e.g.
      // { hasMore, nextBeforeMessageId } -> ?beforeMessageId=…
      const nextKey = data && typeof data === 'object' && !Array.isArray(data)
        ? Object.keys(data).find((k) => /^next./i.test(k) && data[k] && typeof data[k] !== 'object')
        : null;
      if (!nextKey || data.hasMore === false) break;
      const name = nextKey.replace(/^next/i, '');
      u.searchParams.set(name.charAt(0).toLowerCase() + name.slice(1), String(data[nextKey]));
    }
    return all;
  }

  // Every address the page has requested from MiniApps, from the browser's own
  // list. This works even when the hook started too late to see the requests.
  function apiResourceUrls() {
    const out = [];
    try {
      for (const e of performance.getEntriesByType('resource')) {
        if (/^https:\/\/([a-z0-9-]+\.)*miniapps\.ai\//i.test(e.name) &&
          !/\.(js|mjs|css|png|jpe?g|webp|avif|svg|gif|woff2?|ttf|ico|mp3|mp4|webm|json)(\?|$)/i.test(e.name)) {
          out.push({ url: e.name, type: e.initiatorType });
        }
      }
    } catch (e) { /* ignore */ }
    return out;
  }

  function decodeUrl(url) {
    try { return decodeURIComponent(url); } catch (e) { return url; }
  }

  // Try the requests the page made about this chat until one returns messages,
  // then remember that address for next time.
  async function discoverMessages(id, readOpts) {
    const idRe = new RegExp(id, 'i');
    const seen = new Set();
    const cands = [];
    for (const r of apiResourceUrls().reverse()) {
      const dec = decodeUrl(r.url);
      if (!idRe.test(dec)) continue;
      let path = '';
      try { path = new URL(r.url).pathname; } catch (e) { continue; }
      if (/\/conversations\/[0-9a-f-]{36}\/?$/i.test(path) || /\/chat\/?$/.test(path) || NOT_MESSAGE_LIST.test(path)) continue;
      const key = shortUrl(r.url);
      if (seen.has(key)) continue;
      seen.add(key);
      cands.push(r.url);
    }
    for (const url of cands.slice(0, 8)) {
      let data;
      try { data = await rpc('GET', url); } catch (e) { logApi('GET', url, 'error', null, 'probe: ' + String(e.message || e).slice(0, 60)); continue; }
      const msgs = extractMessages(data);
      logApi('GET', url, 200, data, 'probe');
      if (msgs.length) {
        learned = { template: cleanTemplate(decodeUrl(url).replace(new RegExp(id, 'gi'), '{id}')) };
        await Store.set('learned', learned);
        try { return mergeMsgs(msgs, await fetchLearned(id, readOpts)); } catch (e) { return msgs; }
      }
    }
    return [];
  }

  // mode 'latest': newest messages only (cheap, for checking on replies)
  // mode 'since':  everything after what is already in the memory
  // mode 'full':   the whole chat
  async function fetchMessages(id, { cache = true, mode = 'since' } = {}) {
    const chat = cache ? await getChat(id, true) : null;
    let readOpts = { mode: mode === 'latest' ? 'latest' : 'full', stopAt: null };
    if (mode === 'since' && chat && chat.processedIds.length) readOpts.stopAt = new Set(chat.processedIds);
    let msgs = [];
    let firstErr = null;
    // The documented address; on the current site it only has the chat's
    // settings (and title), so skip it once a better address is known.
    if (!learned || (chat && !chat.title)) {
      try {
        const data = await rpc('GET', '/conversations/' + id);
        logApi('GET', 'https://api.miniapps.ai/conversations/' + id, 200, data, 'Story Manager');
        msgs = extractMessages(data);
        const t = titleOf(data);
        if (chat && t && !chat.title) { chat.title = t; await saveChat(chat); }
      } catch (e) { firstErr = e; logApi('GET', 'https://api.miniapps.ai/conversations/' + id, 'error', null, String(e.message || e)); }
    }
    if (learned && learned.template) {
      try {
        msgs = mergeMsgs(msgs, await fetchLearned(id, readOpts));
      } catch (e) {
        firstErr = firstErr || e;
        logApi('GET', cleanTemplate(learned.template).split('{id}').join(id), 'error', null, String(e.message || e));
      }
    }
    if (!msgs.length && cache && !(seenMsgs[id] && seenMsgs[id].size)) {
      try { msgs = await discoverMessages(id, readOpts); } catch (e) { logApi('GET', 'discovery', 'error', null, String(e.message || e)); }
    }
    if (!msgs.length && firstErr && !cache) throw firstErr;
    return cache ? remember(id, msgs) : msgs;
  }


  // How many messages the chat has (a regenerated reply's versions count once).
  // AI replies (newest version of each) that have no summary yet: the held
  // back ones, and any not summarised so far. Counted from the messages seen.
  function waitingReplies(chat) {
    const seen = seenMsgs[chat.id] ? latestVersions([...seenMsgs[chat.id].values()]) : null;
    if (!seen) return chat.waitingReplies || 0;
    const have = new Set(chat.log.map((e) => e.id));
    // Only replies after the newest summarised one: older ones without a
    // summary are deleted or replaced versions still in the list.
    let last = -1;
    seen.forEach((m, i) => { if (have.has(m.id)) last = i; });
    chat.waitingReplies = seen.slice(last + 1).filter((m) => m.role === 'assistant').length;
    return chat.waitingReplies;
  }

  function countMessages(chat, msgs) {
    if (versionsSeen[chat.id]) chat.allVersions = Math.max(chat.allVersions || 0, versionsSeen[chat.id].size);
    // MiniApps' message numbers can start again within a chat, so the count
    // is what has been read (the whole chat after a full read).
    return Math.max(chat.knownMessages || 0, msgs.length);
  }

  // Called whenever we see (part of) a chat's history.
  // Story Manager's own request text (see callMiniAppsOnce).
  const OWN_REQUEST_RE = /^Request [0-9a-f]{8}\. This is a new, separate task/;

  async function syncChat(id, msgs, { final }) {
    if (helperIds.has(id)) return;
    // A chat where everything the "user" wrote is a Story Manager request is a
    // helper chat (e.g. one an older version wrongly turned down).
    const mine = msgs.filter((m) => m.role === 'user');
    if (mine.length && mine.every((m) => OWN_REQUEST_RE.test(m.text)) && !notHelpers.includes(id)) { rememberHelper(id); return; }
    const chat = await getChat(id, true);
    // While the AI may still be typing, ignore its last message for now.
    let usable = msgs;
    if (!final && usable.length && usable[usable.length - 1].role === 'assistant') usable = usable.slice(0, -1);
    chat.knownMessages = countMessages(chat, msgs);
    if (!chat.enabled || busy[id]) return;
    // Another device is the one being written on: it reads the new replies; this one loads its copy.
    await deviceReady;
    if (stateMode(chat) && !isWriter(chat)) { await saveChat(chat); if (id === currentId) renderPanel(); return; }
    // The site only loads the newest messages. When they don't reach back to
    // what the memory already holds, read further back to see what is missing.
    const done = new Set(chat.processedIds);
    const sinceRead = async () => {
      try {
        const all = await fetchMessages(id, { mode: 'since' });
        return final || !all.length || all[all.length - 1].role !== 'assistant' ? all : all.slice(0, -1);
      } catch (e) { return usable; }
    };
    if (learned && done.size && !usable.some((m) => done.has(m.id))) usable = await sinceRead();
    const fresh = unprocessed(chat, usable).filter((m) => m.role === 'assistant').length;
    await saveChat(chat);
    if (id === currentId) renderPanel();
    if (fresh < Math.max(1, Number(settings.updateEvery) || 1)) return;
    if (learned && done.size && usable.some((m) => done.has(m.id))) usable = await sinceRead();
    // A chat seen for the first time is read from its very start (the site only loads the newest messages).
    if (!chat.processedIds.length && !chat.memory.trim() && learned) {
      try {
        const all = await fetchMessages(id, { mode: 'full' });
        if (all.length > usable.length) usable = final || all[all.length - 1].role !== 'assistant' ? all : all.slice(0, -1);
      } catch (e) { /* the loaded messages are used */ }
    }
    // Auto-manage on: every catch-up runs by itself, however big.
    chat.backlog = null;
    await updateMemory(id, usable);
  }

  // After a message is sent, wait for the AI to finish its reply, then sync.
  async function waitForReply(id, userText) {
    const token = {};
    polls[id] = token;
    const want = String(userText || '').trim().slice(0, 60);
    let prev = null;
    let empty = 0;
    for (let i = 0; i < 75 && polls[id] === token; i++) {
      await sleep(4000);
      let msgs;
      try { msgs = await fetchMessages(id, { mode: 'latest' }); } catch (e) { continue; }
      // Nothing readable this way (the socket listener covers that case).
      if (!msgs.length && ++empty >= 3) break;
      const last = msgs[msgs.length - 1];
      if (!last || last.role !== 'assistant') { prev = null; continue; }
      const lastUser = [...msgs].reverse().find((m) => m.role === 'user');
      const matches = !want || (lastUser && lastUser.text.includes(want));
      if (last.text === prev && (matches || i >= 4)) {
        if (polls[id] === token) delete polls[id];
        await syncChat(id, msgs, { final: true });
        return;
      }
      prev = last.text;
    }
  }

  // ---------------------------------------------------------------------------
  // Events from the page hook
  // ---------------------------------------------------------------------------

  function on(type, fn) {
    document.addEventListener('smx:' + type, (ev) => {
      let d;
      try { d = JSON.parse(ev.detail); } catch (e) { return; }
      Promise.resolve(fn(d)).catch((e) => console.warn('[Story Manager]', e));
    });
  }

  let lastSent = null;

  const ready = (async () => {
    settings = Object.assign({}, DEFAULT_SETTINGS, await Store.get('settings', {}));
    publishSounds();
    // Each attached block stays in the chat for good, and MiniApps sends the
    // whole chat to the AI: attach less, less often (once, for old settings).
    if (!settings.attachSet) {
      if (settings.injectBudget >= 16000) settings.injectBudget = DEFAULT_SETTINGS.injectBudget;
      if (settings.injectEvery === 1) settings.injectEvery = DEFAULT_SETTINGS.injectEvery;
      settings.attachSet = true;
    }
    // Helper chats used to be kept forever, until they got too long for the bot.
    if (!settings.rotateSet) { settings.helperRotate = DEFAULT_SETTINGS.helperRotate; settings.rotateSet = true; }
    if (!DETAIL[settings.detail]) settings.detail = DEFAULT_SETTINGS.detail;
    chatIndex = await Store.get('chatIndex', []);
    deletedChats = await Store.get('deletedChats', []) || [];
    learned = await Store.get('learned', null);
    // Older versions could learn e.g. the pinned messages as the message list.
    if (learned && NOT_MESSAGE_LIST.test(learned.template)) { learned = null; await Store.set('learned', null); }
    notHelpers = await Store.get('notHelpers', []);
    // Remembered as a number; "everything" (Infinity) is not stored.
    const savedSize = await Store.get('memoryMsgSize', 0);
    memoryMsgSize = Infinity; // always the whole memory (a smaller one is never sent)
    if (savedSize) await Store.set('memoryMsgSize', 0);
    helperAll = (await Store.get('helperAll', [])).filter((h) => !notHelpers.includes(h));
    helperRequests.push(...(await Store.get('helperRequests', [])));
    for (const h of helperAll) helperIds.add(h);
    for (let slot = 0; slot < MAX_PARALLEL; slot++) {
      helperChats[slot] = await Store.get(helperKey(slot), null);
      // A chat the user said is their story is never used as a helper again.
      if (helperChats[slot] && notHelpers.includes(helperChats[slot].id)) { helperChats[slot] = null; await Store.set(helperKey(slot), null); }
      if (helperChats[slot]) rememberHelper(helperChats[slot].id);
    }
    publishHidden();
    chatMeta = await Store.get('chatMeta', {}) || {};
    // Once (stories saved before this summary existed): build it, which loads each story one time.
    if (chatIndex.some((id) => !chatMeta[id])) for (const id of chatIndex) if (!chatMeta[id]) { const c = await getChat(id, false); if (c) noteMeta(c); }
    // A sync link from another device (miniapps.ai/#smx-sync=TOKEN): save the
    // token and take it out of the address bar.
    const link = location.hash.match(/smx-sync=([A-Za-z0-9_-]{8,255})/);
    if (link) {
      settings.githubToken = link[1];
      settings.gistId = '';
      await Store.set('settings', settings);
      history.replaceState(null, '', location.pathname + location.search);
      setTimeout(() => toast('Sync is set up on this device ✓'), 1500);
    }
    publishInjectMap();
  })();
  // The first sync finishes before any chat is read here, so a device that
  // has not got a chat yet loads it from GitHub instead of starting it anew.
  // (The button does not wait for it: it only waits for `ready`.)
  const synced = ready.then(() => Promise.race([runSync().catch(() => {}), new Promise((r) => setTimeout(r, 30000))]));

  on('conv', async (d) => {
    await synced;
    if (helperIds.has(d.id)) return;
    let data;
    try { data = JSON.parse(d.text); } catch (e) { return; }
    setCurrent(d.id);
    logApi('GET', 'https://api.miniapps.ai/conversations/' + d.id, 200, data, 'site');
    const chat = await getChat(d.id, true);
    const t = titleOf(data);
    if (t && !chat.title) chat.title = t;
    await syncChat(d.id, remember(d.id, extractMessages(data)), { final: false });
  });

  on('api', async (d) => {
    await synced;
    let data = null;
    try { data = d.text ? JSON.parse(d.text) : null; } catch (e) { /* not JSON */ }
    logApi(d.method, d.url, d.status, data, 'site');
    if (!data) return;
    const arr = findMessageArray(data);
    const msgs = extractMessages(data);
    // Only trust lists that clearly are a chat: both sides talking, tied to a chat id.
    if (!msgs.some((m) => m.role === 'user') || !msgs.some((m) => m.role === 'assistant')) return;
    const conv = convIdFor(d.url, data, arr);
    if (!conv || helperIds.has(conv.id)) return;
    if (conv.inUrl && d.method === 'GET' && !NOT_MESSAGE_LIST.test(d.url)) {
      const decoded = (() => { try { return decodeURIComponent(d.url); } catch (e) { return d.url; } })();
      const template = cleanTemplate(decoded.split(conv.id).join('{id}'));
      if (!learned || learned.template !== template) {
        learned = { template };
        await Store.set('learned', learned);
      }
    }
    if (conv.inUrl && d.method === 'GET' && !NOT_MESSAGE_LIST.test(d.url)) noteSiteHistory(conv.id, d.url, msgs);
    setCurrent(conv.id);
    await syncChat(conv.id, remember(conv.id, msgs), { final: false });
  });

  // How this page was loaded and where the chat history it shows came from (Diagnostics only:
  // nothing here changes what the page does). A tab the browser brought back may show a saved copy
  // of the history from when the page was first opened, without the replies that came in after.
  const pageLoad = { nav: '', restoredAt: 0, site: null, fresh: null };
  try { const n = performance.getEntriesByType('navigation')[0]; pageLoad.nav = n ? n.type : ''; } catch (e) { /* unknown */ }
  try { window.addEventListener('pageshow', (e) => { if (e.persisted) pageLoad.restoredAt = Date.now(); }); } catch (e) { /* unknown */ }
  function cacheOf(url) {
    try {
      const e = performance.getEntriesByName(url).pop();
      if (!e) return 'not in the browser\'s list';
      if (e.transferSize === 0 && e.decodedBodySize > 0) return 'the browser\'s SAVED COPY';
      if (e.transferSize > 0) return 'fresh from MiniApps';
      return 'unknown (the browser does not say)';
    } catch (e) { return 'unknown'; }
  }
  function noteSiteHistory(id, url, msgs) {
    if (pageLoad.site && pageLoad.site.id === id && !(pageLoad.restoredAt > pageLoad.site.at)) return; // the first load only
    pageLoad.site = { id, at: Date.now(), url, count: msgs.length, ids: new Set(msgs.map((m) => m.id)), from: cacheOf(url) };
    pageLoad.fresh = null;
    setTimeout(async () => {
      try {
        const data = await rpc('GET', url, undefined, 'no-store');
        const m = extractMessages(data);
        pageLoad.fresh = { at: Date.now(), count: m.length, missing: m.filter((x) => !pageLoad.site.ids.has(x.id)).length };
      } catch (e) { pageLoad.fresh = { error: String(e.message || e).slice(0, 120) }; }
    }, 5000 * TIME_SCALE);
  }
  function pageLoadText() {
    const nav = { navigate: 'opened', reload: 'refreshed', back_forward: 'back/forward or brought back by the browser', prerender: 'prepared ahead' }[pageLoad.nav] || pageLoad.nav || 'unknown';
    const s = pageLoad.site, f = pageLoad.fresh;
    return 'Page load: ' + nav + (pageLoad.restoredAt ? ' · shown again from the browser\'s memory ' + ago(pageLoad.restoredAt) : '') +
      ' · chat history the page loaded: ' + (s ? s.count + ' messages, from ' + s.from + ', ' + ago(s.at) + (pageLoad.restoredAt > s.at ? ' (BEFORE the page was shown again: nothing reloaded since)' : '') : 'not seen') +
      ' · same request straight from MiniApps now: ' + (!s ? '—' : !f ? 'checking…' : f.error ? 'failed (' + f.error + ')' : f.count + ' messages' +
        (f.missing ? ', ' + f.missing + ' of them MISSING from what the page got (the page shows an old copy)' : ', none missing from what the page got'));
  }

  // Messages that arrive over the live connection (history or new replies).
  on('ws', async (d) => {
    await synced;
    let args = null;
    try { args = d.text ? JSON.parse(d.text) : null; } catch (e) { /* ignore */ }
    logSocket(d.dir, d.event, args);
    if (d.dir !== 'in' || !args) return;
    const first = args[0] && typeof args[0] === 'object' ? args[0] : null;
    const chatOf = first && (first.cId || first.conversationId);
    if (chatOf) lastActivity[String(chatOf).toLowerCase()] = Date.now();
    // "ce" = an error writing a reply, e.g. { conversationId, requestId, error, code }.
    if (d.dir === 'in' && chatOf && (d.event === 'ce' || (first.error && first.requestId && !first.payload))) {
      const raw = first.error;
      const text = typeof raw === 'string' ? raw : raw && typeof raw === 'object' ? (raw.message || raw.error || JSON.stringify(raw)) : '';
      lastChatError = chatErrors[String(chatOf).toLowerCase()] = {
        error: String(text || '').slice(0, 200), code: first.code == null ? '' : String(first.code), at: Date.now(),
        helper: helperIds.has(String(chatOf).toLowerCase()),
      };
      return;
    }
    // "cmd" = messages deleted (e.g. replaced by "edit and regenerate"),
    // "cmu" = a message changed (e.g. a plain edit, or a reply regenerated in
    // place). Their old summaries no longer describe the story.
    if (d.dir === 'in' && chatOf && (d.event === 'cmd' || d.event === 'cmu')) {
      const cid = String(chatOf).toLowerCase();
      if (!helperIds.has(cid)) await overwritten(cid, d.event === 'cmd' ? (first.ids || []) : [first.message && first.message.id], d.event === 'cmu');
      return;
    }
    // "pcm" events are pieces of a reply still being written (a few words
    // each), not messages; the finished reply arrives later as "cm".
    if (d.event === 'pcm' || (first && first.tmpO !== undefined)) {
      // Kept so a reply that never finishes can still be used.
      const pm = first && first.payload;
      if (chatOf && pm && typeof pm.text === 'string') {
        const key = String(chatOf).toLowerCase();
        let st = helperStream[key];
        if (!st || st.requestId !== first.requestId) st = helperStream[key] = { requestId: first.requestId, text: '', at: Date.now() };
        if (st.text.length < 400000) st.text += pm.text;
      }
      return;
    }
    let msgs = extractMessages(args);
    let conv = null;
    // Events like { cId, requestId, payload: { …message… } } carry a whole message.
    if (!msgs.length && chatOf && first.payload && typeof first.payload === 'object' && !Array.isArray(first.payload)) {
      const pm = first.payload;
      const text = ownText(textOf(pm));
      const role = roleOf(pm);
      if (text && role !== 'system') {
        msgs = [{ id: String(pm.id || first.tmpId || first.requestId || ('h-' + hashText(text))), role, text, t: Date.parse(pm.createdAt || '') || Date.now(),
          index: typeof pm.index === 'number' ? pm.index : null, version: typeof pm.version === 'number' ? pm.version : 0 }];
        conv = { id: String(chatOf).toLowerCase() };
      }
    }
    if (!msgs.length) return;
    conv = conv || convIdFor('', args && args.length === 1 ? args[0] : args, findMessageArray(args)) || (currentId ? { id: currentId } : null);
    if (!conv) return;
    // Replies of the MiniApps-bot memory keeper are only collected for it.
    if (helperIds.has(conv.id)) { remember(conv.id, msgs); return; }
    setCurrent(conv.id);
    // A single finished AI message means the reply is complete.
    const final = msgs.length === 1 && msgs[0].role === 'assistant';
    await syncChat(conv.id, remember(conv.id, msgs), { final });
  });

  // Messages the user deleted or rewrote: their summaries are dropped; a
  // changed reply (or the reply after a changed message of the user's) is
  // summarised again at the next update.
  async function overwritten(cid, ids, changed) {
    const chat = chats[cid] || (chatIndex.includes(cid) ? await getChat(cid, false) : null);
    // The pinned memory message is not a story message: it is left out (its
    // own loss is noticed when it is next updated); the others still count.
    ids = ids.filter(Boolean).map(String).filter((x) => x !== chat?.pinnedMemoryId);
    if (!chat || !ids.length) return;
    // The story state: go back to before the first reply that is gone or changed (a changed
    // message of the user's takes the reply after it with it).
    if (stateMode(chat)) {
      const set = new Set(ids);
      const seenList = seenMsgs[cid] ? [...seenMsgs[cid].values()] : [];
      if (!changed && seenMsgs[cid]) for (const x of ids) { seenMsgs[cid].delete(x); deletedMsgs.add(x); }
      let at = Math.min(...chat.log.filter((e) => set.has(e.id)).map((e) => e.at));
      if (changed) {
        const i = seenList.findIndex((m) => set.has(m.id) && m.role === 'user');
        const next = i >= 0 ? seenList.slice(i + 1).find((m) => m.role === 'assistant') : null;
        const e = next && chat.log.find((x) => x.id === next.id);
        if (e) at = Math.min(at, e.at);
      }
      if (!Number.isFinite(at)) return;
      rewindToReply(chat, at);
      await saveChat(chat);
      if (cid === currentId) renderPanel();
      return;
    }
    const gone = new Set(ids);
    const hit = chat.log.filter((e) => gone.has(e.id));
    const seen = seenMsgs[cid] ? [...seenMsgs[cid].values()] : [];
    // Deleted messages are forgotten at once, so e.g. "the newest reply" (for
    // Hold back) is never one that no longer exists.
    if (!changed && seenMsgs[cid]) for (const x of ids) { seenMsgs[cid].delete(x); deletedMsgs.add(x); }
    if (changed) {
      // A changed user message: the reply after it is summarised again too.
      const i = seen.findIndex((m) => gone.has(m.id));
      const next = i >= 0 ? seen.slice(i + 1).find((m) => m.role === 'assistant') : null;
      if (next && chat.log.some((e) => e.id === next.id)) gone.add(next.id);
      chat.redo = [...new Set((chat.redo || []).concat([...gone].filter((x) => chat.log.some((e) => e.id === x))))];
    }
    const dropped = chat.log.filter((e) => gone.has(e.id) && (!changed || !chat.redo.includes(e.id)));
    if (!hit.length && !(chat.redo || []).length) return;
    if (dropped.length) {
      for (const e of dropped) markStale(chat, e);
      forget(chat, dropped.map((e) => e.id));
      chat.log = chat.log.filter((e) => !dropped.includes(e));
      for (const c of chat.chapters) if (c.ids) c.ids = c.ids.filter((x) => !gone.has(x));
      if (dropped.some((e) => e.folded)) chat.staleFacts = true;
    }
    chat.processedIds = chat.processedIds.filter((x) => !gone.has(x) || (chat.redo || []).includes(x));
    logJob(chat, { kind: 'check', label: changed ? 'A message was changed: its reply will be summarised again' : 'Removed the summaries of ' + dropped.length + ' deleted message(s)', ok: true, ms: 0 });
    await saveChat(chat);
    if (cid === currentId) renderPanel();
  }

  const sentStats = { sent: 0, withMemory: 0 };
  const sendShapes = [];        // the fields of recent send requests, for Diagnostics
  const lastSentInfo = {};      // chat id -> what the last message carried

  // ---------------------------------------------------------------------------
  // Editing a message on MiniApps: the site jumps the chat while you type (the edit box resizes
  // and the list loses its place), so the line you are writing slides out of view. While a
  // message is being edited, the chat keeps its place and the line being typed stays visible.
  // (Only boxes inside the scrolling chat — the message box at the bottom is left alone.)
  // ---------------------------------------------------------------------------
  const scrollerOf = (node) => {
    for (let n = node && node.parentElement; n && n !== document.body; n = n.parentElement) {
      const o = getComputedStyle(n).overflowY;
      if ((o === 'auto' || o === 'scroll') && n.scrollHeight > n.clientHeight + 4) return n;
    }
    return null;
  };
  const isEditBox = (t) => t && t.id !== 'story-manager-root' && (t.tagName === 'TEXTAREA' || t.isContentEditable) && !!scrollerOf(t);
  // Where the caret is on screen (top and bottom), for a textarea (through a copy of its text) or
  // an editable element (through the selection).
  function caretRect(t) {
    if (t.tagName !== 'TEXTAREA') {
      const sel = window.getSelection();
      if (!sel || !sel.rangeCount) return null;
      const r = sel.getRangeAt(0).getClientRects()[0] || sel.getRangeAt(0).getBoundingClientRect();
      return r && (r.top || r.bottom) ? { top: r.top, bottom: r.bottom } : null;
    }
    const cs = getComputedStyle(t);
    const m = document.createElement('div');
    for (const p of ['boxSizing', 'width', 'paddingTop', 'paddingRight', 'paddingBottom', 'paddingLeft', 'borderTopWidth', 'borderRightWidth', 'borderBottomWidth', 'borderLeftWidth', 'fontFamily', 'fontSize', 'fontWeight', 'fontStyle', 'letterSpacing', 'lineHeight', 'textTransform', 'wordSpacing', 'textIndent', 'tabSize']) m.style[p] = cs[p];
    m.style.cssText += ';position:absolute;visibility:hidden;top:0;left:-9999px;white-space:pre-wrap;word-wrap:break-word;overflow:hidden;';
    m.textContent = t.value.slice(0, t.selectionEnd);
    const mark = document.createElement('span');
    mark.textContent = '​';
    m.append(mark);
    document.body.append(m);
    const y = mark.offsetTop;
    const h = parseFloat(cs.lineHeight) || parseFloat(cs.fontSize) * 1.3 || 20;
    m.remove();
    const box = t.getBoundingClientRect();
    const top = box.top + y - t.scrollTop;
    return { top, bottom: top + h };
  }
  // Scroll the chat just enough for the caret to be visible (above the phone's keyboard too).
  function keepCaretVisible(t, sc) {
    const r = caretRect(t);
    if (!r) return;
    const vv = window.visualViewport;
    const area = sc.getBoundingClientRect();
    const top = Math.max(area.top, vv ? vv.offsetTop : 0) + 8;
    const bottom = Math.min(area.bottom, vv ? vv.offsetTop + vv.height : window.innerHeight) - 12;
    if (r.bottom > bottom) sc.scrollTop += r.bottom - bottom;
    else if (r.top < top) sc.scrollTop -= top - r.top;
  }
  (function editJumpFix() {
    let box = null, sc = null, saved = null;
    const on = () => settings.fixEditJump !== false;
    const settle = () => {
      if (!box || !sc) return;
      // The site moved the chat while handling the keystroke: back to where it was, then the caret into view.
      if (saved != null && Math.abs(sc.scrollTop - saved) > 2) sc.scrollTop = saved;
      keepCaretVisible(box, sc);
      saved = sc.scrollTop;
    };
    document.addEventListener('focusin', (e) => {
      if (!on() || !isEditBox(e.target)) return;
      box = e.target;
      sc = scrollerOf(box);
      sc.style.overflowAnchor = 'none'; // (the browser's own scroll anchoring makes it jump too)
      saved = sc.scrollTop;
      setTimeout(settle, 350); // (after the keyboard opens)
    }, true);
    document.addEventListener('focusout', (e) => {
      if (e.target !== box) return;
      if (sc) sc.style.overflowAnchor = '';
      box = sc = saved = null;
    }, true);
    // Before the site handles a keystroke: where the chat is; after it: put it back if it jumped.
    document.addEventListener('beforeinput', (e) => { if (box && e.target === box && sc) saved = sc.scrollTop; }, true);
    document.addEventListener('input', (e) => { if (box && e.target === box) requestAnimationFrame(() => requestAnimationFrame(settle)); }, true);
    // Moving the caret with taps or arrow keys, and the keyboard opening or closing.
    document.addEventListener('selectionchange', () => { if (box && document.activeElement === box) requestAnimationFrame(() => { if (!box || !sc) return; keepCaretVisible(box, sc); saved = sc.scrollTop; }); });
    if (window.visualViewport) window.visualViewport.addEventListener('resize', () => { if (box) requestAnimationFrame(settle); });
  })();

  // This device's id (never synced), so a story knows which device the user is writing on.
  let deviceId = '';
  const deviceReady = (async () => { deviceId = await Store.get('deviceId', ''); if (!deviceId) { deviceId = 'd' + uuid4().slice(0, 12); await Store.set('deviceId', deviceId); } })();
  // Only the device the user last wrote on updates a story by itself; another device with the
  // story open just loads the synced copy (no double requests, no overwriting each other). A
  // claim older than WRITER_HOURS no longer counts. "Update now" and "Rebuild" work anywhere.
  const WRITER_HOURS = 6;
  const isWriter = (chat) => !chat.writer || chat.writer.device === deviceId || Date.now() - (chat.writer.at || 0) > WRITER_HOURS * 3600000;
  async function claimWriter(chat) {
    await deviceReady;
    if (chat.writer && chat.writer.device === deviceId && Date.now() - chat.writer.at < 600000) return;
    chat.writer = { device: deviceId, at: Date.now() };
    await saveChat(chat);
  }

  on('sent', async (d) => {
    sentStats.sent++;
    if (d.shape) sendShapes.unshift({ at: Date.now(), shape: d.shape, injected: !!d.injected });
    sendShapes.length = Math.min(sendShapes.length, 8);
    if (d.injected) sentStats.withMemory++;
    if (d.conversationId && d.injected) {
      lastSentInfo[d.conversationId] = 'story' + (d.included && d.included.length ? ', ' + d.included.join(', ') : '') +
        ' (' + Number(d.size || 0).toLocaleString() + ' characters)';
    }
    await synced;
    lastSent = d;
    if (!d.conversationId) return;
    const chat = await getChat(d.conversationId, true);
    // What the site sends with a message, for editing the memory message later.
    const sh = d.shape || {};
    if (sh.toolId && sh.modelId) chat.tool = { toolId: sh.toolId, revision: sh.revision || 1, modelId: sh.modelId };
    // The user writes here: this device updates the story from now on.
    await claimWriter(chat);
    if (typeof sh.personaId === 'string' && sh.personaId.length <= 64) chat.personaId = sh.personaId;
    if (!d.edit) chat.sentSinceInject = d.injected ? 1 : chat.sentSinceInject + 1;
    await saveChat(chat);
  });

  on('sendResult', async (d) => {
    await synced;
    let data;
    try { data = JSON.parse(d.text); } catch (e) { return; }
    const id = data.conversationId || (data.conversation && data.conversation.id);
    if (!id || helperIds.has(id)) return;
    setCurrent(id);
    const chat = await getChat(id, true);
    if (lastSent && !lastSent.conversationId) {
      // First message of a brand new chat.
      chat.sentSinceInject += 1;
      await saveChat(chat);
    }
    // The message that carried the memory gets pinned (it then stays in the
    // AI's memory however long the chat gets); the previous one is unpinned.
    if (lastSent && lastSent.injected) {
      const added = Array.isArray(data.addedMessages) ? data.addedMessages : [];
      const mine = added.filter((m) => m && roleOf(m) === 'user').pop();
      const mid = (mine && mine.id) || data.chatMessageId;
      if (mid) pinMemory(chat, String(mid), lastSent.userText);
    }
    waitForReply(id, lastSent && lastSent.userText.replace(MEM_BLOCK_RE, ''));
  });

  // Waits until the story AI is not writing in a chat (MiniApps' run-state,
  // and no live activity for a few seconds), so a pin or an edit never lands
  // while a reply is being written. Gives up after 10 minutes.
  async function waitIdle(cid) {
    for (let i = 0; i < 200; i++) {
      let writing = false;
      try { const r = await rpc('GET', '/chat/' + cid + '/run-state'); writing = !!(r && r.isGenerating); } catch (e) { /* unknown: rely on activity */ }
      if (!writing && Date.now() - (lastActivity[cid] || 0) > 8000 * TIME_SCALE) return true;
      await sleep(3000);
    }
    return false;
  }

  // With a pinned memory message, the memory is kept up to date in that one
  // message (a plain edit: MiniApps' editInPlace, which writes no new reply),
  // so new messages need not carry the memory. On failure, memory goes back
  // to being attached to messages.
  // How big the pinned memory message may be. It starts large so long
  // character entries and more chapters fit; if MiniApps refuses a message
  // that big, the next smaller size is used (and remembered).
  const MEMORY_MESSAGE_SIZES = [Infinity, 120000, 60000, 40000, 24000]; // Infinity: everything, in full
  let memoryMsgSize = MEMORY_MESSAGE_SIZES[0];
  const tokensOf = (chars) => Math.round((chars || 0) / 3.5); // a rough estimate
  function memoryMessageText(chat) {
    const plan = buildPlan(chat, memoryMsgSize);
    if (!plan) return null;
    plan.fillAll = true;
    // The user's own text in this message is from when it was pinned: it was
    // answered long ago, and says so, so the AI does not take it as the latest.
    return composeMemory(plan, '').text + (chat.pinnedMemoryText ? '\n\n' + PINNED_TEXT_LABEL + '\n' + chat.pinnedMemoryText : '');
  }
  // What a smaller pinned message keeps and leaves out, compared with all of it.
  function describeCut(chat, text) {
    const full = [], shortened = [], left = [];
    for (const e of chat.entries) {
      if (text.includes(e.text)) full.push(e.name);
      else if (text.includes('### ' + e.name + ' (') || text.includes('### ' + e.name + '\n')) shortened.push(e.name);
      else left.push(e.name);
    }
    const chFull = chat.chapters.filter((c) => text.includes(c.text)).length;
    const logs = chat.log.slice(-Math.max(Math.max(0, Number(settings.logAttach) || 0), chat.log.filter((e) => e.chapter == null).length));
    const logIn = logs.filter((e) => text.includes(e.text)).length;
    return { full, shortened, left, chapters: chat.chapters.length, chFull, logs: logs.length, logIn };
  }

  const refreshing = {};
  const PINNED_TEXT_LABEL = '(My earlier message from when this note was pinned. It was answered long ago; it is not what happens next.)';
  async function refreshMemoryMessage(chat) {
    if (!settings.memoryMessage || !settings.pinMemory || !chat.pinnedMemoryId || chat.awaitingRebuild) return;
    // Only the device writing the story edits the chat on MiniApps; another device that only shows
    // the synced copy leaves the message alone (an edit there reloads the chat on that device, and two
    // devices on different versions would rewrite it back and forth).
    if (stateMode(chat) && !isWriter(chat)) { pinSkipped++; return; }
    // One at a time per chat; a change meanwhile is picked up right after.
    if (refreshing[chat.id]) { refreshing[chat.id].again = true; return; }
    refreshing[chat.id] = {};
    try {
      await refreshMemoryMessageNow(chat);
    } finally {
      const again = refreshing[chat.id].again;
      delete refreshing[chat.id];
      if (again) schedulePinned(chat, 1000);
    }
  }
  let pinSkipped = 0, pinWrites = 0;
  function pinnedUpToDate(chat) {
    const text = memoryMessageText(chat);
    return !text || (chat.memoryMsgHash === hashText(text) && chat.memoryMsgSynced);
  }
  async function refreshMemoryMessageNow(chat) {
    let text = memoryMessageText(chat);
    if (!text) return;
    if (chat.memoryMsgHash === hashText(text) && chat.memoryMsgSynced) return;
    if (!await waitIdle(chat.id)) return;
    const t0 = Date.now();
    // The message may be gone (deleted, or replaced by "edit and regenerate")
    // or unpinned: then the next message carries the memory and is pinned instead.
    const lost = async (why) => {
      chat.pinnedMemoryId = null;
      chat.memoryMsgSynced = false;
      chat.memoryMsgError = '';
      logJob(chat, { kind: 'pin', label: 'The pinned memory message ' + why + '; your next message carries the memory and is pinned instead', ok: true, ms: Date.now() - t0 });
      await saveChat(chat);
      renderPanel();
    };
    try {
      const pinned = await rpc('GET', '/conversations/' + chat.id + '/messages/pinned');
      const items = pinned && Array.isArray(pinned.items) ? pinned.items : null;
      if (items && !items.some((m) => m && String(m.id) === chat.pinnedMemoryId)) return lost('is no longer pinned (deleted, regenerated or unpinned)');
    } catch (e) { /* checked again by the edit below */ }
    try {
      if (!chat.tool) {
        const conv = await rpc('GET', '/conversations/' + chat.id);
        const toolId = conv && (conv.toolId || (conv.tool && conv.tool.id));
        if (!toolId) throw new Error('could not find which bot this chat uses');
        chat.tool = { toolId, revision: conv.toolRevision || (conv.tool && conv.tool.revision) || 1, modelId: conv.modelId || (conv.model && conv.model.id) || '' };
      }
      for (let attempt = 1; ; attempt++) {
        const body = Object.assign({ toolId: chat.tool.toolId, revision: chat.tool.revision, modelId: chat.tool.modelId, conversationId: chat.id, requestId: uuid4() },
          chat.personaId ? { personaId: chat.personaId } : {},
          { overrideMessageId: chat.pinnedMemoryId, editInPlace: true, elements: [{ type: 'text', text }], language: 'en' });
        try {
          await rpc('POST', '/chat', body);
          break;
        } catch (e) {
          const m = String(e.message || e);
          if (/not found|HTTP 404/i.test(m) || attempt >= 4) throw e;
          if (/HTTP 409|generating/i.test(m)) {
            // The story AI started writing: wait until it is done, then try again.
            if (!await waitIdle(chat.id)) throw e;
            continue;
          }
          // Anything else: never a smaller message (the user wants it whole).
          // Usually a passing hiccup (e.g. MiniApps still logging in): wait, try again.
          logJob(chat, { kind: 'pin', label: 'MiniApps did not take the pinned memory message (' + body.elements[0].text.length.toLocaleString() + ' characters); trying again in full', ok: false, ms: 0, error: m.slice(0, 200) });
          await new Promise((r) => setTimeout(r, 8000 * attempt * TIME_SCALE));
        }
      }
      chat.memoryMsgHash = hashText(text);
      chat.memoryMsgSynced = true;
      chat.memoryMsgAt = Date.now();
      chat.memoryMsgBy = deviceId;
      pinWrites++;
      chat.memoryMsgChars = text.length;
      // Smaller than everything: say what was kept and what was left out.
      chat.memoryMsgCut = memoryMsgSize === Infinity ? null : Object.assign(describeCut(chat, text), { size: memoryMsgSize, chars: text.length,
        error: chat.memoryMsgRefused ? chat.memoryMsgRefused.error : '', at: chat.memoryMsgRefused ? chat.memoryMsgRefused.at : 0 });
      if (memoryMsgSize === Infinity) chat.memoryMsgRefused = null;
      if (chat.memoryMsgCut && chat.memoryMsgCut.left.length + chat.memoryMsgCut.shortened.length + (chat.memoryMsgCut.chapters - chat.memoryMsgCut.chFull) > 0 && chat.memoryMsgRefused && Date.now() - chat.memoryMsgRefused.at < 120000) {
        toast('MiniApps refused the full memory message, so a smaller one is pinned. Open 📖 to see what was left out.', true);
      }
      chat.memoryMsgError = '';
      logJob(chat, { kind: 'pin', label: 'Updated the pinned memory message (' + text.length.toLocaleString() + ' characters)', ok: true, ms: Date.now() - t0 });
    } catch (e) {
      const msg = String(e.message || e).slice(0, 160);
      if (/not found|HTTP 404/i.test(msg)) return lost('no longer exists');
      if (chat.memoryMsgError !== msg) toast('Could not update the pinned memory message: ' + msg + '. The memory is attached to your messages instead.', true);
      chat.memoryMsgSynced = false;
      chat.memoryMsgError = msg;
      logJob(chat, { kind: 'pin', label: 'Updating the pinned memory message', ok: false, ms: Date.now() - t0, error: msg });
    }
    await saveChat(chat);
    renderPanel();
  }

  function memoryInMessage(chat) {
    return !!(settings.memoryMessage && settings.pinMemory && chat.pinnedMemoryId && chat.memoryMsgSynced);
  }

  // MiniApps (PRO) keeps pinned messages in the AI's memory permanently, with
  // at most 2 pins per chat. Story Manager uses one of them for the newest
  // message that carries the memory, and never touches the user's own pins.
  async function pinMemory(chat, mid, userText) {
    if (!settings.pinMemory || chat.pinnedMemoryId === mid) return;
    if (!await waitIdle(chat.id)) return;
    const old = chat.pinnedMemoryId;
    const pin = (m) => rpc('POST', '/chat-messages/' + chat.id + '/' + m + '/pin', {});
    const unpin = (m) => rpc('POST', '/chat-messages/' + chat.id + '/' + m + '/unpin', {}).catch(() => {});
    try {
      try {
        await pin(mid);
      } catch (e) {
        // Both pin slots taken: free ours first, then try again.
        if (!old) throw e;
        await unpin(old);
        await pin(mid);
      }
      if (old) await unpin(old);
      chat.pinnedMemoryId = mid;
      // The text the user wrote in it (kept when the memory in it is updated).
      chat.pinnedMemoryText = ownText(userText);
      chat.memoryMsgSynced = true;
      chat.memoryMsgHash = '';
      chat.pinError = '';
      logJob(chat, { kind: 'pin', label: 'Pinned the newest memory message' + (old ? ' (unpinned the previous one)' : ''), ok: true, ms: 0 });
    } catch (e) {
      const msg = String(e.message || e).slice(0, 160);
      if (chat.pinError !== msg) toast('Could not pin the memory message: ' + msg + '. (Pinning needs MiniApps PRO and a free pin slot.)', true);
      chat.pinError = msg;
      logJob(chat, { kind: 'pin', label: 'Pinning the memory message', ok: false, ms: 0, error: msg });
    }
    await saveChat(chat);
  }

  // Compares the summaries with the replies actually in the chat (from a
  // read of the whole chat). A summary whose reply is gone (redone or
  // deleted while Story Manager was not watching) is handled like a deleted
  // reply: removed, and what only it said is corrected at the next update.
  // Returns how many were removed, or -1 if the read looked incomplete.
  function reconcile(chat, msgs) {
    const here = new Set(msgs.map((m) => m.id));
    // The bot's greeting is not a story reply: no summary for it.
    chat.greetingId = greetingOf(msgs);
    if (chat.greetingId && chat.log.some((e) => e.id === chat.greetingId)) {
      chat.log = chat.log.filter((e) => e.id !== chat.greetingId);
      logJob(chat, { kind: 'check', label: 'Removed the summary of the bot\'s greeting (it is not part of the story)', ok: true, ms: 0 });
    }
    chat.knownMessages = msgs.length;
    chat.knownReplies = msgs.filter((m) => m.role === 'assistant').length;
    chat.fullCheckAt = Date.now();
    // A continued chat starts with the old chat's summaries: those stay.
    if (chat.continuedFrom && !chat.inheritedMarked) {
      const first = chat.log.findIndex((e) => here.has(e.id));
      chat.log.forEach((e, i) => { if (first < 0 || i < first) e.inherited = true; });
      chat.inheritedMarked = true;
    }
    const gone = chat.log.filter((e) => !e.inherited && !here.has(e.id));
    const own = chat.log.filter((e) => !e.inherited).length;
    // A read that misses many replies is more likely incomplete than right.
    if (gone.length && (gone.length > Math.max(10, own * 0.2))) {
      logJob(chat, { kind: 'check', label: 'Checked the whole chat: ' + gone.length + ' summaries have no reply in it — too many to be redone replies, so nothing was removed (the chat may not have loaded fully)', ok: false, ms: 0 });
      return -1;
    }
    if (!gone.length) return 0;
    for (const e of gone) markStale(chat, e);
    forget(chat, gone.map((e) => e.id));
    const ids = new Set(gone.map((e) => e.id));
    chat.log = chat.log.filter((e) => !ids.has(e.id));
    for (const c of chat.chapters) if (c.ids) c.ids = c.ids.filter((x) => !ids.has(x));
    chat.processedIds = chat.processedIds.filter((x) => !ids.has(x));
    logJob(chat, { kind: 'check', label: 'Checked the whole chat: removed ' + gone.length + ' summar' + (gone.length === 1 ? 'y' : 'ies') + ' of replies that are no longer in it (redone or deleted); the memory is corrected at the next update', ok: true, ms: 0 });
    return gone.length;
  }

  // Once per page load for each story opened: read the whole chat, compare,
  // and correct the memory if summaries of vanished replies were found.
  const fullChecked = new Set();
  async function fullCheck(id) {
    if (fullChecked.has(id) || helperIds.has(id)) return;
    const chat = await getChat(id, false);
    if (!chat || !chat.enabled || !chat.log.length || stateMode(chat)) return; // (State: deleted or changed replies are a rewind)
    if (busy[id]) { setTimeout(() => fullCheck(id), 20000 * TIME_SCALE); return; }
    fullChecked.add(id);
    let msgs;
    try { msgs = await fetchMessages(id, { mode: 'full' }); } catch (e) { fullChecked.delete(id); return; }
    if (!msgs.length || busy[id]) { fullChecked.delete(id); return; }
    const removed = reconcile(chat, msgs);
    await saveChat(chat);
    if (id === currentId) renderPanel();
    if (removed > 0) {
      toast('Removed ' + removed + ' summar' + (removed === 1 ? 'y' : 'ies') + ' of replies no longer in this chat; correcting the memory…');
      updateMemory(id, msgs).catch(() => {});
    }
  }

  function setCurrent(id) {
    if (!id || id === currentId || helperIds.has(id)) return;
    currentId = id;
    // Only the open story is loaded (the others when they are opened).
    ready.then(() => getChat(id, false)).then((c) => { if (c && currentId === id) { publishInjectMap(); renderPanel(); setStatus(); } }).catch(() => {});
    renderPanel();
    setStatus();
    runSync().catch(() => {}); // the other device may have a newer memory of this chat
    // After the sync (which may bring a newer memory), compare with the whole chat.
    setTimeout(() => ready.then(() => fullCheck(id)).catch(() => {}), 10000 * TIME_SCALE);
    // Older chapters' short versions, a few each time a story is opened, so
    // they do not wait for the next reply.
    setTimeout(() => ready.then(() => { const c = chats[id]; if (currentId === id && !anyBusy() && !(c && stateMode(c) && !isWriter(c))) return runShortenChapters(id, SHORTEN_PER_UPDATE); }).catch(() => {}), 40000 * TIME_SCALE);
  }

  // Single-page app: also pick the chat id up from the address bar.
  let lastHref = '';
  let chatPathShape = '';
  Promise.resolve(Store.get('chatPathShape', '')).then((v) => { if (v && !chatPathShape) chatPathShape = v; }).catch(() => {});
  // The address of a chat: shaped like the chats opened before (with this bot's name in it when the shape has one).
  function chatPath(id, slug) {
    if (chatPathShape) {
      const parts = chatPathShape.split('/');
      if (slug && parts.length > 3 && parts.indexOf('{id}') > 1 && !/^(c|chats?)$/i.test(parts[1])) parts[1] = slug;
      return parts.join('/').replace('{id}', id);
    }
    return slug ? '/' + slug + '/c/' + id : '/c/' + id;
  }
  setInterval(() => {
    if (location.href === lastHref) return;
    lastHref = location.href;
    const m = location.href.match(UUID_RE);
    // How MiniApps' chat addresses look (learned from real ones), to open a chat Story Manager made.
    if (m && location.pathname.includes(m[0])) { const t = location.pathname.replace(m[0], '{id}'); if (t !== chatPathShape) { chatPathShape = t; Store.set('chatPathShape', t).catch(() => {}); } }
    if (m) synced.then(() => setCurrent(m[0].toLowerCase()));
    // A page without a chat (e.g. MiniApps' new-chat page): the panel must not go on showing the
    // last chat as if it were this one.
    else { try { renderPanel(true); setStatus(); } catch (e) { /* the panel is not set up yet */ } }
  }, 1000);

  // ---------------------------------------------------------------------------
  // User interface
  // ---------------------------------------------------------------------------

  let root = null;
  let ui = {};
  let tab = 'memory';
  let memTab = 'story'; // Memory: Story / Chapters / Characters
  // Tests show all three at once (as before the tabs).
  const allMemTabs = (() => { try { return localStorage.getItem('smx:allMemTabs') === '1'; } catch (e) { return false; } })();

  const CSS = `
    :host { all: initial; }
    * { box-sizing: border-box; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; }
    .fab { position: fixed; bottom: 92px; z-index: 2147483646; width: 46px; height: 46px; border-radius: 50%;
      border: none; background: #5b4bdb; color: #fff; font-size: 22px; box-shadow: 0 4px 14px rgba(0,0,0,.35);
      display: flex; align-items: center; justify-content: center; cursor: pointer; -webkit-tap-highlight-color: transparent; }
    .fab.right { right: 12px; } .fab.left { left: 12px; }
    .fab.top-right { right: 12px; top: 120px; bottom: auto; } .fab.top-left { left: 12px; top: 120px; bottom: auto; }
    .fab.middle-right { right: 6px; top: 45%; bottom: auto; }
    .fab.typing { display: none; }
    .fab .dot { position: absolute; top: 2px; right: 2px; width: 12px; height: 12px; border-radius: 50%; border: 2px solid #fff; display: none; }
    .fab.busy .dot { display: block; background: #f5b400; animation: pulse 1s infinite; }
    .fab.err .dot { display: block; background: #e5484d; }
    /* "Rebuild recommended": a bigger badge, so the ↻ in it can be seen. */
    .fab.rebuild .dot { display: flex; align-items: center; justify-content: center; top: -4px; right: -4px; width: 20px; height: 20px; background: #e5484d; }
    .fab.rebuild .dot::after { content: '↻'; font-size: 14px; font-weight: 700; line-height: 1; color: #fff; }
    .fab.off { background: #777; }
    @keyframes pulse { 50% { opacity: .3; } }
    .panel { position: fixed; z-index: 2147483647; inset: 10px; max-width: 560px; margin: 0 auto; background: #16161d; color: #ececf1;
      border-radius: 14px; box-shadow: 0 10px 40px rgba(0,0,0,.6); display: none; flex-direction: column; overflow: hidden; font-size: 14px; }
    .panel.open { display: flex; }
    header { display: flex; align-items: center; gap: 8px; padding: 12px 14px; background: #20202b; }
    header h1 { flex: 1; font-size: 16px; margin: 0; font-weight: 600; }
    .x { background: none; border: none; color: #ccc; font-size: 24px; line-height: 1; padding: 0 4px; }
    nav { display: flex; background: #20202b; }
    nav button { flex: 1; background: none; border: none; color: #aaa; padding: 10px; font-size: 14px; border-bottom: 2px solid transparent; }
    nav button.on { color: #fff; border-bottom-color: #7c6cff; }
    nav.subtabs { margin: 8px 0 4px; border-radius: 6px; position: sticky; top: 0; z-index: 1; }
    nav.subtabs button { padding: 8px 4px; font-size: 13px; }
    .body { flex: 1; overflow-y: auto; padding: 14px; -webkit-overflow-scrolling: touch; }
    label { display: block; margin: 12px 0 4px; color: #b9b9c6; font-size: 13px; }
    .row { display: flex; align-items: center; gap: 8px; margin: 8px 0; }
    .row label { margin: 0; flex: 1; color: #ececf1; font-size: 14px; }
    textarea, input, select { width: 100%; background: #0e0e13; color: #ececf1; border: 1px solid #33334a; border-radius: 8px;
      padding: 8px 10px; font-size: 14px; }
    textarea { min-height: 90px; resize: vertical; font-family: ui-monospace, Menlo, monospace; font-size: 12.5px; line-height: 1.4; }
    textarea.mem { min-height: 260px; }
    textarea.log { min-height: 200px; }
    textarea.entry { min-height: 180px; }
    details.entrybox { background: #0e0e13; border: 1px solid #33334a; border-radius: 8px; padding: 8px 10px; margin: 6px 0; }
    details.entrybox summary { cursor: pointer; font-weight: 600; }
    input[type=checkbox] { width: 22px; height: 22px; flex: none; }
    .btns { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 10px; }
    .btn { background: #2c2c3c; color: #fff; border: none; border-radius: 8px; padding: 9px 12px; font-size: 14px; }
    .btn.primary { background: #5b4bdb; }
    .btn:disabled { opacity: .5; }
    .status { background: #0e0e13; border-radius: 8px; padding: 8px 10px; color: #b9b9c6; font-size: 12.5px; line-height: 1.5; }
    .status b { color: #ececf1; }
    .error { color: #ff8a8d; }
    .hint { color: #8a8a99; font-size: 12px; margin-top: 4px; line-height: 1.4; }
    .toast { position: fixed; left: 50%; transform: translateX(-50%); bottom: 150px; z-index: 2147483647; background: #2c2c3c; color: #fff;
      padding: 10px 14px; border-radius: 10px; max-width: 90vw; font-size: 13px; box-shadow: 0 4px 14px rgba(0,0,0,.4); }
    .toast.bad { background: #6b1f22; }
    .empty { color: #8a8a99; text-align: center; padding: 30px 10px; line-height: 1.5; }
  `;

  function el(tag, attrs, ...kids) {
    const e = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (k === 'class') e.className = v;
      else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
      else if (v !== undefined && v !== null && v !== false) e.setAttribute(k, v === true ? '' : v);
    }
    for (const kid of kids.flat()) if (kid !== null && kid !== undefined) e.append(kid);
    return e;
  }

  function buildUI() {
    if (root) return;
    const host = el('div', { id: 'story-manager-root' });
    // A zero-size fixed box: the button and panel never change the page's own
    // layout or scrolling (which could push the site's top bar off screen).
    host.style.cssText = 'position:fixed!important;top:0;left:0;width:0;height:0;overflow:visible;z-index:2147483647;';
    document.documentElement.appendChild(host);
    // Keep the button on screen even if the site rebuilds its page.
    setInterval(() => { if (!host.isConnected) document.documentElement.appendChild(host); }, 2000);
    root = host.attachShadow({ mode: 'open' });
    root.append(el('style', {}, CSS));
    ui.fab = el('button', { class: 'fab ' + settings.buttonSide, title: 'Story Manager', onclick: () => togglePanel() }, '📖', el('span', { class: 'dot' }));
    // Out of the way while the user types or edits on the site (a text box
    // has focus, or the on-screen keyboard is open): it would cover the
    // site's own buttons.
    const typingOnSite = () => {
      const a = document.activeElement;
      const field = !!(a && a !== document.body && a.id !== 'story-manager-root' &&
        (/^(TEXTAREA|INPUT|SELECT)$/.test(a.tagName) || a.isContentEditable));
      const vv = window.visualViewport;
      const keyboard = !!(vv && vv.height < window.innerHeight * 0.75);
      // (Touch screens only: on a computer the button never covers the message box.)
      const touch = !!(window.matchMedia && window.matchMedia('(pointer: coarse)').matches);
      ui.fab.classList.toggle('typing', touch && (field || keyboard) && !(ui.panel && ui.panel.classList.contains('open')));
    };
    document.addEventListener('focusin', typingOnSite, true);
    document.addEventListener('focusout', () => setTimeout(typingOnSite, 50), true);
    if (window.visualViewport) window.visualViewport.addEventListener('resize', typingOnSite);
    ui.body = el('div', { class: 'body' });
    ui.tabs = {
      memory: el('button', { onclick: () => { tab = 'memory'; renderPanel(true); } }, 'Memory'),
      settings: el('button', { onclick: () => { tab = 'settings'; renderPanel(true); } }, 'Settings'),
    };
    ui.panel = el('div', { class: 'panel' },
      el('header', {}, el('h1', {}, '📖 Story Manager'), el('button', { class: 'x', onclick: () => togglePanel(false) }, '×')),
      el('nav', {}, ui.tabs.memory, ui.tabs.settings),
      ui.body);
    root.append(ui.fab, ui.panel);
    setStatus();
    setTimeout(prerenderPanel, 3000); // draw the panel ahead of time, once the page has settled
  }

  // Focusing a text box (or the keyboard opening) makes mobile browsers scroll
  // the whole page, which pushes the site's top bar and message box off
  // screen. Remember where the page was and put it back when the panel closes.
  let pageScroll = null;

  function scrollState() {
    const se = document.scrollingElement || document.documentElement;
    return { x: window.scrollX, y: window.scrollY, html: se ? se.scrollTop : 0, body: document.body ? document.body.scrollTop : 0 };
  }

  function restoreScroll(st) {
    if (!st) return;
    const se = document.scrollingElement || document.documentElement;
    if (window.scrollX !== st.x || window.scrollY !== st.y) window.scrollTo(st.x, st.y);
    if (se && se.scrollTop !== st.html) se.scrollTop = st.html;
    if (document.body && document.body.scrollTop !== st.body) document.body.scrollTop = st.body;
  }

  function togglePanel(open) {
    const want = open === undefined ? !ui.panel.classList.contains('open') : open;
    if (want && !ui.panel.classList.contains('open')) pageScroll = scrollState();
    ui.panel.classList.toggle('open', want);
    if (want) {
      // Already drawn in the background (see renderPanel): just show it; otherwise draw now.
      if (panelDirty || !ui.body.firstChild) renderPanel(true);
    } else {
      const active = root.activeElement;
      if (active && active.blur) active.blur();
      const st = pageScroll;
      // Again after the keyboard has finished closing.
      restoreScroll(st);
      setTimeout(() => restoreScroll(st), 150);
      setTimeout(() => restoreScroll(st), 600);
    }
  }

  function toast(msg, bad) {
    if (!root) { console.log('[Story Manager]', msg); return; }
    const t = el('div', { class: 'toast' + (bad ? ' bad' : '') }, msg);
    root.append(t);
    setTimeout(() => t.remove(), bad ? 6000 : 3000);
  }

  function setStatus() {
    if (!ui.fab) return;
    const chat = currentId && chats[currentId];
    ui.fab.classList.toggle('busy', !!(currentId && busy[currentId]));
    ui.fab.classList.toggle('err', !!(chat && chat.lastError && !busy[currentId]));
    ui.fab.classList.toggle('rebuild', !!(chat && !chat.lastError && rebuildDue(chat)));
    ui.fab.classList.toggle('off', !!(chat && !chat.enabled));
  }

  // A live "… ago" in the panel: it shows the CURRENT value of a chat's time
  // (e.g. when the pinned message was last updated), re-read every 15 seconds
  // and whenever a job changes it, so it never shows a time from before.
  function agoEl(chat, field) {
    return el('span', { 'data-ago-chat': chat.id, 'data-ago-field': field }, ago(chat[field]));
  }
  function refreshAgo() {
    if (!root) return;
    for (const sp of root.querySelectorAll('[data-ago-field]')) {
      const c = chats[sp.getAttribute('data-ago-chat')];
      if (c) sp.textContent = ago(c[sp.getAttribute('data-ago-field')]);
    }
  }
  setInterval(refreshAgo, 15000);

  function ago(ts) {
    if (!ts) return 'never';
    const s = Math.round((Date.now() - ts) / 1000);
    if (s < 60) return 'just now';
    if (s < 3600) return Math.round(s / 60) + ' min ago';
    if (s < 86400) return Math.round(s / 3600) + ' h ago';
    return new Date(ts).toLocaleDateString();
  }

  // Re-render only when forced or when the user is not typing in the panel.
  // The panel is drawn ahead of time while it is closed, when the browser is idle, so opening
  // it is instant; anything that changes the memory marks it to be drawn again.
  let panelDirty = true;
  let prerenderQueued = false;
  function prerenderPanel() {
    if (prerenderQueued || !ui.panel) return;
    prerenderQueued = true;
    const idle = window.requestIdleCallback || ((f) => setTimeout(f, 1500));
    idle(() => {
      prerenderQueued = false;
      if (!ui.panel || ui.panel.classList.contains('open') || !panelDirty) return;
      drawPanel();
    }, { timeout: 8000 });
  }
  function renderPanel(force) {
    if (!ui.panel) return;
    if (!ui.panel.classList.contains('open')) { panelDirty = true; prerenderPanel(); return; }
    drawPanel(force);
  }
  function drawPanel(force) {
    const active = root.activeElement;
    if (!force && active && /TEXTAREA|INPUT|SELECT/.test(active.tagName)) return;
    ui.tabs.memory.classList.toggle('on', tab === 'memory');
    ui.tabs.settings.classList.toggle('on', tab === 'settings');
    // Sections the user opened stay open when the panel is redrawn (updates
    // and background checks redraw it often).
    const keyOf = (d) => { const sm = d.querySelector(':scope > summary'); return sm ? sm.textContent.split(' · ')[0].replace(/^★ /, '') : ''; };
    const opened = new Set([...ui.body.querySelectorAll('details[open]')].map(keyOf).filter(Boolean));
    ui.body.replaceChildren(...(keeperOut ? [el('div', { class: 'error', style: 'margin-bottom:8px' }, keeperOutText())] : []), tab === 'memory' ? memoryView() : settingsView());
    panelDirty = false;
    if (opened.size) for (const d of ui.body.querySelectorAll('details')) if (opened.has(keyOf(d))) d.open = true;
  }

  // Choosing the files and importing: bot = an existing chat's id (its bot) or a bot found by its page.
  function pickAndImport(bot, pathOf, note) {
    const pick = el('input', { type: 'file', accept: '.txt,.md,text/plain,text/markdown', multiple: true });
    pick.onchange = async () => {
      if (!pick.files || !pick.files.length) return;
      if (!confirm('Import ' + pick.files.length + ' file' + (pick.files.length === 1 ? '' : 's') + '? Story Manager reads the story (one keeper request per part, a few minutes for a long story), builds its memory, then starts a new chat with this bot that continues it. ' + (note || ''))) return;
      try {
        toast('Reading the story… (keep this page open)');
        const id = await importStory(bot, pick.files);
        location.href = pathOf(id);
      } catch (e) {
        toast(e.stopped ? 'Import stopped.' : 'Could not import the story: ' + (e.message || e), !e.stopped);
      }
    };
    pick.click();
  }
  // Choosing reference files and what each one is, then reading them. target: an existing chat
  // (its memory gets them) or { bot, pathOf } for a new story with them.
  function pickReference(target) {
    if (target.chat && !location.href.toLowerCase().includes(target.chat.id)) { toast('This story\'s chat is not the one open. Open its chat first, or start a new story from the bot\'s page.', true); return; }
    const pick = el('input', { type: 'file', accept: '.txt,.md,text/plain,text/markdown', multiple: true });
    pick.onchange = async () => {
      const files = [...(pick.files || [])].filter((f) => /\.(txt|md)$/i.test(f.name)).sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
      if (!files.length) return;
      const rows = files.map((f) => {
        const type = el('select', {}, ...Object.entries(REF_TYPES).map(([k, v]) => el('option', { value: k }, v)));
        const mine = el('input', { type: 'checkbox' });
        const help = el('div', { class: 'hint' }, REF_TYPE_HELP[type.value]);
        type.onchange = () => { mine.checked = type.value === 'rules' || type.value === 'both' || type.value === 'prompt'; help.textContent = REF_TYPE_HELP[type.value]; };
        return { f, type, mine, node: el('div', { class: 'entrybox' }, el('b', {}, f.name + ' (' + Math.round(f.size / 1000) + 'k)'), type, help,
          el('label', {}, mine, ' Written by me (my own plans, my AU) — comes before the original')) };
      });
      const opening = target.chat ? null : el('textarea', { rows: 4, placeholder: 'Your first message: how the story begins' });
      const close = () => overlay.remove();
      const overlay = el('div', { class: 'panel', style: 'display:block;overflow:auto;padding:14px;z-index:2147483647' },
        el('h1', {}, '📚 Reference files'),
        el('div', { class: 'hint' }, 'Choose what each file is. The description under each choice says what happens to it. Tick "Written by me" for your own creations: what they say happens later counts as your plans, which come before an original story.'),
        ...rows.map((r) => r.node),
        opening ? el('label', {}, 'How the story begins') : null, opening,
        el('div', { class: 'btns' },
          el('button', { class: 'btn primary', onclick: async () => {
            if (opening && !opening.value.trim()) { toast('Write your first message first', true); return; }
            const list = [];
            for (const r of rows) list.push({ name: r.f.name, type: r.type.value, mine: r.mine.checked, text: await r.f.text() });
            close();
            await runReferenceImport(target, list, opening ? opening.value.trim() : null);
          } }, target.chat ? 'Read them into this story' : 'Read them and start the story'),
          el('button', { class: 'btn', onclick: close }, 'Cancel')));
      root.append(overlay);
    };
    pick.click();
  }
  // A bar that stays on screen while reference files are read: which document and part, when that
  // part was started, and a running clock (so it is plain that it is still working).
  function referenceProgress() {
    const text = el('div', {});
    const clock = el('div', { class: 'hint' });
    const bar = el('div', { style: 'position:fixed;left:10px;right:10px;bottom:10px;max-width:560px;margin:0 auto;z-index:2147483647;background:#20202b;color:#ececf1;border:1px solid #5b4bdb;border-radius:10px;padding:10px 12px;box-shadow:0 4px 14px rgba(0,0,0,.4)' },
      el('b', {}, '📚 Reading the reference files — keep this page open'), text, clock);
    root.append(bar);
    const t0 = Date.now();
    let partAt = t0;
    const mmss = (ms) => { const sec = Math.floor(ms / 1000); return Math.floor(sec / 60) + ':' + String(sec % 60).padStart(2, '0'); };
    const tick = () => { clock.textContent = 'This part: ' + mmss(Date.now() - partAt) + ' · all together: ' + mmss(Date.now() - t0); };
    const timer = setInterval(tick, 1000);
    return {
      step(x) {
        partAt = Date.now();
        text.textContent = 'Document ' + x.doc + ' of ' + x.docs + ': ' + x.name + ' — part ' + x.part + ' of ' + x.parts + ' — started at ' + new Date(partAt).toLocaleTimeString();
        tick();
      },
      say(t) { text.textContent = t; tick(); },
      done() { clearInterval(timer); bar.remove(); },
    };
  }
  async function runReferenceImport(target, list, opening) {
    const t0 = Date.now();
    const prog = referenceProgress();
    if (target.chat) {
      const chat = target.chat;
      if (busy[chat.id]) { toast('The story is being updated right now — try again in a moment', true); return; }
      busy[chat.id] = true; stopRequested[chat.id] = false; keepAwake(true); setStatus();
      try {
        await importReference(chat, list, (x) => prog.step(x));
        logJob(chat, { kind: 'update', label: 'Read the reference files (' + list.map((f) => f.name).join(', ') + ')', ok: true, ms: Date.now() - t0 });
        toast('Reference files read. See the 📚 Reference tab.');
      } catch (e) {
        logJob(chat, { kind: 'update', label: 'Reading the reference files', ok: false, ms: Date.now() - t0, error: String(e.message || e).slice(0, 200) });
        toast(e.stopped ? 'Stopped. What was read is kept; add the same files again to go on.' : 'Could not read the reference files: ' + (e.message || e) + ' — what was read is kept; add the same files again to go on.', !e.stopped);
      } finally {
        prog.done();
        busy[chat.id] = false; if (!anyBusy()) keepAwake(false); setStatus();
        await saveChat(chat);
        renderPanel(true);
        schedulePinned(chat, 1000);
      }
      return;
    }
    // A new story: the memory is built in a working copy, then a new chat starts with it pinned.
    const id = 'import-' + uuid4();
    const imp = Object.assign(newChat(id), { format: 'state', enabled: true, setupCast: { text: '', cast: [], imported: true } });
    chats[id] = imp;
    keepAwake(true);
    try {
      await importReference(imp, list, (x) => prog.step(x));
      prog.say('All read — starting the new chat…');
      const newId = await continueInNewChat(imp, Object.assign({ opening }, typeof target.bot === 'string' ? { botChatId: target.bot } : { tool: target.bot }));
      location.href = target.pathOf(newId);
    } catch (e) {
      toast(e.stopped ? 'Stopped.' : 'Could not start the story: ' + (e.message || e), !e.stopped);
    } finally {
      prog.done();
      if (!anyBusy()) keepAwake(false);
      delete chats[id];
    }
  }
  // The Reference tab: the steering, the files, and the outline with every event's mark (tap to change).
  function referenceView(chat) {
    const box = el('div');
    const draw = () => {
      if (!hasRef(chat)) { box.replaceChildren(el('div', { class: 'hint' }, 'No reference files yet.')); return; }
      const ref = chat.reference;
      const p = refPosition(ref);
      const steer = el('select', { onchange: async () => { ref.steer = steer.value; await saveChat(chat); toast('Steering: ' + REF_STEER[ref.steer]); } },
        ...Object.entries(REF_STEER).map(([k, v]) => el('option', { value: k, selected: (ref.steer || 'adaptive') === k }, v + (k === 'adaptive' ? ' (default)' : ''))));
      const eventRow = (e) => {
        const sel = el('select', { onchange: async () => { setRefStatus(chat, e.id, sel.value); await saveChat(chat); draw(); } },
          ...Object.entries(REF_STATUS).map(([k, v]) => el('option', { value: k, selected: e.status === k }, v)));
        return el('details', { class: 'entrybox' }, el('summary', {}, REF_STATUS[e.status] + ' ' + e.title + (e.by === 'user' ? ' (you)' : '')),
          el('div', {}, refEventText(e)), e.note ? el('div', { class: 'hint' }, e.note) : null, sel);
      };
      const arcBox = (a, tag) => el('details', { class: 'entrybox', open: tag === 'now' }, el('summary', {}, (tag === 'now' ? '▶ ' : tag === 'next' ? '→ ' : '') + a.title + ' · ' + refEvents(ref, a).filter((e) => !REF_OPEN.has(e.status)).length + '/' + a.events.length),
        a.summary ? el('div', { class: 'hint' }, a.summary) : null, ...refEvents(ref, a).map(eventRow));
      box.replaceChildren(
        el('label', {}, 'How closely the story follows the reference storyline'), steer,
        el('div', { class: 'hint' }, 'Files: ' + ref.files.map((f) => f.name + ' — ' + REF_TYPES[f.type] + (f.mine ? ', yours' : '') + (f.done < f.parts ? ' (' + f.done + ' of ' + f.parts + ' parts read: add it again to go on)' : '')).join(' · ')),
        ...p.arcs.map((a, i) => arcBox(a, i === p.cur ? 'now' : i === p.cur + 1 ? 'next' : '')),
        ...(p.plans.length ? [el('label', {}, 'Your plans'), ...p.plans.map((a) => arcBox(a, 'now'))] : []),
        el('div', { class: 'btns' }, el('button', { class: 'btn', onclick: () => pickReference({ chat }) }, '📚 Add more reference files')));
    };
    draw();
    return box;
  }
  // A bot's own page (no chat yet): start a new story with this bot from an imported story.
  const botPages = {}; // slug → { tool } once checked (tool null: not a bot)
  function botPageView(slug, tool) {
    return el('div', { class: 'status' },
      el('b', {}, 'A new story with ' + (tool.title || 'this bot')),
      el('div', {}, 'Import a story you have as .txt or .md files (one or several, read in name order). Story Manager reads it into the story memory, then starts a new chat with this bot that carries on from where the story ends — with the memory pinned in it.'),
      el('div', { class: 'btns' }, el('button', { class: 'btn primary', onclick: () => pickAndImport(tool, (id) => chatPath(id, slug), '') }, 'Import a story (.txt / .md)'),
        el('button', { class: 'btn', onclick: () => pickReference({ bot: tool, pathOf: (id) => chatPath(id, slug) }) }, '📚 Start a story with reference files')),
      el('div', { class: 'hint' }, 'Tip: change "Y/N" and similar to your own name in the files first. The new chat uses your default persona.'));
  }

  function memoryView() {
    // A bot's own page: a new story with it (not the last chat's memory) — once MiniApps has
    // confirmed the address is a bot (other one-word pages show the usual view).
    const slug = botPageSlug();
    if (slug && !storageFailed) {
      const known = botPages[slug];
      if (known && known.tool) return botPageView(slug, known.tool);
      if (!known) {
        botPages[slug] = { checking: true };
        toolBySlug(slug).then((tool) => { botPages[slug] = { tool }; if (botPageSlug() === slug) renderPanel(true); }).catch(() => { botPages[slug] = { tool: null }; });
      }
    }
    if (storageFailed) return el('div', { class: 'status' }, el('div', { class: 'error' }, '⚠ Story Manager could not read its saved data from Tampermonkey this time, so it is paused to keep your memory safe. Reload the page.'));
    // The page shows a helper chat (Story Manager never makes those "current").
    const onPage = ((location.href.match(UUID_RE) || [])[0] || '').toLowerCase();
    const chat = onPage && helperIds.has(onPage) ? (chats[onPage] || newChat(onPage)) : currentId && chats[currentId];
    // The open chat (or the current one) has no memory loaded yet: load it.
    const want = !chat && (onPage && !helperIds.has(onPage) ? onPage : currentId);
    if (want) {
      getChat(want, true).then((c) => {
        if (!c) return;
        if (!currentId || currentId === want || onPage === want) { currentId = want; renderPanel(true); setTimeout(() => fullCheck(want).catch(() => {}), 10000 * TIME_SCALE); }
        fetchMessages(want, { mode: 'since' }).then((msgs) => syncChat(want, msgs, { final: true })).catch(() => {});
      }).catch(() => {});
    }
    if (!chat) {
      return el('div', {},
        el('div', { class: 'empty' }, 'Open a chat (or send a message) and its story memory will appear here.'),
        diagnosticsBox());
    }
    if (helperIds.has(chat.id)) {
      return el('div', {},
        el('div', { class: 'status' }, el('b', {}, 'This is one of Story Manager\'s helper chats.'),
          el('div', {}, 'Story Manager sends its summary requests here; it is not one of your stories. Open your story chat to see its memory.'),
          toolCache && chat.tool && toolCache.id === chat.tool.toolId || toolCache && storyTool(toolCache.id)
            ? el('div', { class: 'error' }, '⚠ Your memory keeper is the same bot you write stories with, so MiniApps may open these helper chats as your latest chat with it. Pick a different bot in Settings → MiniApps bot.') : null,
          el('div', { class: 'btns' }, el('button', { class: 'btn primary', onclick: () => {
            const latest = Object.entries(chatMeta).filter(([id, m]) => id !== chat.id && !helperIds.has(id) && m.hasMemory).map(([id, m]) => ({ id, changedAt: m.changedAt }))
              .sort((a, b) => (b.changedAt || 0) - (a.changedAt || 0))[0];
            if (!latest) { toast('No story with a memory yet on this device.'); return; }
            location.href = location.pathname.replace(chat.id, latest.id);
          } }, 'Back to my latest story'), el('button', { class: 'btn', onclick: async () => {
            if (!confirm('Treat this chat as one of your stories? Story Manager stops using it as a helper chat and starts managing its memory.')) return;
            await notHelper(chat.id);
            setCurrent(chat.id);
            toast('This chat is now treated as a story');
            renderPanel(true);
            fetchMessages(chat.id, { mode: 'since' }).then((msgs) => syncChat(chat.id, msgs, { final: true })).catch(() => {});
          } }, 'This is my story, not a helper chat'))),
        diagnosticsBox());
    }
    const isBusy = !!busy[chat.id];
    const pinned = el('textarea', { placeholder: 'e.g. My character is Mira, 24, a healer who is afraid of water.' });
    pinned.value = chat.pinned;
    const mem = el('textarea', { class: 'mem', placeholder: 'Empty so far. It fills in automatically as the story goes on.' });
    mem.value = chat.memory;
    const enabled = el('input', { type: 'checkbox', id: 'smx-en' });
    enabled.checked = chat.enabled;
    enabled.addEventListener('change', async () => {
      chat.enabled = enabled.checked;
      await saveChat(chat);
      setStatus();
      toast(chat.enabled ? 'Auto-managing this chat' : 'Paused for this chat');
    });

    // Only the open sub-tab is drawn (a long story has a lot of text); switching tabs keeps edits.
    const showTab = (k) => memTab === k || allMemTabs;
    // The State tabs' contents, drawn the first time each is opened.
    const stateBoxes = stateMode(chat) ? Object.assign({ people: el('div'), threads: el('div'), changes: el('div'), meanwhile: el('div') }, hasRef(chat) ? { reference: el('div') } : {}) : {};
    const editors = [];
    const chapterEds = [];
    const chapterBox = el('div', {}), entryBox = el('div', {}), secretsBox = el('div', {});
    const built = {};
    const buildTab = (k) => {
      if (built[k]) return;
      built[k] = true;
      if (stateBoxes[k]) { stateBoxes[k].replaceChildren(k === 'people' ? stateCharactersView(chat) : k === 'threads' ? stateThreadsView(chat) : k === 'meanwhile' ? meanwhileView(chat) : k === 'reference' ? referenceView(chat) : stateChangesView(chat)); return; }
      if (k === 'chapters') { chat.chapters.forEach((c, i) => chapterEds.push(chapterEditor(c, i, chat))); chapterBox.replaceChildren(...chapterEds.map((ed) => ed.node)); }
      if (k === 'characters') {
        chat.entries.forEach((e) => editors.push(factsMode(chat) ? factsEntryView(chat, e) : entryEditor(chat, e)));
        entryBox.replaceChildren(...editors.map((ed) => ed.node));
        if (factsMode(chat)) secretsBox.replaceChildren(secretsView(chat));
      }
    };
    if (showTab('chapters')) buildTab('chapters');
    if (showTab('characters')) buildTab('characters');
    for (const k of Object.keys(stateBoxes)) if (showTab(k)) buildTab(k);

    const save = async (quiet) => {
      const snap = snapshot(chat);
      chat.pinned = pinned.value;
      chat.memory = mem.value;
      for (const ed of editors) ed.apply();
      for (const ed of chapterEds) ed.apply();
      for (const e of chat.entries.filter((x) => x.deleted)) {
        for (const n of entryKeys(e)) if (!chat.ignored.includes(n.toLowerCase())) chat.ignored.push(n.toLowerCase());
      }
      chat.entries = chat.entries.filter((e) => !e.deleted && (e.name.trim() || e.text.trim()));
      tidy(chat);
      if (JSON.stringify(snap) !== JSON.stringify(snapshot(chat))) chat.history = [snap].concat(chat.history).slice(0, 5);
      await saveChat(chat);
      if (quiet !== true) toast('Saved');
      refreshMemoryMessage(chat);
      renderPanel(true);
    };

    const addEntry = async () => {
      await save(true);
      chat.entries.push({ name: 'New entry', kind: 'character', aliases: [], text: '', always: false, updated: Date.now(), open: true });
      await saveChat(chat);
      renderPanel(true);
    };

    const runNow = async (rebuild) => {
      if (busy[chat.id]) { toast('The memory is being updated right now — try again in a moment'); return; }
      if (stateMode(chat)) await claimWriter(chat);
      try {
        await save(true);
        toast(rebuild ? 'Reading the whole chat…' : 'Checking for new messages…');
        const msgs = await fetchMessages(chat.id, { mode: rebuild ? 'full' : 'since' });
        chat.knownMessages = countMessages(chat, msgs);
        if (!msgs.length) {
          toast('Could not find any messages in this chat yet. Scroll through the chat, then try again — or open Diagnostics and send it to Claude.', true);
          return;
        }
        if (rebuild) {
          const est = stateMode(chat) ? stateEstimate(chat, storyReplies(chat, msgs), true) : null;
          const parts = est ? est.low : estimate(newChat(chat.id), msgs).total;
          const cost = settings.provider === 'miniapps'
            ? ' Each one uses MiniApps credits.'
            : '';
          const detail = est ? ' (' + [['reading', est.parts.read], ['chapters', est.parts.chapters + est.parts.shorts], ['reviews', est.parts.reviews], ['portraits', est.parts.portraits], ['ideas, roles and cast', est.parts.ideas + est.parts.roles + est.parts.cast]].filter(([, x]) => x).map(([w, x]) => x + ' ' + w).join(', ') + ')' : '';
          if (!confirm('Rebuild the memory from all ' + msgs.length + ' messages? This takes about ' + (est && est.high > est.low ? est.low + '–' + est.high : parts) +
            ' memory-keeper request' + (parts === 1 ? '' : 's') + detail + '.' + cost +
            ' (Pinned facts, entries marked "Always send" and facts you added yourself are kept.)')) return;
          // A classic story is rebuilt in the facts format, if the user agrees.
          const toFacts = !stateMode(chat) && !factsMode(chat) && confirm('Rebuild this story in the new facts format? (Recommended: the characters are built from facts taken out of every reply.) Cancel keeps the classic format.');
          // Let an automatic update that started meanwhile finish first.
          for (let i = 0; busy[chat.id] && i < 600; i++) await sleep(500);
          const old = { waiting: chat.awaitingRebuild, snap: snapshot(chat), log: chat.log.slice(), ids: chat.processedIds.slice(), count: chat.processedCount, read: chat.readCount,
            format: chat.format, hidden: (chat.hiddenRecords || []).slice(), portraits: chat.portraits, classic: chat.classicEntries };
          chat.history = [old.snap].concat(chat.history).slice(0, 5);
          if (toFacts) { chat.classicEntries = cloneEntries(chat.entries); chat.format = 'facts'; }
          // Facts removed by hand were remembered by their place in a summary, and
          // portraits describe the old facts: both start again with the new summaries.
          chat.hiddenRecords = [];
          chat.portraits = {};
          chat.memory = '';
          chat.entries = chat.entries.filter((e) => e.always);
          chat.chapters = [];
          chat.log = [];
          chat.stale = [];
          chat.processedIds = [];
          chat.processedCount = 0;
          chat.rebuiltWith = SM_VERSION;
          chat.rebuiltAt = Date.now();
          chat.smVersions = []; // a rebuild starts the list of versions again
          await saveChat(chat);
          renderPanel(true);
          chat.readCount = 0;
          const status = await updateMemory(chat.id, msgs, { force: true });
          if ((status === 'failed' || status === 'stopped') && !chat.processedIds.length) {
            // Nothing was rebuilt: put the previous memory back.
            restore(chat, old.snap);
            chat.log = old.log;
            chat.processedIds = old.ids;
            chat.processedCount = old.count;
            chat.format = old.format;
            chat.hiddenRecords = old.hidden;
            chat.portraits = old.portraits;
            chat.classicEntries = old.classic;
            if (old.waiting) chat.awaitingRebuild = true; // (still the old version's memory)
            chat.history.shift();
            await saveChat(chat);
            chat.readCount = old.read;
            await saveChat(chat);
            toast(status === 'stopped' ? 'Rebuild stopped, so the previous memory was kept.' : 'Rebuild failed, so the previous memory was kept: ' + chat.lastError, status !== 'stopped');
          } else if (status === 'stopped') {
            toast('Rebuild stopped partway; what was finished is kept. Tap "Update now" to continue.');
          } else if (status === 'failed') {
            toast('Rebuild stopped partway: ' + chat.lastError + ' Tap "Update now" to continue from where it stopped.', true);
          } else {
            toast('Memory rebuilt');
          }
          renderPanel(true);
          return;
        } else if (!unprocessed(chat, msgs).length && !stages(chat).unfolded && !(chat.redo || []).length && !(chat.stale || []).length) {
          toast('Memory is already up to date (' + msgs.length + ' messages checked)');
          return;
        }
        const status = await updateMemory(chat.id, msgs, { force: true });
        if (status === 'done') toast('Memory updated');
      } catch (e) {
        toast(String(e.message || e), true);
      }
      renderPanel(true);
    };

    // Redo the story, entries and chapters from the summaries already in the
    // log, without reading the chat again (much cheaper than a rebuild).
    const redoFromSummaries = async () => {
      if (busy[chat.id]) { toast('The memory is being updated right now — try again in a moment'); return; }
      if (!chat.log.length) { toast('There are no reply summaries yet.'); return; }
      const n = Math.ceil(chat.log.length / FOLD_MAX) + Math.floor(chat.log.length / chapterSize());
      if (!confirm('Rewrite the story, the entries and the chapters from the ' + chat.log.length + ' reply summaries? This takes about ' + n +
        ' memory-keeper requests. The summaries themselves, pinned facts and entries marked "Always send" are kept.')) return;
      await save(true);
      const old = { snap: snapshot(chat), log: chat.log.map((e) => Object.assign({}, e)) };
      chat.history = [old.snap].concat(chat.history).slice(0, 5);
      chat.memory = '';
      chat.entries = chat.entries.filter((e) => e.always);
      chat.chapters = [];
      chat.staleFacts = false;
      chat.stale = [];
      for (const e of chat.log) { e.folded = false; delete e.chapter; }
      await saveChat(chat);
      const status = await updateMemory(chat.id, [], { force: true });
      if ((status === 'failed' || status === 'stopped') && stages(chat).unfolded === chat.log.length) {
        restore(chat, old.snap);
        chat.log = old.log;
        chat.history.shift();
        await saveChat(chat);
        toast(status === 'stopped' ? 'Stopped, so the previous memory was kept.' : 'Failed, so the previous memory was kept: ' + chat.lastError, status !== 'stopped');
      } else if (status === 'done') {
        toast('Story, entries and chapters rewritten from the summaries');
      }
      renderPanel(true);
    };

    const continueNew = async () => {
      if (busy[chat.id]) { toast('The memory is being updated right now — try again in a moment'); return; }
      if (!confirm('Start a new chat with the same bot that carries on this story? Its first message holds the memory and your last AI reply, and the new chat gets a copy of this memory. This chat stays as it is.')) return;
      await save(true);
      try {
        toast('Starting the new chat…');
        const id = await continueInNewChat(chat);
        location.href = location.pathname.includes(chat.id) ? location.pathname.replace(chat.id, id) : chatPath(id);
      } catch (e) {
        toast('Could not start the new chat: ' + (e.message || e), true);
      }
    };

    const importNew = () => pickAndImport(chat.id, (id) => (location.pathname.includes(chat.id) ? location.pathname.replace(chat.id, id) : chatPath(id)), 'This chat stays as it is.');

    const undo = async () => {
      if (!chat.history.length) return;
      restore(chat, chat.history.shift());
      await saveChat(chat);
      toast('Restored the previous version');
      renderPanel(true);
    };

    const total = chat.knownMessages || 0;
    const st = stages(chat);
    const inPlay = entriesInPlay(chat).map((e) => e.name);
    // Not cheap: worked out again only when the facts changed.
    const sortKeyNow = [chat.log.length, (chat.log[chat.log.length - 1] || {}).id, (chat.reconRecords || []).length, Object.keys(chat.sortings || {}).length, (chat.hiddenRecords || []).length].join('|');
    if (!chat.__sortCount || chat.__sortCount.key !== sortKeyNow) Object.defineProperty(chat, '__sortCount', { value: { key: sortKeyNow, n: factsMode(chat) ? sortCandidates(chat).length : 0 }, configurable: true, enumerable: false, writable: true });
    const sortCount = chat.__sortCount.n;
    return el('div', {},
      el('div', { class: 'status' },
        !location.href.toLowerCase().includes(chat.id) ? el('div', { class: 'error' }, '⚠ This chat is not open: you are seeing the last story you opened. Open a chat (or send your first message in a new one) to see its own memory.',
          el('div', { class: 'btns' }, el('button', { class: 'btn', onclick: () => { location.href = chatPath(chat.id, (chat.tool && chat.tool.slug) || ''); } }, 'Go to this story\'s chat'))) : null,
        el('div', {}, el('b', {}, chat.title || 'Chat'), ' · ', chat.id.slice(0, 8)),
        (() => { const g = onGitHub(chat); return el('div', {}, 'On GitHub: ', el('b', {}, g.yes ? '✓ Yes' : '✗ No'), g.yes ? '' : ' (' + g.why + ')'); })(),
        versionLine(chat),
        formatLine(chat),
        (() => {
          const hold = Math.max(0, Number(settings.holdBack) || 0);
          const waiting = waitingReplies(chat);
          const done = chat.log.length;
          const own = chat.log.filter((e) => !e.inherited).length;
          const replies = Math.max(chat.knownReplies || 0, own + waiting);
          return el('div', {}, 'AI replies in this chat: ', el('b', {}, String(replies)),
            ' · summarised: ', el('b', {}, String(own)),
            waiting ? ' · waiting: ' + waiting + (hold && waiting <= hold ? ' (the newest ' + (hold === 1 ? 'reply waits' : hold + ' replies wait') + ' in case you redo ' + (hold === 1 ? 'it' : 'them') + ')' : '') : ' · none waiting',
            ' (' + (total ? total + ' messages including yours' : 'messages not counted yet') +
            (chat.allVersions > total ? ', ' + chat.allVersions + ' counting every redone version' : '') + ')',
            chat.log.length > own ? ' · plus ' + (chat.log.length - own) + ' from the chat this one continues' : '',
            ' · Last update: ', el('b', {}, agoEl(chat, 'lastUpdate')));
        })(),
        lastSentInfo[chat.id] ? el('div', {}, 'Last message carried: ' + lastSentInfo[chat.id]) : null,
        el('div', {}, 'Reply summaries: ', el('b', {}, String(st.summaries)),
          st.unfolded ? ' (' + st.unfolded + ' waiting to go into the story & characters)' : '',
          ' · Chapters: ', el('b', {}, String(st.chapters)),
          st.summaries ? ' (next after ' + Math.max(0, chapterSize() - st.unchaptered - st.unfolded) + ' more replies)' : '',
          chat.log.some((e) => e.checked) ? ' · Facts checked: ' + chat.log.filter((e) => e.checked).length + ' of ' + chat.log.filter((e) => e.facts).length : ''),
        isBusy ? el('div', {}, '⏳ ' + ((progress[chat.id] && progress[chat.id].step) || 'Updating memory…') +
          (progress[chat.id] && progress[chat.id].writing && progress[chat.id].writing.some(Boolean)
            ? ' The bot has written ' + progress[chat.id].writing.reduce((n, x) => n + (x || 0), 0).toLocaleString() + ' characters so far.' : '') +
          (progress[chat.id] && progress[chat.id].total > 1
            // The count goes on past the first estimate (chapters, short versions and
            // corrections are only known as it goes): then the step alone is shown.
            ? (progress[chat.id].done < progress[chat.id].total
              ? ' (step ' + (progress[chat.id].done + 1) + ' of about ' + progress[chat.id].total + ')'
              : ' (step ' + (progress[chat.id].done + 1) + ' — more than first estimated, nearly done)') : ''),
          ' ', el('button', { class: 'btn', onclick: () => { stopRequested[chat.id] = true; toast('Stopping after the current request…'); } }, '■ Stop')) : null,
        !isBusy && chat.backlog ? el('div', { class: 'error' }, '⚠ ' + chat.backlog.messages + ' messages are not in the memory yet (about ' +
          chat.backlog.requests + ' requests). Tap "Update now" to read them.') : null,
        rebuildDue(chat) ? el('div', { class: 'error' }, '↻ This story was built with an older Story Manager. Rebuilding reads it again with v' + REBUILD_FROM + ': ' + REBUILD_WHY + '. ',
          el('button', { class: 'btn primary', onclick: () => runNow(true) }, 'Rebuild now'), ' ',
          el('button', { class: 'btn', onclick: async () => { chat.rebuildPutOff = REBUILD_FROM; await saveChat(chat); renderPanel(true); setStatus(); } }, 'Not now')) : null,
        stateMode(chat) && !isWriter(chat) ? el('div', { class: 'hint' }, '📱 You last wrote this story on another device: that one reads new replies, and this one shows the synced copy. Writing a message here (or Update now) makes this the device that updates it.') : null,
        // The last error, until an update finishes — or until dismissed; one from an older version says so.
        chat.lastError ? el('div', { class: 'error' }, '⚠ ' + chat.lastError + (stateMode(chat) && chat.lastErrorV !== SM_VERSION ? ' (from an older version of Story Manager)' : '') + ' ',
          el('button', { class: 'btn', style: 'padding:2px 8px;font-size:12px', onclick: async () => { chat.lastError = ''; await saveChat(chat); renderPanel(true); } }, '✕')) : null,
        chatErrors[chat.id] && TOO_LONG_RE.test(chatErrors[chat.id].error)
          ? el('div', { class: 'error' }, '⚠ This chat has become too long for the AI (MiniApps sends the whole chat every time). Tap "Continue in a new chat" below to carry the story on in a fresh chat.') : null,
        memoryInMessage(chat)
          ? el('div', {}, '📌 The memory lives in one pinned message, updated in place (', agoEl(chat, 'memoryMsgAt'), ')' +
            (pinnedUpToDate(chat) ? '' : ' — it is behind the memory and will be updated as soon as the story AI is idle') + '. The AI keeps it however long the chat gets, and new messages carry no memory.')
          : chat.pinnedMemoryId && settings.pinMemory ? el('div', {}, '📌 The newest memory message is pinned, so the AI keeps it however long the chat gets.' +
            (chat.memoryMsgChars ? ' Size: about ' + tokensOf(chat.memoryMsgChars).toLocaleString() + ' tokens' + (tokensOf(chat.memoryMsgChars) > 50000 ? ' ⚠ large: the story AI reads it together with the whole chat (DeepSeek reads at most about 164,000 tokens in all).' : '.') : '')) : null,
        chat.memoryMsgError && settings.memoryMessage && !memoryInMessage(chat) ? el('div', { class: 'error' }, '⚠ Could not update the pinned memory message (' + chat.memoryMsgError + '); the memory is attached to your messages instead.') : null,
        chat.pinError && settings.pinMemory ? el('div', { class: 'error' }, '⚠ Could not pin the memory message: ' + chat.pinError) : null,
        chat.memoryMsgCut && memoryInMessage(chat) && (chat.memoryMsgCut.left.length || chat.memoryMsgCut.shortened.length ||
          chat.memoryMsgCut.chFull < chat.memoryMsgCut.chapters || chat.memoryMsgCut.logIn < chat.memoryMsgCut.logs) ? (() => {
          const c = chat.memoryMsgCut;
          const list = (a) => a.length ? a.join(', ') : 'none';
          return el('div', { class: 'error' },
            el('div', {}, el('b', {}, '⚠ The pinned memory message is not complete. '),
              c.error ? 'MiniApps refused the full message (' + c.error + '), so a smaller one (' + c.chars.toLocaleString() + ' characters, limit ' + c.size.toLocaleString() + ') is pinned instead.'
                : 'A smaller one (' + c.chars.toLocaleString() + ' characters, limit ' + c.size.toLocaleString() + ') is pinned, because MiniApps refused a bigger one before.'),
            el('div', {}, 'Characters & details in full: ' + list(c.full)),
            c.shortened.length ? el('div', {}, 'Shortened (start and newest facts kept): ' + list(c.shortened)) : null,
            c.left.length ? el('div', {}, 'Left out: ' + list(c.left)) : null,
            el('div', {}, 'Chapters: ' + c.chFull + ' of ' + c.chapters + ' in full' + (c.chapters > c.chFull ? ', the older ' + (c.chapters - c.chFull) + ' by title only' : '') +
              ' · Recent reply summaries: ' + c.logIn + ' of ' + c.logs),
            el('div', {}, 'Tick "Always send" on a character to keep them in, or put must-know facts in Pinned facts.'),
            el('div', { class: 'btns' }, el('button', { class: 'btn', onclick: async () => {
              memoryMsgSize = MEMORY_MESSAGE_SIZES[0];
              await Store.set('memoryMsgSize', 0);
              chat.memoryMsgHash = '';
              chat.memoryMsgRefused = null;
              toast('Trying the full memory message again…');
              await refreshMemoryMessage(chat);
              renderPanel(true);
            } }, 'Try the full size again')));
        })() : null,
        settings.provider === 'miniapps' && toolCache && chat.tool && toolCache.id === chat.tool.toolId
          ? el('div', { class: 'error' }, '⚠ The memory keeper is the same bot as this story. MiniApps may then open Story Manager\'s helper chats instead of your story. Pick a different bot in Settings → MiniApps bot.') : null,
        (chat.stale || []).length ? el('div', {}, 'ℹ ' + chat.stale.length + ' repl' + (chat.stale.length === 1 ? 'y was' : 'ies were') + ' deleted or redone after their facts went into the story & characters. At the next update, the memory keeper takes out what only ' + (chat.stale.length === 1 ? 'it' : 'they') + ' said and rewrites ' + (chat.stale.length === 1 ? 'its chapter' : 'their chapters') + '.')
          : chat.staleFacts ? el('div', {}, 'ℹ Some replies were deleted or rewritten after their facts went into the story & characters. Tap "Redo story & characters from summaries" to remove anything from the old versions.') : null,
        chat.continuedIn ? el('div', {}, 'This story continues in chat ' + chat.continuedIn.slice(0, 8) + '.') : null,
        chat.continuedFrom ? el('div', {}, 'Continued from chat ' + chat.continuedFrom.slice(0, 8) + ', with its memory.') : null),
      el('div', { class: 'row' }, enabled, el('label', { for: 'smx-en' }, 'Auto-manage this chat')),
      // Story / Chapters / Characters, so there is less to scroll. All three are
      // built (hidden ones too), so Save still saves everything.
      (() => {
        const st = chat.state || {};
        const views = stateMode(chat)
          ? [['story', '📖 Story'], ['people', '👥 Characters (' + Object.keys(st.chars || {}).length + ')'], ['threads', '🧵 Threads (' + Object.values(st.threads || {}).filter((t) => !CLOSED_STATUS.has(t.status)).length + ')'], ['chapters', '📚 Chapters (' + chat.chapters.length + ')'], ['changes', '🕘 Changes'], ['meanwhile', '🎬 Meanwhile']].concat(hasRef(chat) ? [['reference', '📚 Reference (' + Object.values(chat.reference.events).filter((e) => REF_OPEN.has(e.status)).length + ')']] : [])
          : [['story', '📖 Story'], ['chapters', '📚 Chapters (' + chat.chapters.length + ')'], ['characters', '👥 Characters (' + chat.entries.length + ')']];
        if (!views.some(([k]) => k === memTab)) memTab = 'story';
        const bar = el('nav', { class: 'subtabs' }, ...views.map(([k, label]) => el('button', { class: memTab === k ? 'on' : '', onclick: (ev) => {
          // Only show/hide (what was typed stays); a tab is drawn the first time it is opened.
          memTab = k;
          buildTab(k);
          for (const b of bar.children) b.classList.toggle('on', b === ev.currentTarget);
          for (const d of ui.body.querySelectorAll('[data-memtab]')) d.style.display = d.getAttribute('data-memtab') === k ? '' : 'none';
        } }, label)));
        return bar;
      })(),
      el('div', { 'data-memtab': 'story', style: memTab === 'story' || allMemTabs ? undefined : 'display:none' },
      el('label', {}, '📌 Pinned facts (never changed automatically, always sent)'),
      pinned,
      ...(stateMode(chat) ? [
        // (Phase 4 brings proper views; for now the state as the story AI reads it.)
        stateRulesView(chat),
        el('label', {}, '🧭 The story state (as the story AI reads it)'),
        el('textarea', { readonly: true, rows: 18 }, statePinned(chat) || 'Empty so far. It fills in as the story goes on (or tap "Rebuild from whole chat").'),
        el('div', { class: 'hint' }, Object.keys((chat.state || {}).chars || {}).length + ' characters, ' + Object.keys((chat.state || {}).threads || {}).length + ' threads, ' +
          Object.keys((chat.state || {}).secrets || {}).length + ' secrets, ' + (chat.stateLog || []).length + ' changes so far.'),
        chat.stateReport ? el('details', { class: 'entrybox' }, el('summary', {}, 'Last update (' + chat.stateReport.replies + '): ' + chat.stateReport.applied + ' changes applied, ' + chat.stateReport.rejected.length + ' refused'),
          el('div', { class: 'hint' }, ...chat.stateReport.rejected.map(([c, why]) => el('div', {}, '✗ ' + why + ' — ' + c)))) : null,
      ] : [
        el('label', {}, '📖 The story now (current scene, open threads, world & timeline; always sent)'),
        mem,
        el('div', { class: 'hint' }, mem.value.length + ' characters.')]),
      logView(chat)),
      el('div', { 'data-memtab': 'chapters', style: memTab === 'chapters' || allMemTabs ? undefined : 'display:none' },
      el('label', {}, '📚 Chapters (' + chat.chapters.length + ')'),
      el('div', { class: 'hint' }, chat.chapters.length && memoryInMessage(chat) && !chat.memoryMsgCut
        ? 'The story\'s history. Every chapter is in the pinned memory message in full.'
        : chat.chapters.length
        ? 'The story\'s history. The newest chapters are sent in full, older ones by title once they no longer fit.'
        : 'Every ' + chapterSize() + ' AI replies become a chapter of the story\'s history.'),
      chapterBox),
      ...Object.entries(stateBoxes).map(([k, box]) => el('div', { 'data-memtab': k, style: memTab === k || allMemTabs ? undefined : 'display:none' }, box)),
      stateMode(chat) ? null : el('div', { 'data-memtab': 'characters', style: memTab === 'characters' || allMemTabs ? undefined : 'display:none' },
      secretsBox,
      el('label', {}, '👥 Entries (' + chat.entries.length + ')'),
      el('div', { class: 'hint' }, chat.entries.length && memoryInMessage(chat) && !chat.memoryMsgCut
        ? 'Every entry is in the pinned memory message in full.' + (inPlay.length ? ' In the current scene: ' + inPlay.join(', ') + '.' : '')
        : inPlay.length
        ? 'In play right now (sent with every message): ' + inPlay.join(', ') + '. Others are sent when your message mentions them.'
        : 'Characters, places and items get their own entries as the story goes on. Each is sent when it is in the current scene or your message mentions it.'),
      entryBox,
      el('div', { class: 'btns' }, el('button', { class: 'btn', onclick: addEntry }, '+ Add entry')),
      chat.ignored.length ? el('div', { class: 'hint' }, 'Deleted, not created again: ' + chat.ignored.join(', ') + ' ',
        el('button', { class: 'btn', onclick: async () => { chat.ignored = []; await saveChat(chat); renderPanel(true); } }, 'Allow again')) : null),
      stateMode(chat) ? null : el('details', { class: 'entrybox' }, el('summary', {}, '🛠 More tools (rarely needed — Story Manager does these by itself)'), el('div', { class: 'btns' },
        factsMode(chat) ? el('button', { class: 'btn', disabled: isBusy, onclick: async () => {
          if (busy[chat.id]) { toast('The memory is being updated right now — try again in a moment'); return; }
          if (!confirm('Have the memory keeper write the list of relationships (who is dating, married, … and how things stand) for the pinned message? One request. (A rebuild does this at its end.)')) return;
          await save(true);
          await runRelationships(chat.id);
        } }, chat.relMap ? 'Rewrite relationships (' + ago(chat.relMap.at) + ')' : 'Write relationships') : null,
        factsMode(chat) && shortPortraitsDue(chat).length ? el('button', { class: 'btn', disabled: isBusy, onclick: async () => {
          if (busy[chat.id]) { toast('The memory is being updated right now — try again in a moment'); return; }
          const due = shortPortraitsDue(chat).length;
          if (!confirm('Write short portraits of ' + due + ' recurring characters (who they are, how they talk and act, how they show affection)? About ' + Math.ceil(due / SHORT_PORTRAITS_PER_REQUEST) + ' requests.')) return;
          await save(true);
          await withBusy(chat.id, Math.ceil(due / SHORT_PORTRAITS_PER_REQUEST), async () => {
            const job = async (kind, label, fn) => { setStep(chat.id, label + '…'); const t0 = Date.now(); try { const r = await fn(); logJob(chat, { kind, label, ok: true, ms: Date.now() - t0 }); progress[chat.id].done++; return r; } catch (e) { if (!e.stopped) logJob(chat, { kind, label, ok: false, ms: Date.now() - t0, error: String(e.message || e).slice(0, 200) }); throw e; } };
            try { const n = await writeShortPortraits(chat, job, Infinity); toast('Wrote ' + n + ' short portraits.'); } catch (e) { await saveChat(chat); toast(e.stopped ? 'Stopped.' : 'Could not write the portraits: ' + (e.message || e), !e.stopped); }
          });
        } }, 'Write short portraits (' + shortPortraitsDue(chat).length + ')') : null,
        factsMode(chat) ? el('button', { class: 'btn', disabled: isBusy, onclick: async () => {
          if (busy[chat.id]) { toast('The memory is being updated right now — try again in a moment'); return; }
          if (!confirm('Have the memory keeper check what is out of date (finished goals and promises, old roles or places, who now knows each secret, the same secret under two names)? One request. Nothing is deleted.')) return;
          await save(true);
          await runReconcile(chat.id);
        } }, 'Check what is out of date') : null,
        factsMode(chat) && (chat.reconRecords || []).length ? el('button', { class: 'btn', disabled: isBusy, onclick: async () => {
          const runs = checkupRuns(chat);
          const pick = prompt('Undo which check-up? Its corrections stop counting (goals it marked done open again); nothing else changes.\n\n' +
            runs.map((x, i) => (i + 1) + ') after reply ' + x.after + ': ' + x.n + ' corrections, e.g. ' + x.sample).join('\n') + '\n\nType its number:', String(runs.length));
          const run = runs[Number(pick) - 1];
          if (!run) return;
          const n = undoCheckup(chat, run.key);
          await saveChat(chat); renderPanel(true); toast('Undone: ' + n + ' corrections from the last check-up.');
        } }, 'Undo a check-up…') : null,
        factsMode(chat) && sortCount ? el('button', { class: 'btn', disabled: isBusy, onclick: async () => {
          if (busy[chat.id]) { toast('The memory is being updated right now — try again in a moment'); return; }
          const n = sortCandidates(chat).length;
          if (!confirm('Have the memory keeper sort ' + n + ' facts that were filed under the wrong kind? About ' + Math.ceil(n / SORT_BATCH) + ' or more requests. The original facts are kept; every decision can be undone.')) return;
          await save(true);
          await runSortFacts(chat.id);
        } }, 'Sort unsorted facts (' + sortCount + ')') : null,
        factsMode(chat) && Object.keys(chat.sortings || {}).length ? el('button', { class: 'btn', disabled: isBusy, onclick: async () => {
          const batches = [...new Set(Object.values(chat.sortings).map((d) => String(d.batch).replace(/-\d+$/, '')))].sort();
          const last = batches[batches.length - 1];
          const which = prompt('Undo sorting: type "last" for the last run, "all" for everything, or paste a fact\'s key from Diagnostics.', 'last');
          if (!which) return;
          undoSortings(chat, which === 'all' ? { all: true } : which === 'last' ? { batch: last } : { key: which });
          await saveChat(chat); renderPanel(true); toast('Undone. The original facts count again.');
        } }, 'Undo sorting…') : null)),
      el('div', { class: 'btns' },
        el('button', { class: 'btn primary', onclick: save }, 'Save'),
        el('button', { class: 'btn', disabled: isBusy, onclick: () => runNow(false) }, 'Update now'),
        el('button', { class: 'btn', disabled: !chat.history.length, onclick: undo }, 'Undo last change')),
      el('div', { class: 'btns' },
        el('button', { class: 'btn', disabled: isBusy, onclick: () => runNow(true) }, 'Rebuild from whole chat'),
        el('button', { class: 'btn', disabled: isBusy, onclick: continueNew }, 'Continue in a new chat'),
        el('button', { class: 'btn', disabled: isBusy, onclick: importNew }, 'Import a story (.txt / .md)'),
        stateMode(chat) ? el('button', { class: 'btn', disabled: isBusy, onclick: () => pickReference({ chat }) }, '📚 Add reference files') : null),
      // (The old format's repair tools work on summaries and facts a State story does not have.)
      stateMode(chat) ? null : el('details', { class: 'entrybox' }, el('summary', {}, '🛠 Repair tools (rarely needed)'), el('div', { class: 'btns' },
        el('button', { class: 'btn', disabled: isBusy || !chat.log.length, onclick: async () => {
          if (busy[chat.id]) { toast('The memory is being updated right now — try again in a moment'); return; }
          const left = chat.log.filter((e) => !e.inherited && !e.verified).length;
          const n = Math.min(left, SUMMARY_CHECK_LATEST);
          const all = !n;
          if (all && !confirm('Every summary has been checked. Check all ' + chat.log.filter((e) => !e.inherited).length + ' again against their replies? This takes about ' + Math.ceil(chat.log.length / Math.max(1, detail().perChunk)) + ' requests.')) return;
          if (!all && !confirm('Check the latest ' + n + ' unchecked summaries against the actual replies, and correct wrong ones? This takes about ' + Math.ceil(n / Math.max(1, detail().perChunk)) + ' requests.' + (left > n ? ' (' + (left - n) + ' older ones stay unchecked; tap again to do the next ' + SUMMARY_CHECK_LATEST + '.)' : ''))) return;
          await save(true);
          const status = await runCheckSummaries(chat.id, all);
          if (status === 'nothing') toast('There are no summaries of replies in this chat to check.');
        } }, 'Check summaries'),
        el('button', { class: 'btn', disabled: isBusy || !chat.chapters.length, onclick: async () => {
          if (busy[chat.id]) { toast('The memory is being updated right now — try again in a moment'); return; }
          const left = chat.chapters.filter((c) => !c.check || c.needsCheck).length;
          const all = !left;
          const n = all ? chat.chapters.length : left;
          if (!confirm((all ? 'Every chapter has been checked. Check all ' + n + ' again' : 'Check ' + n + ' chapter' + (n === 1 ? '' : 's')) +
            ' against the summaries they were written from, and grade them? This takes about ' + Math.ceil(n / CHAPTERS_PER_CHECK) + ' requests. (Tip: "Check summaries" first.)')) return;
          await save(true);
          const status = await runCheckChapters(chat.id, all);
          if (status === 'nothing') toast('No chapters with summaries to check.');
        } }, 'Check chapters'),
        chaptersToShorten(chat) ? el('button', { class: 'btn', disabled: isBusy, onclick: async () => {
          if (busy[chat.id]) { toast('The memory is being updated right now — try again in a moment'); return; }
          const n = chaptersToShorten(chat);
          if (!confirm('Write the short version of ' + n + ' older chapter' + (n === 1 ? '' : 's') + ' for the pinned message now? About ' + n + ' requests. The full chapters stay stored.')) return;
          await save(true);
          const status = await runShortenChapters(chat.id, Infinity);
          if (status === 'done') toast('Short chapters written. The pinned message updates in a few seconds.');
        } }, 'Shorten old chapters now (' + chaptersToShorten(chat) + ')') : null,
        factsMode(chat) && chat.log.some((e) => !e.records && e.text) ? el('button', { class: 'btn', disabled: isBusy, onclick: async () => {
          if (busy[chat.id]) { toast('The memory is being updated right now — try again in a moment'); return; }
          const n = chat.log.filter((e) => !e.records && e.text).length;
          if (!confirm(n + ' summaries have no fact records yet. Take the facts out of them (the chat is not read again)? About ' + Math.ceil(n / EXTRACT_PER) + ' requests.')) return;
          await save(true);
          await runExtractRecords(chat.id);
        } }, 'Take facts from summaries') : null,
        chat.log.some((e) => !e.facts && e.nofacts !== 'none') ? el('button', { class: 'btn', disabled: isBusy, onclick: async () => {
          if (busy[chat.id]) { toast('The memory is being updated right now — try again in a moment'); return; }
          const n = chat.log.filter((e) => !e.facts && e.nofacts !== 'none').length;
          if (!confirm(n + ' reply summaries have no facts list (the memory keeper skipped it, or an older version made them). Ask the memory keeper for their facts again? This takes about ' + Math.ceil(n / Math.max(1, detail().perChunk)) + ' requests.')) return;
          await runMissingFacts(chat.id);
        } }, 'Get missing facts lists') : null,
        el('button', { class: 'btn', disabled: isBusy || !chat.log.length, onclick: redoFromSummaries }, 'Redo story & characters from summaries'))),
      activityView(chat),
      diagnosticsBox());
  }

  // How many summaries have facts, "none", a skipped FACTS line, or are too old to tell.
  function factsSplit(chat) {
    const n = { facts: 0, none: 0, missing: 0, unknown: 0 };
    for (const e of chat.log) n[e.facts ? 'facts' : e.nofacts === 'none' ? 'none' : e.nofacts === 'missing' ? 'missing' : 'unknown']++;
    return n.facts + ' with facts, ' + n.none + ' none' + (n.missing ? ', ' + n.missing + ' FACTS line missing' : '') + (n.unknown ? ', ' + n.unknown + ' unknown (older)' : '');
  }

  // What is still wrong in a memory, by the same rules the cleaning uses (it
  // should all read 0 after a tidy-up; anything else means a rule is missing).
  // Fact quality for Diagnostics: how many facts pass their kind's check, by
  // reply range and by how long the helper chat had been running.
  function factQualityText(chat) {
    const q = factQuality(chat).filter((x) => x.r.at !== Infinity && !x.r.recon);
    if (!q.length) return 'no facts yet';
    const count = (list) => { const c = {}; for (const x of list) c[x.status] = (c[x.status] || 0) + 1; return c; };
    const pct = (list) => (list.length ? Math.round(100 * list.filter((x) => x.status === 'ok').length / list.length) + '%' : '-');
    const c = count(q);
    const parts = ['ok ' + (c.ok || 0) + ' of ' + q.length + ' (' + pct(q) + ')'];
    for (const [k, label] of [['no-secret', '"knows" without a secret'], ['unresolved', '"knows" an unknown secret'], ['unclassified', 'unknown kind'], ['suspect-state', '"where things stand" that reads like a scene (flagged, still used)']]) if (c[k]) parts.push(c[k] + ' ' + label);
    const n = chat.log.length;
    const step = Math.max(10, Math.ceil(n / 5));
    const ranges = [];
    for (let a = 1; a <= n; a += step) { const b = Math.min(n, a + step - 1); ranges.push(a + '–' + b + ' ' + pct(q.filter((x) => x.r.at >= a && x.r.at <= b))); }
    const byLog = new Map(chat.log.map((e, i) => [i + 1, e]));
    const withPos = q.filter((x) => byLog.get(x.r.at) && byLog.get(x.r.at).hp);
    const pos = withPos.length ? ' · by helper chat position: ' + [[1, 5], [6, 15], [16, 30], [31, 9999]].map(([a, b]) => { const l = withPos.filter((x) => byLog.get(x.r.at).hp >= a && byLog.get(x.r.at).hp <= b); return l.length ? (b > 999 ? a + '+' : a + '–' + b) + ' ' + pct(l) + ' (' + l.length + ')' : ''; }).filter(Boolean).join(', ') : ' · by helper chat position: not recorded yet (summaries from v3.41 on)';
    return parts.join(', ') + ' · ok by replies: ' + ranges.join(', ') + pos;
  }
  // Sorting (step B) for Diagnostics: decisions by kind, what is left, what needs a look.
  function sortingText(chat) {
    const all = Object.values(chat.sortings || {});
    allRecords(chat);
    const review = chat.__sortReview || [];
    const left = sortCandidates(chat).length;
    if (!all.length && !left) return '';
    const c = sortingCounts(chat);
    const to = {};
    for (const d of all) if (d.decision === 'sorted' && d.to) to[d.to.label || d.to.k] = (to[d.to.label || d.to.k] || 0) + 1;
    let t = 'Sorting: ' + c.sorted + ' sorted (' + Object.entries(to).map(([k, n]) => n + ' ' + k).join(', ') + '), ' + c.dropped + ' dropped (kept in the log), ' + c.kept + ' kept as they were, ' + c.unsure + ' unsure, ' + c.failed + ' failed its checks · ' + left + ' still to sort' + (review.length ? ' · ' + review.length + ' decisions need a look (the fact was reworded by a rebuild)' : '') + '\n';
    const odd = all.filter((d) => d.decision === 'unsure' || d.decision === 'failed').slice(-12);
    if (odd.length) t += odd.map((d) => '  ? ' + d.s + ' | ' + d.k + ' | ' + String(d.v).slice(0, 70) + ' ← ' + d.decision + ': ' + d.why + '  [key: ' + d.key.slice(0, 120) + ']').join('\n') + '\n';
    return t;
  }
  function memoryHealth(chat) {
    const junk = chat.entries.reduce((n, e) => n + e.text.split('\n').filter((l) => isJunk(l, true)).length, 0) +
      chat.memory.split('\n').filter((l) => isJunk(l)).length;
    const states = chat.entries.filter((e) => splitStates(e.text).states.length).length;
    const kinds = chat.entries.filter((e) => ((e.kind || 'character') === 'character' && /^(item|place|group)$/.test(guessKind(e.name, [], e.text))) ||
      (/^(place|item)$/.test(e.kind) && PERSON_RE.test(e.text) && !ITEM_WORDS.test(e.name))).length;
    const twins = chat.entries.filter((e, i) => chat.entries.some((x, j) => j < i && sameButTitle(x.name, e.name))).length;
    const bad = [];
    if (junk) bad.push(junk + ' lines of keeper working-out');
    if (states) bad.push(states + ' entries with a "Current State"');
    if (kinds) bad.push(kinds + ' objects or places filed as characters');
    if (twins) bad.push(twins + ' duplicate people');
    const facts = factsMode(chat) ? ' · ' + allRecords(chat).length + ' facts' : ' · classic format';
    let moments = '';
    if (factsMode(chat)) {
      const ms = allRecords(chat).filter((r) => r.k === 'moment');
      const n = (t) => ms.filter((r) => (r.tier === 'turning' ? 'major' : r.tier || (r.imp ? 'major' : 'unmarked')) === t).length;
      const last = ms.filter((r) => r.at !== Infinity).reduce((m, r) => Math.max(m, r.at), 0);
      moments = ' · moments: ' + n('major') + ' major, ' + n('minor') + ' minor, ' + n('routine') + ' routine, ' + n('unmarked') + ' unmarked; newest in reply ' + (last || 'none') +
        ' · replies without a moment: ' + chat.log.filter((e) => !(e.records || []).some((r) => r.k === 'moment')).length;
    }
    return (bad.length ? '⚠ ' + bad.join(', ') : 'OK') + facts + moments;
  }

  // ---------------------------------------------------------------------------
  // The story state in the panel: characters, threads, changes, rules — each line can be
  // corrected, locked or removed by hand. Every hand edit is a change of its own ("your edit"),
  // kept in the history, shown in Changes and undoable there.
  // ---------------------------------------------------------------------------
  const STATE_LABEL = { basics: 'Basics', appearance: 'Appearance', personality: 'Personality', values: 'Values', motivations: 'Motivations', fears: 'Fears & insecurities', conflicts: 'Inner conflicts', style: 'How they talk & show affection', patterns: 'Usual reactions', skills: 'Skills', likes: 'Likes', dislikes: 'Dislikes', boundaries: 'Boundaries', backstory: 'Backstory', development: 'How they have changed', where: 'Where', doing: 'Doing', feeling: 'Feeling', wants: 'Wants now' };
  const VIEW_LABEL = { feelings: 'feels', trust: 'trust', thinks: 'sees it as', intends: 'intends' };
  async function userEdit(chat, change, done) {
    if (busy[chat.id]) { toast('The story is being updated right now — try again in a moment'); return false; }
    const at = chat.log.length;
    const r = applyChanges(chat.state, [Object.assign({ by: 'user', at, type: 'event', certainty: 'explicit' }, change)], { maxAt: at, run: 'user-' + Date.now().toString(36) });
    if (r.rejected.length) { toast('Not changed: ' + r.rejected[0][1], true); return false; }
    if (!r.accepted.length) { toast('Nothing changed.'); return false; }
    chat.state = r.state;
    chat.stateLog = (chat.stateLog || []).concat(r.log);
    await saveChat(chat);
    renderPanel(true);
    toast(done || 'Saved. The pinned message updates in a few seconds.');
    return true;
  }
  const ask = (q, v) => { const t = prompt(q, v == null ? '' : v); return t == null ? null : t.trim(); };
  const lockMark = (x) => (x && x.by === 'user' ? (x.mode === 'locked' ? ' 🔒' : ' ✎') : '');
  const tiny = (label, title, fn) => el('button', { class: 'btn', title, style: 'padding:2px 8px;margin:0 2px;font-size:12px', onclick: fn }, label);

  function stateRulesView(chat) {
    const s = chat.state;
    return el('div', {},
      el('label', {}, '📏 Rules the story must follow (yours; the keeper never changes them)'),
      ...s.rules.map((r) => el('div', { class: 'row' }, el('span', {}, '• ' + r.text + ' '), tiny('✕', 'Remove this rule', () => confirm('Remove this rule?\n\n' + r.text) && userEdit(chat, { op: 'ruleDrop', text: r.text })))),
      el('div', { class: 'btns' }, tiny('+ Add a rule', 'A permanent rule for the story', () => { const t = ask('A rule the story must always follow (for example: "Nobody dies"):'); if (t) userEdit(chat, { op: 'rule', text: t }); })));
  }

  function stateCharactersView(chat) {
    const s = chat.state;
    const name = (id) => (s.chars[id] ? s.chars[id].name : s.groups[id] ? s.groups[id].name : id);
    const chars = Object.values(s.chars).sort((a, b) => (a.kind === 'person' ? 0 : 1) - (b.kind === 'person' ? 0 : 1) || a.name.localeCompare(b.name));
    if (!chars.length) return el('div', { class: 'hint' }, 'No characters yet. They are added as the story mentions them.');
    return el('div', {}, ...chars.map((c) => {
      const live = (f) => (c.fields[f] || []).filter((i) => !i.retired);
      const n = Object.keys(STATE_LABEL).reduce((k, f) => k + live(f).length, 0);
      const body = () => {
        const L = [];
        const portrait = (chat.statePortraits || {})[c.id];
        if (portrait) L.push(el('div', { class: 'hint' }, 'Who they are now (written from the lines below): ' + portrait.text));
        for (const f of Object.keys(STATE_LABEL)) for (const i of live(f)) {
          const unconfirmed = TRAIT_FIELDS.has(f) && !established(i);
          L.push(el('div', { class: 'row' }, el('span', {}, STATE_LABEL[f] + ': ' + i.text + (unconfirmed ? ' (inferred once, not sent yet)' : '') + lockMark(i) + ' '),
            tiny('✎', 'Correct this', () => { const t = ask('Correct (' + STATE_LABEL[f] + '):', i.text); if (t && t !== i.text) userEdit(chat, SINGLE_FIELDS.has(f) ? { op: 'set', char: c.id, field: f, text: t } : { op: 'note', char: c.id, field: f, item: i.id, text: t }); }),
            tiny(i.mode === 'locked' && i.by === 'user' ? '🔓' : '🔒', 'Lock: the keeper can never change it', () => userEdit(chat, Object.assign(SINGLE_FIELDS.has(f) ? { op: 'set', char: c.id, field: f, text: i.text } : { op: 'note', char: c.id, field: f, item: i.id, text: i.text }, { mode: i.mode === 'locked' && i.by === 'user' ? 'correction' : 'locked' }))),
            tiny('✕', 'No longer true', () => confirm('Remove this?\n\n' + i.text) && userEdit(chat, { op: 'drop', char: c.id, field: f, item: i.id }))));
        }
        for (const [o, v] of Object.entries(c.views)) for (const [p, x] of Object.entries(v)) {
          L.push(el('div', { class: 'row' }, el('span', {}, 'Towards ' + name(o) + ' — ' + VIEW_LABEL[p] + ': ' + x.text + lockMark(x) + ' '),
            tiny('✎', 'Correct this', () => { const t = ask('Correct (' + c.name + ' towards ' + name(o) + ', ' + VIEW_LABEL[p] + '):', x.text); if (t && t !== x.text) userEdit(chat, { op: 'view', from: c.id, to: o, part: p, text: t }); }),
            tiny(x.mode === 'locked' && x.by === 'user' ? '🔓' : '🔒', 'Lock: the keeper can never change it', () => userEdit(chat, { op: 'view', from: c.id, to: o, part: p, text: x.text, mode: x.mode === 'locked' && x.by === 'user' ? 'correction' : 'locked' }))));
        }
        L.push(el('div', { class: 'btns' },
          tiny('+ Add', 'Add something about ' + c.name, () => {
            const f = ask('Add to which? ' + Object.keys(STATE_LABEL).join(', '));
            if (!f) return;
            const field = syn('field', f);
            if (!CHAR_FIELDS.has(field)) { toast('Unknown: ' + f, true); return; }
            const t = ask(STATE_LABEL[field] + ' of ' + c.name + ':');
            if (t) userEdit(chat, { op: SINGLE_FIELDS.has(field) ? 'set' : 'note', char: c.id, field, text: t });
          }),
          tiny(c.romance ? (c.romanceBy === 'user' ? '💕 Romantic interest ✓' : '💕 Suggested — tap if not') : '💕 Mark as romantic interest', 'Romantic interests are used by Meanwhile', () => userEdit(chat, { op: 'romance', char: c.id, on: !c.romance }, c.romance ? 'Not a romantic interest (the manager will not suggest it again).' : 'Marked as a romantic interest.')),
          c.romance && c.romanceBy !== 'user' ? tiny('✓ Confirm', 'Yes, a romantic interest', () => userEdit(chat, { op: 'romance', char: c.id, on: true }, 'Confirmed.')) : null,
          (chat.state.mc || {}).id === c.id ? el('span', { class: 'hint' }, chat.state.mc.by === 'user' ? ' ⭐ MC (you)' : ' ⭐ MC (suggested) ') : null,
          (chat.state.mc || {}).id === c.id && chat.state.mc.by !== 'user' ? tiny('✓ Confirm MC', 'Yes, this is me', () => userEdit(chat, { op: 'mc', char: c.id }, 'Confirmed as the main character.')) : null,
          (chat.state.mc || {}).id !== c.id && c.kind === 'person' ? tiny('⭐ This is me (MC)', 'The main character: the one you play', () => userEdit(chat, { op: 'mc', char: c.id }, c.name + ' is the main character.')) : null,
          tiny('✎ Name', 'Rename', () => { const t = ask('New name for ' + c.name + ' (the old one is kept as a nickname):', c.name); if (t && t !== c.name) userEdit(chat, { op: 'rename', char: c.id, name: t }); }),
          tiny('Merge into…', 'The same person under another name', () => { const t = ask('Merge ' + c.name + ' into which character? (their name)'); if (t) userEdit(chat, { op: 'merge', kind: 'char', from: c.id, into: t }); })));
        return L;
      };
      const d = el('details', { class: 'entrybox' }, el('summary', {}, ((chat.state.mc || {}).id === c.id ? '⭐ ' : '') + (c.romance ? '💕 ' : '') + c.name + (c.romance && c.romanceBy !== 'user' ? ' (suggested)' : '') + (c.aliases.length ? ' (' + c.aliases.join(', ') + ')' : '') + (c.kind !== 'person' ? ' — ' + c.kind : '') + ' · ' + n));
      // (Drawn when opened: a long story has many characters.)
      d.addEventListener('toggle', () => { if (d.open && d.children.length === 1) d.append(...body()); });
      return d;
    }));
  }

  function stateThreadsView(chat) {
    const s = chat.state;
    const now = chat.log.length;
    const name = (id) => (s.chars[id] ? s.chars[id].name : id);
    const groups = { active: [], waiting: [], dormant: [], closed: [] };
    for (const t of Object.values(s.threads)) { const st = threadStatus(t, now); (groups[CLOSED_STATUS.has(st) ? 'closed' : st] || groups.active).push(t); }
    const line = (t) => {
      const closed = CLOSED_STATUS.has(t.status);
      return el('div', { class: 'row' }, el('span', {}, t.owners.map(name).join(', ') + ' (' + t.kind + (t.level === 'major' ? ', major' : '') + (closed ? ', ' + t.status + ' in reply ' + t.closedAt : '') + '): ' + t.text +
          (t.steps.length && !closed ? ' — so far: ' + t.steps[t.steps.length - 1].text : '') + (closed && t.how ? ' — ' + t.how : '') + (!closed && dueStatus(chat.state, t) ? ' ⏰ ' + dueStatus(chat.state, t).when : '') + lockMark(t) + ' '),
        ...(closed ? [tiny('↺', 'Open again', () => userEdit(chat, { op: 'status', thread: t.id, status: 'active' }))] : [
          tiny('✓', 'Done', () => { const how = ask('How was it done? (optional)'); if (how !== null) userEdit(chat, { op: 'status', thread: t.id, status: 'done', how }); }),
          tiny('✗', 'Cancelled or failed', () => { const how = ask('Cancelled — why? (optional; start with "failed:" if it failed)'); if (how !== null) userEdit(chat, { op: 'status', thread: t.id, status: /^failed:/i.test(how) ? 'failed' : 'cancelled', how: how.replace(/^failed:\s*/i, '') }); })]),
        tiny('✎', 'Reword', () => { const x = ask('Reword this thread:', t.text); if (x && x !== t.text) userEdit(chat, { op: 'retext', thread: t.id, text: x }); }),
        tiny(t.mode === 'locked' && t.by === 'user' ? '🔓' : '🔒', 'Lock: the keeper can never change it', () => userEdit(chat, { op: 'retext', thread: t.id, text: t.text, mode: t.mode === 'locked' && t.by === 'user' ? 'correction' : 'locked' })));
    };
    const part = (k, title) => groups[k].length ? el('div', {}, el('label', {}, title + ' (' + groups[k].length + ')'), ...groups[k].sort((a, b) => (b.closedAt || b.openedAt) - (a.closedAt || a.openedAt)).map(line)) : null;
    return el('div', {},
      Object.values(s.threads).length ? null : el('div', { class: 'hint' }, 'No threads yet: goals, promises, appointments and mysteries appear here as the story makes them.'),
      part('active', '▶ Open'), part('waiting', '⏸ Waiting'), part('dormant', '💤 Dormant (not mentioned for a while; still open)'),
      groups.closed.length ? el('details', { class: 'entrybox' }, el('summary', {}, '✓ Closed (' + groups.closed.length + ')'), ...groups.closed.sort((a, b) => b.closedAt - a.closedAt).map(line)) : null,
      stateSecretsView(chat));
  }

  // Secrets: who knows, suspects or wrongly believes each one — fixable by hand (a wrong "who knows"
  // would let a character act on something they should not know).
  function stateSecretsView(chat) {
    const s = chat.state;
    const name = (id) => (s.chars[id] ? s.chars[id].name : s.groups[id] ? s.groups[id].name : id);
    const secrets = Object.values(s.secrets);
    if (!secrets.length) return null;
    const KIND = { knows: 'knows', suspects: 'suspects', believes: 'wrongly believes' };
    return el('details', { class: 'entrybox' }, el('summary', {}, '🤫 Secrets (' + secrets.length + ')'),
      ...secrets.map((x) => el('div', { class: 'entrybox' },
        el('div', { class: 'row' }, el('span', {}, x.text + ' (' + name(x.owner) + '\'s)' + (x.by === 'user' ? ' ✎' : '') + ' '),
          tiny('✎', 'Reword', () => { const t = ask('Reword this secret:', x.text); if (t && t !== x.text) userEdit(chat, { op: 'secretText', secret: x.id, text: t }); })),
        ...Object.entries(x.knows).map(([who, k]) => el('div', { class: 'row' }, el('span', { class: 'hint' }, '• ' + name(who) + ' ' + (KIND[k.kind] || k.kind) + (k.belief ? ': ' + k.belief : '') + (who === x.owner ? ' (theirs)' : '') + ' '),
          who === x.owner ? null : tiny('✕', 'They do not know this', () => confirm(name(who) + ' does not know/suspect this?') && userEdit(chat, { op: 'unknow', secret: x.id, who })),
          who === x.owner || k.kind === 'knows' ? null : tiny('→ knows', 'They actually know it', () => userEdit(chat, { op: 'knows', secret: x.id, who, kind: 'knows', how: 'set by you' })))),
        el('div', { class: 'btns' }, tiny('+ Someone knows…', 'Add who knows or suspects it', () => {
          const who = ask('Who? (their name)');
          if (!who) return;
          const kind = ask('Do they know, suspect or believe something else? (knows / suspects / believes)', 'knows');
          if (!kind) return;
          const k = syn('know', kind);
          const belief = k === 'believes' ? ask('What do they wrongly believe?') : '';
          userEdit(chat, { op: 'knows', secret: x.id, who, kind: KNOW_KINDS.has(k) ? k : 'knows', how: 'set by you', belief, type: k === 'suspects' ? 'suspicion' : k === 'believes' ? 'belief' : 'event' });
        })))));
  }

  // One change in words, for the Changes tab.
  function describeChange(s, c) {
    const nm = (id) => (s.chars[id] ? s.chars[id].name : s.groups[id] ? s.groups[id].name : id);
    const t = (x) => String(x || '').slice(0, 140);
    switch (c.op) {
      case 'addChar': return 'new: ' + c.name;
      case 'set': case 'note': return nm(c.char) + ' — ' + (STATE_LABEL[c.field] || c.field) + ': ' + t(c.text || c.item);
      case 'drop': return nm(c.char) + ' — ' + (STATE_LABEL[c.field] || c.field) + ' no longer true';
      case 'view': return nm(c.from) + ' towards ' + nm(c.to) + ' (' + c.part + '): ' + t(c.text);
      case 'bond': return nm(c.a) + ' & ' + nm(c.b) + ' (' + c.part + '): ' + t(c.text);
      case 'addThread': return 'new thread' + (c.scope === 'scene' ? ' (this scene)' : '') + ': ' + t(c.text);
      case 'step': return 'progress (' + c.thread + '): ' + t(c.text);
      case 'status': return c.thread + ' → ' + c.status + (c.how ? ': ' + t(c.how) : '');
      case 'retext': return c.thread + ' reworded: ' + t(c.text);
      case 'addSecret': return 'new secret: ' + t(c.text);
      case 'knows': return nm(c.who) + ' ' + (c.kind || 'knows') + ' [' + c.secret + ']';
      case 'moment': return 'moment: ' + t(c.text);
      case 'momentAfter': return 'moment ' + c.moment + ' (' + c.part + '): ' + t(c.text);
      case 'world': return 'world — ' + c.key + ': ' + t(c.text);
      case 'merge': return 'merged ' + c.from + ' into ' + c.into;
      case 'rule': return 'rule: ' + t(c.text);
      case 'romance': return nm(c.char) + (c.on ? ' marked' : ' no longer marked') + ' as a romantic interest' + (c.by === 'user' ? '' : ' (suggested)');
      case 'mc': return nm(c.char) + ' is the main character' + (c.by === 'user' ? '' : ' (suggested)');
      case 'secretText': return 'secret ' + c.secret + ' reworded: ' + t(c.text);
      case 'newScene': return 'new scene' + (c.text ? ': ' + t(c.text) : '');
      case 'unknow': return nm(c.who) + ' taken off secret ' + c.secret;
      case 'ruleDrop': return 'rule removed: ' + t(c.text);
      default: return c.op + ' ' + t(c.text || c.name || '');
    }
  }
  function stateChangesView(chat) {
    const log = chat.stateLog || [];
    const runs = [];
    for (const c of log) { let r = runs.find((x) => x.run === c.run); if (!r) { r = { run: c.run, changes: [] }; runs.push(r); } r.changes.push(c); }
    if (!runs.length) return el('div', { class: 'hint' }, 'No changes yet.');
    const lastRead = [...runs].reverse().find((r) => chat.log.some((e) => e.run === r.run));
    return el('div', {}, el('div', { class: 'hint' }, 'Newest first. Undo takes a run\'s changes out (the rest stays); undoing the newest read also reads its replies again at the next update.'),
      ...runs.slice().reverse().map((r) => {
        const replies = chat.log.filter((e) => e.run === r.run);
        const ats = r.changes.map((c) => c.at);
        const what = /^user-/.test(r.run) ? 'Your edit' : replies.length ? 'Read ' + (replies.length === 1 ? 'reply ' + replies[0].at : 'replies ' + replies[0].at + '–' + replies[replies.length - 1].at) : 'Review (replies up to ' + Math.max(...ats) + ')';
        const d = el('details', { class: 'entrybox' }, el('summary', {}, what + ' · ' + r.changes.length + ' change' + (r.changes.length === 1 ? '' : 's')));
        d.addEventListener('toggle', () => {
          if (!d.open || d.children.length > 1) return;
          d.append(...r.changes.map((c) => el('div', { class: 'hint' }, '• ' + describeChange(chat.state, c))),
            el('div', { class: 'btns' }, tiny('Undo', 'Take these changes out', async () => {
              if (busy[chat.id]) { toast('The story is being updated right now — try again in a moment'); return; }
              const reread = r === lastRead && replies.length && replies.every((e) => e.at > chat.log.length - replies.length);
              if (!confirm('Undo ' + what.toLowerCase() + ' (' + r.changes.length + ' changes)?' + (reread ? ' Its replies are read again at the next update.' : ''))) return;
              undoRun(chat, r.run);
              if (reread) { const gone = new Set(replies.map((e) => e.id)); chat.log = chat.log.filter((e) => !gone.has(e.id)); chat.processedIds = chat.processedIds.filter((x) => !gone.has(x)); }
              await saveChat(chat); renderPanel(true); toast('Undone.');
            })));
        });
        return d;
      }));
  }

  // ---------------------------------------------------------------------------
  // "Meanwhile": when the user asks, what the characters not in the current scene are doing right
  // now, and one thing that could break into the scene — to copy into the next message. Its own
  // thing (separate from the automatic ideas); nothing of it is recorded in the state.
  // ---------------------------------------------------------------------------
  function meanwhileSystem() {
    return [
      'You help the user of a long interactive story. They are about to write their next message and want to know what the characters IN the current scene would do next, and what the OTHER characters are doing right now, off-screen, so they can bring it into the story.',
      'You get the story state, what the story manager noticed (who has been away and for how long, what is open), and the current scene (the latest replies).',
      'First, EVERY character IN the current scene (not the user\'s own character): what they would do or say next, in one or two sentences — their reaction to what just happened and to the user\'s newest message if there is one, what they want from this moment, and how they would act on it, in a way that fits who they are.',
      'Then the OTHERS: exactly the 3 characters who are romantic interests of the user\'s character and are NOT in the current scene. If the CAST list marks any as [MARKED AS A ROMANTIC INTEREST], use ONLY marked ones; otherwise judge who they are (girlfriends, boyfriends, partners, spouses, lovers, love interests) from the relationships given. Among them, choosing those whose last proper scene is the longest ago (the CAST list gives it). Fewer if there are fewer. For each, write what they are doing right now, in one or two sentences, in a way that fits who they are: their personality, their mood, what they want, how they feel about the user\'s character, how long they have been away, what is open between them, and the time of day.',
      '- Make it concrete and alive: where they are, what they are up to, what is on their mind — and whether they are about to act (call, text, show up, plan something).',
      '- Someone affectionate and easily jealous who has not seen him for a while is not calmly reading a book: she is restless, checking her phone, maybe on her way.',
      '- Only from what the state and the scene say. Never invent big new facts, never decide what the user\'s character does, says or feels.',
      '- Then ONE thing that could break into the current scene now (a call, a text, someone arriving, news), and who it comes from.',
      'Answer with JSON only: {"inScene":[{"name":"Mira","next":"..."}],"others":[{"name":"Hana","doing":"..."}],"breakIn":"..."}',
    ].join('\n');
  }
  async function writeMeanwhile(chat) {
    const msgs = await fetchMessages(chat.id, { mode: 'latest' });
    const replies = storyReplies(chat, msgs).slice(-3);
    const scene = replies.map((r) => (r.prompt ? 'THE USER WROTE: ' + r.prompt + '\n\n' : '') + 'THE STORY:\n' + r.text.slice(-6000)).join('\n\n---\n\n');
    // A message of the user's after the newest reply: written but not answered yet.
    const lastReply = msgs.map((m) => m.role).lastIndexOf('assistant');
    const lastUser = msgs.slice(lastReply + 1).reverse().find((m) => m.role === 'user');
    const user = 'THE STORY STATE:\n<<<\n' + stateView(chat) + '\n>>>\n\n' +
      'THE CAST, LONGEST WITHOUT A PROPER SCENE FIRST (and how each and the user\'s character see each other):\n<<<\n' + (castByLastScene(chat) || '(nobody yet)') + '\n>>>\n\n' +
      'WHAT ELSE THE STORY MANAGER NOTICED:\n<<<\n' + (directorSignals(chat) || '(nothing in particular)') + '\n>>>\n\n' +
      ((chat.pinned || '').trim() ? 'THE USER\'S INSTRUCTIONS FOR THE STORY (follow them):\n<<<\n' + chat.pinned.trim() + '\n>>>\n\n' : '') +
      'THE CURRENT SCENE (the latest replies):\n<<<\n' + (scene || '(not available)') + (lastUser ? '\n\nTHE USER\'S NEWEST MESSAGE (not answered yet):\n' + String(lastUser.text || '').replace(MEM_BLOCK_RE, '').trim() : '') + '\n>>>\n\n' +
      (centralChar(chat) && chat.state.chars[centralChar(chat)] ? 'The user\'s own character is most likely ' + chat.state.chars[centralChar(chat)].name + ' (leave them to the user).\n\n' : '') + 'What would the characters in the scene do next, and what are the others doing right now?';
    const out = await callLLM(meanwhileSystem(), user, 0, { json: true });
    const t = String(out || '');
    const j = JSON.parse(t.slice(t.indexOf('{'), t.lastIndexOf('}') + 1));
    const others = (Array.isArray(j.others) ? j.others : []).map((x) => ({ name: String(x.name || '').trim(), doing: String(x.doing || '').trim() })).filter((x) => x.name && x.doing);
    const inScene = (Array.isArray(j.inScene) ? j.inScene : []).map((x) => ({ name: String(x.name || '').trim(), next: String(x.next || x.doing || '').trim() })).filter((x) => x.name && x.next);
    if (!others.length && !inScene.length && !j.breakIn) throw new Error('the keeper gave no answer');
    chat.meanwhile = { when: Date.now(), at: chat.log.length, inScene, others, breakIn: String(j.breakIn || '').trim() };
    return chat.meanwhile;
  }
  // The answer as text to paste: the whole list, or one note for the story AI.
  const meanwhileList = (m) => (m.inScene || []).map((x) => x.name + ' (here): ' + x.next).concat(m.others.map((x) => x.name + ': ' + x.doing)).join('\n') + (m.breakIn ? '\nCould break in now: ' + m.breakIn : '');
  const meanwhileNote = (m) => [(m.inScene || []).length ? '(In the scene: ' + m.inScene.map((x) => x.name + ' — ' + x.next.replace(/\.$/, '')).join('; ') + '.)' : '',
    m.others.length || m.breakIn ? '(Meanwhile: ' + m.others.map((x) => x.name + ' — ' + x.doing.replace(/\.$/, '')).join('; ') + (m.others.length ? '.' : '') + (m.breakIn ? (m.others.length ? ' ' : '') + m.breakIn : '') + ')' : ''].filter(Boolean).join(' ');
  async function copyText(text) {
    try { await navigator.clipboard.writeText(text); toast('Copied — paste it into your next message'); }
    catch (e) { prompt('Copy this:', text); }
  }
  function meanwhileView(chat) {
    const box = el('div');
    const draw = () => {
      const m = chat.meanwhile;
      box.replaceChildren(
        el('div', { class: 'hint' }, 'What the characters in the current scene would do next, and what everyone else is doing right now — to bring into your next message. One keeper request each time. Nothing here is recorded until it happens in the story.'),
        el('div', { class: 'btns' }, el('button', { class: 'btn primary', onclick: async () => {
          if (busy[chat.id]) { toast('The story is being updated right now — try again in a moment'); return; }
          box.replaceChildren(el('div', { class: 'hint' }, 'Asking what everyone is up to…'));
          try { await writeMeanwhile(chat); await saveChat(chat); } catch (e) { toast('Could not ask: ' + (e.message || e), true); }
          draw();
        } }, m ? '↻ Ask again' : '🎬 What would everyone do?')),
        ...(m ? [
          el('div', { class: 'hint' }, 'As of reply ' + m.at + ' (' + ago(m.when) + ')' + (m.at < chat.log.length ? ' — the story has moved on since; ask again for the newest.' : '')),
          (m.inScene || []).length ? el('label', {}, 'In the scene — what they would do next') : null,
          ...(m.inScene || []).map((x) => el('div', { class: 'row' }, el('span', {}, el('b', {}, x.name + ': '), x.next + ' '), tiny('Copy', 'Copy this line', () => copyText(x.name + ' — ' + x.next)))),
          m.others.length ? el('label', {}, 'Meanwhile — the romantic interests longest without a scene') : null,
          ...m.others.map((x) => el('div', { class: 'row' }, el('span', {}, el('b', {}, x.name + ': '), x.doing + ' '), tiny('Copy', 'Copy this line', () => copyText(x.name + ' — ' + x.doing)))),
          m.breakIn ? el('div', { class: 'row' }, el('span', {}, el('b', {}, 'Could break in now: '), m.breakIn + ' '), tiny('Copy', 'Copy this', () => copyText(m.breakIn))) : null,
          el('div', { class: 'btns' }, tiny('Copy as one note', 'A note for the story AI, to paste at the end of your message', () => copyText(meanwhileNote(m))), tiny('Copy the list', 'All of it as a list', () => copyText(meanwhileList(m)))),
        ] : []));
    };
    draw();
    return box;
  }

  // A story from the old version: waiting for its rebuild.
  function formatLine(chat) {
    return chat.awaitingRebuild ? el('div', { class: 'error' }, '⚠ This story was made by the old Story Manager. Its pinned memory message stays as it is until you tap "Rebuild from whole chat" below, which builds its story state (about one keeper request per 20 replies).') : null;
  }

  // Which versions of Story Manager made this story's memory.
  // Which versions of Story Manager made the summaries the memory is built
  // from (newest first, with how many each), so only versions that matter
  // are shown; a rebuild starts the list again.
  function summaryVersions(chat) {
    const by = new Map();
    for (const e of chat.log) { const v = e.v || ''; by.set(v, (by.get(v) || 0) + 1); }
    const cmp = (a, b) => { const x = a.split('.').map(Number); const y = b.split('.').map(Number); for (let i = 0; i < 3; i++) if ((x[i] || 0) !== (y[i] || 0)) return (y[i] || 0) - (x[i] || 0); return 0; };
    return [...by.keys()].sort((a, b) => (!a) - (!b) || cmp(a, b)).map((v) => (v ? 'v' + v : 'an older version') + ' (' + by.get(v) + ')');
  }
  function versionLine(chat) {
    if (stateMode(chat)) {
      const count = (items) => { const by = new Map(); for (const x of items) { const v = x.v || ''; by.set(v, (by.get(v) || 0) + 1); } return [...by.entries()].sort((a, b) => (!a[0]) - (!b[0]) || b[0].localeCompare(a[0], undefined, { numeric: true })).map(([v, n]) => (v ? 'v' + v : 'older') + ' (' + n + ')').join(', '); };
      const parts = [['replies read', chat.log], ['changes', chat.stateLog || []], ['chapters', chat.chapters], ['portraits', Object.values(chat.statePortraits || {})]].filter(([, xs]) => xs.length);
      return el('div', {}, 'Story Manager ', el('b', {}, 'v' + (SM_VERSION || '?')), ' (this version)',
        ...parts.map(([what, xs]) => el('div', { class: 'hint' }, 'Built with — ' + what + ': ' + count(xs))));
    }
    if (!chat.log.length && !chat.rebuiltWith) return null;
    const list = summaryVersions(chat);
    return el('div', {}, 'Summaries made with Story Manager: ', el('b', {}, list.join(', ') || '—'),
      chat.rebuiltWith ? ' · rebuilt with v' + chat.rebuiltWith : '');
  }



  // The facts format: an entry is built from records, so it is not edited as
  // text; its facts are listed (with the reply each came from) and can be
  // removed one by one, and the user can add facts of their own.
  const KIND_CHOICES = ['key moment', 'appearance', 'personality', 'relationship: ', 'where things stand: ', 'role', 'full name', 'age', 'ability', 'likes', 'dislikes', 'boundary', 'backstory', 'possession', 'promise', 'secret', 'goal', 'nickname', 'status', 'location', 'type'];
  function factsEntryView(chat, e) {
    const byId = new Map(allRecords(chat).map((r) => [r.id, r]));
    // "Who they are now" (main characters): editable; an edit is kept until the user asks for a new one.
    const portrait = (chat.portraits || {})[e.name.toLowerCase()];
    const isMain = mainCharacters(chat).includes(e);
    const portraitText = el('textarea', { class: 'entry', placeholder: 'A short portrait of who ' + e.name + ' is now.' });
    portraitText.value = portrait ? portrait.text : '';
    const portraitBox = isMain || portrait ? el('div', {},
      el('label', {}, 'Who they are now' + (portrait ? (portrait.manual ? ' (written by you)' : ' (written ' + ago(portrait.at) + ')') : ' (not written yet)')),
      portraitText,
      el('div', { class: 'btns' }, el('button', { class: 'btn', onclick: async () => {
        if (busy[chat.id]) { toast('The memory is being updated right now — try again in a moment'); return; }
        if (!confirm('Have the memory keeper write who ' + e.name + ' is now, from their facts? One request.' + (portrait && portrait.manual ? ' (This replaces your own text.)' : ''))) return;
        e.open = true;
        await runPortrait(chat.id, e.name);
      } }, portrait ? 'Rewrite who they are now' : 'Write who they are now'))) : null;
    const recs = (e.recordIds || []).map((id) => byId.get(id)).filter(Boolean);
    const text = el('textarea', { class: 'entry', readonly: true });
    text.value = e.text;
    const kindIn = el('input', { placeholder: 'kind, e.g. key moment, relationship: Tomas', list: 'smx-kinds' });
    const valueIn = el('input', { placeholder: 'the fact' });
    const del = el('button', { class: 'btn', onclick: () => {
      if (!confirm('Delete "' + e.name + '" and all its facts? It will not be created again. (Save to confirm.)')) return;
      e.deleted = true;
      node.style.opacity = '0.4';
    } }, 'Delete');
    const node = el('details', { class: 'entrybox', open: e.open || undefined },
      el('summary', {}, (e.always ? '★ ' : '') + e.name + ' · ' + (e.kind || 'character') + ' · ' + recs.length + ' facts · ' + e.text.length + ' chars'),
      e.aliases && e.aliases.length ? el('div', { class: 'hint' }, 'Also known as: ' + e.aliases.join(', ')) : null,
      portraitBox,
      el('label', {}, 'What the AI reads (built from the facts below)'), text,
      el('label', {}, 'Facts (' + recs.length + ')'),
      el('div', { class: 'hint' }, ...recs.slice().reverse().map((r) => el('div', { class: 'row' },
        el('span', {}, (r.label || r.k) + (r.t ? ': ' + r.t : '') + ' — ' + r.v + (r.manual ? ' (added by you)' : ' (reply ' + r.at + ')') + (r.k === 'moment' && r.imp ? ' · important' : '')),
        r.k === 'moment' && !r.manual ? el('button', { class: 'btn', title: 'Always keep this moment in the pinned message', onclick: async () => {
          const kept = new Set(chat.keptMoments || []);
          if (kept.has(r.id)) kept.delete(r.id); else kept.add(r.id);
          chat.keptMoments = [...kept];
          e.open = true;
          await saveChat(chat);
          renderPanel(true);
        } }, (chat.keptMoments || []).includes(r.id) ? 'Kept ✓' : 'Keep') : null,
        el('button', { class: 'btn', title: 'Remove this fact', onclick: async () => {
          chat.hiddenRecords = [...new Set((chat.hiddenRecords || []).concat(r.id))];
          e.open = true;
          await saveChat(chat);
          renderPanel(true);
        } }, '✕')))),
      el('label', {}, 'Add a fact about ' + e.name), kindIn, valueIn,
      el('datalist', { id: 'smx-kinds' }, ...KIND_CHOICES.map((k) => el('option', { value: k }))),
      el('div', { class: 'btns' }, el('button', { class: 'btn', onclick: async () => {
        const k = recordKind(kindIn.value || 'key moment');
        const v = valueIn.value.trim();
        if (!v) { toast('Write the fact first.'); return; }
        const list = chat.manualRecords || (chat.manualRecords = []);
        list.push({ n: list.reduce((m, x) => Math.max(m, (x.n || 0) + 1), list.length), s: e.name, k: k.kind, t: k.target, v, label: k.label });
        e.open = true;
        await saveChat(chat);
        renderPanel(true);
      } }, 'Add fact'), del));
    return { node, apply() {
      delete e.open;
      const t = portraitText.value.trim();
      const key = e.name.toLowerCase();
      if (t && (!portrait || t !== portrait.text)) { chat.portraits = chat.portraits || {}; chat.portraits[key] = { text: t, at: Date.now(), records: e.records || 0, manual: true }; }
      else if (!t && portrait) delete chat.portraits[key];
    } };
  }


  // The facts format: "Who knows what" in the panel. The user can mark
  // someone as knowing (or not knowing) a secret; their choice is the newest.
  function secretsView(chat) {
    const list = buildSecrets(chat);
    const who = el('input', { placeholder: 'who, e.g. Lena' });
    const which = el('select', {}, ...list.map((x) => el('option', { value: x.name }, '[' + x.name + ']')));
    const how = el('select', {}, el('option', { value: 'knows' }, 'knows'), el('option', { value: 'notknows' }, 'does not know'));
    const add = async () => {
      const p = who.value.trim();
      if (!p || !which.value) { toast('Choose a secret and write who.'); return; }
      const listR = chat.manualRecords || (chat.manualRecords = []);
      listR.push({ n: listR.reduce((m, x) => Math.max(m, (x.n || 0) + 1), listR.length), s: p, k: how.value, t: '', v: '[' + which.value + '] (set by you)', label: how.value === 'knows' ? 'knows' : 'does not know' });
      await saveChat(chat);
      renderPanel(true);
    };
    return el('details', { class: 'entrybox' },
      el('summary', {}, '🔒 Who knows what (' + list.length + ' secret' + (list.length === 1 ? '' : 's') + ')'),
      list.length ? el('div', { class: 'hint' }, ...list.map((x) => el('div', {},
        el('b', {}, '[' + x.name + '] '), x.text || '',
        el('div', {}, 'Knows: ' + (x.everyone ? 'everyone' : x.knows.map((p) => p.who).join(', ') || 'not recorded') +
          (x.notKnows.length ? ' · Does NOT know: ' + x.notKnows.map((p) => p.who).join(', ') : '') + (x.cover ? ' · Cover story: ' + x.cover : ''))))) :
        el('div', { class: 'hint' }, 'No secrets recorded yet. The memory keeper records them as the story goes on.'),
      list.length ? el('div', {}, el('label', {}, 'Correct who knows'), who, which, how,
        el('div', { class: 'btns' }, el('button', { class: 'btn', onclick: add }, 'Save'))) : null);
  }

  // One collapsible entry in the panel. apply() copies the edits into it.
  function entryEditor(chat, e) {
    const name = el('input', { value: e.name });

    const kind = el('select', {}, ...['character', 'place', 'item', 'group', 'lore'].map((k) => el('option', { value: k }, k)));
    kind.value = e.kind || 'character';
    const aliases = el('input', { value: (e.aliases || []).join(', '), placeholder: 'Other names, nicknames, titles' });
    const text = el('textarea', { class: 'entry' });
    text.value = e.text;
    const always = el('input', { type: 'checkbox' });
    always.checked = !!e.always;
    const del = el('button', { class: 'btn', onclick: () => {
      if (!confirm('Delete the entry "' + e.name + '"? It will not be created again. (Save to confirm.)')) return;
      e.deleted = true;
      node.style.opacity = '0.4';
    } }, 'Delete');
    const node = el('details', { class: 'entrybox', open: e.open || undefined },
      el('summary', {}, (e.always ? '★ ' : '') + e.name + ' · ' + (e.kind || 'character') + ' · ' + e.text.length + ' chars'),
      el('label', {}, 'Name'), name,
      el('label', {}, 'Kind'), kind,
      el('label', {}, 'Also known as (comma-separated)'), aliases,
      el('label', {}, 'Details'), text,
      el('div', { class: 'row' }, always, el('label', {}, 'Always send (and keep on Rebuild)')),
      el('div', { class: 'btns' }, del));
    return {
      node,
      apply() {
        e.name = name.value.trim() || e.name;
        e.kind = kind.value;
        e.aliases = aliases.value.split(',').map((a) => a.trim()).filter(Boolean);
        if (text.value !== e.text) { e.text = text.value; e.updated = Date.now(); }
        e.always = always.checked;
        delete e.open;
      },
    };
  }

  // One collapsible chapter in the panel. apply() copies the edits into it.
  function chapterEditor(c, i, chat) {
    const title = el('input', { value: c.title });
    const text = el('textarea', { class: 'entry' });
    text.value = c.text;
    const k = c.check;
    const grade = k ? ' · ' + (chapterFlagged(c) ? '⚠ ' : '✓ ') + k.score + '/10' : c.needsCheck ? ' · to check' : '';
    const node = el('details', { class: 'entrybox' },
      el('summary', {}, 'Chapter ' + (i + 1) + ': ' + c.title + ' · ' + (c.ids ? c.ids.length + ' replies · ' : '') + c.text.length + ' chars' + grade),
      k ? el('div', { class: chapterFlagged(c) ? 'error' : 'hint' },
        el('div', {}, 'Check: ' + k.score + '/10 (' + ago(k.at) + ')' + (c.needsCheck ? ' — changed since, check again' : '')),
        k.wrong ? el('div', {}, 'Wrong: ' + k.wrong) : null,
        k.missing ? el('div', {}, 'Missing: ' + k.missing) : null,
        k.padding ? el('div', {}, 'Padding: ' + k.padding) : null) : null,
      el('label', {}, 'Title'), title,
      el('label', {}, 'Summary'), text,
      chat && chat.log.some((e) => e.chapter === i) ? el('div', { class: 'btns' }, el('button', { class: 'btn', onclick: async () => {
        if (busy[chat.id]) { toast('The memory is being updated right now — try again in a moment'); return; }
        if (!confirm('Rewrite chapter ' + (i + 1) + ' from its reply summaries' + (k ? ', avoiding the problems the check found' : '') + '? (Undo last change brings the old one back.)')) return;
        await rewriteChapter(chat.id, i);
      } }, 'Rewrite')) : null);
    return {
      node,
      apply() {
        c.title = title.value.trim() || c.title;
        c.text = text.value;
      },
    };
  }

  // What the memory keeper did, newest first.
  function activityView(chat) {
    const jobs = chat.jobs || [];
    const time = (ts) => new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    const dur = (ms) => (ms >= 60000 ? Math.round(ms / 60000) + ' min' : Math.round(ms / 1000) + ' s');
    return el('details', { class: 'entrybox' },
      el('summary', {}, '🗒 Activity (' + jobs.length + ' recent jobs' + (jobs.some((j) => !j.ok) ? ', some failed' : '') + ')'),
      jobs.length
        ? el('div', { class: 'hint' }, ...jobs.map((j) => el('div', {}, time(j.at) + ' ' + (j.ok ? '✓ ' : '✗ ') + j.label +
          ' (' + dur(j.ms || 0) + ')' + (j.error ? ': ' + j.error : ''))))
        : el('div', { class: 'hint' }, 'Nothing yet.'));
  }

  let hookStats = null;
  on('stats', (d) => { hookStats = d; });

  // The reply-by-reply log, newest first; read-only (Rebuild redoes it).
  function logView(chat) {
    const box = el('textarea', { readonly: true, class: 'log' });
    // ⏳ = not yet in the story & characters; 📚n = part of chapter n.
    // Filled only when opened: a long log is a lot of text to draw every time the panel opens.
    const fill = () => { box.value = chat.log.length
      ? chat.log.slice().reverse().map((e, i) => '#' + (chat.log.length - i) +
        (!e.folded ? ' ⏳' : e.chapter != null ? ' 📚' + (e.chapter + 1) : '') + '  ' + e.text +
        (e.facts ? '\n   Facts: ' + e.facts : '')).join('\n\n')
      : 'Each AI reply gets a detailed summary here as the story goes on.'; };
    const attached = Math.min(chat.log.length, Math.max(0, Number(settings.logAttach) || 0));
    const d = el('details', { class: 'entrybox' }, el('summary', {}, '📜 Reply-by-reply log (' + chat.log.length + ' entries, newest first)'), box);
    d.addEventListener('toggle', () => { if (d.open && !box.value) fill(); });
    return el('div', {},
      d,
      el('div', { class: 'hint' }, 'Everything since the last chapter (at least the latest ' + attached + ') is attached to your messages, newest first, as far as the space allows. ⏳ = not yet in the story & characters; 📚 = in that chapter.'));
  }

  function diagnosticsText() {
    document.dispatchEvent(new CustomEvent('smx:ping'));
    const version = typeof GM_info !== 'undefined' && GM_info && GM_info.script ? GM_info.script.version : '?';
    const chat = currentId && chats[currentId];
    const lines = [
      'Story Manager v' + version,
      'Page: ' + shortUrl(location.href),
      'Screen: ' + wake.state,
      'Current chat: ' + (currentId ? currentId.slice(0, 8) : 'none') +
        (chat ? ' · messages seen: ' + (seenMsgs[currentId] ? seenMsgs[currentId].size : 0) + ' · AI replies: ' + (chat.knownReplies || '?') + ' · summarised: ' + chat.log.filter((e) => !e.inherited).length + ' · waiting: ' + waitingReplies(chat) +
          ' · whole chat last compared: ' + (chat.fullCheckAt ? ago(chat.fullCheckAt) : 'never') : ''),
      'Learned message address: ' + (learned ? shortUrl(learned.template.split('{id}').join('00000000-0000-0000-0000-000000000000')) : 'none yet'),
      'Memory keeper: ' + settings.provider + (settings.provider === 'miniapps' ? ' (' + settings.miniappsSlug + ')' : '') +
        (keeperOut ? ' · OUT OF CREDIT since ' + ago(keeperOut.since) + ', last refused ' + ago(keeperOut.at) + ' (' + keeperOut.error + ')' : ' · credit: no refusals on this page'),
      'Helper chat: ' + (helperChats.some(Boolean) ? helperChats.map((h, i) => (h ? (i ? 'slot ' + i + ' ' : '') + h.id.slice(0, 8) + ', ' + h.uses + ' requests' : '')).filter(Boolean).join(' · ') : 'none yet') +
        (helperWait ? ' · last wait: ' + Math.round((Date.now() - helperWait.started) / 1000) + 's ago started, messages ' + (helperWait.roles || '-') +
          ', request ' + (helperWait.requestFound ? 'found' : 'not found') + ', new answers ' + helperWait.newAnswers +
          (helperWait.readOk ? '' : ', last read failed') + ', answer ' + helperWait.answerChars + ' chars' +
          (helperWait.done ? ', done' : '') +
          ', bot last active ' + (helperWait.lastActivity ? Math.round((Date.now() - helperWait.lastActivity) / 1000) + 's ago' : 'never') : ''),
      pageLoadText() + '\n' +
      'Storage: ' + (storageFailed ? 'FAILED — ' + storageFailed + '; nothing is saved until you reload' : hasGM ? 'Tampermonkey' : hasGMLegacy ? 'Tampermonkey (old style)' : 'browser') + '\n' +
      'Settings: saved here ' + (settings.settingsAt ? ago(settings.settingsAt) + ' (' + new Date(settings.settingsAt).toLocaleString() + ')' : 'never') +
        ' · this story on GitHub: ' + (!chat ? '—' : (() => { const g = onGitHub(chat); return g.yes ? 'yes' : 'no (' + g.why + ')'; })() + ', changed ' + ago(chat.changedAt) + ', uploaded ' + ago(chat.syncedAt)) + ', last sync ' + ago(sync.at) + (sync.error ? ' (error: ' + sync.error + ')' : '') +
        ' · on GitHub: ' + (!settings.githubToken ? 'sync off' : sync.remoteSettings ? 'saved ' + new Date(sync.remoteSettings.at).toLocaleString() + ', keeper ' + sync.remoteSettings.keeper : 'none yet') + '\n' +
      (chat && stateMode(chat) ? 'Story state: ' + (chat.awaitingRebuild ? 'waiting for "Rebuild from whole chat" (made by the old version) · ' : '') + Object.keys(chat.state.chars).length + ' characters, ' +
        Object.keys(chat.state.threads).length + ' threads, ' + Object.keys(chat.state.secrets).length + ' secrets, ' + chat.state.moments.length + ' moments, ' + (chat.stateLog || []).length + ' changes · ' +
        (busy[chat.id] ? 'updating now: ' + ((progress[chat.id] || {}).step || '') + ' (' + ((progress[chat.id] || {}).done || 0) + ' of ' + ((progress[chat.id] || {}).total || '?') + ' steps)' : 'not updating') +
        (chat.stateReport ? ' · last update (' + chat.stateReport.replies + '): ' + chat.stateReport.applied + ' applied, ' + chat.stateReport.rejected.length + ' refused' : '') + '\n' +
        'Sizes: ' + stateSizes(chat) + '\n' + stateDiagnostics(chat) + refDiagnostics(chat) + '\n' : '') +
      'Memory health: ' + (chat ? memoryHealth(chat) : 'no chat') + '\n' +
      (chat && factsMode(chat) ? 'Fact quality: ' + factQualityText(chat) + '\n' : '') +
      (chat && factsMode(chat) ? sortingText(chat) : '') +
      (chat && keeperTestCache[chat.id] ? keeperTestText(keeperTestCache[chat.id]) : '') +
      'Summaries made with: ' + (chat && chat.log.length ? summaryVersions(chat).join(', ') : 'none yet') + (chat && chat.rebuiltWith ? ', rebuilt with v' + chat.rebuiltWith : '') + '\n' +
      'Pipeline: ' + (chat ? (() => { const st = stages(chat); return st.summaries + ' summaries (' + factsSplit(chat) + '), ' +
        chat.log.filter((e) => e.checked).length + ' facts-checked, ' + st.unfolded + ' waiting for story & characters, ' + st.unchaptered + ' waiting for a chapter, ' + st.chapters + ' chapters' +
        ' · settings: summaries every ' + settings.updateEvery + ', story & characters every ' + foldEvery() + ', chapter every ' + chapterSize() +
        ', ' + parallel() + ' at once, detail ' + settings.detail; })() : 'no chat'),
      'Pinned memory message: ' + (!settings.pinMemory ? 'off' : chat && chat.pinnedMemoryId ? chat.pinnedMemoryId.slice(0, 8) : 'none yet') +
        (chat && memoryInMessage(chat) ? ' · holds the memory (updated ' + ago(chat.memoryMsgAt || 0) + ')' : '') +
        (chat && memoryInMessage(chat) ? (pinnedUpToDate(chat) ? ' · up to date' : ' · out of date, updates when the story AI is idle') : '') +
        (chat && chat.memoryMsgChars ? ' · size ' + chat.memoryMsgChars.toLocaleString() + ' characters, about ' + tokensOf(chat.memoryMsgChars).toLocaleString() + ' tokens' : '') +
        (chat && chat.memoryMsgError ? ' · last update error: ' + chat.memoryMsgError : '') +
        (chat && chat.pinError ? ' · last pin error: ' + chat.pinError : ''),
      'Sync: ' + (sync.state === 'ok' ? 'last synced ' + ago(sync.at) : sync.state === 'error' ? 'error: ' + sync.error : 'off') +
        (chat ? ' · this chat changed ' + ago(chat.changedAt || 0) + ', saved to GitHub ' + ago(chat.syncedAt || 0) : ''),
      'Last check-up: ' + (chat && chat.reconReport ? ago(chat.reconReport.at) + ' · looked at ' + chat.reconReport.open + ' characters with open items and ' + chat.reconReport.secrets + ' secrets · ' + chat.reconReport.applied.length + ' applied, ' + chat.reconReport.skipped.length + ' not used' : 'never') + '\n' +
      'Last tidy-up: ' + (chat && chat.checked ? ago(chat.checked) : 'never') +
        (chat && chat.jobs ? ' · ' + ((chat.jobs.find((j) => j.kind === 'check') || {}).label || 'nothing needed fixing') : ''),
      'Recent jobs: ' + (chat && chat.jobs && chat.jobs.length ? chat.jobs.slice(0, 6).map((j) => (j.ok ? '✓ ' : '✗ ') + j.label +
        ' ' + Math.round((j.ms || 0) / 1000) + 's' + (j.error ? ' (' + j.error.slice(0, 80) + ')' : '')).join(' · ') : 'none'),
      'Memory size: ' + (chat ? 'story ' + chat.memory.length + ' characters · chapters ' + chat.chapters.reduce((n, c) => n + c.text.length, 0) + ' characters · ' + chat.entries.length + ' entries, ' +
        chat.entries.reduce((n, e) => n + e.text.length, 0) + ' characters' +
        (chat.entries.length ? ' (longest: ' + chat.entries.reduce((a, b) => (b.text.length > a.text.length ? b : a)).name + ', ' +
          Math.max(...chat.entries.map((e) => e.text.length)) + ')' : '') +
        ' · log ' + chat.log.length + ' entries, ' + chat.log.reduce((n, e) => n + e.text.length, 0) + ' characters' : 'no chat'),
      'Last chat error from MiniApps: ' + (lastChatError ? (lastChatError.helper ? 'helper chat, ' : 'story chat, ') +
        Math.round((Date.now() - lastChatError.at) / 1000) + 's ago: ' + (lastChatError.error || '(no message)') + (lastChatError.code ? ' · code ' + lastChatError.code : '') : 'none'),
      'Messages sent on this page: ' + sentStats.sent + ' · with memory attached: ' + sentStats.withMemory +
        (currentId && lastSentInfo[currentId] ? ' · last carried: ' + lastSentInfo[currentId] : ''),
      'Hook: ' + (hookStats ? JSON.stringify(hookStats) : 'not running'),
      '',
      // The last check-up in full (story words: what the keeper said and what was done with it).
      ...(chat && chat.reconReport ? ['Last check-up, applied:', ...(chat.reconReport.applied.length ? chat.reconReport.applied.map((l) => '  ✓ ' + l) : ['  (nothing)']),
        'Last check-up, not used:', ...(chat.reconReport.skipped.length ? chat.reconReport.skipped.map(([l, why]) => '  ✗ ' + l + '  ← ' + why) : ['  (nothing)']),
        'Last check-up, the keeper\'s whole answer:', chat.reconReport.answer || '(empty)', '',
        'Last check-up, goal levels set:', chat.reconReport.levels || '(none asked — every goal already has a level)', ''] : []),
      'Send requests (newest first; field names and short values, no message text):',
      ...(sendShapes.length ? sendShapes.map((x) => Math.round((Date.now() - x.at) / 1000) + 's ago' + (x.injected ? ' [memory attached]' : '') + ': ' + JSON.stringify(x.shape)) : ['(none yet)']),
      '',
      'Site requests to MiniApps (newest first, no message text):',
    ];
    const fmt = (a) => a.method + ' ' + a.url + ' → ' + a.status + (a.count > 1 ? ' ×' + a.count : '') +
      (a.note && a.note !== 'site' ? ' [' + a.note + ']' : '') + ' · messages: ' + a.found + ' · ' + a.info;
    const site = [...siteLog.values()].reverse();
    if (!site.length) lines.push('(none seen)');
    for (const a of site) lines.push(fmt(a));
    lines.push('', 'Live connection events (newest first):');
    const sock = [...sockLog.values()].reverse();
    if (!sock.length) lines.push('(none seen)');
    for (const w of sock) lines.push(w.dir + ' ' + w.event + (w.count > 1 ? ' ×' + w.count : '') + ' · messages: ' + w.found + ' · ' + w.info);
    lines.push('', 'Story Manager\'s own requests:');
    for (const a of [...ownLog.values()].reverse()) lines.push(fmt(a));
    lines.push('', 'Layout (to find out what hides the top bar):');
    lines.push(...layoutReport());
    lines.push('Since the page loaded: page scrolled up to ' + Math.round(layoutWatch.maxScroll) + ', visible area moved down up to ' +
      Math.round(layoutWatch.maxViewportTop) + ', window height ' + (layoutWatch.maxHeight ? layoutWatch.minHeight + '–' + layoutWatch.maxHeight : innerHeight));
    if (layoutWatch.first) {
      lines.push('First shift ' + Math.round((Date.now() - layoutWatch.first.at) / 1000) + 's ago (page ' + Math.round(layoutWatch.first.y) +
        ', visible area ' + Math.round(layoutWatch.first.vvTop) + ', panel ' + (layoutWatch.first.panelOpen ? 'open' : 'closed') + '):');
      layoutWatch.first.report.forEach((l) => lines.push('  ' + l));
    }
    lines.push('', 'All MiniApps addresses the browser requested on this page:');
    const counts = new Map();
    for (const r of apiResourceUrls()) {
      const k = r.type + ' ' + shortUrl(r.url) + (currentId && new RegExp(currentId, 'i').test(decodeUrl(r.url)) ? '  ← this chat' : '');
      counts.set(k, (counts.get(k) || 0) + 1);
    }
    if (!counts.size) lines.push('(none listed)');
    for (const [k, n] of [...counts].slice(-40)) lines.push(k + (n > 1 ? ' ×' + n : ''));
    return lines.join('\n');
  }

  // Watch for the whole page shifting at any time (not just when the panel is
  // open), keeping the worst state and a snapshot of the first shift.
  const layoutWatch = { maxScroll: 0, maxViewportTop: 0, minHeight: Infinity, maxHeight: 0, first: null };

  function watchLayout() {
    try {
      const se = document.scrollingElement || document.documentElement;
      const y = Math.max(window.scrollY, se ? se.scrollTop : 0, document.body ? document.body.scrollTop : 0);
      const vvTop = window.visualViewport ? window.visualViewport.offsetTop : 0;
      layoutWatch.maxScroll = Math.max(layoutWatch.maxScroll, y);
      layoutWatch.maxViewportTop = Math.max(layoutWatch.maxViewportTop, vvTop);
      layoutWatch.minHeight = Math.min(layoutWatch.minHeight, innerHeight);
      layoutWatch.maxHeight = Math.max(layoutWatch.maxHeight, innerHeight);
      if ((y > 0 || vvTop > 0) && !layoutWatch.first) {
        layoutWatch.first = { at: Date.now(), y, vvTop, panelOpen: !!(ui.panel && ui.panel.classList.contains('open')), report: layoutReport() };
      }
    } catch (e) { /* ignore */ }
  }
  window.addEventListener('scroll', watchLayout, { passive: true });
  window.addEventListener('resize', watchLayout, { passive: true });
  if (window.visualViewport) {
    window.visualViewport.addEventListener('scroll', watchLayout, { passive: true });
    window.visualViewport.addEventListener('resize', watchLayout, { passive: true });
  }

  // Where the page and the site's bars are, without any text from the page.
  function layoutReport() {
    const out = [];
    const r = (n) => Math.round(n);
    const se = document.scrollingElement || document.documentElement;
    const vv = window.visualViewport;
    out.push('Window ' + innerWidth + '×' + innerHeight + (vv ? ', visible ' + r(vv.width) + '×' + r(vv.height) + ' at ' + r(vv.offsetTop) : '') +
      ' · page scrolled ' + r(window.scrollY) + ' (page height ' + (se ? se.scrollHeight : '?') + ', body scroll ' + (document.body ? document.body.scrollTop : '?') + ')' +
      (pageScroll ? ' · when panel opened: ' + r(pageScroll.y) : ''));
    const cs = (e) => getComputedStyle(e);
    out.push('html overflow ' + cs(document.documentElement).overflowY + ', height ' + cs(document.documentElement).height +
      ' · body overflow ' + (document.body ? cs(document.body).overflowY + ', height ' + cs(document.body).height + ', position ' + cs(document.body).position : '?'));
    out.push('Elements around the page: ' + [...document.documentElement.children].map((e) => e.tagName.toLowerCase() + (e.id ? '#' + e.id : '')).join(', '));
    const label = (e) => e.tagName.toLowerCase() + (e.id ? '#' + e.id : '') +
      (typeof e.className === 'string' && e.className ? '.' + e.className.trim().split(/\s+/).slice(0, 3).join('.') : '');
    // Fixed or sticky bars, and anything near the top of the page.
    const bars = [];
    if (document.body) {
      for (const e of document.body.querySelectorAll('*')) {
        if (bars.length >= 8) break;
        const st = cs(e);
        if (st.position !== 'fixed' && st.position !== 'sticky') continue;
        const b = e.getBoundingClientRect();
        if (b.width < innerWidth * 0.5 || b.height < 20 || b.height > innerHeight * 0.5) continue;
        bars.push(label(e).slice(0, 60) + ' ' + st.position + ' top ' + r(b.top) + ' bottom ' + r(b.bottom) +
          (st.transform && st.transform !== 'none' ? ' transform ' + st.transform : '') + (st.display === 'none' || st.visibility === 'hidden' ? ' hidden' : ''));
      }
    }
    out.push('Fixed/sticky bars: ' + (bars.length ? '' : 'none found'));
    bars.forEach((b) => out.push('  ' + b));
    // Scrolled containers (e.g. the chat).
    const scrolled = [];
    if (document.body) {
      for (const e of document.body.querySelectorAll('*')) {
        if (scrolled.length >= 5) break;
        if (e.scrollTop > 0 && e.scrollHeight > e.clientHeight + 10) {
          const b = e.getBoundingClientRect();
          scrolled.push('  ' + label(e).slice(0, 60) + ' top ' + r(b.top) + ' height ' + r(b.height) + ' scrolled ' + r(e.scrollTop) + ' of ' + e.scrollHeight);
        }
      }
    }
    out.push('Scrolled containers: ' + (scrolled.length ? '' : 'none'));
    out.push(...scrolled);
    const host = document.getElementById('story-manager-root');
    if (host) {
      const b = host.getBoundingClientRect();
      out.push('Story Manager box: ' + cs(host).position + ' ' + r(b.width) + '×' + r(b.height) + ' at ' + r(b.top) + ',' + r(b.left));
    }
    return out;
  }

  // "Export for testing": everything Story Manager made from the story (the
  // summaries, their facts and source replies, check-up corrections and where
  // they came from, chapters, the memory, the built entries and the pinned
  // message) — never the chat's own messages. Used to test new versions on a
  // real story before they are released.
  function testExport(chat) {
    const version = typeof GM_info !== 'undefined' && GM_info && GM_info.script ? GM_info.script.version : '?';
    let pinned = '';
    // (Without the user's own message text that the pinned message carries.)
    try { const plan = buildPlan(chat, memoryMsgSize); if (plan) { plan.fillAll = true; pinned = composeMemory(plan, '').text; } } catch (e) { pinned = ''; }
    return {
      kind: 'story-manager-test-export', exportVersion: 1, smVersion: version, exportedAt: new Date().toISOString(),
      format: chat.format || 'classic',
      settings: { momentsShown: settings.momentsShown, detail: settings.detail },
      log: chat.log.map((e, i) => ({ reply: i + 1, id: e.id, v: e.v || '', chapter: e.chapter, folded: !!e.folded, summary: e.text, facts: e.facts || '', records: e.records || [], helperChat: e.hc || '', helperPos: e.hp || 0 })),
      manualRecords: chat.manualRecords || [], hiddenRecords: chat.hiddenRecords || [],
      reconRecords: chat.reconRecords || [], reconReport: chat.reconReport || null, reconAt: chat.reconAt || 0,
      secretAlias: chat.secretAlias || {}, commitReg: chat.commitReg || [], commitAlias: chat.commitAlias || {}, commitTier: chat.commitTier || {}, setupCast: chat.setupCast || null, sortings: chat.sortings || {}, keptMoments: chat.keptMoments || [], ignored: chat.ignored || [],
      relMap: chat.relMap || null, portraits: chat.portraits || {},
      chapters: (chat.chapters || []).map((c) => ({ title: c.title, text: c.text, short: c.short || '' })),
      memory: chat.memory || '', pinnedNote: chat.pinned || '',
      entries: (chat.entries || []).map((e) => ({ name: e.name, kind: e.kind, aliases: e.aliases || [], text: e.text, pinText: e.pinText || '', miniText: e.miniText || '' })),
      pinnedMessage: pinned,
      state: chat.state || null, stateLog: chat.stateLog || [], stateReport: chat.stateReport || null, stateRefused: chat.stateRefused || [],
      statePortraits: chat.statePortraits || {}, reviewAt: chat.reviewAt || 0, directorIdeas: chat.directorIdeas || null, reference: chat.reference || null,
    };
  }
  function exportForTesting() {
    const chat = currentId && chats[currentId];
    if (!chat) { toast('Open the story first.'); return; }
    const ok = downloadText('story-manager-test-' + currentId.slice(0, 8) + '.json', JSON.stringify(testExport(chat), null, 1));
    toast(ok ? 'Saved the test file. It holds your story\'s summaries and memory (not the chat itself).' : 'Could not save the file.', !ok);
  }
  // The same, plus the whole chat (every message of the user's and every reply, with the reply
  // number the manager gave it), so what the story said can be checked against what was recorded.
  async function exportWithStory() {
    const chat = currentId && chats[currentId];
    if (!chat) { toast('Open the story first.'); return; }
    if (!confirm('Export the memory together with the whole chat text? The file then holds your full story, so share it only where you want it.')) return;
    toast('Reading the whole chat…');
    let msgs;
    try { msgs = await fetchMessages(chat.id, { mode: 'full' }); } catch (e) { toast('Could not read the chat: ' + (e.message || e), true); return; }
    const atOf = new Map(chat.log.map((e) => [e.id, e.at]));
    const data = Object.assign(testExport(chat), {
      kind: 'story-manager-test-export-with-story',
      story: msgs.filter((m) => m.role === 'user' || m.role === 'assistant').map((m, i) => ({
        i: i + 1, role: m.role, id: m.id, reply: atOf.get(m.id) || null,
        held: m.role === 'assistant' && !atOf.has(m.id) && m.id !== chat.greetingId ? true : undefined,
        greeting: m.id === chat.greetingId ? true : undefined,
        text: m.role === 'user' ? String(m.text || '').replace(MEM_BLOCK_RE, '').trim() : String(m.text || ''),
      })),
    });
    const ok = downloadText('story-manager-check-' + chat.id.slice(0, 8) + '.json', JSON.stringify(data, null, 1));
    toast(ok ? 'Saved: memory and the whole story (' + data.story.length + ' messages).' : 'Could not save the file.', !ok);
  }
  function diagnosticsBox() {
    const box = el('textarea', { readonly: true, class: 'diag' });
    box.style.display = 'none';
    box.style.minHeight = '220px';
    const show = async () => {
      const c = currentId && chats[currentId];
      if (c && !(c.id in keeperTestCache)) { try { keeperTestCache[c.id] = await Store.get('keeperTest:' + c.id, null); } catch (e) { keeperTestCache[c.id] = null; } }
      box.value = diagnosticsText();
      box.style.display = '';
    };
    const copy = async () => {
      await show();
      // No select()/focus here: it would scroll the page (see togglePanel).
      try { await navigator.clipboard.writeText(box.value); toast('Diagnostics copied — paste them to Claude'); } catch (e) { toast('Long-press the text in the box to copy it'); }
    };
    return el('div', {},
      el('div', { class: 'btns' },
        el('button', { class: 'btn', onclick: show }, 'Diagnostics'),
        el('button', { class: 'btn', onclick: copy }, 'Copy diagnostics'),
        el('button', { class: 'btn', onclick: exportForTesting }, 'Export for testing'),
        el('button', { class: 'btn', onclick: exportWithStory, title: 'The memory plus the whole chat text, to check how well the manager is doing' }, 'Export with the story'),
        el('button', { class: 'btn', onclick: async () => {
          const c = currentId && chats[currentId];
          if (!c) { toast('Open the story first.'); return; }
          if (busy[c.id]) { toast('The story is being updated right now — try again in a moment'); return; }
          if (!confirm('Delete this story\'s memory from Story Manager — on this device, your other devices and GitHub sync? This cannot be undone. The chat itself on MiniApps is not touched (delete it there if you want it gone too).')) return;
          await forgetStory(c.id);
          scheduleSync();
          renderPanel(true);
          toast('The story\'s memory is deleted.');
        } }, '🗑 Delete this story\'s memory')),
      el('details', { class: 'entrybox' }, el('summary', {}, '🧪 Keeper test'), el('div', { class: 'btns' },
        el('button', { class: 'btn', onclick: async () => {
          const chat = currentId && chats[currentId];
          if (!chat || !factsMode(chat)) { toast('Open a story that uses the facts format first.'); return; }
          if (busy[chat.id]) { toast('The memory is being updated right now — try again in a moment'); return; }
          const which = prompt('Keeper test: summarise 30 replies (10 early, 10 middle, 10 late) twice and compare. About 20 requests; nothing in the story changes.\n\nType 1 to compare the current rules with compact rules, or 2 to compare the current rules with and without the context normal processing sends (scene and open goals).', '2');
          if (which !== '1' && which !== '2') return;
          await runKeeperTest(chat.id, which === '2' ? 'context' : 'rules');
        } }, 'Keeper test (A/B)'),
        el('button', { class: 'btn', onclick: async () => {
          const chat = currentId && chats[currentId];
          const r = chat && (keeperTestCache[chat.id] || await Store.get('keeperTest:' + chat.id, null));
          if (!r) { toast('No keeper test yet for this story.'); return; }
          if (!confirm('The file holds the 30 test replies themselves (story text) and both keepers\' answers, so the results can be checked by hand. Save it?')) return;
          downloadText('story-manager-keeper-test-' + chat.id.slice(0, 8) + '.json', JSON.stringify(r, null, 1));
        } }, 'Download keeper test'))),
      box);
  }

  function settingsView() {
    const s = settings;
    const f = {};
    const providerSel = el('select', {},
      el('option', { value: 'miniapps' }, 'MiniApps bot (no key, uses your MiniApps credits)'),
      el('option', { value: 'gemini' }, 'Google Gemini (free key available)'),
      el('option', { value: 'anthropic' }, 'Anthropic Claude'),
      el('option', { value: 'openai' }, 'OpenAI-compatible (OpenAI, OpenRouter, Groq…)'));
    providerSel.value = s.provider;
    f.provider = providerSel;
    f.apiKey = el('input', { type: 'password', value: s.apiKey, placeholder: 'Paste your API key', autocomplete: 'off' });
    f.model = el('input', { value: s.model, placeholder: 'default: ' + (DEFAULT_MODELS[s.provider] || '') });
    f.baseUrl = el('input', { value: s.baseUrl, placeholder: 'https://openrouter.ai/api/v1' });
    f.miniappsSlug = el('input', { value: s.miniappsSlug, placeholder: 'claude-37' });
    f.helperRotate = el('input', { type: 'number', min: '0', value: String(s.helperRotate) });
    f.updateEvery = el('input', { type: 'number', min: '1', value: String(s.updateEvery) });
    f.holdBack = el('input', { type: 'number', min: '0', value: String(s.holdBack == null ? 2 : s.holdBack) });
    f.foldEvery = el('input', { type: 'number', min: '1', value: String(s.foldEvery) });
    f.chapterSize = el('input', { type: 'number', min: '4', value: String(s.chapterSize) });
    f.parallel = el('select', {}, ...[1, 2, 3, 4, 5].map((n) => el('option', { value: String(n), selected: Number(s.parallel) === n ? '' : null }, String(n))));
    f.injectEvery = el('input', { type: 'number', min: '0', value: String(s.injectEvery) });
    f.detail = el('select', {}, ...Object.entries(DETAIL).map(([k, d]) => el('option', { value: k, selected: s.detail === k ? '' : null }, d.label)));
    f.logAttach = el('input', { type: 'number', min: '0', value: String(s.logAttach) });
    f.injectBudget = el('input', { type: 'number', min: '2000', step: '1000', value: String(s.injectBudget) });
    f.pinMemory = el('input', { type: 'checkbox', id: 'smx-pin' });
    f.pinMemory.checked = s.pinMemory !== false;
    f.memoryMessage = el('input', { type: 'checkbox', id: 'smx-memmsg' });
    f.memoryMessage.checked = s.memoryMessage !== false;
    f.githubToken = el('input', { type: 'password', value: s.githubToken || '', placeholder: 'GitHub token (gist access only)', autocomplete: 'off' });
    f.hideHelpers = el('input', { type: 'checkbox', id: 'smx-hide' });
    f.hideHelpers.checked = s.hideHelpers !== false;
    f.autoEnable = el('input', { type: 'checkbox', id: 'smx-auto' });
    f.autoEnable.checked = s.autoEnable;
    f.blockSounds = el('input', { type: 'checkbox', id: 'smx-sounds' });
    f.fixEditJump = el('input', { type: 'checkbox', id: 'smx-editjump' });
    f.fixEditJump.checked = s.fixEditJump !== false;
    f.blockSounds.checked = s.blockSounds !== false;
    f.newFormat = el('select', {}, el('option', { value: 'facts' }, 'Facts (new): characters built from facts'), el('option', { value: 'classic' }, 'Classic'));
    f.newFormat.value = s.newFormat === 'classic' ? 'classic' : 'facts';
    f.momentsShown = el('select', {}, el('option', { value: 'important' }, 'Shortened: what matters for the story (everything stays stored)'), el('option', { value: 'all' }, 'Everything in full'));
    f.momentsShown.value = s.momentsShown === 'all' ? 'all' : 'important';
    f.threadsShown = el('select', {}, el('option', { value: 'records' }, 'Built from the goals (always matches them)'), el('option', { value: 'keeper' }, "The keeper's own text"));
    f.threadsShown.value = s.threadsShown === 'keeper' ? 'keeper' : 'records';
    f.buttonSide = el('select', {},
      el('option', { value: 'right' }, 'Bottom right'), el('option', { value: 'left' }, 'Bottom left'),
      el('option', { value: 'top-right' }, 'Top right'), el('option', { value: 'top-left' }, 'Top left'),
      el('option', { value: 'middle-right' }, 'Middle right'));
    f.buttonSide.value = s.buttonSide;
    f.director = el('select', {}, el('option', { value: 'lively' }, 'Lively: also complications, consequences, surprises'), el('option', { value: 'gentle' }, 'Gentle: missing people, things due, old threads'), el('option', { value: 'off' }, 'Off'));
    f.director.value = ['off', 'gentle'].includes(s.director) ? s.director : 'lively';

    const keyBox = el('div', {}, el('label', {}, 'API key'), f.apiKey, el('label', {}, 'Model'), f.model);
    const baseBox = el('div', {}, el('label', {}, 'Base URL'), f.baseUrl,
      el('div', { class: 'hint' }, 'OpenRouter: https://openrouter.ai/api/v1 · OpenAI: https://api.openai.com/v1 · Groq: https://api.groq.com/openai/v1'));
    const sameBot = toolCache && storyTool(toolCache.id);
    const slugBox = el('div', {}, el('label', {}, 'MiniApps bot used as memory keeper (slug from its URL)'), f.miniappsSlug,
      sameBot ? el('div', { class: 'error' }, '⚠ This is a bot you also write stories with. Use a different bot here: otherwise MiniApps can open Story Manager\'s helper chats as your latest chat with it.') : null,
      el('div', { class: 'hint' }, 'Memory updates are sent to this bot in one helper chat in your MiniApps history (uses MiniApps credits).'),
      el('label', {}, 'Start a fresh helper chat every … requests (0 = always the same chat)'), f.helperRotate,
      el('div', { class: 'hint' }, 'A helper chat that gets too long can make the bot stop answering. 30 is a safe default; lower it if the bot still errors, raise it for fewer chats in your history.'),
      el('div', { class: 'hint' }, 'The helper chat grows with every update. If updates get slow or start failing, set this to e.g. 20.'));
    const showProvider = () => {
      const p = providerSel.value;
      keyBox.style.display = p === 'miniapps' ? 'none' : '';
      baseBox.style.display = p === 'openai' ? '' : 'none';
      slugBox.style.display = p === 'miniapps' ? '' : 'none';
      f.model.placeholder = 'default: ' + (DEFAULT_MODELS[p] || '');
    };
    providerSel.addEventListener('change', showProvider);
    showProvider();

    const collect = () => ({
      provider: f.provider.value,
      apiKey: f.apiKey.value.trim(),
      keysCleared: !f.apiKey.value.trim() && !!settings.apiKey, // (the box was emptied on purpose)
      model: f.model.value.trim(),
      baseUrl: f.baseUrl.value.trim(),
      miniappsSlug: f.miniappsSlug.value.trim() || 'claude-37',
      helperRotate: Math.max(0, parseInt(f.helperRotate.value, 10) || 0),
      rotateSet: true,
      updateEvery: Math.max(1, parseInt(f.updateEvery.value, 10) || 1),
      holdBack: Math.max(0, parseInt(f.holdBack.value, 10) || 0),
      foldEvery: Math.max(1, parseInt(f.foldEvery.value, 10) || DEFAULT_SETTINGS.foldEvery),
      chapterSize: Math.max(4, parseInt(f.chapterSize.value, 10) || DEFAULT_SETTINGS.chapterSize),
      parallel: Math.min(MAX_PARALLEL, Math.max(1, parseInt(f.parallel.value, 10) || 1)),
      injectEvery: Math.max(0, parseInt(f.injectEvery.value, 10) || 0),
      detail: f.detail.value,
      logAttach: Math.max(0, parseInt(f.logAttach.value, 10) || 0),
      injectBudget: Math.max(2000, parseInt(f.injectBudget.value, 10) || DEFAULT_SETTINGS.injectBudget),
      attachSet: true,
      autoEnable: f.autoEnable.checked,
      newFormat: f.newFormat.value,
      momentsShown: f.momentsShown.value,
      threadsShown: f.threadsShown.value,
      director: f.director.value,
      blockSounds: f.blockSounds.checked,
      fixEditJump: f.fixEditJump.checked,
      hideHelpers: f.hideHelpers.checked,
      githubToken: f.githubToken.value.trim(),
      // A different token may belong to another GitHub account: find its gist again.
      gistId: f.githubToken.value.trim() === (s.githubToken || '') ? s.gistId || '' : '',
      pinMemory: f.pinMemory.checked,
      memoryMessage: f.memoryMessage.checked,
      buttonSide: f.buttonSide.value,
    });

    // explicit: the "Save settings" button, which always makes these the
    // newest settings (the user pressed it on purpose). "Sync now" and "Test
    // connection" save too, but only a real change to a shared setting counts
    // there, so they never send the form's old values over newer ones.
    const save = async (explicit) => {
      const next = Object.assign({}, DEFAULT_SETTINGS, collect());
      const changed = SHARED_SETTINGS.some((k) => JSON.stringify(next[k]) !== JSON.stringify(settings[k]));
      next.settingsAt = changed || explicit === true ? Date.now() : settings.settingsAt;
      settings = next;
      publishSounds();
      scheduleSync(); // the settings follow to your other devices
      toolCache = null;
      await Store.set('settings', settings);
      ui.fab.className = 'fab ' + settings.buttonSide;
      setStatus();
      publishInjectMap();
      publishHidden();
      toast('Settings saved');
    };

    const test = async () => {
      await save();
      toast('Testing…');
      try {
        const out = await callLLM('Reply with exactly: OK', 'Say OK.');
        toast('Connection works ✓ (' + String(out).trim().slice(0, 40) + ')');
      } catch (e) {
        toast('Test failed: ' + (e.message || e), true);
      }
    };

    const backup = el('textarea', { placeholder: 'Backup data appears here / paste a backup to import' });
    const exportAll = async () => {
      const data = { version: 1, settings: Object.assign({}, settings, { apiKey: '', githubToken: '', gistId: '' }), chats: {} };
      for (const id of chatIndex) data.chats[id] = await getChat(id, false);
      backup.value = JSON.stringify(data);
      try { await navigator.clipboard.writeText(backup.value); toast('Backup copied to clipboard'); } catch (e) { toast('Backup ready — long-press the box to copy it'); }
    };
    const importAll = async () => {
      let data;
      try { data = JSON.parse(backup.value); } catch (e) { toast('That is not a valid backup', true); return; }
      if (!data || !data.chats) { toast('That is not a valid backup', true); return; }
      for (const [id, c] of Object.entries(data.chats)) {
        if (!c) continue;
        chats[id] = Object.assign(newChat(id), c, { id });
        if (!chatIndex.includes(id)) chatIndex.push(id);
        await Store.set('chat:' + id, chats[id]);
      }
      await Store.set('chatIndex', chatIndex);
      publishInjectMap();
      toast('Imported ' + Object.keys(data.chats).length + ' chats');
      renderPanel(true);
    };

    return el('div', {},
      el('label', {}, 'Memory keeper AI'), providerSel,
      keyBox, baseBox, slugBox,
      // (The old format's settings — summary detail, fold interval, attachment sizes — are kept
      // stored but not shown: State stories do not use them.)
      el('label', {}, 'Read new AI replies into the story every … replies'), f.updateEvery,
      el('label', {}, 'Wait until the newest … AI replies are no longer the newest'), f.holdBack,
      el('div', { class: 'hint' }, 'They are summarised only once newer replies follow, so a reply you have redone is never summarised. 0 = no waiting.'),
      el('label', {}, 'Chapter length (AI replies)'), f.chapterSize,
      el('label', {}, 'Attach the memory to every … messages you send (0 = never)'), f.injectEvery,
      el('div', { class: 'row' }, f.pinMemory, el('label', { for: 'smx-pin' }, 'Pin the newest message that carries the memory')),
      el('div', { class: 'hint' }, 'MiniApps (PRO) keeps pinned messages in the AI\'s memory however long the chat gets. Uses one of the 2 pin slots; your own pins are left alone.'),
      el('div', { class: 'row' }, f.memoryMessage, el('label', { for: 'smx-memmsg' }, 'Keep the memory in that pinned message, updated in place')),
      el('div', { class: 'hint' }, 'The pinned message is edited (without a new reply) whenever the memory changes, so your new messages carry no memory and the chat stays short. If an edit fails, the memory is attached to messages again.'),
      el('div', { class: 'row' }, f.hideHelpers, el('label', { for: 'smx-hide' }, 'Hide the helper chats from MiniApps\' chat lists')),
      el('div', { class: 'row' }, f.autoEnable, el('label', { for: 'smx-auto' }, 'Automatically manage new chats')),
      el('div', { class: 'row' }, f.fixEditJump, el('label', { for: 'smx-editjump' }, 'Keep the chat still while editing a message (MiniApps jumps it)')),
      el('div', { class: 'row' }, f.blockSounds, el('label', { for: 'smx-sounds' }, 'Block MiniApps\' own sounds (so your music is not paused)')),
      el('div', { class: 'hint' }, 'Stops MiniApps\' ringtones and notification sounds, and keeps its audio channel off until you tap something. Turn off if a MiniApps voice feature stops working.'),
      el('label', {}, 'Ideas for what could happen next (so the story moves without you asking)'), f.director,
      el('div', { class: 'hint' }, 'Every ' + DIRECTOR_EVERY + ' replies the keeper suggests a few things — someone you have not seen for a while, something due, an old promise, a complication — and the story AI brings one in when it fits. Ideas only: nothing is recorded until it happens in the story.'),
      el('label', {}, 'Button position'), f.buttonSide,
      el('div', { class: 'btns' },
        el('button', { class: 'btn primary', onclick: () => save(true) }, 'Save settings'),
        el('button', { class: 'btn', onclick: test }, 'Test connection')),
      compareBox(),
      el('label', {}, 'Sync between your devices (GitHub)'), f.githubToken,
      el('div', { class: 'hint' }, 'Keeps the memory of every chat the same on your phone and PC, automatically, in a private GitHub Gist. ',
        el('a', { href: 'https://github.com/settings/tokens/new?scopes=gist&description=Story%20Manager%20sync', target: '_blank', rel: 'noopener' }, 'Make a token'),
        ' (sign in or create a free GitHub account, set "Expiration" to "No expiration", leave only "gist" ticked, tap "Generate token", copy it), paste it here on every device and tap Save settings. ' +
        (sync.state === 'ok' ? 'Last synced ' + ago(sync.at) + '.' : sync.state === 'error' ? 'Sync error: ' + sync.error : 'Not set up.')),
      el('div', { class: 'btns' }, el('button', { class: 'btn', onclick: async () => {
        await save();
        toast('Syncing…');
        await runSync();
        toast(sync.state === 'ok' ? 'Synced ✓' : sync.state === 'error' ? 'Sync failed: ' + sync.error : 'Paste a GitHub token first', sync.state === 'error');
        renderPanel(true);
      } }, 'Sync now'),
      el('button', { class: 'btn', disabled: !s.githubToken, onclick: async () => {
        const link = 'https://miniapps.ai/#smx-sync=' + s.githubToken;
        try { await navigator.clipboard.writeText(link); toast('Sync link copied. Send it to yourself and open it on your other device (logged in to MiniApps, with Story Manager installed). Keep it private: it contains your token.'); } catch (e) { prompt('Copy this link and open it on your other device:', link); }
      } }, 'Copy sync link')),
      el('label', {}, 'Backup / move to another device (API key is not included)'), backup,
      el('div', { class: 'btns' },
        el('button', { class: 'btn', onclick: exportAll }, 'Export'),
        el('button', { class: 'btn', onclick: importAll }, 'Import')));
  }

  let startCalled = false;
  function startUI() {
    if (startCalled) return;
    startCalled = true;
    stage = 'waiting for saved data';
    ready
      .catch((e) => console.warn('[Story Manager] could not load saved data', e))
      .then(() => {
        stage = 'building the button';
        try {
          buildUI();
          uiStarted = true;
        } catch (e) {
          uiStarted = true;
          alert('Story Manager could not start: ' + (e && e.message ? e.message : e));
          return;
        }
        let shown = false;
        try { shown = sessionStorage.getItem('smx:hello') === '1'; sessionStorage.setItem('smx:hello', '1'); } catch (e) { /* ignore */ }
        if (!shown) toast('📖 Story Manager is running');
        const m = location.href.match(UUID_RE);
        if (m) setCurrent(m[0].toLowerCase());
      });
  }

  try {
    if (typeof GM_registerMenuCommand === 'function') {
      GM_registerMenuCommand('📖 Open Story Manager', () => { buildUI(); togglePanel(true); });
    }
  } catch (e) { /* ignore */ }

  stage = 'waiting for the page to load';
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', startUI);
    window.addEventListener('load', startUI);
    // The button only needs the page's body, not the whole page: on a phone the page can take
    // a long time to finish loading, so start as soon as the body is there.
    const early = setInterval(() => { if (startCalled) clearInterval(early); else if (document.body) { clearInterval(early); startUI(); } }, 300);
  } else {
    startUI();
  }
})();
