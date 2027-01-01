// Cloud Functions — XI Versus turn notifications.
//
// When a game updates such that a player can now move (and hasn't been pinged
// yet this round), notify them: a web-push via FCM to their registered devices,
// and an email via the "Trigger Email" extension (we just write to /mail).
//
// Spam control: we track a `notified` array on the game doc — players already
// pinged for the current round. It resets when the round advances. Our own write
// of `notified` re-triggers this function, but then everyone able to move is
// already in `notified`, so no further sends and no write — no loop.

const { onDocumentUpdated, onDocumentCreated, onDocumentWritten } = require('firebase-functions/v2/firestore');
const { onCall, HttpsError, onRequest } = require('firebase-functions/v2/https');
const { onSchedule } = require('firebase-functions/v2/scheduler');
const { initializeApp } = require('firebase-admin/app');
const { getFirestore, FieldValue, FieldPath } = require('firebase-admin/firestore');
const { getMessaging } = require('firebase-admin/messaging');
const { getStorage } = require('firebase-admin/storage');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const execFileP = promisify(execFile);
const Anthropic = require('@anthropic-ai/sdk');
const sharp = require('sharp');

initializeApp();
const db = getFirestore();

// Sophie's own apps only — who counts is functions/own-apps.js.
const { isOwn } = require('./own-apps');
function requireOwn(request, name) {
  if (!request.auth?.uid) throw new HttpsError('unauthenticated', 'Sign in first.');
  const t = request.auth.token || {};
  const who = `${request.auth.uid} (${t.firebase?.sign_in_provider}, signed in ${t.auth_time})`;
  if (isOwn(request.auth)) { console.log(`${name}: let in ${who}`); return; }
  console.warn(`${name}: refused ${who}`);
  throw new HttpsError('permission-denied', 'This phone isn’t let in yet. Ask a chat to add it.');
}

// Turn-alert links (SMS/email/push) point at the public custom domain so they
// match what players actually use — and the Twilio toll-free sample message.
const APP_URL = 'https://incaseofamnesia.com';

// Twilio credentials live in a locked-down Firestore doc (config/twilio:
// { accountSid, authToken, from }) so they can be set from the Firebase console
// — no CLI/Secret Manager needed. Client rules don't match config/**, so it's
// admin-only by default. Returns false if SMS isn't configured.
async function loadTwilio() {
  try {
    const snap = await db.doc('config/twilio').get();
    const d = snap.exists ? snap.data() : null;
    return (d && d.accountSid && d.authToken && d.from) ? d : false;
  } catch { return false; }
}

async function sendSms(cfg, to, body) {
  if (!cfg) return;
  let num = String(to).trim();
  if (!num.startsWith('+')) {
    const digits = num.replace(/\D/g, '');
    num = '+' + (digits.length === 10 ? '1' + digits : digits); // assume US if 10 digits
  }
  const url = `https://api.twilio.com/2010-04-01/Accounts/${cfg.accountSid}/Messages.json`;
  const auth = Buffer.from(`${cfg.accountSid}:${cfg.authToken}`).toString('base64');
  const form = new URLSearchParams({ To: num, From: cfg.from, Body: body });
  const res = await fetch(url, {
    method: 'POST',
    headers: { Authorization: `Basic ${auth}`, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: form,
  });
  if (!res.ok) console.error('Twilio SMS failed', res.status, await res.text().catch(() => ''));
}

// Gmail SMTP credentials live in a locked-down Firestore doc (config/gmail:
// { user, appPassword }) — an app password from the Google account, NOT the
// real password. This is the PREFERRED turn-email sender: Gmail gives the
// account its own ~500 sends/day, keeping Brevo's daily allowance free for
// customer/newsletter mail, and mail genuinely sent by Gmail from the account
// authenticates cleanly (better Primary-tab odds than relayed mail).
async function loadGmailSmtp() {
  try {
    const snap = await db.doc('config/gmail').get();
    const d = snap.exists ? snap.data() : null;
    return (d && d.user && d.appPassword) ? d : false;
  } catch { return false; }
}

async function sendGmailEmail(cfg, to, subject, text, html) {
  if (!cfg) return false;
  try {
    const nodemailer = require('nodemailer');
    const transport = nodemailer.createTransport({
      service: 'gmail',
      auth: { user: cfg.user, pass: cfg.appPassword },
    });
    await transport.sendMail({
      from: `"${cfg.fromName || 'XI'}" <${cfg.user}>`,
      to, subject, text, html,
    });
    return true;
  } catch (e) {
    console.error('gmail send failed:', e.message || e);
    return false;
  }
}

// Brevo (transactional email) credentials live in a locked-down Firestore doc
// (config/brevo: { apiKey, fromEmail, fromName? }) — same pattern as
// config/twilio. The "Trigger Email" extension was never installed in this
// project, so turn emails send directly through Brevo's API; if the config
// doc is missing, requests fall back to the /mail queue (extension-ready).
async function loadBrevo() {
  try {
    const snap = await db.doc('config/brevo').get();
    const d = snap.exists ? snap.data() : null;
    return (d && d.apiKey && d.fromEmail) ? d : false;
  } catch { return false; }
}

async function sendBrevoEmail(cfg, to, subject, text, html) {
  if (!cfg) return false;
  const res = await fetch('https://api.brevo.com/v3/smtp/email', {
    method: 'POST',
    headers: { 'api-key': cfg.apiKey, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      sender: { email: cfg.fromEmail, name: cfg.fromName || 'XI' },
      to: [{ email: to }],
      subject,
      textContent: text,
      htmlContent: html,
    }),
  });
  if (!res.ok) console.error('brevo send failed:', res.status, await res.text().catch(() => ''));
  return res.ok;
}

exports.notifyVersusTurn = onDocumentUpdated('versusGames/{gameId}', async (event) => {
  const before = event.data.before.data() || {};
  const after = event.data.after.data();
  if (!after) return;

  const players = after.players || [];
  if (players.length < 2) return; // solo game: no one is waiting on a turn

  const acted = after.acted || [];
  const roundChanged = (before.round || 0) !== (after.round || 0);
  const notified = roundChanged ? [] : (after.notified || []).slice();

  // Players who can move now and haven't been pinged yet this round. (The player
  // who just moved is in `acted`, so they're naturally excluded.)
  const toNotify = players.filter((p) => !acted.includes(p.uid) && !notified.includes(p.uid));

  if (toNotify.length === 0) {
    // Nothing to send; only persist a round-reset of `notified` if needed.
    if (roundChanged && (after.notified || []).length) {
      await event.data.after.ref.update({ notified: [] });
    }
    return;
  }

  const gameId = event.params.gameId;
  // Use the SHORT /versus/ path — it's the one registered in the
  // apple-app-site-association file, so tapping it opens the iOS app when
  // installed (the web redirects it to /xi/versus/ for everyone else).
  // The long /xi/versus/ path always opened the website, app or not.
  const link = `${APP_URL}/versus/${gameId}`;
  const twilio = await loadTwilio();
  const brevo = await loadBrevo();
  const gmail = await loadGmailSmtp();

  for (const p of toNotify) {
    try {
      const uSnap = await db.doc(`users/${p.uid}`).get();
      const u = uSnap.exists ? uSnap.data() : {};
      // Turn alerts are ON by default — playing an async game means wanting to
      // know it's your move. Only an explicit opt-out (notifOptIn === false)
      // silences them. Push and SMS remain strictly opt-in below.
      if (u.notifOptIn === false) { notified.push(p.uid); continue; }

      // Web push to all their devices.
      const tokens = Array.isArray(u.fcmTokens) ? u.fcmTokens : [];
      if (tokens.length) {
        const res = await getMessaging().sendEachForMulticast({
          tokens,
          notification: { title: 'XI · Versus', body: 'It’s your move on the board.' },
          webpush: {
            fcmOptions: { link },
            notification: { icon: '/pwa-192x192.png', badge: '/pwa-192x192.png' },
          },
        });
        const dead = [];
        res.responses.forEach((r, i) => { if (!r.success) dead.push(tokens[i]); });
        if (dead.length) {
          await db.doc(`users/${p.uid}`).update({ fcmTokens: FieldValue.arrayRemove(...dead) });
        }
      }

      // Email via the Trigger Email extension (reads the /mail collection).
      // Default-on: fall back to the account's own sign-in address when no
      // preference was ever saved (real accounts always have one; anonymous
      // guests have none and naturally drop out here).
      let email = u.notifEmail || '';
      if (u.notifEmailOn !== false && !email) {
        try {
          const { getAuth } = require('firebase-admin/auth');
          email = (await getAuth().getUser(p.uid)).email || '';
        } catch (e) { /* unknown auth user: no email */ }
      }
      if (u.notifEmailOn !== false && email) {
        const subject = 'Your move in XI · Versus';
        const text = `It’s your turn to play in XI · Versus.\nOpen the board: ${link}`;
        const html = `<p>It’s your turn to play in <b>XI · Versus</b>.</p>`
                   + `<p><a href="${link}">Open the board →</a></p>`;
        // Sender ladder: Gmail SMTP (own quota, best inbox placement) →
        // Brevo (shared with customer mail) → the /mail queue (extension).
        if (gmail && await sendGmailEmail(gmail, email, subject, text, html)) {
          // sent via Gmail
        } else if (brevo) {
          await sendBrevoEmail(brevo, email, subject, text, html);
        } else {
          await db.collection('mail').add({ to: email, message: { subject, text, html } });
        }
      }

      // Text via Twilio (if both the player and the project are configured).
      if (u.notifSmsOn === true && u.notifPhone) {
        await sendSms(twilio, u.notifPhone, `XI · Versus — it’s your move: ${link}`);
      }

      notified.push(p.uid);
    } catch (e) {
      console.error('notify failed for', p.uid, e);
    }
  }

  await event.data.after.ref.update({ notified });
});

// ===========================================================================
// Dream illustration — draw a picture for a dream entry via Replicate.
//
// Reuses the same trained-LoRA styles as the ImageForge app. v1 ships ONE
// style, "Book Illustrations" (Replicate model sageryza/victorianstyle,
// trigger word "vict"), and is words-only: the dream's text becomes the prompt.
//
// The Replicate API token lives in a locked-down Firestore doc
// (config/replicate: { apiToken }) so it can be set from the Firebase console
// — same pattern as config/twilio. Client rules don't match config/**, so it's
// admin-only by default. Set it once and image generation goes live.
// ===========================================================================

const REPLICATE_MODEL = 'sageryza/victorianstyle'; // "Book Illustrations"
const REPLICATE_TRIGGER = 'vict';
const STORAGE_BUCKET = 'membry-df528.firebasestorage.app';

// Find the Replicate API token in the config collection. It's added by hand
// from the Firebase console, so it may live in any config/* doc under any field
// name (e.g. config/replicate.apiToken, or config/anthropic with a field named
// "api token"). Replicate tokens always start with "r8_", which lets us locate
// it unambiguously without depending on an exact path/field name.
async function loadReplicateToken() {
  try {
    const snap = await db.collection('config').get();
    for (const doc of snap.docs) {
      for (const v of Object.values(doc.data() || {})) {
        if (typeof v === 'string' && v.trim().startsWith('r8_')) return v.trim();
      }
    }
  } catch { /* ignore */ }
  return null;
}

// Find the OpenAI API key in the config collection (same hand-entry tolerance
// as the Replicate token). OpenAI keys start with "sk-" / "sk-proj-"; we
// explicitly skip "sk-ant-" so we never grab the Anthropic key by mistake.
async function loadOpenAIKey() {
  try {
    const snap = await db.collection('config').get();
    for (const doc of snap.docs) {
      for (const v of Object.values(doc.data() || {})) {
        if (typeof v === 'string') {
          const s = v.trim();
          if (s.startsWith('sk-') && !s.startsWith('sk-ant')) return s;
        }
      }
    }
  } catch { /* ignore */ }
  return null;
}

// Turn a dream entry into a Replicate prompt. The LoRA trigger word must be
// present in the prompt for the trained style to apply.
function buildDreamPrompt(entry) {
  const parts = [];
  if (entry.title) parts.push(String(entry.title).trim());
  if (entry.content) parts.push(String(entry.content).trim());
  const body = parts.join('. ').replace(/\s+/g, ' ').trim().slice(0, 1500);
  return `${REPLICATE_TRIGGER}, ${body}`;
}

async function replicateFetch(path, token, init = {}) {
  const res = await fetch(`https://api.replicate.com${path}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      ...(init.headers || {}),
    },
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`Replicate ${path} ${res.status}: ${text}`);
  }
  return res.json();
}

// Download the finished image and store it permanently in Firebase Storage,
// returning a stable Firebase download URL (works regardless of bucket access
// settings, no makePublic/signing needed). Falls back to the temporary
// Replicate URL if the upload fails for any reason.
async function persistImage(imageUrl, path, transform = null, requireStorage = false) {
  try {
    const resp = await fetch(imageUrl);
    if (!resp.ok) throw new Error(`download ${resp.status}`);
    let buffer = Buffer.from(await resp.arrayBuffer());
    if (transform) buffer = await transform(buffer);
    const bucket = getStorage().bucket(STORAGE_BUCKET);
    const file = bucket.file(path);
    const downloadToken = crypto.randomUUID();
    await file.save(buffer, {
      resumable: false,
      contentType: 'image/webp',
      metadata: {
        cacheControl: 'public, max-age=31536000',
        metadata: { firebaseStorageDownloadTokens: downloadToken },
      },
    });
    return `https://firebasestorage.googleapis.com/v0/b/${bucket.name}/o/`
      + `${encodeURIComponent(file.name)}?alt=media&token=${downloadToken}`;
  } catch (e) {
    // For keepsake images (requireStorage) never hand back a temporary URL —
    // those expire in ~an hour and leave the saved drawing permanently broken.
    // Fail loudly so the client shows an error and the user can retry.
    if (requireStorage) {
      console.error('persistImage failed (requireStorage)', e);
      throw new HttpsError('unavailable', 'Could not save the drawing. Please try again.');
    }
    console.error('persistImage failed, falling back to temporary URL', e);
    return imageUrl;
  }
}

// Save a raw image buffer (e.g. gpt-image-2 base64 output) to Storage and
// return a stable Firebase download URL. Throws on failure (no temp URL to
// fall back to, unlike persistImage).
async function persistBuffer(buffer, path, contentType = 'image/webp') {
  const bucket = getStorage().bucket(STORAGE_BUCKET);
  const file = bucket.file(path);
  const downloadToken = crypto.randomUUID();
  await file.save(buffer, {
    resumable: false,
    contentType,
    metadata: {
      cacheControl: 'public, max-age=31536000',
      metadata: { firebaseStorageDownloadTokens: downloadToken },
    },
  });
  return `https://firebasestorage.googleapis.com/v0/b/${bucket.name}/o/`
    + `${encodeURIComponent(file.name)}?alt=media&token=${downloadToken}`;
}

// Generate one image with the Book Illustrations LoRA: resolve the model's
// current version, create the flux-dev prediction (same settings ImageForge
// uses), and poll to completion. Returns the raw (temporary) Replicate URL.
async function generateReplicateImage(token, prompt, modelSlug = REPLICATE_MODEL, loraScale = 1, opts = {}) {
  const model = await replicateFetch(`/v1/models/${modelSlug}`, token);
  const version = model.latest_version?.id;
  if (!version) throw new HttpsError('internal', 'Could not resolve the image model version.');

  let prediction = await replicateFetch('/v1/predictions', token, {
    method: 'POST',
    body: JSON.stringify({
      version,
      input: {
        prompt,
        model: 'dev',
        aspect_ratio: opts.aspectRatio || '1:1',
        num_outputs: 1,
        num_inference_steps: opts.numInferenceSteps ?? 28,
        guidance_scale: 3,
        lora_scale: loraScale,
        output_format: 'webp',
        output_quality: 80,
      },
    }),
  });

  // Poll until finished (~every 1.5s), with a hard deadline under the timeout.
  const deadline = Date.now() + 110000;
  while (prediction.status === 'starting' || prediction.status === 'processing') {
    if (Date.now() > deadline) {
      throw new HttpsError('deadline-exceeded', 'The image took too long.');
    }
    await new Promise((r) => setTimeout(r, 1500));
    prediction = await replicateFetch(`/v1/predictions/${prediction.id}`, token);
  }

  if (prediction.status !== 'succeeded') {
    throw new HttpsError('internal',
      `Image generation ${prediction.status}: ${prediction.error || 'unknown error'}`);
  }

  const out = prediction.output;
  const rawUrl = Array.isArray(out) ? out[0] : out;
  if (!rawUrl) throw new HttpsError('internal', 'No image was returned.');
  return { rawUrl, modelSlug, version, predictionId: prediction.id };
}

exports.illustrateDream = onCall(
  { region: 'us-central1', timeoutSeconds: 120, memory: '512MiB' },
  async (request) => {
    requireOwn(request, 'illustrateDream');
    const uid = request.auth.uid;

    const groupId = String(request.data?.groupId || '');
    const entryId = String(request.data?.entryId || '');
    if (!groupId || !entryId) {
      throw new HttpsError('invalid-argument', 'groupId and entryId are required.');
    }

    // Membership check — only members of the group may illustrate its dreams.
    // It is not what keeps strangers out: anybody can make a group of their own.
    const groupSnap = await db.doc(`groups/${groupId}`).get();
    const memberIds = groupSnap.exists ? (groupSnap.data().memberIds || []) : [];
    if (!memberIds.includes(uid)) {
      throw new HttpsError('permission-denied', 'You are not a member of this group.');
    }

    const entryRef = db.doc(`groups/${groupId}/entries/${entryId}`);
    const entrySnap = await entryRef.get();
    if (!entrySnap.exists) throw new HttpsError('not-found', 'Dream not found.');
    const entry = entrySnap.data();

    const token = await loadReplicateToken();
    if (!token) {
      throw new HttpsError('failed-precondition',
        'Image generation is not configured yet (missing config/replicate).');
    }

    const prompt = buildDreamPrompt(entry);

    const { rawUrl } = await generateReplicateImage(token, prompt);
    const url = await persistImage(rawUrl, `dreams/${groupId}/${entryId}.webp`);

    const illustration = {
      url,
      prompt,
      style: 'Book Illustrations',
      model: REPLICATE_MODEL,
      source: 'replicate',
      createdAt: new Date().toISOString(),
    };
    await entryRef.update({ illustration, updatedAt: FieldValue.serverTimestamp() });

    return { url };
  }
);

// The trained ImageForge styles, by key. Each is a Replicate LoRA owned by
// sageryza with its own trigger word. Used by the test page so we can compare
// styles and find the one that matches the dream-drawing look.
const TEST_STYLES = {
  vict: { model: 'sageryza/victorianstyle', trigger: 'vict' }, // Book Illustrations
  wtr: { model: 'sageryza/watercolordrawings', trigger: 'wtr' }, // Watercolor
  tok: { model: 'sageryza/pwcscans', trigger: 'tok' }, // PWC Scans
  pnt: { model: 'sageryza/paint', trigger: 'pnt' }, // Painterly
  special: { model: 'sageryza/special', trigger: 'special' }, // Sketchy
  gosh: { model: 'sageryza/gosh', trigger: 'gosh' }, // Gouache
};

// Standalone image-generation test. Takes a prompt + style key, runs it through
// the chosen LoRA, and returns the image URL — no dream entry, group, or storage
// involved. Lets us verify the Replicate setup and compare styles independent of
// the dream-journal UI.
exports.generateTestImage = onCall(
  { region: 'us-central1', timeoutSeconds: 120, memory: '512MiB' },
  async (request) => {
    requireOwn(request, 'generateTestImage');
    const raw = String(request.data?.prompt || '').trim();
    if (!raw) throw new HttpsError('invalid-argument', 'Enter a prompt.');

    const token = await loadReplicateToken();
    if (!token) {
      throw new HttpsError('failed-precondition',
        'No Replicate token found in config/* (looking for an r8_… value).');
    }

    const style = TEST_STYLES[String(request.data?.style || 'vict')] || TEST_STYLES.vict;
    const body = raw.slice(0, 1500);
    const prompt = style.trigger ? `${style.trigger}, ${body}` : body;
    const { rawUrl, modelSlug, version, predictionId } =
      await generateReplicateImage(token, prompt, style.model);
    return {
      url: rawUrl,
      prompt,
      model: modelSlug,
      version,
      predictionUrl: `https://replicate.com/p/${predictionId}`,
    };
  }
);

// ===========================================================================
// ImageForge — Test Station backend (shared with the SwiftUI iOS app).
// One prompt, run through any house style. Replicate LoRAs (incl. HOONIE's
// linocut, with its suffix + 40 steps) and OpenAI gpt-image-2 (quality low).
// Mirrors imageforge/server.js so the app and the web app behave identically.
// Result is persisted to Storage so the URL is permanent (and cacheable).
// ===========================================================================
const FORGE_STYLES = {
  gosh:    { provider: 'replicate', model: 'sageryza/gosh',              trigger: 'gosh',    name: 'Gouache' },
  pnt:     { provider: 'replicate', model: 'sageryza/paint',             trigger: 'pnt',     name: 'Painterly' },
  special: { provider: 'replicate', model: 'sageryza/special',           trigger: 'special', name: 'Sketchy' },
  vict:    { provider: 'replicate', model: 'sageryza/victorianstyle',    trigger: 'vict',    name: 'Book Illustrations',
             promptSuffix: 'black and white pen and ink line illustration, fine linework, whimsical mid-century childrens book style, white background' },
  wtr:     { provider: 'replicate', model: 'sageryza/watercolordrawings', trigger: 'wtr',    name: 'Watercolor Drawings' },
  tok:     { provider: 'replicate', model: 'sageryza/pwcscans',          trigger: 'tok',     name: 'PWC Scans' },
  hoonie:  { provider: 'replicate', model: 'sageryza/hoonie',            trigger: 'HOONIE',  name: 'Hoonie Linocut',
             promptSuffix: 'linocut relief print, white background', steps: 40 },
  'gpt-image-2': { provider: 'openai', name: 'ChatGPT (gpt-image-2)', quality: 'low' },
};

// Render one gpt-image-2 image at the given quality; returns a temporary data
// URL source buffer is persisted by the caller. Returns { rawBuffer }.
async function generateOpenAIImage(key, prompt, quality = 'low', size = '1024x1024') {
  const res = await fetch('https://api.openai.com/v1/images/generations', {
    method: 'POST',
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'gpt-image-2', prompt, n: 1, size, quality, output_format: 'webp' }),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    if (res.status === 429) {
      throw new HttpsError('resource-exhausted', 'OpenAI rate limit. Wait ~30–60s and try again.');
    }
    throw new HttpsError('internal', `OpenAI ${res.status}: ${text.slice(0, 400)}`);
  }
  const json = await res.json();
  const b64 = json?.data?.[0]?.b64_json;
  if (!b64) throw new HttpsError('internal', 'No image returned from gpt-image-2.');
  return Buffer.from(b64, 'base64');
}

// Coloring Page — a printable black-and-white line-art page from a prompt.
// Clean bold outlines, no shading or fill, large simple shapes, portrait page.
// quality defaults to "medium".
async function renderColoringPage(rawPrompt, qualityIn) {
  const raw = String(rawPrompt || '').trim();
  if (!raw) throw new HttpsError('invalid-argument', 'Describe the coloring page you want.');
  let quality = String(qualityIn || 'medium');
  if (!STICKER_QUALITIES.has(quality)) quality = 'medium';
  const key = await loadOpenAIKey();
  if (!key) {
    throw new HttpsError('failed-precondition',
      'No OpenAI key found in config/* (looking for an sk-… value, not sk-ant).');
  }
  const body = raw.slice(0, 1000);
  const prompt =
    'A black-and-white coloring book page. Clean bold black outlines on a pure '
    + 'white background, even line weight, NO shading, NO grey, NO color, NO solid '
    + 'fills — just crisp outlines to color in. Large, simple, friendly shapes with '
    + 'clear separated regions, suitable for a child to color. Fill the page as a '
    + 'single charming scene. No text, words, letters or watermarks. The scene: '
    + body;
  const buffer = await generateOpenAIImage(key, prompt, quality, '1024x1536');
  const stamp = `${Date.now()}-${crypto.randomUUID().slice(0, 8)}`;
  const url = await persistBuffer(buffer, `forge-coloring/${stamp}.webp`);
  return { url, quality, prompt: body };
}

// Dream — illustrate a dream in a fixed moody diary-comic style (mirrors the
// "Talking to Myself" zine look). The dream text becomes the scene; the image
// itself carries NO text (the app shows the words as a caption).
async function renderDream(rawPrompt, qualityIn) {
  const raw = String(rawPrompt || '').trim();
  if (!raw) throw new HttpsError('invalid-argument', 'Write down your dream first.');
  let quality = String(qualityIn || 'medium');
  if (!STICKER_QUALITIES.has(quality)) quality = 'medium';
  const key = await loadOpenAIKey();
  if (!key) {
    throw new HttpsError('failed-precondition',
      'No OpenAI key found in config/* (looking for an sk-… value, not sk-ant).');
  }
  const body = raw.slice(0, 1200);
  const prompt =
    'Detailed pen-and-ink illustration with dense cross-hatching and fine line '
    + 'work, softened by muted watercolor washes in a limited, dusty palette '
    + '(sepia, faded indigo, ochre, sage, dusty rose). Aged cream paper texture. '
    + 'A single framed panel with a hand-drawn border. Melancholic, surreal, '
    + 'intimate diary mood, like an outsider-art comic. Simple composition, one '
    + 'or two subjects. Absolutely no text, no words, no letters, no captions '
    + 'anywhere in the image. The dream: ' + body;
  const buffer = await generateOpenAIImage(key, prompt, quality, '1024x1024');
  const stamp = `${Date.now()}-${crypto.randomUUID().slice(0, 8)}`;
  const url = await persistBuffer(buffer, `forge-dreams/${stamp}.webp`);
  return { url, quality, prompt: body };
}

// Storybook page — one picture-book page: an illustrated scene with the page's
// caption set cleanly along the bottom (like a real children's book). The model
// draws NO text; we composite the caption ourselves (sharp) so it's always
// legible and correctly spelled. Pages flip in the app to build a whole book.
async function captionStorybookPage(imgBuffer, text, W = 1024, H = 1536) {
  const words = String(text).trim().split(/\s+/).filter(Boolean);
  const lines = [];
  let cur = '';
  for (const w of words) {
    if ((cur + ' ' + w).trim().length > 30) { if (cur) lines.push(cur.trim()); cur = w; }
    else cur = (cur + ' ' + w).trim();
  }
  if (cur) lines.push(cur.trim());
  const fontSize = 46, lineH = Math.round(fontSize * 1.32), padY = 50;
  const bandH = Math.max(160, lines.length * lineH + padY * 2);
  const top = H - bandH;
  const tspans = lines.map((l, i) =>
    `<tspan x="${W / 2}" y="${top + padY + fontSize + i * lineH}">${escapeXml(l)}</tspan>`).join('');
  const svg = `<svg width="${W}" height="${H}" xmlns="http://www.w3.org/2000/svg">`
    + `<rect x="0" y="${top}" width="${W}" height="${bandH}" fill="#fffdf6"/>`
    + `<rect x="0" y="${top}" width="${W}" height="3" fill="#e7e0cf"/>`
    + `<text font-family="Georgia, 'Times New Roman', serif" font-size="${fontSize}" fill="#2c2622" `
    + `text-anchor="middle" font-style="italic">${tspans}</text></svg>`;
  return sharp(imgBuffer).resize(W, H, { fit: 'cover' })
    .composite([{ input: Buffer.from(svg), top: 0, left: 0 }])
    .webp().toBuffer();
}

// Storybook page sizes per aspect: OpenAI size, Replicate aspect_ratio, and
// the caption-composite canvas.
const STORYBOOK_ASPECTS = {
  portrait:  { size: '1024x1536', ar: '2:3', W: 1024, H: 1536 },
  square:    { size: '1024x1024', ar: '1:1', W: 1024, H: 1024 },
  landscape: { size: '1536x1024', ar: '3:2', W: 1536, H: 1024 },
};

async function renderStorybookPage(rawPrompt, captionText, qualityIn, styleIdIn, aspectIn) {
  const raw = String(rawPrompt || '').trim();
  if (!raw) throw new HttpsError('invalid-argument', 'Describe the picture for this page.');
  let quality = String(qualityIn || 'medium');
  if (!STICKER_QUALITIES.has(quality)) quality = 'medium';
  const aspectKey = STORYBOOK_ASPECTS[String(aspectIn || '')] ? String(aspectIn) : 'portrait';
  const aspect = STORYBOOK_ASPECTS[aspectKey];
  const body = raw.slice(0, 1000);

  // Style: a house LoRA by default (Watercolor Drawings), or the ChatGPT
  // whimsical-storybook look when styleId is 'gpt-image-2'.
  const styleId = String(styleIdIn || 'wtr');
  const style = FORGE_STYLES[styleId];

  let buffer;
  if (style && style.provider === 'replicate') {
    const token = await loadReplicateToken();
    if (!token) throw new HttpsError('failed-precondition', 'No Replicate token found in config/*.');
    const prompt = `${style.trigger}, a children's picture-book page illustration: ${body}. `
      + 'Full-bleed scene, the lower portion of the image calmer and less busy. '
      + 'No text, words or lettering anywhere in the image'
      + (style.promptSuffix ? `, ${style.promptSuffix}` : '');
    const { rawUrl } = await generateReplicateImage(token, prompt, style.model, 1,
      { numInferenceSteps: style.steps, aspectRatio: aspect.ar });
    const resp = await fetch(rawUrl);
    if (!resp.ok) throw new HttpsError('internal', 'Could not download the rendered page.');
    buffer = Buffer.from(await resp.arrayBuffer());
  } else {
    const key = await loadOpenAIKey();
    if (!key) {
      throw new HttpsError('failed-precondition',
        'No OpenAI key found in config/* (looking for an sk-… value, not sk-ant).');
    }
    const prompt =
      'A warm, whimsical children\'s picture-book illustration. Soft hand-painted '
      + 'storybook style, cozy inviting palette, expressive friendly characters, a '
      + 'full-bleed scene that fills the frame. Keep the lower portion of the image '
      + 'calmer and less busy (room for a caption). Absolutely no text, words, '
      + 'letters, captions or watermarks anywhere in the image. The scene: ' + body;
    buffer = await generateOpenAIImage(key, prompt, quality, aspect.size);
  }

  const caption = String(captionText || '').trim();
  const finalBuffer = caption
    ? await captionStorybookPage(buffer, caption, aspect.W, aspect.H)
    : buffer;
  const stamp = `${Date.now()}-${crypto.randomUUID().slice(0, 8)}`;
  const url = await persistBuffer(finalBuffer, `forge-storybook/${stamp}.webp`);
  return { url, quality, prompt: body, caption, style: styleId, aspect: aspectKey };
}

// Greeting Card — a card-front illustration with the greeting set as a clean
// display headline along the bottom (composited by us so it's always legible
// and correctly spelled). Portrait, like a folded card front.
async function headlineGreetingCard(imgBuffer, text) {
  const W = 1024, H = 1536;
  const words = String(text).trim().split(/\s+/).filter(Boolean);
  const lines = [];
  let cur = '';
  for (const w of words) {
    if ((cur + ' ' + w).trim().length > 18) { if (cur) lines.push(cur.trim()); cur = w; }
    else cur = (cur + ' ' + w).trim();
  }
  if (cur) lines.push(cur.trim());
  const fontSize = 70, lineH = Math.round(fontSize * 1.22), padY = 56;
  const bandH = Math.max(190, lines.length * lineH + padY * 2);
  const top = H - bandH;
  const tspans = lines.map((l, i) =>
    `<tspan x="${W / 2}" y="${top + padY + fontSize + i * lineH}">${escapeXml(l)}</tspan>`).join('');
  const svg = `<svg width="${W}" height="${H}" xmlns="http://www.w3.org/2000/svg">`
    + `<rect x="0" y="${top}" width="${W}" height="${bandH}" fill="#fffaf0" fill-opacity="0.94"/>`
    + `<rect x="0" y="${top}" width="${W}" height="3" fill="#e3d9c2"/>`
    + `<text font-family="Georgia, 'Times New Roman', serif" font-size="${fontSize}" fill="#3a2f2a" `
    + `text-anchor="middle" font-weight="600">${tspans}</text></svg>`;
  return sharp(imgBuffer).resize(W, H, { fit: 'cover' })
    .composite([{ input: Buffer.from(svg), top: 0, left: 0 }])
    .webp().toBuffer();
}

async function renderGreetingCard(rawPrompt, messageText, qualityIn) {
  const raw = String(rawPrompt || '').trim();
  if (!raw) throw new HttpsError('invalid-argument', 'Describe the card you want.');
  let quality = String(qualityIn || 'medium');
  if (!STICKER_QUALITIES.has(quality)) quality = 'medium';
  const key = await loadOpenAIKey();
  if (!key) {
    throw new HttpsError('failed-precondition',
      'No OpenAI key found in config/* (looking for an sk-… value, not sk-ant).');
  }
  const body = raw.slice(0, 1000);
  const prompt =
    'A beautiful greeting-card front illustration. Charming, celebratory and '
    + 'tasteful, with a cohesive palette and clear focal subject. Leave calmer '
    + 'negative space along the bottom of the image for a short greeting. '
    + 'Absolutely no text, words, letters or watermarks anywhere in the image. '
    + 'The card: ' + body;
  const buffer = await generateOpenAIImage(key, prompt, quality, '1024x1536');
  const message = String(messageText || '').trim();
  const finalBuffer = message ? await headlineGreetingCard(buffer, message) : buffer;
  const stamp = `${Date.now()}-${crypto.randomUUID().slice(0, 8)}`;
  const url = await persistBuffer(finalBuffer, `forge-cards/${stamp}.webp`);
  return { url, quality, prompt: body, message };
}

// ===========================================================================
// Instagram post — a polished square (1:1) image from a prompt, optionally with
// product reference images and optional caption text rendered cleanly ONTO the
// image (for meme-style posts). The text is composited by us (sharp) rather than
// drawn by the model, so it's always legible and correctly spelled.
// ===========================================================================
function escapeXml(s) {
  return String(s).replace(/[&<>"']/g, (c) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' }[c]));
}

async function overlayCaption(imgBuffer, text) {
  const W = 1080, H = 1350;
  const words = String(text).trim().split(/\s+/);
  const lines = [];
  let cur = '';
  for (const w of words) {
    if ((cur + ' ' + w).trim().length > 24) { if (cur) lines.push(cur.trim()); cur = w; }
    else cur = (cur + ' ' + w).trim();
  }
  if (cur) lines.push(cur.trim());
  const fontSize = 56, lineH = Math.round(fontSize * 1.25), pad = 50;
  const blockH = lines.length * lineH + pad * 2;
  const top = H - blockH;
  const tspans = lines.map((l, i) =>
    `<tspan x="${W / 2}" y="${top + pad + fontSize + i * lineH}">${escapeXml(l)}</tspan>`).join('');
  const svg = `<svg width="${W}" height="${H}" xmlns="http://www.w3.org/2000/svg">`
    + `<rect x="0" y="${top}" width="${W}" height="${blockH}" fill="#000" fill-opacity="0.42"/>`
    + `<text font-family="Georgia, 'Times New Roman', serif" font-size="${fontSize}" fill="#ffffff" `
    + `text-anchor="middle" font-weight="600">${tspans}</text></svg>`;
  return sharp(imgBuffer).resize(W, H, { fit: 'cover' })
    .composite([{ input: Buffer.from(svg), top: 0, left: 0 }])
    .webp().toBuffer();
}

// Instagram feed posts upload at 4:5 (1080x1350) and the profile grid crops to
// ~3:4, so we generate tall then center-crop to 4:5 — keeping the subject centered
// (center-safe) so nothing important is lost in the grid thumbnail.
async function cropTo45(buffer) {
  const meta = await sharp(buffer).metadata();
  const w = meta.width || 1024, h = meta.height || 1536;
  let cw = w, ch = Math.round(w * 1.25); // 4:5 -> height = width * 5/4
  if (ch > h) { ch = h; cw = Math.round(h * 0.8); }
  const left = Math.round((w - cw) / 2), top = Math.round((h - ch) / 2);
  return sharp(buffer).extract({ left, top, width: cw, height: ch })
    .resize(1080, 1350, { fit: 'fill' }).webp().toBuffer();
}

// Aesthetic presets — a brand picks its lane once; each is a baked prompt wrapper.
const IG_AESTHETICS = {
  dark: 'An atmospheric, witchy Instagram photo with a moody, mystical feel. '
    + 'Soft dramatic lighting — candlelight or moonlight — with a rich dark-romantic '
    + 'palette of deep indigo, amethyst, dusty rose and antique gold, elegant '
    + 'film-like texture and a subtle grain. Mysterious and tactile rather than '
    + 'bright or generic, while keeping the subject clearly visible. ',
  celestial: 'A dreamy, celestial Instagram photo with a soft cosmic mood — moons, '
    + 'stars and night-sky tones. Gentle gradients of midnight blue, lavender and '
    + 'silver with a faint ethereal glow and fine grain. Serene and otherworldly, '
    + 'while keeping the subject clearly visible. ',
  earthy: 'An earthy, herbal-witch Instagram photo with a natural-daylight, '
    + 'cottagecore-apothecary mood. Warm woods, dried botanicals, linen and stone in '
    + 'a muted palette of sage, ochre, terracotta and cream. Tactile and grounded, '
    + 'while keeping the subject clearly visible. ',
};

async function renderIgPost(rawPrompt, refsData, captionText, qualityIn, aestheticIn) {
  const raw = String(rawPrompt || '').trim();
  if (!raw) throw new HttpsError('invalid-argument', 'Describe the post first.');
  let quality = String(qualityIn || 'medium');
  if (!STICKER_QUALITIES.has(quality)) quality = 'medium';
  const aesthetic = IG_AESTHETICS[String(aestheticIn)] ? String(aestheticIn) : 'dark';
  const key = await loadOpenAIKey();
  if (!key) {
    throw new HttpsError('failed-precondition',
      'No OpenAI key found in config/* (looking for an sk-… value, not sk-ant).');
  }
  const body = raw.slice(0, 1000);
  const refs = (Array.isArray(refsData) ? refsData : []).slice(0, 4).map((s) => {
    const str = String(s || '');
    const m = /^data:([^;]+);base64,(.*)$/.exec(str);
    const b64 = m ? m[2] : str;
    const mime = m ? m[1] : 'image/png';
    try { return { buffer: Buffer.from(b64, 'base64'), mime }; } catch { return null; }
  }).filter(Boolean);

  const prompt = IG_AESTHETICS[aesthetic] + body
    + (refs.length ? ' Use the attached image(s) as the product/subject reference — keep the product faithful.' : '')
    + ' No text or watermarks in the image.';

  let buffer;
  if (refs.length) {
    const form = new FormData();
    form.append('model', 'gpt-image-2');
    form.append('prompt', prompt);
    form.append('size', '1024x1536');
    form.append('quality', quality);
    form.append('output_format', 'webp');
    refs.forEach((r, i) => form.append('image[]', new Blob([r.buffer], { type: r.mime }), `ref${i + 1}.png`));
    const res = await fetch('https://api.openai.com/v1/images/edits', {
      method: 'POST', headers: { Authorization: `Bearer ${key}` }, body: form,
    });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      if (res.status === 429) throw new HttpsError('resource-exhausted', 'OpenAI rate limit. Wait ~30–60s and try again.');
      throw new HttpsError('internal', `OpenAI ${res.status}: ${text.slice(0, 400)}`);
    }
    const b64 = (await res.json())?.data?.[0]?.b64_json;
    if (!b64) throw new HttpsError('internal', 'No image returned from gpt-image-2.');
    buffer = Buffer.from(b64, 'base64');
  } else {
    buffer = await generateOpenAIImage(key, prompt, quality, '1024x1536');
  }

  buffer = await cropTo45(buffer); // 4:5, center-safe for the grid crop
  const caption = String(captionText || '').trim();
  if (caption) buffer = await overlayCaption(buffer, caption);

  const stamp = `${Date.now()}-${crypto.randomUUID().slice(0, 8)}`;
  const url = await persistBuffer(buffer, `forge-instagram/${stamp}.webp`);
  return { url, quality, prompt: body, aesthetic };
}

// Caption + hashtag helper — an on-brand caption and hashtag set for a post
// subject, in the witchy-but-authoritative voice. Text only (no image).
async function generateIgCaption(subject) {
  const subj = String(subject || '').trim();
  if (!subj) throw new HttpsError('invalid-argument', 'Describe the post to caption.');
  const key = await loadOpenAIKey();
  if (!key) throw new HttpsError('failed-precondition', 'No OpenAI key found in config/*.');
  const sys = 'You write Instagram captions for a witchy, metaphysical apothecary '
    + 'brand (crystals, herbs, ritual goods, candles). Voice: whimsical yet '
    + 'authoritative, a little mystical and lyrical, warm, never cheesy or salesy. '
    + 'Return strict JSON: {"caption": string (1-3 short sentences, optionally one '
    + 'tasteful emoji), "hashtags": string[] (10-14 lowercase tags WITHOUT the # sign, '
    + 'mixing broad tags like witchesofinstagram with niche ones relevant to the subject)}.';
  const res = await fetch('https://api.openai.com/v1/chat/completions', {
    method: 'POST',
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: 'gpt-4o-mini',
      messages: [{ role: 'system', content: sys }, { role: 'user', content: `Post subject: ${subj}` }],
      response_format: { type: 'json_object' },
      temperature: 0.8,
    }),
  });
  if (!res.ok) {
    const t = await res.text().catch(() => '');
    if (res.status === 429) throw new HttpsError('resource-exhausted', 'OpenAI rate limit. Wait and retry.');
    throw new HttpsError('internal', `OpenAI ${res.status}: ${t.slice(0, 300)}`);
  }
  let parsed = {};
  try { parsed = JSON.parse((await res.json())?.choices?.[0]?.message?.content || '{}'); } catch { parsed = {}; }
  const caption = String(parsed.caption || '').trim();
  const hashtags = (Array.isArray(parsed.hashtags) ? parsed.hashtags : [])
    .map((h) => String(h).replace(/^#/, '').trim()).filter(Boolean).slice(0, 14);
  return { caption, hashtags };
}

// ===========================================================================
// Carousel — a short educational multi-slide post (the highest-engagement IG
// format). An LLM plans a cover title + 4 content slides; each slide is an
// aesthetic 4:5 image with its text composited on a legibility scrim.
// ===========================================================================
function wrapLines(text, maxChars) {
  const words = String(text).trim().split(/\s+/).filter(Boolean);
  const lines = [];
  let cur = '';
  for (const w of words) {
    if ((cur + ' ' + w).trim().length > maxChars) { if (cur) lines.push(cur.trim()); cur = w; }
    else cur = (cur + ' ' + w).trim();
  }
  if (cur) lines.push(cur.trim());
  return lines;
}

const AESTHETIC_BG = { dark: '#2a2230', celestial: '#1c1b3a', earthy: '#3a3326' };

async function solidBg(aesthetic) {
  const c = AESTHETIC_BG[aesthetic] || '#2a2230';
  return sharp({ create: { width: 1080, height: 1350, channels: 3, background: c } }).webp().toBuffer();
}

async function composeSlide(buffer, heading, body, isTitle) {
  const W = 1080, H = 1350;
  const scrim = '<linearGradient id="g" x1="0" y1="0" x2="0" y2="1">'
    + '<stop offset="0" stop-color="#000" stop-opacity="0.18"/>'
    + '<stop offset="0.55" stop-color="#000" stop-opacity="0.38"/>'
    + '<stop offset="1" stop-color="#000" stop-opacity="0.80"/></linearGradient>';
  let textSvg = '';
  if (isTitle) {
    const hLines = wrapLines(heading, 16);
    const hSize = 92, hLineH = Math.round(hSize * 1.12);
    const startY = H / 2 - (hLines.length * hLineH) / 2 + hSize;
    const t = hLines.map((l, i) => `<tspan x="${W / 2}" y="${startY + i * hLineH}">${escapeXml(l)}</tspan>`).join('');
    textSvg = `<text font-family="Georgia, 'Times New Roman', serif" font-size="${hSize}" fill="#ffffff" text-anchor="middle" font-weight="700">${t}</text>`;
  } else {
    const hLines = wrapLines(heading, 18);
    const bLines = wrapLines(body, 34);
    const hSize = 64, hLineH = Math.round(hSize * 1.12);
    const bSize = 38, bLineH = Math.round(bSize * 1.32);
    const bottomPad = 130;
    const bStartY = H - bottomPad - (bLines.length * bLineH) + bSize;
    const hStartY = H - bottomPad - (bLines.length * bLineH) - 30 - (hLines.length * hLineH) + hSize;
    const hT = hLines.map((l, i) => `<tspan x="80" y="${hStartY + i * hLineH}">${escapeXml(l)}</tspan>`).join('');
    const bT = bLines.map((l, i) => `<tspan x="80" y="${bStartY + i * bLineH}">${escapeXml(l)}</tspan>`).join('');
    textSvg = `<text font-family="Georgia, serif" font-size="${hSize}" fill="#ffffff" text-anchor="start" font-weight="700">${hT}</text>`
      + `<text font-family="Georgia, serif" font-size="${bSize}" fill="#f1ede7" text-anchor="start">${bT}</text>`;
  }
  const svg = `<svg width="${W}" height="${H}" xmlns="http://www.w3.org/2000/svg"><defs>${scrim}</defs>`
    + `<rect x="0" y="0" width="${W}" height="${H}" fill="url(#g)"/>${textSvg}</svg>`;
  return sharp(buffer).resize(W, H, { fit: 'cover' })
    .composite([{ input: Buffer.from(svg), top: 0, left: 0 }]).webp().toBuffer();
}

async function renderCarousel(topic, aestheticIn, qualityIn) {
  const t = String(topic || '').trim();
  if (!t) throw new HttpsError('invalid-argument', 'Give the carousel a topic.');
  const aesthetic = IG_AESTHETICS[String(aestheticIn)] ? String(aestheticIn) : 'dark';
  let quality = String(qualityIn || 'low');
  if (!STICKER_QUALITIES.has(quality)) quality = 'low';
  const key = await loadOpenAIKey();
  if (!key) throw new HttpsError('failed-precondition', 'No OpenAI key found in config/*.');

  // 1) Plan the carousel content.
  const sys = 'You design short educational Instagram carousels for a witchy, '
    + 'metaphysical apothecary brand (crystals, herbs, ritual goods). Return strict '
    + 'JSON: {"title": string (punchy cover title, <=6 words), "slides": '
    + '[{"heading": string (<=5 words), "body": string (one short sentence), '
    + '"imagePrompt": string (a vivid visual scene illustrating this slide, no text)}] '
    + '(exactly 4 slides), "caption": string (1-2 sentences), "hashtags": string[] '
    + '(10-12 lowercase tags, no # sign)}.';
  const res = await fetch('https://api.openai.com/v1/chat/completions', {
    method: 'POST',
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: 'gpt-4o-mini',
      messages: [{ role: 'system', content: sys }, { role: 'user', content: `Carousel topic: ${t}` }],
      response_format: { type: 'json_object' }, temperature: 0.8,
    }),
  });
  if (!res.ok) {
    const x = await res.text().catch(() => '');
    throw new HttpsError('internal', `OpenAI ${res.status}: ${x.slice(0, 200)}`);
  }
  let plan = {};
  try { plan = JSON.parse((await res.json())?.choices?.[0]?.message?.content || '{}'); } catch { plan = {}; }
  const title = String(plan.title || t).slice(0, 80);
  const slides = (Array.isArray(plan.slides) ? plan.slides : []).slice(0, 4);
  if (!slides.length) throw new HttpsError('internal', 'Could not plan the carousel.');

  // 2) Generate all slides in parallel (cover + content); fall back to a solid
  // aesthetic background if any single image generation fails.
  const genSlide = async (imgPrompt, heading, body, isTitle) => {
    let bg;
    try {
      const raw = await generateOpenAIImage(key, IG_AESTHETICS[aesthetic] + imgPrompt + ' No text or watermarks in the image.', quality, '1024x1536');
      bg = await cropTo45(raw);
    } catch (e) {
      bg = await solidBg(aesthetic);
    }
    return composeSlide(bg, heading, body, isTitle);
  };
  const jobs = [genSlide(t, title, '', true)];
  for (const s of slides) {
    jobs.push(genSlide(String(s.imagePrompt || s.heading || t), String(s.heading || ''), String(s.body || ''), false));
  }
  const buffers = await Promise.all(jobs);

  // 3) Persist each slide.
  const urls = [];
  for (const buf of buffers) {
    const stamp = `${Date.now()}-${crypto.randomUUID().slice(0, 8)}`;
    urls.push(await persistBuffer(buf, `forge-instagram/carousel-${stamp}.webp`));
  }
  const hashtags = (Array.isArray(plan.hashtags) ? plan.hashtags : [])
    .map((h) => String(h).replace(/^#/, '').trim()).filter(Boolean).slice(0, 12);
  return { slides: urls, url: urls[0], title, caption: String(plan.caption || ''), hashtags };
}

// Publish a set of images as a single Instagram carousel: create a carousel-item
// child container per image, then a CAROUSEL parent, wait, and publish.
async function publishCarouselToInstagram(imageUrls, caption) {
  const urls = (Array.isArray(imageUrls) ? imageUrls : []).filter(Boolean).slice(0, 10);
  if (urls.length < 2) throw new HttpsError('invalid-argument', 'A carousel needs at least 2 images.');
  const snap = await db.doc('config/instagram').get();
  const cfg = snap.exists ? snap.data() : null;
  const token = cfg?.accessToken, igUser = cfg?.igUserId;
  if (!token || !igUser) {
    throw new HttpsError('failed-precondition', 'Instagram posting isn’t set up yet.');
  }
  const base = 'https://graph.facebook.com/v21.0';
  const childIds = [];
  for (const u of urls) {
    const p = new URLSearchParams({ image_url: u, is_carousel_item: 'true', access_token: token });
    const r = await fetch(`${base}/${igUser}/media`, { method: 'POST', body: p });
    const j = await r.json();
    if (!r.ok || !j.id) throw new HttpsError('internal', `Carousel item failed: ${JSON.stringify(j.error || j).slice(0, 200)}`);
    childIds.push(j.id);
  }
  const cp = new URLSearchParams({ media_type: 'CAROUSEL', children: childIds.join(','), access_token: token });
  if (caption) cp.set('caption', caption);
  let r = await fetch(`${base}/${igUser}/media`, { method: 'POST', body: cp });
  let j = await r.json();
  if (!r.ok || !j.id) throw new HttpsError('internal', `Carousel create failed: ${JSON.stringify(j.error || j).slice(0, 200)}`);
  const creationId = j.id;
  for (let i = 0; i < 15; i++) {
    const s = await fetch(`${base}/${creationId}?fields=status_code&access_token=${encodeURIComponent(token)}`);
    const sj = await s.json();
    if (sj.status_code === 'FINISHED') break;
    if (sj.status_code === 'ERROR') throw new HttpsError('internal', 'Instagram could not process the carousel.');
    await new Promise((x) => setTimeout(x, 2000));
  }
  r = await fetch(`${base}/${igUser}/media_publish`, {
    method: 'POST', body: new URLSearchParams({ creation_id: creationId, access_token: token }),
  });
  j = await r.json();
  if (!r.ok || !j.id) throw new HttpsError('internal', `Carousel publish failed: ${JSON.stringify(j.error || j).slice(0, 200)}`);
  return { id: j.id, posted: true, carousel: true };
}

// ===========================================================================
// Reel — turn an aesthetic still into a short cinematic vertical (9:16) clip
// with a slow Ken-Burns zoom (ffmpeg), then publish as an Instagram Reel. The
// ffmpeg-static binary is copied to /tmp once per instance (node_modules is
// read-only at runtime) and reused.
// ===========================================================================
let FFMPEG_BIN = null;
async function ensureFfmpeg() {
  if (FFMPEG_BIN) return FFMPEG_BIN;
  const src = require('ffmpeg-static');
  const dst = path.join('/tmp', 'ffmpeg-bin');
  try {
    await fs.promises.access(dst, fs.constants.X_OK);
    FFMPEG_BIN = dst;
    return dst;
  } catch { /* not copied yet */ }
  await fs.promises.copyFile(src, dst);
  await fs.promises.chmod(dst, 0o755);
  FFMPEG_BIN = dst;
  return dst;
}

async function kenBurnsMp4(stillBuffer) {
  const ff = await ensureFfmpeg();
  const id = crypto.randomUUID().slice(0, 8);
  const inP = path.join('/tmp', `reel-in-${id}.png`);
  const outP = path.join('/tmp', `reel-out-${id}.mp4`);
  await fs.promises.writeFile(inP, stillBuffer);
  // Pre-upscale then zoompan for a smooth slow zoom; silent stereo AAC track so
  // the Reel always has an audio stream (some IG validation expects one).
  const vf = "scale=2160:3840,zoompan=z='min(zoom+0.0009,1.18)':d=180:"
    + "x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':s=1080x1920:fps=30,format=yuv420p";
  try {
    await execFileP(ff, [
      '-y', '-loop', '1', '-i', inP,
      '-f', 'lavfi', '-i', 'anullsrc=channel_layout=stereo:sample_rate=44100',
      '-vf', vf, '-t', '6', '-r', '30',
      '-c:v', 'libx264', '-preset', 'veryfast', '-profile:v', 'high',
      '-c:a', 'aac', '-b:a', '96k', '-shortest', '-movflags', '+faststart', outP,
    ], { maxBuffer: 1024 * 1024 * 64, timeout: 100000 });
    const mp4 = await fs.promises.readFile(outP);
    return mp4;
  } finally {
    fs.promises.unlink(inP).catch(() => {});
    fs.promises.unlink(outP).catch(() => {});
  }
}

async function renderReel(rawPrompt, aestheticIn, qualityIn) {
  const raw = String(rawPrompt || '').trim();
  if (!raw) throw new HttpsError('invalid-argument', 'Describe the reel first.');
  const aesthetic = IG_AESTHETICS[String(aestheticIn)] ? String(aestheticIn) : 'dark';
  let quality = String(qualityIn || 'medium');
  if (!STICKER_QUALITIES.has(quality)) quality = 'medium';
  const key = await loadOpenAIKey();
  if (!key) throw new HttpsError('failed-precondition', 'No OpenAI key found in config/*.');
  const prompt = IG_AESTHETICS[aesthetic] + raw.slice(0, 1000)
    + ' Vertical composition. No text or watermarks in the image.';
  const imgBuf = await generateOpenAIImage(key, prompt, quality, '1024x1536');
  const still = await sharp(imgBuf).resize(1080, 1920, { fit: 'cover' }).png().toBuffer();
  const mp4 = await kenBurnsMp4(still);
  const stamp = `${Date.now()}-${crypto.randomUUID().slice(0, 8)}`;
  const videoUrl = await persistBuffer(mp4, `forge-instagram/reel-${stamp}.mp4`, 'video/mp4');
  const posterUrl = await persistBuffer(await sharp(still).webp().toBuffer(), `forge-instagram/reel-${stamp}.webp`);
  return { videoUrl, url: posterUrl, prompt: raw.slice(0, 1000), aesthetic };
}

// Publish a video URL as an Instagram Reel (videos take longer to process, so
// poll a bit more patiently than the photo path).
//
// A CONTAINER STILL PROCESSING IS NEVER THROWN AWAY (2026-10-09). The app's
// Upload button sends her own clips, up to 15 minutes long, and Instagram can
// take minutes over one; a fresh container per try starts from zero every
// time. So when `waitMs` runs out this answers { processing, creationId }, and
// a caller passes that `creationId` back to look at the same container again.
async function publishReelToInstagram(videoUrl, caption, { creationId: resume = null, waitMs = 100000, trial = null } = {}) {
  if (!videoUrl && !resume) throw new HttpsError('invalid-argument', 'No video to post.');
  const strategy = igTrialStrategy(trial);
  const snap = await db.doc('config/instagram').get();
  const cfg = snap.exists ? snap.data() : null;
  const token = cfg?.accessToken, igUser = cfg?.igUserId;
  if (!token || !igUser) {
    throw new HttpsError('failed-precondition', 'Instagram posting isn’t set up yet.');
  }
  const base = 'https://graph.facebook.com/v21.0';
  let r, j;
  let creationId = resume;
  if (!creationId) {
    const p = new URLSearchParams({ media_type: 'REELS', video_url: videoUrl, access_token: token });
    if (caption) p.set('caption', caption);
    if (strategy) p.set('trial_params', JSON.stringify({ graduation_strategy: strategy }));
    r = await fetch(`${base}/${igUser}/media`, { method: 'POST', body: p });
    j = await r.json();
    if (!r.ok || !j.id) throw new HttpsError('internal', `Reel create failed: ${JSON.stringify(j.error || j).slice(0, 200)}`);
    creationId = j.id;
  }
  const until = Date.now() + waitMs;
  let finished = false;
  for (;;) {
    const s = await fetch(`${base}/${creationId}?fields=status_code&access_token=${encodeURIComponent(token)}`);
    const sj = await s.json();
    if (sj.status_code === 'FINISHED') { finished = true; break; }
    // A refused look (a bad token, a gone container) is an answer, not a wait.
    if (sj.error) throw new HttpsError('internal', `Reel status failed: ${JSON.stringify(sj.error).slice(0, 200)}`);
    // Published already: an earlier look published it and lost the answer.
    if (sj.status_code === 'PUBLISHED') return { posted: true, reel: true };
    if (sj.status_code === 'ERROR' || sj.status_code === 'EXPIRED') {
      throw new HttpsError('internal', 'Instagram could not process the reel.');
    }
    if (Date.now() + 2500 > until) break;
    await new Promise((x) => setTimeout(x, 2500));
  }
  if (!finished) return { processing: true, creationId };
  r = await fetch(`${base}/${igUser}/media_publish`, {
    method: 'POST', body: new URLSearchParams({ creation_id: creationId, access_token: token }),
  });
  j = await r.json();
  if (!r.ok || !j.id) throw new HttpsError('internal', `Reel publish failed: ${JSON.stringify(j.error || j).slice(0, 200)}`);
  return { id: j.id, posted: true, reel: true };
}

// TRIAL REELS (2026-10-15, Sophie: "Can you do both?" — the app's Trial
// switch, and a chat posting one for her). Meta's create-media call takes
// `trial_params` {graduation_strategy} on a REELS container (changelog
// 2025-12-03, "Applies to all versions"): MANUAL = she shares it with her
// followers herself in the Instagram app; SS_PERFORMANCE = Instagram shares it
// with them if it performs well. Our words are 'manual' and 'auto'. An unknown
// word is REFUSED, never dropped: a trial that quietly posted as an ordinary
// reel would reach every follower.
function igTrialStrategy(v) {
  if (v == null || v === '' || v === false || v === 'off') return null;
  const s = String(v).toLowerCase();
  if (s === 'manual') return 'MANUAL';
  if (s === 'auto' || s === 'ss_performance') return 'SS_PERFORMANCE';
  throw new HttpsError('invalid-argument', `Unknown trial setting: ${String(v).slice(0, 40)}`);
}

// ===========================================================================
// Scheduling — save a finished post + a time to `scheduledPosts`; a cron
// (publishDuePosts) publishes it when due. Works for feed, story, carousel,
// and reel. The doc is deleted once processed so the collection stays small and
// the cron query needs only a single-field (postAt) index.
// ===========================================================================
async function scheduleInstagramPost(uid, data) {
  const type = String(data?.type || 'feed');
  const postAt = Number(data?.postAt || 0);
  if (!postAt || postAt < Date.now()) {
    throw new HttpsError('invalid-argument', 'Pick a time in the future.');
  }
  const trial = igTrialStrategy(data?.trial);
  if (trial && type !== 'reel') throw new HttpsError('invalid-argument', 'Only a reel can be a trial.');
  const doc = {
    uid: uid || null,
    type,                                   // feed | story | carousel | reel
    status: 'pending',
    postAt,                                 // ms since epoch
    caption: String(data?.caption || ''),
    imageUrl: data?.imageUrl ? String(data.imageUrl) : null,
    imageUrls: Array.isArray(data?.imageUrls) ? data.imageUrls.map(String) : null,
    videoUrl: data?.videoUrl ? String(data.videoUrl) : null,
    trial,                                  // MANUAL | SS_PERFORMANCE | null (reels only)
    createdAt: FieldValue.serverTimestamp(),
  };
  const ref = await db.collection('scheduledPosts').add(doc);
  return { id: ref.id, scheduled: true, postAt };
}

exports.publishDuePosts = onSchedule(
  { schedule: 'every 5 minutes', region: 'us-central1', timeoutSeconds: 300, memory: '512MiB' },
  async () => {
    const now = Date.now();
    // Stop well inside the 300s timeout; anything left is still due next tick.
    const deadline = now + 200000;
    const snap = await db.collection('scheduledPosts')
      .where('postAt', '<=', now).orderBy('postAt').limit(20).get();
    for (const d of snap.docs) {
      if (Date.now() > deadline) break;
      const p = d.data();
      let res = null, error = null;
      try {
        if (p.type === 'carousel') res = await publishCarouselToInstagram(p.imageUrls, p.caption);
        else if (p.type === 'reel') {
          // A reel Instagram is still processing keeps its doc and its
          // container, and is looked at again on the next tick — for about
          // two hours (REEL_CHECKS), well inside a container's 24-hour life.
          const out = await publishReelToInstagram(p.videoUrl, p.caption, {
            creationId: p.creationId || null,
            waitMs: Math.max(0, Math.min(20000, deadline - Date.now())),
            trial: p.trial || null,
          });
          if (out.processing) {
            const checks = (p.checks || 0) + 1;
            if (checks < REEL_CHECKS) {
              await d.ref.update({ creationId: out.creationId, checks }).catch(() => {});
              console.log('scheduled reel still processing', d.id, checks);
              continue;
            }
            throw new Error(`still processing after ${checks} checks`);
          }
          res = out;
        }
        else res = await publishToInstagram(p.imageUrl, p.caption, p.type === 'story');
        console.log('scheduled post published', d.id, p.type);
      } catch (e) {
        error = String(e.message || e).slice(0, 300);
        console.warn('scheduled post failed', d.id, p.type, e.message);
      }
      // Fire once — remove the doc whether it posted or failed (no retry storms).
      // FIRST, before the log: a log write that stalls (Firestore retries for
      // about a minute) must never hold a published post's doc past the
      // function's timeout, or the next tick posts it a second time.
      await d.ref.delete().catch(() => {});
      // What became of it, under the doc's own id: how a chat that filed a
      // post can tell her whether it went up.
      try {
        await db.collection('scheduledPostsLog').doc(d.id).set({
          type: p.type || null, trial: p.trial || null, from: p.from || null, ok: !error,
          mediaId: (res && res.id) || null, error, at: Date.now(),
        });
      } catch (_) { /* the post is what matters */ }
    }
  });
const REEL_CHECKS = 24;

// Publish an already-generated image straight to Instagram via the Graph API.
// Credentials live in a locked-down Firestore doc config/instagram:
//   { igUserId: "<IG business account id>", accessToken: "<long-lived token>" }
// (admin-only, same pattern as the other secrets). Two-step flow: create a media
// container from the public image URL, wait for it to finish, then publish.
async function publishToInstagram(imageUrl, caption, asStory) {
  if (!imageUrl) throw new HttpsError('invalid-argument', 'No image to post.');
  const snap = await db.doc('config/instagram').get();
  const cfg = snap.exists ? snap.data() : null;
  const token = cfg?.accessToken;
  const igUser = cfg?.igUserId;
  if (!token || !igUser) {
    throw new HttpsError('failed-precondition',
      'Instagram posting isn’t set up yet. Add config/instagram with igUserId + accessToken.');
  }
  const base = 'https://graph.facebook.com/v21.0';

  // 1) Create the media container. Stories use media_type=STORIES and ignore
  // captions; feed posts carry the optional caption.
  const createParams = new URLSearchParams({ image_url: imageUrl, access_token: token });
  if (asStory) createParams.set('media_type', 'STORIES');
  else if (caption) createParams.set('caption', caption);
  let res = await fetch(`${base}/${igUser}/media`, { method: 'POST', body: createParams });
  let json = await res.json();
  if (!res.ok || !json.id) {
    throw new HttpsError('internal', `Instagram create failed: ${JSON.stringify(json.error || json).slice(0, 300)}`);
  }
  const creationId = json.id;

  // 2) Wait for the container to be ready (images are usually quick).
  for (let i = 0; i < 12; i++) {
    const s = await fetch(`${base}/${creationId}?fields=status_code&access_token=${encodeURIComponent(token)}`);
    const sj = await s.json();
    if (sj.status_code === 'FINISHED') break;
    if (sj.status_code === 'ERROR') throw new HttpsError('internal', 'Instagram could not process the image.');
    await new Promise((r) => setTimeout(r, 2000));
  }

  // 3) Publish it.
  res = await fetch(`${base}/${igUser}/media_publish`, {
    method: 'POST',
    body: new URLSearchParams({ creation_id: creationId, access_token: token }),
  });
  json = await res.json();
  if (!res.ok || !json.id) {
    throw new HttpsError('internal', `Instagram publish failed: ${JSON.stringify(json.error || json).slice(0, 300)}`);
  }
  return { id: json.id, posted: true, story: !!asStory };
}

// Save a finished creation to the owner's list so it survives a dropped
// connection / backgrounded app and shows up in the in-app grid. Best-effort.
async function saveCreation(uid, type, data) {
  if (!uid || !data?.url) return;
  try {
    await db.collection('users').doc(uid).collection('creations').add({
      type,
      url: data.url,
      prompt: data.prompt || null,
      stickers: data.stickers || null,
      createdAt: FieldValue.serverTimestamp(),
    });
  } catch (e) {
    console.warn('saveCreation failed', e.message);
  }
}

exports.forgeTestImage = onCall(
  // 1GiB + 180s headroom for the Reel path (ffmpeg encode in /tmp + IG video processing).
  { region: 'us-central1', timeoutSeconds: 180, memory: '1GiB' },
  async (request) => {
    requireOwn(request, 'forgeTestImage');
    const uid = request.auth.uid;
    const styleKey = String(request.data?.style || 'gosh');
    // Sticker Page rides on this (publicly-invokable) function. "redo-sticker"
    // takes an image (no text prompt), so it's handled before the prompt check.
    if (styleKey === 'redo-sticker') {
      return redoSticker(String(request.data?.image || ''), String(request.data?.mimeType || 'image/png'), request.data?.prompt);
    }
    // "closet-draw" (Choose What I Wear) redraws a photo of a clothing item as
    // a hand-drawn illustration on a transparent background. Image in, image
    // out — no text prompt.
    if (styleKey === 'closet-draw') {
      return drawClosetItem(
        String(request.data?.image || ''),
        String(request.data?.mimeType || 'image/jpeg'),
        String(request.data?.category || ''));
    }
    // "save-sheet" persists an edited sticker sheet (flattened in the app) to
    // the user's creations, so edits aren't lost. Takes an image, no prompt.
    if (styleKey === 'save-sheet') {
      const img = String(request.data?.image || '');
      if (!img) throw new HttpsError('invalid-argument', 'No image to save.');
      const stamp = `${Date.now()}-${crypto.randomUUID().slice(0, 8)}`;
      const url = await persistBuffer(Buffer.from(img, 'base64'), `forge-stickers/edited-${stamp}.jpg`, 'image/jpeg');
      await saveCreation(uid, 'sticker', { url, prompt: String(request.data?.prompt || 'edited sheet') });
      return { url };
    }
    // "ig-publish" posts an existing image straight to Instagram via the Graph
    // API (needs config/instagram set up). Takes imageUrl + caption + asStory.
    if (styleKey === 'ig-publish') {
      return publishToInstagram(
        String(request.data?.imageUrl || ''),
        String(request.data?.caption || ''),
        request.data?.asStory === true);
    }
    // "ig-carousel-publish" posts a set of image URLs as one IG carousel.
    if (styleKey === 'ig-carousel-publish') {
      return publishCarouselToInstagram(request.data?.imageUrls, String(request.data?.caption || ''));
    }
    // "ig-reel-publish" posts a video URL as an Instagram Reel.
    // A clip Instagram has not finished processing is handed to the scheduler,
    // container and all, so it posts on its own a few minutes later.
    if (styleKey === 'ig-reel-publish') {
      const videoUrl = String(request.data?.videoUrl || '');
      const caption = String(request.data?.caption || '');
      const trial = igTrialStrategy(request.data?.trial);
      const out = await publishReelToInstagram(videoUrl, caption, { trial });
      if (!out.processing) return out;
      await db.collection('scheduledPosts').add({
        uid, type: 'reel', status: 'pending', postAt: Date.now(), caption,
        imageUrl: null, imageUrls: null, videoUrl, creationId: out.creationId, checks: 0,
        trial, createdAt: FieldValue.serverTimestamp(),
      });
      throw new HttpsError('deadline-exceeded',
        'Instagram is still processing this reel. It will post on its own in a few minutes.');
    }
    // "ig-schedule" saves a finished post + a time; publishDuePosts posts it later.
    if (styleKey === 'ig-schedule') {
      return scheduleInstagramPost(uid, request.data);
    }
    const raw = String(request.data?.prompt || '').trim();
    if (!raw) throw new HttpsError('invalid-argument', 'Enter a prompt.');

    // "sticker-sheet" renders a full sheet (+ segmented boxes) via the helper.
    if (styleKey === 'sticker-sheet') {
      const out = await renderStickerSheet(raw, request.data?.quality, request.data?.model);
      await saveCreation(uid, 'sticker', out);
      return out;
    }
    // "coloring-page" renders a printable black-and-white line-art page.
    if (styleKey === 'coloring-page') {
      const out = await renderColoringPage(raw, request.data?.quality);
      await saveCreation(uid, 'coloring', out);
      return out;
    }
    // "dream" illustrates a dream in the moody diary-comic style.
    if (styleKey === 'dream') {
      const out = await renderDream(raw, request.data?.quality);
      await saveCreation(uid, 'dream', out);
      return out;
    }
    // "storybook-page" makes one picture-book page: illustrated scene + caption.
    if (styleKey === 'storybook-page') {
      const out = await renderStorybookPage(raw, request.data?.caption, request.data?.quality,
        request.data?.pageStyle, request.data?.aspect);
      await saveCreation(uid, 'storybook', { url: out.url, prompt: out.caption || out.prompt });
      return out;
    }
    // "greeting-card" makes a card-front illustration with a greeting headline.
    if (styleKey === 'greeting-card') {
      const out = await renderGreetingCard(raw, request.data?.message, request.data?.quality);
      await saveCreation(uid, 'card', { url: out.url, prompt: out.message || out.prompt });
      return out;
    }
    // "ig-post" makes a square Instagram post (optional product refs + caption).
    if (styleKey === 'ig-post') {
      const out = await renderIgPost(raw, request.data?.refs, request.data?.caption, request.data?.quality, request.data?.aesthetic);
      await saveCreation(uid, 'instagram', out);
      return out;
    }
    // "ig-caption" returns an on-brand caption + hashtags for a post subject (text only).
    if (styleKey === 'ig-caption') {
      return generateIgCaption(raw);
    }
    // "ig-carousel" plans + renders a 5-slide educational carousel (cover + 4).
    if (styleKey === 'ig-carousel') {
      const out = await renderCarousel(raw, request.data?.aesthetic, request.data?.quality);
      await saveCreation(uid, 'carousel', { url: out.url, prompt: out.title });
      return out;
    }
    // "ig-reel" renders a short cinematic vertical clip (still + Ken-Burns zoom).
    if (styleKey === 'ig-reel') {
      const out = await renderReel(raw, request.data?.aesthetic, request.data?.quality);
      await saveCreation(uid, 'reel', { url: out.url, prompt: out.prompt });
      return out;
    }
    const style = FORGE_STYLES[styleKey];
    if (!style) throw new HttpsError('invalid-argument', `Unknown style "${styleKey}".`);

    const body = raw.slice(0, 1500);
    const stamp = `${Date.now()}-${crypto.randomUUID().slice(0, 8)}`;

    if (style.provider === 'openai') {
      const key = await loadOpenAIKey();
      if (!key) {
        throw new HttpsError('failed-precondition',
          'No OpenAI key found in config/* (looking for an sk-… value, not sk-ant).');
      }
      const buffer = await generateOpenAIImage(key, body, style.quality || 'low');
      const url = await persistBuffer(buffer, `forge-test/${stamp}.webp`);
      return { url, style: styleKey, model: 'gpt-image-2', prompt: body };
    }

    const token = await loadReplicateToken();
    if (!token) {
      throw new HttpsError('failed-precondition',
        'No Replicate token found in config/* (looking for an r8_… value).');
    }
    let prompt = style.trigger ? `${style.trigger}, ${body}` : body;
    if (style.promptSuffix) prompt = `${prompt}, ${style.promptSuffix}`;
    const { rawUrl, modelSlug } = await generateReplicateImage(
      token, prompt, style.model, 1, { numInferenceSteps: style.steps });
    const url = await persistImage(rawUrl, `forge-test/${stamp}.webp`);
    return { url, style: styleKey, model: modelSlug, prompt };
  }
);

// ===========================================================================
// Sticker Page — full-page sticker sheet via gpt-image-2 (shared with the iOS
// app). The house sticker look is baked in from two committed reference images
// (functions/assets/sticker-ref*.jpg): delicate hand-drawn line art, dusty
// muted palette. We steer toward FREE-FORM individually die-cut shapes (not
// round badges) and a calmer count — a few big stickers plus a handful of small
// ones. quality defaults to "medium". Reached via forgeTestImage (style
// "sticker-sheet") so it rides on a function that already has the public
// invoker binding the client SDK needs.
// ===========================================================================
const STICKER_REF_FILES = ['sticker-ref1.jpg', 'sticker-ref2.jpg'];
let stickerRefBuffers = null;
function loadStickerRefs() {
  if (stickerRefBuffers) return stickerRefBuffers;
  stickerRefBuffers = STICKER_REF_FILES
    .map((f) => {
      try { return fs.readFileSync(path.join(__dirname, 'assets', f)); }
      catch { return null; }
    })
    .filter(Boolean);
  return stickerRefBuffers;
}

const STICKER_QUALITIES = new Set(['low', 'medium', 'high']);

const STICKER_MODELS = new Set(['gpt-image-1', 'gpt-image-1.5', 'gpt-image-2']);

async function renderStickerSheet(rawPrompt, qualityIn, modelIn) {
  const raw = String(rawPrompt || '').trim();
  if (!raw) throw new HttpsError('invalid-argument', 'Describe the stickers you want.');
  let quality = String(qualityIn || 'medium');
  if (!STICKER_QUALITIES.has(quality)) quality = 'medium';
  let model = String(modelIn || 'gpt-image-2');
  if (!STICKER_MODELS.has(model)) model = 'gpt-image-2';

  const key = await loadOpenAIKey();
  if (!key) {
    throw new HttpsError('failed-precondition',
      'No OpenAI key found in config/* (looking for an sk-… value, not sk-ant).');
  }

  const refs = loadStickerRefs();
  if (!refs.length) {
    throw new HttpsError('internal', 'Sticker reference images are missing from the deploy.');
  }

  const body = raw.slice(0, 1000);
  const prompt =
    'A sheet of individual illustrations on a plain white background. Use the '
    + 'attached images ONLY as the art-style and palette reference — delicate '
    + 'hand-drawn fine black line art with soft flat muted color fills (dusty '
    + 'rose, sage, ochre, terracotta, lavender, pale blue). Do NOT copy their '
    + 'content. Each illustration is free-form, following its own outline (not '
    + 'inside a circle or badge). The illustrations sit directly on the white '
    + 'page — NO white border, no outline, no halo and no drop shadow around '
    + 'them, like art printed straight onto paper. Compose 6 to 8 normal-size '
    + 'illustrations plus 6 to 8 smaller accent illustrations. The small accents '
    + "must match the sheet's theme — little objects or details drawn from the "
    + 'same subject — NOT generic sparkles or gems unless they fit the theme. '
    + 'Spread everything out with breathing room, not crowded. Absolutely no '
    + 'text, words, letters or watermarks anywhere. The illustrations depict: ' + body;

  const form = new FormData();
  form.append('model', model);
  form.append('prompt', prompt);
  form.append('size', '1024x1536');
  form.append('quality', quality);
  form.append('output_format', 'webp');
  refs.forEach((buf, i) => {
    form.append('image[]', new Blob([buf], { type: 'image/jpeg' }), `ref${i + 1}.jpg`);
  });

  const res = await fetch('https://api.openai.com/v1/images/edits', {
    method: 'POST',
    headers: { Authorization: `Bearer ${key}` },
    body: form,
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    if (res.status === 429) {
      throw new HttpsError('resource-exhausted', 'OpenAI rate limit. Wait ~30–60s and try again.');
    }
    throw new HttpsError('internal', `OpenAI ${res.status}: ${text.slice(0, 400)}`);
  }
  const json = await res.json();
  const b64 = json?.data?.[0]?.b64_json;
  if (!b64) throw new HttpsError('internal', 'No image returned from gpt-image-2.');

  const stamp = `${Date.now()}-${crypto.randomUUID().slice(0, 8)}`;
  const outBuf = Buffer.from(b64, 'base64');
  // Cut the sheet into individual sticker boxes so the app can offer tap-to-redo
  // and (later) drag-to-rearrange. Boxes are fractions of the sheet, so the app
  // lays them out at any display size. Best-effort: never fail the generation.
  const stickers = await segmentStickerSheet(outBuf).catch((e) => {
    console.warn('segmentStickerSheet failed', e.message); return [];
  });
  const url = await persistBuffer(outBuf, `forge-stickers/${stamp}.webp`);
  return { url, quality, prompt: body, stickers };
}

// Find each sticker's bounding box on the plain white background: connected
// components over a dilated "not near-white" mask, at a downscaled analysis
// resolution. Returns boxes as fractions {xPct,yPct,wPct,hPct} of the full
// sheet (largest first). Pure pixel analysis — no uploads, no network.
async function segmentStickerSheet(buffer) {
  const meta = await sharp(buffer).metadata();
  const W0 = meta.width, H0 = meta.height;
  const AW = 384, AH = Math.round((H0 / W0) * AW);
  const { data, info } = await sharp(buffer).resize(AW, AH).greyscale()
    .raw().toBuffer({ resolveWithObject: true });
  const w = info.width, h = info.height, n = w * h;
  const fg = new Uint8Array(n);
  for (let i = 0; i < n; i++) fg[i] = data[i] < 238 ? 1 : 0;
  // Dilate (separable max filter, radius r) to close line-art gaps + merge parts.
  const r = 4, tmp = new Uint8Array(n), dil = new Uint8Array(n);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    let m = 0; for (let dx = -r; dx <= r; dx++) { const xx = x + dx; if (xx < 0 || xx >= w) continue; if (fg[y*w+xx]) { m = 1; break; } } tmp[y*w+x] = m;
  }
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    let m = 0; for (let dy = -r; dy <= r; dy++) { const yy = y + dy; if (yy < 0 || yy >= h) continue; if (tmp[yy*w+x]) { m = 1; break; } } dil[y*w+x] = m;
  }
  // Connected components (BFS, 8-connected).
  const lab = new Int32Array(n), qx = new Int32Array(n), qy = new Int32Array(n);
  let cur = 0; const comps = [];
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const idx = y*w+x; if (!dil[idx] || lab[idx]) continue;
    cur++; let head = 0, tail = 0; qx[tail] = x; qy[tail] = y; tail++; lab[idx] = cur;
    let minx = x, maxx = x, miny = y, maxy = y, area = 0;
    while (head < tail) {
      const cx = qx[head], cy = qy[head]; head++; area++;
      if (cx < minx) minx = cx; if (cx > maxx) maxx = cx; if (cy < miny) miny = cy; if (cy > maxy) maxy = cy;
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        const nx = cx+dx, ny = cy+dy; if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue;
        const ni = ny*w+nx; if (dil[ni] && !lab[ni]) { lab[ni] = cur; qx[tail] = nx; qy[tail] = ny; tail++; }
      }
    }
    comps.push({ minx, miny, maxx, maxy, area });
  }
  const padA = 6;
  return comps
    .filter((c) => c.area > n * 0.0008)            // drop speckle noise
    .map((c) => {
      const x0 = Math.max(0, c.minx - padA), y0 = Math.max(0, c.miny - padA);
      const x1 = Math.min(w, c.maxx + padA), y1 = Math.min(h, c.maxy + padA);
      return { xPct: x0 / w, yPct: y0 / h, wPct: (x1 - x0) / w, hPct: (y1 - y0) / h, area: c.area };
    })
    .sort((a, b) => b.area - a.area)
    .map(({ area, ...box }) => box);
}

// Redo one sticker: take the cropped tile the user tapped and draw a fresh
// variation of the same subject in the same house style, on a plain white
// background. Returns a new image URL the app swaps into that slot.
async function redoSticker(imageBase64, mimeType, userPrompt) {
  if (!imageBase64) throw new HttpsError('invalid-argument', 'No sticker image to redo.');
  const key = await loadOpenAIKey();
  if (!key) {
    throw new HttpsError('failed-precondition',
      'No OpenAI key found in config/* (looking for an sk-… value, not sk-ant).');
  }
  const buf = Buffer.from(imageBase64, 'base64');
  const want = String(userPrompt || '').trim().slice(0, 300);
  // With a user prompt: draw that NEW subject in the same style. Without one:
  // a fresh variation of whatever the tile already shows.
  const prompt = want
    ? ('Use the attached image ONLY as the art-STYLE reference — match its '
      + 'delicate hand-drawn fine black line art and soft muted palette. Draw ONE '
      + 'new sticker of: ' + want + '. Center it on a plain white background. No '
      + 'white border, no outline, no drop shadow, no text. Just the single '
      + 'illustration on white.')
    : ('Redraw the single subject in the attached image as ONE fresh sticker '
      + 'illustration — a new variation of the SAME thing (same kind of object), '
      + 'keeping the delicate hand-drawn fine black line art and soft muted palette. '
      + 'Center it on a plain white background. No white border, no outline, no '
      + 'drop shadow, no text. Just the single illustration on white.');
  const form = new FormData();
  form.append('model', 'gpt-image-2');
  form.append('prompt', prompt);
  form.append('size', '1024x1024');
  form.append('quality', 'low');   // one small sticker — favor speed
  form.append('output_format', 'webp');
  form.append('image[]', new Blob([buf], { type: mimeType || 'image/png' }), 'tile.png');

  const res = await fetch('https://api.openai.com/v1/images/edits', {
    method: 'POST', headers: { Authorization: `Bearer ${key}` }, body: form,
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    if (res.status === 429) throw new HttpsError('resource-exhausted', 'OpenAI rate limit. Wait ~30–60s and try again.');
    throw new HttpsError('internal', `OpenAI ${res.status}: ${text.slice(0, 400)}`);
  }
  const json = await res.json();
  const b64 = json?.data?.[0]?.b64_json;
  if (!b64) throw new HttpsError('internal', 'No image returned from gpt-image-2.');
  const stamp = `${Date.now()}-${crypto.randomUUID().slice(0, 8)}`;
  const url = await persistBuffer(Buffer.from(b64, 'base64'), `forge-stickers/redo-${stamp}.webp`);
  return { url };
}

// ===========================================================================
// Choose What I Wear — closet item redraw. Takes a photo of a garment and
// returns the SAME item as a hand-drawn illustration on a TRANSPARENT
// background, so the closet reads as a consistent drawn wardrobe instead of
// raw photo rectangles. The b64 PNG goes straight back to the app (the closet
// lives on-device; nothing is persisted here). Rides on forgeTestImage (style
// "closet-draw") for the public invoker binding, like redo-sticker above.
// ===========================================================================
async function drawClosetItem(imageBase64, mimeType, category) {
  if (!imageBase64) throw new HttpsError('invalid-argument', 'No photo to draw.');
  const key = await loadOpenAIKey();
  if (!key) {
    throw new HttpsError('failed-precondition',
      'No OpenAI key found in config/* (looking for an sk-… value, not sk-ant).');
  }
  const labels = {
    top: 'top', bottom: 'bottom (pants or a skirt)', dress: 'dress',
    jumpsuit: 'jumpsuit', jacket: 'jacket', accessory: 'accessory',
  };
  const label = labels[category] || 'clothing item';
  const prompt =
    `Redraw the ${label} in this photo as ONE cute hand-drawn illustration: `
    + 'soft gouache texture with clean, even outlines and gentle colors. Show ONLY '
    + 'the item itself, drawn flat and front-facing in the proportions of clothing '
    + 'for a paper doll, filling most of the frame, '
    + 'on a fully TRANSPARENT background. Keep its real colors, pattern and details '
    + 'recognizable. No person, no mannequin, no hanger, no shadow, no text, no border.';
  const form = new FormData();
  // gpt-image-1, not -2: the edits endpoint rejects background:transparent on
  // gpt-image-2 ("Transparent background is not supported for this model").
  form.append('model', 'gpt-image-1');
  form.append('prompt', prompt);
  form.append('size', '1024x1024');
  form.append('quality', 'low');            // a closet fills up fast — favor speed + cost
  form.append('background', 'transparent');
  form.append('output_format', 'png');      // PNG keeps alpha; the app downscales locally
  form.append('image[]',
    new Blob([Buffer.from(imageBase64, 'base64')], { type: mimeType || 'image/jpeg' }), 'item.jpg');

  const res = await fetch('https://api.openai.com/v1/images/edits', {
    method: 'POST', headers: { Authorization: `Bearer ${key}` }, body: form,
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    if (res.status === 429) throw new HttpsError('resource-exhausted', 'OpenAI rate limit. Wait ~30–60s and try again.');
    throw new HttpsError('internal', `OpenAI ${res.status}: ${text.slice(0, 400)}`);
  }
  const json = await res.json();
  const b64 = json?.data?.[0]?.b64_json;
  if (!b64) throw new HttpsError('internal', 'No image returned from gpt-image-1.');
  return { b64, model: 'gpt-image-1' };
}

// Image-reference test via OpenAI gpt-image-1. Takes an uploaded image + prompt
// and returns a transformed image (data URL). Uses the images/edits endpoint —
// the one that accepts an input image — so we can compare reference output
// against the Replicate trained styles.
exports.generateReferenceImage = onCall(
  { region: 'us-central1', timeoutSeconds: 120, memory: '1GiB' },
  async (request) => {
    requireOwn(request, 'generateReferenceImage');
    const prompt = String(request.data?.prompt || '').trim();
    const imageBase64 = String(request.data?.imageBase64 || '');
    const mimeType = String(request.data?.mimeType || 'image/png');
    if (!prompt) throw new HttpsError('invalid-argument', 'Enter a prompt.');
    if (!imageBase64) throw new HttpsError('invalid-argument', 'Upload a reference image.');

    const key = await loadOpenAIKey();
    if (!key) {
      throw new HttpsError('failed-precondition',
        'No OpenAI key found in config/* (looking for an sk-… value, not sk-ant).');
    }

    const buffer = Buffer.from(imageBase64, 'base64');
    const ext = /jpe?g/.test(mimeType) ? 'jpg' : (/webp/.test(mimeType) ? 'webp' : 'png');

    const form = new FormData();
    form.append('model', 'gpt-image-1');
    form.append('prompt', prompt);
    form.append('size', '1024x1024');
    form.append('n', '1');
    form.append('image', new Blob([buffer], { type: mimeType }), `reference.${ext}`);

    const res = await fetch('https://api.openai.com/v1/images/edits', {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}` },
      body: form,
    });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      if (res.status === 429) {
        throw new HttpsError('resource-exhausted',
          'OpenAI rate limit (~5 images/minute). Wait ~30–60s and try again.');
      }
      throw new HttpsError('internal', `OpenAI ${res.status}: ${text.slice(0, 400)}`);
    }
    const json = await res.json();
    const b64 = json?.data?.[0]?.b64_json;
    if (!b64) throw new HttpsError('internal', 'No image returned from OpenAI.');
    return { url: `data:image/png;base64,${b64}`, model: 'gpt-image-1', prompt };
  }
);

/* ===== AI assist (Anthropic) ============================================== */
// The Anthropic API key lives in a locked-down Firestore doc (config/anthropic:
// { key }), set from the Firebase console — same pattern as Twilio above, so no
// CLI / Secret Manager is needed. Client rules don't match config/**, so only
// this (admin) function can read it.
async function loadAnthropicKey() {
  try {
    const snap = await db.doc('config/anthropic').get();
    const d = snap.exists ? snap.data() : null;
    return (d && d.key) ? d.key : null;
  } catch { return null; }
}

// Frequent + cheap for titles; stronger for the occasional card-generation pass.
const TITLE_MODEL = 'claude-haiku-4-5';
const CARDS_MODEL = 'claude-sonnet-4-6';

const TITLE_SYSTEM = 'You write short, evocative titles for a person\'s own memories. '
  + '2–6 words. No quotes, no trailing punctuation. Capture what the memory is ABOUT '
  + 'so the writer recognizes it at a glance — plain, human, specific. Never generic, '
  + 'never a summary sentence. Output only the title.';

// The creative crux of the card generator: teach the target "altitude" with the
// dream-deck phrases as exemplars, and forbid retelling the person's specifics.
const CARDS_SYSTEM = [
  'You generate cards for "XI", a memory game. A card is a SHORT phrase (2–6 words)',
  'that works as a provocative prompt — it should make someone think "oh, when did',
  'THAT happen to me?" and surface a specific memory of their own.',
  '',
  'The sweet spot:',
  '- Broad enough to match MANY different life situations, but',
  '- evocative enough to NOT be generic filler.',
  '- Mostly first-person past-tense action fragments, or universal states/twists.',
  '- Plain language. No proper nouns, no names, no details unique to one story.',
  '',
  'Model cards that nail the altitude:',
  'did my best · used my time wisely · falsely accused · told them how I felt ·',
  'had no idea what to do · saw them for what they were · interrupted · fell asleep',
  'at the wheel · was unable to help · finally confessed · the tip of the iceberg ·',
  'it took longer than expected · took me by surprise',
  '',
  'You will be given memories from one person\'s life. Read them for recurring shapes,',
  'feelings, and turning points, then ABSTRACT up to card altitude. Do NOT retell their',
  'specific memories — generalize the underlying move so each card works for them AND',
  'others. Avoid duplicating the model cards above.',
  '',
  'Output ONLY the cards, one per line, lowercase, no numbering, no commentary.',
].join('\n');

const TAGS_SYSTEM = [
  'You tag a person\'s own memory with a few hashtags that capture its THEMES —',
  'the underlying shape or recurring kind of life-moment — not just surface nouns.',
  'Aim for the altitude of these:',
  '#times-i-was-disappointed · #times-i-got-what-i-wanted · #small-kindnesses ·',
  '#letting-go · #almost-said-it · #unexpected-turns · #quiet-pride · #near-misses',
  'Give 3–5 tags: mostly thematic, with at most one concrete anchor (a place,',
  'a kind of person, an object) if it truly matters. Lowercase; hyphenate',
  'multi-word tags; each starts with #. Output ONLY the tags separated by spaces.',
].join('\n');

const OTHERS_SYSTEM = [
  'You write short first-person memories for a memory game, as if written by',
  'different ordinary people. You are given TWO prompt cards — an event and a',
  'twist. Each memory must genuinely be about BOTH cards at once: a moment where',
  'the event happened AND the twist was true of it. 1–2 sentences each, lowercase,',
  'plain and human, each in a distinct voice — no names, no quotes, never generic.',
  'Output ONLY the memories, one per line.',
].join('\n');

const textOf = (msg) => ((msg && msg.content && msg.content[0] && msg.content[0].text) || '');

// Callable AI assist:
//   { mode: 'title', text }                    -> { title }
//   { mode: 'cards', memories: [str,...], n }  -> { cards: [phrase,...] }
exports.aiAssist = onCall({ cors: true, timeoutSeconds: 120 }, async (req) => {
  if (!req.auth) throw new HttpsError('unauthenticated', 'Sign in required.');
  const key = await loadAnthropicKey();
  const data = req.data || {};
  const mode = data.mode || '';

  // Health check — reports whether the key is configured. No model call, no
  // cost, and doesn't require the key to exist (returns false if missing).
  if (mode === 'status') return { configured: !!key };

  if (!key) throw new HttpsError('failed-precondition', 'AI is not configured yet.');
  const client = new Anthropic({ apiKey: key });

  if (mode === 'title') {
    const text = String(data.text || '').trim().slice(0, 4000);
    if (!text) throw new HttpsError('invalid-argument', 'No text to title.');
    const msg = await client.messages.create({
      model: TITLE_MODEL,
      max_tokens: 40,
      system: TITLE_SYSTEM,
      messages: [{ role: 'user', content: `Memory:\n\n${text}\n\nTitle:` }],
    });
    const title = textOf(msg).trim().replace(/^["']|["']$/g, '').replace(/[.\s]+$/, '');
    return { title };
  }

  if (mode === 'cards') {
    const mems = Array.isArray(data.memories)
      ? data.memories.map((m) => String(m || '').trim()).filter(Boolean).slice(0, 200) : [];
    if (!mems.length) throw new HttpsError('invalid-argument', 'No memories provided.');
    const n = Math.max(1, Math.min(60, Number(data.n) || 24));
    const corpus = mems.map((m, i) => `${i + 1}. ${m.slice(0, 400)}`).join('\n');
    const msg = await client.messages.create({
      model: CARDS_MODEL,
      max_tokens: 1500,
      system: CARDS_SYSTEM,
      messages: [{ role: 'user', content: `Here are memories from one person's life:\n\n${corpus}\n\nWrite ${n} cards.` }],
    });
    const cards = textOf(msg).split('\n')
      .map((l) => l.replace(/^[-*\d.)\s]+/, '').trim())
      .filter(Boolean).slice(0, n);
    return { cards };
  }

  if (mode === 'others') {
    const ev = String(data.event || '').trim().slice(0, 200);
    const tw = String(data.twist || '').trim().slice(0, 200);
    if (!ev || !tw) throw new HttpsError('invalid-argument', 'Need both cards.');
    const n = Math.max(1, Math.min(5, Number(data.n) || 3));
    const msg = await client.messages.create({
      model: TITLE_MODEL,
      max_tokens: 400,
      system: OTHERS_SYSTEM,
      messages: [{ role: 'user', content: `Event card: ${ev}\nTwist card: ${tw}\n\nWrite ${n} memories.` }],
    });
    const memories = textOf(msg).split('\n')
      .map((l) => l.replace(/^[-*\d.)\s]+/, '').trim())
      .filter(Boolean).slice(0, n);
    return { memories };
  }

  if (mode === 'tags') {
    const text = String(data.text || '').trim().slice(0, 4000);
    if (!text) throw new HttpsError('invalid-argument', 'No text to tag.');
    const msg = await client.messages.create({
      model: TITLE_MODEL,
      max_tokens: 80,
      system: TAGS_SYSTEM,
      messages: [{ role: 'user', content: `Memory:\n\n${text}\n\nTags:` }],
    });
    const tags = textOf(msg).split(/[\s,]+/).map((t) => t.trim()).filter(Boolean)
      .map((t) => (t.startsWith('#') ? t : `#${t}`)).slice(0, 6);
    return { tags };
  }

  throw new HttpsError('invalid-argument', 'Unknown mode.');
});

/* ===== XI Versus — told-out-loud stories ================================= */
// XI is a storytelling game, so a turn should be TOLD, not typed: the player
// records the story, everyone else presses play and hears it in their voice.
// This is the one call that makes that work — the recording is banked first
// (it's the deliverable and must never be lost), then transcribed, then
// distilled to a line for the game feed.

// Whisper's audio endpoint by container. Keep the extension honest — OpenAI
// rejects a file whose extension doesn't match its actual format.
const STORY_AUDIO_EXT = {
  'audio/m4a': 'm4a', 'audio/x-m4a': 'm4a', 'audio/mp4': 'm4a',
  'audio/mpeg': 'mp3', 'audio/mp3': 'mp3',
  'audio/wav': 'wav', 'audio/x-wav': 'wav',
  'audio/webm': 'webm', 'audio/ogg': 'ogg',
};

async function transcribeAudio(key, buffer, mime, ext) {
  const form = new FormData();
  form.append('file', new Blob([buffer], { type: mime }), `story.${ext}`);
  form.append('model', 'whisper-1');
  form.append('response_format', 'json');
  const res = await fetch('https://api.openai.com/v1/audio/transcriptions', {
    method: 'POST',
    headers: { Authorization: `Bearer ${key}` },
    body: form,
  });
  if (!res.ok) {
    const t = await res.text().catch(() => '');
    throw new Error(`OpenAI transcribe ${res.status}: ${t.slice(0, 300)}`);
  }
  const json = await res.json();
  return String(json.text || '').trim();
}

// { gameId, audio (base64), mime, seconds, transcript?, transcribe? }
//   -> { audioUrl, transcript, seconds }
//
// Costs nothing but storage. Transcription happens FREE on the client —
// Apple's on-device recogniser on iPhone, the browser's own recogniser on the
// web — and arrives here as `transcript`; the feed shows the first few lines
// of it and expands on a tap, so there's no summarising model to pay for
// either. Whisper stays wired up but only runs when a caller explicitly passes
// `transcribe: true`.
exports.tellStory = onCall({ cors: true, timeoutSeconds: 300, memory: '512MiB' }, async (req) => {
  if (!req.auth) throw new HttpsError('unauthenticated', 'Sign in required.');
  const data = req.data || {};
  const gameId = String(data.gameId || '').replace(/[^a-z0-9-]/gi, '').slice(0, 64);
  if (!gameId) throw new HttpsError('invalid-argument', 'No game.');

  // Strip a data: URL prefix if the client sent one (the web recorder does).
  const raw = String(data.audio || '').replace(/^data:[^,]*,/, '');
  if (!raw) throw new HttpsError('invalid-argument', 'No recording.');
  if (raw.length > 14 * 1024 * 1024) {
    throw new HttpsError('invalid-argument', 'That recording is too long — keep it under ~5 minutes.');
  }
  const buffer = Buffer.from(raw, 'base64');
  if (!buffer.length) throw new HttpsError('invalid-argument', 'Empty recording.');

  const mime = String(data.mime || 'audio/m4a').split(';')[0].trim().toLowerCase();
  const ext = STORY_AUDIO_EXT[mime] || 'm4a';
  const seconds = Math.max(0, Math.min(600, Number(data.seconds) || 0));

  // Bank the audio FIRST — everything after this is best-effort.
  const audioUrl = await persistBuffer(
    buffer,
    `versus-audio/${gameId}/${req.auth.uid}-${Date.now()}.${ext}`,
    mime,
  );

  // The free path: the words the client already heard while you were talking.
  let transcript = String(data.transcript || '').trim().slice(0, 20000);

  // Paid fallback, off unless asked for. Left in place so a caller that can't
  // caption locally (an old browser, a locale with no on-device model) can opt
  // in — but nothing spends money on its own.
  if (!transcript && data.transcribe === true) {
    try {
      const key = await loadOpenAIKey();
      if (key) transcript = await transcribeAudio(key, buffer, mime, ext);
    } catch (e) {
      console.error('[tellStory] transcription failed', e);
    }
  }

  return { audioUrl, transcript, seconds };
});

/* ===== The Little Book of Miracles ======================================= */
// A moment is distilled by Claude into a short caption + a single simple thing
// to draw, then drawn by Sophie's helpy LoRA (the default since 2026-10-04,
// see MIRACLE_HELPY) and saved permanently. The OpenAI engine and the older
// Sketchy LoRA (sageryza/special) are still there when a call names them.

// The Sketchy engine ('replicate'): the book's first look, no longer the default.
const MIRACLE_MODEL = 'sageryza/special';
const MIRACLE_TRIGGER = 'special';
// Bump on any change to the miracle pipeline so the client can confirm what's live.
const MIRACLE_FN_VERSION = 'v5-fill';

// The "special" LoRA tends to draw a small doodle floating in a big white
// square, so the result reads as tiny in the app's frame. Trim the white
// margins down to the ink, then recenter the drawing on a square white canvas
// with a small even margin so it fills the frame. Best-effort: any failure
// (e.g. a near-blank image) falls back to the original bytes.
async function trimToSubject(buffer) {
  try {
    const trimmed = await sharp(buffer)
      .flatten({ background: '#ffffff' })
      .trim({ background: '#ffffff', threshold: 12 })
      .toBuffer({ resolveWithObject: true });
    const { width, height } = trimmed.info;
    if (!width || !height) return buffer;
    const side = Math.max(width, height);
    const margin = Math.round(side * 0.08); // ~86% of the frame is the drawing
    const canvas = side + margin * 2;
    // Center the trimmed drawing on a square white canvas. (Done as its own
    // pipeline: sharp applies composite last, after any resize, so the resize
    // to a fixed size has to happen in a separate step below.)
    const centered = await sharp({
      create: { width: canvas, height: canvas, channels: 3, background: '#ffffff' },
    })
      .composite([{ input: trimmed.data, gravity: 'centre' }])
      .png()
      .toBuffer();
    // Normalize to a fixed size so a small trimmed doodle still reads crisp.
    return await sharp(centered)
      .resize(1024, 1024, { kernel: 'lanczos3' })
      .webp({ quality: 82 })
      .toBuffer();
  } catch (e) {
    console.error('trimToSubject failed; using original image', e);
    return buffer;
  }
}
const MIRACLE_STYLE_GUIDE =
  'simple black ink line drawing, bold confident strokes, the single subject drawn '
  + 'large and filling most of the frame, minimal background, no color, charming and '
  + 'childlike, plain white background. Absolutely no words, letters, captions, numbers, '
  + 'signs, or writing anywhere in the image.';

const MIRACLE_SYSTEM = [
  'You distill a small real-life moment into ONE clever little doodle for a keepsake book',
  'of tiny daily miracles. Think hard: the doodle is HALF OBJECT, HALF DIAGRAM — a whole',
  'story rarely fits in one object, and squeezing it in IS the fun. "ONE" means one',
  'SINGULAR CONCEPT — not necessarily one item, but one unified image where every element',
  'earns its place. The intelligence is in picking the right object(s) and arranging them',
  'so the whole story and its twist read at a glance and make someone smile.',
  '',
  'Synchronicities are common in this book — something dreamed, imagined, or mentioned',
  'matching something that then really happened. Find a way to draw the MATCH itself.',
  '',
  'HARD RULES:',
  '- It is a THING, not a scene. NO whole people, NO stick figures, NO speech bubbles,',
  '  NO background or setting. A single expressive body PART is welcome when it makes the',
  '  idea click — e.g. a hand holding a chocolate, a foot mid-step — but never a whole',
  '  figure. Just the object(s), centered on a blank page like a diagram.',
  '- NO redundancy. Never draw the same subject twice, and never draw the idea AND a',
  '  second copy of it (an owl on a fence PLUS an owl in a thought bubble is two owls —',
  '  a muddle). If one element already carries the story, draw just that one, plainly:',
  '  an owl perched on a fence is enough when the owl itself is the miracle.',
  '- The best combinations FUSE into one image — one thing wearing, holding, containing,',
  '  or shaped like the other (the outline of England wearing a little hat) — never two',
  '  things sitting side by side restating each other.',
  '- Combine ideas when that is the clever move. Examples:',
  '  · "the bakery was closed but they unlocked it for my birthday" →',
  '    a birthday cake with a little "CLOSED" sign hanging on it.',
  '  · "a Mini Brands surprise ball opened to tiny strawberry pancakes" →',
  '    a toy ball cracked open into two half-spheres with a tiny stack of pancakes inside.',
  '  (Name shapes precisely — "ball", not "capsule" — the artist only sees your words.)',
  '  · "a girl named Hope brought me water when I nearly fainted" →',
  '    a glass of water with a small halo floating over it.',
  '- A few small hand-lettered words or a tiny sign ARE allowed when they make it click.',
  '  Keep them minimal.',
  '- Keep it drawable in a few simple pen lines.',
  '',
  'If one symbol nails it, return ONE. If a couple of different objects could each work,',
  'return up to THREE distinct concepts so the person can choose.',
  '',
  'Respond with ONLY JSON: {"concepts": [{"caption": "...", "drawing": "..."}, ...]}',
  '(1 to 3 items).',
  '- drawing: name the single object / diagram concretely, including any clever combination',
  '  or tiny label — but NO people and NO scenery.',
  '- caption: a short, warm, lowercase note for the moment, max ~8 words.',
].join('\n');

// ---- OpenAI engine (experimental) -----------------------------------------
// Instead of the trained "Sketchy" LoRA, draw with gpt-image-1's image *edits*
// endpoint, passing a handful of the author's own doodles as style references.
// Toggle per-call with { engine: 'openai' }; default stays Replicate/Sketchy.
const MIRACLE_OPENAI_PROMPT = (concept) =>
  'A single object drawn as a simple doodle / icon, centered and drawn LARGE so it '
  + 'fills most of the frame — like a quick diagram, NOT a scene, on a plain uncluttered '
  + 'WHITE background like the reference images. '
  + 'Loose, imperfect, hand-drawn with a thin black ballpoint pen, wobbly '
  + 'uneven lines, childlike and minimal, like the reference images. No shading, no solid '
  + 'black fills, no color. NO whole people and NO stick figures — a single body part '
  + '(like a hand holding something) is fine when the idea calls for it. '
  + `Draw: ${concept}. Do NOT write the object's `
  + 'name or any caption/title anywhere. Only include words if they are literally part of '
  + "the idea (e.g. a 'CLOSED' sign, a small 'x3'); otherwise no text at all.";

// The author's reference doodles, committed under functions/miracle-refs/.
// Read once and cached for the life of the instance.
let _miracleRefs = null;
function loadMiracleRefs() {
  if (_miracleRefs) return _miracleRefs;
  const dir = path.join(__dirname, 'miracle-refs');
  let files = [];
  try { files = fs.readdirSync(dir).filter((f) => /\.(webp|png|jpe?g)$/i.test(f)).sort(); } catch { /* none */ }
  _miracleRefs = files.map((f) => ({
    name: f,
    buffer: fs.readFileSync(path.join(dir, f)),
    type: f.endsWith('.webp') ? 'image/webp' : (/jpe?g$/i.test(f) ? 'image/jpeg' : 'image/png'),
  }));
  return _miracleRefs;
}

// Quality ladder for the OpenAI engine. 'fast' shows something in ~10s; the
// app then upgrades in the background. Models that reject input_fidelity
// (mini, gpt-image-2) simply don't send it. Default stays gpt-image-1 medium
// so clients that don't pass a tier behave exactly as before.
const MIRACLE_TIERS = {
  fast:   { model: 'gpt-image-1-mini', quality: 'low',    fidelity: false },
  better: { model: 'gpt-image-1.5',    quality: 'low',    fidelity: true },
  best:   { model: 'gpt-image-2',      quality: 'medium', fidelity: false },
};

// ---- What the person sees when a drawing can't be made --------------------
// Every error illustrateMiracle throws is one of these: plain words, a code
// the apps can act on, and details.reason for the app to branch on. Never
// 'internal' (the iOS SDK drops an internal error's message and shows the word
// INTERNAL) and never a vendor's raw error body. The raw detail goes to the
// logs instead.
const MIRACLE_ERRORS = {
  'daily-limit': ['resource-exhausted', "That's today's drawings. More tomorrow."],
  'daily-total': ['resource-exhausted', 'Drawing is resting for today. Try again tomorrow.'],
  refused: ['invalid-argument', "This one can't be drawn. Try different words."],
  busy: ['unavailable', 'Busy right now. Try again in a minute.'],
  unavailable: ['unavailable', 'Drawing is unavailable right now. Try again later.'],
};
function miracleError(reason) {
  const key = MIRACLE_ERRORS[reason] ? reason : 'unavailable';
  const [code, message] = MIRACLE_ERRORS[key];
  return new HttpsError(code, message, { reason: key });
}
// Anything thrown on the way to a drawing, as the person should see it: one of
// ours passes through; everything else (a Storage failure, a Replicate error,
// a bug) becomes "unavailable".
function toMiracleClientError(e) {
  if (e instanceof HttpsError && MIRACLE_ERRORS[e.details?.reason]) return e;
  return miracleError('unavailable');
}

// OpenAI's error codes that mean the account has no money or allowance left
// (developers.openai.com/api/docs/guides/error-codes, read 2026-10-03: a 429
// with code credit_balance_exhausted is TYPE rate_limit_error, so the code is
// what tells it apart from a real rate limit; "the broader error.type can
// still be insufficient_quota"). billing_hard_limit_reached is the older name.
const OPENAI_NO_MONEY_CODES = new Set([
  'insufficient_quota',
  'credit_balance_exhausted',
  'billing_hard_limit_reached',
  'organization_spend_limit_exceeded',
  'project_spend_limit_exceeded',
  'organization_usage_limit_exceeded',
]);

// Turn an OpenAI image error (status + raw body) into one of MIRACLE_ERRORS'
// reasons. A safety refusal is error.code "moderation_blocked" (the image
// generation guide, "Content moderation"); content_policy_violation is the
// older code for the same thing.
function classifyOpenAIImageError(status, bodyText) {
  let err = {};
  try { err = (JSON.parse(bodyText) || {}).error || {}; } catch { /* not JSON */ }
  const code = String(err.code || '');
  const type = String(err.type || '');
  if (code === 'moderation_blocked' || code === 'content_policy_violation') return 'refused';
  if (status === 429) {
    return (OPENAI_NO_MONEY_CODES.has(code) || type === 'insufficient_quota') ? 'unavailable' : 'busy';
  }
  return 'unavailable';
}

// Marks an error from a draw that cost nothing: OpenAI or Replicate answered
// with an error, or the request never got an answer. Only such failures give a
// tap back; a failure after the picture was drawn (saving it, an unreadable
// answer) was paid for, so its tap stays counted.
function nothingDrawn(err) {
  err.nothingDrawn = true;
  return err;
}

// Draw the subject with OpenAI image edits + the reference doodles. Returns a
// webp buffer (output_format webp, with NO output_compression: the picture is
// never lossy-compressed at birth), which the caller persists as-is.
async function generateMiracleOpenAIImage(key, subject, tier) {
  const t = MIRACLE_TIERS[tier] || { model: 'gpt-image-1', quality: 'medium', fidelity: true };
  const refs = loadMiracleRefs();
  if (!refs.length) {
    console.error('miracle draw: no reference doodles bundled in functions/miracle-refs');
    throw nothingDrawn(miracleError('unavailable'));
  }
  const form = new FormData();
  form.append('model', t.model);
  form.append('prompt', MIRACLE_OPENAI_PROMPT(subject));
  form.append('size', '1024x1024');
  form.append('quality', t.quality);
  // Preserve the reference doodles' hand-drawn line/look much more faithfully.
  if (t.fidelity) form.append('input_fidelity', 'high');
  form.append('n', '1');
  // The bytes are stored as .webp / image/webp, so ask for webp (the API's
  // default is png). Every GPT image model takes it.
  form.append('output_format', 'webp');
  for (const r of refs) form.append('image[]', new Blob([r.buffer], { type: r.type }), r.name);

  let res;
  try {
    res = await fetch('https://api.openai.com/v1/images/edits', {
      method: 'POST', headers: { Authorization: `Bearer ${key}` }, body: form,
    });
  } catch (e) {
    console.error('miracle draw: OpenAI request failed before a response', t.model, e);
    throw nothingDrawn(miracleError('unavailable'));
  }
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    // The raw status and body first, so the logs always say why.
    console.error('miracle draw: OpenAI error', res.status, t.model, body.slice(0, 4000));
    throw nothingDrawn(miracleError(classifyOpenAIImageError(res.status, body)));
  }
  let json;
  try { json = await res.json(); } catch (e) {
    console.error('miracle draw: OpenAI response was not JSON', res.status, t.model, e);
    throw miracleError('unavailable');
  }
  const b64 = json?.data?.[0]?.b64_json;
  if (!b64) {
    console.error('miracle draw: OpenAI returned no image', t.model, JSON.stringify(json).slice(0, 1000));
    throw miracleError('unavailable');
  }
  return Buffer.from(b64, 'base64');
}

// ---- helpy (the default engine since 2026-10-04) ----------------------------
// Sophie, 2026-10-04: "i want to switch book of miracles to use my new helpy
// lora model flux instead of chatgpt". helpy is her FLUX-dev LoRA on Replicate,
// trained on her own helpy pictures (imageforge docs/loras/helpy.md, v2). It is
// drawn the way the ImageForge Playground draws it: the trigger, the drawing
// idea, and nothing after. The look is in the LoRA, so no style words ride
// along to argue with it.
const MIRACLE_HELPY = {
  model: 'sageryza/helpy',
  // v2 (2026-10-03), pinned: a later retrain is a new version, and it changes
  // the book only when this line changes.
  version: '8f5daea87f8b2237e573d39e70daa1a0a7cac2e791fc828bfa707e57836c8863',
  trigger: 'hlpy',
};
const MIRACLE_HELPY_VERSION = 'v11-helpy';
const MIRACLE_HELPY_PROMPT = (concept) =>
  `${MIRACLE_HELPY.trigger} ${String(concept).trim().replace(/\.+$/, '')}.`;
// The Playground's settings for her LoRAs, square for the book's frame. png,
// because FLUX's webp is lossy at its output_quality; the picture is then kept
// as LOSSLESS webp, so it is never compressed at birth.
// lora_scale 1.2 (2026-10-05, Sophie: "yes"): of her 37 Playground helpy runs
// at 1.0, six came back as photographs and none got a ♥; all three of her ♥
// on helpy are at 1.2, where the same prompts and seeds came back as drawings.
const MIRACLE_HELPY_INPUT = {
  model: 'dev', go_fast: false, lora_scale: 1.2, megapixels: '1', num_outputs: 1,
  aspect_ratio: '1:1', output_format: 'png', output_quality: 100,
  guidance_scale: 3, num_inference_steps: 28,
};
const MIRACLE_HELPY_DEADLINE_MS = 110 * 1000;
const MIRACLE_HELPY_POLL_MS = 1500;

// Draw the subject with helpy. Returns a lossless webp buffer, which the caller
// persists as-is. Replicate refusing the prediction up front (a rate limit is
// "busy"; no credit, a bad token, a missing model or a server error is
// "unavailable") or never answering drew nothing, so the tap can be given
// back. Once a prediction exists it ran on paid time: FLUX's safety checker
// turning a picture down is "refused", and any other failure "unavailable".
async function generateMiracleHelpyImage(token, concept) {
  const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
  let res;
  try {
    res = await fetch('https://api.replicate.com/v1/predictions', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        version: MIRACLE_HELPY.version,
        input: { ...MIRACLE_HELPY_INPUT, prompt: MIRACLE_HELPY_PROMPT(concept) },
      }),
    });
  } catch (e) {
    console.error('miracle draw: Replicate request failed before a response', e);
    throw nothingDrawn(miracleError('unavailable'));
  }
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    // The raw status and body first, so the logs always say why.
    console.error('miracle draw: Replicate error', res.status, body.slice(0, 4000));
    throw nothingDrawn(miracleError(res.status === 429 ? 'busy' : 'unavailable'));
  }
  let prediction;
  try { prediction = await res.json(); } catch (e) {
    console.error('miracle draw: Replicate response was not JSON', res.status, e);
    throw miracleError('unavailable');
  }

  const deadline = Date.now() + MIRACLE_HELPY_DEADLINE_MS;
  // Replicate's finished states. `aborted` "means the prediction was
  // terminated before it started running" (its API spec), so nothing ran.
  const finished = ['succeeded', 'failed', 'canceled', 'aborted'];
  while (prediction?.id && !finished.includes(prediction.status)) {
    if (Date.now() > deadline) {
      // Stop the clock on Replicate's side; what already ran was paid for.
      console.error('miracle draw: helpy took too long; canceling', prediction.id);
      await fetch(`https://api.replicate.com/v1/predictions/${prediction.id}/cancel`, { method: 'POST', headers })
        .catch(() => {});
      throw miracleError('busy');
    }
    await new Promise((r) => setTimeout(r, MIRACLE_HELPY_POLL_MS));
    // A poll that fails is tried again on the next turn, so one blip never
    // loses a picture that is still being drawn.
    try {
      const poll = await fetch(`https://api.replicate.com/v1/predictions/${prediction.id}`, { headers });
      if (poll.ok) prediction = await poll.json();
      else console.error('miracle draw: Replicate poll error', poll.status, prediction.id);
    } catch (e) {
      console.error('miracle draw: Replicate poll failed', prediction.id, e);
    }
  }
  if (prediction?.status === 'aborted') {
    console.error('miracle draw: helpy was stopped before it ran', prediction.id);
    throw nothingDrawn(miracleError('busy'));
  }
  if (prediction?.status !== 'succeeded') {
    const why = String(prediction?.error || prediction?.status || 'no prediction');
    console.error('miracle draw: helpy did not draw', prediction?.id, why.slice(0, 2000));
    throw miracleError(/nsfw/i.test(why) ? 'refused' : 'unavailable');
  }
  const out = prediction.output;
  const url = Array.isArray(out) ? out[0] : out;
  if (!url) {
    console.error('miracle draw: helpy returned no image', prediction.id, JSON.stringify(out).slice(0, 1000));
    throw miracleError('unavailable');
  }
  let png;
  try {
    const img = await fetch(url);
    if (!img.ok) throw new Error(`download ${img.status}`);
    png = Buffer.from(await img.arrayBuffer());
  } catch (e) {
    console.error('miracle draw: could not fetch the helpy picture', prediction.id, e);
    throw miracleError('unavailable');
  }
  try {
    return await sharp(png).webp({ lossless: true }).toBuffer();
  } catch (e) {
    console.error('miracle draw: the helpy picture could not be read', prediction.id, e);
    throw miracleError('unavailable');
  }
}

// ---- The distiller's answer -------------------------------------------------
// Claude is asked for ONLY JSON, but may still wrap it in ``` fences (with or
// without a language tag) or put a sentence around it. Take the fenced block,
// else the whole text, else the first balanced {...} that parses.
function firstBalancedJsonObject(s) {
  for (let start = s.indexOf('{'); start !== -1; start = s.indexOf('{', start + 1)) {
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let i = start; i < s.length; i += 1) {
      const ch = s[i];
      if (inString) {
        if (escaped) escaped = false;
        else if (ch === '\\') escaped = true;
        else if (ch === '"') inString = false;
      } else if (ch === '"') {
        inString = true;
      } else if (ch === '{') {
        depth += 1;
      } else if (ch === '}') {
        depth -= 1;
        if (depth === 0) {
          try { return JSON.parse(s.slice(start, i + 1)); } catch { break; }
        }
      }
    }
  }
  return null;
}
function parseMiracleJson(text) {
  const s = String(text || '').trim();
  if (!s) return null;
  const fenced = s.match(/```[A-Za-z0-9_-]*[ \t]*\r?\n?([\s\S]*?)```/);
  for (const candidate of [fenced ? fenced[1].trim() : null, s]) {
    if (!candidate) continue;
    try { return JSON.parse(candidate); } catch { /* try the next shape */ }
  }
  return firstBalancedJsonObject(s);
}
// The usable concepts in a parsed answer ({concepts:[…]} or one bare
// {caption, drawing}); [] when there are none.
function miracleConceptsOf(parsed) {
  if (!parsed || typeof parsed !== 'object') return [];
  const arr = Array.isArray(parsed.concepts) ? parsed.concepts : (parsed.drawing ? [parsed] : []);
  return arr
    .filter((c) => c && typeof c === 'object' && c.drawing)
    .map((c) => ({ caption: String(c.caption || '').trim(), drawing: String(c.drawing).trim() }))
    .filter((c) => c.drawing);
}

// ---- Daily drawing limits ----------------------------------------------------
// Every illustrateMiracle call is checked AND counted in one Firestore
// transaction before anything that costs money. The numbers are read from
// config/miracles {dailyPerUser, dailyTotal} (set by hand in the console; the
// defaults below apply when the doc or a field is missing, and this code never
// creates it). That doc holds only numbers, so the config/* key scans
// (loadOpenAIKey / loadReplicateToken look for "sk-…" / "r8_…" STRINGS) can't
// mistake anything in it for a key.
//
// A TAP is a call without `concept`: it counts against dailyPerUser and
// dailyTotal. A call WITH `concept` is the app's background upgrade of a
// drawing it already has (one render at a better tier); it is allowed only
// while the person has fewer than MIRACLE_UPGRADES_PER_TAP upgrades per tap
// already counted today, so `concept` can never draw past the limit.
// Counters: miracleUsage/{uid}_{YYYY-MM-DD} and miracleUsage/_all_{YYYY-MM-DD},
// fields `taps` and `upgrades`, where the day is the Pacific day.
const MIRACLE_LIMIT_DEFAULTS = { dailyPerUser: 10, dailyTotal: 100 };
const MIRACLE_UPGRADES_PER_TAP = 2;
const MIRACLE_LIMITS_TTL_MS = 60 * 1000;
const MIRACLE_USAGE_COLLECTION = 'miracleUsage';
let _miracleLimits = { value: null, at: 0 };

function limitNumber(v, fallback) {
  const n = typeof v === 'number' ? v : (typeof v === 'string' && v.trim() ? Number(v) : NaN);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : fallback;
}
async function loadMiracleLimits() {
  const now = Date.now();
  const age = now - _miracleLimits.at;
  if (_miracleLimits.value && age >= 0 && age < MIRACLE_LIMITS_TTL_MS) return _miracleLimits.value;
  let d = null;
  try {
    const snap = await db.doc('config/miracles').get();
    d = snap.exists ? snap.data() : null;
  } catch (e) {
    console.error('miracle limits: could not read config/miracles; using the defaults', e);
  }
  const value = {
    dailyPerUser: limitNumber(d?.dailyPerUser, MIRACLE_LIMIT_DEFAULTS.dailyPerUser),
    dailyTotal: limitNumber(d?.dailyTotal, MIRACLE_LIMIT_DEFAULTS.dailyTotal),
  };
  _miracleLimits = { value, at: now };
  return value;
}

// The Pacific calendar day (America/Los_Angeles, so DST is handled) as
// YYYY-MM-DD, built from parts rather than trusting a locale's date format.
const PACIFIC_DAY_FORMAT = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/Los_Angeles', year: 'numeric', month: '2-digit', day: '2-digit',
});
function pacificDay(date = new Date()) {
  const part = {};
  for (const p of PACIFIC_DAY_FORMAT.formatToParts(date)) part[p.type] = p.value;
  return `${part.year}-${part.month}-${part.day}`;
}

// Count one call against today's limits, or throw the plain-words refusal.
// The verdict is decided inside the transaction and thrown outside it, so a
// refusal is never mistaken for a reason to retry the transaction. Returns the
// day it was counted on, so a refund lands on the same day's counters.
async function countMiracleDraw(uid, isUpgrade, now = new Date()) {
  const limits = await loadMiracleLimits();
  const day = pacificDay(now);
  const userRef = db.collection(MIRACLE_USAGE_COLLECTION).doc(`${uid}_${day}`);
  const allRef = db.collection(MIRACLE_USAGE_COLLECTION).doc(`_all_${day}`);
  let refusal;
  try {
    refusal = await db.runTransaction(async (tx) => {
      const [userSnap, allSnap] = await tx.getAll(userRef, allRef);
      const mine = userSnap.exists ? userSnap.data() : {};
      const all = allSnap.exists ? allSnap.data() : {};
      const taps = Number(mine.taps) || 0;
      const upgrades = Number(mine.upgrades) || 0;
      if (isUpgrade) {
        if (upgrades >= taps * MIRACLE_UPGRADES_PER_TAP) return 'daily-limit';
      } else {
        if (taps >= limits.dailyPerUser) return 'daily-limit';
        if ((Number(all.taps) || 0) >= limits.dailyTotal) return 'daily-total';
      }
      const field = isUpgrade ? 'upgrades' : 'taps';
      const write = { day, [field]: FieldValue.increment(1), updatedAt: FieldValue.serverTimestamp() };
      tx.set(userRef, write, { merge: true });
      tx.set(allRef, write, { merge: true });
      return null;
    });
  } catch (e) {
    // Couldn't count it, so don't draw it (the safe direction for money).
    console.error('miracle limits: could not count this draw', uid, e);
    throw miracleError('unavailable');
  }
  if (refusal) throw miracleError(refusal);
  return day;
}

// A tap that drew nothing because OpenAI was busy, out of money or down (its
// own error answer, or no answer at all; never a failure after a picture came
// back, which was paid for) is given back, so "Try again in a minute" never uses up the day and a top-up
// after an outage is not locked out until midnight. Its Claude call was still
// paid for, so at most dailyPerUser refunds a person and dailyTotal in all
// each day: an outage can cost at most one extra day's worth of Claude calls.
// A refusal (the words can't be drawn) is not given back. Best-effort: a
// refund that fails leaves the tap counted, the safe direction for money.
async function refundMiracleTap(uid, day) {
  const limits = await loadMiracleLimits();
  const userRef = db.collection(MIRACLE_USAGE_COLLECTION).doc(`${uid}_${day}`);
  const allRef = db.collection(MIRACLE_USAGE_COLLECTION).doc(`_all_${day}`);
  try {
    await db.runTransaction(async (tx) => {
      const [userSnap, allSnap] = await tx.getAll(userRef, allRef);
      const mine = userSnap.exists ? userSnap.data() : {};
      const all = allSnap.exists ? allSnap.data() : {};
      if ((Number(mine.taps) || 0) < 1 || (Number(all.taps) || 0) < 1) return;
      if ((Number(mine.refunds) || 0) >= limits.dailyPerUser) return;
      if ((Number(all.refunds) || 0) >= limits.dailyTotal) return;
      const write = {
        taps: FieldValue.increment(-1),
        refunds: FieldValue.increment(1),
        updatedAt: FieldValue.serverTimestamp(),
      };
      tx.set(userRef, write, { merge: true });
      tx.set(allRef, write, { merge: true });
    });
  } catch (e) {
    console.error('miracle limits: could not give back a tap that drew nothing', uid, day, e);
  }
}

// ── SAGEDIAGRAM: shared drawing/caption pool ────────────────────────────────
// One online set that the web captioner (public/sagediagram.html), this
// pipeline, and JournalReader's Set Builder / Stickers tabs can all read and
// write. All writes go through this callable (Admin SDK), so no open Storage or
// Firestore client rules are required. Anonymous auth is required.
const SAGEDIAGRAM_COLLECTION = 'sagediagram';
function sagediagramId(name) {
  const slug = String(name || '').replace(/\.[a-z0-9]+$/i, '').replace(/[^a-z0-9]+/gi, '_').toLowerCase().slice(0, 120);
  return slug || crypto.randomUUID();
}
exports.sagediagram = onCall(
  { region: 'us-central1', cors: true, timeoutSeconds: 120, memory: '512MiB' },
  async (req) => {
    if (!req.auth) throw new HttpsError('unauthenticated', 'Sign in required.');
    const uid = req.auth.uid;
    const data = req.data || {};
    const mode = data.mode || 'list';

    if (mode === 'list') {
      const snap = await db.collection(SAGEDIAGRAM_COLLECTION).get();
      const items = snap.docs.map((d) => {
        const v = d.data();
        return {
          id: d.id, name: v.name, month: v.month || 'Unsorted',
          caption: v.caption || '', url: v.url, addedBy: v.addedBy,
          createdAt: v.createdAt?.toMillis?.() || null,
        };
      });
      return { items };
    }

    if (mode === 'add') {
      const name = String(data.name || '').trim();
      if (!name) throw new HttpsError('invalid-argument', 'name required');
      if (!data.imageBase64) throw new HttpsError('invalid-argument', 'imageBase64 required');
      const id = sagediagramId(name);
      const buffer = Buffer.from(String(data.imageBase64), 'base64');
      const url = await persistBuffer(buffer, `${SAGEDIAGRAM_COLLECTION}/${id}.webp`, data.contentType || 'image/webp');
      const doc = {
        name, month: String(data.month || 'Unsorted'), caption: String(data.caption || ''),
        url, storagePath: `${SAGEDIAGRAM_COLLECTION}/${id}.webp`,
        addedBy: uid, createdAt: FieldValue.serverTimestamp(),
      };
      await db.collection(SAGEDIAGRAM_COLLECTION).doc(id).set(doc, { merge: true });
      return { id, name: doc.name, month: doc.month, caption: doc.caption, url };
    }

    if (mode === 'caption') {
      const id = String(data.id || '').trim();
      if (!id) throw new HttpsError('invalid-argument', 'id required');
      await db.collection(SAGEDIAGRAM_COLLECTION).doc(id).set(
        { caption: String(data.caption || ''), captionedBy: uid, captionAt: FieldValue.serverTimestamp() },
        { merge: true },
      );
      return { ok: true };
    }

    // There is deliberately no 'moments' mode (it handed every person's
    // miracle text to any signed-in caller, anonymous ones included) and no
    // 'delete' mode (any caller could remove anyone's drawing). Both were
    // removed before the app went public; nothing in the apps called them.
    throw new HttpsError('invalid-argument', `unknown mode: ${mode}`);
  },
);

exports.illustrateMiracle = onCall(
  { region: 'us-central1', timeoutSeconds: 300, memory: '2GiB' },
  async (request) => {
    const uid = request.auth?.uid;
    if (!uid) throw new HttpsError('unauthenticated', 'Sign in first.');
    const text = String(request.data?.text || '').trim();
    if (!text) throw new HttpsError('invalid-argument', 'Write a miracle first.');
    // The box id becomes part of the Storage path, so only a plain one is used
    // (the apps send UUIDs); anything else would make every save fail after
    // the pictures were drawn and paid for.
    const askedID = String(request.data?.id || '');
    const id = /^[A-Za-z0-9_-]{1,64}$/.test(askedID) ? askedID : crypto.randomUUID();
    // Which illustrator: 'helpy' (Sophie's LoRA, the default since 2026-10-04),
    // 'openai' (gpt-image + the reference doodles, the default before that) or
    // 'replicate' (the old Sketchy LoRA). The apps send none, so they get helpy.
    const askedEngine = String(request.data?.engine || '').toLowerCase();
    const engine = ['openai', 'replicate'].includes(askedEngine) ? askedEngine : 'helpy';

    // Distill the moment into 1–3 whole-story doodle concepts (best-effort).
    // When distill is false, draw the user's text verbatim as a single concept.
    const distill = request.data?.distill !== false;
    // How many concept variants to actually render (the distiller may offer up
    // to 3; render up to `variants` of them so the person can pick).
    const variants = Math.max(1, Math.min(3, Number(request.data?.variants) || 1));
    // Quality tier: 'fast' | 'better' | 'best' (see MIRACLE_TIERS). Omitted →
    // the original gpt-image-1 medium. The OpenAI engine only: helpy is one
    // model and draws the same way whatever the tier.
    const tier = ['fast', 'better', 'best'].includes(request.data?.tier) ? request.data.tier : undefined;
    // Upgrade path: when the app already has a concept (from a fast draw) and
    // wants the SAME drawing at a higher tier, it passes the concept back —
    // no re-distill, exactly one render.
    const conceptOverride = String(request.data?.concept || '').trim();

    // helpy has no better tier to upgrade a drawing to, so the app's background
    // upgrade call is answered with no picture: nothing drawn, nothing counted.
    // The app treats an upgrade that brings nothing back as no upgrade, so no
    // ▲ appears.
    if (engine === 'helpy' && conceptOverride) {
      return { concepts: [], drawing: conceptOverride, id, version: MIRACLE_HELPY_VERSION, engine };
    }

    // Load the engine's key/token once (free) BEFORE counting or distilling, so
    // a missing key costs neither a Claude call nor one of the day's drawings.
    let renderOne;
    let version;
    if (engine === 'helpy') {
      const repToken = await loadReplicateToken();
      if (!repToken) {
        console.error('illustrateMiracle: no Replicate token found in config/*');
        throw miracleError('unavailable');
      }
      version = MIRACLE_HELPY_VERSION;
      renderOne = async (concept) => {
        const buffer = await generateMiracleHelpyImage(repToken, concept.drawing);
        // Kept as drawn: helpy paints on its own paper, which fills the square
        // (trimToSubject is for Sketchy's small doodle on white).
        return persistBuffer(buffer, `miracles/${uid}/${id}/${crypto.randomUUID()}.webp`);
      };
    } else if (engine === 'openai') {
      const openaiKey = await loadOpenAIKey();
      if (!openaiKey) {
        console.error('illustrateMiracle: no OpenAI key found in config/* (looking for an sk-… value, not sk-ant)');
        throw miracleError('unavailable');
      }
      version = tier ? `v8-ladder-${tier}` : 'v7-concepts';
      renderOne = async (concept) => {
        const buffer = await generateMiracleOpenAIImage(openaiKey, concept.drawing, tier);
        // The OpenAI image already fills its square (paper background + doodle),
        // so persist it as-is. trimToSubject is for the LoRA's small-doodle-on-
        // white output; on a paper background it can't find white to trim and
        // instead recenters onto a white canvas, adding margins.
        return persistBuffer(buffer, `miracles/${uid}/${id}/${crypto.randomUUID()}.webp`);
      };
    } else {
      const repToken = await loadReplicateToken();
      if (!repToken) {
        console.error('illustrateMiracle: no Replicate token found in config/*');
        throw miracleError('unavailable');
      }
      version = MIRACLE_FN_VERSION;
      renderOne = async (concept) => {
        // Ease the LoRA strength a touch — at full scale it scrawls its trigger word.
        const prompt = `${MIRACLE_TRIGGER}, ${concept.drawing}, ${MIRACLE_STYLE_GUIDE}`;
        const { rawUrl } = await generateReplicateImage(repToken, prompt, MIRACLE_MODEL, 0.9);
        return persistImage(rawUrl, `miracles/${uid}/${id}/${crypto.randomUUID()}.webp`, trimToSubject, true);
      };
    }

    // The daily limits: checked and counted before anything that costs money.
    const countedDay = await countMiracleDraw(uid, Boolean(conceptOverride));

    // Fallback caption: the first 80 CHARACTERS by code point, so an emoji is
    // never cut in half.
    let concepts = [{ caption: Array.from(text).slice(0, 80).join(''), drawing: text }];
    if (conceptOverride) {
      concepts = [{ caption: String(request.data?.caption || '').trim(), drawing: conceptOverride }];
    } else if (distill) {
      const anthropicKey = await loadAnthropicKey();
      if (anthropicKey) {
        try {
          // Each attempt gives up after 90s and is retried at most once, so a
          // stalled call ends within about 3 minutes and the sentence is drawn
          // as written, instead of the wait using up the whole 300s.
          const client = new Anthropic({ apiKey: anthropicKey, timeout: 90 * 1000, maxRetries: 1 });
          // Claude Opus 5.5 since 2026-10-05 (Sophie: "change to 5.5"). It
          // always thinks — `disabled` is a 400 on this model — so effort is
          // the one dial, and `medium` is the "thinking less" she picked over
          // 4.8 at `high`. Thinking counts toward max_tokens: measured on five
          // of her book's miracles it wrote 640-760 tokens, thinking included,
          // and every answer finished (end_turn) well inside 3000.
          // `fallbacks: 'default'`: when a safety classifier declines a
          // miracle in a category that HAS a recommended fallback model, the
          // API re-runs it on that model in the same call. A refusal that
          // stands (no fallback for its category, or the fallback busy or
          // declining too) is handled below: the sentence is drawn as written.
          const msg = await client.beta.messages.create({
            model: 'claude-opus-5-5',
            max_tokens: 3000,
            thinking: { type: 'adaptive' },
            output_config: { effort: 'medium' },
            betas: ['server-side-fallback-2026-07-01'],
            fallbacks: 'default',
            system: MIRACLE_SYSTEM,
            messages: [{ role: 'user', content: text.slice(0, 2000) }],
          });
          // With thinking on, the answer is the text block (not content[0]).
          // A refusal's partial text is never read ("treat any partial output
          // as incomplete and discard it" — Anthropic's refusals page): a
          // cut-off answer can still hold one whole concept, and the parser
          // would draw it.
          const refused = msg.stop_reason === 'refusal';
          if (refused) {
            console.warn('miracle distill: refused, drawing the sentence as written; category =',
              msg.stop_details?.category ?? null, '; model =', msg.model);
          } else if (msg.model && msg.model !== 'claude-opus-5-5') {
            console.log('miracle distill: answered by the fallback model', msg.model);
          }
          const block = refused ? null : (msg.content || []).find((b) => b.type === 'text');
          const clean = miracleConceptsOf(parseMiracleJson(block?.text));
          if (clean.length) {
            concepts = clean;
            if (msg.stop_reason === 'max_tokens') {
              console.warn('miracle distill: answer cut off at max_tokens; kept', clean.length, 'concept(s)');
            }
          } else if (!refused) {
            // max_tokens is the suspected case: the thinking used up the budget.
            console.warn('miracle distill: no usable JSON, drawing the sentence as written; stop_reason =',
              msg.stop_reason, '; text block chars =', (block?.text || '').length);
          }
        } catch (e) {
          console.error('miracle distill failed; using raw text', e);
        }
      }
    }
    const chosen = concepts.slice(0, variants);

    // One failed picture must not fail the call: keep every drawing that made
    // it, in order. Only when none did, say (in plain words) why the first
    // one failed.
    const settled = await Promise.allSettled(chosen.map((c) => renderOne(c)));
    const out = [];
    settled.forEach((s, i) => {
      if (s.status === 'fulfilled') {
        out.push({ caption: chosen[i].caption, drawing: chosen[i].drawing, url: s.value });
      } else {
        console.error(`miracle draw ${i + 1} of ${chosen.length} failed`, s.reason);
      }
    });
    if (!out.length) {
      const err = toMiracleClientError(settled[0].reason);
      const costNothing = settled.every((s) => s.status === 'rejected' && s.reason?.nothingDrawn);
      if (!conceptOverride && costNothing && ['busy', 'unavailable'].includes(err.details?.reason)) {
        await refundMiracleTap(uid, countedDay);
      }
      throw err;
    }

    // First concept is the primary (back-compat with the current single-image
    // clients); `concepts` carries all rendered options to pick from.
    return {
      url: out[0].url,
      caption: out[0].caption,
      drawing: out[0].drawing,
      concepts: out,
      id,
      version,
      engine,
    };
  }
);

// Delete everything Little Book of Miracles keeps for the signed-in person:
// the book (miracleBooks/{uid} and every doc in its `pages` subcollection), every
// drawing under miracles/{uid}/ in Storage, and then the account itself when it
// is the app's anonymous one. The
// data goes first, so if any of it fails the account is still there to try
// again with. Safe to call twice: a second call finds nothing and says so.
// The person's per-day drawing counters (miracleUsage/{uid}_{day}) go too,
// since their names carry the account id; the totals for everyone stay.
// `docs` counts the book's docs only.
const DELETE_MIRACLE_DATA_FAILED = "Couldn't delete everything just now. Try again in a minute.";
exports.deleteMiracleData = onCall(
  { region: 'us-central1', timeoutSeconds: 300, memory: '512MiB' },
  async (request) => {
    const uid = request.auth?.uid;
    if (!uid) throw new HttpsError('unauthenticated', 'Sign in first.');

    let docs = 0;
    let files = 0;
    try {
      // The rules only let the app write miracleBooks/{uid} and
      // miracleBooks/{uid}/pages/{pageId}, so these two levels are everything.
      const bookRef = db.collection('miracleBooks').doc(uid);
      const pageRefs = await bookRef.collection('pages').listDocuments();
      for (let i = 0; i < pageRefs.length; i += 400) {
        const batch = db.batch();
        for (const ref of pageRefs.slice(i, i + 400)) batch.delete(ref);
        await batch.commit();
      }
      docs += pageRefs.length;
      const book = await bookRef.get();
      if (book.exists) {
        await bookRef.delete();
        docs += 1;
      }

      const counters = await db.collection(MIRACLE_USAGE_COLLECTION)
        .where(FieldPath.documentId(), '>=', `${uid}_`)
        .where(FieldPath.documentId(), '<', `${uid}_\uf8ff`)
        .get();
      for (let i = 0; i < counters.docs.length; i += 400) {
        const batch = db.batch();
        for (const d of counters.docs.slice(i, i + 400)) batch.delete(d.ref);
        await batch.commit();
      }

      const bucket = getStorage().bucket(STORAGE_BUCKET);
      const [found] = await bucket.getFiles({ prefix: `miracles/${uid}/` });
      for (let i = 0; i < found.length; i += 25) {
        await Promise.all(found.slice(i, i + 25).map((f) => f.delete({ ignoreNotFound: true })));
      }
      files = found.length;
    } catch (e) {
      console.error('deleteMiracleData: could not delete the data', uid, e);
      throw new HttpsError('unavailable', DELETE_MIRACLE_DATA_FAILED, { reason: 'unavailable' });
    }

    // Only the app's own anonymous account is deleted. A Google or Apple
    // sign-in on this project belongs to XI and the web pages too, so for one
    // of those the book goes and the account stays.
    const anonymous = request.auth?.token?.firebase?.sign_in_provider === 'anonymous';
    if (anonymous) {
      try {
        const { getAuth } = require('firebase-admin/auth');
        await getAuth().deleteUser(uid);
      } catch (e) {
        if (e?.code !== 'auth/user-not-found') {
          console.error('deleteMiracleData: could not delete the account', uid, e);
          throw new HttpsError('unavailable', DELETE_MIRACLE_DATA_FAILED, { reason: 'unavailable' });
        }
      }
    }

    console.log('deleteMiracleData: deleted', { uid, docs, files });
    return { ok: true, docs, files };
  }
);

// ============================================================================
// Ads — Meta Marketing API, wrapped so the app never touches Ads Manager.
//
// Setup (one-time, admin): a locked-down Firestore doc `config/metaAds` holds
//   { appId: "<Meta app id>", appSecret: "<Meta app secret>" }
// (the app secret is NOT in git — same pattern as config/instagram).
// After a user taps Connect and authorizes, we store their long-lived token +
// discovered ad account/pixel at `adsConnections/{uid}`.
// ============================================================================

const META_GRAPH = 'https://graph.facebook.com/v21.0';
const ADS_SCOPES = 'ads_management,ads_read,business_management,pages_show_list,pages_read_engagement';
const ADS_REDIRECT = 'https://us-central1-membry-df528.cloudfunctions.net/adsAuthCallback';
const APP_RETURN = 'imageforge://ads-connected';

async function loadMetaApp() {
  const snap = await db.doc('config/metaAds').get();
  const cfg = snap.exists ? snap.data() : null;
  if (!cfg?.appId || !cfg?.appSecret) {
    throw new HttpsError('failed-precondition',
      'Ads aren’t set up yet. Add config/metaAds with { appId, appSecret }.');
  }
  return cfg;
}

async function loadAdsConnection(uid) {
  // Prefer a shared System User token stored in config/metaAds (no per-user
  // OAuth needed — single-owner setup). Fall back to a per-user OAuth
  // connection at adsConnections/{uid} if that's ever used.
  const cfgSnap = await db.doc('config/metaAds').get();
  const cfg = cfgSnap.exists ? cfgSnap.data() : {};
  if (cfg.systemToken) {
    return {
      accessToken: cfg.systemToken,
      adAccountId: cfg.adAccountId || null,
      accountName: cfg.accountName || null,
      currency: cfg.currency || null,
      pixelId: cfg.pixelId || null,
    };
  }
  const snap = await db.doc(`adsConnections/${uid}`).get();
  return snap.exists ? snap.data() : null;
}

// Kick off Facebook Login: bounce the user to Meta's OAuth dialog. `state` is
// the caller's uid so the callback can store the token against them.
exports.adsAuthStart = onRequest({ region: 'us-central1' }, async (req, res) => {
  try {
    const { appId } = await loadMetaApp();
    const state = String(req.query.state || '');
    const url = `${META_GRAPH}/dialog/oauth?` + new URLSearchParams({
      client_id: appId,
      redirect_uri: ADS_REDIRECT,
      state,
      scope: ADS_SCOPES,
      response_type: 'code',
    }).toString();
    res.redirect(302, url.replace('graph.facebook.com', 'www.facebook.com'));
  } catch (e) {
    res.status(500).send(String(e.message || e));
  }
});

// Meta redirects here with ?code&state. Exchange for a long-lived token, find
// the ad account + pixel, store it, then hand control back to the app.
exports.adsAuthCallback = onRequest({ region: 'us-central1' }, async (req, res) => {
  try {
    const code = String(req.query.code || '');
    const uid = String(req.query.state || '');
    if (!code || !uid) throw new Error('Missing code/state.');
    const { appId, appSecret } = await loadMetaApp();

    const tokRes = await fetch(`${META_GRAPH}/oauth/access_token?` + new URLSearchParams({
      client_id: appId, client_secret: appSecret, redirect_uri: ADS_REDIRECT, code,
    }));
    const tok = await tokRes.json();
    if (!tok.access_token) throw new Error(tok.error?.message || 'Token exchange failed.');

    const llRes = await fetch(`${META_GRAPH}/oauth/access_token?` + new URLSearchParams({
      grant_type: 'fb_exchange_token', client_id: appId, client_secret: appSecret,
      fb_exchange_token: tok.access_token,
    }));
    const ll = await llRes.json();
    const token = ll.access_token || tok.access_token;

    const discovered = await discoverAdAccount(token);
    await db.doc(`adsConnections/${uid}`).set({
      accessToken: token,
      ...discovered,
      connectedAt: FieldValue.serverTimestamp(),
    }, { merge: true });

    res.redirect(302, APP_RETURN);
  } catch (e) {
    res.redirect(302, `${APP_RETURN}?error=${encodeURIComponent(String(e.message || e))}`);
  }
});

async function discoverAdAccount(token) {
  const acctRes = await fetch(`${META_GRAPH}/me/adaccounts?` + new URLSearchParams({
    fields: 'account_id,name,currency', access_token: token,
  }));
  const acct = await acctRes.json();
  const first = acct.data?.[0];
  if (!first) return {};
  const adAccountId = `act_${first.account_id}`;
  let pixelId = null;
  try {
    const pxRes = await fetch(`${META_GRAPH}/${adAccountId}/adspixels?` + new URLSearchParams({
      fields: 'id,name', access_token: token,
    }));
    const px = await pxRes.json();
    pixelId = px.data?.[0]?.id || null;
  } catch { /* pixel optional */ }
  return { adAccountId, accountName: first.name, currency: first.currency, pixelId };
}

exports.adsSummary = onCall({ region: 'us-central1' }, async (request) => {
  requireOwn(request, 'adsSummary');
  const uid = request.auth.uid;
  const conn = await loadAdsConnection(uid);
  if (!conn?.accessToken) return { connected: false };
  return {
    connected: true,
    accountName: conn.accountName || null,
    currency: conn.currency || null,
    pixelId: conn.pixelId || null,
  };
});

// Build a COMPLETE, launchable ad — campaign + ad set (pixel-optimized, Advantage+
// audience) + creative (page image ad) + ad — all PAUSED. Nothing spends until
// adsSetStatus flips it ACTIVE. Takes the creative image (base64), primary text,
// budget, and where it links.
exports.adsCreateCampaign = onCall({ region: 'us-central1', memory: '512MiB', timeoutSeconds: 120 }, async (request) => {
  requireOwn(request, 'adsCreateCampaign');
  const uid = request.auth.uid;
  const cfg = (await db.doc('config/metaAds').get()).data() || {};
  const token = cfg.systemToken;
  const act = cfg.adAccountId;
  const pixel = cfg.pixelId;
  const page = cfg.pageId;
  if (!token || !act) throw new HttpsError('failed-precondition', 'Connect your Meta account first.');
  if (!page) throw new HttpsError('failed-precondition', 'No Facebook Page configured for ads.');

  const d = request.data || {};
  const promoting = String(d.promoting || '').trim().slice(0, 200);
  const linkUrl = /^https?:\/\//i.test(promoting) ? promoting : (cfg.shopUrl || 'https://secretlyawitch.com');
  const budgetCents = Math.max(500, Math.round(Number(d.dailyBudgetCents) || 1500)); // >= $5/day
  const primaryText = String(d.primaryText || 'A little magic for your everyday. ✨').slice(0, 500);
  const headline = String(d.headline || cfg.pageName || 'Shop the collection').slice(0, 60);
  const event = ['PURCHASE', 'ADD_TO_CART', 'INITIATE_CHECKOUT', 'VIEW_CONTENT'].includes(d.optimizationEvent)
    ? d.optimizationEvent : 'ADD_TO_CART';
  const imageB64 = String(d.image || '');
  if (!imageB64) throw new HttpsError('invalid-argument', 'Add an image for the ad.');

  const post = async (path, body) => {
    const r = await fetch(`${META_GRAPH}/${path}`, { method: 'POST', body: new URLSearchParams({ ...body, access_token: token }) });
    return r.json();
  };
  const del = (id) => fetch(`${META_GRAPH}/${id}?access_token=${encodeURIComponent(token)}`, { method: 'DELETE' }).catch(() => {});
  const fail = async (msg, cleanup) => { for (const id of cleanup) if (id) await del(id); throw new HttpsError('internal', msg); };

  // 1) Campaign — Sales objective, PAUSED, ad-set-level budget.
  const camp = await post(`${act}/campaigns`, {
    name: `Ads — ${promoting || 'shop'}`.slice(0, 100),
    objective: 'OUTCOME_SALES', status: 'PAUSED',
    is_adset_budget_sharing_enabled: 'false',
    special_ad_categories: JSON.stringify([]),
  });
  if (!camp.id) throw new HttpsError('internal', camp.error?.message || 'Campaign failed.');

  // 2) Ad set — daily budget, optimize toward the pixel event, Advantage+ audience.
  const promoted = pixel ? { pixel_id: pixel, custom_event_type: event } : undefined;
  const adset = await post(`${act}/adsets`, {
    name: `${headline}`.slice(0, 100), campaign_id: camp.id, status: 'PAUSED',
    daily_budget: String(budgetCents), billing_event: 'IMPRESSIONS',
    optimization_goal: pixel ? 'OFFSITE_CONVERSIONS' : 'LINK_CLICKS',
    bid_strategy: 'LOWEST_COST_WITHOUT_CAP',
    ...(promoted ? { promoted_object: JSON.stringify(promoted) } : {}),
    targeting: JSON.stringify({ geo_locations: { countries: ['US'] }, targeting_automation: { advantage_audience: 1 } }),
  });
  if (!adset.id) await fail(adset.error?.message || 'Ad set failed.', [camp.id]);

  // 3) Upload the creative image → image_hash.
  const buf = Buffer.from(imageB64, 'base64');
  const fd = new FormData();
  fd.append('access_token', token);
  fd.append('file', new Blob([buf], { type: 'image/jpeg' }), 'creative.jpg');
  const imgRes = await (await fetch(`${META_GRAPH}/${act}/adimages`, { method: 'POST', body: fd })).json();
  const hash = imgRes.images && Object.values(imgRes.images)[0]?.hash;
  if (!hash) await fail(imgRes.error?.message || 'Image upload failed.', [adset.id, camp.id]);

  // 4) Ad creative — single-image link ad off the Page.
  const creative = await post(`${act}/adcreatives`, {
    name: `${headline}`.slice(0, 100),
    object_story_spec: JSON.stringify({
      page_id: page,
      link_data: {
        message: primaryText, link: linkUrl, name: headline, image_hash: hash,
        call_to_action: { type: 'SHOP_NOW', value: { link: linkUrl } },
      },
    }),
  });
  if (!creative.id) await fail(creative.error?.message || 'Creative failed.', [adset.id, camp.id]);

  // 5) Ad — ties ad set + creative, PAUSED.
  const ad = await post(`${act}/ads`, {
    name: `${headline}`.slice(0, 100), adset_id: adset.id, status: 'PAUSED',
    creative: JSON.stringify({ creative_id: creative.id }),
  });
  if (!ad.id) await fail(ad.error?.message || 'Ad failed.', [creative.id, adset.id, camp.id]);

  return { id: camp.id, adId: ad.id, name: `Ads — ${promoting || 'shop'}`, status: 'PAUSED' };
});

exports.adsSetStatus = onCall({ region: 'us-central1' }, async (request) => {
  requireOwn(request, 'adsSetStatus');
  const uid = request.auth.uid;
  const conn = await loadAdsConnection(uid);
  if (!conn?.accessToken) throw new HttpsError('failed-precondition', 'Connect your Meta account first.');
  const id = String(request.data?.id || '');
  const status = request.data?.status === 'ACTIVE' ? 'ACTIVE' : 'PAUSED';
  if (!id) throw new HttpsError('invalid-argument', 'Missing campaign id.');
  const res = await fetch(`${META_GRAPH}/${id}`, {
    method: 'POST',
    body: new URLSearchParams({ status, access_token: conn.accessToken }),
  });
  const json = await res.json();
  if (json.error) throw new HttpsError('internal', json.error.message || 'Couldn’t update the campaign.');
  return { id, status };
});

// ───────────────── Side Quest — party matchmaking + chat pushes ─────────────────
//
// Match: when a party doc is created, ping every member except the creator (who
// is in-app at that moment — they just matched). Chat: ping the other members on
// each message. Tokens live in sidequestUsers/{uid}.fcmTokens, written by the
// iOS app after the notification permission is granted; dead tokens are pruned
// after each send. Delivery to iPhones needs the APNs auth key uploaded once in
// Firebase console → Project settings → Cloud Messaging.

async function sidequestPush(uids, payload) {
  for (const uid of uids) {
    try {
      const snap = await db.doc(`sidequestUsers/${uid}`).get();
      const tokens = (snap.exists && Array.isArray(snap.data().fcmTokens)) ? snap.data().fcmTokens : [];
      if (!tokens.length) continue;
      const res = await getMessaging().sendEachForMulticast({
        tokens,
        notification: payload,
        apns: { payload: { aps: { sound: 'default' } } },
      });
      const dead = [];
      res.responses.forEach((r, i) => { if (!r.success) dead.push(tokens[i]); });
      if (dead.length) {
        await db.doc(`sidequestUsers/${uid}`).update({ fcmTokens: FieldValue.arrayRemove(...dead) });
      }
    } catch (e) {
      console.error('sidequest push failed for', uid, e);
    }
  }
}

exports.sidequestPartyMatched = onDocumentCreated('sidequestParties/{partyId}', async (event) => {
  const d = event.data ? event.data.data() : null;
  if (!d) return;
  const others = (d.memberIds || []).filter((u) => u !== d.createdBy);
  await sidequestPush(others, {
    title: '⚔ A party has formed!',
    body: `Your questing partner awaits in ${d.cityName || 'your city'}. Open Side Quest to meet them.`,
  });
});

exports.sidequestChatMessage = onDocumentCreated('sidequestParties/{partyId}/messages/{msgId}', async (event) => {
  const m = event.data ? event.data.data() : null;
  if (!m) return;
  const party = await db.doc(`sidequestParties/${event.params.partyId}`).get();
  if (!party.exists) return;
  const others = (party.data().memberIds || []).filter((u) => u !== m.byUid);
  await sidequestPush(others, {
    title: `${m.username || 'Your partner'} · Side Quest`,
    body: String(m.text || '').slice(0, 120),
  });
});

// ---------------------------------------------------------------------------
// Shared-board rich links.
//
// /s/{id} serves a tiny page whose Open Graph image is the board's rendered
// snapshot — so texting the link shows the WHOLE BOARD as a picture in the
// message bubble. Humans get redirected to the live board at /share/{id};
// crawlers (iMessage, WhatsApp, etc.) read the tags and stop. /s/{id}/og.jpg
// streams the snapshot bytes stored on the share doc by the iOS app.
exports.sharePreview = onRequest({ cors: true }, async (req, res) => {
  const m = req.path.match(/^\/s\/([A-Za-z0-9_-]+)(\/og\.jpg)?\/?$/);
  if (!m) { res.status(404).send('Not found'); return; }
  const id = m[1];
  const wantsImage = !!m[2];
  const snap = await db.collection('sharedBoards').doc(id).get();
  if (!snap.exists) { res.redirect(302, '/share/' + id); return; }
  const d = snap.data();

  if (wantsImage) {
    if (!d.snapshotB64) { res.status(404).send('No snapshot'); return; }
    res.set('Content-Type', 'image/jpeg');
    res.set('Cache-Control', 'public, max-age=31536000, immutable');
    res.send(Buffer.from(d.snapshotB64, 'base64'));
    return;
  }

  const esc = (x) => String(x || '').replace(/[&<>"]/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const name = esc(d.name || 'A memory board');
  const by = esc((d.sharedBy && d.sharedBy.firstName) || 'a friend');
  const count = d.memoryCount || 0;
  const img = d.snapshotB64 ? `https://incaseofamnesia.com/s/${id}/og.jpg` : '';
  const target = `/share/${id}`;
  res.set('Cache-Control', 'public, max-age=300');
  res.send(`<!doctype html>
<html lang="en"><head>
<meta charset="utf-8">
<title>${name}</title>
<meta property="og:title" content="${name}">
<meta property="og:description" content="${by} shared a memory board with you — ${count} ${count === 1 ? 'memory' : 'memories'}. Tap to open it.">
${img ? `<meta property="og:image" content="${img}">` : ''}
<meta property="og:type" content="website">
<meta property="og:url" content="https://incaseofamnesia.com/s/${id}">
<meta name="twitter:card" content="summary_large_image">
<meta http-equiv="refresh" content="0;url=${target}">
</head><body>
<p>Opening the board… <a href="${target}">Continue</a></p>
<script>location.replace('${target}');</script>
</body></html>`);
});

// ---------------------------------------------------------------------------
// XI: publishMemory — the gate between a private memory and the public
// "others" feed. Clients can NEVER write publicMemories directly (rules block
// it); this function re-reads the memory server-side, runs an AI safety/PII
// screen, and only then copies it out. visibility "private" unpublishes.

const SCREEN_MODEL = 'claude-haiku-4-5';
const SCREEN_SYSTEM = 'You are a content-safety screen for a memory-sharing app. '
  + 'Decide if a short personal memory is safe to show publicly to strangers. '
  + 'REJECT if it contains: harassment or hate; any sexual content involving minors; '
  + 'explicit sexual detail; credible threats or glorification of violence; '
  + 'encouragement of self-harm; identifying personal information about anyone '
  + '(full names paired with identifying details, phone numbers, street addresses, '
  + 'emails, handles); or spam/advertising. Mild profanity, dark themes, grief, '
  + 'and ordinary life details are FINE — this is a place for real memories. '
  + 'Reply with exactly one word: ALLOW or REJECT.';

exports.publishMemory = onCall({ cors: true, timeoutSeconds: 60 }, async (req) => {
  if (!req.auth) throw new HttpsError('unauthenticated', 'Sign in required.');
  const uid = req.auth.uid;
  const memoryId = String((req.data && req.data.memoryId) || '');
  const makePublic = req.data && req.data.visibility === 'public';
  const anonymous = !!(req.data && req.data.anonymous);
  if (!memoryId) throw new HttpsError('invalid-argument', 'memoryId required.');

  const memRef = db.doc(`users/${uid}/memories/${memoryId}`);
  const pubRef = db.doc(`publicMemories/${uid}_${memoryId}`);
  const snap = await memRef.get();
  if (!snap.exists) throw new HttpsError('not-found', 'Memory not found.');
  const m = snap.data();

  if (!makePublic) {
    await pubRef.delete().catch(() => {});
    await memRef.set({ visibility: 'private' }, { merge: true });
    return { ok: true, visibility: 'private' };
  }

  const text = String(m.content || '').trim();
  if (!text) throw new HttpsError('failed-precondition', 'Nothing to share.');
  const key = await loadAnthropicKey();
  if (!key) throw new HttpsError('failed-precondition', 'AI screening is not configured.');
  const client = new Anthropic({ apiKey: key });
  const msg = await client.messages.create({
    model: SCREEN_MODEL,
    max_tokens: 5,
    system: SCREEN_SYSTEM,
    messages: [{ role: 'user', content: text.slice(0, 4000) }],
  });
  const verdict = textOf(msg).trim().toUpperCase();
  if (verdict !== 'ALLOW') {
    // Quietly keep it private — the app tells the user it stayed private.
    await memRef.set({ visibility: 'private', screenedOut: true }, { merge: true });
    return { ok: false, reason: 'screen' };
  }

  // Attribution: first name from the profile (or Auth), unless anonymous.
  let firstName = 'anonymous';
  if (!anonymous) {
    try {
      const prof = await db.doc(`users/${uid}/profile/current`).get();
      firstName = String((prof.exists && prof.data().firstName) || '').trim();
    } catch (e) { /* fall through */ }
    if (!firstName) {
      try {
        const { getAuth } = require('firebase-admin/auth');
        const u = await getAuth().getUser(uid);
        firstName = ((u.displayName || '').split(' ')[0]) || 'anonymous';
      } catch (e) { firstName = 'anonymous'; }
    }
  }

  await pubRef.set({
    pairKey: String(m.pairKey || ''),
    content: text.slice(0, 2000),
    byUid: uid,
    byName: firstName,
    ts: Date.now(),
    createdAt: FieldValue.serverTimestamp(),
  });
  await memRef.set({ visibility: 'public' }, { merge: true });
  return { ok: true, visibility: 'public' };
});

// ─── ShouldiMakeThis.com aggregate triggers (shouldimakethis.web.app) ───
Object.assign(exports, require('./simt'));
// ===========================================================================
// Semantic layer for the memory library (XI / Times Eye).
//
// Each memory is embedded as it's written, into a light per-user `vectors`
// subcollection. semanticSearch ranks a query against the caller's own vectors
// (the Archive search); scorePlay scores a freshly-told memory against the
// dealt cards (the game — new memories, not the library); backfillMemoryVectors
// embeds a user's existing memories once. All scoped to the caller's uid.
// ===========================================================================
const EMBED_MODEL = 'text-embedding-3-small';
const EMBED_DIMS = 512;

function memoryTextOf(d) {
  const keys = ['title', 'text', 'content', 'caption', 'note', 'description', 'body', 'memory'];
  const parts = [];
  for (const k of keys) { const v = d && d[k]; if (typeof v === 'string' && v.trim()) parts.push(v.trim()); }
  if (!parts.length) for (const v of Object.values(d || {})) if (typeof v === 'string' && v.length > 3) parts.push(v);
  return parts.join('. ').replace(/\s+/g, ' ').trim().slice(0, 8000);
}

async function embedText(key, input) {
  const res = await fetch('https://api.openai.com/v1/embeddings', {
    method: 'POST',
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: EMBED_MODEL, dimensions: EMBED_DIMS, input }),
  });
  if (!res.ok) {
    const t = await res.text().catch(() => '');
    throw new HttpsError('internal', `OpenAI embeddings ${res.status}: ${t.slice(0, 300)}`);
  }
  const data = (await res.json()).data;
  return Array.isArray(input) ? data.map((d) => d.embedding) : data[0].embedding;
}

function cosineSim(a, b) {
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) { dot += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i]; }
  return dot / (Math.sqrt(na) * Math.sqrt(nb) || 1);
}
const sha1 = (s) => crypto.createHash('sha1').update(s).digest('hex');

exports.embedMemory = onDocumentWritten('users/{uid}/memories/{mid}', async (event) => {
  const { uid, mid } = event.params;
  const after = event.data && event.data.after && event.data.after.data();
  const vecRef = db.doc(`users/${uid}/vectors/${mid}`);
  if (!after) { await vecRef.delete().catch(() => {}); return; }
  const text = memoryTextOf(after);
  if (!text) { await vecRef.delete().catch(() => {}); return; }
  const hash = sha1(text);
  const existing = await vecRef.get();
  if (existing.exists && existing.data() && existing.data().hash === hash) return;
  const key = await loadOpenAIKey();
  if (!key) return;
  const vector = await embedText(key, text);
  await vecRef.set({ hash, vector, snippet: text.slice(0, 200), updatedAt: FieldValue.serverTimestamp() });
});

async function loadUserVectors(uid) {
  const snap = await db.collection(`users/${uid}/vectors`).get();
  return snap.docs.map((d) => ({ id: d.id, ...d.data() }));
}

exports.semanticSearch = onCall(async (request) => {
  const uid = request.auth && request.auth.uid;
  if (!uid) throw new HttpsError('unauthenticated', 'Sign in to search.');
  const query = String((request.data && request.data.query) || '').trim();
  const limit = Math.min(Math.max(1, Number(request.data && request.data.limit) || 20), 50);
  if (!query) return { results: [] };
  const key = await loadOpenAIKey();
  if (!key) throw new HttpsError('failed-precondition', 'No OpenAI key configured.');
  const [qVec, items] = await Promise.all([embedText(key, query), loadUserVectors(uid)]);
  const qLower = query.toLowerCase();
  const out = items.filter((it) => it.vector).map((it) => {
    let score = cosineSim(qVec, it.vector);
    if ((it.snippet || '').toLowerCase().includes(qLower)) score += 0.05;
    return { id: it.id, snippet: it.snippet, score };
  });
  out.sort((a, b) => b.score - a.score);
  return { results: out.slice(0, limit) };
});

exports.scorePlay = onCall(async (request) => {
  if (!(request.auth && request.auth.uid)) throw new HttpsError('unauthenticated', 'Sign in.');
  const text = String((request.data && request.data.text) || '').trim();
  const cards = Array.isArray(request.data && request.data.cards) ? request.data.cards.slice(0, 8) : [];
  const threshold = Number(request.data && request.data.threshold) || 0.28;
  if (!text || !cards.length) return { scores: [], points: 0 };
  const key = await loadOpenAIKey();
  if (!key) throw new HttpsError('failed-precondition', 'No OpenAI key configured.');
  const vecs = await embedText(key, [text, ...cards.map((c) => String(c.caption || ''))]);
  const memVec = vecs[0];
  const scores = cards.map((c, i) => {
    const sim = cosineSim(memVec, vecs[i + 1]);
    return { id: c.id, caption: c.caption, similarity: sim, match: sim >= threshold };
  });
  return { scores, points: scores.filter((s) => s.match).length };
});

exports.backfillMemoryVectors = onCall(async (request) => {
  const uid = request.auth && request.auth.uid;
  if (!uid) throw new HttpsError('unauthenticated', 'Sign in.');
  const key = await loadOpenAIKey();
  if (!key) throw new HttpsError('failed-precondition', 'No OpenAI key configured.');
  const [mem, vecSnap] = await Promise.all([
    db.collection(`users/${uid}/memories`).get(),
    db.collection(`users/${uid}/vectors`).get(),
  ]);
  const have = new Map(vecSnap.docs.map((d) => [d.id, d.data() && d.data().hash]));
  const todo = [];
  for (const doc of mem.docs) {
    const text = memoryTextOf(doc.data());
    if (!text) continue;
    const hash = sha1(text);
    if (have.get(doc.id) === hash) continue;
    todo.push({ id: doc.id, text, hash });
  }
  let done = 0;
  for (let i = 0; i < todo.length; i += 96) {
    const batch = todo.slice(i, i + 96);
    const vecs = await embedText(key, batch.map((t) => t.text));
    const wb = db.batch();
    batch.forEach((t, j) => wb.set(db.doc(`users/${uid}/vectors/${t.id}`), {
      hash: t.hash, vector: vecs[j], snippet: t.text.slice(0, 200), updatedAt: FieldValue.serverTimestamp(),
    }));
    await wb.commit();
    done += batch.length;
  }
  return { embedded: done, total: mem.size };
});

// ===========================================================================
// Archive semantic search — Sage's voice memos + journal entries, in one place
// (used by JournalReader). Both corpora are HERS (single-user), so a single
// shared index at Storage `search-index/archive.json` is fine — JournalReader is
// her private TestFlight app. Build it with
// voice-memo-sorter/firebase/build-archive-index.mjs. `source` filters
// memo/journal/both. Reuses embedText/cosineSim/EMBED_MODEL above.
// ===========================================================================
let _archiveCache = null; // { at, items }
const ARCHIVE_TTL = 5 * 60 * 1000;
async function loadArchiveIndex() {
  if (_archiveCache && Date.now() - _archiveCache.at < ARCHIVE_TTL) return _archiveCache.items;
  const file = getStorage().bucket().file('search-index/archive.json');
  const [exists] = await file.exists();
  if (!exists) return [];
  const [buf] = await file.download();
  const items = JSON.parse(buf.toString('utf8'));
  _archiveCache = { at: Date.now(), items };
  return items;
}

// request.data: { query, source?: 'memo'|'journal'|'both', limit? }
exports.searchArchive = onCall(async (request) => {
  requireOwn(request, 'searchArchive');
  const query = String((request.data && request.data.query) || '').trim();
  const source = (request.data && request.data.source) || 'both';
  const limit = Math.min(Math.max(1, Number(request.data && request.data.limit) || 30), 100);
  if (!query) return { results: [] };
  const key = await loadOpenAIKey();
  if (!key) throw new HttpsError('failed-precondition', 'No OpenAI key configured.');
  const [qVec, items] = await Promise.all([embedText(key, query), loadArchiveIndex()]);
  const qLower = query.toLowerCase();
  // Literal-match boost over the FULL text. The old +0.05 only looked at the
  // 200-char snippet, so a word deep in a transcript earned nothing — a memo
  // that literally says "envelope" ranked below junk whose embedding happened
  // to drift near the query. A verbatim term now outranks any cosine drift.
  const qTerms = [...new Set(qLower.split(/[^a-z0-9']+/).filter((w) => w.length >= 3))];
  const out = [];
  for (const it of items) {
    if (!it.vector) continue;
    if (source !== 'both' && it.source !== source) continue;
    let score = cosineSim(qVec, it.vector);
    const hay = `${it.title || ''} ${it.text || ''} ${it.snippet || ''}`.toLowerCase();
    let matched = 0;
    for (const t of qTerms) if (hay.includes(t)) { matched += 1; score += 0.12; }
    if (qTerms.length > 1 && matched === qTerms.length) score += 0.1; // every term present
    if (qTerms.length > 1 && hay.includes(qLower)) score += 0.1;      // whole phrase verbatim
    const { vector, text, ...meta } = it;
    out.push({ ...meta, score });
  }
  out.sort((a, b) => b.score - a.score);
  return { results: out.slice(0, limit) };
});

// --- Voice-memo user prefs (star / hide / rename) --------------------------
// Sage's personal per-memo overlay on top of the read-only manifest. One user,
// so a single doc holds a { <memoId>: {starred, hidden, name} } map. The
// JournalReader Memos tab (and, later, a Deck Factory tab) read + write this so
// stars/hides/renames sync across apps and survive reinstalls.
const MEMO_PREFS_DOC = 'voiceMemoPrefs/default';

exports.memoPrefs = onCall(async (request) => {
  requireOwn(request, 'memoPrefs');
  const ref = db.doc(MEMO_PREFS_DOC);
  const mode = (request.data && request.data.mode) || 'get';

  if (mode === 'set') {
    const id = String((request.data && request.data.id) || '').trim();
    if (!id) throw new HttpsError('invalid-argument', 'A memo id is required.');
    const patch = {};
    if ('starred' in request.data) patch.starred = !!request.data.starred;
    if ('hidden' in request.data) patch.hidden = !!request.data.hidden;
    if ('narration' in request.data) patch.narration = !!request.data.narration;
    if ('name' in request.data) patch.name = String(request.data.name || '').slice(0, 200);
    if (Object.keys(patch).length === 0) throw new HttpsError('invalid-argument', 'Nothing to set.');
    // merge:true deep-merges the nested map, so only the given fields of this one
    // memo change — other memos and this memo's other fields are untouched.
    await ref.set({ prefs: { [id]: patch } }, { merge: true });
  }

  const snap = await ref.get();
  return { prefs: (snap.exists && snap.data().prefs) || {} };
});

// ---------------------------------------------------------------------------
// XI: mergeAppleSignIn — the silent same-email merge (the Supabase pattern).
//
// Sign in with Apple on an email that already belongs to a Google (or
// verified-email) account errors client-side by design — the Firebase client
// SDK never auto-links two federated providers. But both providers VERIFY
// their emails, so the merge is safe to do server-side: prove the Apple token
// is genuine, find the account that owns the email, attach apple.com to it,
// and hand back a sign-in token. One tap total; the client's two-tap flow
// (message + Google button) stays as the fallback if this throws.
// ---------------------------------------------------------------------------

// Apple's public signing keys, cached for an hour.
let _appleKeys = { keys: null, at: 0 };
async function appleSigningKey(kid) {
  if (!_appleKeys.keys || Date.now() - _appleKeys.at > 3600e3) {
    const res = await fetch('https://appleid.apple.com/auth/keys');
    if (!res.ok) throw new HttpsError('unavailable', 'Apple keys unavailable');
    _appleKeys = { keys: (await res.json()).keys || [], at: Date.now() };
  }
  return _appleKeys.keys.find((k) => k.kid === kid) || null;
}

// Verify an Apple ID token (RS256 against Apple's JWKS + iss/aud/exp) and
// return its payload. Throws HttpsError on anything questionable.
async function verifyAppleIdToken(idToken) {
  const parts = String(idToken).split('.');
  if (parts.length !== 3) throw new HttpsError('invalid-argument', 'Malformed token');
  const [h, p, sig] = parts;
  let header, payload;
  try {
    header = JSON.parse(Buffer.from(h, 'base64url').toString());
    payload = JSON.parse(Buffer.from(p, 'base64url').toString());
  } catch { throw new HttpsError('invalid-argument', 'Malformed token'); }
  const jwk = await appleSigningKey(header.kid);
  if (!jwk) throw new HttpsError('failed-precondition', 'Unknown Apple signing key');
  const key = crypto.createPublicKey({ key: jwk, format: 'jwk' });
  const ok = crypto.verify('RSA-SHA256', Buffer.from(h + '.' + p), key, Buffer.from(sig, 'base64url'));
  if (!ok) throw new HttpsError('permission-denied', 'Bad token signature');
  if (payload.iss !== 'https://appleid.apple.com') throw new HttpsError('permission-denied', 'Bad issuer');
  // aud = the Services ID (web) or the app bundle id (native).
  if (!['com.sageryza.xi.web', 'com.sageryza.xi'].includes(payload.aud)) {
    throw new HttpsError('permission-denied', 'Token is for a different app');
  }
  if (!(payload.exp * 1000 > Date.now())) throw new HttpsError('deadline-exceeded', 'Token expired');
  return payload;
}

exports.mergeAppleSignIn = onCall({ cors: true, timeoutSeconds: 30 }, async (req) => {
  const payload = await verifyAppleIdToken(req.data?.idToken || '');
  const email = (payload.email || '').toLowerCase();
  const emailVerified = payload.email_verified === true || payload.email_verified === 'true';
  // No verified email = nothing safe to match on (incl. Hide My Email relays
  // that match no one). The client falls back to the two-tap flow.
  if (!email || !emailVerified) throw new HttpsError('failed-precondition', 'No verified email on the Apple ID');

  const { getAuth } = require('firebase-admin/auth');
  const auth = getAuth();
  let existing;
  try { existing = await auth.getUserByEmail(email); }
  catch { throw new HttpsError('not-found', 'No existing account with this email'); }

  // Merge only into an account that PROVED it owns the email: a Google
  // identity with the same email, or a verified email/password account. An
  // unverified password account could be a squatter — never hand it out.
  const ownsEmail = existing.emailVerified ||
    existing.providerData.some((pd) => pd.providerId === 'google.com' && (pd.email || '').toLowerCase() === email);
  if (!ownsEmail) throw new HttpsError('failed-precondition', 'Existing account has not verified this email');

  if (!existing.providerData.some((pd) => pd.providerId === 'apple.com')) {
    await auth.updateUser(existing.uid, {
      providerToLink: { providerId: 'apple.com', uid: payload.sub, email },
    });
  }
  return { token: await auth.createCustomToken(existing.uid) };
});
