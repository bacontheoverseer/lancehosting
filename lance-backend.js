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
  GithubAuthProvider,
  linkWithPopup,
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
  sessionStorage.removeItem('lance_gh_token');
  if (isFirebaseLive) {
    await signOut(auth);
    return;
  }
  localStorage.removeItem(LOCAL_SESSION_KEY);
}

// --- GitHub OAuth Repo Picker Connection ---
const GH_TOKEN_KEY = 'lance_gh_token';

export function getStoredGitHubToken() {
  return sessionStorage.getItem(GH_TOKEN_KEY) || '';
}

export function clearStoredGitHubToken() {
  sessionStorage.removeItem(GH_TOKEN_KEY);
}

export async function connectGitHubAccount() {
  if (!isFirebaseLive || !auth) {
    throw new Error('Firebase Auth is required to connect GitHub.');
  }

  const provider = new GithubAuthProvider();
  provider.addScope('repo');

  let result;
  if (auth.currentUser) {
    try {
      result = await linkWithPopup(auth.currentUser, provider);
    } catch (err) {
      // If GitHub is already linked or exists on an account, fall back to signInWithPopup to obtain a fresh OAuth token
      if (
        err?.code === 'auth/provider-already-linked' ||
        err?.code === 'auth/credential-already-in-use' ||
        err?.code === 'auth/email-already-in-use'
      ) {
        result = await signInWithPopup(auth, provider);
      } else {
        throw err;
      }
    }
  } else {
    result = await signInWithPopup(auth, provider);
  }

  const credential = GithubAuthProvider.credentialFromResult(result);
  const accessToken = credential?.accessToken || '';
  if (!accessToken) {
    throw new Error('GitHub connected, but no OAuth access token was returned. Please try again.');
  }

  sessionStorage.setItem(GH_TOKEN_KEY, accessToken);
  return accessToken;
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
    region: 'US Cloud',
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
export const API_BASE_URL = 'https://api.lancehost.space';
export const DEPLOY_API_URL = `${API_BASE_URL}/api/deploy`;
const RECENT_DEPLOYS_PREFIX = 'lance_recent_deploys_';

function emitLanceError(source, message, extra = {}) {
  try {
    window.dispatchEvent(new CustomEvent('lance:error', {
      detail: { source, message, ...extra }
    }));
  } catch {}
}

async function apiAuthedFetch(path, options = {}) {
  if (!isFirebaseLive || !auth?.currentUser) {
    throw new Error('You must be signed in to manage this node.');
  }
  const { silentError = false, ...fetchOpts } = options;
  const token = await auth.currentUser.getIdToken();
  let res;
  try {
    res = await fetch(`${API_BASE_URL}${path}`, {
      ...fetchOpts,
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${token}`,
        ...(fetchOpts.headers || {})
      }
    });
  } catch (netErr) {
    const msg = 'Could not reach api.lancehost.space. Please try again in a moment.';
    const err = new Error(msg);
    err.status = 0;
    err.isNetworkError = true;
    err.originalName = netErr?.name || '';
    if (!silentError) {
      emitLanceError('api', msg, { detail: `${fetchOpts.method || 'GET'} ${path} — ${netErr?.message || 'Network error'}` });
    }
    throw err;
  }

  const rawText = await res.text();
  let data = null;
  try {
    data = rawText ? JSON.parse(rawText) : null;
  } catch {
    data = null;
  }

  if (!res.ok) {
    const hasExplicitError = Boolean(data && (data.error || data.message));
    const msg = data?.error || data?.message || `Request failed (HTTP ${res.status}).`;
    const err = new Error(msg);
    err.status = res.status;
    err.data = data;
    err.hasExplicitError = hasExplicitError;
    if (!silentError) {
      const src = path.includes('/billing') ? 'billing' : (path.includes('/deploy') ? 'build' : 'api');
      emitLanceError(src, msg, { status: res.status, detail: `${fetchOpts.method || 'GET'} ${path}` });
    }
    throw err;
  }
  return data || {};
}

export async function getBillingStatus() {
  return apiAuthedFetch('/api/billing/status', {
    method: 'GET'
  });
}

export async function createBillingCheckout(plan) {
  const cleanPlan = String(plan || 'spark').trim().toLowerCase();
  return apiAuthedFetch('/api/billing/checkout', {
    method: 'POST',
    body: JSON.stringify({ plan: cleanPlan })
  });
}

export async function createBillingPortal() {
  return apiAuthedFetch('/api/billing/portal', {
    method: 'POST'
  });
}

function assertLiveServerId(serverId) {
  const id = String(serverId || '').trim();
  if (!id || id.startsWith('pending_') || id.startsWith('recent_')) {
    const err = new Error('This app is still provisioning. Wait a few seconds for it to finish syncing before making changes.');
    err.status = 409;
    throw err;
  }
  return id;
}

export async function sendServerPower(serverId, signal) {
  const id = assertLiveServerId(serverId);
  return apiAuthedFetch(`/api/servers/${encodeURIComponent(id)}/power`, {
    method: 'POST',
    body: JSON.stringify({ signal })
  });
}

export async function getServerEnv(serverId) {
  const id = assertLiveServerId(serverId);
  return apiAuthedFetch(`/api/servers/${encodeURIComponent(id)}/env`, {
    method: 'GET'
  });
}

export async function updateServerEnv(serverId, envVars) {
  const id = assertLiveServerId(serverId);
  return apiAuthedFetch(`/api/servers/${encodeURIComponent(id)}/env`, {
    method: 'PUT',
    body: JSON.stringify({ envVars })
  });
}

export async function deleteServer(serverId, subdomain) {
  if (String(serverId || '').startsWith('pending_') || String(serverId || '').startsWith('recent_')) {
    if (auth?.currentUser?.uid && subdomain) {
      clearRecentDeploy(auth.currentUser.uid, subdomain);
    }
    return { ok: true, localOnly: true };
  }

  let res = {};
  try {
    res = await apiAuthedFetch(`/api/servers/${encodeURIComponent(serverId)}`, {
      method: 'DELETE'
    });
  } catch (err) {
    // If backend says 404 (already removed on VPS), still clean up the Firestore doc & local cache
    if (!String(err?.message || '').includes('404')) {
      throw err;
    }
  }

  // Also ensure the Firestore doc is removed if client rules allow it (silently ignored if Admin SDK already deleted it)
  if (isFirebaseLive && db && serverId) {
    try {
      await deleteDoc(doc(db, 'servers', serverId));
    } catch {
      // Backend Admin SDK handles Firestore deletion when client delete is restricted
    }
  }

  if (auth?.currentUser?.uid && subdomain) {
    clearRecentDeploy(auth.currentUser.uid, subdomain);
  }
  return res;
}

export async function addCustomDomain(serverId, domain) {
  const id = assertLiveServerId(serverId);
  return apiAuthedFetch(`/api/servers/${encodeURIComponent(id)}/domains`, {
    method: 'POST',
    body: JSON.stringify({ domain: domain.trim().toLowerCase() })
  });
}

export async function removeCustomDomain(serverId, domain) {
  const id = assertLiveServerId(serverId);
  return apiAuthedFetch(`/api/servers/${encodeURIComponent(id)}/domains/${encodeURIComponent(domain)}`, {
    method: 'DELETE'
  });
}

export async function redeployServer(serverId) {
  const id = assertLiveServerId(serverId);
  return apiAuthedFetch(`/api/servers/${encodeURIComponent(id)}/redeploy`, {
    method: 'POST',
    silentError: true
  });
}

export async function getDeployments(serverId) {
  const id = assertLiveServerId(serverId);
  return apiAuthedFetch(`/api/servers/${encodeURIComponent(id)}/deployments`, {
    method: 'GET'
  });
}

export async function getDeployStatus(serverId) {
  const id = assertLiveServerId(serverId);
  return apiAuthedFetch(`/api/servers/${encodeURIComponent(id)}/deploy-status`, {
    method: 'GET',
    silentError: true
  });
}

export async function getServerCommits(serverId) {
  const id = assertLiveServerId(serverId);
  return apiAuthedFetch(`/api/servers/${encodeURIComponent(id)}/commits`, {
    method: 'GET'
  });
}

export async function updateAutoDeploy(serverId, enabled) {
  const id = assertLiveServerId(serverId);
  const val = Boolean(enabled);
  return apiAuthedFetch(`/api/servers/${encodeURIComponent(id)}/auto-deploy`, {
    method: 'PUT',
    body: JSON.stringify({ autoDeploy: val, enabled: val })
  });
}

export async function rollbackDeployment(serverId, commitSha) {
  const id = assertLiveServerId(serverId);
  return apiAuthedFetch(`/api/servers/${encodeURIComponent(id)}/rollback`, {
    method: 'POST',
    body: JSON.stringify({ commitSha })
  });
}

export async function fetchServerLogs(serverId) {
  const id = assertLiveServerId(serverId);
  return apiAuthedFetch(`/api/servers/${encodeURIComponent(id)}/logs`, {
    method: 'GET'
  });
}

export async function getTraces(serverId) {
  const id = assertLiveServerId(serverId);
  return apiAuthedFetch(`/api/servers/${encodeURIComponent(id)}/traces`, {
    method: 'GET'
  });
}

export async function getAnalytics(serverId) {
  const id = assertLiveServerId(serverId);
  return apiAuthedFetch(`/api/servers/${encodeURIComponent(id)}/analytics`, {
    method: 'GET'
  });
}

export async function getSpeedInsights(serverId) {
  const id = assertLiveServerId(serverId);
  return apiAuthedFetch(`/api/servers/${encodeURIComponent(id)}/speed`, {
    method: 'GET'
  });
}

export async function getResources(serverId) {
  const id = assertLiveServerId(serverId);
  return apiAuthedFetch(`/api/servers/${encodeURIComponent(id)}/resources`, {
    method: 'GET'
  });
}

export async function updateFirewall(serverId, { rateLimit, allowIps }) {
  const id = assertLiveServerId(serverId);
  return apiAuthedFetch(`/api/servers/${encodeURIComponent(id)}/firewall`, {
    method: 'PUT',
    body: JSON.stringify({ rateLimit, allowIps })
  });
}

export async function updateCdn(serverId, { compression }) {
  const id = assertLiveServerId(serverId);
  return apiAuthedFetch(`/api/servers/${encodeURIComponent(id)}/cdn`, {
    method: 'PUT',
    body: JSON.stringify({ compression: Boolean(compression) })
  });
}

function readRecentDeploys(uid) {
  if (!uid) return [];
  try {
    return JSON.parse(localStorage.getItem(RECENT_DEPLOYS_PREFIX + uid) || '[]');
  } catch {
    return [];
  }
}

function saveRecentDeploy(uid, entry) {
  if (!uid || !entry?.subdomain) return;
  const list = readRecentDeploys(uid).filter((item) => item.subdomain !== entry.subdomain);
  list.unshift(entry);
  localStorage.setItem(RECENT_DEPLOYS_PREFIX + uid, JSON.stringify(list.slice(0, 20)));
}

export function clearRecentDeploy(uid, subdomain) {
  if (!uid || !subdomain) return;
  const list = readRecentDeploys(uid).filter((item) => item.subdomain !== subdomain);
  localStorage.setItem(RECENT_DEPLOYS_PREFIX + uid, JSON.stringify(list));
}

export async function deployNode({
  sourceType = 'github',
  appType = 'node',
  containerPort = 3000,
  dockerfilePath = 'Dockerfile',
  name,
  subdomain,
  repoUrl = '',
  branch = 'main',
  mainFile = 'index.js',
  plan = 'spark',
  envVars = {},
  githubToken = '',
  zipFile = null,
  accessPassword,
  onProgress
}) {
  if (!isFirebaseLive || !auth?.currentUser) {
    throw new Error('You must be signed in to deploy a node.');
  }

  const uid = auth.currentUser.uid;
  const cleanSubdomain = subdomain.trim().toLowerCase();
  const cleanName = name.trim();
  const cleanRepo = repoUrl.trim();
  const cleanBranch = (branch || 'main').trim();
  const cleanAppType = ['static', 'node', 'vite', 'nextjs', 'dockerfile'].includes(appType) ? appType : 'node';
  const cleanMain = cleanAppType === 'static' ? 'index.html' : (mainFile || 'index.js').trim();
  const cleanPlan = (plan || 'spark').toLowerCase();
  const cleanPort = Number(containerPort) || 3000;
  const cleanDockerfilePath = (dockerfilePath || 'Dockerfile').trim();
  const token = await auth.currentUser.getIdToken();

  const dockerFields = cleanAppType === 'dockerfile'
    ? { runtime: 'dockerfile', containerPort: cleanPort, dockerfilePath: cleanDockerfilePath }
    : {};

  const bodyPayload = sourceType === 'upload'
    ? {
        sourceType: 'upload',
        appType: cleanAppType,
        ...dockerFields,
        name: cleanName,
        subdomain: cleanSubdomain,
        mainFile: cleanMain,
        plan: cleanPlan,
        envVars: envVars || {},
        accessPassword
      }
    : {
        sourceType: 'github',
        appType: cleanAppType,
        ...dockerFields,
        name: cleanName,
        subdomain: cleanSubdomain,
        repoUrl: cleanRepo,
        branch: cleanBranch,
        mainFile: cleanMain,
        plan: cleanPlan,
        envVars: envVars || {},
        ...(githubToken ? { githubToken } : {}),
        accessPassword
      };

  onProgress?.('Provisioning container...');

  let res;
  try {
    res = await fetch(DEPLOY_API_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${token}`
      },
      body: JSON.stringify(bodyPayload)
    });
  } catch {
    throw new Error('Could not reach api.lancehost.space. Check your connection or try again in a moment.');
  }

  const rawText = await res.text();
  let data = null;
  try {
    data = rawText ? JSON.parse(rawText) : null;
  } catch {
    data = null;
  }

  if (!res.ok) {
    if (res.status === 502 || res.status === 504) {
      saveRecentDeploy(uid, {
        id: 'pending_' + cleanSubdomain,
        userId: uid,
        name: cleanName,
        subdomain: cleanSubdomain,
        url: `https://${cleanSubdomain}.lancehost.space`,
        repoUrl: sourceType === 'upload' ? (zipFile?.name || 'Uploaded .zip') : cleanRepo,
        branch: cleanBranch,
        mainFile: cleanMain,
        plan: cleanPlan,
        status: 'provisioning',
        createdAtMs: Date.now(),
        localPending: true
      });
      throw new Error(
        `The deploy gateway returned HTTP ${res.status} (${res.status === 502 ? 'Bad Gateway' : 'Gateway Timeout'}). ` +
        'The backend may still be building your container or momentarily restarting—check your dashboard list or retry in a few seconds.'
      );
    }
    const msg = data?.error || data?.message || `Deployment failed (HTTP ${res.status}).`;
    const err = new Error(msg);
    err.status = res.status;
    err.data = data;
    emitLanceError(res.status === 402 ? 'billing' : 'build', msg, { status: res.status, detail: `POST /api/deploy (${cleanName || cleanSubdomain})` });
    throw err;
  }

  const serverId = data?.id || data?.serverId;
  const deployedUrl = data?.url || `https://${cleanSubdomain}.lancehost.space`;

  // Step 2 for Upload mode: upload the .zip bundle to /api/servers/:id/upload
  if (sourceType === 'upload' && zipFile) {
    if (!serverId) {
      throw new Error('Container provisioned, but backend did not return a server ID for file upload.');
    }
    onProgress?.('Uploading & extracting files...');
    const fd = new FormData();
    fd.append('file', zipFile);

    let upRes;
    try {
      upRes = await fetch(`${API_BASE_URL}/api/servers/${encodeURIComponent(serverId)}/upload`, {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${token}`
        },
        body: fd
      });
    } catch {
      throw new Error('Container was created, but uploading the .zip file failed due to a network error.');
    }

    const upText = await upRes.text();
    let upData = null;
    try {
      upData = upText ? JSON.parse(upText) : null;
    } catch {
      upData = null;
    }

    if (!upRes.ok) {
      throw new Error(upData?.error || upData?.message || `File upload failed (HTTP ${upRes.status}).`);
    }
  }

  onProgress?.('Live!');

  // Clean up any stale pending entry for this subdomain now that the live deploy succeeded
  clearRecentDeploy(uid, cleanSubdomain);

  return {
    ...(data || {}),
    id: serverId,
    subdomain: cleanSubdomain,
    url: deployedUrl
  };
}

function extractSubKey(item) {
  if (item?.subdomain) return String(item.subdomain).trim().toLowerCase();
  if (item?.url) {
    try {
      return new URL(item.url).hostname.split('.')[0].toLowerCase();
    } catch {
      return '';
    }
  }
  return '';
}

export function subscribeServers(uid, onUpdate, onError) {
  if (!uid || !isFirebaseLive || !db) {
    onUpdate([]);
    return () => {};
  }

  function mergeWithRecent(firestoreItems) {
    // 1. Deduplicate Firestore docs themselves by id and subdomain/url
    const seenIds = new Set();
    const seenSubs = new Set();
    const dedupedFirestore = [];

    for (const item of firestoreItems) {
      const sub = extractSubKey(item);
      if (item.id && seenIds.has(item.id)) continue;
      if (sub && seenSubs.has(sub)) continue;
      if (item.id) seenIds.add(item.id);
      if (sub) seenSubs.add(sub);
      dedupedFirestore.push(item);
    }

    // 2. Only keep local 502-fallback entries that are < 2 minutes old and not already in Firestore
    const now = Date.now();
    const recent = readRecentDeploys(uid);
    const stillPending = recent.filter((r) => {
      const sub = extractSubKey(r);
      const isFresh = (now - (r.createdAtMs || 0)) < 120000;
      return isFresh && !seenIds.has(r.id) && (!sub || !seenSubs.has(sub));
    });

    if (stillPending.length !== recent.length) {
      localStorage.setItem(RECENT_DEPLOYS_PREFIX + uid, JSON.stringify(stillPending));
    }

    const merged = [...dedupedFirestore, ...stillPending];
    merged.sort((a, b) => (b.createdAtMs || 0) - (a.createdAtMs || 0));
    return merged;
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
          ...raw,
          id: d.id,
          createdAtMs
        };
      });
      onUpdate(mergeWithRecent(items));
    },
    (err) => {
      // Even if Firestore rules fail temporarily, still show any recent deploys so they never vanish
      const recent = readRecentDeploys(uid);
      if (recent.length > 0) onUpdate(recent);
      if (onError) onError(err);
    }
  );
}
