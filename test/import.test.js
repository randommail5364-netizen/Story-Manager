// Importing a story from .txt / .md files: cleaning and splitting into parts.
'use strict';
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const src = fs.readFileSync(path.join(__dirname, '..', 'story-manager.user.js'), 'utf8');
function grab(name) {
  const start = src.indexOf('  function ' + name + '(');
  assert(start >= 0, 'missing ' + name);
  let depth = 0;
  for (let i = src.indexOf('{', start); i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}' && --depth === 0) return src.slice(start, i + 1);
  }
  throw new Error('unbalanced ' + name);
}
const lib = new Function(src.match(/ {2}const IMPORT_PART = .*\n/)[0] + src.match(/ {2}const CHAPTER_HEAD_RE = .*\n/)[0] + grab('importText') + grab('splitStory') + '\nreturn { importText, splitStory };')();
let n = 0, failed = 0;
function test(name, fn) { n++; try { fn(); console.log('  ✓ ' + name); } catch (e) { failed++; console.log('  ✗ ' + name + '\n    ' + e.message); } }
console.log('Import');
test('markdown formatting is removed, the words stay', () => {
  const t = lib.importText('a.md', '---\ntitle: x\n---\n# Chapter 1\n\n**She** said *hello* to [Ren](http://x).\n\n---\n\n> a quote');
  assert(!/[*>\[\]]|---|http/.test(t), t);
  assert(!/#/.test(lib.splitStory(t).join('\n')), 'heading marks left');
  assert(/She said hello to Ren\./.test(t) && /Chapter 1/.test(t) && /a quote/.test(t), t);
});
test('a .txt file is kept as it is (asterisks included)', () => {
  assert.strictEqual(lib.importText('a.txt', 'He *really* meant it.\r\n'), 'He *really* meant it.');
});
test('split by chapter headings; long chapters by paragraphs, never mid-paragraph', () => {
  const para = 'word '.repeat(300).trim();
  const long = Array.from({ length: 12 }, () => para).join('\n\n');
  const parts = lib.splitStory('Intro line.\n\nChapter 1\n\nShort one.\n\nChapter 2\n\n' + long);
  assert.strictEqual(parts[0], 'Intro line.');
  assert(/^Chapter 1/.test(parts[1]) && /Short one/.test(parts[1]));
  assert(parts.length > 3, parts.length);
  assert(parts.slice(2).every((p) => p.split('\n\n').every((x) => x === para || /^Chapter 2/.test(x))));
});
test('no headings: split by size', () => {
  const para = 'x '.repeat(1000).trim();
  const parts = lib.splitStory(Array.from({ length: 10 }, () => para).join('\n\n'));
  assert(parts.length >= 3 && parts.every((p) => p.length <= 6000 + 2100), parts.map((p) => p.length).join(','));
});
console.log(failed ? failed + ' of ' + n + ' import checks failed.' : 'All ' + n + ' import checks passed.');
process.exitCode = failed ? 1 : 0;
