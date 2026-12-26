// server.js — Node.js 18+ (express, cookie-parser, firebase-admin, multer)
const crypto = require('crypto');
const express = require('express');
const cookieParser = require('cookie-parser');
const multer = require('multer');
const admin = require('firebase-admin');

if (!admin.apps.length) {
  admin.initializeApp({
    credential: admin.credential.applicationDefault()
  });
}
const db = admin.firestore();
const { FieldValue, Timestamp } = admin.firestore;
const bucket = admin.storage().bucket(); // FIREBASE_STORAGE_BUCKET env yoki default bucket

const BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const SESSION_SECRET = process.env.SESSION_SECRET;
const MAX_INIT_AGE_SEC = 86400; // 24 soat

const USERNAME_RE = /^[a-zA-Z0-9_]{3,24}$/;
const MAX_AVATAR_BYTES = 3 * 1024 * 1024;
const MAX_BANNER_BYTES = 5 * 1024 * 1024;

if (!BOT_TOKEN || !SESSION_SECRET) {
  throw new Error('TELEGRAM_BOT_TOKEN va SESSION_SECRET env o‘zgaruvchilari majburiy');
}

const app = express();
app.use(express.json({ limit: '16kb' }));
app.use(cookieParser());

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_BANNER_BYTES }
});

/* ---------- Image Magic-Byte Verification ---------- */
// Magic-byte tekshiruvi: kengaytma/MIME aldamchiliklarining oldini oladi
function detectImageMime(buf) {
  if (!buf || buf.length < 12) return null;
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return { mime: 'image/jpeg', ext: 'jpg' };
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return { mime: 'image/png', ext: 'png' };
  if (buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') return { mime: 'image/webp', ext: 'webp' };
  return null;
}

/* ---------- Telegram initData Verification ---------- */
function verifyTelegramInitData(initData) {
  if (typeof initData !== 'string' || !initData) return null;
  const params = new URLSearchParams(initData);
  const hash = params.get('hash');
  if (!hash || !/^[0-9a-f]{64}$/i.test(hash)) return null;
  params.delete('hash');

  const dataCheckString = Array.from(params.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${k}=${v}`)
    .join('\n');

  const secretKey = crypto.createHmac('sha256', 'WebAppData').update(BOT_TOKEN).digest();
  const computed = crypto.createHmac('sha256', secretKey).update(dataCheckString).digest('hex');
  const a = Buffer.from(hash, 'hex');
  const b = Buffer.from(computed, 'hex');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;

  const authDate = Number(params.get('auth_date'));
  const nowSec = Math.floor(Date.now() / 1000);
  if (!Number.isFinite(authDate) || nowSec - authDate > MAX_INIT_AGE_SEC || authDate > nowSec + 60) {
    return null;
  }

  const rawUser = params.get('user');
  if (!rawUser) return null;
  try {
    const user = JSON.parse(rawUser);
    if (!user?.id) return null;
    return user;
  } catch (err) {
    console.error('initData user parse error:', err);
    return null;
  }
}

/* ---------- Signed Session Token ---------- */
function signSession(uid) {
  const payload = Buffer.from(JSON.stringify({
    uid: String(uid),
    exp: Date.now() + 7 * 24 * 60 * 60 * 1000
  })).toString('base64url');
  const sig = crypto.createHmac('sha256', SESSION_SECRET).update(payload).digest('base64url');
  return `${payload}.${sig}`;
}

function verifySession(token) {
  if (typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [payload, sig] = parts;
  const expected = crypto.createHmac('sha256', SESSION_SECRET).update(payload).digest('base64url');
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    if (!data?.uid || Date.now() > data.exp) return null;
    return String(data.uid);
  } catch (err) {
    console.error('session parse error:', err);
    return null;
  }
}

function requireAuth(req, res, next) {
  const authHeader = req.headers.authorization || '';
  const bearer = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : '';
  const token = bearer || req.cookies.u_session || '';
  const uid = verifySession(token);
  if (!uid) return res.status(401).json({ error: 'Avtorizatsiya talab qilinadi' });
  req.userId = uid;
  next();
}

// Yangilangan Users javobi (talab etilgan barcha maydonlar)
const toPublicUser = (doc) => {
  const d = doc.data() || {};
  return {
    id: doc.id,
    tgId: String(d.tgId || d.telegramId || doc.id),
    firstName: d.firstName || '',
    lastName: d.lastName || '',
    username: d.username || '',
    photoUrl: d.photoUrl || '',
    bannerUrl: d.bannerUrl || '',
    bio: d.bio || '',
    isVerified: Boolean(d.isVerified ?? d.verified),
    postsCount: Number(d.postsCount) || 0,
    followersCount: Number(d.followersCount) || 0,
    followingCount: Number(d.followingCount) || 0,
    createdAt: d.createdAt?.toMillis?.() || null,
    updatedAt: d.updatedAt?.toMillis?.() || null
  };
};

async function getUnreadCount(uid) {
  const snap = await db.collection('notifications')
    .where('recipientId', '==', String(uid))
    .where('read', '==', false)
    .count()
    .get();
  return snap.data().count || 0;
}

async function hydratePosts(postDocs, currentUid) {
  if (!postDocs.length) return [];
  const authorIds = [...new Set(postDocs.map((d) => String(d.data().authorId)))];
  const [authorSnaps, likeSnaps, saveSnaps] = await Promise.all([
    db.getAll(...authorIds.map((id) => db.collection('users').doc(id))),
    db.getAll(...postDocs.map((d) => db.collection('likes').doc(`${d.id}_${currentUid}`))),
    db.getAll(...postDocs.map((d) => db.collection('saves').doc(`${d.id}_${currentUid}`)))
  ]);
  const authors = new Map(authorSnaps.filter((s) => s.exists).map((s) => [s.id, toPublicUser(s)]));
  return postDocs.map((doc, i) => {
    const d = doc.data();
    return {
      id: doc.id,
      authorId: String(d.authorId),
      author: authors.get(String(d.authorId)) || { id: String(d.authorId), firstName: 'Foydalanuvchi' },
      text: d.text || '',
      createdAt: d.createdAt?.toMillis?.() || Date.now(),
      editedAt: d.editedAt?.toMillis?.() || null,
      likesCount: Number(d.likesCount) || 0,
      commentsCount: Number(d.commentsCount) || 0,
      viewsCount: Number(d.viewsCount) || 0,
      likedByMe: likeSnaps[i].exists,
      savedByMe: saveSnaps[i].exists
    };
  });
}

/* ---------- Auth Route ---------- */
app.post('/api/auth/telegram', async (req, res) => {
  try {
    const tgUser = verifyTelegramInitData(req.body?.initData);
    if (!tgUser) return res.status(401).json({ error: 'Telegram imzosi yaroqsiz' });

    const uid = String(tgUser.id);
    const ref = db.collection('users').doc(uid);
    const fullName = `${tgUser.first_name || ''} ${tgUser.last_name || ''}`.trim().toLowerCase();

    await db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      const baseFields = {
        telegramId: uid,
        firstName: tgUser.first_name || '',
        lastName: tgUser.last_name || '',
        username: tgUser.username || '',
        usernameLower: (tgUser.username || '').toLowerCase(),
        fullNameLower: fullName,
        photoUrl: tgUser.photo_url || '',
        updatedAt: FieldValue.serverTimestamp()
      };
      if (!snap.exists) {
        tx.set(ref, {
          ...baseFields,
          bio: '',
          verified: false,
          postsCount: 0,
          followersCount: 0,
          createdAt: FieldValue.serverTimestamp()
        });
      } else {
        tx.update(ref, baseFields);
      }
    });

    const [freshUserSnap, unreadCount] = await Promise.all([ref.get(), getUnreadCount(uid)]);
    const token = signSession(uid);
    res.cookie('u_session', token, {
      httpOnly: true,
      secure: true,
      sameSite: 'none',
      maxAge: 7 * 24 * 60 * 60 * 1000
    });
    res.json({ user: toPublicUser(freshUserSnap), token, unreadCount });
  } catch (err) {
    console.error('auth error:', err);
    res.status(500).json({ error: 'Server xatosi' });
  }
});

/* ---------- Uploads ---------- */
// POST /api/uploads/profile-media — Rasmni tekshirib Storage'ga yuklaydi
app.post('/api/uploads/profile-media', requireAuth, upload.single('file'), async (req, res) => {
  try {
    const kind = req.body?.kind === 'banner' ? 'banner' : req.body?.kind === 'avatar' ? 'avatar' : null;
    if (!kind) return res.status(400).json({ error: 'Rasm turi noto‘g‘ri.' });
    if (!req.file?.buffer) return res.status(400).json({ error: 'Fayl yuborilmadi.' });

    const limit = kind === 'avatar' ? MAX_AVATAR_BYTES : MAX_BANNER_BYTES;
    if (req.file.size > limit) {
      return res.status(400).json({ error: `Fayl hajmi ${limit / (1024 * 1024)} MB dan oshmasligi kerak.` });
    }

    const detected = detectImageMime(req.file.buffer);
    if (!detected) {
      return res.status(400).json({ error: 'Faqat haqiqiy JPG, PNG yoki WebP rasm qabul qilinadi.' });
    }

    const storagePath = `users/${req.userId}/${kind}/${crypto.randomUUID()}.${detected.ext}`;
    const fileRef = bucket.file(storagePath);
    const downloadToken = crypto.randomUUID();

    await fileRef.save(req.file.buffer, {
      metadata: {
        contentType: detected.mime,
        metadata: { firebaseStorageDownloadTokens: downloadToken }
      },
      resumable: false
    });

    const url = `https://firebasestorage.googleapis.com/v0/b/${encodeURIComponent(bucket.name)}/o/${encodeURIComponent(storagePath)}?alt=media&token=${downloadToken}`;
    res.status(201).json({ url, storagePath });
  } catch (err) {
    console.error('upload error:', err);
    res.status(500).json({ error: 'Rasm yuklashda server xatosi.' });
  }
});

/* ---------- Posts ---------- */
app.get('/api/posts', requireAuth, async (req, res) => {
  try {
    const limit = Math.min(Math.max(Number(req.query.limit) || 20, 1), 30);
    let q = db.collection('posts')
      .where('deleted', '==', false)
      .orderBy('createdAt', 'desc')
      .limit(limit + 1);

    if (req.query.cursor) {
      const cursorMs = Number(req.query.cursor);
      if (Number.isFinite(cursorMs)) q = q.startAfter(Timestamp.fromMillis(cursorMs));
    }

    const snap = await q.get();
    const hasMore = snap.docs.length > limit;
    const docs = snap.docs.slice(0, limit);
    const items = await hydratePosts(docs, req.userId);
    const nextCursor = hasMore ? String(docs[docs.length - 1].data().createdAt.toMillis()) : null;
    res.json({ items, nextCursor });
  } catch (err) {
    console.error('GET /api/posts error:', err);
    res.status(500).json({ error: 'Postlarni yuklab bo‘lmadi' });
  }
});

app.post('/api/posts', requireAuth, async (req, res) => {
  try {
    const text = String(req.body?.text || '').trim();
    if (!text || text.length > 1000) {
      return res.status(400).json({ error: 'Post matni 1–1000 belgi oralig‘ida bo‘lishi kerak' });
    }
    const postRef = db.collection('posts').doc();
    const userRef = db.collection('users').doc(req.userId);
    await db.runTransaction(async (tx) => {
      tx.set(postRef, {
        authorId: req.userId,
        text,
        createdAt: FieldValue.serverTimestamp(),
        editedAt: null,
        deleted: false,
        deletedAt: null,
        likesCount: 0,
        commentsCount: 0,
        viewsCount: 0
      });
      tx.update(userRef, { postsCount: FieldValue.increment(1) });
    });
    const [post] = await hydratePosts([await postRef.get()], req.userId);
    res.status(201).json({ post });
  } catch (err) {
    console.error('POST /api/posts error:', err);
    res.status(500).json({ error: 'Post yaratib bo‘lmadi' });
  }
});

app.get('/api/posts/:id', requireAuth, async (req, res) => {
  try {
    const doc = await db.collection('posts').doc(req.params.id).get();
    if (!doc.exists || doc.data().deleted) return res.status(404).json({ error: 'Post topilmadi' });
    const [post] = await hydratePosts([doc], req.userId);
    res.json({ post });
  } catch (err) {
    console.error('GET /api/posts/:id error:', err);
    res.status(500).json({ error: 'Postni yuklab bo‘lmadi' });
  }
});

app.patch('/api/posts/:id', requireAuth, async (req, res) => {
  try {
    const text = String(req.body?.text || '').trim();
    if (!text || text.length > 1000) return res.status(400).json({ error: 'Matn noto‘g‘ri' });
    const ref = db.collection('posts').doc(req.params.id);
    const result = await db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      if (!snap.exists || snap.data().deleted) return { code: 404 };
      if (String(snap.data().authorId) !== req.userId) return { code: 403 };
      tx.update(ref, { text, editedAt: FieldValue.serverTimestamp() });
      return { code: 200 };
    });
    if (result.code === 404) return res.status(404).json({ error: 'Post topilmadi' });
    if (result.code === 403) return res.status(403).json({ error: 'Ruxsat berilmagan' });
    const [post] = await hydratePosts([await ref.get()], req.userId);
    res.json({ post });
  } catch (err) {
    console.error('PATCH /api/posts/:id error:', err);
    res.status(500).json({ error: 'Tahrirlab bo‘lmadi' });
  }
});

app.delete('/api/posts/:id', requireAuth, async (req, res) => {
  try {
    const ref = db.collection('posts').doc(req.params.id);
    const userRef = db.collection('users').doc(req.userId);
    const result = await db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      if (!snap.exists || snap.data().deleted) return { code: 404 };
      if (String(snap.data().authorId) !== req.userId) return { code: 403 };
      tx.update(ref, { deleted: true, deletedAt: FieldValue.serverTimestamp(), text: '' });
      tx.update(userRef, { postsCount: FieldValue.increment(-1) });
      return { code: 200 };
    });
    if (result.code === 404) return res.status(404).json({ error: 'Post topilmadi' });
    if (result.code === 403) return res.status(403).json({ error: 'Ruxsat berilmagan' });
    res.json({ ok: true, id: req.params.id });
  } catch (err) {
    console.error('DELETE /api/posts/:id error:', err);
    res.status(500).json({ error: 'O‘chirib bo‘lmadi' });
  }
});

/* ---------- Atomic Like + Notification Deduplication ---------- */
app.post('/api/posts/:id/like', requireAuth, async (req, res) => {
  try {
    const postId = req.params.id;
    const postRef = db.collection('posts').doc(postId);
    const likeRef = db.collection('likes').doc(`${postId}_${req.userId}`);
    const notifRef = db.collection('notifications').doc(`like_${postId}_${req.userId}`);

    const result = await db.runTransaction(async (tx) => {
      const [postSnap, likeSnap] = await Promise.all([tx.get(postRef), tx.get(likeRef)]);
      if (!postSnap.exists || postSnap.data().deleted) return null;
      const post = postSnap.data();
      const authorId = String(post.authorId);

      if (likeSnap.exists) {
        tx.delete(likeRef);
        tx.update(postRef, { likesCount: FieldValue.increment(-1) });
        if (authorId !== req.userId) tx.delete(notifRef); // Unlike da bildirishnoma ham tozalanadi
        return { liked: false, likesCount: Math.max(0, (Number(post.likesCount) || 0) - 1) };
      }

      tx.set(likeRef, { postId, userId: req.userId, createdAt: FieldValue.serverTimestamp() });
      tx.update(postRef, { likesCount: FieldValue.increment(1) });
      if (authorId !== req.userId) {
        tx.set(notifRef, {
          recipientId: authorId,
          senderId: req.userId,
          type: 'like',
          postId,
          commentId: null,
          previewText: (post.text || '').slice(0, 120),
          read: false,
          createdAt: FieldValue.serverTimestamp()
        });
      }
      return { liked: true, likesCount: (Number(post.likesCount) || 0) + 1 };
    });

    if (!result) return res.status(404).json({ error: 'Post topilmadi' });
    res.json(result);
  } catch (err) {
    console.error('POST /like error:', err);
    res.status(500).json({ error: 'Like bajarilmadi' });
  }
});

/* ---------- Atomic Deduplicated View ---------- */
app.post('/api/posts/:id/view', requireAuth, async (req, res) => {
  try {
    const postId = req.params.id;
    const postRef = db.collection('posts').doc(postId);
    const viewRef = db.collection('views').doc(`${postId}_${req.userId}`);

    const result = await db.runTransaction(async (tx) => {
      const [postSnap, viewSnap] = await Promise.all([tx.get(postRef), tx.get(viewRef)]);
      if (!postSnap.exists || postSnap.data().deleted) return null;
      const post = postSnap.data();
      const currentViews = Number(post.viewsCount) || 0;

      // Muallifning o‘zi yoki avval ko‘rgan foydalanuvchi qayta qo‘shilmaydi
      if (String(post.authorId) === req.userId || viewSnap.exists) {
        return { counted: false, viewsCount: currentViews };
      }
      tx.set(viewRef, { postId, userId: req.userId, viewedAt: FieldValue.serverTimestamp() });
      tx.update(postRef, { viewsCount: FieldValue.increment(1) });
      return { counted: true, viewsCount: currentViews + 1 };
    });

    if (!result) return res.status(404).json({ error: 'Post topilmadi' });
    res.json(result);
  } catch (err) {
    console.error('POST /view error:', err);
    res.status(500).json({ error: 'View hisoblanmadi' });
  }
});

/* ---------- Save ---------- */
app.post('/api/posts/:id/save', requireAuth, async (req, res) => {
  try {
    const postId = req.params.id;
    const postRef = db.collection('posts').doc(postId);
    const saveRef = db.collection('saves').doc(`${postId}_${req.userId}`);
    const saved = await db.runTransaction(async (tx) => {
      const [postSnap, saveSnap] = await Promise.all([tx.get(postRef), tx.get(saveRef)]);
      if (!postSnap.exists || postSnap.data().deleted) return null;
      if (saveSnap.exists) {
        tx.delete(saveRef);
        return false;
      }
      tx.set(saveRef, { postId, userId: req.userId, createdAt: FieldValue.serverTimestamp() });
      return true;
    });
    if (saved === null) return res.status(404).json({ error: 'Post topilmadi' });
    res.json({ saved });
  } catch (err) {
    console.error('POST /save error:', err);
    res.status(500).json({ error: 'Saqlash amalga oshmadi' });
  }
});


/* ---------- Comments & Replies ---------- */
app.get('/api/posts/:id/comments', requireAuth, async (req, res) => {
  try {
    const snap = await db.collection('comments')
      .where('postId', '==', req.params.id)
      .orderBy('createdAt', 'asc')
      .limit(200)
      .get();

    const authorIds = [...new Set(snap.docs.map((d) => String(d.data().authorId)))];
    const authorSnaps = authorIds.length
      ? await db.getAll(...authorIds.map((id) => db.collection('users').doc(id)))
      : [];
    const authors = new Map(authorSnaps.filter((s) => s.exists).map((s) => [s.id, toPublicUser(s)]));

    const items = snap.docs.map((doc) => {
      const d = doc.data();
      return {
        id: doc.id,
        postId: d.postId,
        parentId: d.parentId || null,
        authorId: String(d.authorId),
        author: authors.get(String(d.authorId)) || { id: String(d.authorId), firstName: 'Foydalanuvchi' },
        text: d.text || '',
        createdAt: d.createdAt?.toMillis?.() || Date.now()
      };
    });
    res.json({ items });
  } catch (err) {
    console.error('GET /comments error:', err);
    res.status(500).json({ error: 'Izohlarni yuklab bo‘lmadi' });
  }
});

app.post('/api/posts/:id/comments', requireAuth, async (req, res) => {
  try {
    const postId = req.params.id;
    const text = String(req.body?.text || '').trim();
    const parentId = req.body?.parentId ? String(req.body.parentId) : null;
    if (!text || text.length > 1000) return res.status(400).json({ error: 'Izoh matni noto‘g‘ri' });

    const postRef = db.collection('posts').doc(postId);
    const commentRef = db.collection('comments').doc();
    const parentRef = parentId ? db.collection('comments').doc(parentId) : null;

    const outcome = await db.runTransaction(async (tx) => {
      const [postSnap, parentSnap] = await Promise.all([
        tx.get(postRef),
        parentRef ? tx.get(parentRef) : Promise.resolve(null)
      ]);
      if (!postSnap.exists || postSnap.data().deleted) return { code: 404 };
      if (parentRef && (!parentSnap?.exists || parentSnap.data().postId !== postId)) return { code: 400 };

      tx.set(commentRef, {
        postId,
        parentId,
        authorId: req.userId,
        text,
        createdAt: FieldValue.serverTimestamp()
      });
      tx.update(postRef, { commentsCount: FieldValue.increment(1) });

      const recipientId = parentSnap ? String(parentSnap.data().authorId) : String(postSnap.data().authorId);
      if (recipientId !== req.userId) {
        tx.set(db.collection('notifications').doc(), {
          recipientId,
          senderId: req.userId,
          type: parentSnap ? 'reply' : 'comment',
          postId,
          commentId: commentRef.id,
          previewText: text.slice(0, 120),
          read: false,
          createdAt: FieldValue.serverTimestamp()
        });
      }
      return { code: 201, commentsCount: (Number(postSnap.data().commentsCount) || 0) + 1 };
    });

    if (outcome.code === 404) return res.status(404).json({ error: 'Post topilmadi' });
    if (outcome.code === 400) return res.status(400).json({ error: 'Parent izoh noto‘g‘ri' });

    const authorSnap = await db.collection('users').doc(req.userId).get();
    res.status(201).json({
      comment: {
        id: commentRef.id,
        postId,
        parentId,
        authorId: req.userId,
        author: toPublicUser(authorSnap),
        text,
        createdAt: Date.now()
      },
      commentsCount: outcome.commentsCount
    });
  } catch (err) {
    console.error('POST /comments error:', err);
    res.status(500).json({ error: 'Izoh saqlanmadi' });
  }
});

/* ---------- Users, Profile, Follow, Saved & Search ---------- */
// GET /api/users/check-username — Serverda unique tekshirish
app.get('/api/users/check-username', requireAuth, async (req, res) => {
  try {
    const raw = String(req.query.username || '').replace(/^@+/, '');
    if (!raw) return res.json({ available: false, status: 'empty' });
    if (!USERNAME_RE.test(raw)) return res.json({ available: false, status: 'invalid' });

    const lower = raw.toLowerCase();
    const resSnap = await db.collection('usernames').doc(lower).get();
    if (!resSnap.exists) return res.json({ available: true, status: 'available' });

    const ownerUid = String(resSnap.data().uid || '');
    const isCurrent = ownerUid === req.userId;
    return res.json({
      available: isCurrent,
      isCurrent,
      status: isCurrent ? 'available' : 'taken'
    });
  } catch (err) {
    console.error('check-username error:', err);
    res.status(500).json({ error: 'Username tekshirib bo‘lmadi.' });
  }
});

// PATCH /api/users/me — Atomik username rezervatsiyasi + eski rasmni xavfsiz o‘chirish
app.patch('/api/users/me', requireAuth, async (req, res) => {
  const newBannerPath = req.body?.bannerStoragePath ? String(req.body.bannerStoragePath) : null;
  const newPhotoPath = req.body?.photoStoragePath ? String(req.body.photoStoragePath) : null;

  const cleanupPaths = (paths) => Promise.all(
    paths.filter(Boolean).map((p) => bucket.file(p).delete({ ignoreNotFound: true }).catch((e) => console.error('storage cleanup:', e)))
  );

  try {
    const firstName = String(req.body?.firstName || '').replace(/\s+/g, ' ').trim();
    const lastName = String(req.body?.lastName || '').replace(/\s+/g, ' ').trim();
    const bio = String(req.body?.bio || '').trim().slice(0, 160);
    const usernameRaw = String(req.body?.username || '').replace(/^@+/, '');
    const usernameLower = usernameRaw.toLowerCase();

    if (!firstName || firstName.length > 50 || lastName.length > 50) {
      await cleanupPaths([newBannerPath, newPhotoPath]);
      return res.status(400).json({ error: 'Ism 1–50 belgi oralig‘ida bo‘lishi kerak.' });
    }
    if (!USERNAME_RE.test(usernameRaw)) {
      await cleanupPaths([newBannerPath, newPhotoPath]);
      return res.status(400).json({ error: 'Username formati noto‘g‘ri.' });
    }
    // Boshqa foydalanuvchining Storage yo‘lidan foydalanishni bloklash
    if (newBannerPath && !newBannerPath.startsWith(`users/${req.userId}/banner/`)) {
      return res.status(403).json({ error: 'Banner yo‘li ruxsatsiz.' });
    }
    if (newPhotoPath && !newPhotoPath.startsWith(`users/${req.userId}/avatar/`)) {
      return res.status(403).json({ error: 'Profil rasmi yo‘li ruxsatsiz.' });
    }

    // Yuklangan fayl metadata'sidan URL olish
    const resolveStoredUrl = async (p) => {
      const [meta] = await bucket.file(p).getMetadata();
      const token = meta?.metadata?.firebaseStorageDownloadTokens || '';
      return `https://firebasestorage.googleapis.com/v0/b/${encodeURIComponent(bucket.name)}/o/${encodeURIComponent(p)}?alt=media&token=${token}`;
    };

    const [bannerUrlResolved, photoUrlResolved] = await Promise.all([
      newBannerPath ? resolveStoredUrl(newBannerPath) : Promise.resolve(null),
      newPhotoPath ? resolveStoredUrl(newPhotoPath) : Promise.resolve(null)
    ]);

    const userRef = db.collection('users').doc(req.userId);
    const newUsernameRef = db.collection('usernames').doc(usernameLower);
    let oldPathsToDelete = [];

    const txResult = await db.runTransaction(async (tx) => {
      const [userSnap, unameSnap] = await Promise.all([tx.get(userRef), tx.get(newUsernameRef)]);
      if (!userSnap.exists) return { code: 404 };

      if (unameSnap.exists && String(unameSnap.data().uid) !== req.userId) {
        return { code: 409 }; // Race condition holatida atomik bloklash
      }

      const old = userSnap.data();
      const oldUsernameLower = (old.usernameLower || old.username || '').toLowerCase();

      // Eski username'ni bo‘shatish va yangisini egallash (bitta tranzaksiya ichida)
      if (oldUsernameLower && oldUsernameLower !== usernameLower) {
        tx.delete(db.collection('usernames').doc(oldUsernameLower));
      }
      tx.set(newUsernameRef, { uid: req.userId, updatedAt: FieldValue.serverTimestamp() });

      const updates = {
        firstName,
        lastName,
        fullNameLower: `${firstName} ${lastName}`.trim().toLowerCase(),
        username: usernameLower,
        usernameLower,
        bio,
        updatedAt: FieldValue.serverTimestamp()
      };

      if (newBannerPath) {
        updates.bannerUrl = bannerUrlResolved;
        updates.bannerStoragePath = newBannerPath;
        if (old.bannerStoragePath) oldPathsToDelete.push(old.bannerStoragePath);
      } else if (req.body?.removeBanner) {
        updates.bannerUrl = '';
        updates.bannerStoragePath = '';
        if (old.bannerStoragePath) oldPathsToDelete.push(old.bannerStoragePath);
      }

      if (newPhotoPath) {
        updates.photoUrl = photoUrlResolved;
        updates.photoStoragePath = newPhotoPath;
        if (old.photoStoragePath) oldPathsToDelete.push(old.photoStoragePath);
      } else if (req.body?.removeAvatar) {
        updates.photoUrl = '';
        updates.photoStoragePath = '';
        if (old.photoStoragePath) oldPathsToDelete.push(old.photoStoragePath);
      }

      tx.update(userRef, updates);
      return { code: 200 };
    });

    if (txResult.code === 404) {
      await cleanupPaths([newBannerPath, newPhotoPath]);
      return res.status(404).json({ error: 'Profil topilmadi.' });
    }
    if (txResult.code === 409) {
      // Yangi yuklangan fayllarni tozalaymiz — eski rasmlar saqlanib qoladi
      await cleanupPaths([newBannerPath, newPhotoPath]);
      return res.status(409).json({ error: 'Bu username allaqachon band qilingan.' });
    }

    // Eski rasmlar FAQAT bazaga muvaffaqiyatli saqlangandan KEYIN o‘chiriladi
    if (oldPathsToDelete.length) await cleanupPaths(oldPathsToDelete);

    const freshUser = await userRef.get();
    res.json({ user: toPublicUser(freshUser) });
  } catch (err) {
    console.error('PATCH /api/users/me error:', err);
    await cleanupPaths([newBannerPath, newPhotoPath]);
    res.status(500).json({ error: 'Saqlashda server xatosi.' });
  }
});

app.get('/api/users/me/saved', requireAuth, async (req, res) => {
  try {
    const limit = Math.min(Math.max(Number(req.query.limit) || 20, 1), 30);
    let q = db.collection('saves')
      .where('userId', '==', req.userId)
      .orderBy('createdAt', 'desc')
      .limit(limit + 1);
    if (req.query.cursor) {
      const cursorMs = Number(req.query.cursor);
      if (Number.isFinite(cursorMs)) q = q.startAfter(Timestamp.fromMillis(cursorMs));
    }
    const snap = await q.get();
    const hasMore = snap.docs.length > limit;
    const docs = snap.docs.slice(0, limit);
    const postSnaps = docs.length
      ? await db.getAll(...docs.map((d) => db.collection('posts').doc(d.data().postId)))
      : [];
    const alive = postSnaps.filter((s) => s.exists && !s.data().deleted);
    const items = await hydratePosts(alive, req.userId);
    const nextCursor = hasMore ? String(docs[docs.length - 1].data().createdAt.toMillis()) : null;
    res.json({ items, nextCursor });
  } catch (err) {
    console.error('GET /saved error:', err);
    res.status(500).json({ error: 'Saqlanganlarni yuklab bo‘lmadi' });
  }
});

app.get('/api/users/:id', requireAuth, async (req, res) => {
  try {
    const [uSnap, fSnap] = await Promise.all([
      db.collection('users').doc(req.params.id).get(),
      db.collection('follows').doc(`${req.params.id}_${req.userId}`).get()
    ]);
    if (!uSnap.exists) return res.status(404).json({ error: 'Foydalanuvchi topilmadi' });
    res.json({ user: toPublicUser(uSnap), isFollowing: fSnap.exists });
  } catch (err) {
    console.error('GET /users/:id error:', err);
    res.status(500).json({ error: 'Profil yuklanmadi' });
  }
});

app.get('/api/users/:id/posts', requireAuth, async (req, res) => {
  try {
    const limit = Math.min(Math.max(Number(req.query.limit) || 20, 1), 30);
    let q = db.collection('posts')
      .where('authorId', '==', req.params.id)
      .where('deleted', '==', false)
      .orderBy('createdAt', 'desc')
      .limit(limit + 1);
    if (req.query.cursor) {
      const cursorMs = Number(req.query.cursor);
      if (Number.isFinite(cursorMs)) q = q.startAfter(Timestamp.fromMillis(cursorMs));
    }
    const snap = await q.get();
    const hasMore = snap.docs.length > limit;
    const docs = snap.docs.slice(0, limit);
    const items = await hydratePosts(docs, req.userId);
    const nextCursor = hasMore ? String(docs[docs.length - 1].data().createdAt.toMillis()) : null;
    res.json({ items, nextCursor });
  } catch (err) {
    console.error('GET /users/:id/posts error:', err);
    res.status(500).json({ error: 'Postlarni yuklab bo‘lmadi' });
  }
});

// GET /api/users/:id/replies — Izohlar va javoblar
app.get('/api/users/:id/replies', requireAuth, async (req, res) => {
  try {
    const limit = Math.min(Math.max(Number(req.query.limit) || 20, 1), 30);
    let q = db.collection('comments')
      .where('authorId', '==', req.params.id)
      .orderBy('createdAt', 'desc')
      .limit(limit + 1);
    if (req.query.cursor) {
      const ms = Number(req.query.cursor);
      if (Number.isFinite(ms)) q = q.startAfter(Timestamp.fromMillis(ms));
    }
    const snap = await q.get();
    const hasMore = snap.docs.length > limit;
    const docs = snap.docs.slice(0, limit);
    const authorSnap = await db.collection('users').doc(req.params.id).get();
    const author = authorSnap.exists ? toPublicUser(authorSnap) : { id: req.params.id };

    const items = docs.map((doc) => {
      const d = doc.data();
      return {
        id: doc.id,
        postId: d.postId,
        parentId: d.parentId || null,
        authorId: String(d.authorId),
        author,
        text: d.text || '',
        createdAt: d.createdAt?.toMillis?.() || Date.now()
      };
    });
    res.json({ items, nextCursor: hasMore ? String(docs[docs.length - 1].data().createdAt.toMillis()) : null });
  } catch (err) {
    console.error('GET replies error:', err);
    res.status(500).json({ error: 'Izohlarni yuklab bo‘lmadi.' });
  }
});


// GET /api/users/:id/media — Rasm/videoli postlar
app.get('/api/users/:id/media', requireAuth, async (req, res) => {
  try {
    const limit = Math.min(Math.max(Number(req.query.limit) || 20, 1), 30);
    let q = db.collection('posts')
      .where('authorId', '==', req.params.id)
      .where('deleted', '==', false)
      .where('hasMedia', '==', true)
      .orderBy('createdAt', 'desc')
      .limit(limit + 1);
    if (req.query.cursor) {
      const ms = Number(req.query.cursor);
      if (Number.isFinite(ms)) q = q.startAfter(Timestamp.fromMillis(ms));
    }
    const snap = await q.get();
    const hasMore = snap.docs.length > limit;
    const docs = snap.docs.slice(0, limit);
    const items = await hydratePosts(docs, req.userId);
    res.json({ items, nextCursor: hasMore ? String(docs[docs.length - 1].data().createdAt.toMillis()) : null });
  } catch (err) {
    console.error('GET media error:', err);
    res.status(500).json({ error: 'Media yuklab bo‘lmadi.' });
  }
});

// GET /api/users/:id/likes — Foydalanuvchi yoqtirgan postlar
app.get('/api/users/:id/likes', requireAuth, async (req, res) => {
  try {
    const limit = Math.min(Math.max(Number(req.query.limit) || 20, 1), 30);
    let q = db.collection('likes')
      .where('userId', '==', req.params.id)
      .orderBy('createdAt', 'desc')
      .limit(limit + 1);
    if (req.query.cursor) {
      const ms = Number(req.query.cursor);
      if (Number.isFinite(ms)) q = q.startAfter(Timestamp.fromMillis(ms));
    }
    const snap = await q.get();
    const hasMore = snap.docs.length > limit;
    const docs = snap.docs.slice(0, limit);
    const postSnaps = docs.length
      ? await db.getAll(...docs.map((d) => db.collection('posts').doc(d.data().postId)))
      : [];
    const alive = postSnaps.filter((s) => s.exists && !s.data().deleted);
    const items = await hydratePosts(alive, req.userId);
    res.json({ items, nextCursor: hasMore ? String(docs[docs.length - 1].data().createdAt.toMillis()) : null });
  } catch (err) {
    console.error('GET likes error:', err);
    res.status(500).json({ error: 'Yoqtirilgan postlar yuklanmadi.' });
  }
});

app.post('/api/users/:id/follow', requireAuth, async (req, res) => {
  try {
    const targetId = String(req.params.id);
    if (targetId === req.userId) return res.status(400).json({ error: 'O‘zingizni kuzata olmaysiz' });
    const targetRef = db.collection('users').doc(targetId);
    const followRef = db.collection('follows').doc(`${targetId}_${req.userId}`);
    const notifRef = db.collection('notifications').doc(`follow_${targetId}_${req.userId}`);

    const result = await db.runTransaction(async (tx) => {
      const [targetSnap, followSnap] = await Promise.all([tx.get(targetRef), tx.get(followRef)]);
      if (!targetSnap.exists) return null;
      const cur = Number(targetSnap.data().followersCount) || 0;
      if (followSnap.exists) {
        tx.delete(followRef);
        tx.update(targetRef, { followersCount: FieldValue.increment(-1) });
        tx.delete(notifRef);
        return { following: false, followersCount: Math.max(0, cur - 1) };
      }
      tx.set(followRef, { targetUserId: targetId, followerId: req.userId, createdAt: FieldValue.serverTimestamp() });
      tx.update(targetRef, { followersCount: FieldValue.increment(1) });
      tx.set(notifRef, {
        recipientId: targetId,
        senderId: req.userId,
        type: 'follow',
        postId: null,
        commentId: null,
        previewText: '',
        read: false,
        createdAt: FieldValue.serverTimestamp()
      });
      return { following: true, followersCount: cur + 1 };
    });
    if (!result) return res.status(404).json({ error: 'Foydalanuvchi topilmadi' });
    res.json(result);
  } catch (err) {
    console.error('POST /follow error:', err);
    res.status(500).json({ error: 'Kuzatish bajarilmadi' });
  }
});

app.get('/api/search', requireAuth, async (req, res) => {
  try {
    const queryText = String(req.query.q || '').trim().toLowerCase();
    if (!queryText) return res.json({ users: [], posts: [] });

    // Katta loyihalarda Algolia / Typesense bilan almashtiring
    const [usersSnap, postsSnap] = await Promise.all([
      db.collection('users').limit(100).get(),
      db.collection('posts').where('deleted', '==', false).orderBy('createdAt', 'desc').limit(120).get()
    ]);

    const matchedUsers = usersSnap.docs.filter((d) => {
      const u = d.data();
      return (u.usernameLower || '').includes(queryText) || (u.fullNameLower || '').includes(queryText);
    }).slice(0, 20);

    const followSnaps = matchedUsers.length
      ? await db.getAll(...matchedUsers.map((u) => db.collection('follows').doc(`${u.id}_${req.userId}`)))
      : [];

    const users = matchedUsers.map((u, i) => ({ ...toPublicUser(u), isFollowing: followSnaps[i].exists }));
    const matchedPostDocs = postsSnap.docs.filter((d) => (d.data().text || '').toLowerCase().includes(queryText)).slice(0, 30);
    const posts = await hydratePosts(matchedPostDocs, req.userId);
    res.json({ users, posts });
  } catch (err) {
    console.error('GET /search error:', err);
    res.status(500).json({ error: 'Qidiruvda xatolik' });
  }
});

/* ---------- Notifications & Real-Time SSE ---------- */
app.get('/api/notifications/unread-count', requireAuth, async (req, res) => {
  try {
    res.json({ unreadCount: await getUnreadCount(req.userId) });
  } catch (err) {
    console.error('unread-count error:', err);
    res.status(500).json({ error: 'Xatolik' });
  }
});

app.get('/api/notifications', requireAuth, async (req, res) => {
  try {
    const limit = Math.min(Math.max(Number(req.query.limit) || 25, 1), 50);
    let q = db.collection('notifications')
      .where('recipientId', '==', req.userId)
      .orderBy('createdAt', 'desc')
      .limit(limit + 1);
    if (req.query.cursor) {
      const cursorMs = Number(req.query.cursor);
      if (Number.isFinite(cursorMs)) q = q.startAfter(Timestamp.fromMillis(cursorMs));
    }

    const [snap, unreadCount] = await Promise.all([q.get(), getUnreadCount(req.userId)]);
    const hasMore = snap.docs.length > limit;
    const docs = snap.docs.slice(0, limit);
    const senderIds = [...new Set(docs.map((d) => String(d.data().senderId)))];
    const senderSnaps = senderIds.length
      ? await db.getAll(...senderIds.map((id) => db.collection('users').doc(id)))
      : [];
    const senders = new Map(senderSnaps.filter((s) => s.exists).map((s) => [s.id, toPublicUser(s)]));

    const items = docs.map((doc) => {
      const d = doc.data();
      return {
        id: doc.id,
        type: d.type,
        senderId: String(d.senderId),
        sender: senders.get(String(d.senderId)) || { id: String(d.senderId), firstName: 'Foydalanuvchi' },
        postId: d.postId || null,
        commentId: d.commentId || null,
        previewText: d.previewText || '',
        read: Boolean(d.read),
        createdAt: d.createdAt?.toMillis?.() || Date.now()
      };
    });
    const nextCursor = hasMore ? String(docs[docs.length - 1].data().createdAt.toMillis()) : null;
    res.json({ items, nextCursor, unreadCount });
  } catch (err) {
    console.error('GET /notifications error:', err);
    res.status(500).json({ error: 'Bildirishnomalarni yuklab bo‘lmadi' });
  }
});

app.patch('/api/notifications/:id/read', requireAuth, async (req, res) => {
  try {
    const ref = db.collection('notifications').doc(req.params.id);
    const snap = await ref.get();
    if (!snap.exists) return res.status(404).json({ error: 'Topilmadi' });
    if (String(snap.data().recipientId) !== req.userId) return res.status(403).json({ error: 'Ruxsat yo‘q' });
    await ref.update({ read: true });
    res.json({ ok: true, unreadCount: await getUnreadCount(req.userId) });
  } catch (err) {
    console.error('PATCH /read error:', err);
    res.status(500).json({ error: 'Yangilab bo‘lmadi' });
  }
});

app.post('/api/notifications/read-all', requireAuth, async (req, res) => {
  try {
    const snap = await db.collection('notifications')
      .where('recipientId', '==', req.userId)
      .where('read', '==', false)
      .limit(400)
      .get();
    const batch = db.batch();
    snap.docs.forEach((doc) => batch.update(doc.ref, { read: true }));
    if (!snap.empty) await batch.commit();
    res.json({ ok: true, unreadCount: 0 });
  } catch (err) {
    console.error('POST /read-all error:', err);
    res.status(500).json({ error: 'Yangilab bo‘lmadi' });
  }
});

app.delete('/api/notifications/:id', requireAuth, async (req, res) => {
  try {
    const ref = db.collection('notifications').doc(req.params.id);
    const snap = await ref.get();
    if (!snap.exists) return res.status(404).json({ error: 'Topilmadi' });
    if (String(snap.data().recipientId) !== req.userId) return res.status(403).json({ error: 'Ruxsat yo‘q' });
    await ref.delete();
    res.json({ ok: true, unreadCount: await getUnreadCount(req.userId) });
  } catch (err) {
    console.error('DELETE /notifications/:id error:', err);
    res.status(500).json({ error: 'O‘chirib bo‘lmadi' });
  }
});

// Real-time SSE (Firestore onSnapshot -> barcha qurilmalar sinxron)
app.get('/api/notifications/stream', requireAuth, (req, res) => {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders?.();

  let initial = true;
  const unsub = db.collection('notifications')
    .where('recipientId', '==', req.userId)
    .orderBy('createdAt', 'desc')
    .limit(1)
    .onSnapshot(async (snap) => {
      try {
        const unreadCount = await getUnreadCount(req.userId);
        let item = null;
        if (!initial && snap.docs.length) {
          const doc = snap.docs[0];
          const d = doc.data();
          const senderSnap = await db.collection('users').doc(String(d.senderId)).get();
          item = {
            id: doc.id,
            type: d.type,
            senderId: String(d.senderId),
            sender: senderSnap.exists ? toPublicUser(senderSnap) : { id: String(d.senderId) },
            postId: d.postId || null,
            commentId: d.commentId || null,
            previewText: d.previewText || '',
            read: Boolean(d.read),
            createdAt: d.createdAt?.toMillis?.() || Date.now()
          };
        }
        initial = false;
        res.write(`event: notification\ndata: ${JSON.stringify({ unreadCount, item })}\n\n`);
      } catch (err) {
        console.error('SSE snapshot error:', err);
      }
    }, (err) => {
      console.error('SSE listener error:', err);
      res.end();
    });

  const keepAlive = setInterval(() => res.write(': ping\n\n'), 25000);
  req.on('close', () => {
    clearInterval(keepAlive);
    unsub();
  });
});

app.use(express.static(__dirname));
app.listen(process.env.PORT || 3000);