'use strict';
// Who counts as one of Sophie's own apps (functions/own-apps.js), that every
// function meant only for them asks before it does anything, and that
// storage.rules carries the same rule with the same date. Pure: no network, no
// Firebase, nothing live. The rules themselves run in storage-rules.check.js.
//
//   node --test functions/test/own-apps.test.js
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm'), assert = require('node:assert');
const { test } = require('node:test');
const { isOwn, OWNER_EMAIL, OWN_BEFORE } = require('../own-apps');
const src = fs.readFileSync(path.join(__dirname, '..', 'index.js'), 'utf8');
const rules = fs.readFileSync(path.join(__dirname, '..', '..', 'storage.rules'), 'utf8');

const guest = (auth_time) => ({ uid: 'g', token: { auth_time, firebase: { sign_in_provider: 'anonymous' } } });
const account = (email, email_verified, auth_time = OWN_BEFORE + 1e6) => ({ uid: 'a', token: { email, email_verified, auth_time, firebase: { sign_in_provider: 'google.com' } } });

test('the date is midnight Pacific on Dec 31, 2026', () => {
  assert.strictEqual(new Date(OWN_BEFORE * 1000).toLocaleString('en-US', { timeZone: 'America/Los_Angeles' }), '12/31/2026, 12:00:00 AM');
});

test('her apps are let in and everybody else is refused', () => {
  const yes = { 'a guest since July': guest(1784000000), 'a guest one second before': guest(OWN_BEFORE - 1), 'her account, signed in today': account(OWNER_EMAIL, true), };
  const no = {
    'a guest made at the date': guest(OWN_BEFORE), 'a guest made after it': guest(OWN_BEFORE + 3600),
    'her address, not verified': account(OWNER_EMAIL, false), 'her address, verified only as text': account(OWNER_EMAIL, 'true'),
    'another real account from last summer': account('someone@example.com', true, 1784000000),
    'a guest with no date': guest(undefined), 'a guest with a date of zero': guest(0), 'a guest whose date is text': guest('1784000000'),
    'no token': { uid: 'x' }, 'no sign-in': null, 'nothing': undefined, 'an empty token': { uid: 'x', token: {} },
  };
  for (const [name, a] of Object.entries(yes)) assert.strictEqual(isOwn(a), true, name);
  for (const [name, a] of Object.entries(no)) assert.strictEqual(isOwn(a), false, name);
});

// The real requireOwn, lifted out of index.js.
const at = src.indexOf('function requireOwn(request, name) {');
const requireOwnSrc = src.slice(at, src.indexOf('\n}\n', at) + 2);
class HttpsError extends Error { constructor(code, msg) { super(msg); this.code = code; } }
const logged = [];
const ctx = vm.createContext({ HttpsError, isOwn, console: { warn: (m) => logged.push(m) } });
vm.runInContext(requireOwnSrc + '\nthis.requireOwn = requireOwn;', ctx);

test('requireOwn: refused is refused, and the log says which guest', () => {
  assert.doesNotThrow(() => ctx.requireOwn({ auth: guest(1784000000) }, 'x'));
  assert.throws(() => ctx.requireOwn({}, 'x'), (e) => e.code === 'unauthenticated');
  assert.strictEqual(logged.length, 0);
  assert.throws(() => ctx.requireOwn({ auth: { ...guest(OWN_BEFORE + 5), uid: 'newphone' } }, 'adsSetStatus'), (e) => e.code === 'permission-denied');
  assert.match(logged[0], /adsSetStatus: refused newphone \(anonymous, signed in \d+\)/);
});

// Posting, the ads, the drawing tools and the voice-memo archive.
const OWN_ONLY = ['forgeTestImage', 'generateTestImage', 'generateReferenceImage', 'adsSummary', 'adsCreateCampaign', 'adsSetStatus', 'searchArchive', 'memoPrefs'];
test('every function meant for her apps asks first', () => {
  for (const name of OWN_ONLY) {
    const i = src.indexOf(`exports.${name} = onCall(`);
    assert.ok(i > 0, name);
    const body = src.slice(i, src.indexOf('\nexports.', i + 10));
    const open = body.search(/async \(\w+\) => \{/);
    const first = body.slice(body.indexOf('{', open) + 1).replace(/^\s*\/\/.*$/gm, '').trim();
    assert.ok(first.startsWith(`requireOwn(request, '${name}');`), `${name} starts with: ${first.slice(0, 60)}`);
  }
});

test('storage.rules holds the same rule and the same date', () => {
  const code = rules.replace(/\/\/.*$/gm, '');
  const fn = code.slice(code.indexOf('function isOwn()'), code.indexOf('}', code.indexOf('function isOwn()')));
  assert.match(fn, new RegExp(`auth_time < ${OWN_BEFORE}\\b`));
  assert.ok(fn.includes(`'${OWNER_EMAIL}'`) && fn.includes('email_verified == true') && fn.includes("sign_in_provider == 'anonymous'"));
  const block = (p) => { const i = code.indexOf(`match /${p}/{path=**}`); assert.ok(i > 0, p); return code.slice(i, code.indexOf('}', code.indexOf('allow', i))); };
  assert.match(block('journal-scans'), /allow read, write: if isOwn\(\);/);
  assert.match(block('memo-audio'), /allow read: if isOwn\(\);\s*allow write: if false;/);
});
