// ==UserScript==
// @name         Story Manager 4
// @namespace    https://github.com/randommail5364-netizen/Story-Manager
// @version      4.0.0-dev.1
// @description  Keeps a "story state" for MiniApps.ai stories (characters, relationships, threads, secrets, world) and feeds it back to the AI. Work in progress: not ready to install.
// @match        https://miniapps.ai/*
// @run-at       document-start
// @grant        none
// ==/UserScript==

// Work in progress (see docs/state-format-plan.md). Phase 1: the state, its changes, the rules
// they must pass, the history and rewinds. Nothing here talks to MiniApps or a keeper yet.

(function () {
  'use strict';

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
  const TRAIT_FIELDS = new Set(['personality', 'values', 'motivations', 'fears', 'conflicts', 'style', 'patterns']);
  // How they are now (each holds one current value, replaced when it changes).
  const NOW_FIELDS = ['where', 'doing', 'feeling', 'wants'];
  // Fields with one value (set replaces it); the rest are lists of items (note adds, drop retires).
  const SINGLE_FIELDS = new Set(['basics', 'appearance', 'backstory'].concat(NOW_FIELDS));
  const CHAR_FIELDS = new Set(LASTING_FIELDS.concat(NOW_FIELDS, ['development']));
  const CHAR_KINDS = new Set(['person', 'place', 'group', 'item', 'creature', 'other']);
  // One character's own view of another.
  const VIEW_PARTS = new Set(['feelings', 'trust', 'thinks', 'intends']);
  const GROUP_PARTS = new Set(['dynamic', 'roles', 'agreements', 'tensions', 'plans']);
  const THREAD_KINDS = new Set(['goal', 'promise', 'appointment', 'mystery']);
  const THREAD_LEVELS = new Set(['major', 'minor', 'routine']);
  const THREAD_STATUS = new Set(['active', 'waiting', 'done', 'failed', 'cancelled']); // ("dormant" is not set: see threadStatus)
  const CLOSED_STATUS = new Set(['done', 'failed', 'cancelled']);
  const INFO_TYPES = new Set(['event', 'intention', 'belief', 'suspicion', 'hypothetical']);
  const CERTAINTY = new Set(['explicit', 'inferred', 'uncertain']);
  const KNOW_KINDS = new Set(['knows', 'suspects', 'believes']);
  const EDIT_MODES = new Set(['correction', 'locked']);
  // A thread untouched this many replies is shown as dormant (never closed for it).
  const DORMANT_AFTER = 50;

  function emptyState() {
    return { v: 1, chars: {}, groups: {}, threads: {}, secrets: {}, bonds: {}, world: {}, moments: [], rules: [], seen: {} };
  }
  const normText = (t) => String(t == null ? '' : t).toLowerCase().replace(/[’‘`]/g, "'").replace(/[“”]/g, '"').replace(/[^\p{L}\p{N}'" ]+/gu, ' ').replace(/\s+/g, ' ').trim();
  const slug = (t) => normText(t).replace(/['"]/g, '').split(' ').filter(Boolean).slice(0, 5).join('-').slice(0, 40) || 'item';
  function newId(taken, base) {
    let id = slug(base), i = 2;
    while (taken[id]) id = slug(base) + '-' + i++;
    return id;
  }
  const bondKey = (a, b) => [a, b].sort().join('|');
  // A trait counts once two different replies showed it, or the user set it.
  const established = (item) => item.by === 'user' || new Set(item.from).size >= 2;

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
        return c.name && String(c.name).trim() ? guarded(ch(c.char).nameBy) : 'no name';
      case 'set': case 'note': case 'drop': {
        const x = ch(c.char);
        if (!x) return 'no such character';
        if (!CHAR_FIELDS.has(c.field)) return 'unknown field "' + c.field + '"';
        if (c.op === 'set' && !SINGLE_FIELDS.has(c.field)) return '"' + c.field + '" is a list: use note';
        if (c.op !== 'set' && SINGLE_FIELDS.has(c.field)) return '"' + c.field + '" has one value: use set';
        if (c.op !== 'drop' && !c.item && !String(c.text || '').trim()) return 'no text';
        if (NOW_FIELDS.includes(c.field)) { if (c.field !== 'wants' && type === 'intention') return 'a plan, not how things are'; }
        else if (!event && by !== 'user') return 'lasting things need something that happened';
        const items = x.fields[c.field] || [];
        if (c.op === 'drop') { const it = items.find((i) => i.id === c.item && !i.retired); return it ? guarded(it) : 'no such item'; }
        if (c.op === 'note' && c.item) { const it = items.find((i) => i.id === c.item && !i.retired); if (!it) return 'no such item'; }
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
      case 'join': case 'leave':
        if (!s.groups[c.group]) return 'no such group';
        if (!ch(c.char)) return 'no such character';
        return event || by === 'user' ? '' : 'needs something that happened';
      case 'addThread':
        if (!THREAD_KINDS.has(c.kind || 'goal')) return 'unknown kind "' + c.kind + '"';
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
          if (c.at <= (t.openedAt || 0) && by !== 'user') return 'the evidence is not after the thread was opened';
          if (!quoteOk()) return c.quote ? 'the quote is not in that reply' : 'no quote from the reply';
        }
        return '';
      }
      case 'addSecret':
        if (!ch(c.owner)) return 'its owner is not a known character';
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
          if ((sec.knows[c.who] || {}).kind === 'knows') return 'already knows';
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
          if (a.owners.slice().sort().join() !== b.owners.slice().sort().join()) return 'two people\'s separate threads are never merged';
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
        const id = newId(Object.fromEntries(items.map((i) => [i.id, 1])), c.text);
        items.push(mark({ id, text: String(c.text), from: [c.at], type: c.type || 'event' }));
        return id;
      }
      case 'note': {
        const x = s.chars[c.char];
        const items = x.fields[c.field] || (x.fields[c.field] = []);
        const same = c.item ? items.find((i) => i.id === c.item) : items.find((i) => !i.retired && normText(i.text) === normText(c.text));
        if (same) { if (!same.from.includes(c.at)) same.from.push(c.at); if (by === 'user') mark(same); if (c.text && by === 'user') same.text = String(c.text); return same.id; }
        const id = newId(Object.fromEntries(items.map((i) => [i.id, 1])), c.text);
        items.push(mark({ id, text: String(c.text), from: [c.at] }));
        return id;
      }
      case 'drop': { const it = s.chars[c.char].fields[c.field].find((i) => i.id === c.item); it.retired = c.at; return c.item; }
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
      case 'leave': { const g = s.groups[c.group]; g.members = g.members.filter((m) => m !== c.char); return c.group; }
      case 'addThread': {
        const id = c.id && !s.threads[c.id] ? c.id : newId(s.threads, c.text);
        s.threads[id] = mark({ id, kind: c.kind || 'goal', level: c.level || 'minor', owners: c.owners.slice(), text: String(c.text), status: 'active', openedAt: c.at, steps: [], type: c.type || 'event' });
        return id;
      }
      case 'step': { const t = s.threads[c.thread]; t.steps.push({ at: c.at, text: String(c.text) }); if (t.status === 'waiting') t.status = 'active'; return c.thread; }
      case 'status': {
        const t = s.threads[c.thread];
        t.status = c.status;
        if (CLOSED_STATUS.has(c.status)) { t.closedAt = c.at; t.how = String(c.how || ''); } else { delete t.closedAt; delete t.how; }
        if (by === 'user') mark(t);
        return c.thread;
      }
      case 'addSecret': {
        const id = c.id && !s.secrets[c.id] ? c.id : newId(s.secrets, c.text);
        s.secrets[id] = { id, owner: c.owner, text: String(c.text), at: c.at, knows: { [c.owner]: { kind: 'knows', at: c.at, how: 'theirs' } } };
        return id;
      }
      case 'knows': {
        const kind = c.kind || 'knows';
        const sec = s.secrets[c.secret];
        // Knowing is not undone by a later suspicion or false belief.
        if ((sec.knows[c.who] || {}).kind === 'knows' && kind !== 'knows') return c.secret;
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
          b.openedAt = Math.min(a.openedAt, b.openedAt);
          (b.mergedFrom || (b.mergedFrom = [])).push(c.from);
          delete s.threads[c.from];
          return c.into;
        }
        const a = s.chars[c.from], b = s.chars[c.into];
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
      default: throw new Error('unknown change ' + c.op);
    }
  }

  // Applies one request's changes: each is checked against the state as it is at that point
  // (so a thread added earlier in the same answer can be closed later in it). Repeats of a
  // change already applied are skipped. All accepted changes go in together or none do.
  // ctx: { maxAt, replyText(at), run }. Returns { state, accepted, rejected, repeated, log }.
  const changeKey = (c) => JSON.stringify(Object.keys(c).filter((k) => k !== 'run' && k !== 'quote' && k !== 'how' && k !== 'key').sort().map((k) => [k, c[k]]));
  function applyChanges(state, changes, ctx = {}) {
    const s = JSON.parse(JSON.stringify(state || emptyState()));
    const accepted = [], rejected = [], repeated = [], log = [];
    try {
      for (const raw of changes || []) {
        const c = Object.assign({}, raw);
        const key = changeKey(c);
        if (s.seen[key]) { repeated.push(c); continue; }
        const why = changeProblem(s, c, ctx);
        if (why) { rejected.push([raw, why]); continue; }
        const id = applyChange(s, c);
        // Recorded with the IDs it made, so a replay builds exactly the same state.
        if (/^add/.test(c.op) || c.op === 'moment') c.id = id;
        s.seen[key] = 1;
        accepted.push(c);
        log.push(Object.assign({ run: ctx.run || '' }, c, { key }));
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
      s.seen[c.key || changeKey(c)] = 1;
    }
    return s;
  }
  // A rewind: the story goes on from before reply `n` (it was edited or redone, and what came
  // after it is gone). The changes from reply n on are dropped and the state rebuilt locally.
  function rewindState(chat, n) {
    chat.stateLog = (chat.stateLog || []).filter((c) => c.at < n);
    chat.state = replayState(chat.stateLog);
    return chat.state;
  }
  // Undo one keeper request (its run).
  function undoRun(chat, run) {
    chat.stateLog = (chat.stateLog || []).filter((c) => c.run !== run);
    chat.state = replayState(chat.stateLog);
    return chat.state;
  }
  // </state-core>
})();
