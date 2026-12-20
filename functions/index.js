// Thekedar Khata Pro — Cloud Functions (Razorpay, server-verified)
//
// Setup (one time):
//   cd functions && npm install
//   firebase functions:secrets:set RAZORPAY_KEY_SECRET       (Key Secret from Razorpay Dashboard → API Keys)
//   firebase functions:secrets:set RAZORPAY_WEBHOOK_SECRET   (any strong secret; paste the same in Razorpay → Webhooks)
//   firebase deploy --only functions
//   Razorpay Dashboard → Webhooks → Add: URL = the razorpayWebhook URL printed by deploy,
//   events = payment.captured, secret = RAZORPAY_WEBHOOK_SECRET.
//
// Needs the Firebase Blaze (pay-as-you-go) plan. Low usage stays inside the free tier.

const crypto = require('crypto');
const { onCall, onRequest, HttpsError } = require('firebase-functions/v2/https');
const { defineSecret } = require('firebase-functions/params');
const { setGlobalOptions } = require('firebase-functions/v2');
const admin = require('firebase-admin');

admin.initializeApp();
const db = admin.firestore();

setGlobalOptions({ region: 'asia-south1', maxInstances: 5 });

const RAZORPAY_KEY_ID = 'rzp_live_U7vBLuCjEvjPiY'; // public key id (same as in index.html)
const RAZORPAY_KEY_SECRET = defineSecret('RAZORPAY_KEY_SECRET');
const RAZORPAY_WEBHOOK_SECRET = defineSecret('RAZORPAY_WEBHOOK_SECRET');

const TRIAL_DAYS = 30; // keep in sync with index.html and firestore.rules

// Prices are decided here, on the server — never trust the browser.
const PLANS = {
  monthly: { amount: 99 * 100, days: 30, label: 'pro_99' },
  yearly: { amount: 799 * 100, days: 365, label: 'pro_799' },
};

function razorpayAuthHeader() {
  const token = Buffer.from(`${RAZORPAY_KEY_ID}:${RAZORPAY_KEY_SECRET.value()}`).toString('base64');
  return `Basic ${token}`;
}

async function razorpay(method, path, body) {
  const res = await fetch(`https://api.razorpay.com/v1${path}`, {
    method,
    headers: { Authorization: razorpayAuthHeader(), 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = await res.json();
  if (!res.ok) {
    console.error('Razorpay error', res.status, json);
    throw new HttpsError('internal', 'Payment gateway error. Please try again.');
  }
  return json;
}

function safeEqualHex(expected, given) {
  const a = Buffer.from(String(expected));
  const b = Buffer.from(String(given || ''));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// Current plan end in ms. New trials store only createdAt (server time) → createdAt + 30 days.
function planExpiry(data) {
  if (!data) return 0;
  if (Number(data.validUntil)) return Number(data.validUntil);
  const c = data.createdAt;
  const created = c && typeof c.toMillis === 'function' ? c.toMillis() : Number(c) || 0;
  return data.plan === 'trial' && created ? created + TRIAL_DAYS * 86400000 : 0;
}

// Checks the payment with Razorpay (captures it if only authorized) and extends the
// plan once per paymentId. Used by both the browser call and the webhook.
async function activatePayment(orderId, paymentId, expectedUid) {
  const order = await razorpay('GET', `/orders/${encodeURIComponent(orderId)}`);
  const planKey = order.notes && order.notes.plan;
  const plan = PLANS[planKey];
  const uid = order.notes && order.notes.uid;
  if (!plan || !uid) throw new HttpsError('failed-precondition', 'Order is not a Thekedar plan order.');
  if (expectedUid && uid !== expectedUid) {
    throw new HttpsError('permission-denied', 'This order does not belong to you.');
  }
  if (order.amount !== plan.amount) throw new HttpsError('failed-precondition', 'Amount mismatch.');

  let payment = await razorpay('GET', `/payments/${encodeURIComponent(paymentId)}`);
  if (payment.order_id !== orderId || payment.amount !== plan.amount || payment.currency !== 'INR') {
    throw new HttpsError('failed-precondition', 'Payment does not match this order.');
  }
  if (payment.status === 'authorized') {
    payment = await razorpay('POST', `/payments/${encodeURIComponent(paymentId)}/capture`, {
      amount: plan.amount, currency: 'INR',
    });
  }
  if (payment.status !== 'captured') {
    throw new HttpsError('failed-precondition', `Payment not completed (status: ${payment.status}).`);
  }

  const contractorRef = db.collection('contractors').doc(uid);
  const paymentRef = db.collection('payments').doc(paymentId);

  return db.runTransaction(async (tx) => {
    const [paySnap, cSnap] = await Promise.all([tx.get(paymentRef), tx.get(contractorRef)]);
    const current = planExpiry(cSnap.exists ? cSnap.data() : null);
    if (paySnap.exists) return current; // already applied — safe to call twice

    const next = Math.max(Date.now(), current) + plan.days * 86400000;
    tx.set(paymentRef, {
      uid, orderId, paymentId, plan: planKey, amount: payment.amount,
      createdAt: admin.firestore.FieldValue.serverTimestamp(),
    });
    tx.set(contractorRef, {
      validUntil: next, plan: plan.label, lastPaymentId: paymentId, lastPaidAt: Date.now(),
    }, { merge: true });
    return next;
  });
}

// 1) Browser asks for an order. Amount comes from PLANS, not from the client.
exports.createOrder = onCall({ secrets: [RAZORPAY_KEY_SECRET] }, async (request) => {
  if (!request.auth) throw new HttpsError('unauthenticated', 'Please login first.');
  const planKey = request.data && request.data.plan;
  const plan = PLANS[planKey];
  if (!plan) throw new HttpsError('invalid-argument', 'Unknown plan.');

  const order = await razorpay('POST', '/orders', {
    amount: plan.amount,
    currency: 'INR',
    receipt: `tk_${request.auth.uid.slice(0, 20)}_${Date.now()}`,
    notes: { uid: request.auth.uid, plan: planKey },
  });

  return { orderId: order.id, amount: order.amount, currency: order.currency, keyId: RAZORPAY_KEY_ID };
});

// 2) After checkout, browser sends the signature. We verify it and extend the plan.
exports.verifyPayment = onCall({ secrets: [RAZORPAY_KEY_SECRET] }, async (request) => {
  if (!request.auth) throw new HttpsError('unauthenticated', 'Please login first.');
  const { orderId, paymentId, signature } = request.data || {};
  if (![orderId, paymentId, signature].every((v) => typeof v === 'string' && v.length < 200)) {
    throw new HttpsError('invalid-argument', 'Missing payment details.');
  }

  const expected = crypto
    .createHmac('sha256', RAZORPAY_KEY_SECRET.value())
    .update(`${orderId}|${paymentId}`)
    .digest('hex');
  if (!safeEqualHex(expected, signature)) {
    throw new HttpsError('permission-denied', 'Payment signature invalid.');
  }

  const validUntil = await activatePayment(orderId, paymentId, request.auth.uid);
  return { validUntil };
});

// 3) Razorpay webhook (payment.captured) — activates the plan even if the user closed
//    the app before verifyPayment ran. Same idempotent activation, keyed by paymentId.
exports.razorpayWebhook = onRequest(
  { secrets: [RAZORPAY_KEY_SECRET, RAZORPAY_WEBHOOK_SECRET] },
  async (req, res) => {
    if (req.method !== 'POST') return res.status(405).send('Method not allowed');

    const expected = crypto
      .createHmac('sha256', RAZORPAY_WEBHOOK_SECRET.value())
      .update(req.rawBody)
      .digest('hex');
    if (!safeEqualHex(expected, req.get('X-Razorpay-Signature'))) {
      return res.status(400).send('Invalid signature');
    }

    const event = req.body && req.body.event;
    const payment = req.body && req.body.payload && req.body.payload.payment && req.body.payload.payment.entity;
    if (event !== 'payment.captured' || !payment || !payment.order_id) {
      return res.status(200).send('Ignored');
    }

    try {
      await activatePayment(payment.order_id, payment.id, null);
      return res.status(200).send('OK');
    } catch (e) {
      // Orders not created by this app (no plan notes) are acknowledged so Razorpay stops retrying.
      if (e instanceof HttpsError && e.code === 'failed-precondition') {
        console.warn('Webhook ignored', payment.id, e.message);
        return res.status(200).send('Ignored');
      }
      console.error('Webhook activation failed', payment.id, e);
      return res.status(500).send('Retry later'); // Razorpay will retry
    }
  }
);

// ==================== MOBILE NUMBER LOGIN (free, no SMS) ====================
// Every account is a real Gmail + password. phoneIndex/{10 digits} = { uid, email } lets
// people log in with their mobile number instead. Nobody can read that index from the app;
// only these functions use it, so a number never reveals someone's Gmail.

const ADMIN_EMAIL = 'officialmanish730@gmail.com';
const WEB_API_KEY = 'AIzaSyCPuuyezUGDdRHY7VVESU_hcbJyH3iq2zs'; // public web key (same as index.html)

function normalizePhone(raw) {
  let d = String(raw || '').replace(/\D/g, '');
  if (d.length === 12 && d.startsWith('91')) d = d.slice(2);
  if (d.length === 11 && d.startsWith('0')) d = d.slice(1);
  return /^[6-9]\d{9}$/.test(d) ? d : null;
}

async function phoneLookup(digits) {
  const snap = await db.collection('phoneIndex').doc(digits).get();
  return snap.exists ? snap.data() : null;
}

// Firebase Auth REST API (talks to the emulator when running locally).
async function identityToolkit(method, body) {
  const host = process.env.FIREBASE_AUTH_EMULATOR_HOST;
  const base = host ? `http://${host}/identitytoolkit.googleapis.com` : 'https://identitytoolkit.googleapis.com';
  const res = await fetch(`${base}/v1/accounts:${method}?key=${WEB_API_KEY}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const json = await res.json().catch(() => ({}));
  return { ok: res.ok, json };
}

function maskEmail(email) {
  const [user, domain] = String(email).split('@');
  return `${user.slice(0, 2)}${'*'.repeat(Math.max(3, user.length - 2))}@${domain}`;
}

// Number + password → the account's Gmail, only if the password is right.
// The app then signs in normally with that Gmail and password.
exports.phoneLogin = onCall(async (request) => {
  const digits = normalizePhone(request.data && request.data.phone);
  const password = String((request.data && request.data.password) || '');
  if (!digits || password.length < 6) throw new HttpsError('invalid-argument', 'Number ya password galat hai.');
  const entry = await phoneLookup(digits);
  if (!entry) throw new HttpsError('not-found', 'Is number se koi account nahi mila.');
  const { ok, json } = await identityToolkit('signInWithPassword', { email: entry.email, password, returnSecureToken: false });
  if (!ok) {
    const code = (json.error && json.error.message) || '';
    if (code.startsWith('TOO_MANY_ATTEMPTS')) throw new HttpsError('resource-exhausted', 'Bahut baar galat koshish.');
    throw new HttpsError('permission-denied', 'Number ya password galat hai.');
  }
  return { email: entry.email };
});

// Forgot password by number: Firebase emails a reset link to the account's Gmail (free).
exports.phoneResetPassword = onCall(async (request) => {
  const digits = normalizePhone(request.data && request.data.phone);
  if (!digits) throw new HttpsError('invalid-argument', 'Sahi mobile number dalein.');
  const entry = await phoneLookup(digits);
  if (!entry) throw new HttpsError('not-found', 'Is number se koi account nahi mila.');
  const { ok } = await identityToolkit('sendOobCode', { requestType: 'PASSWORD_RESET', email: entry.email });
  if (!ok) throw new HttpsError('unavailable', 'Email nahi gaya, thodi der baad try karein.');
  return { hint: maskEmail(entry.email) };
});

// Contractor (with an active plan) adds a munshi by mobile number.
exports.addMunshiByPhone = onCall(async (request) => {
  const uid = request.auth && request.auth.uid;
  if (!uid) throw new HttpsError('unauthenticated', 'Login karein.');
  const owner = await db.collection('contractors').doc(uid).get();
  if (!owner.exists || planExpiry(owner.data()) < Date.now()) {
    throw new HttpsError('failed-precondition', 'Munshi login Pro plan mein hai.');
  }
  const digits = normalizePhone(request.data && request.data.phone);
  if (!digits) throw new HttpsError('invalid-argument', 'Sahi mobile number dalein.');
  const entry = await phoneLookup(digits);
  if (!entry) throw new HttpsError('not-found', 'Is number se account nahi bana. Munshi pehle app mein "Create New Account" kare.');
  if (entry.uid === uid) throw new HttpsError('invalid-argument', 'Apna number munshi nahi ban sakta.');
  const ref = db.collection('munshiIndex').doc(entry.email.toLowerCase());
  await db.runTransaction(async (t) => {
    const cur = await t.get(ref);
    if (cur.exists && cur.data().ownerUid !== uid) throw new HttpsError('already-exists', 'Yeh number pehle se kisi aur ka munshi hai.');
    t.set(ref, { ownerUid: uid, company: owner.data().company || '', addedAt: Date.now(), phone: digits });
  });
  return { ok: true };
});

// Last resort when someone has lost their Gmail too: the admin checks identity and sets a new password.
exports.adminResetPassword = onCall(async (request) => {
  const token = request.auth && request.auth.token;
  if (!token || token.email !== ADMIN_EMAIL || token.email_verified !== true) {
    throw new HttpsError('permission-denied', 'Admin only.');
  }
  const digits = normalizePhone(request.data && request.data.phone);
  const password = String((request.data && request.data.password) || '');
  if (!digits) throw new HttpsError('invalid-argument', 'Enter a 10-digit mobile number.');
  if (password.length < 6) throw new HttpsError('invalid-argument', 'Password must be at least 6 characters.');
  const entry = await phoneLookup(digits);
  if (!entry) throw new HttpsError('not-found', 'No account with this mobile number.');
  await admin.auth().updateUser(entry.uid, { password });
  await admin.auth().revokeRefreshTokens(entry.uid); // sign out other phones
  console.log('Admin reset password for', entry.uid);
  return { ok: true };
});
