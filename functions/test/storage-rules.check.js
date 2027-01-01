'use strict';
// Runs storage.rules itself, in the LOCAL Storage emulator (a demo project;
// nothing live is touched): Sophie's own apps read the voice memos and read and
// write the scans, and nobody else does.
//
// Not part of `npm test`: it needs Java, the emulator and two extra packages.
// From the repo root:
//   npm i --no-save @firebase/rules-unit-testing firebase-tools
//   npx firebase emulators:exec --only storage --project demo-own \
//     "node functions/test/storage-rules.check.js"
const fs = require('node:fs');
const path = require('node:path');
const { initializeTestEnvironment, assertSucceeds, assertFails } = require('@firebase/rules-unit-testing');
const { ref, getBytes, getMetadata, list, uploadBytes, deleteObject } = require('firebase/storage');
const { OWN_BEFORE } = require('../own-apps');

const RULES = process.env.RULES_FILE || path.join(__dirname, '..', '..', 'storage.rules');
let passed = 0, failed = 0;
async function check(label, run, allowed) {
  try { await (allowed ? assertSucceeds(run()) : assertFails(run())); passed += 1; console.log(`  ok    ${allowed ? 'allow' : 'deny '}  ${label}`); }
  catch (e) { failed += 1; console.log(`  FAIL  expected ${allowed ? 'allow' : 'deny'}: ${label} (${String(e.message).split('\n')[0]})`); }
}
(async () => {
  const env = await initializeTestEnvironment({ projectId: 'demo-own', storage: { rules: fs.readFileSync(RULES, 'utf8') } });
  const bytes = new Uint8Array([1, 2, 3]);
  await env.withSecurityRulesDisabled(async (c) => { for (const p of ['memo-audio/a.m4a', 'memo-audio/manifest.json', 'journal-scans/a.pdf', 'journal-scans/thumbs/a.png', 'journal-viewer/data.json']) await uploadBytes(ref(c.storage(), p), bytes); });
  const who = (uid, t) => env.authenticatedContext(uid, t).storage();
  const guest = (uid, auth_time) => who(uid, { auth_time, firebase: { sign_in_provider: 'anonymous', identities: {} } });
  const account = (uid, email, email_verified, auth_time = OWN_BEFORE + 1e6) => who(uid, { auth_time, email, email_verified, firebase: { sign_in_provider: 'google.com', identities: {} } });
  const phone = guest('phone', 1784000000), fresh = guest('fresh', OWN_BEFORE + 3600), her = account('her', 'sageryza@gmail.com', true);
  for (const [name, s] of [['her phone', phone], ['her own account', her]]) {
    await check(`${name}: the memo list`, () => getBytes(ref(s, 'memo-audio/manifest.json')), true);
    await check(`${name}: a memo`, () => getBytes(ref(s, 'memo-audio/a.m4a')), true);
    await check(`${name}: a scan`, () => getBytes(ref(s, 'journal-scans/a.pdf')), true);
    await check(`${name}: a scan's small picture`, () => getBytes(ref(s, 'journal-scans/thumbs/a.png')), true);
    await check(`${name}: sends a scan`, () => uploadBytes(ref(s, 'journal-scans/b.pdf'), bytes), true);
    await check(`${name}: does not write memos`, () => uploadBytes(ref(s, 'memo-audio/b.m4a'), bytes), false);
    await check(`${name}: nothing else in storage`, () => getBytes(ref(s, 'journal-viewer/data.json')), false);
  }
  const others = [['a new guest', fresh], ['her address, not verified', account('fake', 'sageryza@gmail.com', false)], ['another account from last summer', account('other', 'someone@example.com', true, 1784000000)], ['a guest at the very second', guest('edge', OWN_BEFORE)], ['no sign-in', env.unauthenticatedContext().storage()]];
  for (const [name, s] of others) {
    await check(`${name}: a memo`, () => getBytes(ref(s, 'memo-audio/a.m4a')), false);
    await check(`${name}: the memo list`, () => list(ref(s, 'memo-audio'), { maxResults: 5 }), false);
    await check(`${name}: a scan`, () => getMetadata(ref(s, 'journal-scans/a.pdf')), false);
    await check(`${name}: sends a scan`, () => uploadBytes(ref(s, 'journal-scans/c.pdf'), bytes), false);
    await check(`${name}: deletes a scan`, () => deleteObject(ref(s, 'journal-scans/a.pdf')), false);
  }
  await check('a new guest lists the empty rules-check folder', () => list(ref(fresh, 'rules-check'), { maxResults: 5 }), true);
  await check('nobody reads from rules-check', () => getBytes(ref(fresh, 'rules-check/a')), false);
  await check('nobody writes to rules-check', () => uploadBytes(ref(fresh, 'rules-check/a'), bytes), false);
  await env.cleanup();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
