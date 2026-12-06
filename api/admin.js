import crypto from 'crypto';
import admin from 'firebase-admin';

if (!admin.apps.length) {
  const rawServiceAccount = process.env.FIREBASE_SERVICE_ACCOUNT_JSON || '{}';
  const serviceAccount = JSON.parse(rawServiceAccount);
  if (serviceAccount.private_key) {
    serviceAccount.private_key = serviceAccount.private_key.replace(/\\n/g, '\n');
  }
  admin.initializeApp({
    credential: admin.credential.cert(serviceAccount),
  });
}

const db = admin.firestore();

// 1. Telegram WebApp initData HMAC-SHA256 tekshiruvi
function verifyTelegramInitData(initDataRaw, botToken) {
  if (!initDataRaw || !botToken) return null;

  const params = new URLSearchParams(initDataRaw);
  const hash = params.get('hash');
  if (!hash) return null;

  const authDate = Number(params.get('auth_date') || 0);
  const nowSec = Math.floor(Date.now() / 1000);
  if (!authDate || nowSec - authDate > 86400) return null;

  params.delete('hash');
  const dataCheckString = Array.from(params.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${k}=${v}`)
    .join('\n');

  const secretKey = crypto.createHmac('sha256', 'WebAppData').update(botToken).digest();
  const computedHash = crypto.createHmac('sha256', secretKey).update(dataCheckString).digest('hex');

  if (computedHash !== hash) return null;

  try {
    return JSON.parse(params.get('user') || '{}');
  } catch {
    return null;
  }
}

// 2. Vakolatli admin ekanligini serverda tekshirish
async function authenticateAdmin(req) {
  const initData = req.headers['x-telegram-init-data'] || '';
  const tgUser = verifyTelegramInitData(initData, process.env.BOT_TOKEN);

  if (!tgUser || !tgUser.id) {
    return {
      ok: false,
      status: 401,
      error: 'Telegram autentifikatsiyasi tasdiqlanmadi. Ilovani Telegram bot ichidan oching.',
    };
  }

  const adminId = String(tgUser.id);
  const envAdmins = (process.env.ADMIN_TELEGRAM_IDS || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

  let isAuthorized = envAdmins.includes(adminId);

  if (!isAuthorized) {
    const adminDoc = await db.collection('admins').doc(adminId).get();
    if (adminDoc.exists && adminDoc.data()?.active === true) {
      isAuthorized = true;
    }
  }

  if (!isAuthorized) {
    return {
      ok: false,
      status: 403,
      error: `Ruxsat rad etildi: Sizning ID (${adminId}) adminlar roʻyxatida yoʻq.`,
    };
  }

  return {
    ok: true,
    admin: {
      id: adminId,
      name: [tgUser.first_name, tgUser.last_name].filter(Boolean).join(' ').trim() || 'Admin',
      username: tgUser.username ? `@${tgUser.username}` : `@id${adminId}`,
    },
  };
}

// 3. UTC+5 bo'yicha Bugun (00:00) va Joriy Hafta (Dushanba 00:00) chegaralari
function getUtc5Boundaries() {
  const UTC5_MS = 5 * 60 * 60 * 1000;
  const nowUtc5 = new Date(Date.now() + UTC5_MS);

  const todayStartUtcMs =
    Date.UTC(nowUtc5.getUTCFullYear(), nowUtc5.getUTCMonth(), nowUtc5.getUTCDate(), 0, 0, 0, 0) -
    UTC5_MS;

  const dayOfWeek = nowUtc5.getUTCDay();
  const daysSinceMonday = (dayOfWeek + 6) % 7;
  const weekStartUtcMs = todayStartUtcMs - daysSinceMonday * 24 * 60 * 60 * 1000;

  return {
    todayStart: admin.firestore.Timestamp.fromMillis(todayStartUtcMs),
    weekStart: admin.firestore.Timestamp.fromMillis(weekStartUtcMs),
  };
}

function formatUtc5Date(ts) {
  if (!ts) return 'Nomaʼlum';
  const date = ts.toDate ? ts.toDate() : new Date(ts);
  if (Number.isNaN(date.getTime())) return 'Nomaʼlum';
  const utc5 = new Date(date.getTime() + 5 * 3600 * 1000);
  const dd = String(utc5.getUTCDate()).padStart(2, '0');
  const mm = String(utc5.getUTCMonth() + 1).padStart(2, '0');
  const yyyy = utc5.getUTCFullYear();
  const hh = String(utc5.getUTCHours()).padStart(2, '0');
  const min = String(utc5.getUTCMinutes()).padStart(2, '0');
  return `${dd}.${mm}.${yyyy} ${hh}:${min}`;
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');

  try {
    const auth = await authenticateAdmin(req);
    if (!auth.ok) {
      return res.status(auth.status).json({ ok: false, error: auth.error });
    }

    // GET SO'ROVLARI: stats | searchUsers | auditLogs
    if (req.method === 'GET') {
      const action = req.query.action || 'stats';

      // A. 10 TA REAL STATISTIKA
      if (action === 'stats') {
        const { todayStart, weekStart } = getUtc5Boundaries();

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
          db.collection('users').where('createdAt', '>=', todayStart).count().get(),
          db.collection('posts').where('createdAt', '>=', todayStart).count().get(),
          db.collection('comments').where('createdAt', '>=', todayStart).count().get(),
          db.collection('users').where('createdAt', '>=', weekStart).count().get(),
          db.collection('posts').where('createdAt', '>=', weekStart).count().get(),
          db.collection('comments').where('createdAt', '>=', weekStart).count().get(),
        ]);

        return res.status(200).json({
          ok: true,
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
          serverTimeUtc5: formatUtc5Date(new Date()),
        });
      }

      // B. FOYDALANUVCHILARNI SERVERDA QIDIRISH VA SAHIFALASH
      if (action === 'searchUsers') {
        const rawQ = String(req.query.q || '').trim();
        const limit = Math.min(Math.max(Number(req.query.limit) || 15, 1), 30);
        const offset = Math.max(Number(req.query.offset) || 0, 0);
        const usersMap = new Map();

        if (!rawQ) {
          // Eski hujjatlarda createdAt bo'lmasa ham barcha foydalanuvchilarni ko'rsatish
          const snap = await db.collection('users').limit(100).get();
          snap.docs.forEach((doc) => usersMap.set(doc.id, { id: doc.id, ...doc.data() }));
        } else {
          const cleanId = rawQ.replace(/^(@|id)/i, '');
          const qLower = rawQ.toLowerCase();
          const usernameQuery = qLower.startsWith('@') ? qLower : `@${qLower}`;

          const queries = [
            db.collection('users').doc(rawQ).get(),
            cleanId && cleanId !== rawQ ? db.collection('users').doc(cleanId).get() : null,
            /^\d+$/.test(cleanId)
              ? db.collection('users').where('telegramId', '==', cleanId).limit(5).get()
              : null,
            /^\d+$/.test(cleanId)
              ? db.collection('users').where('telegramId', '==', Number(cleanId)).limit(5).get()
              : null,
            db
              .collection('users')
              .where('usernameLower', '>=', usernameQuery)
              .where('usernameLower', '<=', usernameQuery + '\uf8ff')
              .limit(limit)
              .get(),
            db
              .collection('users')
              .where('nameLower', '>=', qLower)
              .where('nameLower', '<=', qLower + '\uf8ff')
              .limit(limit)
              .get(),
            // Eski (nameLower maydonsiz) foydalanuvchilarni ham topish uchun zaxira qidiruv
            db.collection('users').limit(100).get(),
          ].filter(Boolean);

          const results = await Promise.all(queries);
          results.forEach((r, idx) => {
            if (!r) return;
            if (typeof r.exists === 'boolean') {
              if (r.exists) usersMap.set(r.id, { id: r.id, ...r.data() });
            } else if (r.docs) {
              r.docs.forEach((doc) => {
                const d = doc.data();
                if (idx === results.length - 1) {
                  // Oxirgi zaxira qidiruvda matn mosligini tekshirish
                  const hay = [
                    doc.id,
                    d.telegramId,
                    d.name,
                    d.username,
                    d.handle,
                  ]
                    .filter(Boolean)
                    .join(' ')
                    .toLowerCase();
                  if (!hay.includes(qLower) && !hay.includes(cleanId.toLowerCase())) return;
                }
                usersMap.set(doc.id, { id: doc.id, ...d });
              });
            }
          });
        }

        const allMatched = Array.from(usersMap.values()).sort((a, b) => {
          const ta = a.createdAt?.toMillis ? a.createdAt.toMillis() : 0;
          const tb = b.createdAt?.toMillis ? b.createdAt.toMillis() : 0;
          return tb - ta;
        });

        const pagedUsers = allMatched.slice(offset, offset + limit);
        const hasMore = offset + limit < allMatched.length;

        const enrichedUsers = await Promise.all(
          pagedUsers.map(async (u) => {
            let postsCount = typeof u.postsCount === 'number' ? u.postsCount : 0;
            if (typeof u.postsCount !== 'number') {
              const pCountSnap = await db
                .collection('posts')
                .where('authorId', '==', String(u.id))
                .count()
                .get();
              postsCount = pCountSnap.data().count;
            }
            return {
              id: String(u.id),
              telegramId: String(u.telegramId || u.id),
              name: u.name || 'Foydalanuvchi',
              username: u.username || u.handle || `@id${u.id}`,
              photoUrl: u.photoUrl || '',
              verified: Boolean(u.verified),
              createdAtFormatted: formatUtc5Date(u.createdAt),
              postsCount,
            };
          })
        );

        return res.status(200).json({
          ok: true,
          users: enrichedUsers,
          nextOffset: hasMore ? offset + limit : null,
        });
      }

      // C. AUDIT JURNALI TARIXI
      if (action === 'auditLogs') {
        const snap = await db
          .collection('audit_logs')
          .orderBy('timestamp', 'desc')
          .limit(20)
          .get();

        const logs = snap.docs.map((doc) => {
          const d = doc.data();
          return {
            id: doc.id,
            adminId: d.adminId,
            adminName: d.adminName || 'Admin',
            targetUserId: d.targetUserId,
            targetUserName: d.targetUserName || '',
            targetUsername: d.targetUsername || '',
            action: d.action,
            timeFormatted: formatUtc5Date(d.timestamp),
          };
        });

        return res.status(200).json({ ok: true, logs });
      }

      return res.status(400).json({ ok: false, error: 'Notoʻgʻri action parametri.' });
    }

    // POST SO'ROVI: TASDIQLASH BELGISINI BERISH YOKI OLIB TASHLASH
    if (req.method === 'POST') {
      const { action, targetUserId, verified } = req.body || {};

      if (action !== 'setVerified' || !targetUserId || typeof verified !== 'boolean') {
        return res.status(400).json({ ok: false, error: 'Notoʻgʻri soʻrov maʼlumotlari.' });
      }

      const userRef = db.collection('users').doc(String(targetUserId));
      const userSnap = await userRef.get();

      if (!userSnap.exists) {
        return res.status(404).json({ ok: false, error: 'Foydalanuvchi bazada topilmadi.' });
      }

      const userData = userSnap.data();
      const batch = db.batch();

      batch.update(userRef, {
        verified,
        verifiedAt: verified ? admin.firestore.FieldValue.serverTimestamp() : null,
        verifiedBy: verified ? auth.admin.id : null,
      });

      const [userPostsSnap, userCommentsSnap] = await Promise.all([
        db.collection('posts').where('authorId', '==', String(targetUserId)).limit(200).get(),
        db.collection('comments').where('authorId', '==', String(targetUserId)).limit(200).get(),
      ]);

      userPostsSnap.docs.forEach((doc) => {
        batch.update(doc.ref, { authorVerified: verified });
      });

      userCommentsSnap.docs.forEach((doc) => {
        batch.update(doc.ref, { authorVerified: verified });
      });

      const auditRef = db.collection('audit_logs').doc();
      batch.set(auditRef, {
        adminId: auth.admin.id,
        adminName: auth.admin.name,
        adminUsername: auth.admin.username,
        targetUserId: String(targetUserId),
        targetUserName: userData.name || 'Foydalanuvchi',
        targetUsername: userData.username || userData.handle || `@id${targetUserId}`,
        action: verified ? 'GRANT_VERIFIED' : 'REVOKE_VERIFIED',
        previousValue: Boolean(userData.verified),
        newValue: verified,
        timestamp: admin.firestore.FieldValue.serverTimestamp(),
      });

      await batch.commit();

      return res.status(200).json({
        ok: true,
        targetUserId: String(targetUserId),
        verified,
      });
    }

    return res.status(405).json({ ok: false, error: 'Method ruxsat etilmagan.' });
  } catch (err) {
    console.error('Admin API Error:', err);
    return res.status(500).json({ ok: false, error: `Server xatosi: ${err.message || err}` });
  }
}
