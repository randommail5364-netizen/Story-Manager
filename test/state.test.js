// Story Manager 4, phase 1: the state, its changes, their rules, the history and rewinds.
// No keeper and no MiniApps: plain checks of story-manager.user.js's state core.
'use strict';
const fs = require('fs');
const path = require('path');
const assert = require('assert');

const src = fs.readFileSync(path.join(__dirname, '..', 'story-manager.user.js'), 'utf8');
const core = src.slice(src.indexOf('// <state-core>'), src.indexOf('// </state-core>'));
const lib = new Function(core + '\nreturn { emptyState, applyChanges, replayState, rewindState, undoRun, threadStatus, established, changeProblem };')();

let n = 0, failed = 0;
function test(name, fn) { n++; try { fn(); console.log('  ✓ ' + name); } catch (e) { failed++; console.log('  ✗ ' + name + '\n    ' + String(e.message).split('\n').slice(0, 6).join('\n    ')); } }

// A small story: reply texts by number, and a chat that applies keeper answers in order.
function story(texts) {
  const chat = { state: lib.emptyState(), stateLog: [] };
  let run = 0;
  chat.apply = (changes, maxAt = texts.length) => {
    const r = lib.applyChanges(chat.state, changes, { maxAt, replyText: (at) => texts[at - 1] || '', run: 'r' + ++run });
    chat.state = r.state;
    chat.stateLog = chat.stateLog.concat(r.log);
    return r;
  };
  return chat;
}
const cast = (...names) => names.map((name, i) => ({ op: 'addChar', id: name.toLowerCase(), name, at: 1 }));
const why = (r) => r.rejected.map(([, w]) => w).join(' | ');

console.log('Story Manager 4: the state');

test('characters, a goal and its closing with a real quote', () => {
  const c = story(['Ilse promised to take Ren to the lantern festival.', 'They walked under the lanterns at dusk, hand in hand.']);
  let r = c.apply(cast('Ilse', 'Ren').concat([{ op: 'addThread', id: 'lanterns', kind: 'promise', owners: ['ilse'], text: 'take Ren to the lantern festival', at: 1 }]));
  assert.strictEqual(r.accepted.length, 3, why(r));
  r = c.apply([{ op: 'status', thread: 'lanterns', status: 'done', how: 'they went', at: 2, quote: 'walked under the lanterns at dusk' }]);
  assert.strictEqual(r.accepted.length, 1, why(r));
  assert.strictEqual(c.state.threads.lanterns.status, 'done');
  assert.strictEqual(c.state.threads.lanterns.closedAt, 2);
});

test('a suggestion, a plan or something uncertain never closes a thread; a hypothetical is not recorded', () => {
  const c = story(['They set the wedding date.', '"Maybe we should cancel the wedding," Ren said.']);
  c.apply(cast('Ilse', 'Ren').concat([{ op: 'addThread', id: 'wedding', kind: 'appointment', owners: ['ilse', 'ren'], text: 'the wedding', at: 1 }]));
  for (const type of ['intention', 'belief', 'suspicion']) {
    const r = c.apply([{ op: 'status', thread: 'wedding', status: 'cancelled', at: 2, type, quote: 'Maybe we should cancel the wedding' }]);
    assert(/only something that happened/.test(why(r)), type + ': ' + why(r));
  }
  let r = c.apply([{ op: 'status', thread: 'wedding', status: 'cancelled', at: 2, certainty: 'uncertain', quote: 'Maybe we should cancel the wedding' }]);
  assert(/only something that happened/.test(why(r)), why(r));
  r = c.apply([{ op: 'addThread', owners: ['ren'], text: 'move to the coast if it rains', at: 2, type: 'hypothetical' }]);
  assert(/possibility/.test(why(r)), why(r));
  assert.strictEqual(c.state.threads.wedding.status, 'active');
});

test('a close needs a quote that is really in the cited reply, after the thread began', () => {
  const c = story(['Ren swore he would find the forger.', 'Ren questioned the ink seller.', 'Ren caught the forger at the docks.']);
  c.apply(cast('Ren').concat([{ op: 'addThread', id: 'forger', owners: ['ren'], text: 'find the forger', level: 'major', at: 2 }]));
  assert(/no quote/.test(why(c.apply([{ op: 'status', thread: 'forger', status: 'done', at: 3 }]))));
  assert(/not in that reply/.test(why(c.apply([{ op: 'status', thread: 'forger', status: 'done', at: 2, quote: 'caught the forger at the docks' }]))));
  assert(/before the thread/.test(why(c.apply([{ op: 'status', thread: 'forger', status: 'done', at: 1, quote: 'swore he would find the forger' }]))));
  assert.strictEqual(c.apply([{ op: 'status', thread: 'forger', status: 'done', at: 3, quote: 'caught the forger at the docks' }]).accepted.length, 1);
});

test('a thread nobody mentions becomes dormant (still listed), never closed; a major one stays active', () => {
  const c = story(['a', 'b']);
  c.apply(cast('Ren').concat([
    { op: 'addThread', id: 'promise', kind: 'promise', owners: ['ren'], text: 'repay Ilse', at: 1 },
    { op: 'addThread', id: 'quest', owners: ['ren'], text: 'find his sister', level: 'major', at: 1 }]));
  assert.strictEqual(lib.threadStatus(c.state.threads.promise, 30), 'active');
  assert.strictEqual(lib.threadStatus(c.state.threads.promise, 300), 'dormant');
  assert.strictEqual(lib.threadStatus(c.state.threads.quest, 300), 'active');
  assert.strictEqual(c.state.threads.promise.status, 'active');
});

test('relationships have two sides: a one-sided crush stays one-sided', () => {
  const c = story(['Mira blushed every time Ren looked at her; Ren only saw a friend.']);
  const r = c.apply(cast('Mira', 'Ren').concat([
    { op: 'view', from: 'mira', to: 'ren', part: 'feelings', text: 'secretly in love with him', at: 1 },
    { op: 'view', from: 'ren', to: 'mira', part: 'feelings', text: 'a close friend, nothing more', at: 1 },
    { op: 'view', from: 'mira', to: 'ren', part: 'intends', text: 'confess at the festival', at: 1, type: 'intention' },
    { op: 'view', from: 'ren', to: 'mira', part: 'feelings', text: 'maybe he loves her', at: 1, type: 'intention' }]));
  assert.strictEqual(r.accepted.length, 5, why(r));
  assert(/a plan, not a feeling/.test(why(r)));
  assert(/in love/.test(c.state.chars.mira.views.ren.feelings.text));
  assert(/friend/.test(c.state.chars.ren.views.mira.feelings.text));
});

test('one odd reaction is not a personality: an inferred trait counts after two different replies; a stated one at once', () => {
  const c = story(['Ren snapped at the waiter.', 'Ren was patient with the children.', 'Ren snapped at his sister too.']);
  c.apply(cast('Ren'));
  c.apply([{ op: 'note', char: 'ren', field: 'personality', text: 'short-tempered', at: 1, certainty: 'inferred' }]);
  const item = () => c.state.chars.ren.fields.personality[0];
  assert(!lib.established(item()));
  c.apply([{ op: 'note', char: 'ren', field: 'personality', item: item().id, at: 3 }]);
  assert(lib.established(item()));
  // Repeating the same reply does not count twice.
  const c2 = story(['x', 'y']);
  c2.apply(cast('Ren'));
  c2.apply([{ op: 'note', char: 'ren', field: 'personality', text: 'short-tempered', at: 1, certainty: 'inferred' }]);
  c2.apply([{ op: 'note', char: 'ren', field: 'personality', text: 'Short-tempered.', at: 1, how: 'again', certainty: 'inferred' }]);
  assert(!lib.established(c2.state.chars.ren.fields.personality[0]));
  // The story saying it outright ("Ren had a short temper") counts at once.
  const c3 = story(['Ren had a famously short temper.']);
  c3.apply(cast('Ren'));
  c3.apply([{ op: 'note', char: 'ren', field: 'personality', text: 'short-tempered', at: 1, certainty: 'explicit' }]);
  assert(lib.established(c3.state.chars.ren.fields.personality[0]));
});

test('where they are now is replaced; lasting facts need something that happened', () => {
  const c = story(['Ren is at the inn.', 'Ren rode to the capital.']);
  c.apply(cast('Ren'));
  c.apply([{ op: 'set', char: 'ren', field: 'where', text: 'the inn', at: 1 }]);
  c.apply([{ op: 'set', char: 'ren', field: 'where', text: 'the capital', at: 2 }]);
  const live = c.state.chars.ren.fields.where.filter((i) => !i.retired);
  assert.deepStrictEqual(live.map((i) => i.text), ['the capital']);
  // A lasting thing marked "belief" is the keeper's own conclusion: kept as an inference.
  c.apply([{ op: 'note', char: 'ren', field: 'personality', text: 'brave', at: 2, type: 'belief' }]);
  const brave = c.state.chars.ren.fields.personality[0];
  assert.strictEqual(brave.certainty, 'inferred');
  assert(!lib.established(brave));
  // Shared history still needs something that happened.
  c.apply(cast('Ilse'));
  assert(/needs something that happened/.test(why(c.apply([{ op: 'bond', a: 'ren', b: 'ilse', part: 'history', text: 'x', at: 2, type: 'belief' }]))));
  // Trust on a bond is one side's view.
  c.apply([{ op: 'bond', a: 'ilse', b: 'ren', part: 'trust', text: 'trusts him fully', at: 2 }]);
  assert(c.state.chars.ilse.views.ren.trust);
  // ("set" on a list is read as "note": it adds, it does not replace.)
  c.apply([{ op: 'set', char: 'ren', field: 'skills', text: 'archery', at: 2 }]);
  assert(c.state.chars.ren.fields.skills.some((i) => i.text === 'archery'));
});

test('secrets: knowing needs a quote; suspecting and a false belief are kept apart; knowing is not undone', () => {
  const c = story(['Ilse hid the letter.', 'Ilse told Ren about the letter.', 'Mira suspected Ilse hid something; Bram thought it was a love note.', 'Ren wondered if he had misheard.']);
  c.apply(cast('Ilse', 'Ren', 'Mira', 'Bram').concat([{ op: 'addSecret', id: 'letter', owner: 'ilse', text: 'she hid the letter', at: 1 }]));
  assert(/no quote/.test(why(c.apply([{ op: 'knows', secret: 'letter', who: 'ren', at: 2 }]))));
  c.apply([{ op: 'knows', secret: 'letter', who: 'ren', at: 2, quote: 'Ilse told Ren about the letter' },
    { op: 'knows', secret: 'letter', who: 'mira', kind: 'suspects', at: 3, type: 'suspicion' },
    { op: 'knows', secret: 'letter', who: 'bram', kind: 'believes', belief: 'it is a love note', at: 3, type: 'belief' }]);
  c.apply([{ op: 'knows', secret: 'letter', who: 'ren', kind: 'suspects', at: 4, type: 'suspicion' }]);
  const k = c.state.secrets.letter.knows;
  assert.strictEqual(k.ren.kind, 'knows');
  assert.strictEqual(k.mira.kind, 'suspects');
  assert.strictEqual(k.bram.kind, 'believes');
  assert.strictEqual(k.ilse.kind, 'knows');
});

test('your edits: a correction gives way only to something newer; a lock never; rules only from you', () => {
  const c = story(['a', 'b', 'c', 'd', 'e']);
  c.apply(cast('Ren'));
  c.apply([{ op: 'set', char: 'ren', field: 'basics', text: 'single, 28', at: 2, by: 'user' }]);
  assert(/corrected this/.test(why(c.apply([{ op: 'set', char: 'ren', field: 'basics', text: 'married, 28', at: 2 }]))));
  assert.strictEqual(c.apply([{ op: 'set', char: 'ren', field: 'basics', text: 'married, 28', at: 4 }]).accepted.length, 1);
  c.apply([{ op: 'world', key: 'magic', text: 'magic is forbidden in the city', at: 4, by: 'user', mode: 'locked' }]);
  assert(/locked/.test(why(c.apply([{ op: 'world', key: 'magic', text: 'magic is allowed', at: 5 }]))));
  assert(/only you/.test(why(c.apply([{ op: 'rule', text: 'no one dies', at: 5 }]))));
  assert.strictEqual(c.apply([{ op: 'rule', text: 'no one dies', at: 5, by: 'user' }]).accepted.length, 1);
});

test('the same answer twice changes nothing (a retried request)', () => {
  const c = story(['Ren met Ilse.']);
  const changes = cast('Ren', 'Ilse').concat([{ op: 'moment', who: ['ren', 'ilse'], text: 'Ren met Ilse', at: 1 }]);
  c.apply(changes);
  const before = JSON.stringify(c.state);
  const r = c.apply(changes);
  assert.strictEqual(r.accepted.length, 0);
  assert.strictEqual(r.repeated.length + r.rejected.length, 3);
  assert.strictEqual(JSON.stringify(c.state), before);
});

test('all or nothing: a request that breaks part-way changes nothing', () => {
  const c = story(['a']);
  c.apply(cast('Ren'));
  const before = JSON.stringify(c.state);
  // A broken change slipped past the checks would throw while applying.
  const r = lib.applyChanges(c.state, [{ op: 'note', char: 'ren', field: 'skills', text: 'riding', at: 1 }, { op: 'moment', who: ['ren'], text: { toString() { throw new Error('broken'); } }, at: 1 }], { maxAt: 1 });
  assert(r.failed && !r.accepted.length);
  assert.strictEqual(JSON.stringify(r.state), before);
});

test('merging: the same thread of one person merges; two people\'s threads never do; a merged character keeps everything', () => {
  const c = story(['a', 'b', 'c']);
  c.apply(cast('Yuna', 'Ren', 'Mira').concat([
    { op: 'addThread', id: 'hall', owners: ['yuna'], text: 'hold a town hall', at: 1 },
    { op: 'addThread', id: 'hall-meeting', owners: ['yuna'], text: 'organise a town hall meeting', at: 2 },
    { op: 'addThread', id: 'rens-hall', owners: ['ren'], text: 'attend the town hall', at: 2 }]));
  assert(/never merged/.test(why(c.apply([{ op: 'merge', kind: 'thread', from: 'rens-hall', into: 'hall', at: 3 }]))));
  c.apply([{ op: 'merge', kind: 'thread', from: 'hall-meeting', into: 'hall', at: 3 }]);
  assert(!c.state.threads['hall-meeting'] && c.state.threads.hall.mergedFrom.includes('hall-meeting'));
  c.apply([{ op: 'addChar', id: 'mimi', name: 'Mimi', at: 2 }, { op: 'view', from: 'ren', to: 'mimi', part: 'trust', text: 'trusts her', at: 2 },
    { op: 'addSecret', id: 's', owner: 'mimi', text: 'x', at: 2 }]);
  c.apply([{ op: 'merge', kind: 'char', from: 'mimi', into: 'mira', at: 3 }]);
  assert(!c.state.chars.mimi && c.state.chars.mira.aliases.includes('Mimi'));
  assert(c.state.chars.ren.views.mira && c.state.secrets.s.owner === 'mira');
});

test('groups: members, their dynamic and tensions', () => {
  const c = story(['The band argued before the show.']);
  const r = c.apply(cast('Ana', 'Bo', 'Cy').concat([
    { op: 'addGroup', id: 'band', name: 'The Band', members: ['ana', 'bo'], at: 1 },
    { op: 'join', group: 'band', char: 'cy', at: 1 },
    { op: 'group', group: 'band', part: 'tensions', text: 'Ana and Bo argue over the setlist', at: 1 }]));
  assert.strictEqual(r.accepted.length, 6, why(r));
  assert.deepStrictEqual(c.state.groups.band.members, ['ana', 'bo', 'cy']);
});

test('emotional weight of a moment: impact, consequence, then a resolution with lingering feelings', () => {
  const c = story(['They had a bitter argument.', 'Ren apologised and Ilse accepted.']);
  c.apply(cast('Ren', 'Ilse').concat([{ op: 'moment', id: 'fight', who: ['ren', 'ilse'], level: 'major', text: 'a bitter argument', impact: 'Ilse felt taken for granted', consequence: 'she stopped reaching out first', at: 1 }]));
  c.apply([{ op: 'momentAfter', moment: 'fight', part: 'resolution', text: 'Ren apologised; accepted', at: 2 }, { op: 'momentAfter', moment: 'fight', part: 'lingering', text: 'still a little unsure of him', at: 2 }]);
  const m = c.state.moments[0];
  assert(/taken for granted/.test(m.impact) && /apologised/.test(m.resolution) && /unsure/.test(m.lingering));
});

test('rewind: going back to reply 3 drops everything from reply 3 on, with no keeper request; replay gives the same state', () => {
  const texts = ['Ren met Ilse.', 'Ren promised to help Ilse.', 'Ren told Ilse a secret.', 'Ilse kept the secret.'];
  const c = story(texts);
  c.apply(cast('Ren', 'Ilse'));
  c.apply([{ op: 'addThread', id: 'help', owners: ['ren'], kind: 'promise', text: 'help Ilse', at: 2 }]);
  const afterTwo = JSON.stringify(lib.replayState(c.stateLog));
  c.apply([{ op: 'addSecret', id: 'sec', owner: 'ren', text: 'his past', at: 3 }, { op: 'knows', secret: 'sec', who: 'ilse', at: 3, quote: 'Ren told Ilse a secret' }]);
  c.apply([{ op: 'moment', who: ['ilse'], text: 'Ilse kept the secret', at: 4 }]);
  assert.strictEqual(JSON.stringify(lib.replayState(c.stateLog)), JSON.stringify(c.state), 'replaying the history must give the same state');
  lib.rewindState(c, 3);
  assert(!c.state.secrets.sec && !c.state.moments.length && c.state.threads.help);
  assert.strictEqual(JSON.stringify(c.state), afterTwo);
  // And the story goes on from there: the new reply 3 can bring the secret in again.
  assert.strictEqual(c.apply([{ op: 'addSecret', id: 'sec', owner: 'ren', text: 'his past', at: 3 }]).accepted.length, 1);
});

test('undo one keeper request', () => {
  const c = story(['a', 'b']);
  c.apply(cast('Ren'));
  c.apply([{ op: 'note', char: 'ren', field: 'skills', text: 'fencing', at: 2 }]);
  const run = c.stateLog[c.stateLog.length - 1].run;
  lib.undoRun(c, run);
  assert(!(c.state.chars.ren.fields.skills || []).length && c.state.chars.ren);
});

test('the keeper\'s own wording is read leniently: "character", names instead of IDs, "completed", "location"', () => {
  const c = story(['Jacek met Chaewon at the signing.', 'They finally went to the signing together, as promised.']);
  const r = c.apply([
    { op: 'addChar', id: 'Jacek', name: 'Jacek', kind: 'character', at: 1 },
    { op: 'addChar', name: 'Chaewon', kind: 'Human', at: 1 },
    { op: 'set', char: 'Jacek', field: 'location', text: 'the signing hall', at: 1 },
    { op: 'view', from: 'Chaewon', to: 'jacek', part: 'feeling', text: 'obsessed with him', at: 1 },
    { op: 'addThread', id: 'signing', owners: 'Chaewon', kind: 'plan', text: 'go to the signing with Jacek', at: 1, type: 'fact' },
    { op: 'status', thread: 'Signing', status: 'Completed', at: 2, quote: 'finally went to the signing together' }]);
  assert.strictEqual(r.accepted.length, 6, why(r));
  assert.strictEqual(c.state.chars.jacek.kind, 'person');
  assert.strictEqual(c.state.chars.jacek.fields.where[0].text, 'the signing hall');
  assert(c.state.chars.chaewon.views.jacek.feelings);
  assert.strictEqual(c.state.threads.signing.status, 'done');
});

test('someone mentioned for the first time becomes a character; threads, secrets and groups that do not exist are refused; replies outside what was read too', () => {
  const c = story(['a']);
  c.apply(cast('Ren'));
  const r = c.apply([
    { op: 'addThread', owners: ['Yuna'], text: 'x', at: 1 },
    { op: 'view', from: 'ren', to: 'Old Bram', part: 'feelings', text: 'x', at: 1 },
    { op: 'step', thread: 'nope', text: 'x', at: 1 },
    { op: 'knows', secret: 'nope', who: 'ren', at: 1, quote: 'a' },
    { op: 'group', group: 'nope', part: 'dynamic', text: 'x', at: 1 },
    { op: 'view', from: 'ren', to: '-', part: 'feelings', text: 'x', at: 1 },
    { op: 'note', char: 'ren', field: 'skills', text: 'x', at: 9 },
    { op: 'fly', at: 1 }]);
  assert(c.state.chars.yuna && c.state.chars['old-bram'] && c.state.chars['old-bram'].name === 'Old Bram', Object.keys(c.state.chars).join());
  assert(Object.values(c.state.threads).some((t) => t.owners[0] === 'yuna'));
  assert.strictEqual(r.rejected.length, 6, why(r));
});

test('a group can own a secret and a thread; a group named among people stands for its members', () => {
  const c = story(['The band hid the tapes.']);
  c.apply(cast('Ana', 'Bo').concat([{ op: 'addGroup', id: 'band', name: 'The Band', members: ['ana', 'bo'], at: 1 }]));
  const r = c.apply([{ op: 'addSecret', id: 'tapes', owner: 'band', text: 'they hid the tapes', at: 1 },
    { op: 'addThread', id: 'tour', group: 'The Band', text: 'go on tour', at: 1 },
    { op: 'moment', who: ['band'], text: 'the band hid the tapes', at: 1 }]);
  assert.strictEqual(r.accepted.length, 3, why(r));
  assert.deepStrictEqual(c.state.threads.tour.owners, ['ana', 'bo']);
  assert.deepStrictEqual(c.state.moments[0].who, ['ana', 'bo']);
  assert.strictEqual(c.state.secrets.tapes.owner, 'band');
});

test('a world fact keeps its own name in the history (a rewind or replay gives it back unchanged)', () => {
  const c = story(['It is winter in the city.']);
  c.apply([{ op: 'world', key: 'season', text: 'winter', at: 1 }, { op: 'world', key: 'city', text: 'winter', at: 1 }]);
  assert.deepStrictEqual(Object.keys(c.state.world).sort(), ['city', 'season']);
  assert.strictEqual(c.stateLog[0].key, 'season');
  assert.deepStrictEqual(Object.keys(lib.replayState(c.stateLog).world).sort(), ['city', 'season']);
});

test('a group added as a "character" becomes the group, not a character', () => {
  const c = story(['a']);
  c.apply([{ op: 'addChar', id: 'band', name: 'The Band', kind: 'group', at: 1 }, { op: 'addGroup', id: 'band', name: 'The Band', members: ['Ana'], at: 1 }]);
  assert(!c.state.chars.band && c.state.groups.band && c.state.groups.band.members.includes('ana'));
});

test('"now" is one moment: a newer reply\'s where/doing/feeling replaces the older ones; the same reply\'s stand together', () => {
  const c = story(['a', 'b', 'c']);
  c.apply(cast('Ren'));
  c.apply([{ op: 'set', char: 'ren', field: 'where', text: 'in bed', at: 1 }, { op: 'set', char: 'ren', field: 'doing', text: 'falling asleep', at: 1 }]);
  c.apply([{ op: 'set', char: 'ren', field: 'where', text: 'at the market', at: 3 }]);
  const live = (f) => (c.state.chars.ren.fields[f] || []).filter((i) => !i.retired).map((i) => i.text);
  assert.deepStrictEqual(live('where'), ['at the market']);
  assert.deepStrictEqual(live('doing'), []);
});

test('something planned and done in the same reply closes', () => {
  const c = story(['They planned the special and released it that night.']);
  c.apply(cast('Ana').concat([{ op: 'addThread', id: 'special', owners: ['ana'], text: 'release the special', at: 1 }]));
  assert.strictEqual(c.apply([{ op: 'status', thread: 'special', status: 'done', at: 1, quote: 'released it that night' }]).accepted.length, 1);
});

test('merging with "to" as the target; merging again later is a repeat, not a refusal', () => {
  const c = story(['a', 'b', 'c']);
  c.apply(cast('Ren').concat([{ op: 'addThread', id: 'essay', owners: ['ren'], text: 'finish the essay', at: 1 }, { op: 'addThread', id: 'essay-2', owners: ['ren'], text: 'write the essay', at: 2 },
    { op: 'addChar', id: 'renn', name: 'Renn', at: 2 }]));
  let r = c.apply([{ op: 'merge', kind: 'thread', from: 'essay-2', to: 'essay', at: 3 }, { op: 'merge', from: 'renn', to: 'ren', at: 3 }]);
  assert.strictEqual(r.accepted.length, 2, why(r));
  assert(!c.state.threads['essay-2'] && !c.state.chars.renn && c.state.chars.ren.aliases.includes('Renn'));
  r = c.apply([{ op: 'merge', kind: 'thread', from: 'essay-2', into: 'essay', at: 3, how: 'again' }, { op: 'merge', kind: 'char', from: 'renn', into: 'ren', at: 3, how: 'again' }]);
  assert.strictEqual(r.rejected.length, 0, why(r));
});

test('dropping where/feeling: the current value is no longer true', () => {
  const c = story(['a', 'b']);
  c.apply(cast('Ren'));
  c.apply([{ op: 'set', char: 'ren', field: 'where', text: 'at the party', at: 1 }]);
  assert.strictEqual(c.apply([{ op: 'drop', char: 'ren', field: 'where', at: 2 }]).accepted.length, 1);
  assert(!c.state.chars.ren.fields.where.some((i) => !i.retired));
});

test('the same plan of a group that includes the other\'s people merges (owners joined); different people\'s plans stay separate; a new trait written only as an id is read as its words', () => {
  const c = story(['a', 'b', 'c']);
  c.apply(cast('Ana', 'Bo', 'Cy').concat([
    { op: 'addThread', id: 'visit', owners: ['ana'], text: 'see his place', at: 1 },
    { op: 'addThread', id: 'visit-both', owners: ['ana', 'bo'], text: 'see his place soon', at: 2 },
    { op: 'addThread', id: 'cy-visit', owners: ['cy'], text: 'see his place', at: 2 }]));
  let r = c.apply([{ op: 'merge', kind: 'thread', from: 'visit', into: 'visit-both', at: 3 }]);
  assert.strictEqual(r.accepted.length, 1, why(r));
  assert.deepStrictEqual(c.state.threads['visit-both'].owners.sort(), ['ana', 'bo']);
  assert(/never merged/.test(why(c.apply([{ op: 'merge', kind: 'thread', from: 'cy-visit', into: 'visit-both', at: 3 }]))));
  r = c.apply([{ op: 'note', char: 'ana', field: 'likes', item: 'likes-being-cooked-for', at: 3 }]);
  assert.strictEqual(r.accepted.length, 1, why(r));
  assert.strictEqual(c.state.chars.ana.fields.likes[0].text, 'likes being cooked for');
});

test('scenes: a thread that only lives in its scene ends by itself when a new scene begins; story threads stay open; a rewind undoes it', () => {
  const c = story(['They plan to get food after this.', 'Still at the dorm.', 'Next morning at his place.', 'x']);
  c.apply(cast('Ana', 'Bo').concat([
    { op: 'addThread', id: 'food', owners: ['ana'], text: 'get food after this', scope: 'scene', at: 1 },
    { op: 'addThread', id: 'dinner', owners: ['ana', 'bo'], text: 'dinner at her parents next week', scope: 'story', at: 1 },
    { op: 'addThread', id: 'old', owners: ['bo'], text: 'a want with no scope given', at: 1 }]));
  c.apply([{ op: 'newScene', text: 'next morning', at: 3 }, { op: 'addThread', id: 'coffee', owners: ['ana'], text: 'make coffee', scope: 'scene', at: 3 }]);
  const th = c.state.threads;
  assert.strictEqual(th.food.status, 'ended');
  assert.strictEqual(th.food.closedAt, 3);
  assert.strictEqual(th.dinner.status, 'active', 'a story thread is never closed by a new scene');
  assert.strictEqual(th.old.status, 'active', 'no scope means the story');
  assert.strictEqual(th.coffee.status, 'active', 'a thread of the new scene stays open');
  lib.rewindState(c, 3);
  assert.strictEqual(c.state.threads.food.status, 'active', 'going back before the scene change opens it again');
});

test('the story clock: days and dates move by what the story says, weekdays and "how long ago" are computed, flashbacks do not move it, time never goes backwards', () => {
  const c = story(['a', 'b', 'c', 'd', 'e', 'f']);
  c.apply([{ op: 'time', kind: 'set', date: '2025-06-12', part: 'evening', at: 1 }]);
  assert.strictEqual(c.state.clock.day, 1);
  c.apply([{ op: 'time', kind: 'advance', days: 1, part: 'morning', at: 2 }]);
  assert.strictEqual(c.state.clock.date, '2025-06-13');
  assert.strictEqual(c.state.clock.day, 2);
  c.apply([{ op: 'time', kind: 'flashback', at: 3 }]);
  assert.strictEqual(c.state.clock.day, 2, 'a memory does not move the clock');
  let r = c.apply([{ op: 'time', kind: 'set', part: 'dawn', at: 3 }]);
  assert(/backwards/.test(r.rejected[0][1]), 'morning → dawn on the same day is refused');
  r = c.apply([{ op: 'time', kind: 'set', date: '2025-06-01', at: 3 }]);
  assert(/backwards/.test(r.rejected[0][1]));
  c.apply([{ op: 'time', kind: 'advance', days: 21, part: 'evening', at: 5 }]);
  assert.strictEqual(c.state.clock.date, '2025-07-04');
  assert.strictEqual(c.state.clock.day, 23);
  const core2 = new Function(core + '\nreturn { clockText, agoText, storyDayOf };')();
  assert.strictEqual(core2.clockText(c.state), 'Friday 4 July 2025, evening (story day 23)');
  assert.strictEqual(core2.agoText(c.state, 1), '3 weeks ago');
  assert.strictEqual(core2.agoText(c.state, 2), '3 weeks ago');
  assert.strictEqual(core2.agoText(c.state, 5), 'today');
  assert.strictEqual(core2.storyDayOf(c.state, 4), 2);
  // Exact times move by hours, past midnight into the next day.
  c.apply([{ op: 'time', kind: 'set', time: '22:30', at: 6 }]);
  c.apply([{ op: 'time', kind: 'advance', hours: 3, at: 6, how: 'later' }]);
  assert.strictEqual(c.state.clock.time, '01:30');
  assert.strictEqual(c.state.clock.date, '2025-07-05');
  // A rewind takes the clock back with everything else.
  lib.rewindState(c, 5);
  assert.strictEqual(c.state.clock.date, '2025-06-13');
});

test('a story with no date counts story days', () => {
  const c = story(['a', 'b']);
  c.apply([{ op: 'time', kind: 'advance', days: 2, part: 'night', at: 2, certainty: 'inferred' }]);
  const core2 = new Function(core + '\nreturn { clockText };')();
  assert.strictEqual(core2.clockText(c.state), 'night (story day 3, approximate)');
});

test('the schedule: dates, in N days, deadlines, weekly repeats and conditions — due today, upcoming and overdue worked out from the clock; overdue never closes anything', () => {
  const c = story(['a', 'b', 'c', 'd', 'e']);
  c.apply(cast('Ana', 'Bo').concat([{ op: 'time', kind: 'set', date: '2025-06-12', part: 'morning', at: 1 },
    { op: 'addThread', id: 'dinner', owners: ['ana'], kind: 'appointment', text: 'dinner at Jihyun\'s', dueDate: '2025-06-14', at: 1 },
    { op: 'addThread', id: 'call', owners: ['bo'], kind: 'promise', text: 'call Ana', inDays: 1, at: 1 },
    { op: 'addThread', id: 'essay', owners: ['ana'], text: 'finish the essay', within: 10, at: 1 },
    { op: 'addThread', id: 'rehearsal', owners: ['ana', 'bo'], kind: 'appointment', text: 'group rehearsal', repeat: 'weekly', weekday: 'Monday', at: 1 },
    { op: 'addThread', id: 'trip', owners: ['bo'], text: 'a trip together', condition: 'promotions end', at: 1 }]));
  const core2 = new Function(core + '\nreturn { dueStatus };')();
  const due = (id) => core2.dueStatus(c.state, c.state.threads[id]);
  assert.strictEqual(due('dinner').when, 'in 2 days (Saturday 14 Jun)');
  assert.strictEqual(due('call').when, 'tomorrow (Friday 13 Jun)');
  assert.strictEqual(due('essay').when, 'within 10 days (by Sunday 22 Jun)');
  assert.strictEqual(due('rehearsal').when, 'every Monday — next Monday 16 Jun');
  assert.strictEqual(due('trip').when, 'once promotions end');
  c.apply([{ op: 'time', kind: 'advance', days: 3, part: 'evening', at: 3 }]);
  assert.strictEqual(due('dinner').state, 'overdue');
  assert.strictEqual(due('dinner').when, '1 day overdue (outcome unknown)');
  assert.strictEqual(c.state.threads.dinner.status, 'active', 'overdue never closes it');
  assert.strictEqual(due('rehearsal').when, 'every Monday — tomorrow');
  // A later reply moves it (rescheduled) or gives the waiting one a date.
  c.apply([{ op: 'schedule', thread: 'trip', dueDate: '2025-07-01', at: 4 }]);
  assert(/in 16 days/.test(due('trip').when), due('trip').when);
});

test('naming a new trait (its ID and text) adds it', () => {
  const c = story(['a']);
  c.apply(cast('Ren'));
  const r = c.apply([{ op: 'note', char: 'ren', field: 'likes', item: 'polish-poetry', text: 'reads Polish poetry', at: 1 }]);
  assert.strictEqual(r.accepted.length, 1, why(r));
  assert.strictEqual(c.state.chars.ren.fields.likes[0].id, 'polish-poetry');
});

// ---- Phase 2: reading replies into the state (with a fake keeper), rewinds, the pinned message ----
const pipeSrc = src.slice(src.indexOf('// </state-core>'), src.indexOf('  // ---------------------------------------------------------------------------\n  // Memory injection'));
const pipe = new Function('stub', core + `
  const { importText, splitStory } = stub;
  const { MEM_BLOCK_RE, MEM_START, MEM_END, settings, chapterSize, chaptersText, logJob, checkStop, replyRange, saveChat, renderPanel, cleanChapterText, cleanOutput, updateSystem } = stub;
  const busy = {};
  const makeChapter = (...a) => stub.makeChapter(...a);
  const SM_VERSION = '9.9.9';
  const FULL_CHAPTERS = 8;
  const callLLM = (...a) => stub.callLLM(...a);
  ` + pipeSrc.replace('// </state-core>', '') + '\nreturn { stateEstimate, rebuildDue, REBUILD_FROM, stallSigns, paceDue, suggestRoles, castByLastScene, lastScene, centralChar, directorSignals, writeDirectorIdeas, lastSeen, reviewState, writeStatePortraits, stateMainChars, stateSizes, REVIEW_EVERY, strictTool, fromStrict, writeStateChapters, toStateChat, readIntoState, stateView, parseStateAnswer, stateChunks, storyReplies, rewindToReply, statePinned, buildStatePlan, emptyState, applyChanges, spotlight, importReference, refPinned, checkReference, refRewind, refReset, setRefStatus, refPosition, refRelevant };');
const stub = {
  MEM_BLOCK_RE: /\[\[STORY-MEMORY\]\][\s\S]*?\[\[\/STORY-MEMORY\]\]\s*/g, MEM_START: '[[STORY-MEMORY]]', MEM_END: '[[/STORY-MEMORY]]',
  importText: (n, t) => t, splitStory: (t) => t.split('\n\n=====\n\n'),
  settings: {}, chapterSize: () => 5, chaptersText: () => '', logJob: (chat, j) => (chat.jobs = [j].concat(chat.jobs || [])), checkStop: () => {},
  cleanChapterText: (x) => x, cleanOutput: (x) => x, updateSystem: () => 'system',
  replyRange: () => 'replies', saveChat: async () => {}, renderPanel: () => {}, chaptersMade: [],
  makeChapter: async (chat, items, at, notes, slot) => { stub.chaptersMade.push({ items, slot }); return { title: 't', text: items.map((i) => i.text).join(' | '), ids: items.map((i) => i.id) }; },
  answers: [], asked: [], callLLM: async (system, user) => { stub.asked.push(user); return stub.answers.shift(); },
};
const P = pipe(stub);
const newStory = () => ({ state: P.emptyState(), stateLog: [], log: [], chapters: [], processedIds: [], pinned: '' });
const tests2 = [];
const test2 = (name, fn) => tests2.push([name, fn]);

test2('a keeper answer is checked and applied; summaries kept per reply; refused changes reported', async () => {
  const chat = newStory();
  stub.answers.push('```json\n' + JSON.stringify({
    summaries: [{ reply: 1, text: 'Mira promised Ren a trip to the lanterns.' }, { reply: 2, text: 'They went.' }],
    changes: [
      { op: 'addChar', id: 'mira', name: 'Mira', at: 1, type: 'event', certainty: 'explicit' },
      { op: 'addChar', id: 'ren', name: 'Ren', at: 1, type: 'event', certainty: 'explicit' },
      { op: 'addThread', id: 'lanterns', owners: ['mira'], kind: 'promise', text: 'take Ren to the lanterns', at: 1, type: 'event', certainty: 'explicit' },
      { op: 'status', thread: 'lanterns', status: 'done', how: 'they went', quote: 'walked under the lanterns', at: 2, type: 'event', certainty: 'explicit' },
      { op: 'status', thread: 'lanterns', status: 'cancelled', quote: 'not in the text at all', at: 2, type: 'event', certainty: 'explicit' }],
  }) + '\n```');
  const items = [{ id: 'a1', at: 1, text: 'Mira promised Ren the lanterns.', prompt: 'hi' }, { id: 'a2', at: 2, text: 'They walked under the lanterns.', prompt: '' }];
  const r = await P.readIntoState(chat, items);
  assert.strictEqual(r.accepted.length, 4, JSON.stringify(r.rejected));
  assert.strictEqual(chat.state.threads.lanterns.status, 'done');
  assert.strictEqual(chat.log.length, 2);
  assert(/promised/.test(chat.log[0].text) && chat.log[0].at === 1 && chat.log[0].folded);
  assert(chat.log[0].v === '9.9.9' && chat.stateLog.every((c) => c.v === '9.9.9'), 'each reply read and each change records the version that made it');
  assert.strictEqual(chat.stateReport.rejected.length, 1);
  assert(/\[R1 — the user wrote before it\]\nhi/.test(stub.asked[0]) && /THE STATE NOW/.test(stub.asked[0]));
});

test2('an unreadable answer is asked for once more; twice unreadable fails without changing anything', async () => {
  const chat = newStory();
  stub.answers.push('sorry, here you go: not json', JSON.stringify({ summaries: [], changes: [{ op: 'addChar', id: 'ren', name: 'Ren', at: 1 }] }));
  await P.readIntoState(chat, [{ id: 'a1', at: 1, text: 'Ren arrived.' }]);
  assert(chat.state.chars.ren && /could not be read/.test(stub.asked[stub.asked.length - 1]));
  const before = JSON.stringify(chat.state);
  stub.answers.push('no', 'still no');
  await assert.rejects(() => P.readIntoState(chat, [{ id: 'a2', at: 2, text: 'x' }]), /could not be read/);
  assert.strictEqual(JSON.stringify(chat.state), before);
});

test2('the keeper sees the state with its IDs: open threads, closed ones not to add again, secrets', async () => {
  const chat = newStory();
  stub.answers.push(JSON.stringify({ summaries: [], changes: [
    { op: 'addChar', id: 'ren', name: 'Ren', at: 1 }, { op: 'note', char: 'ren', field: 'personality', text: 'stubborn', at: 1, certainty: 'inferred' },
    { op: 'addThread', id: 'forger', owners: ['ren'], text: 'find the forger', level: 'major', at: 1 },
    { op: 'addThread', id: 'tea', owners: ['ren'], text: 'make tea', at: 1 },
    { op: 'status', thread: 'tea', status: 'done', quote: 'Ren made the tea for everyone', at: 2 },
    { op: 'addSecret', id: 'past', owner: 'ren', text: 'he was a thief', at: 1 }] }));
  await P.readIntoState(chat, [{ id: 'a1', at: 1, text: 'x' }, { id: 'a2', at: 2, text: 'Ren made the tea for everyone.' }]);
  const v = P.stateView(chat);
  assert(/\[ren\] Ren/.test(v) && /\[stubborn\] stubborn \(inferred once/.test(v));
  assert(/OPEN THREADS\n- \[forger\]/.test(v) && /RECENTLY CLOSED[\s\S]*\[tea\] done/.test(v) && /\[past\] ren: he was a thief · ren/.test(v));
});

test2('requests sized by what one answer can hold: at most 5 replies or 25,000 characters each, in order', () => {
  const items = Array.from({ length: 12 }, (_, i) => ({ id: 'a' + i, text: 'x'.repeat(1000) }));
  assert.deepStrictEqual(P.stateChunks(items).map((c) => c.length), [5, 5, 2]);
  const big = Array.from({ length: 5 }, (_, i) => ({ id: 'b' + i, text: 'x'.repeat(12000) }));
  assert.deepStrictEqual(P.stateChunks(big).map((c) => c.length), [2, 2, 1]);
});

test2('an answer cut off by the length limit is split and asked again, in order; nothing from the cut answer is kept', async () => {
  const chat = newStory();
  const prev = stub.callLLM;
  const seen = [];
  stub.callLLM = async (system, user, slot, opts) => {
    const reps = (user.match(/^\[R(\d+)\]$/gm) || []).map((x) => Number(x.slice(2, -1)));
    seen.push(reps);
    if (reps.length > 1) { opts.finish = 'length'; return '{"notes":[],"changes":[{"op":"addChar","id":"half'; }
    return JSON.stringify({ notes: [{ reply: reps[0], text: 'r' + reps[0] }], changes: [{ op: 'addChar', id: 'p' + reps[0], name: 'P' + reps[0], at: reps[0] }] });
  };
  try {
    await P.readIntoState(chat, [1, 2, 3].map((n) => ({ id: 'a' + n, at: n, text: 'x' })));
    assert.deepStrictEqual(seen, [[1, 2, 3], [1, 2], [1], [2], [3]]);
    assert.deepStrictEqual(chat.log.map((e) => e.at), [1, 2, 3]);
    assert.deepStrictEqual(Object.keys(chat.state.chars).sort(), ['p1', 'p2', 'p3']);
  } finally { stub.callLLM = prev; }
});

test2('the replies of a chat: the greeting is not one; each has the user message before it (without the memory block)', () => {
  const chat = Object.assign(newStory(), { greetingId: 'g' });
  const r = P.storyReplies(chat, [{ id: 'g', role: 'assistant', text: 'Welcome!' }, { id: 'u1', role: 'user', text: '[[STORY-MEMORY]]notes[[/STORY-MEMORY]]\nI wave.' }, { id: 'a1', role: 'assistant', text: 'She waves back.' }]);
  assert.deepStrictEqual(r, [{ id: 'a1', text: 'She waves back.', prompt: 'I wave.' }]);
});

test2('a rewind drops the later replies, their changes and the chapters they were in, with no keeper request', async () => {
  const chat = newStory();
  const asked = stub.asked.length;
  for (let i = 1; i <= 7; i++) {
    stub.answers.push(JSON.stringify({ summaries: [{ reply: i, text: 'r' + i }], changes: i === 1 ? [{ op: 'addChar', id: 'ren', name: 'Ren', at: 1 }] : [{ op: 'moment', who: ['ren'], text: 'event ' + i, at: i }] }));
    await P.readIntoState(chat, [{ id: 'a' + i, at: i, text: 'x' }]);
    chat.processedIds.push('a' + i);
  }
  chat.chapters = [{ title: 'one', text: '…' }];
  for (const e of chat.log.slice(0, 5)) e.chapter = 0;
  const calls = stub.asked.length;
  P.rewindToReply(chat, 4);
  assert.strictEqual(stub.asked.length, calls);
  assert.deepStrictEqual(chat.log.map((e) => e.at), [1, 2, 3]);
  assert.deepStrictEqual(chat.state.moments.map((m) => m.text), ['event 2', 'event 3']);
  assert.strictEqual(chat.chapters.length, 0, 'the chapter that held reply 4 is written again later');
  assert(chat.log.every((e) => e.chapter == null) && !chat.processedIds.includes('a4'));
  assert(asked >= 0);
});

test2('the pinned message: open threads (dormant ones still there), who knows what, two-sided views, moments with their weight; traits seen once left out', async () => {
  const chat = newStory();
  stub.answers.push(JSON.stringify({ summaries: [], changes: [
    { op: 'addChar', id: 'mira', name: 'Mira', at: 1 }, { op: 'addChar', id: 'ren', name: 'Ren', at: 1 },
    { op: 'note', char: 'ren', field: 'personality', text: 'stubborn', at: 1, certainty: 'inferred' }, { op: 'note', char: 'ren', field: 'skills', text: 'fencing', at: 1 },
    { op: 'view', from: 'mira', to: 'ren', part: 'feelings', text: 'secretly in love', at: 1 },
    { op: 'addThread', id: 'old', owners: ['ren'], kind: 'promise', text: 'repay Mira', at: 1 },
    { op: 'addSecret', id: 'crush', owner: 'mira', text: 'Mira loves Ren', at: 1 },
    { op: 'knows', secret: 'crush', who: 'ren', kind: 'suspects', at: 1, type: 'suspicion' },
    { op: 'moment', id: 'fight', who: ['mira', 'ren'], level: 'major', text: 'a bitter argument', impact: 'Mira felt unseen', at: 1 },
    { op: 'world', key: 'time', text: 'a cold evening in autumn', at: 1 }] }));
  await P.readIntoState(chat, [{ id: 'a1', at: 1, text: 'x' }]);
  for (let i = 0; i < 80; i++) chat.log.push({ id: 'f' + i, at: i + 2, text: 'x', folded: true });
  const t = P.statePinned(chat);
  assert(/## Open threads\n- Ren \(promise, dormant\): repay Mira/.test(t), t);
  assert(/Mira loves Ren \(Mira's\)\. Knows: Mira\. Suspects: Ren/.test(t), t);
  assert(/### Mira\n- Towards Ren: feels secretly in love/.test(t), t);
  assert(/Skills: fencing/.test(t) && !/stubborn/.test(t), t);
  assert(/a bitter argument; it left: Mira felt unseen/.test(t) && /Time: a cold evening/.test(t), t);
  const plan = P.buildStatePlan(chat);
  assert(plan.head === t && plan.budget === Infinity);
});

test2('a story from the old version waits for its rebuild: nothing read, its pinned message not replaced', () => {
  const old = P.toStateChat({ format: 'facts', log: [{ id: 'x', text: 'old summary' }], chapters: [], pinned: 'keep me', processedIds: ['x'] });
  assert(old.format === 'state' && old.awaitingRebuild && old.state && Array.isArray(old.stateLog));
  assert.strictEqual(P.buildStatePlan(old), null);
  const fresh = P.toStateChat({ format: 'state', state: P.emptyState(), stateLog: [] });
  assert(!fresh.awaitingRebuild);
});

test2('chapters are written from the replies themselves, five at a time, in the second slot; a reply no longer at hand uses its note', async () => {
  const chat = newStory();
  for (let i = 1; i <= 11; i++) chat.log.push({ id: 'a' + i, at: i, text: 'note ' + i, folded: true });
  const raw = new Map(Array.from({ length: 9 }, (_, i) => ['a' + (i + 1), 'full reply ' + (i + 1)]));
  stub.chaptersMade.length = 0;
  await P.writeStateChapters(chat, async (k, l, fn) => fn(), raw);
  assert.strictEqual(chat.chapters.length, 2);
  assert(/full reply 1 \| .* \| full reply 5$/.test(chat.chapters[0].text), chat.chapters[0].text);
  assert(/full reply 9 \| note 10$/.test(chat.chapters[1].text), chat.chapters[1].text);
  assert(stub.chaptersMade.every((c) => c.slot === 1));
  assert.strictEqual(chat.log.filter((e) => e.chapter == null).length, 1);
});

test2('the keeper answers with one-line notes (older answers with summaries still work)', () => {
  assert.deepStrictEqual(P.parseStateAnswer('{"notes":[{"reply":3,"text":"x"}],"changes":[]}').notes, [{ reply: 3, text: 'x' }]);
  assert.deepStrictEqual(P.parseStateAnswer('{"summaries":[{"reply":3,"text":"x"}],"changes":[]}').notes, [{ reply: 3, text: 'x' }]);
  // DeepSeek sometimes sends more after its answer: a second object (put together) or stray characters (ignored).
  let two = P.parseStateAnswer('{"notes":[{"reply":3,"text":"a {brace} \\"q\\""}],"changes":[{"op":"x"}]}{"notes":[],"changes":[{"op":"y"}]}');
  assert.deepStrictEqual(two.changes.map((c) => c.op), ['x', 'y']);
  assert.strictEqual(two.notes[0].text, 'a {brace} "q"');
  assert.deepStrictEqual(P.parseStateAnswer('{"notes":[],"changes":[{"op":"x"}]}}').changes, [{ op: 'x' }]);
  assert.throws(() => P.parseStateAnswer('{"notes": [ broken }'));
});

test2('the strict forms: every field required and nothing extra (single form, and every per-kind form); merged field names land in the right place', () => {
  const walk = (o) => { if (!o) return; if (o.anyOf) return o.anyOf.forEach(walk); if (o.type === 'object') { assert.strictEqual(o.additionalProperties, false); assert.deepStrictEqual(o.required.slice().sort(), Object.keys(o.properties).sort()); Object.values(o.properties).forEach(walk); } if (o.type === 'array') walk(o.items); };
  for (const mode of ['single', 'perKind']) { const tool = P.strictTool(mode); assert(tool.function.strict === true); walk(tool.function.parameters); }
  assert(P.strictTool('perKind').function.parameters.properties.changes.items.anyOf.length >= 20);
  const base = { at: 3, type: 'event', certainty: 'explicit' };
  const f = (x) => P.fromStrict(Object.assign({}, base, x));
  assert.deepStrictEqual(f({ op: 'view', char: 'mira', to: 'ren', part: 'feelings', text: 'loves him' }), Object.assign({}, base, { op: 'view', from: 'mira', to: 'ren', part: 'feelings', text: 'loves him' }));
  assert.deepStrictEqual(f({ op: 'bond', char: 'a', to: 'b', part: 'stands', text: 'x' }), Object.assign({}, base, { op: 'bond', a: 'a', b: 'b', part: 'stands', text: 'x' }));
  const th = f({ op: 'addThread', id: 'trip', people: ['mira'], kind: 'promise', text: 'a trip', date: '2025-06-20', days: 0, scope: 'story' });
  assert(th.owners[0] === 'mira' && th.dueDate === '2025-06-20' && th.date === undefined && th.days === undefined);
  assert.deepStrictEqual(f({ op: 'schedule', target: 'trip', days: 3 }), Object.assign({}, base, { op: 'schedule', thread: 'trip', inDays: 3 }));
  const k = f({ op: 'knows', target: 'sec', char: 'ren', kind: 'believes', how: 'it is a love note' });
  assert(k.secret === 'sec' && k.who === 'ren' && k.belief === 'it is a love note');
  const m = f({ op: 'merge', kind: 'thread', target: 'dup', to: 'keep' });
  assert(m.from === 'dup' && m.into === 'keep' && m.to === undefined);
  assert.strictEqual(f({ op: 'world', name: 'the city', text: 'rainy' }).key, 'the city');
  assert.strictEqual(f({ op: 'time', kind: 'advance', days: 1, dayPart: 'morning' }).part, 'morning');
});

test2('the estimate counts what the update really does: reading, chapters, reviews, portraits, ideas', () => {
  const chat = newStory();
  const replies = Array.from({ length: 100 }, (_, i) => ({ id: 'a' + i, text: 'x'.repeat(4000), prompt: 'y'.repeat(100) }));
  const e = P.stateEstimate(chat, replies, true);
  assert.strictEqual(e.parts.read, 20, 'batches of 5 replies');
  assert.strictEqual(e.parts.chapters, 20, 'a chapter every 5 replies');
  assert.strictEqual(e.parts.reviews, 4, 'a review every 25 replies');
  assert(e.high > e.low && e.low >= 20 + 20 + 4);
  const long = Array.from({ length: 10 }, (_, i) => ({ id: 'b' + i, text: 'x'.repeat(20000) }));
  const e2 = P.stateEstimate(chat, long, true);
  assert.strictEqual(e2.parts.read, 10, 'long replies one per request');
  assert.strictEqual(e2.parts.chapters, 5, 'a chapter every 40,000 characters');
  assert.strictEqual(e2.parts.reviews, 2, 'a review at 150,000 characters (split into two requests)');
});


test2('with DeepSeek: the small per-kind forms first; if the API refuses them, the single form; if it refuses that, plain JSON', async () => {
  const blank = (op) => Object.assign({ op, at: 1, type: 'event', certainty: 'explicit' });
  Object.assign(stub.settings, { provider: 'openai', baseUrl: 'https://api.deepseek.com/v1' });
  const seen = [];
  const prev = stub.callLLM;
  stub.callLLM = async (system, user, slot, opts) => {
    const form = !opts.tool ? 'json' : opts.tool.function.parameters.properties.changes.items.anyOf ? 'perKind' : 'single';
    seen.push(form);
    const n = seen.length;
    if (n === 1) return JSON.stringify({ notes: [{ reply: 1, text: 'Ren arrives.' }], changes: [Object.assign(blank('addChar'), { id: 'ren', name: 'Ren', aliases: [], kind: 'person' })] });
    if (n === 2 || n === 4) throw new Error('HTTP 400: unknown parameter');
    return JSON.stringify({ notes: [], changes: [{ op: 'addChar', id: 'p' + n, name: 'P' + n, at: Number((user.match(/\[R(\d+)\]/) || [])[1]) }] });
  };
  try {
    const chat = newStory();
    await P.readIntoState(chat, [{ id: 'a1', at: 1, text: 'Ren arrives.' }]);
    await P.readIntoState(chat, [{ id: 'a2', at: 2, text: 'x' }]);
    await P.readIntoState(chat, [{ id: 'a3', at: 3, text: 'y' }]);
    assert.deepStrictEqual(seen, ['perKind', 'perKind', 'single', 'single', 'json']);
    assert(chat.state.chars.ren && chat.state.chars.p3 && chat.state.chars.p5);
  } finally { stub.callLLM = prev; Object.assign(stub.settings, { provider: undefined, baseUrl: undefined }); }
});

test2('"Now": everyone\'s latest state, newest first, with the reply it is from (also when only "doing" is known)', async () => {
  const chat = newStory();
  stub.answers.push(JSON.stringify({ notes: [], changes: [
    { op: 'addChar', id: 'ren', name: 'Ren', at: 1 }, { op: 'addChar', id: 'mira', name: 'Mira', at: 1 },
    { op: 'set', char: 'mira', field: 'where', text: 'at the inn', at: 1 },
    { op: 'set', char: 'ren', field: 'doing', text: 'in the studio mixing a track', at: 2 }, { op: 'set', char: 'ren', field: 'feeling', text: 'calm', at: 2 }] }));
  await P.readIntoState(chat, [{ id: 'a1', at: 1, text: 'x' }, { id: 'a2', at: 2, text: 'y' }]);
  const t = P.statePinned(chat);
  assert(/## Now\n- Ren \(as of reply 2\): in the studio mixing a track; feeling calm\n- Mira \(as of reply 1\): at the inn/.test(t), t);
});

test2('a secret can start out known by the others who were there', async () => {
  const chat = newStory();
  stub.answers.push(JSON.stringify({ notes: [], changes: [
    { op: 'addChar', id: 'ana', name: 'Ana', at: 1 },
    { op: 'addSecret', id: 'study', owner: 'ana', knowers: ['Bo', 'Cy'], text: 'what happened in the study', at: 1 }] }));
  await P.readIntoState(chat, [{ id: 'a1', at: 1, text: 'x' }]);
  assert.deepStrictEqual(Object.keys(chat.state.secrets.study.knows).sort(), ['ana', 'bo', 'cy']);
  assert(/Knows: Ana, Bo, Cy/.test(P.statePinned(chat)));
});

test2('the review re-reads the original replies against the whole state: adds what was missed and merges duplicates; closes still need a quote', async () => {
  const chat = newStory();
  stub.answers.push(JSON.stringify({ notes: [], changes: [
    { op: 'addChar', id: 'rose', name: 'Rose', at: 1 }, { op: 'addChar', id: 'rose-2', name: 'Rosie', at: 2 },
    { op: 'addThread', id: 'ride', owners: ['rose'], kind: 'promise', text: 'a bike ride', at: 1 }] }));
  await P.readIntoState(chat, [{ id: 'a1', at: 1, text: 'Rose wanted a ride.' }, { id: 'a2', at: 2, text: 'Rosie waved.' }]);
  stub.answers.push(JSON.stringify({ notes: [], changes: [
    { op: 'merge', kind: 'char', from: 'rose-2', into: 'rose', at: 2 },
    { op: 'note', char: 'rose', field: 'likes', text: 'motorbikes', at: 1, certainty: 'explicit' },
    { op: 'status', thread: 'ride', status: 'done', at: 2, quote: 'never happened in the text' }] }));
  const raw = new Map([['a1', 'Rose wanted a ride; she loves motorbikes.'], ['a2', 'Rosie waved.']]);
  const asked = stub.asked.length;
  const r = await P.reviewState(chat, raw, 2);
  assert(/THE REPLIES TO REVIEW \(R1–R2\)[\s\S]*she loves motorbikes/.test(stub.asked[asked]), 'the review reads the original text');
  assert.strictEqual(r.accepted.length, 2, JSON.stringify(r.rejected));
  assert(!chat.state.chars['rose-2'] && chat.state.chars.rose.aliases.includes('Rosie'));
  assert.strictEqual(chat.state.threads.ride.status, 'active');
  assert.strictEqual(chat.reviewAt, 2);
  assert.strictEqual(chat.log.length, 2, 'a review adds no replies');
});

test2('portraits for the main characters, written from the state and written again only after real change', async () => {
  const chat = newStory();
  chat.setupCast = { cast: [{ name: 'Ren', main: true }, { name: 'Bo', main: false }] };
  stub.answers.push(JSON.stringify({ notes: [], changes: [
    { op: 'addChar', id: 'ren', name: 'Ren', at: 1 }, { op: 'addChar', id: 'bo', name: 'Bo', at: 1 },
    { op: 'note', char: 'ren', field: 'personality', text: 'stubborn but kind', at: 1 }] }));
  await P.readIntoState(chat, [{ id: 'a1', at: 1, text: 'x' }]);
  assert.deepStrictEqual(P.stateMainChars(chat).map(([c]) => c.id), ['ren']);
  const portrait = 'Ren is stubborn but kind, slow to trust and quick to defend the people he loves; he speaks plainly and keeps his promises, even when they cost him.';
  stub.answers.push(portrait);
  const job = async (k, l, fn) => fn();
  await P.writeStatePortraits(chat, job);
  assert(/stubborn but kind/.test(stub.asked[stub.asked.length - 1]));
  assert.strictEqual(chat.statePortraits.ren.text, portrait);
  const calls = stub.asked.length;
  await P.writeStatePortraits(chat, job);
  assert.strictEqual(stub.asked.length, calls, 'not written again without real change');
  assert(/### Ren\nWho they are now: Ren is stubborn/.test(P.statePinned(chat)));
});

test2('portraits follow the user\'s Must remember, and are written again when it changes', async () => {
  const chat = newStory();
  chat.setupCast = { cast: [{ name: 'Ren', main: true }] };
  stub.answers.push(JSON.stringify({ notes: [], changes: [{ op: 'addChar', id: 'ren', name: 'Ren', at: 1 }, { op: 'note', char: 'ren', field: 'style', text: 'talks in music metaphors', at: 1 }] }));
  await P.readIntoState(chat, [{ id: 'a1', at: 1, text: 'x' }]);
  const job = async (k, l, fn) => fn();
  const long = 'Ren is a plain-spoken, warm man who keeps his word and notices the people around him; he is steady under pressure and quietly protective of his friends.';
  stub.answers.push(long);
  await P.writeStatePortraits(chat, job);
  chat.pinned = 'No music metaphors.';
  stub.answers.push(long);
  await P.writeStatePortraits(chat, job);
  assert(/THE USER'S INSTRUCTIONS FOR THE STORY[\s\S]*No music metaphors/.test(stub.asked[stub.asked.length - 1]));
});

test2('size diagnostics: pinned message, the keeper\'s view, growth (measured only, nothing cut)', () => {
  const chat = newStory();
  const t = P.stateSizes(chat);
  assert(/pinned message \d+ characters/.test(t) && /% of its context/.test(t) && /per 100 replies/.test(t), t);
});

test2('ideas: someone missing for a while, with who she is and how she feels about him, is noticed by the manager itself', async () => {
  const chat = newStory();
  stub.answers.push(JSON.stringify({ notes: [], changes: [
    { op: 'addChar', id: 'jacek', name: 'Jacek', at: 1 }, { op: 'addChar', id: 'hana', name: 'Hana', at: 1 }, { op: 'addChar', id: 'mira', name: 'Mira', at: 1 },
    { op: 'note', char: 'hana', field: 'personality', text: 'very affectionate and easily jealous', at: 1 },
    { op: 'view', from: 'hana', to: 'jacek', part: 'feelings', text: 'adores him', at: 1 },
    { op: 'addThread', id: 'date', owners: ['jacek', 'mira'], kind: 'appointment', text: 'dinner with Mira on Friday', at: 1 }] }));
  await P.readIntoState(chat, [{ id: 'a1', at: 1, text: 'x' }]);
  for (let i = 2; i <= 30; i++) {
    stub.answers.push(JSON.stringify({ notes: [], changes: [{ op: 'view', from: 'mira', to: 'jacek', part: 'feelings', text: 'happy ' + i, at: i }, { op: 'set', char: 'jacek', field: 'doing', text: 'with Mira ' + i, at: i }] }));
    await P.readIntoState(chat, [{ id: 'a' + i, at: i, text: 'x' }]);
  }
  const sig = P.directorSignals(chat);
  assert(/- Hana: last in reply 1 \(29 replies ago\)\. Is: very affectionate and easily jealous\. Towards Jacek: feelings: adores him/.test(sig), sig);
  assert(!/- Mira: last in reply/.test(sig) && !/- Jacek: last/.test(sig), sig);
  assert(/dinner with Mira on Friday/.test(sig));
});

test2('ideas are written, shown in the pinned message as ideas (not events); gentle keeps only missing/due/comeback; off shows none; a rewind before them drops them', async () => {
  const chat = newStory();
  stub.answers.push(JSON.stringify({ notes: [], changes: [{ op: 'addChar', id: 'hana', name: 'Hana', at: 1 }] }));
  await P.readIntoState(chat, [{ id: 'a1', at: 1, text: 'x' }]);
  const answer = JSON.stringify({ ideas: [{ kind: 'missing', text: 'Hana comes looking for Jacek and pouts about being forgotten.' }, { kind: 'complication', text: 'Someone saw them at the party.' }, { kind: 'nonsense', text: 'x' }] });
  stub.settings.director = 'lively';
  stub.answers.push(answer);
  await P.writeDirectorIdeas(chat);
  assert.deepStrictEqual(chat.directorIdeas.ideas.map((x) => x.kind), ['missing', 'complication']);
  assert(/## What could happen next\n\(Ideas, not events[\s\S]*- Hana comes looking for Jacek/.test(P.statePinned(chat)));
  assert.strictEqual(Object.keys(chat.state.chars).length, 1, 'ideas never go into the state');
  stub.settings.director = 'gentle';
  stub.answers.push(answer);
  await P.writeDirectorIdeas(chat);
  assert.deepStrictEqual(chat.directorIdeas.ideas.map((x) => x.kind), ['missing']);
  stub.settings.director = 'off';
  assert(!/What could happen next/.test(P.statePinned(chat)));
  stub.settings.director = 'lively';
  chat.directorIdeas.at = 5;
  P.rewindToReply(chat, 3);
  assert.strictEqual(chat.directorIdeas, null);
  delete stub.settings.director;
});

test2('the cast by last proper scene: being mentioned or felt about by others does not count; how she and he see each other is given', async () => {
  const chat = newStory();
  stub.answers.push(JSON.stringify({ notes: [], changes: [
    { op: 'addChar', id: 'jacek', name: 'Jacek', at: 1 }, { op: 'addChar', id: 'hana', name: 'Hana', at: 1 }, { op: 'addChar', id: 'mira', name: 'Mira', at: 1 },
    { op: 'view', from: 'hana', to: 'jacek', part: 'feelings', text: 'his girlfriend, adores him', at: 1 },
    { op: 'set', char: 'mira', field: 'where', text: 'at the café', at: 1 }] }));
  await P.readIntoState(chat, [{ id: 'a1', at: 1, text: 'x' }]);
  for (let i = 2; i <= 20; i++) {
    stub.answers.push(JSON.stringify({ notes: [], changes: [{ op: 'set', char: 'mira', field: 'doing', text: 'talking ' + i, at: i }, { op: 'set', char: 'jacek', field: 'doing', text: 'listening ' + i, at: i },
      { op: 'view', from: 'jacek', to: 'hana', part: 'thinks', text: 'misses her ' + i, at: i }] }));
    await P.readIntoState(chat, [{ id: 'a' + i, at: i, text: 'x' }]);
  }
  const list = P.castByLastScene(chat);
  assert(/^- Hana: last proper scene in reply 1 \(19 replies ago\)\. Hana towards Jacek: feelings: his girlfriend, adores him \| Jacek towards Hana: thinks: misses her 20/.test(list), list);
  assert(/- Mira: last proper scene in reply 20/.test(list.split('\n')[1]), list);
  assert(!/- Jacek:/.test(list), 'the central character is not listed');
});

test2('a chapter whose text starts on the heading line is read (it was thrown away as "unusable")', async () => {
  const start = src.indexOf('  async function makeChapter(');
  let depth = 0, end = start;
  for (let i = src.indexOf('{', start); i < src.length; i++) { if (src[i] === '{') depth++; else if (src[i] === '}' && --depth === 0) { end = i + 1; break; } }
  let answer = '';
  const make = new Function('callLLM', 'return (' + src.slice(start, end).replace(/^\s*async function makeChapter/, 'async function makeChapter') + ');')(async () => answer);
  const deps = 'const cleanOutput = (x) => x, cleanChapterText = (x) => x, squashRepeats = (x) => x, dropReasoning = (x) => x, chapterSystem = () => "", formatEvents = () => "", checkStop = () => {};';
  const mk = new Function('callLLM', deps + '\n' + src.slice(start, end) + '\nreturn makeChapter;')(async () => answer);
  const body = 'The user turned the gala\'s question on all nine of them, and each answered in turn while the room went quiet around the table.';
  answer = '=== CHAPTER: The Dangerous Questions Game === ' + body;
  let ch = await mk({ chapters: [] }, [{ id: 'a', text: 'x' }]);
  assert.strictEqual(ch.title, 'The Dangerous Questions Game');
  assert.strictEqual(ch.text, body);
  answer = '=== CHAPTER: The Gala ===\n' + body;
  ch = await mk({ chapters: [] }, [{ id: 'a', text: 'x' }]);
  assert(ch.title === 'The Gala' && ch.text === body);
  assert(make);
});

test2('the manager suggests the MC and the romantic interests; you fix them, and what you set it never changes', async () => {
  const chat = newStory();
  stub.answers.push(JSON.stringify({ notes: [], changes: [
    { op: 'addChar', id: 'jacek', name: 'Jacek', at: 1 }, { op: 'addChar', id: 'hana', name: 'Hana', at: 1 }, { op: 'addChar', id: 'bo', name: 'Bo', at: 1 }, { op: 'addChar', id: 'mira', name: 'Mira', at: 1 },
    { op: 'view', from: 'hana', to: 'jacek', part: 'feelings', text: 'his girlfriend', at: 1 }] }));
  await P.readIntoState(chat, [{ id: 'a1', at: 1, text: 'x' }]);
  stub.answers.push(JSON.stringify({ mc: 'Jacek', romantic: ['Hana', 'Bo'] }));
  await P.suggestRoles(chat);
  assert.deepStrictEqual(chat.state.mc, { id: 'jacek', by: 'keeper' });
  assert(chat.state.chars.hana.romance && chat.state.chars.bo.romance && chat.state.chars.bo.romanceBy === 'keeper');
  assert.strictEqual(P.centralChar(chat), 'jacek');
  // You fix it: Bo is not a romantic interest, Mira is, and Jacek is indeed you.
  const at = chat.log.length;
  const mine = (c) => Object.assign({ by: 'user', at, type: 'event', certainty: 'explicit' }, c);
  let r = P.applyChanges(chat.state, [mine({ op: 'romance', char: 'bo', on: false }), mine({ op: 'romance', char: 'mira', on: true }), mine({ op: 'mc', char: 'jacek' })], { maxAt: at });
  chat.state = r.state; chat.stateLog = chat.stateLog.concat(r.log);
  // The next suggestion disagrees: what you set stays.
  stub.answers.push(JSON.stringify({ mc: 'Hana', romantic: ['Bo'] }));
  await P.suggestRoles(chat);
  assert.deepStrictEqual(chat.state.mc, { id: 'jacek', by: 'user' });
  assert.strictEqual(chat.state.chars.bo.romance, false);
  assert.strictEqual(chat.state.chars.mira.romance, true);
  assert(!chat.state.chars.hana.romance, 'a suggestion the manager no longer makes is taken back (it was only suggested)');
});

test2('stall signs: a thread with no progress, a romance that has not moved, characters who only react, the same scene again and again', async () => {
  const chat = newStory();
  stub.answers.push(JSON.stringify({ notes: [], changes: [
    { op: 'addChar', id: 'jacek', name: 'Jacek', at: 1 }, { op: 'addChar', id: 'hana', name: 'Hana', at: 1 }, { op: 'addChar', id: 'bo', name: 'Bo', at: 1 }, { op: 'addChar', id: 'cy', name: 'Cy', at: 1 },
    { op: 'addThread', id: 'trip', owners: ['jacek'], kind: 'promise', text: 'take Hana to the sea', at: 1 },
    { op: 'view', from: 'hana', to: 'jacek', part: 'feelings', text: 'in love', at: 1 }] }));
  await P.readIntoState(chat, [{ id: 'a1', at: 1, text: 'x' }]);
  chat.state.mc = { id: 'jacek', by: 'user' };
  chat.state.chars.hana.romance = true;
  for (let i = 2; i <= 40; i++) {
    stub.answers.push(JSON.stringify({ notes: [{ reply: i, text: 'They drink coffee at the cafe and talk about work again' }], changes: [
      { op: 'set', char: 'jacek', field: 'doing', text: 'at the cafe ' + i, at: i }, { op: 'view', from: 'bo', to: 'cy', part: 'thinks', text: 'fine ' + i, at: i }, { op: 'view', from: 'cy', to: 'bo', part: 'thinks', text: 'ok ' + i, at: i }] }));
    await P.readIntoState(chat, [{ id: 'a' + i, at: i, text: 'x' }]);
  }
  const st = P.stallSigns(chat);
  const text = st.lines.join('\n');
  assert(/No progress for 39 replies: take Hana to the sea/.test(text), text);
  assert(/Hana and Jacek: their relationship has not moved for 39 replies/.test(text), text);
  assert(/doing nothing of their own[\s\S]*Bo, Cy/.test(text), text);
  assert(/much the same kind of scene/.test(text), text);
  assert(st.key && /SIGNS THE STORY IS STANDING STILL/.test(P.directorSignals(chat)));
});

test2('pacing by amount of story: a chapter after 5 replies or 40,000 characters; reviews too big for one request are split', async () => {
  const chat = newStory();
  for (let i = 1; i <= 3; i++) chat.log.push({ id: 'b' + i, at: i, text: 'n' + i, folded: true, len: 20000 });
  assert.strictEqual(P.paceDue(chat, 0, 5, 40000), 2, 'two long replies reach 40,000 characters');
  const job = async (k, l, fn) => fn();
  stub.chaptersMade.length = 0;
  await P.writeStateChapters(chat, job, new Map());
  assert.strictEqual(chat.chapters.length, 1);
  assert.deepStrictEqual(stub.chaptersMade[0].items.map((i) => i.id), ['b1', 'b2']);
  // A review of replies with 300,000 characters of text goes in three requests.
  const raw = new Map(chat.log.map((e) => [e.id, 'y'.repeat(100000)]));
  for (let k = 0; k < 3; k++) stub.answers.push(JSON.stringify({ notes: [], changes: [] }));
  const before = stub.asked.length;
  await P.reviewState(chat, raw, 3, 1);
  assert.strictEqual(stub.asked.length - before, 3);
  assert.deepStrictEqual(chat.reviewEnds, [3]);
});

test2('the MC suggestion is told who "I" is from the user\'s own messages, and the MC is never marked as their own romantic interest', async () => {
  const chat = newStory();
  stub.answers.push(JSON.stringify({ notes: [], changes: [{ op: 'addChar', id: 'ren', name: 'Ren', at: 1 }, { op: 'addChar', id: 'mira', name: 'Mira', at: 1 }] }));
  await P.readIntoState(chat, [{ id: 'a1', at: 1, text: 'x' }]);
  stub.answers.push(JSON.stringify({ mc: 'Ren', romantic: ['Mira', 'Ren'] }));
  await P.suggestRoles(chat, [{ role: 'user', text: 'Me and Mira at the lake. I take her hand.' }, { role: 'assistant', text: 'x' }, { role: 'user', text: 'I kiss her.' }]);
  const asked = stub.asked[stub.asked.length - 1];
  assert(/THE USER'S FIRST MESSAGE[\s\S]*Me and Mira at the lake/.test(asked) && /NEWEST MESSAGES[\s\S]*I kiss her/.test(asked), asked);
  assert.strictEqual(chat.state.mc.id, 'ren');
  assert(chat.state.chars.mira.romance && !chat.state.chars.ren.romance);
});

test2('"rebuild recommended": only when a reply in the story was read before the last big change, and not once put off', () => {
  const chat = Object.assign(newStory(), { id: 'c', format: 'state', log: [{ id: 'a', at: 1, v: P.REBUILD_FROM }, { id: 'b', at: 2, v: P.REBUILD_FROM }] });
  assert(!P.rebuildDue(chat), 'all read with the current reading');
  chat.log[0].v = '4.10.0';
  assert(P.rebuildDue(chat));
  chat.log[0].v = '';
  assert(P.rebuildDue(chat), 'read by a version that did not record itself');
  chat.rebuildPutOff = P.REBUILD_FROM;
  assert(!P.rebuildDue(chat), 'Not now hides it until the next big change');
  chat.rebuildPutOff = '4.0.0';
  assert(P.rebuildDue(chat));
});

test2('the user\'s Must remember and rules come first: they open the pinned message with a priority line, and close it again', async () => {
  const chat = newStory();
  chat.pinned = 'The band has eleven members.';
  stub.answers.push(JSON.stringify({ notes: [], changes: [{ op: 'addChar', id: 'ren', name: 'Ren', at: 1 }] }));
  await P.readIntoState(chat, [{ id: 'a1', at: 1, text: 'x' }]);
  chat.chapters = [{ title: 'One', text: 'Something happened.' }];
  const t = P.statePinned(chat);
  assert(/^## How to read the user's messages\nText the user writes in round brackets[\s\S]*never mention it/.test(t), t.slice(0, 300));
  assert(/\n## Must remember\n\(These are the user's own instructions\. They come FIRST/.test(t), t.slice(0, 500));
  assert(/## Remember: the user's instructions come first\nThe band has eleven members\.\nText the user writes in round brackets[^\n]*$/.test(t), t.slice(-400));
  assert(t.indexOf('History, chapter by chapter') < t.lastIndexOf('The band has eleven members'));
});

test2('pinned: Coming up (overdue first, worked out from the clock) and each character\'s times with the MC', async () => {
  const chat = newStory();
  stub.answers.push(JSON.stringify({ notes: [], changes: [
    { op: 'addChar', id: 'ren', name: 'Ren', at: 1 }, { op: 'addChar', id: 'mira', name: 'Mira', at: 1 },
    { op: 'time', kind: 'set', date: '2025-06-12', part: 'evening', at: 1 },
    { op: 'view', from: 'mira', to: 'ren', part: 'feelings', text: 'likes him', at: 1 },
    { op: 'addThread', id: 'call', owners: ['ren'], kind: 'promise', text: 'call Mira', inDays: 1, at: 1 }] }));
  await P.readIntoState(chat, [{ id: 'a1', at: 1, text: 'x' }]);
  chat.state.mc = { id: 'ren', by: 'user' };
  stub.answers.push(JSON.stringify({ notes: [], changes: [{ op: 'time', kind: 'advance', days: 3, part: 'morning', at: 2 }, { op: 'set', char: 'ren', field: 'doing', text: 'at work', at: 2 }] }));
  await P.readIntoState(chat, [{ id: 'a2', at: 2, text: 'y' }]);
  const t = P.statePinned(chat);
  assert(/## Coming up\n\(Worked out from the story clock[^\n]*\n- 2 days overdue \(outcome unknown\): call Mira \(Ren\)/.test(t), t);
  assert(/### Mira\n- Time: first with Ren 3 days ago; last in a scene 3 days ago/.test(t), t);
});

// ---- Phase 4: the panel views, drawn into a small fake page (no browser) ----
const viewsSrc = src.slice(src.indexOf('  const STATE_LABEL = {'), src.indexOf('  // A story from the old version: waiting for its rebuild.'));
function fakeDom() {
  const mk = (tag) => ({ tag, kids: [], attrs: {}, listeners: {}, className: '',
    append(...k) { this.kids.push(...k); }, replaceChildren(...k) { this.kids = k; }, setAttribute(k, v) { this.attrs[k] = v; },
    addEventListener(e, f) { (this.listeners[e] = this.listeners[e] || []).push(f); }, get children() { return this.kids.filter((k) => typeof k === 'object'); },
    get text() { return this.kids.map((k) => (typeof k === 'object' ? k.text : String(k))).join(' '); } });
  return { createElement: mk };
}
const V = new Function('stub', 'document', core + `
  const { busy, toast, saveChat, renderPanel, prompt, confirm, ago, fetchMessages, storyReplies, stateView, directorSignals, centralChar, castByLastScene, MEM_BLOCK_RE } = stub;
  const callLLM = (...a) => stub.callLLM(...a);
  function el(tag, attrs, ...kids) { const e = document.createElement(tag); for (const [k, v] of Object.entries(attrs || {})) { if (k === 'class') e.className = v; else if (k.startsWith('on')) e.addEventListener(k.slice(2), v); else if (v != null && v !== false) e.setAttribute(k, v); } for (const kid of kids.flat()) if (kid != null) e.append(kid); return e; }
  ` + viewsSrc + '\nreturn { stateSecretsView, writeMeanwhile, meanwhileView, meanwhileNote, meanwhileList, stateRulesView, stateCharactersView, stateThreadsView, stateChangesView, describeChange, userEdit, emptyState, applyChanges };');
const vstub = { ago: () => 'just now', MEM_BLOCK_RE: /\[\[STORY-MEMORY\]\][\s\S]*?\[\[\/STORY-MEMORY\]\]\s*/g, storyReplies: (...a) => P.storyReplies(...a), stateView: (...a) => P.stateView(...a), directorSignals: (...a) => P.directorSignals(...a), centralChar: (...a) => P.centralChar(...a), castByLastScene: (...a) => P.castByLastScene(...a),
  fetchMessages: async () => vstub.msgs, msgs: [], asked: [], llm: [], callLLM: async (system, user) => { vstub.asked.push(user); return vstub.llm.shift(); }, busy: {}, toasts: [], toast: (m) => vstub.toasts.push(m), saveChat: async () => {}, renderPanel: () => {}, answers: [], prompt: () => vstub.answers.shift(), confirm: () => true };
const VV = V(vstub, fakeDom());
const viewChat = () => {
  const chat = { state: VV.emptyState(), stateLog: [], log: [{ id: 'a1', at: 1, run: 'r1' }, { id: 'a2', at: 2, run: 'r1' }], processedIds: ['a1', 'a2'], statePortraits: {} };
  const r = VV.applyChanges(chat.state, [
    { op: 'addChar', id: 'ren', name: 'Ren', at: 1 }, { op: 'addChar', id: 'mira', name: 'Mira', at: 1 },
    { op: 'note', char: 'ren', field: 'likes', text: 'tea', at: 1 }, { op: 'view', from: 'mira', to: 'ren', part: 'feelings', text: 'in love', at: 1 },
    { op: 'addThread', id: 'trip', owners: ['ren'], kind: 'promise', text: 'take Mira to the coast', at: 2 }], { maxAt: 2, run: 'r1' });
  chat.state = r.state; chat.stateLog = r.log;
  return chat;
};
const open = (d) => { d.open = true; (d.listeners.toggle || []).forEach((f) => f()); return d; };
const find = (node, pred) => { if (!node || typeof node !== 'object') return null; if (pred(node)) return node; for (const k of node.kids) { const x = find(k, pred); if (x) return x; } return null; };

test2('panel: characters open to their lines; correcting a line is "your edit", shown in Changes and undoable', async () => {
  const chat = viewChat();
  const list = VV.stateCharactersView(chat);
  const ren = list.kids.find((d) => /^Ren/.test(d.kids[0].text));
  open(ren);
  assert(/Likes: tea/.test(ren.text), ren.text);
  const fix = find(ren, (n) => n.tag === 'button' && n.attrs.title === 'Correct this');
  vstub.answers.push('green tea');
  await fix.listeners.click[0]();
  const likes = chat.state.chars.ren.fields.likes.filter((i) => !i.retired);
  assert(likes.length === 1 && likes[0].text === 'green tea' && likes[0].by === 'user', JSON.stringify(likes));
  const changes = VV.stateChangesView(chat);
  const mine = changes.kids.find((d) => d.kids && /^Your edit/.test((d.kids[0] || {}).text || ''));
  assert(mine, changes.text);
  open(mine);
  assert(/Ren — Likes: green tea/.test(mine.text), mine.text);
});

test2('panel: threads by status; marking one done by hand needs no quote; it can be opened again', async () => {
  const chat = viewChat();
  let v = VV.stateThreadsView(chat);
  assert(/▶ Open \(1\)/.test(v.text) && /take Mira to the coast/.test(v.text), v.text);
  vstub.answers.push('they went last weekend');
  await find(v, (n) => n.tag === 'button' && n.attrs.title === 'Done').listeners.click[0]();
  assert.strictEqual(chat.state.threads.trip.status, 'done');
  v = VV.stateThreadsView(chat);
  assert(/Closed \(1\)/.test(v.text));
  await find(v, (n) => n.tag === 'button' && n.attrs.title === 'Open again').listeners.click[0]();
  assert.strictEqual(chat.state.threads.trip.status, 'active');
});

test2('panel: rules are added and removed by hand only; a locked line is never changed by the keeper', async () => {
  const chat = viewChat();
  vstub.answers.push('Nobody dies');
  await find(VV.stateRulesView(chat), (n) => n.tag === 'button' && /Add a rule/.test(n.text)).listeners.click[0]();
  assert.deepStrictEqual(chat.state.rules.map((r) => r.text), ['Nobody dies']);
  await find(VV.stateRulesView(chat), (n) => n.tag === 'button' && n.attrs.title === 'Remove this rule').listeners.click[0]();
  assert.strictEqual(chat.state.rules.length, 0);
  const ren = open(VV.stateCharactersView(chat).kids.find((d) => /^Ren/.test(d.kids[0].text)));
  await find(ren, (n) => n.tag === 'button' && /Lock/.test(n.attrs.title || '')).listeners.click[0]();
  const r = VV.applyChanges(chat.state, [{ op: 'note', char: 'ren', field: 'likes', item: chat.state.chars.ren.fields.likes[0].id, text: 'coffee', at: 3 }, { op: 'drop', char: 'ren', field: 'likes', item: chat.state.chars.ren.fields.likes[0].id, at: 3 }], { maxAt: 3 });
  assert(r.rejected.some(([, w]) => /locked/.test(w)), JSON.stringify(r.rejected));
});

test2('Meanwhile: asks with the current scene, the state and who is away; the answer can be copied as a list or one note; nothing is recorded', async () => {
  const chat = viewChat();
  chat.id = 'c1';
  vstub.msgs = [{ id: 'u1', role: 'user', text: 'I wave.' }, { id: 'a1', role: 'assistant', text: 'Mira waves back at the café.' }, { id: 'u2', role: 'user', text: 'I order coffee.' }];
  vstub.llm.push(JSON.stringify({ inScene: [{ name: 'Mira', next: 'Teases him about his coffee order.' }], others: [{ name: 'Hana', doing: 'Restless at home, checking her phone; about to call.' }], breakIn: 'Hana calls.' }));
  const before = JSON.stringify(chat.state);
  const m = await VV.writeMeanwhile(chat);
  const asked = vstub.asked[vstub.asked.length - 1];
  assert(/THE CURRENT SCENE[\s\S]*Mira waves back at the café/.test(asked) && /NEWEST MESSAGE \(not answered yet\):\nI order coffee\./.test(asked) && /THE STORY STATE/.test(asked), asked);
  assert.strictEqual(JSON.stringify(chat.state), before, 'nothing goes into the state');
  assert(/What would the characters in the scene do next/.test(asked));
  assert.strictEqual(VV.meanwhileNote(m), '(In the scene: Mira — Teases him about his coffee order.) (Meanwhile: Hana — Restless at home, checking her phone; about to call. Hana calls.)');
  assert.strictEqual(VV.meanwhileList(m), 'Mira (here): Teases him about his coffee order.\nHana: Restless at home, checking her phone; about to call.\nCould break in now: Hana calls.');
  const v = VV.meanwhileView(chat);
  assert(/In the scene[\s\S]*Mira:\s+Teases him[\s\S]*Meanwhile[\s\S]*Hana:\s+Restless at home/.test(v.text) && /Copy as one note/.test(v.text), v.text);
});

test2('panel: marking a romantic interest by hand; Meanwhile is told to use only the marked ones; only you can mark', async () => {
  const chat = viewChat();
  const mira = open(VV.stateCharactersView(chat).kids.find((d) => /^Mira/.test(d.kids[0].text)));
  await find(mira, (n) => n.tag === 'button' && /Mark as romantic interest/.test(n.text)).listeners.click[0]();
  assert.strictEqual(chat.state.chars.mira.romance, true);
  assert(/^💕 Mira/.test(VV.stateCharactersView(chat).kids.find((d) => /Mira/.test(d.kids[0].text)).kids[0].text));
  assert(/Mira \[MARKED AS A ROMANTIC INTEREST\]/.test(P.castByLastScene(chat)), P.castByLastScene(chat));
  // The keeper never changes what the user set.
  const r = VV.applyChanges(chat.state, [{ op: 'romance', char: 'mira', on: false, at: 2 }], { maxAt: 2 });
  assert(/you set this yourself/.test(r.rejected[0][1]));
});

test2('panel: secrets — take someone off, say someone actually knows, add who suspects, reword', async () => {
  const chat = viewChat();
  let r = VV.applyChanges(chat.state, [{ op: 'addSecret', id: 'sec', owner: 'ren', text: 'he was a thief', at: 2, knowers: [] }, { op: 'knows', secret: 'sec', who: 'mira', kind: 'suspects', at: 2, type: 'suspicion' }], { maxAt: 2 });
  chat.state = r.state;
  const box = () => VV.stateSecretsView(chat);
  assert(/Mira suspects/.test(box().text), box().text);
  await find(box(), (n) => n.tag === 'button' && n.attrs.title === 'They actually know it').listeners.click[0]();
  assert.strictEqual(chat.state.secrets.sec.knows.mira.kind, 'knows');
  await find(box(), (n) => n.tag === 'button' && n.attrs.title === 'They do not know this').listeners.click[0]();
  assert(!chat.state.secrets.sec.knows.mira);
  vstub.answers.push('Mira', 'suspects');
  await find(box(), (n) => n.tag === 'button' && /Someone knows/.test(n.text)).listeners.click[0]();
  assert.strictEqual(chat.state.secrets.sec.knows.mira.kind, 'suspects');
  vstub.answers.push('he used to steal cars');
  await find(box(), (n) => n.tag === 'button' && n.attrs.title === 'Reword').listeners.click[0]();
  assert.strictEqual(chat.state.secrets.sec.text, 'he used to steal cars');
});

test2('your edits survive a rewind to before them (unless what they are about is gone)', () => {
  const c = story(['a', 'b', 'c', 'd']);
  c.apply(cast('Ren'));
  c.apply([{ op: 'addChar', id: 'bo', name: 'Bo', at: 3 }]);
  c.apply([{ op: 'note', char: 'ren', field: 'likes', text: 'tea', at: 4, by: 'user' }, { op: 'note', char: 'bo', field: 'likes', text: 'cake', at: 4, by: 'user' }, { op: 'rule', text: 'Nobody dies', at: 4, by: 'user' }]);
  lib.rewindState(c, 3);
  assert(c.state.chars.ren.fields.likes[0].text === 'tea' && !c.state.chars.bo && c.state.rules.length === 1);
});

test2('sync: changes that touch only the story state (edits, reviews, portraits, ideas, marks) and the writing device count as changes', () => {
  const grab = (name) => { const a = src.indexOf('  function ' + name + '('); let d = 0; for (let i = src.indexOf('{', a); i < src.length; i++) { if (src[i] === '{') d++; else if (src[i] === '}' && --d === 0) return src.slice(a, i + 1); } };
  const key = new Function(grab('hashText') + grab('contentKey') + '\nconst factsMode = () => false;\nreturn contentKey;')();
  const chat = { format: 'state', memory: '', pinned: '', enabled: true, title: '', ignored: [], chapters: [], log: [], entries: [], stateLog: [{ run: 'r1', seenKey: 'a' }] };
  const k0 = key(chat);
  chat.stateLog.push({ run: 'user-1', seenKey: 'b' });
  const k1 = key(chat);
  assert.notStrictEqual(k0, k1, 'a hand edit is a change');
  chat.statePortraits = { ren: { text: 'x' } };
  assert.notStrictEqual(key(chat), k1, 'a portrait is a change');
  const k2 = key(chat);
  chat.writer = { device: 'd2', at: 1 };
  assert.notStrictEqual(key(chat), k2, 'which device is writing syncs');
  const k3 = key(chat);
  chat.memoryMsgHash = 'h1';
  assert.notStrictEqual(key(chat), k3, 'what the pinned message holds syncs (the other device does not write it again)');
});

test2('spotlight: the quietest marked romantic interests go in the pinned message; mentions and being somewhere do not count', () => {
  const chat = newStory();
  const names = ['Ana', 'Bea', 'Cai', 'Dee', 'Eve'];
  chat.log = Array.from({ length: 20 }, (_, i) => ({ id: 'r' + (i + 1), text: '' }));
  const ch = [{ op: 'addChar', id: 'me', name: 'Me', at: 1 }].concat(names.map((n) => ({ op: 'addChar', id: n.toLowerCase(), name: n, at: 1 })));
  for (const c of ch) Object.assign(c, { type: 'event', certainty: 'explicit' }); const r0 = P.applyChanges(chat.state, ch, { maxAt: 1 }); chat.state = r0.state; chat.stateLog.push(...ch);
  const later = [{ op: 'set', char: 'ana', field: 'doing', text: 'singing', at: 18 }, { op: 'set', char: 'bea', field: 'feeling', text: 'tired', at: 15 },
    { op: 'moment', who: ['cai', 'me'], text: 'a talk', at: 12 }, { op: 'set', char: 'dee', field: 'where', text: 'the studio', at: 19 },
    { op: 'addThread', id: 't1', owners: ['dee'], kind: 'goal', text: 'win the audition', at: 5 }];
  chat.stateLog.push(...later);
  for (const n of names) chat.state.chars[n.toLowerCase()].romance = true;
  chat.state.mc = { id: 'me', by: 'user' };
  chat.state.threads.t1 = { id: 't1', owners: ['dee'], text: 'win the audition', status: 'open', openedAt: 5, steps: [] };
  const sp = P.spotlight(chat);
  assert.deepStrictEqual(sp.quiet.map((x) => x.c.name), ['Dee', 'Eve', 'Cai']);
  assert.strictEqual(sp.quiet[0].hook, 'win the audition');
  const t = P.statePinned(chat);
  assert(/## Spotlight[\s\S]*private scene[\s\S]*- Dee \(last in the spotlight 19 replies ago; their own: win the audition\)/.test(t), t);
  chat.state.chars.eve.romance = false; chat.state.chars.dee.romance = false;
  assert(!/## Spotlight/.test(P.statePinned(chat)), 'fewer than 4 marked: no spotlight');
});

test2('On GitHub: yes only when this story, fully read, is uploaded; otherwise no and why', () => {
  const grab = (name) => { const a = src.indexOf('  function ' + name + '('); let d = 0; for (let i = src.indexOf('{', a); i < src.length; i++) { if (src[i] === '{') d++; else if (src[i] === '}' && --d === 0) return src.slice(a, i + 1); } };
  const env = { settings: { githubToken: 't', holdBack: 0 }, sync: { state: 'ok' }, busy: {}, waiting: 0 };
  const f = new Function('env', 'const settings = env.settings, sync = env.sync, busy = env.busy, storageFailed = false; const waitingReplies = () => env.waiting;\n' + grab('onGitHub') + '\nreturn onGitHub;')(env);
  const chat = { id: 'c', changedAt: 5, syncedAt: 5 };
  assert(f(chat).yes);
  chat.changedAt = 6; assert.strictEqual(f(chat).why, 'changes waiting to upload');
  chat.syncedAt = 6; env.waiting = 2; assert.strictEqual(f(chat).why, '2 replies not read yet');
  env.waiting = 0; env.busy.c = 1; assert.strictEqual(f(chat).why, 'still updating');
  env.busy = {}; env.sync.state = 'error'; assert.strictEqual(f(Object.assign({}, chat, { id: 'x' })).why, 'the last sync failed');
  env.settings.githubToken = ''; assert.strictEqual(f(chat).why, 'sync is off');
});

test2('the keeper does not rename someone to a name they already go by (a title or role); you can', () => {
  const st = P.emptyState();
  const base = { type: 'event', certainty: 'explicit', at: 1 };
  let r = P.applyChanges(st, [Object.assign({ op: 'addChar', id: 'mi', name: 'Mi', aliases: ['Senior Attendant'] }, base)], { maxAt: 2 });
  r = P.applyChanges(r.state, [Object.assign({ op: 'rename', char: 'mi', name: 'senior attendant' }, base, { at: 2 })], { maxAt: 2 });
  assert.strictEqual(r.state.chars.mi.name, 'Mi');
  assert(/already one of their other names/.test(r.rejected[0][1]));
  r = P.applyChanges(r.state, [Object.assign({ op: 'rename', char: 'mi', name: 'Mi Vale' }, base, { at: 2 })], { maxAt: 2 });
  assert.strictEqual(r.state.chars.mi.name, 'Mi Vale', 'a real new name is taken');
  r = P.applyChanges(r.state, [Object.assign({ op: 'rename', char: 'mi', name: 'Senior Attendant', by: 'user' }, base, { at: 2 })], { maxAt: 2 });
  assert.strictEqual(r.state.chars.mi.name, 'Senior Attendant', 'your own rename always works');
});

test2('reference files: background is what is true at the start, rules are yours, storylines are an outline that never counts as happened', async () => {
  const chat = newStory();
  chat.id = 'c1';
  // Background (and rules): the facts at the start, then the rules and the later developments.
  stub.answers.push(JSON.stringify({ notes: [{ reply: 0, text: 'cast notes' }], changes: [
    { op: 'addChar', id: 'ana', name: 'Ana', at: 0 }, { op: 'set', char: 'ana', field: 'backstory', text: 'grew up in the north', at: 0 },
    { op: 'moment', who: ['ana'], text: 'not allowed from background', at: 0 }, { op: 'addThread', id: 't', owners: ['ana'], kind: 'goal', text: 'nope', at: 0 }] }));
  stub.answers.push(JSON.stringify({ rules: ['Magic needs a spoken name'], future: [{ title: 'Ana becomes captain', text: 'Later Ana is made captain of the guard after the siege.', who: ['Ana'] }] }));
  // A storyline of two parts: two arcs, the second carried on.
  stub.answers.push(JSON.stringify({ arcs: [{ title: 'The Siege', summary: 'The city is besieged.', continues: false, events: [
    { title: 'Walls fall', text: 'The east wall falls at night; Ana holds the gate while the refugees escape through the tunnels.', who: ['Ana'], why: 'to save the refugees', then: 'the city is lost' },
    { title: 'Escape', text: 'The survivors flee by river.', who: ['Ana', 'Bo'] }] }] }));
  stub.answers.push(JSON.stringify({ arcs: [{ title: 'The Siege', summary: 'It ends.', continues: true, events: [{ title: 'Aftermath', text: 'They count the dead.' }] }, { title: 'Exile', summary: 'Life in the south.', continues: false, events: [{ title: 'New home', text: 'They settle in the south.' }] }] }));
  stub.answers.push(JSON.stringify({ arcs: [{ title: 'Far Future', summary: 'Much later.', events: [{ title: 'Coronation', text: 'A queen is crowned.' }] }] }));
  await P.importReference(chat, [
    { name: 'bible.md', type: 'both', mine: true, text: 'Ana is a guard.' },
    { name: 'story.md', type: 'storyline', mine: false, text: ['part one', 'part two', 'part three'].map((x) => x + ' ' + 'word '.repeat(1600)).join('\n\n=====\n\n') }]);
  // Background: only the allowed kinds, all at the start; no moments or threads.
  assert.strictEqual(chat.state.chars.ana.fields.backstory[0].text, 'grew up in the north');
  assert.strictEqual(chat.state.moments.length, 0);
  assert.strictEqual(Object.keys(chat.state.threads).length, 0);
  assert(chat.stateLog.every((c) => c.at === 0 && /^ref/.test(c.run)), 'background changes are at the start and marked as reference');
  assert.deepStrictEqual(chat.state.rules.map((r) => r.text), ['Magic needs a spoken name']);
  const ref = chat.reference;
  assert.deepStrictEqual(ref.arcs.map((a) => a.title), ['Your plans (bible)', 'The Siege', 'Exile', 'Far Future']);
  assert.strictEqual(ref.arcs[1].events.length, 3, 'a carried-on arc keeps adding to the same arc');
  assert(Object.values(ref.events).every((e) => e.status === 'coming'), 'nothing in a reference counts as happened');
  assert.strictEqual(ref.events[ref.arcs[0].events[0]].src, 'plan');
  assert(ref.files.every((f) => f.done === f.parts));
  // The pinned section: current and next arc in full, later ones previewed, your plans apart and first in priority.
  let t = P.statePinned(chat);
  assert(/## Ahead in the reference storyline[\s\S]*Now — The Siege[\s\S]*Ana holds the gate[\s\S]*Why: to save the refugees[\s\S]*Next — Exile[\s\S]*They settle in the south[\s\S]*Later \(previews\):\n- Far Future: Much later\./.test(t), t);
  assert(!/A queen is crowned/.test(t), 'later arcs are previews');
  assert(/## The user's own plans for this story[\s\S]*come before the reference storyline[\s\S]*Ana becomes captain/.test(t));
  // The check: only relevant events, marks with the reply; out of order is fine; your marks are kept.
  chat.log = [{ id: 'x1', at: 1, text: 'The east wall falls and Ana holds the gate' }];
  const ids = ref.arcs[1].events;
  stub.answers.push(JSON.stringify({ updates: [{ id: ids[0], status: 'happened', note: 'as described' }, { id: ids[2], status: 'progress' }, { id: 'nope', status: 'happened' }] }));
  const n = await P.checkReference(chat, [{ id: 'x1', at: 1 }], { accepted: [] });
  assert.strictEqual(n, 2);
  assert.strictEqual(ref.events[ids[0]].status, 'happened');
  assert(!/Coronation/.test(stub.asked[stub.asked.length - 1]), 'events far ahead are not checked');
  // A check that failed (e.g. no credit) is made up for: the next one covers every reply since the last that went through.
  chat.log.push({ id: 'x2', at: 2, text: 'They flee by river' }, { id: 'x3', at: 3, text: 'Quiet morning' });
  stub.answers.push(JSON.stringify({ updates: [] }));
  await P.checkReference(chat, [{ id: 'x3', at: 3 }], { accepted: [] });
  assert(/R2: They flee by river/.test(stub.asked[stub.asked.length - 1]) && /R3: Quiet morning/.test(stub.asked[stub.asked.length - 1]));
  assert(!/R1:/.test(stub.asked[stub.asked.length - 1]), 'replies already checked are not sent again');
  chat.log = chat.log.slice(0, 1);
  P.setRefStatus(chat, ids[1], 'skipped');
  // A rewind takes back the marks from replies that are gone; yours stay.
  P.refRewind(chat, 1);
  assert.strictEqual(ref.events[ids[0]].status, 'coming');
  assert.strictEqual(ref.events[ids[1]].status, 'skipped');
  // Finished arcs: brief, with their counts; the story moves on to the next arc.
  for (const id of ids) if (id !== ids[1]) P.setRefStatus(chat, id, 'happened');
  t = P.statePinned(chat);
  assert(/Done so far:\n- The Siege: The city is besieged\. It ends\. \(/.test(t), t);
  assert(/Now — Exile/.test(t) && /Next — Far Future/.test(t));
  // Steering.
  ref.steer = 'aware';
  assert(/Do not steer the story towards it/.test(P.statePinned(chat)));
  ref.steer = 'strong';
  assert(/Follow this storyline closely/.test(P.statePinned(chat)));
});

test2('a whole story prompt also sets where the story starts (time, threads) and its instructions become rules', async () => {
  const chat = newStory();
  chat.id = 'c2';
  stub.answers.push(JSON.stringify({ notes: [{ reply: 0, text: 'prompt' }], changes: [
    { op: 'addChar', id: 'ana', name: 'Ana', at: 0 }, { op: 'time', kind: 'set', date: '2025-06-12', part: 'morning', at: 0 },
    { op: 'addThread', id: 'find-sister', owners: ['ana'], kind: 'goal', text: 'Ana wants to find her missing sister', at: 0 },
    { op: 'moment', who: ['ana'], text: 'not allowed', at: 0 }] }));
  stub.answers.push(JSON.stringify({ rules: ['Write in second person'], future: [] }));
  await P.importReference(chat, [{ name: 'prompt.md', type: 'prompt', mine: true, text: 'A prompt.' }]);
  assert(chat.state.threads['find-sister'], 'the opening goal is an open thread');
  assert.strictEqual(chat.state.moments.length, 0);
  assert.deepStrictEqual(chat.state.rules.map((r) => r.text), ['Write in second person']);
  assert(chat.stateLog.some((c) => c.op === 'time' && c.at === 0), 'the starting time is recorded');
});

(async () => {
  for (const [name, fn] of tests2) { n++; try { await fn(); console.log('  ✓ ' + name); } catch (e) { failed++; console.log('  ✗ ' + name + '\n    ' + String(e.message).split('\n').slice(0, 8).join('\n    ')); } }
  console.log(failed ? failed + ' of ' + n + ' state checks failed.' : 'All ' + n + ' state checks passed.');
  process.exitCode = failed ? 1 : 0;
})();
