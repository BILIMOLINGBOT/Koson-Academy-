import crypto from 'crypto';
import { initializeApp, cert, getApps, getApp } from 'firebase-admin/app';
import { getFirestore, FieldValue, Timestamp } from 'firebase-admin/firestore';

function getDb() {
  if (!getApps().length) {
    const rawSa = (process.env.FIREBASE_SERVICE_ACCOUNT || '').trim();
    let initialized = false;

    if (rawSa.startsWith('{')) {
      try {
        const serviceAccount = JSON.parse(rawSa);
        if (serviceAccount.project_id && serviceAccount.private_key) {
          serviceAccount.private_key = serviceAccount.private_key.replace(/\\n/g, '\n');
          initializeApp({ credential: cert(serviceAccount) });
          initialized = true;
        }
      } catch {}
    }

    if (!initialized) {
      initializeApp({
        credential: cert({
          projectId: process.env.FIREBASE_PROJECT_ID || 'bilimilova-64833',
          clientEmail: process.env.FIREBASE_CLIENT_EMAIL,
          privateKey: (process.env.FIREBASE_PRIVATE_KEY || '').replace(/\\n/g, '\n'),
        }),
      });
    }
  }
  return getFirestore(getApp());
}

function verifyTelegramInitData(initData, botToken) {
  if (!initData || !botToken) return null;
  const params = new URLSearchParams(initData);
  const hash = params.get('hash');
  if (!hash) return null;

  params.delete('hash');
  const dataCheckString = Array.from(params.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${k}=${v}`)
    .join('\n');

  const secretKey = crypto.createHmac('sha256', 'WebAppData').update(botToken).digest();
  const calculatedHash = crypto.createHmac('sha256', secretKey).update(dataCheckString).digest('hex');

  const hashBuf = Buffer.from(hash, 'hex');
  const calcBuf = Buffer.from(calculatedHash, 'hex');
  if (hashBuf.length !== calcBuf.length || !crypto.timingSafeEqual(hashBuf, calcBuf)) {
    return null;
  }

  const userRaw = params.get('user');
  if (!userRaw) return null;
  try {
    return JSON.parse(userRaw);
  } catch {
    return null;
  }
}

function getAdminIds() {
  return (process.env.ADMIN_IDS || '')
    .split(',')
    .map((id) => id.trim())
    .filter(Boolean);
}

function getUtc5Boundaries() {
  const offsetMs = 5 * 60 * 60 * 1000;
  const nowUtc = Date.now();
  const nowUtc5 = new Date(nowUtc + offsetMs);

  const todayStartUtc5 = Date.UTC(
    nowUtc5.getUTCFullYear(),
    nowUtc5.getUTCMonth(),
    nowUtc5.getUTCDate(),
    0, 0, 0, 0
  );
  const todayStart = new Date(todayStartUtc5 - offsetMs);

  const dayOfWeek = nowUtc5.getUTCDay();
  const diffFromMonday = (dayOfWeek + 6) % 7;
  const weekStart = new Date(todayStart.getTime() - diffFromMonday * 24 * 60 * 60 * 1000);

  const hh = String(nowUtc5.getUTCHours()).padStart(2, '0');
  const mm = String(nowUtc5.getUTCMinutes()).padStart(2, '0');

  return {
    todayTimestamp: Timestamp.fromDate(todayStart),
    weekTimestamp: Timestamp.fromDate(weekStart),
    serverTimeUtc5: `${hh}:${mm} UTC+5`,
  };
}

function formatUtc5Date(ts) {
  if (!ts) return '—';
  const date = ts.toDate ? ts.toDate() : new Date(ts);
  if (Number.isNaN(date.getTime())) return '—';
  const d = new Date(date.getTime() + 5 * 60 * 60 * 1000);
  const dd = String(d.getUTCDate()).padStart(2, '0');
  const mm = String(d.getUTCMonth() + 1).padStart(2, '0');
  const yyyy = d.getUTCFullYear();
  const hh = String(d.getUTCHours()).padStart(2, '0');
  const min = String(d.getUTCMinutes()).padStart(2, '0');
  return `${dd}.${mm}.${yyyy} ${hh}:${min}`;
}

export default async function handler(req, res) {
  try {
    const initData = req.headers['x-telegram-init-data'] || '';
    const botToken = process.env.BOT_TOKEN || process.env.TELEGRAM_BOT_TOKEN;
    const tgUser = verifyTelegramInitData(initData, botToken);

    if (!tgUser?.id) {
      return res.status(401).json({ ok: false, error: 'Telegram sessiyasi tasdiqlanmadi' });
    }

    const telegramId = String(tgUser.id);
    const adminIds = getAdminIds();
    const isAdmin = adminIds.includes(telegramId);

    const action = req.method === 'GET' ? req.query.action : req.body?.action;

    if (action === 'check') {
      return res.status(200).json({ ok: true, isAdmin });
    }

    if (!isAdmin) {
      return res.status(403).json({ ok: false, error: 'Sizda admin huquqi mavjud emas' });
    }

    const db = getDb();

    if (req.method === 'GET' && action === 'stats') {
      const { todayTimestamp, weekTimestamp, serverTimeUtc5 } = getUtc5Boundaries();

      const [
        totalUsersSnap,
        totalPostsSnap,
        totalCommentsSnap,
        totalViewsSnap,
        todayUsersSnap,
        todayPostsSnap,
        todayCommentsSnap,
        weekUsersSnap,
        weekPostsSnap,
        weekCommentsSnap,
      ] = await Promise.all([
        db.collection('users').count().get(),
        db.collection('posts').count().get(),
        db.collection('comments').count().get(),
        db.collection('views').count().get(),
        db.collection('users').where('createdAt', '>=', todayTimestamp).count().get(),
        db.collection('posts').where('createdAt', '>=', todayTimestamp).count().get(),
        db.collection('comments').where('createdAt', '>=', todayTimestamp).count().get(),
        db.collection('users').where('createdAt', '>=', weekTimestamp).count().get(),
        db.collection('posts').where('createdAt', '>=', weekTimestamp).count().get(),
        db.collection('comments').where('createdAt', '>=', weekTimestamp).count().get(),
      ]);

      return res.status(200).json({
        ok: true,
        serverTimeUtc5,
        stats: {
          totalUsers: totalUsersSnap.data().count,
          totalPosts: totalPostsSnap.data().count,
          totalComments: totalCommentsSnap.data().count,
          totalViews: totalViewsSnap.data().count,
          todayUsers: todayUsersSnap.data().count,
          todayPosts: todayPostsSnap.data().count,
          todayComments: todayCommentsSnap.data().count,
          weekUsers: weekUsersSnap.data().count,
          weekPosts: weekPostsSnap.data().count,
          weekComments: weekCommentsSnap.data().count,
        },
      });
    }

    if (req.method === 'GET' && action === 'searchUsers') {
      const q = String(req.query.q || '').trim().toLowerCase();
      const pageLimit = Math.min(Math.max(Number(req.query.limit) || 15, 1), 50);
      const offset = Number(req.query.cursor || 0);

      const snap = await db.collection('users').orderBy('createdAt', 'desc').limit(300).get();
      let users = snap.docs.map((docSnap) => {
        const d = docSnap.data();
        return {
          id: docSnap.id,
          telegramId: String(d.telegramId || docSnap.id),
          name: d.name || 'Foydalanuvchi',
          username: d.username || `@id${docSnap.id}`,
          photoUrl: d.photoUrl || '',
          verified: Boolean(d.verified),
          postsCount: Number(d.postsCount || 0),
          createdAtFormatted: formatUtc5Date(d.createdAt),
        };
      });

      if (q) {
        users = users.filter(
          (u) =>
            u.name.toLowerCase().includes(q) ||
            u.username.toLowerCase().includes(q) ||
            u.telegramId.toLowerCase().includes(q) ||
            u.id.toLowerCase().includes(q)
        );
      }

      const slice = users.slice(offset, offset + pageLimit);
      const nextCursor = offset + pageLimit < users.length ? String(offset + pageLimit) : null;

      return res.status(200).json({ ok: true, users: slice, nextCursor });
    }

    if (req.method === 'GET' && action === 'auditLogs') {
      const snap = await db.collection('auditLogs').orderBy('createdAt', 'desc').limit(25).get();
      const logs = snap.docs.map((docSnap) => {
        const d = docSnap.data();
        return {
          id: docSnap.id,
          action: d.action || '',
          adminId: String(d.adminId || ''),
          targetUserId: String(d.targetUserId || ''),
          targetUserName: d.targetUserName || '',
          targetUsername: d.targetUsername || '',
          timeFormatted: formatUtc5Date(d.createdAt),
        };
      });

      return res.status(200).json({ ok: true, logs });
    }

    if (req.method === 'POST' && action === 'setVerified') {
      const targetUserId = String(req.body?.targetUserId || '').trim();
      const verified = Boolean(req.body?.verified);

      if (!targetUserId) {
        return res.status(400).json({ ok: false, error: 'Foydalanuvchi ID koʻrsatilmagan' });
      }

      const userRef = db.collection('users').doc(targetUserId);
      const userSnap = await userRef.get();
      if (!userSnap.exists) {
        return res.status(404).json({ ok: false, error: 'Foydalanuvchi topilmadi' });
      }

      const userData = userSnap.data();
      const batch = db.batch();

      batch.update(userRef, { verified });

      const postsSnap = await db.collection('posts').where('authorId', '==', targetUserId).get();
      postsSnap.docs.forEach((p) => {
        batch.update(p.ref, { authorVerified: verified });
      });

      const commentsSnap = await db.collection('comments').where('authorId', '==', targetUserId).get();
      commentsSnap.docs.forEach((c) => {
        batch.update(c.ref, { authorVerified: verified });
      });

      const auditRef = db.collection('auditLogs').doc();
      batch.set(auditRef, {
        action: verified ? 'GRANT_VERIFIED' : 'REVOKE_VERIFIED',
        adminId: telegramId,
        targetUserId,
        targetUserName: userData.name || 'Foydalanuvchi',
        targetUsername: userData.username || `@id${targetUserId}`,
        createdAt: FieldValue.serverTimestamp(),
      });

      await batch.commit();
      return res.status(200).json({ ok: true });
    }

    return res.status(400).json({ ok: false, error: 'Notoʻgʻri soʻrov turi' });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message || 'Server xatosi' });
  }
}
