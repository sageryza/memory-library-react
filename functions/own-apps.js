'use strict';
// Which callers count as Sophie's own.
//
// Her apps sign in as a guest (Firebase anonymous auth), and a guest sign-in is
// open to everybody, so "signed in" is no test for anything private. Hers are:
//   - her own account, with its address verified; or
//   - a guest sign-in first made before OWN_BEFORE. auth_time is the moment the
//     session first signed in. Google signs it, and it stays put when the
//     session renews, so an app she already had goes on working and a guest
//     made later is refused.
//
// A NEW PHONE (or an app that lost its sign-in) makes a new guest, which is
// refused too. The refusal is logged with that guest's uid: let it in by uid
// here and in storage.rules.
//
// storage.rules holds the same rule with the same date. test/own-apps.test.js
// keeps the two equal.
const OWNER_EMAIL = 'sageryza@gmail.com';
const OWN_BEFORE = 1798704000; // Dec 31, 2026, 12:00 am Pacific

function isOwn(auth) {
  const t = auth && auth.token;
  if (!t) return false;
  if (t.email === OWNER_EMAIL && t.email_verified === true) return true;
  const guest = t.firebase && t.firebase.sign_in_provider === 'anonymous';
  return Boolean(guest && Number.isFinite(t.auth_time) && t.auth_time > 0 && t.auth_time < OWN_BEFORE);
}

module.exports = { isOwn, OWNER_EMAIL, OWN_BEFORE };
