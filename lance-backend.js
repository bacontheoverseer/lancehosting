// Lance Auth & Firestore Backend Service
// Uses live Firebase Auth + Firestore when window.LANCE_CONFIG.firebase.apiKey is set,
// and falls back cleanly to Local Test Mode (localStorage) when keys aren't configured yet.

import { initializeApp } from 'https://www.gstatic.com/firebasejs/11.0.2/firebase-app.js';
import {
  getAuth,
  onAuthStateChanged,
  createUserWithEmailAndPassword,
  signInWithEmailAndPassword,
  updateProfile,
  GoogleAuthProvider,
  signInWithPopup,
  signOut
} from 'https://www.gstatic.com/firebasejs/11.0.2/firebase-auth.js';
import {
  getFirestore,
  collection,
  addDoc,
  getDocs,
  deleteDoc,
  doc,
  query,
  where,
  onSnapshot,
  serverTimestamp,
  setDoc
} from 'https://www.gstatic.com/firebasejs/11.0.2/firebase-firestore.js';

const DEFAULT_FIREBASE_CONFIG = {
  apiKey: "AIzaSyCVVBHuxdwjXmJX5NGwaG9oq17ghoHhbps",
  authDomain: "lance-7b601.firebaseapp.com",
  projectId: "lance-7b601",
  storageBucket: "lance-7b601.firebasestorage.app",
  messagingSenderId: "849660916067",
  appId: "1:849660916067:web:90a3f3078be06dcd55a356"
};

const cfg = window.LANCE_CONFIG || {};
const fbCfg = (cfg.firebase && cfg.firebase.apiKey) ? cfg.firebase : DEFAULT_FIREBASE_CONFIG;
export const isFirebaseLive = Boolean(fbCfg.apiKey && fbCfg.projectId);

let auth = null;
let db = null;

if (isFirebaseLive) {
  const app = initializeApp(fbCfg);
  auth = getAuth(app);
  db = getFirestore(app);
}

// --- Local Test Mode Helpers ---
const LOCAL_USERS_KEY = 'lance_local_users_v1';
const LOCAL_SESSION_KEY = 'lance_local_session_v1';
const LOCAL_RES_KEY = 'lance_local_reservations_v1';

function readJson(key, fallback) {
  try {
    return JSON.parse(localStorage.getItem(key) || 'null') ?? fallback;
  } catch {
    return fallback;
  }
}

function writeJson(key, value) {
  localStorage.setItem(key, JSON.stringify(value));
}

function normalizeUser(u) {
  if (!u) return null;
  return {
    uid: u.uid,
    displayName: u.displayName || (u.email ? u.email.split('@')[0] : 'Lance User'),
    email: u.email || '',
    photoURL: u.photoURL || '',
    provider: u.providerData?.[0]?.providerId || u.provider || 'password'
  };
}

// --- Auth API ---
export function onAuthChange(callback) {
  if (isFirebaseLive) {
    return onAuthStateChanged(auth, (user) => callback(normalizeUser(user)));
  }
  const session = readJson(LOCAL_SESSION_KEY, null);
  setTimeout(() => callback(normalizeUser(session)), 0);
  return () => {};
}

export async function signUpEmail(displayName, email, password) {
  const cleanEmail = email.trim().toLowerCase();
  const cleanName = displayName.trim() || cleanEmail.split('@')[0];

  if (isFirebaseLive) {
    const cred = await createUserWithEmailAndPassword(auth, cleanEmail, password);
    await updateProfile(cred.user, { displayName: cleanName });
    await setDoc(doc(db, 'users', cred.user.uid), {
      displayName: cleanName,
      email: cleanEmail,
      createdAt: serverTimestamp()
    }, { merge: true });
    return normalizeUser({ ...cred.user, displayName: cleanName });
  }

  const users = readJson(LOCAL_USERS_KEY, []);
  if (users.some((u) => u.email === cleanEmail)) {
    throw new Error('An account with that email already exists. Try logging in instead.');
  }
  const newUser = {
    uid: 'local_' + Date.now().toString(36),
    displayName: cleanName,
    email: cleanEmail,
    password,
    provider: 'password'
  };
  users.push(newUser);
  writeJson(LOCAL_USERS_KEY, users);
  writeJson(LOCAL_SESSION_KEY, newUser);
  return normalizeUser(newUser);
}

export async function signInEmail(email, password) {
  const cleanEmail = email.trim().toLowerCase();

  if (isFirebaseLive) {
    const cred = await signInWithEmailAndPassword(auth, cleanEmail, password);
    return normalizeUser(cred.user);
  }

  const users = readJson(LOCAL_USERS_KEY, []);
  const found = users.find((u) => u.email === cleanEmail && u.password === password);
  if (!found) {
    throw new Error('Invalid email or password. (In Local Test Mode, create an account first.)');
  }
  writeJson(LOCAL_SESSION_KEY, found);
  return normalizeUser(found);
}

export async function signInGoogle() {
  if (isFirebaseLive) {
    const provider = new GoogleAuthProvider();
    const cred = await signInWithPopup(auth, provider);
    await setDoc(doc(db, 'users', cred.user.uid), {
      displayName: cred.user.displayName || '',
      email: cred.user.email || '',
      lastLoginAt: serverTimestamp()
    }, { merge: true });
    return normalizeUser(cred.user);
  }

  const mockUser = {
    uid: 'local_google_user',
    displayName: 'Alex (Google)',
    email: 'alex@gmail.com',
    provider: 'google.com'
  };
  writeJson(LOCAL_SESSION_KEY, mockUser);
  return normalizeUser(mockUser);
}

export async function signOutUser() {
  if (isFirebaseLive) {
    await signOut(auth);
    return;
  }
  localStorage.removeItem(LOCAL_SESSION_KEY);
}

// --- Reservations API ---
export async function listReservations(uid) {
  if (!uid) return [];

  if (isFirebaseLive) {
    const q = query(collection(db, 'reservations'), where('userId', '==', uid));
    const snap = await getDocs(q);
    const items = snap.docs.map((d) => ({
      id: d.id,
      ...d.data(),
      createdAtMs: d.data().createdAt?.toMillis?.() || Date.now()
    }));
    return items.sort((a, b) => b.createdAtMs - a.createdAtMs);
  }

  const all = readJson(LOCAL_RES_KEY, []);
  return all
    .filter((r) => r.userId === uid)
    .sort((a, b) => (b.createdAtMs || 0) - (a.createdAtMs || 0));
}

export async function createReservation(user, formData) {
  const record = {
    userId: user.uid,
    ownerName: user.displayName,
    ownerEmail: user.email,
    projectName: formData.projectName.trim(),
    description: formData.description.trim(),
    plan: formData.plan,
    price: formData.price,
    workload: formData.workload,
    domain: formData.domain.trim(),
    useCloudflare: Boolean(formData.useCloudflare),
    discordHandle: formData.discordHandle.trim(),
    notes: formData.notes.trim(),
    region: 'Los Angeles (US West)',
    status: 'reserved',
    createdAtMs: Date.now()
  };

  let savedId = 'res_' + Date.now().toString(36);

  if (isFirebaseLive) {
    const ref = await addDoc(collection(db, 'reservations'), {
      ...record,
      createdAt: serverTimestamp()
    });
    savedId = ref.id;
  } else {
    const all = readJson(LOCAL_RES_KEY, []);
    all.unshift({ id: savedId, ...record });
    writeJson(LOCAL_RES_KEY, all);
  }

  // Optional Discord Webhook alert so you're notified immediately on new reservations
  if (cfg.discordWebhookUrl) {
    try {
      await fetch(cfg.discordWebhookUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          embeds: [{
            title: `New Lance Node Reservation — ${record.projectName}`,
            color: 0x38bdf8,
            fields: [
              { name: 'Plan', value: `${record.plan} (${record.price}/mo)`, inline: true },
              { name: 'Workload', value: record.workload, inline: true },
              { name: 'Discord', value: record.discordHandle || 'Not provided', inline: true },
              { name: 'Account', value: `${record.ownerName} (${record.ownerEmail || 'OAuth'})`, inline: false },
              { name: 'Domain', value: record.domain || 'None yet', inline: true },
              { name: 'Description', value: record.description || '—', inline: false }
            ],
            timestamp: new Date().toISOString()
          }]
        })
      });
    } catch {
      // Non-blocking webhook notification
    }
  }

  return { id: savedId, ...record };
}

export async function cancelReservation(id) {
  if (isFirebaseLive) {
    await deleteDoc(doc(db, 'reservations', id));
    return;
  }
  const all = readJson(LOCAL_RES_KEY, []).filter((r) => r.id !== id);
  writeJson(LOCAL_RES_KEY, all);
}

// --- Live Deploy API & Real-Time Servers Subscription ---
export const DEPLOY_API_URL = 'https://api.lancehost.space/api/deploy';

export async function deployNode({ name, subdomain, repoUrl, branch, mainFile, plan, accessPassword }) {
  if (!isFirebaseLive || !auth?.currentUser) {
    throw new Error('You must be signed in with Firebase Auth to deploy a node.');
  }

  const token = await auth.currentUser.getIdToken();
  const res = await fetch(DEPLOY_API_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${token}`
    },
    body: JSON.stringify({
      name: name.trim(),
      subdomain: subdomain.trim().toLowerCase(),
      repoUrl: repoUrl.trim(),
      branch: (branch || 'main').trim(),
      mainFile: (mainFile || 'index.js').trim(),
      plan: plan.toLowerCase(),
      accessPassword
    })
  });

  let data = null;
  try {
    data = await res.json();
  } catch {
    data = null;
  }

  if (!res.ok) {
    throw new Error(data?.error || data?.message || `Deployment failed (HTTP ${res.status}).`);
  }

  return data || { subdomain: subdomain.trim().toLowerCase() };
}

export function subscribeServers(uid, onUpdate, onError) {
  if (!uid || !isFirebaseLive || !db) {
    onUpdate([]);
    return () => {};
  }

  const q = query(collection(db, 'servers'), where('userId', '==', uid));
  return onSnapshot(
    q,
    (snap) => {
      const items = snap.docs.map((d) => {
        const raw = d.data();
        const createdAtMs =
          raw.createdAt?.toMillis?.() ||
          (typeof raw.createdAt === 'number' ? raw.createdAt : 0) ||
          (typeof raw.createdAt === 'string' ? Date.parse(raw.createdAt) || 0 : 0);
        return {
          id: d.id,
          ...raw,
          createdAtMs
        };
      });
      items.sort((a, b) => (b.createdAtMs || 0) - (a.createdAtMs || 0));
      onUpdate(items);
    },
    (err) => {
      if (onError) onError(err);
    }
  );
}
