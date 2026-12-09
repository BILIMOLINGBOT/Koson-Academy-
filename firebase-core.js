// firebase-core.js
import { initializeApp, getApps } from 'https://www.gstatic.com/firebasejs/10.14.1/firebase-app.js';
import {
  getFirestore,
  collection,
  doc,
  getDoc,
  getDocs,
  setDoc,
  addDoc,
  updateDoc,
  deleteDoc,
  query,
  where,
  orderBy,
  limit,
  startAfter,
  onSnapshot,
  runTransaction,
  serverTimestamp,
  writeBatch
} from 'https://www.gstatic.com/firebasejs/10.14.1/firebase-firestore.js';

const firebaseConfig = {
  apiKey: "AIzaSyD0gBUJNcrgvvntcrfKK7Ky8t6_9Qb96Io",
  authDomain: "bilimilova-64833.firebaseapp.com",
  databaseURL: "https://bilimilova-64833-default-rtdb.europe-west1.firebasedatabase.app",
  projectId: "bilimilova-64833",
  storageBucket: "bilimilova-64833.firebasestorage.app",
  messagingSenderId: "890689414502",
  appId: "1:890689414502:web:8141d7aab413495c0c14a7",
  measurementId: "G-ZBC8X1VVMZ"
};

// Xavfsiz Storage (WebView / Private mode cheklovlarida ilova to‘xtab qolmasligi uchun)
const memoryFallbackStorage = new Map();
export const safeStorage = {
  getItem(key) {
    try {
      return window.localStorage.getItem(key);
    } catch (_) {
      return memoryFallbackStorage.has(key) ? memoryFallbackStorage.get(key) : null;
    }
  },
  setItem(key, value) {
    try {
      window.localStorage.setItem(key, value);
    } catch (_) {
      memoryFallbackStorage.set(key, String(value));
    }
  },
  removeItem(key) {
    try {
      window.localStorage.removeItem(key);
    } catch (_) {
      memoryFallbackStorage.delete(key);
    }
  },
  getJSON(key, fallback) {
    try {
      const raw = this.getItem(key);
      if (!raw) return fallback;
      const parsed = JSON.parse(raw);
      return parsed ?? fallback;
    } catch (_) {
      return fallback;
    }
  },
  setJSON(key, value) {
    try {
      this.setItem(key, JSON.stringify(value));
      return true;
    } catch (_) {
      return false;
    }
  }
};

// Emoji va maxsus belgilarga chidamli bosh harflar ajratgich
export function extractInitials(name) {
  const clean = String(name || '').trim();
  if (!clean) return 'U';
  const words = clean.split(/\s+/).filter(Boolean);
  const chars = [];
  for (const w of words) {
    const codePoints = Array.from(w);
    const letter = codePoints.find(ch => /[\p{L}\p{N}]/u.test(ch));
    if (letter) {
      chars.push(letter.toUpperCase());
    } else if (codePoints[0]) {
      chars.push(codePoints[0]);
    }
    if (chars.length === 2) break;
  }
  return chars.join('') || 'U';
}

// 999999 -> 1M formatlash
export function formatCount(num) {
  const n = Math.max(0, Number(num || 0));
  if (n >= 999950) return (n / 1000000).toFixed(1).replace(/\.0$/, '') + 'M';
  if (n >= 999.95) return (n / 1000).toFixed(1).replace(/\.0$/, '') + 'K';
  return String(Math.round(n));
}

export function toMillisSafe(ts) {
  if (!ts) return Date.now();
  if (typeof ts === 'number') return ts;
  if (typeof ts?.toMillis === 'function') return ts.toMillis();
  if (typeof ts?.seconds === 'number') return ts.seconds * 1000;
  const parsed = Date.parse(String(ts));
  return Number.isNaN(parsed) ? Date.now() : parsed;
}

export function formatRelativeTime(createdAtMs) {
  const ms = toMillisSafe(createdAtMs);
  const diffSec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  if (diffSec < 45) return 'hozir';
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin} daq`;
  const diffHour = Math.floor(diffMin / 60);
  if (diffHour < 24) return `${diffHour} soat`;
  const diffDay = Math.floor(diffHour / 24);
  if (diffDay < 7) return `${diffDay} kun`;

  const date = new Date(ms);
  const months = ['yan', 'fev', 'mar', 'apr', 'may', 'iyn', 'iyl', 'avg', 'sen', 'okt', 'noy', 'dek'];
  const nowYear = new Date().getFullYear();
  if (date.getFullYear() === nowYear) {
    return `${date.getDate()} ${months[date.getMonth()]}`;
  }
  return `${date.getDate()} ${months[date.getMonth()]} ${date.getFullYear()}`;
}

// Barcha sahifalar uchun yagona foydalanuvchi aniqlovchi
export function resolveCurrentUser(tgInstance = window.Telegram?.WebApp) {
  const u = tgInstance?.initDataUnsafe?.user;
  const dir = safeStorage.getJSON('lenta_users_v1', {});

  if (u && u.id) {
    const uid = String(u.id);
    const name = [u.first_name, u.last_name].filter(Boolean).join(' ').trim() || 'Foydalanuvchi';
    const existing = dir[uid] || {};
    const userObj = {
      id: uid,
      userId: uid,
      name,
      firstName: u.first_name || name.split(' ')[0],
      lastName: u.last_name || '',
      handle: u.username ? `@${u.username}` : `@id${uid}`,
      photoUrl: u.photo_url || '',
      photo_url: u.photo_url || '',
      initials: extractInitials(name),
      verified: Boolean(existing.verified)
    };
    persistUserMirrors(userObj);
    return userObj;
  }

  const savedId = safeStorage.getItem('luz_current_user');
  if (savedId && dir[savedId]) {
    const cached = dir[savedId];
    return {
      ...cached,
      id: String(cached.id || savedId),
      userId: String(cached.id || savedId),
      photoUrl: cached.photoUrl || cached.photo_url || '',
      photo_url: cached.photoUrl || cached.photo_url || '',
      initials: extractInitials(cached.name || cached.firstName || 'U')
    };
  }

  const fallback = {
    id: 'tg_local_user',
    userId: 'tg_local_user',
    name: 'Foydalanuvchi',
    firstName: 'Profil',
    lastName: '',
    handle: '@user',
    photoUrl: '',
    photo_url: '',
    initials: 'U',
    verified: false
  };
  persistUserMirrors(fallback);
  return fallback;
}

// Index.html (lenta_users_v1) va Notification/Profil (luz_users, luz_current_user) o‘rtasida sinxron saqlash
export function persistUserMirrors(userObj) {
  if (!userObj?.id) return;
  const uid = String(userObj.id);

  const dir = safeStorage.getJSON('lenta_users_v1', {});
  dir[uid] = {
    ...(dir[uid] || {}),
    ...userObj,
    id: uid,
    userId: uid,
    photoUrl: userObj.photoUrl || userObj.photo_url || '',
    photo_url: userObj.photoUrl || userObj.photo_url || ''
  };
  safeStorage.setJSON('lenta_users_v1', dir);

  safeStorage.setItem('luz_current_user', uid);
  const luzUsers = safeStorage.getJSON('luz_users', []);
  const arr = Array.isArray(luzUsers) ? luzUsers : [];
  const idx = arr.findIndex(x => String(x.userId || x.id) === uid);
  const normalizedLuz = {
    userId: uid,
    id: uid,
    firstName: userObj.firstName || (userObj.name || 'Foydalanuvchi').split(' ')[0],
    lastName: userObj.lastName || '',
    name: userObj.name || 'Foydalanuvchi',
    username: userObj.handle || '',
    photo_url: userObj.photoUrl || userObj.photo_url || '',
    verified: Boolean(userObj.verified),
    isVerified: Boolean(userObj.verified)
  };
  if (idx !== -1) arr[idx] = { ...arr[idx], ...normalizedLuz };
  else arr.push(normalizedLuz);
  safeStorage.setJSON('luz_users', arr);
  safeStorage.setItem('luz_verified_badge', userObj.verified ? '1' : '0');
}

async function deleteRefsInChunks(db, docRefs, chunkSize = 450) {
  for (let i = 0; i < docRefs.length; i += chunkSize) {
    const batch = writeBatch(db);
    const slice = docRefs.slice(i, i + chunkSize);
    slice.forEach(ref => batch.delete(ref));
    await batch.commit();
  }
}

export function buildCommentTree(flatItems, currentUserId, userCacheMap) {
  const byId = new Map();
  const sorted = [...flatItems].sort((a, b) => toMillisSafe(a.createdAt) - toMillisSafe(b.createdAt));

  sorted.forEach(raw => {
    const cachedUser = userCacheMap?.get(String(raw.authorId));
    const likedBy = Array.isArray(raw.likedBy) ? raw.likedBy.map(String) : [];
    const savedBy = Array.isArray(raw.savedBy) ? raw.savedBy.map(String) : [];
    const createdAtMs = toMillisSafe(raw.createdAt);

    byId.set(String(raw.id), {
      id: String(raw.id),
      postId: String(raw.postId || ''),
      parentCommentId: raw.parentCommentId ? String(raw.parentCommentId) : null,
      authorId: String(raw.authorId || ''),
      author: cachedUser?.name || raw.author || 'Foydalanuvchi',
      handle: cachedUser?.username || raw.handle || '@user',
      photoUrl: cachedUser?.photoUrl ?? raw.photoUrl ?? '',
      initials: extractInitials(cachedUser?.name || raw.author || 'U'),
      authorVerified: cachedUser ? Boolean(cachedUser.verified) : Boolean(raw.authorVerified),
      createdAtMs,
      time: formatRelativeTime(createdAtMs),
      text: raw.text || '',
      likes: likedBy.length,
      liked: likedBy.includes(String(currentUserId)),
      saved: savedBy.includes(String(currentUserId)),
      replies: []
    });
  });

  const roots = [];
  byId.forEach(node => {
    if (node.parentCommentId && byId.has(node.parentCommentId)) {
      const parent = byId.get(node.parentCommentId);
      node.replyToHandle = parent.handle;
      parent.replies.push(node);
    } else {
      if (node.parentCommentId && node.parentReplyToHandle) {
        node.replyToHandle = node.parentReplyToHandle;
      }
      roots.push(node);
    }
  });

  return roots;
}

let db = null;
let initError = null;
const userCache = new Map();
const USER_CACHE_TTL_MS = 5 * 60 * 1000;
const USER_SYNC_META_KEY = 'lenta_user_sync_meta_v2';
const ACTIVE_HEARTBEAT_MS = 15 * 60 * 1000;
const viewedSessionSet = new Set();

try {
  const app = getApps().length ? getApps()[0] : initializeApp(firebaseConfig);
  db = getFirestore(app);
} catch (err) {
  initError = err;
  console.error('[Lenta Firebase Init Error]:', err);
}

function mapPostDoc(docSnap, currentUserId) {
  const data = docSnap.data();
  const authorId = String(data.authorId || '');
  const cachedUser = userCache.get(authorId);
  const likedBy = Array.isArray(data.likedBy) ? data.likedBy.map(String) : [];
  const savedBy = Array.isArray(data.savedBy) ? data.savedBy.map(String) : [];
  const createdAtMs = toMillisSafe(data.createdAt);

  return {
    id: docSnap.id,
    authorId,
    author: cachedUser?.name || data.author || 'Foydalanuvchi',
    handle: cachedUser?.username || data.handle || '@user',
    photoUrl: cachedUser?.photoUrl ?? data.photoUrl ?? '',
    initials: extractInitials(cachedUser?.name || data.author || 'U'),
    authorVerified: cachedUser ? Boolean(cachedUser.verified) : Boolean(data.authorVerified),
    createdAtMs,
    time: formatRelativeTime(createdAtMs),
    text: data.text || '',
    views: Math.max(0, Number(data.viewsCount || 0)),
    likes: likedBy.length,
    likedBy,
    savedBy,
    liked: likedBy.includes(String(currentUserId)),
    saved: savedBy.includes(String(currentUserId)),
    commentsCount: Math.max(0, Number(data.commentsCount || 0)),
    comments: [],
    isLocalOnly: false
  };
}

function mapNotificationDoc(docSnap) {
  const d = docSnap.data();
  const senderId = String(d.senderId || d.actorId || '');
  const cachedUser = userCache.get(senderId);
  const createdAtMs = toMillisSafe(d.createdAt);
  const senderName = cachedUser?.name || d.senderName || d.actorName || 'Foydalanuvchi';
  const senderAvatar = cachedUser?.photoUrl ?? d.senderAvatar ?? d.actorPhoto ?? '';

  return {
    id: docSnap.id,
    recipientId: String(d.recipientId || ''),
    senderId,
    senderName,
    senderHandle: cachedUser?.username || d.senderHandle || d.actorHandle || '',
    senderAvatar,
    senderInitials: extractInitials(senderName),
    senderVerified: cachedUser ? Boolean(cachedUser.verified) : Boolean(d.senderVerified),
    type: d.type || 'like', // 'like' | 'comment' | 'reply' | 'follow'
    postId: d.postId ? String(d.postId) : '',
    commentId: d.commentId ? String(d.commentId) : '',
    previewText: d.previewText || '',
    isRead: Boolean(d.isRead ?? d.read ?? false),
    createdAtMs,
    createdAt: new Date(createdAtMs).toISOString(),
    isRemote: true
  };
}

const backend = {
  safeStorage,
  extractInitials,
  formatCount,
  formatRelativeTime,
  buildCommentTree,
  resolveCurrentUser,
  persistUserMirrors,

  isReady() {
    return Boolean(db);
  },

  getInitError() {
    return initError;
  },

  getCachedUser(userId) {
    return userCache.get(String(userId)) || null;
  },

  setCachedUserVerified(userId, verified) {
    const key = String(userId);
    const existing = userCache.get(key) || { id: key };
    userCache.set(key, { ...existing, verified: Boolean(verified), fetchedAt: Date.now() });

    const dir = safeStorage.getJSON('lenta_users_v1', {});
    if (dir[key]) {
      dir[key].verified = Boolean(verified);
      safeStorage.setJSON('lenta_users_v1', dir);
    }
    const luzUsers = safeStorage.getJSON('luz_users', []);
    if (Array.isArray(luzUsers)) {
      const idx = luzUsers.findIndex(u => String(u.userId || u.id) === key);
      if (idx !== -1) {
        luzUsers[idx].verified = Boolean(verified);
        luzUsers[idx].isVerified = Boolean(verified);
        safeStorage.setJSON('luz_users', luzUsers);
      }
    }
  },

  async prefetchUsers(userIds) {
    if (!db || !Array.isArray(userIds) || !userIds.length) return;
    const now = Date.now();
    const missing = [...new Set(userIds.map(String).filter(Boolean))].filter(id => {
      if (id === 'tg_local_user') return false;
      const entry = userCache.get(id);
      return !entry || (now - entry.fetchedAt > USER_CACHE_TTL_MS);
    });

    if (!missing.length) return;

    const dir = safeStorage.getJSON('lenta_users_v1', {});
    let dirUpdated = false;

    for (let i = 0; i < missing.length; i += 30) {
      const chunk = missing.slice(i, i + 30);
      const q = query(collection(db, 'users'), where('__name__', 'in', chunk));
      const snap = await getDocs(q);
      const foundIds = new Set();

      snap.docs.forEach(d => {
        foundIds.add(d.id);
        const data = d.data();
        const userRecord = {
          id: d.id,
          ...data,
          verified: Boolean(data.verified),
          fetchedAt: now
        };
        userCache.set(d.id, userRecord);
        dir[d.id] = {
          ...(dir[d.id] || {}),
          id: d.id,
          userId: d.id,
          name: data.name || dir[d.id]?.name || 'Foydalanuvchi',
          handle: data.username || dir[d.id]?.handle || '',
          photoUrl: data.photoUrl ?? dir[d.id]?.photoUrl ?? '',
          photo_url: data.photoUrl ?? dir[d.id]?.photo_url ?? '',
          verified: Boolean(data.verified)
        };
        dirUpdated = true;
      });

      chunk.forEach(id => {
        if (!foundIds.has(id)) {
          userCache.set(id, { id, verified: false, fetchedAt: now });
        }
      });
    }

    if (dirUpdated) safeStorage.setJSON('lenta_users_v1', dir);
  },

  async syncUser(user, forceRefresh = false) {
    if (!db || !user?.id || user.id === 'tg_local_user') return user;
    const uid = String(user.id);
    const meta = safeStorage.getJSON(USER_SYNC_META_KEY, {});
    const userMeta = meta[uid] || null;
    const profileSignature = `${user.name}|${user.handle}|${user.photoUrl || ''}`;
    const now = Date.now();

    const profileUnchanged = userMeta && userMeta.signature === profileSignature;
    const activeRecent = userMeta && (now - (userMeta.lastActiveSyncMs || 0) < ACTIVE_HEARTBEAT_MS);

    if (!forceRefresh && profileUnchanged && activeRecent) {
      const updated = { ...user, verified: Boolean(userMeta.verified) };
      userCache.set(uid, {
        id: uid,
        name: user.name,
        username: user.handle,
        photoUrl: user.photoUrl || '',
        verified: Boolean(userMeta.verified),
        fetchedAt: now
      });
      persistUserMirrors(updated);
      return updated;
    }

    const ref = doc(db, 'users', uid);
    const snap = await getDoc(ref);
    const nameLower = (user.name || '').toLowerCase();
    const usernameLower = (user.handle || '').toLowerCase();
    const initials = extractInitials(user.name);

    let verified = false;
    if (!snap.exists()) {
      await setDoc(ref, {
        telegramId: uid,
        name: user.name,
        nameLower,
        username: user.handle,
        usernameLower,
        photoUrl: user.photoUrl || '',
        initials,
        verified: false,
        postsCount: 0,
        createdAt: serverTimestamp(),
        lastActiveAt: serverTimestamp()
      });
    } else {
      const serverData = snap.data();
      verified = Boolean(serverData.verified);
      const patch = {};
      if (serverData.name !== user.name) {
        patch.name = user.name;
        patch.nameLower = nameLower;
      }
      if (serverData.username !== user.handle) {
        patch.username = user.handle;
        patch.usernameLower = usernameLower;
      }
      if ((serverData.photoUrl || '') !== (user.photoUrl || '')) {
        patch.photoUrl = user.photoUrl || '';
      }
      if (serverData.initials !== initials) {
        patch.initials = initials;
      }
      if (!activeRecent) {
        patch.lastActiveAt = serverTimestamp();
      }
      if (Object.keys(patch).length > 0) {
        await updateDoc(ref, patch);
      }
    }

    meta[uid] = { signature: profileSignature, verified, lastActiveSyncMs: now };
    safeStorage.setJSON(USER_SYNC_META_KEY, meta);

    const syncedUser = { ...user, initials, verified };
    userCache.set(uid, {
      id: uid,
      name: user.name,
      username: user.handle,
      photoUrl: user.photoUrl || '',
      verified,
      fetchedAt: now
    });
    persistUserMirrors(syncedUser);
    return syncedUser;
  },

  subscribePosts(currentUserId, pageSize, onUpdate, onError) {
    if (!db) {
      onError?.(new Error('Firebase ulanmagan'));
      return () => {};
    }
    const q = query(collection(db, 'posts'), orderBy('createdAt', 'desc'), limit(pageSize));
    return onSnapshot(
      q,
      async (snapshot) => {
        const authorIds = snapshot.docs.map(d => d.data().authorId).filter(Boolean);
        await this.prefetchUsers(authorIds).catch(err => console.warn('[PrefetchUsers]:', err));
        const posts = snapshot.docs.map(d => mapPostDoc(d, currentUserId));
        const lastDoc = snapshot.docs[snapshot.docs.length - 1] || null;
        onUpdate({ posts, lastDoc, hasMore: snapshot.docs.length === pageSize });
      },
      (err) => {
        console.error('[subscribePosts Error]:', err);
        onError?.(err);
      }
    );
  },

  async fetchMorePosts(currentUserId, lastDoc, pageSize = 20) {
    if (!db || !lastDoc) return { posts: [], lastDoc: null, hasMore: false };
    const q = query(
      collection(db, 'posts'),
      orderBy('createdAt', 'desc'),
      startAfter(lastDoc),
      limit(pageSize)
    );
    const snapshot = await getDocs(q);
    const authorIds = snapshot.docs.map(d => d.data().authorId).filter(Boolean);
    await this.prefetchUsers(authorIds).catch(err => console.warn('[PrefetchUsers]:', err));
    const posts = snapshot.docs.map(d => mapPostDoc(d, currentUserId));
    const nextLastDoc = snapshot.docs[snapshot.docs.length - 1] || null;
    return { posts, lastDoc: nextLastDoc, hasMore: snapshot.docs.length === pageSize };
  },

  async fetchPostById(postId, currentUserId) {
    if (!db || !postId) return null;
    const snap = await getDoc(doc(db, 'posts', String(postId)));
    if (!snap.exists()) return null;
    const authorId = snap.data().authorId;
    if (authorId) await this.prefetchUsers([authorId]).catch(() => {});
    return mapPostDoc(snap, currentUserId);
  },

  subscribeSinglePost(postId, currentUserId, onUpdate, onDeleted, onError) {
    if (!db || !postId) return () => {};
    return onSnapshot(
      doc(db, 'posts', String(postId)),
      async (snap) => {
        if (!snap.exists()) {
          onDeleted?.();
          return;
        }
        const authorId = snap.data().authorId;
        if (authorId) await this.prefetchUsers([authorId]).catch(() => {});
        onUpdate(mapPostDoc(snap, currentUserId));
      },
      (err) => {
        console.error('[subscribeSinglePost Error]:', err);
        onError?.(err);
      }
    );
  },

  subscribePostComments(postId, currentUserId, commentLimit, onUpdate, onError) {
    if (!db || !postId) return () => {};
    const q = query(
      collection(db, 'comments'),
      where('postId', '==', String(postId)),
      limit(commentLimit)
    );
    return onSnapshot(
      q,
      async (snap) => {
        const rawList = snap.docs.map(d => ({ id: d.id, ...d.data() }));
        const authorIds = rawList.map(c => c.authorId).filter(Boolean);
        await this.prefetchUsers(authorIds).catch(err => console.warn('[PrefetchCommentUsers]:', err));
        const tree = buildCommentTree(rawList, currentUserId, userCache);
        onUpdate({
          commentsTree: tree,
          rawCount: rawList.length,
          hasMoreComments: snap.docs.length === commentLimit
        });
      },
      (err) => {
        console.error('[subscribePostComments Error]:', err);
        onError?.(err);
      }
    );
  },

  async createPost(user, text, clientTempId = null) {
    if (!db) throw new Error('Firebase ulanmagan');
    const verifiedUser = await this.syncUser(user);
    const postRef = doc(collection(db, 'posts'));
    const viewRef = doc(db, 'views', `${postRef.id}_${user.id}`);
    const userRef = doc(db, 'users', String(user.id));

    await runTransaction(db, async (tx) => {
      const userSnap = await tx.get(userRef);
      const currentPostsCount = userSnap.exists() ? Math.max(0, Number(userSnap.data().postsCount || 0)) : 0;

      tx.set(postRef, {
        authorId: String(user.id),
        author: user.name,
        handle: user.handle,
        photoUrl: user.photoUrl || '',
        initials: extractInitials(user.name),
        authorVerified: Boolean(verifiedUser?.verified),
        text,
        clientTempId: clientTempId || null,
        viewsCount: 1,
        likesCount: 0,
        commentsCount: 0,
        likedBy: [],
        savedBy: [],
        createdAt: serverTimestamp()
      });

      tx.set(viewRef, {
        postId: postRef.id,
        viewerId: String(user.id),
        viewedAt: serverTimestamp()
      });

      if (userSnap.exists()) {
        tx.update(userRef, { postsCount: currentPostsCount + 1 });
      }
    });

    viewedSessionSet.add(`${postRef.id}_${user.id}`);
    return postRef.id;
  },

  async recordUniqueView(postId, viewerId) {
    if (!db || !postId || !viewerId || viewerId === 'tg_local_user') return false;
    const lockKey = `${postId}_${viewerId}`;
    if (viewedSessionSet.has(lockKey)) return false;
    viewedSessionSet.add(lockKey);

    const viewRef = doc(db, 'views', lockKey);
    const postRef = doc(db, 'posts', String(postId));

    try {
      let incremented = false;
      await runTransaction(db, async (tx) => {
        const [viewSnap, postSnap] = await Promise.all([tx.get(viewRef), tx.get(postRef)]);
        if (!postSnap.exists() || viewSnap.exists()) return;

        const currentViews = Math.max(0, Number(postSnap.data().viewsCount || 0));
        tx.set(viewRef, {
          postId: String(postId),
          viewerId: String(viewerId),
          viewedAt: serverTimestamp()
        });
        tx.update(postRef, { viewsCount: currentViews + 1 });
        incremented = true;
      });
      return incremented;
    } catch (err) {
      viewedSessionSet.delete(lockKey);
      throw err;
    }
  },

  // =========================================================================
  // BILDIRISHNOMALAR TIZIMI (Index.html va Notification.html bilan 100% mos)
  // =========================================================================
  async sendNotification({ recipientId, actor, type, postId = '', commentId = '', previewText = '' }) {
    if (!db || !recipientId || !actor?.id) return;
    const rid = String(recipientId);
    const aid = String(actor.id);
    if (rid === aid || rid === 'tg_local_user' || aid === 'tg_local_user') return;

    const payload = {
      recipientId: rid,
      senderId: aid,
      actorId: aid,
      senderName: actor.name || 'Foydalanuvchi',
      actorName: actor.name || 'Foydalanuvchi',
      senderHandle: actor.handle || '',
      actorHandle: actor.handle || '',
      senderAvatar: actor.photoUrl || '',
      actorPhoto: actor.photoUrl || '',
      senderVerified: Boolean(actor.verified),
      type, // 'like' | 'comment' | 'reply' | 'follow'
      postId: postId ? String(postId) : '',
      commentId: commentId ? String(commentId) : '',
      previewText: String(previewText || '').slice(0, 180),
      isRead: false,
      read: false,
      createdAt: serverTimestamp()
    };

    // Like uchun deterministik hujjat ID (qayta bosilganda spam bo‘lmasligi uchun)
    if (type === 'like') {
      const targetKey = commentId ? `c_${commentId}` : `p_${postId}`;
      const detId = `like_${targetKey}_${aid}`;
      await setDoc(doc(db, 'notifications', detId), payload);
      return detId;
    }

    const ref = await addDoc(collection(db, 'notifications'), payload);
    return ref.id;
  },

  async removeLikeNotification({ recipientId, actorId, postId = '', commentId = '' }) {
    if (!db || !recipientId || !actorId) return;
    const targetKey = commentId ? `c_${commentId}` : `p_${postId}`;
    const detId = `like_${targetKey}_${actorId}`;
    await deleteDoc(doc(db, 'notifications', detId)).catch(() => {});
  },

  subscribeNotifications(recipientId, limitCount = 60, onUpdate, onError) {
    if (!db || !recipientId || recipientId === 'tg_local_user') {
      onUpdate?.([]);
      return () => {};
    }
    const q = query(
      collection(db, 'notifications'),
      where('recipientId', '==', String(recipientId)),
      limit(limitCount)
    );
    return onSnapshot(
      q,
      async (snap) => {
        const senderIds = snap.docs
          .map(d => d.data().senderId || d.data().actorId)
          .filter(Boolean);
        await this.prefetchUsers(senderIds).catch(err => console.warn('[PrefetchNotifSenders]:', err));
        const items = snap.docs
          .map(mapNotificationDoc)
          .sort((a, b) => b.createdAtMs - a.createdAtMs);
        onUpdate(items);
      },
      (err) => {
        console.error('[subscribeNotifications Error]:', err);
        onError?.(err);
      }
    );
  },

  async markNotificationsRead(notifIds) {
    if (!db || !Array.isArray(notifIds) || !notifIds.length) return;
    const validIds = notifIds.filter(id => id && !String(id).startsWith('local_'));
    if (!validIds.length) return;

    for (let i = 0; i < validIds.length; i += 450) {
      const batch = writeBatch(db);
      validIds.slice(i, i + 450).forEach(id => {
        batch.update(doc(db, 'notifications', String(id)), {
          isRead: true,
          read: true
        });
      });
      await batch.commit();
    }
  },

  async clearUserNotifications(recipientId) {
    if (!db || !recipientId || recipientId === 'tg_local_user') return;
    const snap = await getDocs(
      query(collection(db, 'notifications'), where('recipientId', '==', String(recipientId)))
    );
    const refs = snap.docs.map(d => d.ref);
    await deleteRefsInChunks(db, refs, 450);
  },

  async createComment(postId, user, text, parentCommentId = null, targetAuthorId = null) {
    if (!db) throw new Error('Firebase ulanmagan');
    const verifiedUser = await this.syncUser(user);
    const commentRef = doc(collection(db, 'comments'));
    const postRef = doc(db, 'posts', String(postId));
    let recipientOwnerId = targetAuthorId;

    await runTransaction(db, async (tx) => {
      const postSnap = await tx.get(postRef);
      if (!postSnap.exists()) {
        throw new Error('Post topilmadi yoki o‘chirilgan');
      }
      if (!recipientOwnerId) recipientOwnerId = postSnap.data().authorId;
      const currentComments = Math.max(0, Number(postSnap.data().commentsCount || 0));

      tx.set(commentRef, {
        postId: String(postId),
        parentCommentId: parentCommentId ? String(parentCommentId) : null,
        authorId: String(user.id),
        author: user.name,
        handle: user.handle,
        photoUrl: user.photoUrl || '',
        initials: extractInitials(user.name),
        authorVerified: Boolean(verifiedUser?.verified),
        text,
        likesCount: 0,
        likedBy: [],
        savedBy: [],
        createdAt: serverTimestamp()
      });

      tx.update(postRef, { commentsCount: currentComments + 1 });
    });

    if (recipientOwnerId && String(recipientOwnerId) !== String(user.id)) {
      await this.sendNotification({
        recipientId: recipientOwnerId,
        actor: verifiedUser || user,
        type: parentCommentId ? 'reply' : 'comment',
        postId,
        commentId: commentRef.id,
        previewText: text
      }).catch(err => console.warn('[Notification Error]:', err));
    }

    return commentRef.id;
  },

  async toggleLikeAtomic(colName, docId, user, desiredLiked, notificationMeta = null) {
    if (!db) throw new Error('Firebase ulanmagan');
    const ref = doc(db, colName, String(docId));
    const uid = String(user.id);
    let finalLiked = desiredLiked;
    let finalLikesCount = 0;

    await runTransaction(db, async (tx) => {
      const snap = await tx.get(ref);
      if (!snap.exists()) throw new Error('Element topilmadi');
      const data = snap.data();
      const set = new Set((Array.isArray(data.likedBy) ? data.likedBy : []).map(String));

      if (desiredLiked) set.add(uid);
      else set.delete(uid);

      const nextArr = Array.from(set);
      finalLiked = set.has(uid);
      finalLikesCount = nextArr.length;

      tx.update(ref, {
        likedBy: nextArr,
        likesCount: finalLikesCount
      });
    });

    if (notificationMeta?.recipientId && String(notificationMeta.recipientId) !== uid) {
      if (finalLiked) {
        await this.sendNotification({
          recipientId: notificationMeta.recipientId,
          actor: user,
          type: 'like',
          postId: notificationMeta.postId,
          commentId: notificationMeta.commentId || '',
          previewText: notificationMeta.previewText || ''
        }).catch(err => console.warn('[Like Notification Error]:', err));
      } else {
        await this.removeLikeNotification({
          recipientId: notificationMeta.recipientId,
          actorId: uid,
          postId: notificationMeta.postId,
          commentId: notificationMeta.commentId || ''
        });
      }
    }

    return { liked: finalLiked, likesCount: finalLikesCount };
  },

  async toggleSaveAtomic(colName, docId, userId, desiredSaved) {
    if (!db) throw new Error('Firebase ulanmagan');
    const ref = doc(db, colName, String(docId));
    const uid = String(userId);
    let finalSaved = desiredSaved;

    await runTransaction(db, async (tx) => {
      const snap = await tx.get(ref);
      if (!snap.exists()) throw new Error('Element topilmadi');
      const data = snap.data();
      const set = new Set((Array.isArray(data.savedBy) ? data.savedBy : []).map(String));

      if (desiredSaved) set.add(uid);
      else set.delete(uid);

      const nextArr = Array.from(set);
      finalSaved = set.has(uid);
      tx.update(ref, { savedBy: nextArr });
    });

    return { saved: finalSaved };
  },

  async deletePostCascade(postId, authorId) {
    if (!db) throw new Error('Firebase ulanmagan');
    const pid = String(postId);

    const [commentsSnap, viewsSnap, notifsSnap] = await Promise.all([
      getDocs(query(collection(db, 'comments'), where('postId', '==', pid))),
      getDocs(query(collection(db, 'views'), where('postId', '==', pid))),
      getDocs(query(collection(db, 'notifications'), where('postId', '==', pid)))
    ]);

    const allRefsToDelete = [
      doc(db, 'posts', pid),
      ...commentsSnap.docs.map(d => d.ref),
      ...viewsSnap.docs.map(d => d.ref),
      ...notifsSnap.docs.map(d => d.ref)
    ];

    await deleteRefsInChunks(db, allRefsToDelete, 450);

    if (authorId && String(authorId) !== 'tg_local_user') {
      const userRef = doc(db, 'users', String(authorId));
      await runTransaction(db, async (tx) => {
        const uSnap = await tx.get(userRef);
        if (!uSnap.exists()) return;
        const curr = Math.max(0, Number(uSnap.data().postsCount || 0));
        tx.update(userRef, { postsCount: Math.max(0, curr - 1) });
      });
    }
  },

  async deleteCommentCascade(postId, commentId) {
    if (!db) throw new Error('Firebase ulanmagan');
    const pid = String(postId);
    const targetId = String(commentId);

    const allCommentsSnap = await getDocs(
      query(collection(db, 'comments'), where('postId', '==', pid))
    );

    const childrenByParent = new Map();
    const refsById = new Map();

    allCommentsSnap.docs.forEach(d => {
      refsById.set(d.id, d.ref);
      const pId = d.data().parentCommentId ? String(d.data().parentCommentId) : null;
      if (pId) {
        if (!childrenByParent.has(pId)) childrenByParent.set(pId, []);
        childrenByParent.get(pId).push(d.id);
      }
    });

    const toDeleteIds = [];
    const queue = [targetId];
    while (queue.length > 0) {
      const curr = queue.shift();
      toDeleteIds.push(curr);
      const kids = childrenByParent.get(curr) || [];
      kids.forEach(k => queue.push(k));
    }

    const refsToDelete = toDeleteIds.map(id => refsById.get(id) || doc(db, 'comments', id));
    await deleteRefsInChunks(db, refsToDelete, 450);

    const postRef = doc(db, 'posts', pid);
    await runTransaction(db, async (tx) => {
      const pSnap = await tx.get(postRef);
      if (!pSnap.exists()) return;
      const curr = Math.max(0, Number(pSnap.data().commentsCount || 0));
      tx.update(postRef, { commentsCount: Math.max(0, curr - refsToDelete.length) });
    });
  },

  async updateText(colName, docId, text) {
    if (!db) throw new Error('Firebase ulanmagan');
    await updateDoc(doc(db, colName, String(docId)), {
      text,
      editedAt: serverTimestamp()
    });
  }
};

window.LentaBackend = backend;
if (initError) {
  window.dispatchEvent(new CustomEvent('lenta-firebase-error', { detail: initError }));
} else {
  window.dispatchEvent(new Event('lenta-firebase-ready'));
}