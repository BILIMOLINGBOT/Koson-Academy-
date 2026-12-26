// api/auth.js — Vercel Serverless Function (Node.js 18+)
// POST /api/auth { initData } -> { ok: true, user, customToken }
// customToken UID = Telegram ID (Firestore/Storage qoidalari: request.auth.uid == muallif)

import admin from 'firebase-admin';
import crypto from 'crypto';

const MAX_INIT_AGE_SEC = 86400; // 24 soat

function getFirebaseAdmin() {
  if (!admin.apps.length) {
    const raw = process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
    if (!raw) {
      throw new Error('FIREBASE_SERVICE_ACCOUNT_JSON env o‘zgaruvchisi topilmadi');
    }
    const serviceAccount = JSON.parse(raw);
    if (serviceAccount.private_key) {
      serviceAccount.private_key = serviceAccount.private_key.replace(/\\n/g, '\n');
    }
    admin.initializeApp({
      credential: admin.credential.cert(serviceAccount)
    });
  }
  return admin;
}

function verifyInitData(initData, botToken) {
  if (typeof initData !== 'string' || !initData.trim()) {
    throw new Error('initData yuborilmadi');
  }

  const params = new URLSearchParams(initData);
  const hash = params.get('hash');
  if (!hash || !/^[0-9a-f]{64}$/i.test(hash)) {
    throw new Error('initData hash formati noto‘g‘ri');
  }
  params.delete('hash');

  const dataCheckString = [...params.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${k}=${v}`)
    .join('\n');

  const secret = crypto.createHmac('sha256', 'WebAppData').update(botToken).digest();
  const calc = crypto.createHmac('sha256', secret).update(dataCheckString).digest('hex');

  const a = Buffer.from(hash, 'hex');
  const b = Buffer.from(calc, 'hex');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    throw new Error('initData imzo xato');
  }

  const authDate = Number(params.get('auth_date'));
  const nowSec = Math.floor(Date.now() / 1000);
  if (!Number.isFinite(authDate) || nowSec - authDate > MAX_INIT_AGE_SEC || authDate > nowSec + 60) {
    throw new Error('initData muddati tugagan');
  }

  const rawUser = params.get('user');
  if (!rawUser) {
    throw new Error('initData ichida user topilmadi');
  }
  const user = JSON.parse(rawUser);
  if (!user?.id) {
    throw new Error('Telegram user.id topilmadi');
  }
  return user;
}

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({ ok: false, error: 'Method Not Allowed' });
  }

  const botToken = process.env.BOT_TOKEN || process.env.TELEGRAM_BOT_TOKEN;
  if (!botToken) {
    console.error('BOT_TOKEN / TELEGRAM_BOT_TOKEN env sozlanmagan');
    return res.status(500).json({ ok: false, error: 'Server konfiguratsiya xatosi' });
  }

  let body = req.body || {};
  if (typeof body === 'string') {
    try {
      body = JSON.parse(body);
    } catch {
      return res.status(400).json({ ok: false, error: 'JSON formati noto‘g‘ri' });
    }
  }

  let user;
  try {
    user = verifyInitData(body?.initData, botToken);
  } catch (e) {
    return res.status(401).json({ ok: false, error: String(e.message || e) });
  }

  try {
    const uid = String(user.id);
    const firebaseAdmin = getFirebaseAdmin();
    const customToken = await firebaseAdmin.auth().createCustomToken(uid);
    return res.status(200).json({ ok: true, user, customToken });
  } catch (e) {
    console.error('customToken yaratishda xatolik:', e);
    return res.status(500).json({ ok: false, error: 'Token yaratishda server xatosi' });
  }
}
