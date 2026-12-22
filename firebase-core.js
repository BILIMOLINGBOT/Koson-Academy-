// firebase-core.js — L.uz / Lenta yagona Firebase + Firestore + Notification moduli
import { initializeApp, getApps, getApp } from 'https://www.gstatic.com/firebasejs/10.14.1/firebase-app.js';
import {
  getAuth,
  signInWithCustomToken,
  onAuthStateChanged
} from 'https://www.gstatic.com/firebasejs/10.14.1/firebase-auth.js';
import {
  getFirestore,
  collection,
  doc,
  getDoc,
  getDocs,
  addDoc,
  setDoc,
  updateDoc,
  deleteDoc,
  onSnapshot,
  query,
  where,
  orderBy,
  limit,
  startAfter,
  runTransaction,
  writeBatch,
  increment,
  serverTimestamp
} from 'https://www.gstatic.com/firebasejs/10.14.1/firebase-firestore.js';

// =============================================================================
// 1. SOZLAMALAR (O‘zingizning eski firebase-core.js dagi qiymatlarni qo‘ying)
// =============================================================================
const FIREBASE_CONFIG = {
  apiKey: 'YOUR_API_KEY',
  authDomain: 'YOUR_PROJECT_ID.firebaseapp.com',
  projectId: 'YOUR_PROJECT_ID',
  storageBucket: 'YOUR_PROJECT_ID.appspot.com',
  messagingSenderId: 'YOUR_SENDER_ID',
  appId: 'YOUR_APP_ID'
};

// Kolleksiya nomlari (Firestore bilan bir xil bo‘lishi kerak)
const COLLECTIONS = {
  users: 'users',
  posts: 'posts',
  comments: 'comments',
  notifications: 'notifications' // Agar bazangizda "luz_notifications" bo‘lsa, shu yerda almashtiring
};

const STORAGE_KEYS = {
  usersDir: 'lenta_users_v1',
  notifPrefix: 'lenta_notifications_user_'
};

const AUTH_API_ENDPOINT = '/api/auth';
const AUTH_TIMEOUT_MS = 5000;
const USER_CACHE_TTL_MS = 60 * 1000;
const BATCH_CHUNK_SIZE = 450;

// =============================================================================
// 2. XAVFSIZ STORAGE VA YORDAMCHI FUNKSIYALAR
// =============================================================================
const memoryFallback = new Map();

const safeStorage = {
  getJSON(key, fallback = null) {
    try {
      const raw = window.localStorage.getItem(key);
      if (raw === null) return fallback;
      const parsed = JSON.parse(raw);
      return parsed ?? fallback;
    } catch (_) {
      return memoryFallback.has(key) ? memoryFallback.get(key) : fallback;
    }
  },
  setJSON(key, value) {
    try {
      window.localStorage.setItem(key, JSON.stringify(value));
      return true;
    } catch (_) {
      memoryFallback.set(key, value);
      return false;
    }
  }
};

function extractInitials(name) {
  const clean = String(name || '').trim();
  if (!clean) return 'U';
  const words = clean.split(/\s+/).filter(Boolean);
  const chars = [];
  for (const w of words) {
    const cp = Array.from(w);
    const found = cp.find((ch) => /[\p{L}\p{N}]/u.test(ch));
    if (found) chars.push(found.toUpperCase());
    else if (cp[0]) chars.push(cp[0]);
    if (chars.length === 2) break;
  }
  return chars.join('') || 'U';
}

function formatCount(num) {
  const n = Math.max(0, Number(num || 0));
  if (n >= 999950) return (n / 1000000).toFixed(1).replace(/\.0$/, '') + 'M';
  if (n >= 999.95) return (n / 1000).toFixed(1).replace(/\.0$/, '') + 'K';
  return String(Math.round(n));
}

function formatRelativeTime(createdAtMs) {
  const ms = Number(createdAtMs || Date.now());
  const diffSec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  if (diffSec < 45) return 'hozir';
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin} daq`;
  const diffHour = Math.floor(diffMin / 60);
  if (diffHour < 24) return `${diffHour} soat`;
  const diffDay = Math.floor(diffHour / 24);
  if (diffDay < 7) return `${diffDay} kun`;
  const d = new Date(ms);
  const months = ['yan', 'fev', 'mar', 'apr', 'may', 'iyn', 'iyl', 'avg', 'sen', 'okt', 'noy', 'dek'];
  return `${d.getDate()} ${months[d.getMonth()]}`;
}

function extractTimestampMs(val) {
  if (typeof val === 'number' && Number.isFinite(val)) return val;
  if (val && typeof val.toMillis === 'function') return val.toMillis();
  if (val && typeof val.seconds === 'number') return val.seconds * 1000;
  if (typeof val === 'string') {
    const parsed = Date.parse(val);
    if (!Number.isNaN(parsed)) return parsed;
  }
  return Date.now();
}

function chunkArray(arr, size = BATCH_CHUNK_SIZE) {
  const out = [];
  for (let i = 0; i < arr.length; i += size) {
    out.push(arr.slice(i, i + size));
  }
  return out;
}

function isPlaceholderConfig(cfg) {
  if (!cfg || typeof cfg !== 'object') return true;
  if (!cfg.apiKey || !cfg.projectId || !cfg.appId) return true;
  return (
    String(cfg.apiKey).startsWith('YOUR_') ||
    String(cfg.projectId).startsWith('YOUR_') ||
    String(cfg.appId).startsWith('YOUR_')
  );
}

// =============================================================================
// 3. ICHKI HOLAT VA KESHLAR
// =============================================================================
let app = null;
let auth = null;
let db = null;
let ready = false;
let initPromise = null;

// Foydalanuvchi keshi: userId -> { data, updatedAt }
const usersCache = new Map();
const inFlightUserFetches = new Set();

// Reaksiya keshlari (0 ortiqcha N+1 o‘qish bilan liked/saved holatini ko‘rsatish)
let activeReactionUserId = null;
const userLikedKeys = new Set(); // "${colName}_${targetId}"
const userSavedKeys = new Set(); // "${colName}_${targetId}"
let unsubLikedListener = null;
let unsubSavedListener = null;
const reactionSubscribers = new Set();

// Joriy sessiyada ko‘rilgan postlar (takroriy transactionlarni oldini oladi)
const sessionViewedPostIds = new Set();

function notifyReactionSubscribers() {
  reactionSubscribers.forEach((cb) => {
    try { cb(); } catch (_) {}
  });
}

function writeUserToLocalDir(userObj) {
  if (!userObj || !userObj.id) return;
  const dir = safeStorage.getJSON(STORAGE_KEYS.usersDir, {});
  const uid = String(userObj.id);
  dir[uid] = { ...(dir[uid] || {}), ...userObj, id: uid };
  safeStorage.setJSON(STORAGE_KEYS.usersDir, dir);
}

function getCachedUser(userId) {
  if (!userId) return null;
  const uid = String(userId);
  const entry = usersCache.get(uid);
  if (entry?.data) return entry.data;
  const dir = safeStorage.getJSON(STORAGE_KEYS.usersDir, {});
  return dir[uid] || null;
}

function setCachedUser(userObj) {
  if (!userObj || !userObj.id) return;
  const uid = String(userObj.id);
  const prev = usersCache.get(uid)?.data || {};
  const merged = { ...prev, ...userObj, id: uid };
  usersCache.set(uid, { data: merged, updatedAt: Date.now() });
  writeUserToLocalDir(merged);
}

function setCachedUserVerified(targetUserId, verified) {
  if (!targetUserId) return;
  const uid = String(targetUserId);
  const flag = Boolean(verified);
  const prev = getCachedUser(uid) || { id: uid };
  setCachedUser({ ...prev, id: uid, verified: flag });
  notifyReactionSubscribers();
}

function resolveAuthorVerified(authorId, fallback = false) {
  const cached = getCachedUser(authorId);
  if (cached && typeof cached.verified === 'boolean') return cached.verified;
  return Boolean(fallback);
}

async function warmUsersCache(userIds = [], onAnyUpdated = null) {
  if (!db) return;
  const now = Date.now();
  const uniqueIds = Array.from(new Set(userIds.map((id) => String(id || '')).filter(Boolean)));
  const toFetch = uniqueIds.filter((uid) => {
    if (inFlightUserFetches.has(uid)) return false;
    const entry = usersCache.get(uid);
    return !entry || now - entry.updatedAt > USER_CACHE_TTL_MS;
  }).slice(0, 15);

  if (toFetch.length === 0) return;

  toFetch.forEach((uid) => inFlightUserFetches.add(uid));
  let updated = false;

  await Promise.allSettled(
    toFetch.map(async (uid) => {
      try {
        const snap = await getDoc(doc(db, COLLECTIONS.users, uid));
        if (snap.exists()) {
          const d = snap.data();
          setCachedUser({
            id: uid,
            name: d.name || 'Foydalanuvchi',
            firstName: d.firstName || '',
            handle: d.handle || d.username || `@id${uid}`,
            photoUrl: d.photoUrl || '',
            initials: d.initials || extractInitials(d.name),
            verified: Boolean(d.verified ?? d.isVerified ?? false)
          });
          updated = true;
        } else {
          // Topilmasa ham qayta-qayta o‘qimaslik uchun TTL belgilaymiz
          const existing = getCachedUser(uid);
          if (existing) {
            usersCache.set(uid, { data: existing, updatedAt: Date.now() });
          }
        }
      } catch (_) {
        // Ruxsat yoki tarmoq xatosida asosiy oqim buzilmasin
      } finally {
        inFlightUserFetches.delete(uid);
      }
    })
  );

  if (updated && typeof onAnyUpdated === 'function') {
    try { onAnyUpdated(); } catch (_) {}
  }
}

// =============================================================================
// 4. FOYDALANUVCHI REAKSIYALARINI REALTIME KUZATISH (LIKED / SAVED)
// =============================================================================
function stopUserReactionsListeners() {
  if (typeof unsubLikedListener === 'function') {
    unsubLikedListener();
    unsubLikedListener = null;
  }
  if (typeof unsubSavedListener === 'function') {
    unsubSavedListener();
    unsubSavedListener = null;
  }
  activeReactionUserId = null;
}

function ensureUserReactionsSubscription(userId) {
  if (!db || !userId) return;
  const uid = String(userId);
  if (activeReactionUserId === uid && unsubLikedListener && unsubSavedListener) return;

  stopUserReactionsListeners();
  activeReactionUserId = uid;

  try {
    unsubLikedListener = onSnapshot(
      collection(db, COLLECTIONS.users, uid, 'likedItems'),
      (snap) => {
        userLikedKeys.clear();
        snap.docs.forEach((d) => userLikedKeys.add(d.id));
        notifyReactionSubscribers();
      },
      (err) => {
        console.warn('[likedItems listener skipped]:', err?.message || err);
      }
    );
  } catch (_) {}

  try {
    unsubSavedListener = onSnapshot(
      collection(db, COLLECTIONS.users, uid, 'savedItems'),
      (snap) => {
        userSavedKeys.clear();
        snap.docs.forEach((d) => userSavedKeys.add(d.id));
        notifyReactionSubscribers();
      },
      (err) => {
        console.warn('[savedItems listener skipped]:', err?.message || err);
      }
    );
  } catch (_) {}
}

// =============================================================================
// 5. NORMALIZATSIYA (POST, IZOH, BILDIRISHNOMA)
// =============================================================================
function normalizePost(docSnap) {
  const data = typeof docSnap.data === 'function' ? docSnap.data() : docSnap;
  const id = String(docSnap.id || data.id || '');
  const authorId = String(data.authorId || '');
  const cachedAuthor = getCachedUser(authorId);
  const createdAtMs = extractTimestampMs(data.createdAtMs ?? data.createdAt);
  const authorName = cachedAuthor?.name || data.author || 'Foydalanuvchi';
  const reactionKey = `posts_${id}`;

  return {
    id,
    clientTempId: data.clientTempId || '',
    authorId,
    author: authorName,
    handle: cachedAuthor?.handle || data.handle || `@id${authorId}`,
    photoUrl: cachedAuthor?.photoUrl ?? data.photoUrl ?? '',
    initials: data.initials || extractInitials(authorName),
    authorVerified: resolveAuthorVerified(authorId, data.authorVerified ?? data.verified ?? false),
    createdAtMs,
    time: formatRelativeTime(createdAtMs),
    text: String(data.text || ''),
    views: Math.max(0, Number(data.views ?? data.viewsCount ?? 0)),
    likes: Math.max(0, Number(data.likes ?? data.likesCount ?? 0)),
    liked: userLikedKeys.has(reactionKey),
    saved: userSavedKeys.has(reactionKey),
    commentsCount: Math.max(0, Number(data.commentsCount ?? 0)),
    comments: [],
    isLocalOnly: false
  };
}

function normalizeComment(docSnap) {
  const data = typeof docSnap.data === 'function' ? docSnap.data() : docSnap;
  const id = String(docSnap.id || data.id || '');
  const authorId = String(data.authorId || '');
  const cachedAuthor = getCachedUser(authorId);
  const createdAtMs = extractTimestampMs(data.createdAtMs ?? data.createdAt);
  const authorName = cachedAuthor?.name || data.author || 'Foydalanuvchi';
  const reactionKey = `comments_${id}`;

  return {
    id,
    postId: String(data.postId || ''),
    parentCommentId: data.parentCommentId ? String(data.parentCommentId) : null,
    replyToHandle: data.replyToHandle || '',
    authorId,
    author: authorName,
    handle: cachedAuthor?.handle || data.handle || `@id${authorId}`,
    photoUrl: cachedAuthor?.photoUrl ?? data.photoUrl ?? '',
    initials: data.initials || extractInitials(authorName),
    authorVerified: resolveAuthorVerified(authorId, data.authorVerified ?? data.verified ?? false),
    createdAtMs,
    time: formatRelativeTime(createdAtMs),
    text: String(data.text || ''),
    likes: Math.max(0, Number(data.likes ?? data.likesCount ?? 0)),
    liked: userLikedKeys.has(reactionKey),
    saved: userSavedKeys.has(reactionKey),
    replies: []
  };
}

function buildCommentsTree(flatComments) {
  const sorted = flatComments.slice().sort((a, b) => a.createdAtMs - b.createdAtMs);
  const byId = new Map();
  sorted.forEach((c) => {
    byId.set(c.id, { ...c, replies: [] });
  });

  const roots = [];
  sorted.forEach((raw) => {
    const node = byId.get(raw.id);
    if (node.parentCommentId && node.parentCommentId !== node.id && byId.has(node.parentCommentId)) {
      const parent = byId.get(node.parentCommentId);
      if (!node.replyToHandle) node.replyToHandle = parent.handle;
      parent.replies.push(node);
    } else {
      roots.push(node);
    }
  });
  return roots;
}

function normalizeNotification(docSnap) {
  const data = typeof docSnap.data === 'function' ? docSnap.data() : docSnap;
  const id = String(docSnap.id || data.id || '');
  const actorId = String(data.actorId ?? data.senderId ?? '');
  const cachedActor = getCachedUser(actorId);
  const actorName = cachedActor?.name || data.actorName || data.senderName || 'Foydalanuvchi';
  const actorPhoto = cachedActor?.photoUrl ?? data.actorPhoto ?? data.senderAvatar ?? '';
  const actorHandle = cachedActor?.handle || data.actorHandle || data.senderHandle || '';
  const actorVerified = resolveAuthorVerified(actorId, data.actorVerified ?? data.senderVerified ?? false);
  const createdAtMs = extractTimestampMs(data.createdAtMs ?? data.createdAt);
  const isRead = data.isRead === true || data.read === true;

  return {
    id,
    recipientId: String(data.recipientId || ''),
    type: String(data.type || 'like'),
    actorId,
    senderId: actorId,
    actorName,
    senderName: actorName,
    actorPhoto,
    senderAvatar: actorPhoto,
    actorInitials: data.actorInitials || extractInitials(actorName),
    actorHandle,
    actorVerified,
    postId: data.postId ? String(data.postId) : '',
    commentId: data.commentId ? String(data.commentId) : '',
    previewText: typeof data.previewText === 'string' ? data.previewText : '',
    isRead,
    read: isRead,
    createdAtMs
  };
}

// =============================================================================
// 6. TELEGRAM initData ORQALI FIREBASE AUTH (TIMEOUT BILAN)
// =============================================================================
async function tryTelegramCustomAuth() {
  const initData = window.Telegram?.WebApp?.initData;
  if (!initData || !auth) return;

  // Agar sessiya allaqachon faol bo‘lsa qayta so‘rov yubormaymiz
  if (auth.currentUser) return;

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), AUTH_TIMEOUT_MS);

  try {
    const res = await fetch(AUTH_API_ENDPOINT, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Telegram-Init-Data': initData
      },
      body: JSON.stringify({ initData }),
      signal: controller.signal
    });

    if (!res.ok) return;
    const data = await res.json().catch(() => null);
    const token = data?.customToken || data?.firebaseToken || data?.token;
    if (token) {
      await signInWithCustomToken(auth, token);
    }
  } catch (err) {
    console.warn('[Telegram auth skipped]:', err?.message || err);
  } finally {
    clearTimeout(timeoutId);
  }
}

async function waitInitialAuthState() {
  if (!auth) return;
  await new Promise((resolve) => {
    const timer = setTimeout(resolve, 1500);
    const unsub = onAuthStateChanged(
      auth,
      () => {
        clearTimeout(timer);
        unsub();
        resolve();
      },
      () => {
        clearTimeout(timer);
        unsub();
        resolve();
      }
    );
  });
}

function isReady() {
  return Boolean(ready && db);
}

// =============================================================================
// 7. FOYDALANUVCHI SINXRONIZATSIYASI
// =============================================================================
async function syncUser(currentUser) {
  if (!isReady() || !currentUser?.id) return currentUser;
  const uid = String(currentUser.id);
  const userRef = doc(db, COLLECTIONS.users, uid);

  ensureUserReactionsSubscription(uid);

  const cleanName = String(currentUser.name || 'Foydalanuvchi').trim();
  const cleanHandle = currentUser.handle
    ? (currentUser.handle.startsWith('@') ? currentUser.handle : `@${currentUser.handle}`)
    : `@id${uid}`;

  let existing = null;
  try {
    const snap = await getDoc(userRef);
    if (snap.exists()) existing = snap.data();
  } catch (_) {}

  // Serverdagi verified va postsCount qiymatlarini hech qachon bekor qilmaymiz
  const serverVerified = Boolean(existing?.verified ?? existing?.isVerified ?? false);
  const nowMs = Date.now();

  const payload = {
    id: uid,
    telegramId: uid,
    name: cleanName,
    firstName: currentUser.firstName || cleanName.split(/\s+/)[0] || cleanName,
    handle: cleanHandle,
    username: cleanHandle,
    photoUrl: currentUser.photoUrl || existing?.photoUrl || '',
    initials: extractInitials(cleanName),
    lastSeenAt: serverTimestamp(),
    updatedAt: serverTimestamp()
  };

  if (!existing) {
    payload.verified = false;
    payload.postsCount = 0;
    payload.createdAt = serverTimestamp();
    payload.createdAtMs = nowMs;
  }

  await setDoc(userRef, payload, { merge: true });

  const mergedUser = {
    ...currentUser,
    id: uid,
    name: payload.name,
    firstName: payload.firstName,
    handle: payload.handle,
    photoUrl: payload.photoUrl,
    initials: payload.initials,
    verified: serverVerified
  };

  setCachedUser(mergedUser);
  return mergedUser;
}


// =============================================================================
// 8. POSTLAR: REALTIME, PAGINATSIYA, YARATISH, TAHRIRLASH, O‘CHIRISH
// =============================================================================
function subscribePosts(currentUserId, pageSize, onUpdate, onError) {
  if (!isReady()) {
    onError?.(new Error('Firebase ulanmagan'));
    return () => {};
  }

  const uid = currentUserId ? String(currentUserId) : '';
  if (uid) ensureUserReactionsSubscription(uid);

  const safeLimit = Math.max(1, Math.min(100, Number(pageSize) || 20));
  let latestSnapshot = null;
  let unsubQuery = null;

  const emit = () => {
    if (!latestSnapshot) return;
    const rawDocs = latestSnapshot.docs;
    const hasMore = rawDocs.length > safeLimit;
    const pageDocs = hasMore ? rawDocs.slice(0, safeLimit) : rawDocs;
    const lastDoc = pageDocs.length > 0 ? pageDocs[pageDocs.length - 1] : null;
    const posts = pageDocs.map(normalizePost);

    onUpdate?.({ posts, lastDoc, hasMore });
    warmUsersCache(posts.map((p) => p.authorId), emit);
  };

  const reactionListener = () => emit();
  reactionSubscribers.add(reactionListener);

  const q = query(
    collection(db, COLLECTIONS.posts),
    orderBy('createdAt', 'desc'),
    limit(safeLimit + 1)
  );

  unsubQuery = onSnapshot(
    q,
    (snap) => {
      latestSnapshot = snap;
      emit();
    },
    (err) => {
      console.error('[subscribePosts error]:', err);
      onError?.(err);
    }
  );

  return () => {
    reactionSubscribers.delete(reactionListener);
    if (typeof unsubQuery === 'function') unsubQuery();
  };
}

async function fetchMorePosts(currentUserId, lastDoc, pageSize = 20) {
  if (!isReady()) throw new Error('Firebase ulanmagan');
  if (!lastDoc) return { posts: [], lastDoc: null, hasMore: false };

  if (currentUserId) ensureUserReactionsSubscription(String(currentUserId));

  const safeLimit = Math.max(1, Math.min(100, Number(pageSize) || 20));
  const q = query(
    collection(db, COLLECTIONS.posts),
    orderBy('createdAt', 'desc'),
    startAfter(lastDoc),
    limit(safeLimit + 1)
  );

  const snap = await getDocs(q);
  const rawDocs = snap.docs;
  const hasMore = rawDocs.length > safeLimit;
  const pageDocs = hasMore ? rawDocs.slice(0, safeLimit) : rawDocs;
  const nextLastDoc = pageDocs.length > 0 ? pageDocs[pageDocs.length - 1] : null;
  const posts = pageDocs.map(normalizePost);

  warmUsersCache(posts.map((p) => p.authorId));
  return { posts, lastDoc: nextLastDoc, hasMore };
}

async function fetchPostById(postId, currentUserId) {
  if (!isReady() || !postId) return null;
  if (currentUserId) ensureUserReactionsSubscription(String(currentUserId));

  const snap = await getDoc(doc(db, COLLECTIONS.posts, String(postId)));
  if (!snap.exists()) return null;

  const post = normalizePost(snap);
  await warmUsersCache([post.authorId]);
  return normalizePost(snap);
}

function subscribeSinglePost(postId, currentUserId, onUpdate, onDeleted, onError) {
  if (!isReady() || !postId) {
    onError?.(new Error('Post ID noto‘g‘ri'));
    return () => {};
  }

  const pid = String(postId);
  if (currentUserId) ensureUserReactionsSubscription(String(currentUserId));

  let latestSnap = null;
  const emit = () => {
    if (!latestSnap) return;
    if (!latestSnap.exists()) {
      onDeleted?.();
      return;
    }
    const post = normalizePost(latestSnap);
    onUpdate?.(post);
    warmUsersCache([post.authorId], emit);
  };

  const reactionListener = () => emit();
  reactionSubscribers.add(reactionListener);

  const unsubDoc = onSnapshot(
    doc(db, COLLECTIONS.posts, pid),
    (snap) => {
      latestSnap = snap;
      emit();
    },
    (err) => {
      console.error('[subscribeSinglePost error]:', err);
      onError?.(err);
    }
  );

  return () => {
    reactionSubscribers.delete(reactionListener);
    unsubDoc();
  };
}

async function recordUniqueView(postId, userId) {
  if (!isReady() || !postId || !userId) return;
  const pid = String(postId);
  const uid = String(userId);
  const sessionKey = `${pid}_${uid}`;
  if (sessionViewedPostIds.has(sessionKey)) return;

  const postRef = doc(db, COLLECTIONS.posts, pid);
  const viewRef = doc(db, COLLECTIONS.posts, pid, 'views', uid);

  await runTransaction(db, async (tx) => {
    const viewSnap = await tx.get(viewRef);
    if (viewSnap.exists()) return;
    const postSnap = await tx.get(postRef);
    if (!postSnap.exists()) return;

    const currentViews = Math.max(0, Number(postSnap.data().views ?? 0));
    tx.set(viewRef, { userId: uid, viewedAt: serverTimestamp() });
    tx.update(postRef, { views: currentViews + 1 });
  });

  sessionViewedPostIds.add(sessionKey);
}

async function createPost(currentUser, text) {
  if (!isReady()) throw new Error('Firebase ulanmagan');
  const cleanText = String(text || '').trim();
  if (!cleanText) throw new Error('Post matni bo‘sh bo‘lishi mumkin emas');

  const uid = String(currentUser.id);
  const nowMs = Date.now();
  const clientTempId = `tmp_${nowMs}_${Math.random().toString(36).slice(2, 7)}`;
  const cached = getCachedUser(uid);
  const authorName = cached?.name || currentUser.name || 'Foydalanuvchi';
  const handle = cached?.handle || currentUser.handle || `@id${uid}`;

  const docRef = await addDoc(collection(db, COLLECTIONS.posts), {
    clientTempId,
    authorId: uid,
    author: authorName,
    handle,
    photoUrl: cached?.photoUrl ?? currentUser.photoUrl ?? '',
    initials: extractInitials(authorName),
    authorVerified: resolveAuthorVerified(uid, currentUser.verified),
    text: cleanText,
    views: 0,
    likes: 0,
    commentsCount: 0,
    createdAt: serverTimestamp(),
    createdAtMs: nowMs
  });

  // Foydalanuvchining jami postlari sonini oshirish (xato bo‘lsa postni bekor qilmaydi)
  try {
    await setDoc(doc(db, COLLECTIONS.users, uid), { postsCount: increment(1) }, { merge: true });
  } catch (_) {}

  return docRef.id;
}

// =============================================================================
// 9. IZOHLAR VA CHEKSIZ CHUQUR JAVOBLAR DARAXTI
// =============================================================================
function subscribePostComments(postId, currentUserId, commentsLimit, onUpdate, onError) {
  if (!isReady() || !postId) {
    onError?.(new Error('Post ID noto‘g‘ri'));
    return () => {};
  }

  const pid = String(postId);
  if (currentUserId) ensureUserReactionsSubscription(String(currentUserId));

  const safeLimit = Math.max(1, Math.min(300, Number(commentsLimit) || 30));
  let latestDocs = null;
  let usedFallback = false;
  let unsubQuery = null;

  const emit = () => {
    if (!latestDocs) return;
    let items;
    let hasMoreComments;

    if (usedFallback) {
      const sorted = latestDocs.map(normalizeComment).sort((a, b) => a.createdAtMs - b.createdAtMs);
      hasMoreComments = sorted.length > safeLimit;
      items = hasMoreComments ? sorted.slice(0, safeLimit) : sorted;
    } else {
      hasMoreComments = latestDocs.length > safeLimit;
      const sliced = hasMoreComments ? latestDocs.slice(0, safeLimit) : latestDocs;
      items = sliced.map(normalizeComment);
    }

    const commentsTree = buildCommentsTree(items);
    onUpdate?.({ commentsTree, hasMoreComments });
    warmUsersCache(items.map((c) => c.authorId), emit);
  };

  const reactionListener = () => emit();
  reactionSubscribers.add(reactionListener);

  const startFallbackListener = () => {
    usedFallback = true;
    const fbQ = query(collection(db, COLLECTIONS.comments), where('postId', '==', pid));
    unsubQuery = onSnapshot(
      fbQ,
      (snap) => {
        latestDocs = snap.docs;
        emit();
      },
      (err) => {
        console.error('[subscribePostComments fallback error]:', err);
        onError?.(err);
      }
    );
  };

  const indexedQ = query(
    collection(db, COLLECTIONS.comments),
    where('postId', '==', pid),
    orderBy('createdAt', 'asc'),
    limit(safeLimit + 1)
  );

  unsubQuery = onSnapshot(
    indexedQ,
    (snap) => {
      latestDocs = snap.docs;
      emit();
    },
    (err) => {
      if (err?.code === 'failed-precondition' && !usedFallback) {
        console.warn('[Firestore index tavsiya etiladi — comments(postId, createdAt)]:', err.message);
        if (typeof unsubQuery === 'function') unsubQuery();
        startFallbackListener();
        return;
      }
      console.error('[subscribePostComments error]:', err);
      onError?.(err);
    }
  );

  return () => {
    reactionSubscribers.delete(reactionListener);
    if (typeof unsubQuery === 'function') unsubQuery();
  };
}

async function createComment(postId, currentUser, text, parentCommentId = null, recipientId = null) {
  if (!isReady()) throw new Error('Firebase ulanmagan');
  const pid = String(postId);
  const cleanText = String(text || '').trim();
  if (!cleanText) throw new Error('Izoh matni bo‘sh bo‘lishi mumkin emas');

  const uid = String(currentUser.id);
  const parentId = parentCommentId ? String(parentCommentId) : null;
  const cached = getCachedUser(uid);
  const authorName = cached?.name || currentUser.name || 'Foydalanuvchi';
  const handle = cached?.handle || currentUser.handle || `@id${uid}`;

  let replyToHandle = '';
  let resolvedRecipientId = recipientId ? String(recipientId) : '';

  if (parentId) {
    try {
      const parentSnap = await getDoc(doc(db, COLLECTIONS.comments, parentId));
      if (parentSnap.exists()) {
        const pd = parentSnap.data();
        replyToHandle = pd.handle || '';
        if (!resolvedRecipientId && pd.authorId) {
          resolvedRecipientId = String(pd.authorId);
        }
      }
    } catch (_) {}
  } else if (!resolvedRecipientId) {
    try {
      const postSnap = await getDoc(doc(db, COLLECTIONS.posts, pid));
      if (postSnap.exists() && postSnap.data().authorId) {
        resolvedRecipientId = String(postSnap.data().authorId);
      }
    } catch (_) {}
  }

  const commentRef = doc(collection(db, COLLECTIONS.comments));
  const postRef = doc(db, COLLECTIONS.posts, pid);
  const nowMs = Date.now();

  const batch = writeBatch(db);
  batch.set(commentRef, {
    postId: pid,
    parentCommentId: parentId,
    replyToHandle,
    authorId: uid,
    author: authorName,
    handle,
    photoUrl: cached?.photoUrl ?? currentUser.photoUrl ?? '',
    initials: extractInitials(authorName),
    authorVerified: resolveAuthorVerified(uid, currentUser.verified),
    text: cleanText,
    likes: 0,
    createdAt: serverTimestamp(),
    createdAtMs: nowMs
  });
  batch.update(postRef, { commentsCount: increment(1) });
  await batch.commit();

  // Bildirishnoma yaratish (o‘ziga o‘zi yubormaydi)
  if (resolvedRecipientId && resolvedRecipientId !== uid) {
    createNotification({
      recipientId: resolvedRecipientId,
      type: parentId ? 'reply' : 'comment',
      actorId: uid,
      actorName: authorName,
      actorPhoto: cached?.photoUrl ?? currentUser.photoUrl ?? '',
      actorInitials: extractInitials(authorName),
      actorHandle: handle,
      actorVerified: resolveAuthorVerified(uid, currentUser.verified),
      postId: pid,
      commentId: commentRef.id,
      previewText: cleanText.slice(0, 200)
    }).catch((err) => console.warn('[comment notification error]:', err));
  }

  return commentRef.id;
}

// =============================================================================
// 10. TAHRIRLASH VA KASKAD O‘CHIRISH
// =============================================================================
async function updateText(colName, docId, newText) {
  if (!isReady()) throw new Error('Firebase ulanmagan');
  if (colName !== 'posts' && colName !== 'comments') {
    throw new Error('Noto‘g‘ri kolleksiya nomi');
  }
  const cleanText = String(newText || '').trim();
  if (!cleanText) throw new Error('Matn bo‘sh bo‘lishi mumkin emas');

  await updateDoc(doc(db, colName, String(docId)), {
    text: cleanText,
    updatedAt: serverTimestamp()
  });
}

async function deletePostCascade(postId, authorId = null) {
  if (!isReady()) throw new Error('Firebase ulanmagan');
  const pid = String(postId);

  const commentsSnap = await getDocs(
    query(collection(db, COLLECTIONS.comments), where('postId', '==', pid))
  );
  const refsToDelete = commentsSnap.docs.map((d) => d.ref);
  refsToDelete.push(doc(db, COLLECTIONS.posts, pid));

  for (const chunk of chunkArray(refsToDelete)) {
    const batch = writeBatch(db);
    chunk.forEach((ref) => batch.delete(ref));
    await batch.commit();
  }

  // Post muallifining postsCount qiymatini xavfsiz kamaytirish
  if (authorId) {
    try {
      const userRef = doc(db, COLLECTIONS.users, String(authorId));
      await runTransaction(db, async (tx) => {
        const snap = await tx.get(userRef);
        if (!snap.exists()) return;
        const curr = Math.max(0, Number(snap.data().postsCount || 0));
        tx.update(userRef, { postsCount: Math.max(0, curr - 1) });
      });
    } catch (_) {}
  }

  // O‘chirilgan postga tegishli eskirgan bildirishnomalarni tozalash (best-effort)
  try {
    const notifSnap = await getDocs(
      query(collection(db, COLLECTIONS.notifications), where('postId', '==', pid))
    );
    for (const chunk of chunkArray(notifSnap.docs.map((d) => d.ref))) {
      const batch = writeBatch(db);
      chunk.forEach((ref) => batch.delete(ref));
      await batch.commit();
    }
  } catch (_) {}
}

async function deleteCommentCascade(postId, commentId) {
  if (!isReady()) throw new Error('Firebase ulanmagan');
  const pid = String(postId);
  const targetId = String(commentId);

  const commentsSnap = await getDocs(
    query(collection(db, COLLECTIONS.comments), where('postId', '==', pid))
  );

  const childrenMap = new Map();
  const docRefs = new Map();

  commentsSnap.docs.forEach((d) => {
    const id = String(d.id);
    docRefs.set(id, d.ref);
    const parentId = d.data().parentCommentId ? String(d.data().parentCommentId) : null;
    if (parentId) {
      if (!childrenMap.has(parentId)) childrenMap.set(parentId, []);
      childrenMap.get(parentId).push(id);
    }
  });

  // BFS orqali barcha ichki javoblarni yig‘ish
  const visited = new Set();
  const queueIds = [targetId];
  while (queueIds.length > 0) {
    const curr = queueIds.shift();
    if (visited.has(curr)) continue;
    visited.add(curr);
    const children = childrenMap.get(curr) || [];
    children.forEach((cid) => {
      if (!visited.has(cid)) queueIds.push(cid);
    });
  }

  const refsToDelete = [];
  visited.forEach((id) => {
    if (docRefs.has(id)) refsToDelete.push(docRefs.get(id));
  });
  if (refsToDelete.length === 0) {
    refsToDelete.push(doc(db, COLLECTIONS.comments, targetId));
  }

  for (const chunk of chunkArray(refsToDelete)) {
    const batch = writeBatch(db);
    chunk.forEach((ref) => batch.delete(ref));
    await batch.commit();
  }

  const removedCount = refsToDelete.length;
  const postRef = doc(db, COLLECTIONS.posts, pid);
  try {
    await runTransaction(db, async (tx) => {
      const snap = await tx.get(postRef);
      if (!snap.exists()) return;
      const curr = Math.max(0, Number(snap.data().commentsCount || 0));
      tx.update(postRef, { commentsCount: Math.max(0, curr - removedCount) });
    });
  } catch (_) {}
}

// =============================================================================
// 11. ATOMIK LIKE VA SAVE
// =============================================================================
async function toggleLikeAtomic(colName, targetId, currentUser, nextLiked, meta = {}) {
  if (!isReady()) throw new Error('Firebase ulanmagan');
  if (colName !== 'posts' && colName !== 'comments') {
    throw new Error('Noto‘g‘ri kolleksiya nomi');
  }

  const userObj = typeof currentUser === 'object' && currentUser !== null
    ? currentUser
    : { id: String(currentUser || '') };
  const uid = String(userObj.id || '');
  const tid = String(targetId || '');
  if (!uid || !tid) throw new Error('Foydalanuvchi yoki obyekt ID yo‘q');

  const targetRef = doc(db, colName, tid);
  const likeRef = doc(db, colName, tid, 'likes', uid);
  const mirrorRef = doc(db, COLLECTIONS.users, uid, 'likedItems', `${colName}_${tid}`);

  const txResult = await runTransaction(db, async (tx) => {
    const targetSnap = await tx.get(targetRef);
    if (!targetSnap.exists()) throw new Error('Obyekt topilmadi yoki o‘chirilgan');
    const likeSnap = await tx.get(likeRef);

    const currentLikes = Math.max(0, Number(targetSnap.data().likes ?? 0));
    const alreadyLiked = likeSnap.exists();
    const shouldLike = Boolean(nextLiked);

    let newLikes = currentLikes;
    let changedToLiked = false;

    if (shouldLike && !alreadyLiked) {
      newLikes = currentLikes + 1;
      changedToLiked = true;
      tx.set(likeRef, { userId: uid, createdAt: serverTimestamp() });
      tx.update(targetRef, { likes: newLikes });
    } else if (!shouldLike && alreadyLiked) {
      newLikes = Math.max(0, currentLikes - 1);
      tx.delete(likeRef);
      tx.update(targetRef, { likes: newLikes });
    }

    return { liked: shouldLike, likesCount: newLikes, changedToLiked };
  });

  // Mahalliy reaksiya to‘plamini darhol yangilash
  const key = `${colName}_${tid}`;
  if (txResult.liked) userLikedKeys.add(key);
  else userLikedKeys.delete(key);

  // Tezkor sinxronizatsiya uchun users/{uid}/likedItems oynasi (best-effort)
  try {
    if (txResult.liked) {
      await setDoc(mirrorRef, { colName, targetId: tid, createdAt: serverTimestamp() });
    } else {
      await deleteDoc(mirrorRef);
    }
  } catch (_) {}

  // Like bosilganda bildirishnoma yuborish
  if (txResult.changedToLiked && meta?.recipientId && String(meta.recipientId) !== uid) {
    const cached = getCachedUser(uid);
    const actorName = cached?.name || userObj.name || 'Foydalanuvchi';
    createNotification({
      recipientId: String(meta.recipientId),
      type: 'like',
      actorId: uid,
      actorName,
      actorPhoto: cached?.photoUrl ?? userObj.photoUrl ?? '',
      actorInitials: extractInitials(actorName),
      actorHandle: cached?.handle || userObj.handle || '',
      actorVerified: resolveAuthorVerified(uid, userObj.verified),
      postId: meta.postId ? String(meta.postId) : (colName === 'posts' ? tid : ''),
      commentId: meta.commentId ? String(meta.commentId) : (colName === 'comments' ? tid : ''),
      previewText: String(meta.previewText || '').slice(0, 200)
    }).catch((err) => console.warn('[like notification error]:', err));
  }

  return { liked: txResult.liked, likesCount: txResult.likesCount };
}

async function toggleSaveAtomic(colName, targetId, userId, nextSaved) {
  if (!isReady()) throw new Error('Firebase ulanmagan');
  if (colName !== 'posts' && colName !== 'comments') {
    throw new Error('Noto‘g‘ri kolleksiya nomi');
  }

  const uid = String(userId || '');
  const tid = String(targetId || '');
  if (!uid || !tid) throw new Error('Foydalanuvchi yoki obyekt ID yo‘q');

  const shouldSave = Boolean(nextSaved);
  const saveRef = doc(db, colName, tid, 'saves', uid);
  const mirrorRef = doc(db, COLLECTIONS.users, uid, 'savedItems', `${colName}_${tid}`);

  if (shouldSave) {
    await setDoc(saveRef, { userId: uid, createdAt: serverTimestamp() });
  } else {
    await deleteDoc(saveRef);
  }

  const key = `${colName}_${tid}`;
  if (shouldSave) userSavedKeys.add(key);
  else userSavedKeys.delete(key);

  try {
    if (shouldSave) {
      await setDoc(mirrorRef, { colName, targetId: tid, createdAt: serverTimestamp() });
    } else {
      await deleteDoc(mirrorRef);
    }
  } catch (_) {}

  return { saved: shouldSave };
}

// =============================================================================
// 12. BILDIRISHNOMALAR (index.html VA notification.html BILAN TO‘LIQ SINXRON)
// =============================================================================
async function createNotification(payload = {}) {
  if (!isReady()) return null;

  const recipientId = String(payload.recipientId || '');
  const actorId = String(payload.actorId ?? payload.senderId ?? '');
  if (!recipientId || !actorId || recipientId === actorId) return null;

  const type = String(payload.type || 'like');
  const postId = payload.postId ? String(payload.postId) : '';
  const commentId = payload.commentId ? String(payload.commentId) : '';
  const actorName = String(payload.actorName ?? payload.senderName ?? 'Foydalanuvchi').trim() || 'Foydalanuvchi';
  const actorPhoto = String(payload.actorPhoto ?? payload.senderAvatar ?? '');
  const actorInitials = payload.actorInitials || extractInitials(actorName);
  const actorHandle = String(payload.actorHandle ?? payload.senderHandle ?? '');
  const actorVerified = Boolean(payload.actorVerified ?? payload.senderVerified ?? resolveAuthorVerified(actorId));
  const previewText = String(payload.previewText || '').slice(0, 200);
  const nowMs = Date.now();

  const docData = {
    recipientId,
    type,
    actorId,
    actorName,
    actorPhoto,
    actorInitials,
    actorHandle,
    actorVerified,
    postId,
    commentId,
    previewText,
    isRead: false,
    read: false,
    createdAt: serverTimestamp(),
    createdAtMs: nowMs
  };

  // Like va Follow uchun takroriy spam oldini oluvchi deterministik ID
  if (type === 'like') {
    const safeId = `like_${postId || 'none'}_${commentId || 'post'}_${actorId}`.replace(/[^\w-]/g, '_');
    await setDoc(doc(db, COLLECTIONS.notifications, safeId), docData);
    return safeId;
  }
  if (type === 'follow') {
    const safeId = `follow_${recipientId}_${actorId}`.replace(/[^\w-]/g, '_');
    await setDoc(doc(db, COLLECTIONS.notifications, safeId), docData);
    return safeId;
  }

  const ref = await addDoc(collection(db, COLLECTIONS.notifications), docData);
  return ref.id;
}

// Muhim: 4 ta rasmiy parametr (index.html fallback `.length >= 4` bilan to‘g‘ri ishlashi uchun)
function subscribeNotifications(recipientId, maxItems, onUpdate, onError) {
  let limitCount = 50;
  let updateCb = onUpdate;
  let errorCb = onError;

  // Ham 3-parametrli, ham 4-parametrli chaqiruvlarni qo‘llab-quvvatlash
  if (typeof maxItems === 'function') {
    updateCb = maxItems;
    errorCb = onUpdate;
  } else if (Number.isFinite(Number(maxItems))) {
    limitCount = Math.max(1, Math.min(200, Number(maxItems)));
  }

  if (!isReady() || !recipientId) {
    errorCb?.(new Error('Firebase ulanmagan yoki recipientId yo‘q'));
    return () => {};
  }

  const uid = String(recipientId);
  let latestDocs = null;
  let usedFallback = false;
  let unsubQuery = null;

  const emit = () => {
    if (!latestDocs) return;
    let items = latestDocs.map(normalizeNotification);
    if (usedFallback) {
      items.sort((a, b) => b.createdAtMs - a.createdAtMs);
      items = items.slice(0, limitCount);
    }
    updateCb?.(items);
    warmUsersCache(items.map((n) => n.actorId), emit);
  };

  const reactionListener = () => emit();
  reactionSubscribers.add(reactionListener);

  const startFallbackListener = () => {
    usedFallback = true;
    const fbQ = query(
      collection(db, COLLECTIONS.notifications),
      where('recipientId', '==', uid)
    );
    unsubQuery = onSnapshot(
      fbQ,
      (snap) => {
        latestDocs = snap.docs;
        emit();
      },
      (err) => {
        console.error('[subscribeNotifications fallback error]:', err);
        errorCb?.(err);
      }
    );
  };

  const indexedQ = query(
    collection(db, COLLECTIONS.notifications),
    where('recipientId', '==', uid),
    orderBy('createdAt', 'desc'),
    limit(limitCount)
  );

  unsubQuery = onSnapshot(
    indexedQ,
    (snap) => {
      latestDocs = snap.docs;
      emit();
    },
    (err) => {
      if (err?.code === 'failed-precondition' && !usedFallback) {
        console.warn('[Firestore index tavsiya etiladi — notifications(recipientId, createdAt)]:', err.message);
        if (typeof unsubQuery === 'function') unsubQuery();
        startFallbackListener();
        return;
      }
      console.error('[subscribeNotifications error]:', err);
      errorCb?.(err);
    }
  );

  return () => {
    reactionSubscribers.delete(reactionListener);
    if (typeof unsubQuery === 'function') unsubQuery();
  };
}

function subscribeUnreadNotificationsCount(recipientId, onUpdate, onError) {
  if (!isReady() || !recipientId) {
    onError?.(new Error('Firebase ulanmagan yoki recipientId yo‘q'));
    return () => {};
  }

  const uid = String(recipientId);
  const q = query(
    collection(db, COLLECTIONS.notifications),
    where('recipientId', '==', uid),
    where('isRead', '==', false)
  );

  return onSnapshot(
    q,
    (snap) => {
      const items = snap.docs.map(normalizeNotification).sort((a, b) => b.createdAtMs - a.createdAtMs);
      const count = items.length;
      const latest = items[0] || null;
      onUpdate?.({ count, unreadCount: count, latest });
    },
    (err) => {
      console.error('[subscribeUnreadNotificationsCount error]:', err);
      onError?.(err);
    }
  );
}

async function markNotificationsRead(recipientId, ids = []) {
  if (!isReady() || !Array.isArray(ids) || ids.length === 0) return;
  const uniqueIds = Array.from(new Set(ids.map((id) => String(id || '')).filter(Boolean)));
  if (uniqueIds.length === 0) return;

  const updatePayload = {
    isRead: true,
    read: true,
    readAt: serverTimestamp()
  };

  for (const chunk of chunkArray(uniqueIds)) {
    try {
      const batch = writeBatch(db);
      chunk.forEach((id) => {
        batch.update(doc(db, COLLECTIONS.notifications, id), updatePayload);
      });
      await batch.commit();
    } catch (_) {
      // Agar biror hujjat allaqachon o‘chirilgan bo‘lsa, qolganlarini xavfsiz yangilaymiz
      await Promise.allSettled(
        chunk.map((id) => updateDoc(doc(db, COLLECTIONS.notifications, id), updatePayload))
      );
    }
  }
}

async function markAllNotificationsRead(recipientId) {
  if (!isReady() || !recipientId) return;
  const uid = String(recipientId);

  const snap = await getDocs(
    query(
      collection(db, COLLECTIONS.notifications),
      where('recipientId', '==', uid),
      where('isRead', '==', false)
    )
  );

  if (snap.empty) return;
  const updatePayload = {
    isRead: true,
    read: true,
    readAt: serverTimestamp()
  };

  for (const chunk of chunkArray(snap.docs.map((d) => d.ref))) {
    const batch = writeBatch(db);
    chunk.forEach((ref) => batch.update(ref, updatePayload));
    await batch.commit();
  }
}

async function deleteNotificationById(notifId) {
  if (!isReady() || !notifId) return;
  await deleteDoc(doc(db, COLLECTIONS.notifications, String(notifId)));
}

async function clearAllNotifications(recipientId) {
  if (!isReady() || !recipientId) return;
  const uid = String(recipientId);

  const snap = await getDocs(
    query(collection(db, COLLECTIONS.notifications), where('recipientId', '==', uid))
  );

  if (snap.empty) return;
  for (const chunk of chunkArray(snap.docs.map((d) => d.ref))) {
    const batch = writeBatch(db);
    chunk.forEach((ref) => batch.delete(ref));
    await batch.commit();
  }
}


// =============================================================================
// 13. GLOBAL OBYEKT VA ISHGA TUSHIRISH
// =============================================================================
const LentaBackend = {
  isReady,
  safeStorage,
  extractInitials,
  formatCount,
  formatRelativeTime,
  getCachedUser,
  setCachedUserVerified,
  syncUser,
  subscribePosts,
  fetchMorePosts,
  fetchPostById,
  subscribeSinglePost,
  recordUniqueView,
  createPost,
  subscribePostComments,
  createComment,
  updateText,
  deletePostCascade,
  deleteCommentCascade,
  toggleLikeAtomic,
  toggleSaveAtomic,
  createNotification,
  subscribeNotifications,
  subscribeUnreadNotificationsCount,
  markNotificationsRead,
  markAllNotificationsRead,
  deleteNotificationById,
  clearAllNotifications,
  getDb: () => db,
  getAuth: () => auth
};

async function initFirebase() {
  if (initPromise) return initPromise;

  initPromise = (async () => {
    if (isPlaceholderConfig(FIREBASE_CONFIG)) {
      throw new Error('FIREBASE_CONFIG to‘ldirilmagan. Eski firebase-core.js dagi kalitlaringizni qo‘ying.');
    }

    app = getApps().length ? getApp() : initializeApp(FIREBASE_CONFIG);
    auth = getAuth(app);
    db = getFirestore(app);

    // Telegram initData orqali custom token kirish (timeout bilan, sahifani bloklamaydi)
    await tryTelegramCustomAuth();
    await waitInitialAuthState();

    ready = true;
    window.LentaBackend = LentaBackend;
    window.dispatchEvent(new CustomEvent('lenta-firebase-ready'));
    return LentaBackend;
  })();

  return initPromise;
}

window.addEventListener('beforeunload', () => {
  stopUserReactionsListeners();
  reactionSubscribers.clear();
});

initFirebase().catch((err) => {
  ready = false;
  console.error('[Lenta Firebase init error]:', err);
  window.dispatchEvent(new CustomEvent('lenta-firebase-error', { detail: err }));
});

export {
  LentaBackend,
  isReady,
  safeStorage,
  extractInitials,
  formatCount,
  formatRelativeTime,
  getCachedUser,
  setCachedUserVerified,
  syncUser,
  subscribePosts,
  fetchMorePosts,
  fetchPostById,
  subscribeSinglePost,
  recordUniqueView,
  createPost,
  subscribePostComments,
  createComment,
  updateText,
  deletePostCascade,
  deleteCommentCascade,
  toggleLikeAtomic,
  toggleSaveAtomic,
  createNotification,
  subscribeNotifications,
  subscribeUnreadNotificationsCount,
  markNotificationsRead,
  markAllNotificationsRead,
  deleteNotificationById,
  clearAllNotifications
};