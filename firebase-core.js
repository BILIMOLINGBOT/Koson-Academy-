// ============================================================================
// L.uz — YAGONA FIREBASE CORE MODULI (firebase-core.js)
// Firebase SDK: 10.14.1 (Modular ES)
// ============================================================================
import { initializeApp } from "https://www.gstatic.com/firebasejs/10.14.1/firebase-app.js";
import {
  getAuth,
  signInWithCustomToken,
  onAuthStateChanged
} from "https://www.gstatic.com/firebasejs/10.14.1/firebase-auth.js";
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
  query,
  where,
  orderBy,
  limit,
  startAfter,
  onSnapshot,
  runTransaction,
  writeBatch,
  increment,
  serverTimestamp
} from "https://www.gstatic.com/firebasejs/10.14.1/firebase-firestore.js";

// ============================================================================
// 1. KONFIGURATSIYA VA DOIMIY QIYMATLAR
// ============================================================================
const firebaseConfig = {
  apiKey: "AIzaSyD0gBUJNcrgvvntcrfKK7Ky8t6_9Qb96Io",
  authDomain: "bilimilova-64833.firebaseapp.com",
  projectId: "bilimilova-64833",
  storageBucket: "bilimilova-64833.firebasestorage.app",
  messagingSenderId: "890689414502",
  appId: "1:890689414502:web:8141d7aab413495c0c14a7"
};

const AUTH_ENDPOINT = "/api/auth";
const AUTH_TIMEOUT_MS = 7000;
const USER_CACHE_TTL_MS = 2 * 60 * 1000;
const BATCH_CHUNK_SIZE = 400;

const USERS_STORAGE_KEY = "lenta_users_v1";
const NOTIF_STORAGE_PREFIX = "lenta_notifications_user_";

const COL = {
  USERS: "users",
  POSTS: "posts",
  COMMENTS: "comments",
  LIKES: "likes",
  SAVES: "saves",
  VIEWS: "views",
  NOTIFICATIONS: "notifications"
};

const NOTIF_ALLOWED_TYPES = new Set(["like", "comment", "reply", "follow"]);

// ============================================================================
// 2. XAVFSIZ XOTIRA VA YORDAMCHI FUNKSIYALAR
// ============================================================================
const memStorage = new Map();
const userCache = new Map(); // uid -> { data, fetchedAt }

const safeStorage = {
  getJSON(key, fallback = null) {
    try {
      const raw = window.localStorage.getItem(key);
      if (raw === null) return memStorage.has(key) ? memStorage.get(key) : fallback;
      const parsed = JSON.parse(raw);
      return parsed === null || parsed === undefined ? fallback : parsed;
    } catch (_) {
      return memStorage.has(key) ? memStorage.get(key) : fallback;
    }
  },
  setJSON(key, value) {
    try {
      window.localStorage.setItem(key, JSON.stringify(value));
      memStorage.set(key, value);
      return true;
    } catch (_) {
      memStorage.set(key, value);
      return false;
    }
  },
  remove(key) {
    memStorage.delete(key);
    try {
      window.localStorage.removeItem(key);
    } catch (_) {}
  }
};

function safeKey(val) {
  return String(val || "").replace(/[^a-zA-Z0-9_-]/g, "_");
}

function extractInitials(name) {
  const clean = String(name || "").trim();
  if (!clean) return "U";
  const words = clean.split(/\s+/).filter(Boolean);
  const chars = [];
  for (const w of words) {
    const cp = Array.from(w);
    const found = cp.find(ch => /[\p{L}\p{N}]/u.test(ch));
    if (found) chars.push(found.toUpperCase());
    else if (cp[0]) chars.push(cp[0]);
    if (chars.length === 2) break;
  }
  return chars.join("") || "U";
}

function formatCount(num) {
  const n = Math.max(0, Number(num || 0));
  if (n >= 999950) return (n / 1000000).toFixed(1).replace(/\.0$/, "") + "M";
  if (n >= 999.95) return (n / 1000).toFixed(1).replace(/\.0$/, "") + "K";
  return String(Math.round(n));
}

function formatRelativeTime(createdAtMs) {
  const ms = Number(createdAtMs || Date.now());
  if (!Number.isFinite(ms) || ms <= 0) return "";
  const diffSec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  if (diffSec < 45) return "hozir";
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin} daq`;
  const diffHour = Math.floor(diffMin / 60);
  if (diffHour < 24) return `${diffHour} soat`;
  const diffDay = Math.floor(diffHour / 24);
  if (diffDay < 7) return `${diffDay} kun`;
  const d = new Date(ms);
  const months = ["yan", "fev", "mar", "apr", "may", "iyn", "iyl", "avg", "sen", "okt", "noy", "dek"];
  return `${d.getDate()} ${months[d.getMonth()]}`;
}

function toTimestampMs(data) {
  if (!data) return Date.now();
  if (typeof data.createdAtMs === "number" && Number.isFinite(data.createdAtMs)) {
    return data.createdAtMs;
  }
  if (data.createdAt && typeof data.createdAt.toMillis === "function") {
    return data.createdAt.toMillis();
  }
  if (data.createdAt && typeof data.createdAt.seconds === "number") {
    return data.createdAt.seconds * 1000;
  }
  const parsed = new Date(data.createdAt || 0).getTime();
  return Number.isFinite(parsed) && parsed > 0 ? parsed : Date.now();
}

function truncateText(text, maxLen = 180) {
  const clean = String(text || "").trim().replace(/\s+/g, " ");
  if (!clean) return "";
  return clean.length > maxLen ? clean.slice(0, maxLen - 1) + "…" : clean;
}

function saveUserToLocalMap(user) {
  if (!user || !user.id) return;
  const dir = safeStorage.getJSON(USERS_STORAGE_KEY, {});
  const safeDir = (dir && typeof dir === "object" && !Array.isArray(dir)) ? dir : {};
  const prev = safeDir[user.id] || {};
  safeDir[user.id] = {
    ...prev,
    ...user,
    verified: typeof user.verified === "boolean" ? user.verified : Boolean(prev.verified)
  };
  safeStorage.setJSON(USERS_STORAGE_KEY, safeDir);
}

function getCachedUser(userId) {
  if (!userId) return null;
  const uid = String(userId);
  const mem = userCache.get(uid);
  if (mem?.data) return mem.data;

  const dir = safeStorage.getJSON(USERS_STORAGE_KEY, {});
  if (dir && typeof dir === "object" && dir[uid]) {
    return dir[uid];
  }
  return null;
}

function setCachedUserVerified(userId, verified) {
  if (!userId) return;
  const uid = String(userId);
  const isVerified = Boolean(verified);
  const existing = getCachedUser(uid) || { id: uid };
  const updated = { ...existing, verified: isVerified };
  userCache.set(uid, { data: updated, fetchedAt: Date.now() });
  saveUserToLocalMap(updated);
}

async function commitBatchedOps(operations) {
  for (let i = 0; i < operations.length; i += BATCH_CHUNK_SIZE) {
    const batch = writeBatch(db);
    const slice = operations.slice(i, i + BATCH_CHUNK_SIZE);
    for (const op of slice) op(batch);
    await batch.commit();
  }
}

// ============================================================================
// 3. FIREBASE INIT VA TELEGRAM CUSTOM TOKEN AUTH
// ============================================================================
let app = null;
let auth = null;
let db = null;
let isInitialized = false;
let authPromise = null;
let authStateChecked = false;

function waitForInitialAuthState(timeoutMs = 2500) {
  if (!auth || authStateChecked) return Promise.resolve(auth?.currentUser || null);
  return new Promise((resolve) => {
    let settled = false;
    const done = (user) => {
      if (settled) return;
      settled = true;
      authStateChecked = true;
      resolve(user || null);
    };
    const timer = setTimeout(() => done(auth.currentUser), timeoutMs);
    const unsub = onAuthStateChanged(auth, (user) => {
      clearTimeout(timer);
      unsub();
      done(user);
    }, () => {
      clearTimeout(timer);
      unsub();
      done(null);
    });
  });
}

async function fetchWithTimeout(url, options = {}, timeoutMs = AUTH_TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

function getAuthUser() {
  return auth?.currentUser || null;
}

async function ensureAuthenticated() {
  if (!auth) return null;

  const tg = window.Telegram?.WebApp;
  const initData = tg?.initData || "";
  const tgUid = tg?.initDataUnsafe?.user?.id ? String(tg.initDataUnsafe.user.id) : "";

  await waitForInitialAuthState();

  // Agar avvalgi sessiya aynan shu Telegram foydalanuvchiga tegishli bo'lsa, qayta /api/auth chaqirilmaydi
  if (auth.currentUser && (!tgUid || auth.currentUser.uid === tgUid)) {
    return auth.currentUser;
  }

  if (!initData) {
    return auth.currentUser || null;
  }

  if (authPromise) return authPromise;

  authPromise = (async () => {
    try {
      const res = await fetchWithTimeout(AUTH_ENDPOINT, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Telegram-Init-Data": initData
        },
        body: JSON.stringify({ initData })
      }, AUTH_TIMEOUT_MS);

      const data = await res.json().catch(() => ({}));
      const token = data.customToken || data.token || data.firebaseToken || "";

      if (!res.ok || !token) {
        console.warn("[LentaAuth] Token olinmadi:", data.error || res.status);
        return auth.currentUser || null;
      }

      const cred = await signInWithCustomToken(auth, token);
      return cred.user;
    } catch (err) {
      console.warn("[LentaAuth] Autentifikatsiya xatosi:", err?.name === "AbortError" ? "Timeout" : err?.message);
      return auth.currentUser || null;
    } finally {
      authPromise = null;
    }
  })();

  return authPromise;
}

function isReady() {
  return Boolean(isInitialized && db);
}

// ============================================================================
// 4. FOYDALANUVCHILARNI SINXRONLASH VA KESHLASH
// ============================================================================
async function fetchAuthorsIntoCache(authorIds = []) {
  if (!db) return;
  const now = Date.now();
  const uniqueIds = Array.from(new Set(
    authorIds.map(id => String(id || "").trim()).filter(Boolean)
  )).filter(uid => {
    const entry = userCache.get(uid);
    return !entry || (now - entry.fetchedAt > USER_CACHE_TTL_MS);
  });

  if (!uniqueIds.length) return;

  await Promise.allSettled(
    uniqueIds.map(async (uid) => {
      try {
        const snap = await getDoc(doc(db, COL.USERS, uid));
        if (snap.exists()) {
          const d = snap.data() || {};
          const name = String(d.name || d.firstName || "Foydalanuvchi").trim();
          const userObj = {
            id: uid,
            name,
            firstName: d.firstName || name.split(" ")[0],
            handle: d.handle || d.username || `@id${uid}`,
            username: d.username || d.handle || `@id${uid}`,
            photoUrl: String(d.photoUrl || ""),
            initials: String(d.initials || extractInitials(name)),
            verified: Boolean(d.verified || d.isVerified),
            telegramId: String(d.telegramId || uid),
            postsCount: Math.max(0, Number(d.postsCount || 0))
          };
          userCache.set(uid, { data: userObj, fetchedAt: now });
          saveUserToLocalMap(userObj);
        } else {
          userCache.set(uid, { data: getCachedUser(uid), fetchedAt: now });
        }
      } catch (_) {}
    })
  );
}

async function syncUser(userObj) {
  if (!db || !userObj?.id) return userObj || null;
  await ensureAuthenticated();

  const uid = String(userObj.id);
  const name = String(userObj.name || "Foydalanuvchi").trim();
  const handle = String(userObj.handle || `@id${uid}`).trim();
  const initials = String(userObj.initials || extractInitials(name));
  const photoUrl = String(userObj.photoUrl || "");
  const firstName = String(userObj.firstName || name.split(" ")[0] || "Foydalanuvchi");
  const nowMs = Date.now();
  const userRef = doc(db, COL.USERS, uid);

  const snap = await getDoc(userRef);

  if (snap.exists()) {
    const existing = snap.data() || {};
    // Muhim: verified, createdAt va postsCount mijozdan qayta yozilmaydi
    await updateDoc(userRef, {
      name,
      nameLower: name.toLowerCase(),
      firstName,
      handle,
      username: handle,
      photoUrl,
      initials,
      telegramId: existing.telegramId || uid,
      lastActiveAtMs: nowMs,
      updatedAt: serverTimestamp()
    });

    const merged = {
      ...userObj,
      id: uid,
      name,
      firstName,
      handle,
      username: handle,
      photoUrl,
      initials,
      verified: Boolean(existing.verified || existing.isVerified),
      postsCount: Math.max(0, Number(existing.postsCount || 0)),
      followersCount: Math.max(0, Number(existing.followersCount || 0)),
      followingCount: Math.max(0, Number(existing.followingCount || 0))
    };
    userCache.set(uid, { data: merged, fetchedAt: nowMs });
    saveUserToLocalMap(merged);
    return merged;
  }

  const freshData = {
    id: uid,
    telegramId: uid,
    name,
    nameLower: name.toLowerCase(),
    firstName,
    handle,
    username: handle,
    photoUrl,
    initials,
    verified: false,
    postsCount: 0,
    followersCount: 0,
    followingCount: 0,
    createdAt: serverTimestamp(),
    createdAtMs: nowMs,
    lastActiveAtMs: nowMs,
    updatedAt: serverTimestamp()
  };

  await setDoc(userRef, freshData);

  const merged = {
    ...userObj,
    id: uid,
    name,
    firstName,
    handle,
    username: handle,
    photoUrl,
    initials,
    verified: false,
    postsCount: 0,
    followersCount: 0,
    followingCount: 0
  };
  userCache.set(uid, { data: merged, fetchedAt: nowMs });
  saveUserToLocalMap(merged);
  return merged;
}

// ============================================================================
// 5. LIKE / SAVE / VIEW HOLATINI GIDRATSIYA QILISH
// ============================================================================
function buildReactionDocId(colName, targetId, userId) {
  return `${safeKey(colName)}_${safeKey(targetId)}_${safeKey(userId)}`;
}

async function fetchUserFlags(colName, targetIds, userId) {
  const likedSet = new Set();
  const savedSet = new Set();
  if (!db || !userId || !targetIds.length) {
    return { likedSet, savedSet };
  }

  const uid = String(userId);
  const uniqueIds = Array.from(new Set(targetIds.map(String).filter(Boolean)));

  await Promise.allSettled(
    uniqueIds.map(async (tid) => {
      const reactId = buildReactionDocId(colName, tid, uid);
      const [likeRes, saveRes] = await Promise.allSettled([
        getDoc(doc(db, COL.LIKES, reactId)),
        getDoc(doc(db, COL.SAVES, reactId))
      ]);
      if (likeRes.status === "fulfilled" && likeRes.value.exists()) likedSet.add(tid);
      if (saveRes.status === "fulfilled" && saveRes.value.exists()) savedSet.add(tid);
    })
  );

  return { likedSet, savedSet };
}

function mapPostDoc(snap, likedSet = new Set(), savedSet = new Set()) {
  const d = snap.data() || {};
  const id = snap.id;
  const authorId = String(d.authorId || "");
  const cachedAuthor = getCachedUser(authorId);
  const authorName = cachedAuthor?.name || String(d.author || "Foydalanuvchi");
  const createdAtMs = toTimestampMs(d);

  return {
    id,
    clientTempId: d.clientTempId || null,
    authorId,
    author: authorName,
    handle: cachedAuthor?.handle || String(d.handle || `@id${authorId}`),
    photoUrl: cachedAuthor && cachedAuthor.photoUrl !== undefined ? cachedAuthor.photoUrl : String(d.photoUrl || ""),
    initials: cachedAuthor?.initials || String(d.initials || extractInitials(authorName)),
    authorVerified: cachedAuthor && typeof cachedAuthor.verified === "boolean"
      ? cachedAuthor.verified
      : Boolean(d.authorVerified),
    text: String(d.text || ""),
    createdAtMs,
    time: formatRelativeTime(createdAtMs),
    views: Math.max(0, Number(d.viewsCount ?? d.views ?? 0)),
    likes: Math.max(0, Number(d.likesCount ?? d.likes ?? 0)),
    liked: likedSet.has(String(id)),
    saved: savedSet.has(String(id)),
    commentsCount: Math.max(0, Number(d.commentsCount ?? 0)),
    comments: [],
    edited: Boolean(d.edited),
    isLocalOnly: false
  };
}

function mapCommentDoc(snap, likedSet = new Set(), savedSet = new Set()) {
  const d = snap.data() || {};
  const id = snap.id;
  const authorId = String(d.authorId || "");
  const cachedAuthor = getCachedUser(authorId);
  const authorName = cachedAuthor?.name || String(d.author || "Foydalanuvchi");
  const createdAtMs = toTimestampMs(d);

  return {
    id,
    postId: String(d.postId || ""),
    parentCommentId: d.parentCommentId ? String(d.parentCommentId) : null,
    replyToHandle: d.replyToHandle || null,
    authorId,
    author: authorName,
    handle: cachedAuthor?.handle || String(d.handle || `@id${authorId}`),
    photoUrl: cachedAuthor && cachedAuthor.photoUrl !== undefined ? cachedAuthor.photoUrl : String(d.photoUrl || ""),
    initials: cachedAuthor?.initials || String(d.initials || extractInitials(authorName)),
    authorVerified: cachedAuthor && typeof cachedAuthor.verified === "boolean"
      ? cachedAuthor.verified
      : Boolean(d.authorVerified),
    text: String(d.text || ""),
    createdAtMs,
    time: formatRelativeTime(createdAtMs),
    likes: Math.max(0, Number(d.likesCount ?? d.likes ?? 0)),
    liked: likedSet.has(String(id)),
    saved: savedSet.has(String(id)),
    edited: Boolean(d.edited),
    replies: []
  };
}

async function hydratePosts(docSnaps, currentUserId) {
  if (!docSnaps.length) return [];
  const authorIds = docSnaps.map(s => s.data()?.authorId).filter(Boolean);
  const postIds = docSnaps.map(s => s.id);

  const [, flags] = await Promise.all([
    fetchAuthorsIntoCache(authorIds),
    fetchUserFlags(COL.POSTS, postIds, currentUserId)
  ]);

  return docSnaps.map(s => mapPostDoc(s, flags.likedSet, flags.savedSet));
}

function buildCommentsTree(flatComments = []) {
  const nodeMap = new Map();
  const roots = [];

  for (const c of flatComments) {
    c.replies = [];
    nodeMap.set(String(c.id), c);
  }

  for (const c of flatComments) {
    if (c.parentCommentId && nodeMap.has(String(c.parentCommentId))) {
      const parent = nodeMap.get(String(c.parentCommentId));
      if (!c.replyToHandle && parent.handle) c.replyToHandle = parent.handle;
      parent.replies.push(c);
    } else {
      roots.push(c);
    }
  }

  const sortRecursive = (nodes) => {
    nodes.sort((a, b) => a.createdAtMs - b.createdAtMs);
    for (const node of nodes) {
      if (node.replies.length) sortRecursive(node.replies);
    }
  };
  sortRecursive(roots);

  return roots;
}

// ============================================================================
// 6. POSTLAR (REALTIME FEED, PAGINATION, DETAIL, CREATE, UPDATE, VIEWS)
// ============================================================================
function subscribePosts(currentUserId, pageSize = 20, onUpdate, onError) {
  if (!db) return () => {};
  const size = Math.max(1, Math.min(Number(pageSize) || 20, 50));
  const q = query(
    collection(db, COL.POSTS),
    orderBy("createdAtMs", "desc"),
    limit(size + 1)
  );

  let seq = 0;
  return onSnapshot(
    q,
    async (snap) => {
      const runId = ++seq;
      const hasMore = snap.docs.length > size;
      const pageDocs = hasMore ? snap.docs.slice(0, size) : snap.docs;
      const lastDoc = pageDocs.length ? pageDocs[pageDocs.length - 1] : null;

      try {
        const posts = await hydratePosts(pageDocs, currentUserId);
        if (runId !== seq) return;
        if (typeof onUpdate === "function") onUpdate({ posts, lastDoc, hasMore });
      } catch (err) {
        if (runId !== seq) return;
        if (typeof onError === "function") onError(err);
      }
    },
    (err) => {
      console.error("[subscribePosts error]:", err);
      if (typeof onError === "function") onError(err);
    }
  );
}

async function fetchMorePosts(currentUserId, lastDoc, pageSize = 20) {
  if (!db || !lastDoc) return { posts: [], lastDoc: null, hasMore: false };
  const size = Math.max(1, Math.min(Number(pageSize) || 20, 50));

  const q = query(
    collection(db, COL.POSTS),
    orderBy("createdAtMs", "desc"),
    startAfter(lastDoc),
    limit(size + 1)
  );

  const snap = await getDocs(q);
  const hasMore = snap.docs.length > size;
  const pageDocs = hasMore ? snap.docs.slice(0, size) : snap.docs;
  const nextLastDoc = pageDocs.length ? pageDocs[pageDocs.length - 1] : null;
  const posts = await hydratePosts(pageDocs, currentUserId);

  return { posts, lastDoc: nextLastDoc, hasMore };
}

async function fetchPostById(postId, currentUserId) {
  if (!db || !postId) return null;
  const snap = await getDoc(doc(db, COL.POSTS, String(postId)));
  if (!snap.exists()) return null;
  const list = await hydratePosts([snap], currentUserId);
  return list[0] || null;
}

function subscribeSinglePost(postId, currentUserId, onUpdate, onDeleted, onError) {
  if (!db || !postId) return () => {};
  const pid = String(postId);
  let seq = 0;

  return onSnapshot(
    doc(db, COL.POSTS, pid),
    async (snap) => {
      const runId = ++seq;
      if (!snap.exists()) {
        if (typeof onDeleted === "function") onDeleted();
        return;
      }
      try {
        const list = await hydratePosts([snap], currentUserId);
        if (runId !== seq) return;
        if (typeof onUpdate === "function" && list[0]) onUpdate(list[0]);
      } catch (err) {
        if (runId !== seq) return;
        if (typeof onError === "function") onError(err);
      }
    },
    (err) => {
      console.error("[subscribeSinglePost error]:", err);
      if (typeof onError === "function") onError(err);
    }
  );
}

async function createPost(author, text) {
  if (!db) throw new Error("Firebase ulanmagan");
  await ensureAuthenticated();

  const trimmed = String(text || "").trim();
  if (!trimmed) throw new Error("Post matni bo‘sh bo‘lishi mumkin emas");
  const uid = String(author?.id || "").trim();
  if (!uid) throw new Error("Foydalanuvchi aniqlanmadi");

  const name = String(author.name || "Foydalanuvchi").trim();
  const nowMs = Date.now();
  const clientTempId = `tmp_${nowMs}_${Math.random().toString(36).slice(2, 7)}`;

  const payload = {
    clientTempId,
    authorId: uid,
    author: name,
    handle: String(author.handle || `@id${uid}`),
    photoUrl: String(author.photoUrl || ""),
    initials: String(author.initials || extractInitials(name)),
    authorVerified: Boolean(author.verified),
    text: trimmed,
    createdAt: serverTimestamp(),
    createdAtMs: nowMs,
    updatedAtMs: nowMs,
    viewsCount: 0,
    likesCount: 0,
    savesCount: 0,
    commentsCount: 0,
    edited: false
  };

  const ref = await addDoc(collection(db, COL.POSTS), payload);

  updateDoc(doc(db, COL.USERS, uid), {
    postsCount: increment(1),
    lastActiveAtMs: nowMs
  }).catch(() => {});

  return {
    ...payload,
    id: ref.id,
    views: 0,
    likes: 0,
    liked: false,
    saved: false,
    comments: [],
    time: "hozir",
    isLocalOnly: false
  };
}

async function updateText(colName, docId, newText) {
  if (!db) throw new Error("Firebase ulanmagan");
  await ensureAuthenticated();

  if (colName !== COL.POSTS && colName !== COL.COMMENTS) {
    throw new Error("Noto‘g‘ri kolleksiya nomi");
  }
  const trimmed = String(newText || "").trim();
  if (!trimmed) throw new Error("Matn bo‘sh bo‘lishi mumkin emas");

  await updateDoc(doc(db, colName, String(docId)), {
    text: trimmed,
    edited: true,
    updatedAt: serverTimestamp(),
    updatedAtMs: Date.now()
  });

  return true;
}

async function recordUniqueView(postId, userId) {
  if (!db || !postId || !userId) return { counted: false };
  await ensureAuthenticated();

  const pid = String(postId);
  const uid = String(userId);
  const viewRef = doc(db, COL.VIEWS, `${safeKey(pid)}_${safeKey(uid)}`);
  const postRef = doc(db, COL.POSTS, pid);

  return runTransaction(db, async (tx) => {
    const [viewSnap, postSnap] = await Promise.all([
      tx.get(viewRef),
      tx.get(postRef)
    ]);
    if (!postSnap.exists() || viewSnap.exists()) {
      return { counted: false };
    }
    tx.set(viewRef, {
      postId: pid,
      userId: uid,
      createdAt: serverTimestamp(),
      createdAtMs: Date.now()
    });
    tx.update(postRef, {
      viewsCount: increment(1)
    });
    return { counted: true };
  });
}


// ============================================================================
// 7. IZOHLAR (YASSI KOLLEKSIYA -> CHEKSIZ DARAXT)
// ============================================================================
function subscribePostComments(postId, currentUserId, maxComments = 30, onUpdate, onError) {
  if (!db || !postId) return () => {};
  const pid = String(postId);
  const size = Math.max(1, Math.min(Number(maxComments) || 30, 300));

  const q = query(
    collection(db, COL.COMMENTS),
    where("postId", "==", pid),
    orderBy("createdAtMs", "asc"),
    limit(size + 1)
  );

  let seq = 0;
  return onSnapshot(
    q,
    async (snap) => {
      const runId = ++seq;
      const hasMoreComments = snap.docs.length > size;
      const docs = hasMoreComments ? snap.docs.slice(0, size) : snap.docs;

      try {
        const authorIds = docs.map(d => d.data()?.authorId).filter(Boolean);
        const commentIds = docs.map(d => d.id);

        const [, flags] = await Promise.all([
          fetchAuthorsIntoCache(authorIds),
          fetchUserFlags(COL.COMMENTS, commentIds, currentUserId)
        ]);

        if (runId !== seq) return;
        const flat = docs.map(d => mapCommentDoc(d, flags.likedSet, flags.savedSet));
        const commentsTree = buildCommentsTree(flat);

        if (typeof onUpdate === "function") {
          onUpdate({ commentsTree, hasMoreComments });
        }
      } catch (err) {
        if (runId !== seq) return;
        if (typeof onError === "function") onError(err);
      }
    },
    (err) => {
      console.error("[subscribePostComments error]:", err);
      if (typeof onError === "function") onError(err);
    }
  );
}

async function createComment(postId, actor, text, parentCommentId = null, targetAuthorId = null) {
  if (!db) throw new Error("Firebase ulanmagan");
  await ensureAuthenticated();

  const pid = String(postId || "").trim();
  const uid = String(actor?.id || "").trim();
  const trimmed = String(text || "").trim();
  if (!pid || !uid || !trimmed) {
    throw new Error("Izoh ma’lumotlari to‘liq emas");
  }

  const parentId = parentCommentId ? String(parentCommentId) : null;
  let replyToHandle = null;
  let resolvedParentAuthorId = targetAuthorId ? String(targetAuthorId) : null;

  if (parentId) {
    try {
      const pSnap = await getDoc(doc(db, COL.COMMENTS, parentId));
      if (pSnap.exists()) {
        const pd = pSnap.data() || {};
        replyToHandle = pd.handle || null;
        if (!resolvedParentAuthorId && pd.authorId) {
          resolvedParentAuthorId = String(pd.authorId);
        }
      }
    } catch (_) {}
  }

  const name = String(actor.name || "Foydalanuvchi").trim();
  const nowMs = Date.now();
  const commentRef = doc(collection(db, COL.COMMENTS));
  const postRef = doc(db, COL.POSTS, pid);

  const payload = {
    postId: pid,
    parentCommentId: parentId,
    replyToHandle,
    authorId: uid,
    author: name,
    handle: String(actor.handle || `@id${uid}`),
    photoUrl: String(actor.photoUrl || ""),
    initials: String(actor.initials || extractInitials(name)),
    authorVerified: Boolean(actor.verified),
    text: trimmed,
    createdAt: serverTimestamp(),
    createdAtMs: nowMs,
    updatedAtMs: nowMs,
    likesCount: 0,
    savesCount: 0,
    edited: false
  };

  let postAuthorId = null;
  await runTransaction(db, async (tx) => {
    const postSnap = await tx.get(postRef);
    if (!postSnap.exists()) {
      throw new Error("Post topilmadi yoki o‘chirilgan");
    }
    postAuthorId = String(postSnap.data()?.authorId || "");
    tx.set(commentRef, payload);
    tx.update(postRef, {
      commentsCount: increment(1)
    });
  });

  const recipientId = resolvedParentAuthorId || postAuthorId;
  createNotification({
    recipientId,
    actor,
    type: parentId ? "reply" : "comment",
    postId: pid,
    commentId: commentRef.id,
    parentCommentId: parentId,
    previewText: trimmed
  }).catch(err => console.warn("[Comment notif error]:", err));

  return {
    ...payload,
    id: commentRef.id,
    likes: 0,
    liked: false,
    saved: false,
    time: "hozir",
    replies: []
  };
}

// ============================================================================
// 8. AJRATILGAN (KASKAD) O‘CHIRISH
// ============================================================================
async function safeDeleteByQuery(colName, field, value) {
  try {
    const q = query(collection(db, colName), where(field, "==", String(value)));
    const snap = await getDocs(q);
    if (snap.empty) return 0;
    const ops = snap.docs.map(d => (batch) => batch.delete(d.ref));
    await commitBatchedOps(ops);
    return snap.size;
  } catch (err) {
    console.warn(`[safeDeleteByQuery:${colName}]`, err?.message || err);
    return 0;
  }
}

async function deletePostCascade(postId, authorId = null) {
  if (!db || !postId) throw new Error("Post ID ko‘rsatilmagan");
  await ensureAuthenticated();

  const pid = String(postId);
  const postRef = doc(db, COL.POSTS, pid);

  // Avval izohlarni tozalash (ruxsat cheklangan bo'lsa alohida uriniladi)
  try {
    const commentsSnap = await getDocs(
      query(collection(db, COL.COMMENTS), where("postId", "==", pid))
    );
    if (!commentsSnap.empty) {
      try {
        await commitBatchedOps(commentsSnap.docs.map(d => (batch) => batch.delete(d.ref)));
      } catch (_) {
        await Promise.allSettled(commentsSnap.docs.map(d => deleteDoc(d.ref)));
      }
    }
  } catch (err) {
    console.warn("[deletePostCascade comments]:", err?.message || err);
  }

  // Asosiy post hujjatini o'chirish
  await deleteDoc(postRef);

  // Ikkilamchi kolleksiyalarni eng yaxshi urinish bilan tozalash
  Promise.allSettled([
    safeDeleteByQuery(COL.LIKES, "postId", pid),
    safeDeleteByQuery(COL.SAVES, "postId", pid),
    safeDeleteByQuery(COL.VIEWS, "postId", pid),
    safeDeleteByQuery(COL.NOTIFICATIONS, "postId", pid)
  ]).catch(() => {});

  if (authorId) {
    const userRef = doc(db, COL.USERS, String(authorId));
    runTransaction(db, async (tx) => {
      const us = await tx.get(userRef);
      if (!us.exists()) return;
      const cur = Math.max(0, Number(us.data()?.postsCount || 0));
      tx.update(userRef, { postsCount: Math.max(0, cur - 1) });
    }).catch(() => {});
  }

  return true;
}

async function deleteCommentCascade(postId, commentId) {
  if (!db || !postId || !commentId) throw new Error("Ma’lumotlar to‘liq emas");
  await ensureAuthenticated();

  const pid = String(postId);
  const rootId = String(commentId);

  const allSnap = await getDocs(
    query(collection(db, COL.COMMENTS), where("postId", "==", pid))
  );

  const existingIds = new Set(allSnap.docs.map(d => d.id));
  if (!existingIds.has(rootId)) {
    return { deletedCount: 0 };
  }

  const childrenByParent = new Map();
  for (const d of allSnap.docs) {
    const parent = d.data()?.parentCommentId ? String(d.data().parentCommentId) : null;
    if (!parent) continue;
    if (!childrenByParent.has(parent)) childrenByParent.set(parent, []);
    childrenByParent.get(parent).push(d.id);
  }

  const toDelete = new Set();
  const queue = [rootId];
  while (queue.length > 0) {
    const curr = queue.shift();
    if (toDelete.has(curr) || !existingIds.has(curr)) continue;
    toDelete.add(curr);
    for (const childId of (childrenByParent.get(curr) || [])) {
      if (!toDelete.has(childId)) queue.push(childId);
    }
  }

  const deleteIds = Array.from(toDelete);
  await commitBatchedOps(
    deleteIds.map(id => (batch) => batch.delete(doc(db, COL.COMMENTS, id)))
  );

  const postRef = doc(db, COL.POSTS, pid);
  await runTransaction(db, async (tx) => {
    const postSnap = await tx.get(postRef);
    if (!postSnap.exists()) return;
    const current = Math.max(0, Number(postSnap.data()?.commentsCount || 0));
    tx.update(postRef, { commentsCount: Math.max(0, current - deleteIds.length) });
  }).catch(() => {});

  // Ikkilamchi bildirishnoma va reaksiyalarni tozalash
  Promise.allSettled(
    deleteIds.flatMap(id => [
      safeDeleteByQuery(COL.LIKES, "targetId", id),
      safeDeleteByQuery(COL.SAVES, "targetId", id),
      safeDeleteByQuery(COL.NOTIFICATIONS, "commentId", id)
    ])
  ).catch(() => {});

  return { deletedCount: deleteIds.length };
}

// ============================================================================
// 9. ATOMIK LIKE VA SAVE (TRANZAKSIYA BILAN)
// ============================================================================
async function toggleLikeAtomic(colName, targetId, actor, nextLiked, meta = {}) {
  if (!db) throw new Error("Firebase ulanmagan");
  await ensureAuthenticated();

  if (colName !== COL.POSTS && colName !== COL.COMMENTS) {
    throw new Error("Noto‘g‘ri kolleksiya nomi");
  }
  const tid = String(targetId || "").trim();
  const uid = String(actor?.id || "").trim();
  if (!tid || !uid) throw new Error("Foydalanuvchi yoki obyekt topilmadi");

  const targetRef = doc(db, colName, tid);
  const likeRef = doc(db, COL.LIKES, buildReactionDocId(colName, tid, uid));

  const txResult = await runTransaction(db, async (tx) => {
    const [targetSnap, likeSnap] = await Promise.all([
      tx.get(targetRef),
      tx.get(likeRef)
    ]);

    if (!targetSnap.exists()) {
      throw new Error("Post yoki izoh topilmadi");
    }

    const tData = targetSnap.data() || {};
    const currentLikes = Math.max(0, Number(tData.likesCount ?? tData.likes ?? 0));
    const alreadyLiked = likeSnap.exists();
    let finalLiked = alreadyLiked;
    let finalCount = currentLikes;

    if (nextLiked && !alreadyLiked) {
      tx.set(likeRef, {
        targetCollection: colName,
        targetId: tid,
        postId: String(meta.postId || (colName === COL.POSTS ? tid : tData.postId || "")),
        userId: uid,
        createdAt: serverTimestamp(),
        createdAtMs: Date.now()
      });
      finalLiked = true;
      finalCount = currentLikes + 1;
      tx.update(targetRef, { likesCount: finalCount });
    } else if (!nextLiked && alreadyLiked) {
      tx.delete(likeRef);
      finalLiked = false;
      finalCount = Math.max(0, currentLikes - 1);
      tx.update(targetRef, { likesCount: finalCount });
    }

    return {
      liked: finalLiked,
      likesCount: finalCount,
      authorId: String(meta.recipientId || tData.authorId || ""),
      postId: String(meta.postId || (colName === COL.POSTS ? tid : tData.postId || "")),
      previewText: String(meta.previewText || tData.text || "")
    };
  });

  syncLikeNotification(colName, tid, actor, txResult.liked, {
    recipientId: txResult.authorId,
    postId: txResult.postId,
    commentId: colName === COL.COMMENTS ? tid : (meta.commentId || null),
    previewText: txResult.previewText
  }).catch(err => console.warn("[Like notif error]:", err));

  return { liked: txResult.liked, likesCount: txResult.likesCount };
}

async function toggleSaveAtomic(colName, targetId, userId, nextSaved) {
  if (!db) throw new Error("Firebase ulanmagan");
  await ensureAuthenticated();

  if (colName !== COL.POSTS && colName !== COL.COMMENTS) {
    throw new Error("Noto‘g‘ri kolleksiya nomi");
  }
  const tid = String(targetId || "").trim();
  const uid = String(userId || "").trim();
  if (!tid || !uid) throw new Error("Foydalanuvchi yoki obyekt topilmadi");

  const targetRef = doc(db, colName, tid);
  const saveRef = doc(db, COL.SAVES, buildReactionDocId(colName, tid, uid));

  return runTransaction(db, async (tx) => {
    const [targetSnap, saveSnap] = await Promise.all([
      tx.get(targetRef),
      tx.get(saveRef)
    ]);

    if (!targetSnap.exists()) {
      throw new Error("Post yoki izoh topilmadi");
    }

    const tData = targetSnap.data() || {};
    const currentSaves = Math.max(0, Number(tData.savesCount ?? 0));
    const alreadySaved = saveSnap.exists();
    let finalSaved = alreadySaved;

    if (nextSaved && !alreadySaved) {
      tx.set(saveRef, {
        targetCollection: colName,
        targetId: tid,
        postId: String(colName === COL.POSTS ? tid : tData.postId || ""),
        userId: uid,
        createdAt: serverTimestamp(),
        createdAtMs: Date.now()
      });
      tx.update(targetRef, { savesCount: currentSaves + 1 });
      finalSaved = true;
    } else if (!nextSaved && alreadySaved) {
      tx.delete(saveRef);
      tx.update(targetRef, { savesCount: Math.max(0, currentSaves - 1) });
      finalSaved = false;
    }

    return { saved: finalSaved };
  });
}

// ============================================================================
// 10. REALTIME BILDIRISHNOMALAR (notifications kolleksiyasi)
// ============================================================================
function buildLikeNotifId(colName, targetId, actorId) {
  return `like_${safeKey(colName)}_${safeKey(targetId)}_${safeKey(actorId)}`;
}

function buildFollowNotifId(recipientId, actorId) {
  return `follow_${safeKey(recipientId)}_${safeKey(actorId)}`;
}

function mapNotificationDoc(snap) {
  const data = snap.data() || {};
  return {
    id: snap.id,
    ...data,
    createdAtMs: toTimestampMs(data),
    isRead: Boolean(data.isRead)
  };
}

async function createNotification({
  recipientId,
  actor,
  type,
  postId = null,
  commentId = null,
  parentCommentId = null,
  previewText = "",
  docId = null
}) {
  if (!db) return null;
  const toId = String(recipientId || "").trim();
  const fromId = String(actor?.id || "").trim();

  if (!toId || !fromId || toId === fromId) return null;
  if (!NOTIF_ALLOWED_TYPES.has(type)) return null;

  const actorName = String(actor?.name || "Foydalanuvchi").trim();
  const payload = {
    recipientId: toId,
    type,
    actorId: fromId,
    actorName,
    actorHandle: String(actor?.handle || ""),
    actorPhoto: String(actor?.photoUrl || ""),
    actorInitials: String(actor?.initials || extractInitials(actorName)),
    postId: postId ? String(postId) : null,
    commentId: commentId ? String(commentId) : null,
    parentCommentId: parentCommentId ? String(parentCommentId) : null,
    previewText: truncateText(previewText),
    isRead: false,
    createdAt: serverTimestamp(),
    createdAtMs: Date.now()
  };

  if (docId) {
    const ref = doc(db, COL.NOTIFICATIONS, safeKey(docId));
    await setDoc(ref, payload);
    return ref.id;
  }

  const ref = await addDoc(collection(db, COL.NOTIFICATIONS), payload);
  return ref.id;
}

async function deleteNotificationById(notifId) {
  if (!db) return false;
  const id = String(notifId || "").trim();
  if (!id) return false;
  await deleteDoc(doc(db, COL.NOTIFICATIONS, safeKey(id)));
  return true;
}

async function syncLikeNotification(colName, targetId, actor, nextLiked, meta = {}) {
  const recipientId = meta.recipientId;
  if (!recipientId || !actor?.id || String(recipientId) === String(actor.id)) return;

  const notifId = buildLikeNotifId(colName, targetId, actor.id);
  if (nextLiked) {
    await createNotification({
      recipientId,
      actor,
      type: "like",
      postId: meta.postId || (colName === COL.POSTS ? targetId : null),
      commentId: colName === COL.COMMENTS ? targetId : (meta.commentId || null),
      previewText: meta.previewText || "",
      docId: notifId
    });
  } else {
    await deleteNotificationById(notifId);
  }
}

async function syncFollowNotification(recipientId, actor, isFollowing) {
  if (!recipientId || !actor?.id || String(recipientId) === String(actor.id)) return;

  const notifId = buildFollowNotifId(recipientId, actor.id);
  if (isFollowing) {
    await createNotification({
      recipientId,
      actor,
      type: "follow",
      docId: notifId
    });
  } else {
    await deleteNotificationById(notifId);
  }
}

function subscribeNotifications(recipientId, maxItems = 50, onUpdate, onError) {
  if (!db) return () => {};
  const uid = String(recipientId || "").trim();
  if (!uid) {
    if (typeof onUpdate === "function") onUpdate([]);
    return () => {};
  }

  const q = query(
    collection(db, COL.NOTIFICATIONS),
    where("recipientId", "==", uid),
    orderBy("createdAtMs", "desc"),
    limit(Math.max(1, Math.min(Number(maxItems) || 50, 100)))
  );

  return onSnapshot(
    q,
    (snap) => {
      const items = snap.docs.map(mapNotificationDoc);
      safeStorage.setJSON(`${NOTIF_STORAGE_PREFIX}${uid}`, items);
      if (typeof onUpdate === "function") onUpdate(items);
    },
    (err) => {
      console.error("[subscribeNotifications error]:", err);
      if (typeof onError === "function") onError(err);
    }
  );
}

function subscribeUnreadNotificationsCount(recipientId, onCount, onError) {
  if (!db) return () => {};
  const uid = String(recipientId || "").trim();
  if (!uid) {
    if (typeof onCount === "function") onCount(0);
    return () => {};
  }

  const q = query(
    collection(db, COL.NOTIFICATIONS),
    where("recipientId", "==", uid),
    where("isRead", "==", false),
    limit(100)
  );

  return onSnapshot(
    q,
    (snap) => {
      if (typeof onCount === "function") onCount(snap.size);
    },
    (err) => {
      console.error("[subscribeUnreadNotificationsCount error]:", err);
      if (typeof onError === "function") onError(err);
    }
  );
}

async function markNotificationsRead(recipientId, ids = []) {
  if (!db) return 0;
  await ensureAuthenticated();

  const uid = String(recipientId || "").trim();
  const uniqueIds = Array.from(new Set(
    (Array.isArray(ids) ? ids : []).map(id => String(id || "").trim()).filter(Boolean)
  ));
  if (!uid || !uniqueIds.length) return 0;

  const results = await Promise.allSettled(
    uniqueIds.map(id =>
      updateDoc(doc(db, COL.NOTIFICATIONS, id), {
        isRead: true,
        readAt: serverTimestamp()
      })
    )
  );

  const realErr = results.find(
    r => r.status === "rejected" && r.reason?.code !== "not-found"
  );
  if (realErr && results.every(r => r.status === "rejected")) {
    throw realErr.reason;
  }

  return results.filter(r => r.status === "fulfilled").length;
}

async function markAllNotificationsRead(recipientId) {
  if (!db) return 0;
  await ensureAuthenticated();

  const uid = String(recipientId || "").trim();
  if (!uid) return 0;

  const q = query(
    collection(db, COL.NOTIFICATIONS),
    where("recipientId", "==", uid),
    where("isRead", "==", false)
  );
  const snap = await getDocs(q);
  if (snap.empty) return 0;

  await commitBatchedOps(
    snap.docs.map(d => (batch) => {
      batch.update(d.ref, {
        isRead: true,
        readAt: serverTimestamp()
      });
    })
  );

  return snap.size;
}

async function clearAllNotifications(recipientId) {
  if (!db) return 0;
  await ensureAuthenticated();

  const uid = String(recipientId || "").trim();
  if (!uid) return 0;

  const q = query(
    collection(db, COL.NOTIFICATIONS),
    where("recipientId", "==", uid)
  );
  const snap = await getDocs(q);
  if (snap.empty) return 0;

  await commitBatchedOps(
    snap.docs.map(d => (batch) => batch.delete(d.ref))
  );

  safeStorage.setJSON(`${NOTIF_STORAGE_PREFIX}${uid}`, []);
  return snap.size;
}


// ============================================================================
// 11. GLOBAL EKSPORT VA ISHGA TUSHIRISH
// ============================================================================
window.LentaBackend = {
  // Holat va Auth
  isReady,
  getAuthUser,
  ensureAuthenticated,

  // Yordamchilar
  safeStorage,
  extractInitials,
  formatCount,
  formatRelativeTime,
  getCachedUser,
  setCachedUserVerified,

  // Foydalanuvchilar
  syncUser,

  // Postlar
  subscribePosts,
  fetchMorePosts,
  fetchPostById,
  subscribeSinglePost,
  createPost,
  updateText,
  recordUniqueView,

  // Izohlar
  subscribePostComments,
  createComment,

  // O'chirish
  deletePostCascade,
  deleteCommentCascade,

  // Atomik reaksiyalar
  toggleLikeAtomic,
  toggleSaveAtomic,

  // Bildirishnomalar
  createNotification,
  deleteNotificationById,
  syncLikeNotification,
  syncFollowNotification,
  subscribeNotifications,
  subscribeUnreadNotificationsCount,
  markNotificationsRead,
  markAllNotificationsRead,
  clearAllNotifications
};

async function initFirebaseCore() {
  try {
    app = initializeApp(firebaseConfig);
    auth = getAuth(app);
    db = getFirestore(app);

    await ensureAuthenticated();

    isInitialized = true;
    window.dispatchEvent(new Event("lenta-firebase-ready"));
  } catch (err) {
    console.error("[firebase-core init error]:", err);
    isInitialized = false;
    window.dispatchEvent(new Event("lenta-firebase-error"));
  }
}

initFirebaseCore();