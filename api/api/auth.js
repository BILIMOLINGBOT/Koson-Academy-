const crypto = require('crypto');
const admin = require('firebase-admin');

const MAX_AUTH_AGE_SECONDS = Number(process.env.AUTH_MAX_AGE_SECONDS) || 86400; // 24 soat
const MAX_FUTURE_SKEW_SECONDS = 300; // 5 daqiqa soat farqi
const USERNAME_RE = /^[a-zA-Z0-9_]{3,24}$/;

function initFirebaseAdmin() {
  if (admin.apps.length > 0) {
    return admin.app();
  }

  const rawJson =
    process.env.FIREBASE_SERVICE_ACCOUNT_JSON ||
    process.env.FIREBASE_SERVICE_ACCOUNT;

  let serviceAccount = null;

  if (rawJson) {
    serviceAccount = JSON.parse(rawJson);
    if (typeof serviceAccount.private_key === 'string') {
      serviceAccount.private_key = serviceAccount.private_key.replace(/\\n/g, '\n');
    }
  } else if (
    process.env.FIREBASE_PROJECT_ID &&
    process.env.FIREBASE_CLIENT_EMAIL &&
    process.env.FIREBASE_PRIVATE_KEY
  ) {
    serviceAccount = {
      project_id: process.env.FIREBASE_PROJECT_ID,
      client_email: process.env.FIREBASE_CLIENT_EMAIL,
      private_key: process.env.FIREBASE_PRIVATE_KEY.replace(/\\n/g, '\n'),
    };
  }

  if (
    !serviceAccount ||
    !serviceAccount.project_id ||
    !serviceAccount.client_email ||
    !serviceAccount.private_key
  ) {
    throw new Error('Firebase service account sozlamalari topilmadi yoki noto‘g‘ri.');
  }

  return admin.initializeApp({
    credential: admin.credential.cert(serviceAccount),
  });
}

function parseBody(req) {
  if (!req.body) return {};
  if (typeof req.body === 'object') return req.body;
  if (typeof req.body === 'string') {
    try {
      return JSON.parse(req.body);
    } catch {
      return null;
    }
  }
  return null;
}

function verifyTelegramInitData(initData, botToken) {
  if (!initData || typeof initData !== 'string') {
    return { ok: false, status: 400, error: 'initData yuborilmadi.' };
  }

  const params = new URLSearchParams(initData);
  const hash = params.get('hash');

  if (!hash || !/^[a-f0-9]{64}$/i.test(hash)) {
    return { ok: false, status: 400, error: 'hash topilmadi yoki formati noto‘g‘ri.' };
  }

  params.delete('hash');

  const dataCheckString = Array.from(params.entries())
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([key, value]) => `${key}=${value}`)
    .join('\n');

  const secretKey = crypto
    .createHmac('sha256', 'WebAppData')
    .update(botToken)
    .digest();

  const expectedHex = crypto
    .createHmac('sha256', secretKey)
    .update(dataCheckString)
    .digest('hex');

  const receivedBuf = Buffer.from(hash, 'hex');
  const expectedBuf = Buffer.from(expectedHex, 'hex');

  if (
    receivedBuf.length !== expectedBuf.length ||
    !crypto.timingSafeEqual(receivedBuf, expectedBuf)
  ) {
    return { ok: false, status: 401, error: 'Telegram imzosi noto‘g‘ri.' };
  }

  const authDateRaw = params.get('auth_date');
  const authDate = Number(authDateRaw);
  const nowSec = Math.floor(Date.now() / 1000);

  if (!authDateRaw || !Number.isInteger(authDate) || authDate <= 0) {
    return { ok: false, status: 401, error: 'auth_date noto‘g‘ri.' };
  }
  if (nowSec - authDate > MAX_AUTH_AGE_SECONDS) {
    return { ok: false, status: 401, error: 'Sessiya muddati tugagan. Ilovani qayta oching.' };
  }
  if (authDate - nowSec > MAX_FUTURE_SKEW_SECONDS) {
    return { ok: false, status: 401, error: 'auth_date vaqti noto‘g‘ri.' };
  }

  const userRaw = params.get('user');
  if (!userRaw) {
    return { ok: false, status: 400, error: 'Telegram user ma‘lumotlari topilmadi.' };
  }

  let tgUser;
  try {
    tgUser = JSON.parse(userRaw);
  } catch {
    return { ok: false, status: 400, error: 'Telegram user JSON noto‘g‘ri.' };
  }

  if (!tgUser || (typeof tgUser.id !== 'number' && typeof tgUser.id !== 'string')) {
    return { ok: false, status: 400, error: 'Telegram user.id topilmadi.' };
  }

  const uid = String(tgUser.id).trim();
  if (!/^\d+$/.test(uid)) {
    return { ok: false, status: 400, error: 'Telegram user.id noto‘g‘ri formatda.' };
  }

  return { ok: true, uid, tgUser };
}

async function ensureUserDocument(uid, tgUser) {
  const db = admin.firestore();
  const FieldValue = admin.firestore.FieldValue;
  const userRef = db.collection('users').doc(uid);

  const rawUsername = String(tgUser.username || '').replace(/^@+/, '').trim();
  const validUsername = USERNAME_RE.test(rawUsername) ? rawUsername.toLowerCase() : '';

  return db.runTransaction(async (tx) => {
    const userSnap = await tx.get(userRef);

    if (userSnap.exists) {
      const existing = userSnap.data() || {};
      return {
        id: uid,
        tgId: String(existing.tgId || uid),
        firstName: existing.firstName || '',
        lastName: existing.lastName || '',
        username: existing.username || '',
        photoUrl: existing.photoUrl || '',
        bannerUrl: existing.bannerUrl || '',
        bio: existing.bio || '',
        isVerified: Boolean(existing.isVerified ?? existing.verified),
        postsCount: Number(existing.postsCount) || 0,
        followersCount: Number(existing.followersCount) || 0,
        followingCount: Number(existing.followingCount) || 0,
      };
    }

    let assignedUsername = '';
    if (validUsername) {
      const unameRef = db.collection('usernames').doc(validUsername);
      const unameSnap = await tx.get(unameRef);
      if (!unameSnap.exists) {
        assignedUsername = validUsername;
        tx.set(unameRef, {
          uid,
          updatedAt: FieldValue.serverTimestamp(),
        });
      }
    }

    const firstName = String(tgUser.first_name || '').trim().slice(0, 50);
    const lastName = String(tgUser.last_name || '').trim().slice(0, 50);
    const photoUrl = String(tgUser.photo_url || '').trim();

    tx.set(userRef, {
      tgId: uid,
      firstName,
      lastName,
      fullNameLower: `${firstName} ${lastName}`.trim().toLowerCase(),
      username: assignedUsername,
      usernameLower: assignedUsername,
      photoUrl,
      bannerUrl: '',
      bio: '',
      isVerified: false,
      postsCount: 0,
      followersCount: 0,
      followingCount: 0,
      createdAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp(),
    });

    return {
      id: uid,
      tgId: uid,
      firstName,
      lastName,
      username: assignedUsername,
      photoUrl,
      bannerUrl: '',
      bio: '',
      isVerified: false,
      postsCount: 0,
      followersCount: 0,
      followingCount: 0,
    };
  });
}

module.exports = async function handler(req, res) {
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');

  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return res.status(405).json({ ok: false, error: 'Faqat POST so‘rov qabul qilinadi.' });
  }

  const botToken = process.env.TELEGRAM_BOT_TOKEN || process.env.BOT_TOKEN;
  if (!botToken) {
    console.error('[api/auth] TELEGRAM_BOT_TOKEN env o‘zgaruvchisi topilmadi.');
    return res.status(500).json({ ok: false, error: 'Server konfiguratsiya xatosi.' });
  }

  const body = parseBody(req);
  if (!body) {
    return res.status(400).json({ ok: false, error: 'So‘rov tanasi JSON formatida emas.' });
  }

  const verification = verifyTelegramInitData(body.initData, botToken);
  if (!verification.ok) {
    return res.status(verification.status).json({ ok: false, error: verification.error });
  }

  try {
    initFirebaseAdmin();

    const { uid, tgUser } = verification;
    const [customToken, user] = await Promise.all([
      admin.auth().createCustomToken(uid, { tgId: uid }),
      ensureUserDocument(uid, tgUser),
    ]);

    return res.status(200).json({
      ok: true,
      customToken,
      user,
    });
  } catch (err) {
    console.error('[api/auth] Server xatosi:', err);
    return res.status(500).json({ ok: false, error: 'Avtorizatsiya serverida xatolik yuz berdi.' });
  }
};
