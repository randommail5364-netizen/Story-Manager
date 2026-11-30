// Story Manager 4, phase 1: the state, its changes, their rules, the history and rewinds.
// No keeper and no MiniApps: plain checks of story-manager-v4.user.js's state core.
'use strict';
const fs = require('fs');
const path = require('path');
const assert = require('assert');

const src = fs.readFileSync(path.join(__dirname, '..', 'story-manager-v4.user.js'), 'utf8');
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
  c.apply(cast('Ren').concat([{ op: 'addThread', id: 'forger', owners: ['ren'], text: 'find the forger', level: 'major', at: 1 }]));
  assert(/no quote/.test(why(c.apply([{ op: 'status', thread: 'forger', status: 'done', at: 3 }]))));
  assert(/not in that reply/.test(why(c.apply([{ op: 'status', thread: 'forger', status: 'done', at: 2, quote: 'caught the forger at the docks' }]))));
  assert(/not after/.test(why(c.apply([{ op: 'status', thread: 'forger', status: 'done', at: 1, quote: 'swore he would find the forger' }]))));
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

test('one odd reaction is not a personality: a trait counts after two different replies', () => {
  const c = story(['Ren snapped at the waiter.', 'Ren was patient with the children.', 'Ren snapped at his sister too.']);
  c.apply(cast('Ren'));
  c.apply([{ op: 'note', char: 'ren', field: 'personality', text: 'short-tempered', at: 1 }]);
  const item = () => c.state.chars.ren.fields.personality[0];
  assert(!lib.established(item()));
  c.apply([{ op: 'note', char: 'ren', field: 'personality', item: item().id, at: 3 }]);
  assert(lib.established(item()));
  // Repeating the same reply does not count twice.
  const c2 = story(['x', 'y']);
  c2.apply(cast('Ren'));
  c2.apply([{ op: 'note', char: 'ren', field: 'personality', text: 'short-tempered', at: 1 }]);
  c2.apply([{ op: 'note', char: 'ren', field: 'personality', text: 'Short-tempered.', at: 1, how: 'again' }]);
  assert(!lib.established(c2.state.chars.ren.fields.personality[0]));
});

test('where they are now is replaced; lasting facts need something that happened', () => {
  const c = story(['Ren is at the inn.', 'Ren rode to the capital.']);
  c.apply(cast('Ren'));
  c.apply([{ op: 'set', char: 'ren', field: 'where', text: 'the inn', at: 1 }]);
  c.apply([{ op: 'set', char: 'ren', field: 'where', text: 'the capital', at: 2 }]);
  const live = c.state.chars.ren.fields.where.filter((i) => !i.retired);
  assert.deepStrictEqual(live.map((i) => i.text), ['the capital']);
  const r = c.apply([{ op: 'note', char: 'ren', field: 'skills', text: 'swordsmanship', at: 2, type: 'belief' }]);
  assert(/need something that happened/.test(why(r)), why(r));
  assert(/use note/.test(why(c.apply([{ op: 'set', char: 'ren', field: 'skills', text: 'x', at: 2 }]))));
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

test('nothing refers to what does not exist; replies outside what was read are refused', () => {
  const c = story(['a']);
  c.apply(cast('Ren'));
  const r = c.apply([
    { op: 'addThread', owners: ['ghost'], text: 'x', at: 1 },
    { op: 'step', thread: 'nope', text: 'x', at: 1 },
    { op: 'view', from: 'ren', to: 'ghost', part: 'feelings', text: 'x', at: 1 },
    { op: 'note', char: 'ren', field: 'skills', text: 'x', at: 9 },
    { op: 'fly', at: 1 }]);
  assert.strictEqual(r.accepted.length, 0);
  assert.strictEqual(r.rejected.length, 5, why(r));
});

console.log(failed ? failed + ' of ' + n + ' state checks failed.' : 'All ' + n + ' state checks passed.');
process.exitCode = failed ? 1 : 0;
