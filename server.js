// server.js qo‘shimcha qismi (multer + Firebase Storage + Users sxemasi)
const multer = require('multer');
const bucket = admin.storage().bucket(); // FIREBASE_STORAGE_BUCKET env yoki default bucket

const USERNAME_RE = /^[a-zA-Z0-9_]{3,24}$/;
const MAX_AVATAR_BYTES = 3 * 1024 * 1024;
const MAX_BANNER_BYTES = 5 * 1024 * 1024;

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_BANNER_BYTES }
});

// Magic-byte tekshiruvi: kengaytma/MIME aldamchiliklarining oldini oladi
function detectImageMime(buf) {
  if (!buf || buf.length < 12) return null;
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return { mime: 'image/jpeg', ext: 'jpg' };
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return { mime: 'image/png', ext: 'png' };
  if (buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') return { mime: 'image/webp', ext: 'webp' };
  return null;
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
