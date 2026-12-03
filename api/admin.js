const crypto = require('crypto');
const admin = require('firebase-admin');

if (!admin.apps.length) {
  const serviceAccount = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT || '{}');
  admin.initializeApp({
    credential: admin.credential.cert(serviceAccount)
  });
}

const db = admin.firestore();

// Telegram initData imzosini serverda tekshirish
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

  if (calculatedHash !== hash) return null;

  const authDate = Number(params.get('auth_date') || 0);
  if (authDate && Math.floor(Date.now() / 1000) - authDate > 86400) {
    return null; // 24 soatdan eski sessiyani rad etish
  }

  try {
    return JSON.parse(params.get('user') || 'null');
  } catch {
    return null;
  }
}

// Vakolatli admin ekanligini tekshirish
async function authorizeAdmin(req) {
  const initData = req.headers['x-telegram-init-data'] || req.body?.initData || '';
  const tgUser = verifyTelegramInitData(initData, process.env.BOT_TOKEN);

  if (!tgUser || !tgUser.id) {
    return { ok: false, status: 401, error: 'Telegram autentifikatsiyasi tasdiqlanmadi' };
  }

  const uid = String(tgUser.id);
  const envAdmins = (process.env.ADMIN_IDS || '')
    .split(',')
    .map(id => id.trim())
    .filter(Boolean);

  let isAdmin = envAdmins.includes(uid);

  if (!isAdmin) {
    const userDoc = await db.collection('users').doc(uid).get();
    if (userDoc.exists && userDoc.data()?.role === 'admin') {
      isAdmin = true;
    }
  }

  if (!isAdmin) {
    return { ok: false, status: 403, error: 'Sizda admin huquqi mavjud emas' };
  }

  return {
    ok: true,
    admin: {
      id: uid,
      name: [tgUser.first_name, tgUser.last_name].filter(Boolean).join(' ') || `Admin ${uid}`,
      username: tgUser.username ? `@${tgUser.username}` : ''
    }
  };
}

// UTC+5 (O'zbekiston vaqti) bo'yicha bugun 00:00 va haftaning dushanba 00:00 nuqtalari
function getUzTimeBounds() {
  const OFFSET_MS = 5 * 60 * 60 * 1000;
  const nowUtc = Date.now();
  const uzNow = new Date(nowUtc + OFFSET_MS);

  const todayStartUtcMs =
    Date.UTC(uzNow.getUTCFullYear(), uzNow.getUTCMonth(), uzNow.getUTCDate(), 0, 0, 0, 0) - OFFSET_MS;

  const dayOfWeek = uzNow.getUTCDay(); // 0 = Yakshanba, 1 = Dushanba
  const daysSinceMonday = (dayOfWeek + 6) % 7;
  const weekStartUtcMs = todayStartUtcMs - daysSinceMonday * 24 * 60 * 60 * 1000;

  return {
    todayStartMs: todayStartUtcMs,
    todayStartTs: admin.firestore.Timestamp.fromMillis(todayStartUtcMs),
    weekStartMs: weekStartUtcMs,
    weekStartTs: admin.firestore.Timestamp.fromMillis(weekStartUtcMs)
  };
}

// Timestamp va numeric (ms) formatdagi createdAt maydonlarini birgalikda sanash
async function countSince(queryRef, startTs, startMs) {
  const [tsSnap, numSnap] = await Promise.all([
    queryRef.where('createdAt', '>=', startTs).count().get(),
    queryRef.where('createdAt', '>=', startMs).count().get()
  ]);
  return (tsSnap.data().count || 0) + (numSnap.data().count || 0);
}

// 10 ta real-vaqt statistikani hisoblash
async function getDashboardStats() {
  const { todayStartTs, todayStartMs, weekStartTs, weekStartMs } = getUzTimeBounds();

  const usersCol = db.collection('users');
  const postsCol = db.collection('posts');
  // collectionGroup('comments') ham top-level "comments", ham "posts/{id}/comments" subcollectionlarni qamrab oladi
  const commentsGroup = db.collectionGroup('comments');
  const viewsCol = db.collection('views');

  const [
    totalUsersSnap,
    totalPostsSnap,
    totalCommentsSnap,
    uniqueViewsSnap,
    todayUsers,
    todayPosts,
    todayComments,
    weekUsers,
    weekPosts,
    weekComments
  ] = await Promise.all([
    usersCol.count().get(),
    postsCol.count().get(),
    commentsGroup.count().get(),
    viewsCol.count().get(),
    countSince(usersCol, todayStartTs, todayStartMs),
    countSince(postsCol, todayStartTs, todayStartMs),
    countSince(commentsGroup, todayStartTs, todayStartMs),
    countSince(usersCol, weekStartTs, weekStartMs),
    countSince(postsCol, weekStartTs, weekStartMs),
    countSince(commentsGroup, weekStartTs, weekStartMs)
  ]);

  let totalViews = uniqueViewsSnap.data().count || 0;

  // Agar "views" kolleksiyasi hali bo'sh bo'lsa va post hujjatlarida "views" maydoni yuritilgan bo'lsa
  if (totalViews === 0) {
    try {
      const sumSnap = await postsCol.aggregate({ total: admin.firestore.AggregateField.sum('views') }).get();
      totalViews = Number(sumSnap.data().total || 0);
    } catch {
      totalViews = 0;
    }
  }

  return {
    totalUsers: totalUsersSnap.data().count || 0,
    totalPosts: totalPostsSnap.data().count || 0,
    totalComments: totalCommentsSnap.data().count || 0,
    totalViews,
    todayUsers,
    todayPosts,
    todayComments,
    weekUsers,
    weekPosts,
    weekComments,
    generatedAt: Date.now()
  };
}

function formatUserDoc(doc, postsCount = 0) {
  const d = doc.data() || {};
  let createdAtMs = null;
  if (d.createdAt?.toMillis) createdAtMs = d.createdAt.toMillis();
  else if (typeof d.createdAt === 'number') createdAtMs = d.createdAt;
  else if (typeof d.createdAt === 'string') createdAtMs = Date.parse(d.createdAt) || null;

  const rawUsername = (d.username || d.handle || '').replace(/^@/, '');
  return {
    id: doc.id,
    telegramId: String(d.telegramId || d.tgId || doc.id),
    name: d.name || [d.firstName, d.lastName].filter(Boolean).join(' ') || 'Foydalanuvchi',
    username: rawUsername ? `@${rawUsername}` : '',
    photoUrl: d.photoUrl || d.photo_url || '',
    verified: Boolean(d.verified),
    createdAt: createdAtMs,
    postsCount
  };
}

// Foydalanuvchilarni samarali qidirish va sahifalash
async function searchUsers({ q = '', limit = 15, cursor = '' }) {
  const pageSize = Math.min(Math.max(Number(limit) || 15, 1), 30);
  const raw = String(q || '').trim();
  const usersCol = db.collection('users');

  // Qidiruv bo'sh bo'lsa: oxirgi ro'yxatdan o'tganlarni sahifalab yuklash
  if (!raw) {
    let query = usersCol.orderBy('createdAt', 'desc').limit(pageSize + 1);
    if (cursor) {
      const cursorSnap = await usersCol.doc(cursor).get();
      if (cursorSnap.exists) {
        query = usersCol.orderBy('createdAt', 'desc').startAfter(cursorSnap).limit(pageSize + 1);
      }
    }

    let snap;
    try {
      snap = await query.get();
    } catch {
      // Agar ayrim hujjatlarda createdAt bo'lmasa fallback
      snap = await usersCol.limit(pageSize + 1).get();
    }

    const hasMore = snap.docs.length > pageSize;
    const docs = snap.docs.slice(0, pageSize);
    const nextCursor = hasMore && docs.length ? docs[docs.length - 1].id : null;

    const users = await Promise.all(
      docs.map(async doc => {
        const pCount = await db.collection('posts').where('authorId', '==', doc.id).count().get();
        return formatUserDoc(doc, pCount.data().count || 0);
      })
    );

    return { users, hasMore, nextCursor };
  }

  // Qidiruv so'rovi kiritilganda: ID, Telegram ID, @username va Ism bo'yicha parallel qidirish
  const qLower = raw.toLowerCase();
  const qNoAt = qLower.replace(/^@/, '');
  const qCap = qLower.charAt(0).toUpperCase() + qLower.slice(1);

  const queries = [
    usersCol.doc(raw).get(),
    usersCol.where('telegramId', '==', raw).limit(10).get(),
    usersCol.where('usernameLower', '>=', qNoAt).where('usernameLower', '<=', qNoAt + '\uf8ff').limit(15).get(),
    usersCol.where('username', '>=', qNoAt).where('username', '<=', qNoAt + '\uf8ff').limit(15).get(),
    usersCol.where('username', '>=', `@${qNoAt}`).where('username', '<=', `@${qNoAt}\uf8ff`).limit(15).get(),
    usersCol.where('nameLower', '>=', qLower).where('nameLower', '<=', qLower + '\uf8ff').limit(15).get(),
    usersCol.where('name', '>=', raw).where('name', '<=', raw + '\uf8ff').limit(15).get(),
    usersCol.where('name', '>=', qCap).where('name', '<=', qCap + '\uf8ff').limit(15).get()
  ];

  if (/^\d+$/.test(raw)) {
    queries.push(usersCol.where('telegramId', '==', Number(raw)).limit(10).get());
  }

  const results = await Promise.allSettled(queries);
  const docMap = new Map();

  for (const res of results) {
    if (res.status !== 'fulfilled' || !res.value) continue;
    const val = res.value;
    if (typeof val.exists === 'boolean') {
      if (val.exists) docMap.set(val.id, val);
    } else if (Array.isArray(val.docs)) {
      for (const d of val.docs) docMap.set(d.id, d);
    }
  }

  // Katta-kichik harflarni farqlamasdan yakuniy filtrlash
  const matchedDocs = Array.from(docMap.values()).filter(doc => {
    const d = doc.data() || {};
    const idStr = doc.id.toLowerCase();
    const tgIdStr = String(d.telegramId || d.tgId || '').toLowerCase();
    const uname = String(d.username || d.handle || '').toLowerCase();
    const fullName = String(d.name || `${d.firstName || ''} ${d.lastName || ''}`).toLowerCase();
    return (
      idStr.includes(qLower) ||
      tgIdStr.includes(qLower) ||
      uname.includes(qNoAt) ||
      fullName.includes(qLower)
    );
  });

  const sliced = matchedDocs.slice(0, pageSize);
  const users = await Promise.all(
    sliced.map(async doc => {
      const pCount = await db.collection('posts').where('authorId', '==', doc.id).count().get();
      return formatUserDoc(doc, pCount.data().count || 0);
    })
  );

  return { users, hasMore: false, nextCursor: null };
}

// Tasdiqlash belgisini (✓) berish yoki olib tashlash + Audit jurnaliga yozish
async function setVerification({ adminUser, targetUserId, verified }) {
  const uid = String(targetUserId || '').trim();
  if (!uid) throw new Error('Foydalanuvchi ID ko‘rsatilmagan');

  const userRef = db.collection('users').doc(uid);
  const userSnap = await userRef.get();
  if (!userSnap.exists) throw new Error('Foydalanuvchi bazada topilmadi');

  const userData = userSnap.data() || {};
  const nextVerified = Boolean(verified);
  const nameLower = String(userData.name || userData.firstName || '').toLowerCase();
  const usernameLower = String(userData.username || userData.handle || '').replace(/^@/, '').toLowerCase();

  await userRef.update({
    verified: nextVerified,
    verifiedAt: nextVerified ? admin.firestore.FieldValue.serverTimestamp() : null,
    verifiedBy: nextVerified ? adminUser.id : null,
    ...(nameLower ? { nameLower } : {}),
    ...(usernameLower ? { usernameLower } : {})
  });

  // Foydalanuvchining mavjud postlaridagi authorVerified maydonini ham yangilash
  const userPostsSnap = await db.collection('posts').where('authorId', '==', uid).limit(450).get();
  if (!userPostsSnap.empty) {
    const batch = db.batch();
    userPostsSnap.docs.forEach(pDoc => {
      batch.update(pDoc.ref, { authorVerified: nextVerified });
    });
    await batch.commit();
  }

  // Audit jurnaliga yozish
  await db.collection('admin_logs').add({
    adminId: adminUser.id,
    adminName: adminUser.name,
    targetUserId: uid,
    targetUserName: userData.name || userData.firstName || 'Foydalanuvchi',
    targetUsername: userData.username ? `@${String(userData.username).replace(/^@/, '')}` : '',
    action: nextVerified ? 'VERIFY_GRANTED' : 'VERIFY_REVOKED',
    createdAt: admin.firestore.FieldValue.serverTimestamp(),
    timestampMs: Date.now()
  });

  const updatedSnap = await userRef.get();
  const pCount = await db.collection('posts').where('authorId', '==', uid).count().get();
  return formatUserDoc(updatedSnap, pCount.data().count || 0);
}

// Audit tarixini yuklash
async function getAuditLogs() {
  const snap = await db
    .collection('admin_logs')
    .orderBy('timestampMs', 'desc')
    .limit(20)
    .get();

  return snap.docs.map(doc => {
    const d = doc.data() || {};
    return {
      id: doc.id,
      adminId: d.adminId || '',
      adminName: d.adminName || '',
      targetUserId: d.targetUserId || '',
      targetUserName: d.targetUserName || 'Foydalanuvchi',
      targetUsername: d.targetUsername || '',
      action: d.action || '',
      timestampMs: d.timestampMs || (d.createdAt?.toMillis ? d.createdAt.toMillis() : Date.now())
    };
  });
}

module.exports = async function handler(req, res) {
  res.setHeader('Content-Type', 'application/json');

  const auth = await authorizeAdmin(req);
  if (!auth.ok) {
    return res.status(auth.status).json({ ok: false, error: auth.error });
  }

  try {
    if (req.method === 'GET') {
      const action = req.query.action || 'dashboard';
      if (action === 'stats') {
        const stats = await getDashboardStats();
        return res.status(200).json({ ok: true, stats });
      }
      if (action === 'searchUsers') {
        const result = await searchUsers({
          q: req.query.q || '',
          limit: req.query.limit || 15,
          cursor: req.query.cursor || ''
        });
        return res.status(200).json({ ok: true, ...result });
      }
      if (action === 'auditLogs') {
        const logs = await getAuditLogs();
        return res.status(200).json({ ok: true, logs });
      }

      const [stats, usersData, logs] = await Promise.all([
        getDashboardStats(),
        searchUsers({ limit: 15 }),
        getAuditLogs()
      ]);
      return res.status(200).json({
        ok: true,
        admin: auth.admin,
        stats,
        ...usersData,
        logs
      });
    }

    if (req.method === 'POST') {
      const { action, targetUserId, verified } = req.body || {};
      if (action === 'setVerification') {
        const user = await setVerification({
          adminUser: auth.admin,
          targetUserId,
          verified
        });
        const logs = await getAuditLogs();
        return res.status(200).json({ ok: true, user, logs });
      }
      return res.status(400).json({ ok: false, error: 'Nomaʼlum amal' });
    }

    return res.status(405).json({ ok: false, error: 'Method Not Allowed' });
  } catch (err) {
    console.error('Admin API xatosi:', err);
    return res.status(500).json({ ok: false, error: err.message || 'Server xatosi yuz berdi' });
  }
};
