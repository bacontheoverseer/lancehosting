import {
  onAuthChange,
  signOutUser,
  connectGitHubAccount,
  getStoredGitHubToken,
  deployNode,
  subscribeServers,
  sendServerPower,
  redeployServer,
  deleteServer,
  getDeployments,
  getDeployStatus,
  getServerCommits,
  updateAutoDeploy,
  rollbackDeployment,
  fetchServerLogs,
  getResources,
  updateFirewall,
  updateCdn,
  getServerEnv,
  updateServerEnv,
  addCustomDomain,
  removeCustomDomain,
  getBillingStatus,
  createBillingCheckout,
  createBillingPortal
} from './lance-backend.js';

// --- Global State ---
let currentUser = null;
let allServers = [];
let activeRoute = 'home'; // 'home' | 'apps' | 'domains' | 'billing' | 'app'
let activeAppId = null;
let activeAppTab = 'overview'; // 'overview' | 'deployments' | 'logs' | 'settings'
let activeDepSub = 'overview'; // 'overview' | 'history' | 'settings'
let activeDomainsAppId = null;

let unsubscribeServers = null;
let deployPollTimer = null;
let deployPollAppId = null;
let deployPollAttempts = 0;
let deployPollConsecutiveErrors = 0;
let deployWasInProgress = false;
let isDeployLocked = false;
let currentPipelineStage = 'Building';
let pipelineStartMs = null;
let pipelineTickTimer = null;
let activeLogSocket = null;

const DEPLOY_POLL_INTERVAL_MS = 4000;
const DEPLOY_POLL_MAX_ATTEMPTS = 150; // 10 minutes at 4s intervals
const DEPLOY_POLL_MAX_CONSECUTIVE_ERRORS = 5;
const IN_PROGRESS_STATUSES = new Set(['cloning', 'scanning', 'building', 'deploying', 'starting', 'queued']);
const SUCCESS_STATUSES = new Set(['ready', 'running', 'online']);
const FAILURE_STATUSES = new Set(['failed', 'error']);

let billingState = { plan: null, status: 'none', isAdmin: false, loaded: false };
let recentActivity = [];
let latestDeployStatus = null; // { status, commit, logs }
let latestCommitsData = null; // { branch, runningCommit, latestCommit, isUpToDate, autoDeploy, githubError }

// Logs state
let logEntries = []; // [{ ts, text, stream: 'stdout' | 'stderr' }]
let logsPaused = false;
let logsStreamMode = 'live'; // 'live' | 'build'

// Wizard state
let wizStep = 1;
let sourceMode = 'github';
let selectedAppType = 'node';
let selectedPlan = 'spark';
let githubToken = getStoredGitHubToken();
let ghRepos = [];
let selectedGhRepoFull = '';
let selectedZipFile = null;

const PLAN_SPECS = {
  free:  { label: 'Free',  price: '$0/mo',    ramMb: 256,  cpu: 0.5, diskGb: 2,  slots: 1 },
  spark: { label: 'Spark', price: '$2.50/mo', ramMb: 256,  cpu: 0.5, diskGb: 2,  slots: 1 },
  lodge: { label: 'Lodge', price: '$3.50/mo', ramMb: 512,  cpu: 1.0, diskGb: 5,  slots: 3 },
  peak:  { label: 'Peak',  price: '$6.00/mo', ramMb: 1024, cpu: 1.5, diskGb: 10, slots: 5 },
  admin: { label: 'Admin', price: 'Unlimited', ramMb: 4096, cpu: 8.0, diskGb: 50, slots: 25 }
};

const APP_TYPE_LABELS = {
  static: 'Static Site',
  node: 'Node.js',
  vite: 'Vite / React',
  nextjs: 'Next.js',
  dockerfile: 'Dockerfile'
};

// --- Utilities ---
function esc(str) {
  return String(str ?? '').replace(/[&<>"']/g, (m) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[m]));
}

function sanitizeSub(str) {
  return String(str || '').toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48);
}

function fmtRelative(ts) {
  if (!ts) return '—';
  const ms = typeof ts === 'number' ? ts : Date.parse(ts);
  if (!ms || Number.isNaN(ms)) return String(ts);
  const diff = Math.max(0, Date.now() - ms);
  const secs = Math.floor(diff / 1000);
  if (secs < 60) return `${secs}s ago`;
  const mins = Math.floor(secs / 60);
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  return `${Math.floor(hrs / 24)}d ago`;
}

function fmtClock(date = new Date()) {
  return date.toTimeString().slice(0, 8);
}

function fmtMem(mb) {
  return mb >= 1024 ? `${(mb / 1024).toFixed(mb % 1024 === 0 ? 0 : 1)} GiB` : `${mb} MiB`;
}

function fmtElapsed(ms) {
  const totalSecs = Math.max(0, Math.floor(ms / 1000));
  const mins = Math.floor(totalSecs / 60);
  const secs = totalSecs % 60;
  return mins > 0 ? `${mins}m ${secs}s` : `${secs}s`;
}

function normalizeStatus(raw) {
  const s = String(raw || '').trim().toLowerCase();
  if (['live', 'online', 'running', 'ready', 'active', 'up'].includes(s)) {
    return { kind: 'live', label: 'Live', dot: 'live', pill: 'pill-live' };
  }
  if (['cloning', 'scanning', 'building', 'deploying', 'starting', 'provisioning', 'queued'].includes(s)) {
    return { kind: 'building', label: s || 'Building', dot: 'building', pill: 'pill-building' };
  }
  if (['failed', 'error', 'stopped', 'offline', 'crashed'].includes(s)) {
    return { kind: 'error', label: s || 'Stopped', dot: 'error', pill: 'pill-error' };
  }
  return { kind: 'muted', label: s || 'Idle', dot: 'muted', pill: 'pill-muted' };
}

function getActiveApp() {
  return allServers.find((s) => s.id === activeAppId) || null;
}

function appUrl(app) {
  if (!app) return '';
  return app.url || (app.subdomain ? `https://${app.subdomain}.lancehost.space` : '');
}

function appRepoShort(app) {
  if (!app?.repoUrl) return 'Uploaded Archive';
  return app.repoUrl.replace(/^https?:\/\/(www\.)?github\.com\//i, '').replace(/\.git$/i, '');
}

function appStartCommand(app) {
  const t = String(app?.appType || app?.runtime || 'node').toLowerCase();
  if (t === 'dockerfile') return `docker run -p ${app?.containerPort || 3000}`;
  if (t === 'static') return 'nginx -g "daemon off;"';
  if (t === 'vite') return 'vite build && serve dist';
  if (t === 'nextjs') return 'npm run start';
  return `node ${app?.mainFile || 'index.js'}`;
}

function recordActivity(appName, action) {
  recentActivity.unshift({ appName, action, ts: Date.now() });
  recentActivity = recentActivity.slice(0, 12);
  renderRecentActivity();
}

// --- 3-Day Persistent Error Log (72 hours retention) ---
const ERROR_LOG_KEY = 'lance_error_log_v1';
const ERROR_TTL_MS = 3 * 24 * 60 * 60 * 1000; // 3 days

function readSavedErrors() {
  try {
    const raw = JSON.parse(localStorage.getItem(ERROR_LOG_KEY) || '[]');
    if (!Array.isArray(raw)) return [];
    const cutoff = Date.now() - ERROR_TTL_MS;
    const valid = raw.filter((e) => e && typeof e.ts === 'number' && e.ts >= cutoff);
    if (valid.length !== raw.length) {
      localStorage.setItem(ERROR_LOG_KEY, JSON.stringify(valid));
    }
    return valid;
  } catch {
    return [];
  }
}

function fmtExpiresIn(ts) {
  const rem = Math.max(0, (ts + ERROR_TTL_MS) - Date.now());
  const hrs = Math.floor(rem / 3600000);
  const days = Math.floor(hrs / 24);
  if (days > 0) return `expires in ${days}d ${hrs % 24}h`;
  return `expires in ${hrs}h`;
}

function saveErrorRecord({ source = 'runtime', message = '', detail = '', status = null, appName = '' }) {
  const cleanMsg = String(message || '').trim();
  if (!cleanMsg) return;
  const list = readSavedErrors();
  const now = Date.now();
  const activeApp = getActiveApp();
  const resolvedApp = appName || (activeApp ? (activeApp.name || activeApp.subdomain) : '');

  // Deduplicate identical error within 3 seconds
  if (list.length && list[0].message === cleanMsg && list[0].detail === String(detail || '') && (now - list[0].ts) < 3000) {
    return;
  }

  list.unshift({
    id: 'err_' + now.toString(36) + '_' + Math.random().toString(36).slice(2, 6),
    ts: now,
    source: String(source || 'runtime').toLowerCase(),
    appName: resolvedApp,
    status: status || null,
    message: cleanMsg,
    detail: String(detail || '')
  });

  try {
    localStorage.setItem(ERROR_LOG_KEY, JSON.stringify(list.slice(0, 500)));
  } catch {}

  renderErrorBadgesAndViews();
}

function renderErrorBadgesAndViews() {
  const list = readSavedErrors();
  const badge = document.getElementById('navErrCount');
  if (badge) {
    badge.textContent = String(list.length);
    badge.classList.toggle('visible', list.length > 0);
  }

  const quick = document.getElementById('homeErrorsQuickList');
  if (quick) {
    if (!list.length) {
      quick.innerHTML = `<div class="empty-box" style="padding: 20px 16px;">No errors recorded in the last 3 days.</div>`;
    } else {
      quick.innerHTML = `<div class="activity-list">${list.slice(0, 4).map((e) => `
        <div class="activity-row" style="cursor: pointer;" data-jump-errors>
          <div class="activity-main" style="color: var(--status-err-text);">
            <strong>${esc(e.source.toUpperCase())}</strong> · ${esc(e.message)}
          </div>
          <span class="activity-time">${esc(fmtRelative(e.ts))}</span>
        </div>
      `).join('')}</div>`;
      quick.querySelectorAll('[data-jump-errors]').forEach((r) => r.addEventListener('click', () => navigate('errors')));
    }
  }

  if (activeRoute === 'errors') renderErrorsView();
}

function renderErrorsView() {
  const panel = document.getElementById('errorsListPanel');
  if (!panel) return;
  const q = (document.getElementById('errorsSearchInput')?.value || '').trim().toLowerCase();
  const src = document.getElementById('errorsSourceFilter')?.value || 'all';

  const list = readSavedErrors().filter((e) => {
    if (src !== 'all' && e.source !== src) return false;
    if (q) {
      const hay = `${e.message} ${e.detail} ${e.appName} ${e.status || ''} ${e.source}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  if (!list.length) {
    panel.innerHTML = `<div class="empty-box">${q || src !== 'all' ? 'No errors match your filter.' : 'No errors recorded in the last 3 days.'}</div>`;
    return;
  }

  panel.innerHTML = list.map((e) => `
    <div class="error-log-row">
      <div class="error-log-top">
        <div class="error-log-badges">
          <span class="pill pill-error">${esc(e.source)}</span>
          ${e.status ? `<span class="pill pill-muted">HTTP ${esc(e.status)}</span>` : ''}
          ${e.appName ? `<span class="pill pill-muted">${esc(e.appName)}</span>` : ''}
        </div>
        <span class="mono" style="font-size: 11.5px; color: var(--text-muted);" title="${esc(new Date(e.ts).toLocaleString())}">
          ${esc(new Date(e.ts).toLocaleString())} · ${esc(fmtExpiresIn(e.ts))}
        </span>
      </div>
      <div class="error-log-msg">${esc(e.message)}</div>
      ${e.detail ? `<div class="error-log-detail">${esc(e.detail)}</div>` : ''}
    </div>
  `).join('');
}

window.addEventListener('lance:error', (evt) => {
  const d = evt.detail || {};
  saveErrorRecord({ source: d.source || 'api', message: d.message, detail: d.detail, status: d.status });
});
window.addEventListener('error', (evt) => {
  saveErrorRecord({
    source: 'runtime',
    message: evt.message || 'Uncaught JavaScript error',
    detail: evt.filename ? `${evt.filename}:${evt.lineno}:${evt.colno}` : ''
  });
});
window.addEventListener('unhandledrejection', (evt) => {
  const r = evt.reason;
  saveErrorRecord({
    source: 'runtime',
    message: r?.message || String(r || 'Unhandled promise rejection'),
    status: r?.status || null
  });
});

document.getElementById('errorsSearchInput').addEventListener('input', renderErrorsView);
document.getElementById('errorsSourceFilter').addEventListener('change', renderErrorsView);
document.getElementById('clearErrorsBtn').addEventListener('click', () => {
  localStorage.removeItem(ERROR_LOG_KEY);
  renderErrorBadgesAndViews();
  showToast('Cleared saved error log.', 'ok');
});
document.getElementById('exportErrorsBtn').addEventListener('click', () => {
  const data = JSON.stringify(readSavedErrors(), null, 2);
  const blob = new Blob([data], { type: 'application/json;charset=utf-8' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `lance-errors-${new Date().toISOString().slice(0, 10)}.json`;
  a.click();
  URL.revokeObjectURL(a.href);
  showToast('Exported 3-day error log.', 'ok');
});

// --- Toast System ---
function showToast(message, variant = 'ok') {
  if (variant === 'err') {
    saveErrorRecord({ source: 'api', message });
  }
  const stack = document.getElementById('toastStack');
  const el = document.createElement('div');
  el.className = `toast ${variant}`;
  el.innerHTML = `<span>${esc(message)}</span><button type="button" class="toast-close" aria-label="Dismiss">&times;</button>`;
  const close = () => el.remove();
  el.querySelector('.toast-close').addEventListener('click', close);
  stack.appendChild(el);
  setTimeout(close, 4500);
}

// --- Dropdowns & Sidebar Drawer ---
function closeAllDropdowns() {
  document.querySelectorAll('.dropdown-menu.open').forEach((m) => m.classList.remove('open'));
}

document.addEventListener('click', (e) => {
  if (!e.target.closest('.dropdown-wrap, .avatar-menu-wrap')) {
    closeAllDropdowns();
  }
});

document.getElementById('userAvatarBtn').addEventListener('click', (e) => {
  e.stopPropagation();
  const menu = document.getElementById('userDropdown');
  const wasOpen = menu.classList.contains('open');
  closeAllDropdowns();
  if (!wasOpen) menu.classList.add('open');
});

document.getElementById('topAppSwitcherBtn').addEventListener('click', (e) => {
  e.stopPropagation();
  const menu = document.getElementById('topAppDropdown');
  const wasOpen = menu.classList.contains('open');
  closeAllDropdowns();
  if (!wasOpen) menu.classList.add('open');
});

document.getElementById('workspaceSwitcherBtn').addEventListener('click', () => navigate('home'));
document.getElementById('topPlanChip').addEventListener('click', () => navigate('billing'));

const ctxSidebar = document.getElementById('ctxSidebar');
const sidebarBackdrop = document.getElementById('sidebarBackdrop');
const mobileDrawerBtn = document.getElementById('mobileDrawerBtn');

function closeMobileDrawer() {
  ctxSidebar.classList.remove('mobile-open');
  sidebarBackdrop.classList.remove('open');
}

mobileDrawerBtn.addEventListener('click', () => {
  ctxSidebar.classList.toggle('mobile-open');
  sidebarBackdrop.classList.toggle('open');
});
sidebarBackdrop.addEventListener('click', closeMobileDrawer);

function setDeployButtonsLocked(locked, stageLabel = 'Building') {
  isDeployLocked = Boolean(locked);
  const mainBtn = document.getElementById('depDeployLatestBtn');
  const diffBtn = document.getElementById('depDiffDeployBtn');
  const capStage = stageLabel ? stageLabel.charAt(0).toUpperCase() + stageLabel.slice(1) : 'Building';

  if (isDeployLocked) {
    if (mainBtn) {
      mainBtn.disabled = true;
      mainBtn.textContent = `${capStage}...`;
    }
    if (diffBtn) {
      diffBtn.disabled = true;
      diffBtn.textContent = `${capStage}...`;
    }
  } else {
    const latestShort = latestCommitsData?.isUpToDate === false && latestCommitsData?.latestCommit?.sha
      ? String(latestCommitsData.latestCommit.sha).slice(0, 7)
      : '';
    if (mainBtn) {
      mainBtn.disabled = false;
      mainBtn.textContent = latestShort ? `Deploy latest (${latestShort})` : 'Deploy latest';
    }
    if (diffBtn) {
      diffBtn.disabled = false;
      diffBtn.textContent = 'Deploy latest';
    }
  }
}

// --- Live Streams Cleanup ---
function stopLiveStreams() {
  if (deployPollTimer) {
    clearTimeout(deployPollTimer);
    deployPollTimer = null;
  }
  if (pipelineTickTimer) {
    clearInterval(pipelineTickTimer);
    pipelineTickTimer = null;
  }
  deployPollAppId = null;
  deployPollAttempts = 0;
  deployPollConsecutiveErrors = 0;
  deployWasInProgress = false;
  pipelineStartMs = null;
  setDeployButtonsLocked(false);
  if (activeLogSocket) {
    try { activeLogSocket.close(); } catch {}
    activeLogSocket = null;
  }
}

window.addEventListener('beforeunload', stopLiveStreams);

// --- Navigation & Hash Routing ---
function updateSidebarVisibility() {
  const showAppSidebar = activeRoute === 'app' && Boolean(activeAppId);
  const showDomainsSidebar = activeRoute === 'domains';
  const visible = showAppSidebar || showDomainsSidebar;

  ctxSidebar.classList.toggle('visible', visible);
  mobileDrawerBtn.classList.toggle('can-show', visible);
  document.getElementById('ctxAppNavWrap').style.display = showAppSidebar ? 'block' : 'none';
  document.getElementById('ctxDomainsNavWrap').style.display = showDomainsSidebar ? 'block' : 'none';
  document.getElementById('topAppCrumb').classList.toggle('visible', showAppSidebar);

  if (!visible) closeMobileDrawer();
}

function navigate(route, opts = {}) {
  closeAllDropdowns();
  closeMobileDrawer();

  if (route !== 'app') {
    stopLiveStreams();
    activeRoute = route;
    activeAppId = null;
  } else {
    const nextId = opts.appId || activeAppId || allServers[0]?.id;
    if (!nextId) return navigate('apps');
    const switchingApp = activeAppId !== nextId;
    if (switchingApp) {
      stopLiveStreams();
      latestDeployStatus = null;
      latestCommitsData = null;
      logEntries = [];
    }
    activeRoute = 'app';
    activeAppId = nextId;
    activeAppTab = opts.tab || 'overview';
    if (opts.depSub) activeDepSub = opts.depSub;
  }

  // Tier 2 active highlight
  const t2Active = activeRoute === 'app' ? 'apps' : activeRoute;
  document.querySelectorAll('.t2-tab').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.t2 === t2Active);
  });

  // View sections
  document.querySelectorAll('.view-section').forEach((sec) => sec.classList.remove('active'));
  if (activeRoute === 'home') {
    document.getElementById('view-home').classList.add('active');
    renderHomeView();
  } else if (activeRoute === 'apps') {
    document.getElementById('view-apps').classList.add('active');
    renderAppsListView();
  } else if (activeRoute === 'domains') {
    document.getElementById('view-domains').classList.add('active');
    renderDomainsView();
  } else if (activeRoute === 'billing') {
    document.getElementById('view-billing').classList.add('active');
    renderBillingView();
  } else if (activeRoute === 'errors') {
    document.getElementById('view-errors').classList.add('active');
    renderErrorsView();
  } else if (activeRoute === 'app') {
    document.getElementById(`view-app-${activeAppTab}`).classList.add('active');
    renderAppChrome();
    loadActiveAppTab();
  }

  updateSidebarVisibility();

  // Sync hash cleanly
  const targetHash = activeRoute === 'app'
    ? `#/apps/${encodeURIComponent(activeAppId)}/${activeAppTab}`
    : `#/${activeRoute}`;
  if (!opts.skipHash && window.location.hash !== targetHash) {
    history.pushState(null, '', targetHash);
  }
}

function handleHashRoute() {
  const h = window.location.hash || '#/home';
  const appMatch = h.match(/^#\/(?:apps|project)\/([^/?]+)(?:\/([^/?]+))?/);
  if (appMatch) {
    const id = decodeURIComponent(appMatch[1]);
    const tab = ['overview', 'deployments', 'logs', 'settings'].includes(appMatch[2]) ? appMatch[2] : 'overview';
    if (allServers.some((s) => s.id === id)) {
      navigate('app', { appId: id, tab, skipHash: true });
      return;
    }
  }
  if (h.startsWith('#/apps')) return navigate('apps', { skipHash: true });
  if (h.startsWith('#/domains')) return navigate('domains', { skipHash: true });
  if (h.startsWith('#/billing')) return navigate('billing', { skipHash: true });
  if (h.startsWith('#/errors')) return navigate('errors', { skipHash: true });
  navigate('home', { skipHash: true });
}

window.addEventListener('hashchange', handleHashRoute);

document.querySelectorAll('.t2-tab').forEach((btn) => {
  btn.addEventListener('click', () => navigate(btn.dataset.t2));
});
document.querySelectorAll('[data-nav]').forEach((btn) => {
  btn.addEventListener('click', () => navigate(btn.dataset.nav));
});
document.getElementById('homeAllAppsBtn').addEventListener('click', () => navigate('apps'));

document.querySelectorAll('[data-app-tab]').forEach((btn) => {
  btn.addEventListener('click', () => {
    if (!activeAppId) return;
    navigate('app', { appId: activeAppId, tab: btn.dataset.appTab });
  });
});
document.querySelectorAll('[data-app-tab-jump]').forEach((btn) => {
  btn.addEventListener('click', () => {
    if (!activeAppId) return;
    navigate('app', { appId: activeAppId, tab: btn.dataset.appTabJump });
  });
});
document.querySelectorAll('[data-dep-sub]').forEach((btn) => {
  btn.addEventListener('click', () => {
    activeDepSub = btn.dataset.depSub;
    if (activeAppTab !== 'deployments') {
      navigate('app', { appId: activeAppId, tab: 'deployments', depSub: activeDepSub });
    } else {
      renderDeploymentsSubTab();
    }
  });
});

// --- Billing & Plan Usage ---
function currentPlanSpec() {
  if (billingState.isAdmin) return PLAN_SPECS.admin;
  const p = String(billingState.plan || '').toLowerCase();
  if (PLAN_SPECS[p] && ['active', 'trialing', 'paid'].includes(String(billingState.status || '').toLowerCase())) {
    return PLAN_SPECS[p];
  }
  return PLAN_SPECS.free;
}

function renderPlanUsage() {
  const spec = currentPlanSpec();
  const usedSlots = allServers.length;
  const usedMemMb = allServers.reduce((acc, s) => {
    const p = PLAN_SPECS[String(s.plan || 'spark').toLowerCase()] || PLAN_SPECS.spark;
    return acc + p.ramMb;
  }, 0);
  const usedCpu = allServers.reduce((acc, s) => {
    const p = PLAN_SPECS[String(s.plan || 'spark').toLowerCase()] || PLAN_SPECS.spark;
    return acc + p.cpu;
  }, 0);
  const usedDiskGb = allServers.reduce((acc, s) => {
    const p = PLAN_SPECS[String(s.plan || 'spark').toLowerCase()] || PLAN_SPECS.spark;
    return acc + p.diskGb;
  }, 0);

  const setBar = (pctEl, valEl, barEl, used, max, valText) => {
    const pct = max > 0 ? Math.min(100, Math.round((used / max) * 100)) : 0;
    document.getElementById(pctEl).textContent = `${pct}%`;
    document.getElementById(valEl).textContent = valText;
    const bar = document.getElementById(barEl);
    bar.style.width = `${pct}%`;
    bar.classList.toggle('full', pct >= 100);
  };

  setBar('useMemPct', 'useMemVal', 'useMemBar', usedMemMb, spec.ramMb, `${fmtMem(usedMemMb)} / ${fmtMem(spec.ramMb)}`);
  setBar('useCpuPct', 'useCpuVal', 'useCpuBar', usedCpu, spec.cpu, `${usedCpu.toFixed(1)} / ${spec.cpu.toFixed(1)} vCPU`);
  setBar('useDiskPct', 'useDiskVal', 'useDiskBar', usedDiskGb, spec.diskGb, `${usedDiskGb} / ${spec.diskGb} GiB`);
  setBar('useSlotsPct', 'useSlotsVal', 'useSlotsBar', usedSlots, spec.slots, `${usedSlots} / ${spec.slots}`);
}

function renderBillingChrome() {
  const chip = document.getElementById('topPlanChip');
  const quickName = document.getElementById('quickPlanName');
  const quickPill = document.getElementById('quickPlanPill');
  const betaBox = document.getElementById('betaGateBox');

  if (billingState.isAdmin) {
    chip.textContent = 'Admin';
    quickName.textContent = 'Admin (Unlimited)';
    quickPill.textContent = 'Admin Bypass';
    quickPill.className = 'pill pill-live';
    if (betaBox) betaBox.style.display = 'none';
  } else {
    const p = String(billingState.plan || '').toLowerCase();
    const st = String(billingState.status || 'none').toLowerCase();
    const active = Boolean(PLAN_SPECS[p] && ['active', 'trialing', 'paid'].includes(st));
    const label = active ? PLAN_SPECS[p].label : 'Free';

    chip.textContent = label;
    quickName.textContent = active ? `${label} Plan` : 'Free Plan';
    quickPill.textContent = active ? 'Active' : (st === 'canceled' ? 'Canceled' : 'Inactive');
    quickPill.className = active ? 'pill pill-live' : (st === 'canceled' ? 'pill pill-error' : 'pill pill-muted');
    if (betaBox) betaBox.style.display = 'flex';
  }

  renderPlanUsage();
  if (activeRoute === 'billing') renderBillingView();
}

function renderBillingView() {
  const nameEl = document.getElementById('billCurPlanName');
  const pillEl = document.getElementById('billCurStatusPill');
  const descEl = document.getElementById('billCurPlanDesc');
  const portalBtn = document.getElementById('manageSubPortalBtn');

  const p = String(billingState.plan || '').toLowerCase();
  const st = String(billingState.status || 'none').toLowerCase();
  const isActive = Boolean(PLAN_SPECS[p] && ['active', 'trialing', 'paid'].includes(st));

  if (billingState.isAdmin) {
    nameEl.textContent = 'Admin (Unlimited)';
    pillEl.textContent = 'Admin Bypass';
    pillEl.className = 'pill pill-live';
    descEl.textContent = 'Full unlimited access enabled. No billing limits or deployment blocks apply.';
    portalBtn.style.display = 'none';
  } else if (isActive) {
    const spec = PLAN_SPECS[p];
    nameEl.textContent = `${spec.label} (${spec.price})`;
    pillEl.textContent = 'Active';
    pillEl.className = 'pill pill-live';
    descEl.textContent = `${fmtMem(spec.ramMb)} RAM · ${spec.cpu} vCPU · ${spec.diskGb} GiB NVMe · Up to ${spec.slots} apps.`;
    portalBtn.style.display = 'inline-flex';
  } else {
    nameEl.textContent = st === 'canceled' ? `${PLAN_SPECS[p]?.label || 'Previous'} Plan` : 'No active plan';
    pillEl.textContent = st === 'canceled' ? 'Canceled' : 'Inactive';
    pillEl.className = st === 'canceled' ? 'pill pill-error' : 'pill pill-muted';
    descEl.textContent = 'Choose a plan below to activate always-on container deployments.';
    portalBtn.style.display = 'none';
  }

  document.querySelectorAll('[data-bill-card]').forEach((card) => {
    const planKey = card.dataset.billCard;
    const isCur = !billingState.isAdmin && isActive && p === planKey;
    card.classList.toggle('current', isCur);
    const curPill = card.querySelector('.bp-cur-pill');
    if (curPill) curPill.style.display = isCur ? 'inline-flex' : 'none';

    const btn = card.querySelector('[data-checkout-plan]');
    if (btn) {
      btn.disabled = isCur;
      btn.textContent = isCur ? 'Current plan' : `Upgrade to ${PLAN_SPECS[planKey].label}`;
    }
  });
}

async function loadBillingStatus() {
  try {
    const data = await getBillingStatus();
    billingState = {
      plan: data?.plan || null,
      status: data?.status || 'none',
      isAdmin: Boolean(data?.isAdmin),
      loaded: true
    };
  } catch {
    billingState = { plan: null, status: 'none', isAdmin: false, loaded: true };
  }
  renderBillingChrome();
}

async function triggerBillingCheckout(plan, btn) {
  const cleanPlan = String(plan || 'spark').toLowerCase();
  const orig = btn ? btn.textContent : '';
  if (btn) {
    btn.disabled = true;
    btn.textContent = 'Redirecting...';
  }
  try {
    const res = await createBillingCheckout(cleanPlan);
    if (!res?.url) throw new Error('No checkout URL returned by server.');
    showToast(`Redirecting to checkout for ${PLAN_SPECS[cleanPlan]?.label || cleanPlan}...`, 'ok');
    window.location.href = res.url;
  } catch (err) {
    showToast(err.message || 'Could not start checkout.', 'err');
    if (btn) {
      btn.disabled = false;
      btn.textContent = orig;
    }
  }
}

document.querySelectorAll('[data-checkout-plan]').forEach((btn) => {
  btn.addEventListener('click', () => triggerBillingCheckout(btn.dataset.checkoutPlan, btn));
});

document.getElementById('manageSubPortalBtn').addEventListener('click', async (e) => {
  const btn = e.currentTarget;
  const orig = btn.textContent;
  btn.disabled = true;
  btn.textContent = 'Opening portal...';
  try {
    const res = await createBillingPortal();
    if (!res?.url) throw new Error('No billing portal URL returned.');
    showToast('Redirecting to Stripe Customer Portal...', 'ok');
    window.location.href = res.url;
  } catch (err) {
    if (err?.status === 404) {
      showToast('Billing portal is not enabled on the API server yet — manage or upgrade your plan below.', 'err');
    } else {
      showToast(err.message || 'Could not open billing portal.', 'err');
    }
    btn.disabled = false;
    btn.textContent = orig;
  }
});

// Check URL ?billing=success | ?billing=canceled
function checkBillingQueryBanner() {
  const params = new URLSearchParams(window.location.search);
  const b = params.get('billing');
  const banner = document.getElementById('billingBanner');
  const text = document.getElementById('billingBannerText');
  if (b === 'success') {
    banner.className = 'billing-banner visible';
    text.textContent = 'Subscription activated. Your plan limits have been updated.';
    showToast('Subscription activated. Your plan limits have been updated.', 'ok');
    navigate('billing');
  } else if (b === 'canceled') {
    banner.className = 'billing-banner neutral visible';
    text.textContent = 'Checkout was canceled. Your current plan remains unchanged.';
    showToast('Checkout was canceled.', 'ok');
    navigate('billing');
  }
}
document.getElementById('closeBillingBanner').addEventListener('click', () => {
  document.getElementById('billingBanner').classList.remove('visible');
});

// --- VIEW A: HOME & APPS LIST ---
function renderAppsRowsHTML(list, emptyLabel) {
  if (!list.length) {
    return `
      <div class="empty-box">
        <strong>${esc(emptyLabel || 'No apps deployed yet')}</strong>
        <span>Deploy a GitHub repository, static site, or Dockerfile in seconds.</span>
        <button type="button" class="btn btn-primary btn-sm" data-open-create style="margin-top: 4px;">Create your first app</button>
      </div>
    `;
  }
  return `<div class="apps-list">${list.map((app) => {
    const st = normalizeStatus(app.status);
    const url = appUrl(app);
    const rt = APP_TYPE_LABELS[String(app.appType || 'node').toLowerCase()] || 'Node.js';
    const menuId = `rowPower_${esc(app.id)}`;
    return `
      <div class="app-row" data-open-app="${esc(app.id)}">
        <div class="app-row-left">
          <span class="status-dot ${st.dot}"></span>
          <div class="app-row-info">
            <div class="app-row-title-line">
              <span class="app-row-name">${esc(app.name || app.subdomain || 'Untitled')}</span>
              <span class="pill pill-muted">${esc(rt)}</span>
              <span class="pill ${st.pill}">${esc(st.label)}</span>
            </div>
            <div class="app-row-meta">
              <span class="mono">${esc(appRepoShort(app))}</span>
              <span>·</span>
              <span class="mono">${esc(app.branch || 'main')}</span>
              ${url ? `<span>·</span><a class="app-row-url" href="${esc(url)}" target="_blank" rel="noopener">${esc(url.replace(/^https?:\/\//, ''))}</a>` : ''}
            </div>
          </div>
        </div>
        <div class="app-row-actions">
          ${url ? `<a href="${esc(url)}" target="_blank" rel="noopener" class="btn btn-sm">Visit &#8599;</a>` : ''}
          <div class="dropdown-wrap">
            <button type="button" class="btn btn-sm" data-row-power-btn="${menuId}">Power &#9662;</button>
            <div class="dropdown-menu" id="${menuId}">
              <button type="button" class="dropdown-item" data-row-signal="start" data-row-id="${esc(app.id)}">Start</button>
              <button type="button" class="dropdown-item" data-row-signal="restart" data-row-id="${esc(app.id)}">Restart</button>
              <button type="button" class="dropdown-item danger" data-row-signal="stop" data-row-id="${esc(app.id)}">Stop</button>
            </div>
          </div>
        </div>
      </div>
    `;
  }).join('')}</div>`;
}

function bindAppsRows(container) {
  container.querySelectorAll('[data-open-create]').forEach((b) => b.addEventListener('click', () => openDeployModal()));
  container.querySelectorAll('[data-open-app]').forEach((row) => {
    row.addEventListener('click', (e) => {
      if (e.target.closest('a, button, .dropdown-wrap')) return;
      navigate('app', { appId: row.dataset.openApp, tab: 'overview' });
    });
  });
  container.querySelectorAll('[data-row-power-btn]').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const menu = document.getElementById(btn.dataset.rowPowerBtn);
      const wasOpen = menu.classList.contains('open');
      closeAllDropdowns();
      if (!wasOpen) menu.classList.add('open');
    });
  });
  container.querySelectorAll('[data-row-signal]').forEach((btn) => {
    btn.addEventListener('click', async (e) => {
      e.stopPropagation();
      closeAllDropdowns();
      await runPowerSignal(btn.dataset.rowId, btn.dataset.rowSignal);
    });
  });
}

function renderRecentActivity() {
  const el = document.getElementById('recentActivityList');
  if (!recentActivity.length) {
    el.innerHTML = `<div class="empty-box" style="padding: 24px 16px;">Starting, stopping and deploying your apps shows up here.</div>`;
    return;
  }
  el.innerHTML = `<div class="activity-list">${recentActivity.map((item) => `
    <div class="activity-row">
      <div class="activity-main"><strong>${esc(item.appName)}</strong> · ${esc(item.action)}</div>
      <span class="activity-time">${esc(fmtRelative(item.ts))}</span>
    </div>
  `).join('')}</div>`;
}

function renderHomeView() {
  const name = currentUser?.displayName || 'there';
  document.getElementById('homeGreetingTitle').textContent = `Hey ${name}, let's get going`;
  document.getElementById('homeGreetingSub').textContent = `Personal · ${allServers.length} ${allServers.length === 1 ? 'app' : 'apps'}`;

  renderPlanUsage();
  const panel = document.getElementById('homeAppsPanel');
  panel.innerHTML = renderAppsRowsHTML(allServers, 'No apps deployed yet');
  bindAppsRows(panel);
  renderRecentActivity();
}

function renderAppsListView() {
  const q = (document.getElementById('appsFilterInput').value || '').trim().toLowerCase();
  const filtered = allServers.filter((s) => !q || `${s.name} ${s.subdomain} ${s.repoUrl}`.toLowerCase().includes(q));
  const panel = document.getElementById('allAppsPanel');
  panel.innerHTML = renderAppsRowsHTML(filtered, q ? `No apps matching "${q}"` : 'No apps deployed yet');
  bindAppsRows(panel);
}
document.getElementById('appsFilterInput').addEventListener('input', renderAppsListView);

// --- Power Action Helper ---
async function runPowerSignal(serverId, signal) {
  const app = allServers.find((s) => s.id === serverId);
  const label = app?.name || app?.subdomain || 'App';
  try {
    await sendServerPower(serverId, signal);
    showToast(`Sent "${signal}" signal to ${label}.`, 'ok');
    recordActivity(label, `Power ${signal}`);
  } catch (err) {
    showToast(err.message || `Failed to ${signal} ${label}.`, 'err');
  }
}

document.querySelectorAll('[data-power-toggle]').forEach((btn) => {
  btn.addEventListener('click', (e) => {
    e.stopPropagation();
    const menu = document.getElementById(btn.dataset.powerToggle);
    const wasOpen = menu.classList.contains('open');
    closeAllDropdowns();
    if (!wasOpen) menu.classList.add('open');
  });
});

document.querySelectorAll('[data-power-signal]').forEach((btn) => {
  btn.addEventListener('click', async () => {
    closeAllDropdowns();
    if (!activeAppId) return;
    await runPowerSignal(activeAppId, btn.dataset.powerSignal);
  });
});

// --- DOMAINS VIEW (/domains) ---
function renderDomainsView() {
  const nav = document.getElementById('ctxDomainsAppList');
  if (!allServers.length) {
    nav.innerHTML = `<div style="padding: 8px; font-size: 12.5px; color: var(--text-muted);">No apps yet</div>`;
    document.getElementById('domainsListRows').innerHTML = `<div class="empty-box">Deploy an app first to configure custom domains.</div>`;
    return;
  }
  if (!activeDomainsAppId || !allServers.some((s) => s.id === activeDomainsAppId)) {
    activeDomainsAppId = allServers[0].id;
  }
  nav.innerHTML = allServers.map((s) => `
    <button type="button" class="ctx-item ${s.id === activeDomainsAppId ? 'active' : ''}" data-dom-app="${esc(s.id)}">
      <span class="status-dot ${normalizeStatus(s.status).dot}"></span>
      <span style="overflow: hidden; text-overflow: ellipsis; white-space: nowrap;">${esc(s.name || s.subdomain)}</span>
    </button>
  `).join('');
  nav.querySelectorAll('[data-dom-app]').forEach((b) => {
    b.addEventListener('click', () => {
      activeDomainsAppId = b.dataset.domApp;
      renderDomainsView();
    });
  });

  const app = allServers.find((s) => s.id === activeDomainsAppId);
  if (!app) return;
  document.getElementById('domainsSubTitle').textContent = `Custom domains and DNS routing for ${app.name || app.subdomain}.`;
  const primary = appUrl(app);
  const customs = Array.isArray(app.domains) ? app.domains : (Array.isArray(app.customDomains) ? app.customDomains : []);

  const listEl = document.getElementById('domainsListRows');
  listEl.innerHTML = `
    <div class="domain-row">
      <div>
        <a href="${esc(primary)}" target="_blank" rel="noopener" class="mono" style="font-size: 13px; font-weight: 500;">${esc(primary)}</a>
        <span style="font-size: 12px; color: var(--text-muted); margin-left: 8px;">Primary</span>
      </div>
      <span class="pill pill-live">Default</span>
    </div>
    ${customs.map((d) => `
      <div class="domain-row">
        <span class="mono" style="font-size: 13px;">${esc(d)}</span>
        <button type="button" class="btn btn-danger btn-sm" data-rm-dom="${esc(d)}">Remove</button>
      </div>
    `).join('')}
  `;

  listEl.querySelectorAll('[data-rm-dom]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      btn.disabled = true;
      try {
        await removeCustomDomain(app.id, btn.dataset.rmDom);
        showToast(`Removed domain ${btn.dataset.rmDom}.`, 'ok');
        recordActivity(app.name || app.subdomain, `Removed domain ${btn.dataset.rmDom}`);
      } catch (err) {
        showToast(err.message || 'Could not remove domain.', 'err');
        btn.disabled = false;
      }
    });
  });
}

document.getElementById('addDomainBtn').addEventListener('click', async (e) => {
  const app = allServers.find((s) => s.id === activeDomainsAppId);
  const inp = document.getElementById('newDomainInput');
  const domain = inp.value.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '');
  if (!app || !domain) return;
  const btn = e.currentTarget;
  btn.disabled = true;
  btn.textContent = 'Adding...';
  try {
    await addCustomDomain(app.id, domain);
    inp.value = '';
    showToast(`Added ${domain}. Point A record to 162.35.58.55.`, 'ok');
    recordActivity(app.name || app.subdomain, `Added domain ${domain}`);
  } catch (err) {
    showToast(err.message || 'Could not add domain.', 'err');
  } finally {
    btn.disabled = false;
    btn.textContent = 'Add domain';
  }
});

// --- APP CONTEXT CHROME & LIVE DEPLOY-STATUS POLLING ---
function renderAppChrome() {
  const app = getActiveApp();
  if (!app) return;
  const name = app.name || app.subdomain || 'App';
  document.getElementById('topAppNameLabel').textContent = name;
  document.getElementById('ctxAppTitle').textContent = name;

  // Populate top App switcher dropdown
  const dd = document.getElementById('topAppDropdown');
  dd.innerHTML = allServers.map((s) => `
    <button type="button" class="dropdown-item" data-switch-app="${esc(s.id)}">
      <span class="status-dot ${normalizeStatus(s.status).dot}"></span>
      <span style="overflow: hidden; text-overflow: ellipsis; white-space: nowrap;">${esc(s.name || s.subdomain)}</span>
    </button>
  `).join('');
  dd.querySelectorAll('[data-switch-app]').forEach((b) => {
    b.addEventListener('click', () => navigate('app', { appId: b.dataset.switchApp, tab: activeAppTab }));
  });

  // Sidebar active states
  document.querySelectorAll('[data-app-tab]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.appTab === activeAppTab);
  });
  document.getElementById('depSubtree').classList.toggle('open', activeAppTab === 'deployments');
  document.querySelectorAll('[data-dep-sub]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.depSub === activeDepSub);
  });
}

function renderPipelineBanner(status) {
  const st = String(status || '').toLowerCase();
  const isBuilding = IN_PROGRESS_STATUSES.has(st);

  if (isBuilding) {
    currentPipelineStage = st.charAt(0).toUpperCase() + st.slice(1);
  }

  const steps = ['cloning', 'building', 'deploying', 'ready'];
  const idxMap = { queued: 0, cloning: 0, scanning: 0, building: 1, deploying: 2, starting: 2, ready: 3, running: 3, online: 3 };
  const curIdx = idxMap[st] ?? -1;

  const html = steps.map((step, idx) => {
    const done = curIdx > idx;
    const active = curIdx === idx && isBuilding;
    const cls = active ? 'active' : (done ? 'done' : '');
    const icon = active ? `<span class="spinner-sm"></span>` : (done ? `<span>&#10003;</span>` : '');
    const label = step.charAt(0).toUpperCase() + step.slice(1);
    return `${idx > 0 ? '<span class="pipe-arrow">&rarr;</span>' : ''}<span class="pipe-step ${cls}">${icon}${label}</span>`;
  }).join('');

  ['ov', 'dep'].forEach((prefix) => {
    const banner = document.getElementById(`${prefix}PipelineBanner`);
    const stepsEl = document.getElementById(`${prefix}PipelineSteps`);
    if (banner && stepsEl) {
      banner.classList.toggle('visible', isBuilding);
      stepsEl.innerHTML = html;
    }
  });

  const updateElapsedText = () => {
    if (!pipelineStartMs) return;
    const txt = `${currentPipelineStage}... ${fmtElapsed(Date.now() - pipelineStartMs)}`;
    ['ovPipelineElapsed', 'depPipelineElapsed'].forEach((id) => {
      const el = document.getElementById(id);
      if (el) el.textContent = txt;
    });
  };

  if (isBuilding) {
    if (!pipelineStartMs) pipelineStartMs = Date.now();
    updateElapsedText();
    if (!pipelineTickTimer) {
      pipelineTickTimer = setInterval(updateElapsedText, 1000);
    }
  } else {
    pipelineStartMs = null;
    if (pipelineTickTimer) {
      clearInterval(pipelineTickTimer);
      pipelineTickTimer = null;
    }
  }
}

function applyDeployStatusToViews(app, data) {
  latestDeployStatus = data;
  const st = normalizeStatus(data?.status || app.status);
  const commit = data?.commit?.sha ? data.commit : (app.currentCommit?.sha ? app.currentCommit : null);
  const shortSha = commit?.sha ? String(commit.sha).slice(0, 7) : '—';
  const msg = commit?.message ? String(commit.message).split('\n')[0] : 'No commit metadata yet';
  const author = commit?.author || '—';

  // Overview Hero & Production 2x3 Grid
  const heroDot = document.getElementById('ovHeroDot');
  if (heroDot) heroDot.className = `status-dot ${st.dot}`;

  const pmPill = document.getElementById('pmStatusPill');
  if (pmPill) {
    pmPill.className = `pill ${st.pill}`;
    pmPill.innerHTML = st.kind === 'building'
      ? `<span class="spinner-sm"></span>${esc(st.label)}`
      : esc(st.label);
  }
  const pmSha = document.getElementById('pmCommitSha');
  const pmMsg = document.getElementById('pmCommitMsg');
  const pmAuthor = document.getElementById('pmAuthor');
  if (pmSha) pmSha.textContent = shortSha;
  if (pmMsg) pmMsg.textContent = msg;
  if (pmAuthor) pmAuthor.textContent = author;

  // Deployments "Running now" card
  const rnPill = document.getElementById('rnStatusPill');
  if (rnPill) {
    rnPill.className = `pill ${st.pill}`;
    rnPill.textContent = st.label;
  }
  const rnSum = document.getElementById('rnCommitSummary');
  if (rnSum) {
    rnSum.textContent = commit?.sha
      ? `${msg} · ${shortSha} · ${author} · ${fmtRelative(app.createdAtMs)}`
      : `Branch ${app.branch || 'main'} · ${fmtRelative(app.createdAtMs)}`;
  }
  const rnUp = document.getElementById('rnUptimePill');
  if (rnUp) {
    rnUp.className = st.kind === 'error' ? 'pill pill-error' : 'pill pill-live';
    rnUp.innerHTML = `<span class="status-dot ${st.kind === 'error' ? 'error' : 'live'}"></span>${st.kind === 'error' ? 'Down' : 'Up'}`;
  }

  // Pipeline Banner & Deploy Button Lock
  renderPipelineBanner(data?.status);
  const rawStatusLower = String(data?.status || '').trim().toLowerCase();
  if (IN_PROGRESS_STATUSES.has(rawStatusLower)) {
    setDeployButtonsLocked(true, rawStatusLower);
  } else if (SUCCESS_STATUSES.has(rawStatusLower) || FAILURE_STATUSES.has(rawStatusLower)) {
    setDeployButtonsLocked(false);
  }

  // Build logs ingestion -> populate compact Building Logs panels on Overview & Deployments AND full Logs tab
  if (data?.logs !== undefined || data?.error) {
    const raw = Array.isArray(data?.logs) ? data.logs.join('\n') : String(data?.logs || '');
    const clean = raw.replace(/\x1b\[[0-9;]*[a-zA-Z]/g, '');
    const lines = clean.split('\n').filter((l, i, arr) => l.length > 0 || i < arr.length - 1);
    if (data?.error && !lines.some((l) => l.includes(data.error))) {
      lines.push(`[error] ${data.error}`);
    }
    const ts = fmtClock();
    const parsed = lines.map((line) => ({
      ts,
      text: line,
      stream: /error|err!|failed|exception|fatal/i.test(line) ? 'stderr' : 'stdout'
    }));
    renderCompactBuildLogs(parsed, st);

    if (logsStreamMode === 'build' && !logsPaused) {
      logEntries = parsed;
      if (activeAppTab === 'logs') renderLogsTerminal();
    }
  }
}

function renderCompactBuildLogs(entries, st) {
  const html = entries.length
    ? entries.map((l) => `<div class="log-line ${l.stream === 'stderr' ? 'stderr' : ''}"><span class="log-ts">${esc(l.ts)}</span><span class="log-text">${esc(l.text)}</span></div>`).join('')
    : `<div class="log-line"><span class="log-ts">${fmtClock()}</span><span class="log-text" style="color: var(--text-muted);">No build output yet.</span></div>`;

  ['ov', 'dep'].forEach((prefix) => {
    const box = document.getElementById(`${prefix}BuildLogsBox`);
    const pill = document.getElementById(`${prefix}BuildLogsPill`);
    if (pill && st) {
      pill.className = `pill ${st.pill}`;
      pill.innerHTML = st.kind === 'building' ? `<span class="spinner-sm"></span>${esc(st.label)}` : esc(st.label);
    }
    if (box) {
      const nearBottom = (box.scrollHeight - box.scrollTop - box.clientHeight) < 48;
      box.innerHTML = html;
      if (nearBottom) box.scrollTop = box.scrollHeight;
    }
  });
}

async function loadFallbackBuildLogsFromLogsApi(app) {
  const reqId = app.id;
  try {
    const res = await fetchServerLogs(reqId);
    if (activeAppId !== reqId || activeRoute !== 'app') return;
    if (res?.logs !== undefined) {
      const raw = Array.isArray(res.logs) ? res.logs.join('\n') : String(res.logs || '');
      const clean = raw.replace(/\x1b\[[0-9;]*[a-zA-Z]/g, '');
      const ts = fmtClock();
      const parsed = clean.split('\n').filter(Boolean).map((line) => ({
        ts,
        text: line,
        stream: /error|err!|failed|exception|fatal/i.test(line) ? 'stderr' : 'stdout'
      }));
      renderCompactBuildLogs(parsed, normalizeStatus(app.status));
    } else if (res?.socket) {
      renderCompactBuildLogs([{
        ts: fmtClock(),
        text: '[lance] Container is live via WebSocket console. Click "Full logs" to stream live stdout/stderr.',
        stream: 'stdout'
      }], normalizeStatus(app.status));
    }
  } catch (err) {
    renderCompactBuildLogs([{
      ts: fmtClock(),
      text: `[lance] Could not load build logs: ${err.message}`,
      stream: 'stderr'
    }], normalizeStatus(app.status));
  }
}

async function pollDeployStatusOnce(app) {
  const reqId = app.id;
  deployPollAttempts += 1;

  try {
    const data = await getDeployStatus(reqId);
    if (activeAppId !== reqId || activeRoute !== 'app') return;
    deployPollConsecutiveErrors = 0;

    applyDeployStatusToViews(app, data);

    const st = String(data?.status || '').trim().toLowerCase();

    if (IN_PROGRESS_STATUSES.has(st)) {
      deployWasInProgress = true;
      if (deployPollAttempts < DEPLOY_POLL_MAX_ATTEMPTS) {
        deployPollTimer = setTimeout(() => {
          const cur = getActiveApp();
          if (cur && cur.id === reqId && activeRoute === 'app') pollDeployStatusOnce(cur);
        }, DEPLOY_POLL_INTERVAL_MS);
      } else {
        deployPollTimer = null;
        setDeployButtonsLocked(false);
        showToast('Deploy polling timed out after 10 minutes. Click Refresh to check status.', 'err');
      }
      return;
    }

    if (SUCCESS_STATUSES.has(st)) {
      deployPollTimer = null;
      setDeployButtonsLocked(false);
      if (deployWasInProgress) {
        deployWasInProgress = false;
        showToast(`${app.name || app.subdomain} deployed and is live!`, 'ok');
        recordActivity(app.name || app.subdomain, 'Deployment live');
        loadServerCommits(app);
        if (activeAppTab === 'deployments' && activeDepSub === 'history') {
          loadDeploymentsHistory(app);
        } else {
          // Pre-refresh deployments list cleanly in background
          getDeployments(app.id).catch(() => {});
        }
      }
      return;
    }

    if (FAILURE_STATUSES.has(st)) {
      deployPollTimer = null;
      setDeployButtonsLocked(false);
      const exactError = data?.error || data?.message || 'Deployment failed on the server.';
      saveErrorRecord({
        source: 'build',
        appName: app.name || app.subdomain,
        message: exactError,
        detail: typeof data?.logs === 'string' ? data.logs.slice(-400) : ''
      });
      if (deployWasInProgress) {
        deployWasInProgress = false;
        showToast(exactError, 'err');
        recordActivity(app.name || app.subdomain, 'Deployment failed');
      }
      return;
    }

    // Any other non-terminal status when watching build logs live
    if (activeAppTab === 'logs' && logsStreamMode === 'build' && !logsPaused && deployPollAttempts < DEPLOY_POLL_MAX_ATTEMPTS) {
      deployPollTimer = setTimeout(() => {
        const cur = getActiveApp();
        if (cur && cur.id === reqId && activeRoute === 'app') pollDeployStatusOnce(cur);
      }, DEPLOY_POLL_INTERVAL_MS);
    } else {
      deployPollTimer = null;
    }
  } catch (err) {
    if (activeAppId !== reqId || activeRoute !== 'app') return;

    // If /deploy-status is not deployed (404), stop polling and fall back cleanly
    if (err?.status === 404) {
      deployPollTimer = null;
      setDeployButtonsLocked(false);
      loadFallbackBuildLogsFromLogsApi(app);
      if (activeAppTab === 'logs' && logsStreamMode === 'build') {
        logsStreamMode = 'live';
        const sel = document.getElementById('logsStreamSelect');
        if (sel) sel.value = 'live';
        const cur = getActiveApp();
        if (cur && cur.id === reqId) startLogsStream(cur);
      } else {
        getResources(reqId).then((res) => {
          if (activeAppId !== reqId || activeRoute !== 'app') return;
          const rawState = res?.current_state || res?.resources?.current_state;
          if (rawState) {
            applyDeployStatusToViews(app, { status: rawState, commit: app.currentCommit });
          }
        }).catch(() => {});
      }
      return;
    }

    // Transient network / 502 / 504 / 524 hiccup: retry up to 5 consecutive times before stopping
    deployPollConsecutiveErrors += 1;
    if (deployPollConsecutiveErrors < DEPLOY_POLL_MAX_CONSECUTIVE_ERRORS && deployPollAttempts < DEPLOY_POLL_MAX_ATTEMPTS) {
      deployPollTimer = setTimeout(() => {
        const cur = getActiveApp();
        if (cur && cur.id === reqId && activeRoute === 'app') pollDeployStatusOnce(cur);
      }, DEPLOY_POLL_INTERVAL_MS);
    } else {
      deployPollTimer = null;
      setDeployButtonsLocked(false);
      saveErrorRecord({
        source: 'build',
        appName: app.name || app.subdomain,
        status: err?.status || null,
        message: err?.message || 'Stopped polling deploy status after repeated network errors.'
      });
      showToast('Connection interrupted while checking build status. Click Refresh to resume.', 'err');
    }
  }
}

document.getElementById('ovRefreshBuildLogsBtn').addEventListener('click', () => {
  const app = getActiveApp();
  if (app) startDeployStatusPolling(app, true);
});
document.getElementById('depRefreshBuildLogsBtn').addEventListener('click', () => {
  const app = getActiveApp();
  if (app) startDeployStatusPolling(app, true);
});

function startDeployStatusPolling(app, force = false) {
  if (!force && deployPollAppId === app.id && deployPollTimer) return;
  if (deployPollTimer) {
    clearTimeout(deployPollTimer);
    deployPollTimer = null;
  }
  deployPollAppId = app.id;
  deployPollAttempts = 0;
  deployPollConsecutiveErrors = 0;
  pollDeployStatusOnce(app);
}

function applyCommitsDataToViews(app, data) {
  if (!data) return;
  latestCommitsData = data;

  const branch = data.branch || app.branch || 'main';
  const ovBranch = document.getElementById('ovHeroBranch');
  if (ovBranch) ovBranch.textContent = branch;

  const running = data.runningCommit?.sha ? data.runningCommit : null;
  if (running) {
    const shortSha = String(running.sha).slice(0, 7);
    const msg = running.message ? String(running.message).split('\n')[0] : 'No commit metadata yet';
    const pmSha = document.getElementById('pmCommitSha');
    const pmMsg = document.getElementById('pmCommitMsg');
    const pmAuthor = document.getElementById('pmAuthor');
    if (pmSha) pmSha.textContent = shortSha;
    if (pmMsg) pmMsg.textContent = msg;
    if (pmAuthor && running.author) pmAuthor.textContent = running.author;

    const rnSum = document.getElementById('rnCommitSummary');
    if (rnSum) {
      rnSum.textContent = `${msg} · ${shortSha} · ${running.author || '—'} · ${fmtRelative(app.createdAtMs)}`;
    }
  }

  // Overview Commit Comparison Pill
  const ovSyncRow = document.getElementById('ovCommitSyncRow');
  if (ovSyncRow) {
    if (data.githubError) {
      ovSyncRow.style.display = 'flex';
      ovSyncRow.innerHTML = `<span class="pill pill-muted" title="${esc(data.githubError)}">GitHub notice</span>`;
    } else if (data.isUpToDate === false && data.latestCommit?.sha) {
      const latestShort = String(data.latestCommit.sha).slice(0, 7);
      ovSyncRow.style.display = 'flex';
      ovSyncRow.innerHTML = `<span class="pill pill-building">Update available (${esc(latestShort)})</span>`;
    } else if (data.isUpToDate === true) {
      ovSyncRow.style.display = 'flex';
      ovSyncRow.innerHTML = `<span class="pill pill-live">Up to date</span>`;
    } else {
      ovSyncRow.style.display = 'none';
    }
  }

  // Deployments Commit Comparison Banner & CTA label
  const diffBanner = document.getElementById('depCommitDiffBanner');
  const diffPill = document.getElementById('depDiffPill');
  const diffSha = document.getElementById('depDiffSha');
  const diffMsg = document.getElementById('depDiffMsg');
  const diffMeta = document.getElementById('depDiffMeta');
  const diffDeployBtn = document.getElementById('depDiffDeployBtn');
  const mainDeployBtn = document.getElementById('depDeployLatestBtn');

  if (diffBanner) {
    if (data.isUpToDate === false && data.latestCommit?.sha) {
      const lc = data.latestCommit;
      const latestShort = String(lc.sha).slice(0, 7);
      diffBanner.classList.add('visible');
      diffPill.className = 'pill pill-building';
      diffPill.textContent = 'Update available';
      diffSha.textContent = latestShort;
      diffSha.href = lc.url || app.repoUrl || '#';
      diffSha.style.display = '';
      diffMsg.textContent = lc.message ? String(lc.message).split('\n')[0] : 'New commit ready to deploy';
      diffMeta.textContent = `Latest on ${branch}${lc.author ? ` by ${lc.author}` : ''}${lc.date ? ` · ${fmtRelative(lc.date)}` : ''}`;
      diffDeployBtn.style.display = '';
      if (mainDeployBtn && !mainDeployBtn.disabled) mainDeployBtn.textContent = `Deploy latest (${latestShort})`;
    } else if (data.githubError) {
      diffBanner.classList.add('visible');
      diffPill.className = 'pill pill-muted';
      diffPill.textContent = 'GitHub';
      diffSha.style.display = 'none';
      diffMsg.textContent = data.githubError;
      diffMeta.textContent = `Branch: ${branch}`;
      diffDeployBtn.style.display = 'none';
      if (mainDeployBtn && !mainDeployBtn.disabled) mainDeployBtn.textContent = 'Deploy latest';
    } else {
      diffBanner.classList.remove('visible');
      if (mainDeployBtn && !mainDeployBtn.disabled) mainDeployBtn.textContent = 'Deploy latest';
    }
  }

  // Auto-Deploy Toggle State
  const toggle = document.getElementById('autoDeployToggle');
  const statusPill = document.getElementById('autoDeployStatusPill');
  const enabled = Boolean(data.autoDeploy);
  if (toggle) toggle.checked = enabled;
  if (statusPill) {
    statusPill.textContent = enabled ? 'On' : 'Off';
    statusPill.className = enabled ? 'pill pill-live' : 'pill pill-muted';
  }
}

async function loadServerCommits(app) {
  const reqId = app.id;
  try {
    const data = await getServerCommits(reqId);
    if (activeAppId !== reqId || activeRoute !== 'app') return;
    applyCommitsDataToViews(app, data);
  } catch {
    // Error is already logged via lance:error; keep existing UI state intact
  }
}

// --- LOAD ACTIVE APP TAB ---
function loadActiveAppTab() {
  const app = getActiveApp();
  if (!app) return;

  const wsName = 'Personal';
  const name = app.name || app.subdomain || 'App';
  const url = appUrl(app);
  const repo = appRepoShort(app);
  const rt = APP_TYPE_LABELS[String(app.appType || 'node').toLowerCase()] || 'Node.js';

  if (activeAppTab === 'overview') {
    document.getElementById('ovCrumbWs').textContent = wsName;
    document.getElementById('ovCrumbApp').textContent = name;
    document.getElementById('ovHeroName').textContent = name;
    document.getElementById('ovHeroRepoText').textContent = repo;
    document.getElementById('ovHeroRepo').href = app.repoUrl || '#';
    document.getElementById('ovHeroBranch').textContent = app.branch || 'main';
    document.getElementById('ovHeroRegion').textContent = 'US-East';
    document.getElementById('ovVisitBtn').href = url || '#';

    const pmDom = document.getElementById('pmDomain');
    pmDom.textContent = (url || 'Provisioning...').replace(/^https?:\/\//, '');
    pmDom.href = url || '#';
    document.getElementById('pmStatusAge').textContent = fmtRelative(app.createdAtMs);
    document.getElementById('pmRuntime').textContent = `${rt} · Docker`;
    document.getElementById('pmRegion').textContent = 'US-East (New Jersey)';

    applyDeployStatusToViews(app, latestDeployStatus || { status: app.status, commit: app.currentCommit });
    if (latestCommitsData) applyCommitsDataToViews(app, latestCommitsData);
    startDeployStatusPolling(app, false);
    loadServerCommits(app);
  } else if (activeAppTab === 'deployments') {
    document.getElementById('depCrumbWs').textContent = wsName;
    document.getElementById('depCrumbApp').textContent = name;
    document.getElementById('depHeaderSub').textContent = `Deploys ${repo} from the ${app.branch || 'main'} branch.`;
    document.getElementById('depVisitBtn').href = url || '#';
    document.getElementById('rnAddress').textContent = (url || '—').replace(/^https?:\/\//, '');
    document.getElementById('rnAddress').href = url || '#';
    document.getElementById('rnRuntime').textContent = rt;
    document.getElementById('rnStartCmd').textContent = appStartCommand(app);
    document.getElementById('rnVisibility').textContent = app.sourceType === 'upload' ? 'Uploaded Archive' : 'GitHub';
    document.getElementById('depWebhookUrl').value = `https://api.lancehost.space/api/webhooks/github/${app.id}`;

    applyDeployStatusToViews(app, latestDeployStatus || { status: app.status, commit: app.currentCommit });
    if (latestCommitsData) applyCommitsDataToViews(app, latestCommitsData);
    renderDeploymentsSubTab();
    startDeployStatusPolling(app, false);
    loadServerCommits(app);
  } else if (activeAppTab === 'logs') {
    document.getElementById('logCrumbWs').textContent = wsName;
    document.getElementById('logCrumbApp').textContent = name;
    document.getElementById('logsVisitBtn').href = url || '#';
    startLogsStream(app);
  } else if (activeAppTab === 'settings') {
    document.getElementById('setCrumbWs').textContent = wsName;
    document.getElementById('setCrumbApp').textContent = name;
    loadSettingsTab(app);
  }
}

// --- VIEW C: DEPLOYMENTS SUB-TABS & ACTIONS ---
function renderDeploymentsSubTab() {
  document.getElementById('depSubOverview').style.display = activeDepSub === 'overview' ? 'block' : 'none';
  document.getElementById('depSubHistory').style.display = activeDepSub === 'history' ? 'block' : 'none';
  document.getElementById('depSubSettings').style.display = activeDepSub === 'settings' ? 'block' : 'none';
  document.querySelectorAll('[data-dep-sub]').forEach((b) => b.classList.toggle('active', b.dataset.depSub === activeDepSub));
  if (activeDepSub === 'history') {
    const app = getActiveApp();
    if (app) loadDeploymentsHistory(app);
  }
}

async function loadDeploymentsHistory(app) {
  const wrap = document.getElementById('depHistoryTableWrap');
  wrap.innerHTML = `<div class="panel-body"><div class="skeleton" style="height: 36px; margin-bottom: 8px;"></div><div class="skeleton" style="height: 36px;"></div></div>`;
  try {
    const res = await getDeployments(app.id);
    const list = Array.isArray(res) ? res : (res.deployments || []);
    if (!list.length) {
      wrap.innerHTML = `<div class="empty-box">No deployment history recorded yet.</div>`;
      return;
    }
    wrap.innerHTML = `
      <table class="data-table">
        <thead><tr><th>Type</th><th>Branch</th><th>Commit</th><th>Status</th><th>Time</th><th>Action</th></tr></thead>
        <tbody>
          ${list.map((d) => {
            const st = normalizeStatus(d.status || 'live');
            const sha = d.commitSha || d.sha || '';
            return `
              <tr>
                <td class="mono">${esc(d.type || 'deploy')}</td>
                <td class="mono">${esc(d.branch || app.branch || 'main')}</td>
                <td><span class="mono" style="color: var(--text-secondary);">${esc(sha ? sha.slice(0, 7) : '—')}</span> ${esc(d.commitMessage || d.message || '')}</td>
                <td><span class="pill ${st.pill}">${esc(st.label)}</span></td>
                <td class="mono" style="color: var(--text-muted);">${esc(fmtRelative(d.createdAt || d.timestamp))}</td>
                <td>${sha ? `<button type="button" class="btn btn-sm" data-rollback="${esc(sha)}">Rollback</button>` : '—'}</td>
              </tr>
            `;
          }).join('')}
        </tbody>
      </table>
    `;
    wrap.querySelectorAll('[data-rollback]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        btn.disabled = true;
        btn.textContent = 'Rolling back...';
        try {
          await rollbackDeployment(app.id, btn.dataset.rollback);
          showToast(`Rollback to ${btn.dataset.rollback.slice(0, 7)} triggered.`, 'ok');
          recordActivity(app.name || app.subdomain, `Rollback to ${btn.dataset.rollback.slice(0, 7)}`);
          startDeployStatusPolling(app, true);
        } catch (err) {
          showToast(err.message || 'Rollback failed.', 'err');
          btn.disabled = false;
          btn.textContent = 'Rollback';
        }
      });
    });
  } catch (err) {
    wrap.innerHTML = `<div class="empty-box">${esc(err.message || 'Could not load deployments.')}</div>`;
  }
}

document.getElementById('refreshHistoryBtn').addEventListener('click', () => {
  const app = getActiveApp();
  if (app) loadDeploymentsHistory(app);
});

async function triggerDeployLatest() {
  const app = getActiveApp();
  if (!app || isDeployLocked) return;

  // Immediately enter building state, lock buttons, and start polling deploy-status
  setDeployButtonsLocked(true, 'building');
  deployWasInProgress = true;
  pipelineStartMs = Date.now();
  recordActivity(app.name || app.subdomain, 'Started deployment');
  applyDeployStatusToViews(app, {
    status: 'building',
    commit: latestCommitsData?.runningCommit || app.currentCommit,
    logs: '[lance] Triggering deployment on server...\n'
  });
  startDeployStatusPolling(app, true);

  try {
    await redeployServer(app.id);
    showToast(`Deploy triggered for ${app.name || app.subdomain}. Tracking live build...`, 'ok');
  } catch (err) {
    const status = Number(err?.status || 0);
    const isClearFailure = (status >= 400 && status < 500) || (status === 500 && err?.hasExplicitError);
    if (isClearFailure) {
      // Explicit 4xx or 500 JSON error: stop polling and report exact error
      stopLiveStreams();
      const errMsg = err?.message || 'Deploy failed.';
      applyDeployStatusToViews(app, {
        status: 'failed',
        error: errMsg,
        commit: latestCommitsData?.runningCommit || app.currentCommit
      });
      showToast(errMsg, 'err');
      saveErrorRecord({
        source: 'build',
        appName: app.name || app.subdomain,
        status,
        message: errMsg
      });
    } else {
      // Timeout / proxy 502/504/524 / AbortError / Failed to fetch: build is likely still running on VPS!
      showToast('Build is running in the background — watching live deploy status...', 'ok');
    }
  }
}

document.getElementById('depDeployLatestBtn').addEventListener('click', () => triggerDeployLatest());
document.getElementById('depDiffDeployBtn').addEventListener('click', () => triggerDeployLatest());

document.getElementById('autoDeployToggle').addEventListener('change', async (e) => {
  const app = getActiveApp();
  if (!app) return;
  const checked = e.target.checked;
  const pill = document.getElementById('autoDeployStatusPill');
  if (pill) {
    pill.textContent = checked ? 'On' : 'Off';
    pill.className = checked ? 'pill pill-live' : 'pill pill-muted';
  }
  try {
    await updateAutoDeploy(app.id, checked);
    if (latestCommitsData) latestCommitsData.autoDeploy = checked;
    showToast(`Auto-deploy ${checked ? 'enabled' : 'disabled'}.`, 'ok');
    recordActivity(app.name || app.subdomain, `Auto-deploy ${checked ? 'enabled' : 'disabled'}`);
  } catch (err) {
    e.target.checked = !checked;
    if (pill) {
      pill.textContent = !checked ? 'On' : 'Off';
      pill.className = !checked ? 'pill pill-live' : 'pill pill-muted';
    }
    showToast(err.message || 'Could not update auto-deploy setting.', 'err');
  }
});

document.getElementById('copyWebhookBtn').addEventListener('click', () => {
  navigator.clipboard?.writeText(document.getElementById('depWebhookUrl').value);
  showToast('Webhook URL copied to clipboard.', 'ok');
});

// --- VIEW D: LOGS TERMINAL ---
const logsTerminalBox = document.getElementById('logsTerminalBox');
const jumpBottomBtn = document.getElementById('jumpBottomBtn');

function renderLogsTerminal() {
  const q = (document.getElementById('logsSearchInput').value || '').trim().toLowerCase();
  const outFilter = document.getElementById('logsOutputFilter').value;

  const filtered = logEntries.filter((entry) => {
    if (outFilter !== 'all' && entry.stream !== outFilter) return false;
    if (q && !entry.text.toLowerCase().includes(q)) return false;
    return true;
  });

  const wasNearBottom = (logsTerminalBox.scrollHeight - logsTerminalBox.scrollTop - logsTerminalBox.clientHeight) < 48;

  if (!filtered.length) {
    logsTerminalBox.innerHTML = `<div class="log-line"><span class="log-ts">${fmtClock()}</span><span class="log-text" style="color: var(--text-muted);">No matching log lines yet.</span></div>`;
    return;
  }

  logsTerminalBox.innerHTML = filtered.map((l) => `
    <div class="log-line ${l.stream === 'stderr' ? 'stderr' : ''}">
      <span class="log-ts">${esc(l.ts)}</span>
      <span class="log-text">${esc(l.text)}</span>
    </div>
  `).join('');

  if (!logsPaused && wasNearBottom) {
    logsTerminalBox.scrollTop = logsTerminalBox.scrollHeight;
    jumpBottomBtn.classList.remove('visible');
  }
}

logsTerminalBox.addEventListener('scroll', () => {
  const nearBottom = (logsTerminalBox.scrollHeight - logsTerminalBox.scrollTop - logsTerminalBox.clientHeight) < 48;
  jumpBottomBtn.classList.toggle('visible', !nearBottom);
});

jumpBottomBtn.addEventListener('click', () => {
  logsTerminalBox.scrollTop = logsTerminalBox.scrollHeight;
  jumpBottomBtn.classList.remove('visible');
});

async function startLogsStream(app) {
  if (activeLogSocket) {
    try { activeLogSocket.close(); } catch {}
    activeLogSocket = null;
  }
  const pill = document.getElementById('logsLivePill');
  pill.className = 'pill pill-live';
  pill.textContent = logsPaused ? 'Paused' : 'Live';

  if (logsStreamMode === 'build') {
    startDeployStatusPolling(app, true);
    renderLogsTerminal();
    return;
  }

  // Live Console mode (/api/servers/:id/logs)
  logEntries = [{ ts: fmtClock(), text: '[lance] Connecting to live container console...', stream: 'stdout' }];
  renderLogsTerminal();
  try {
    const creds = await fetchServerLogs(app.id);
    if (creds?.logs !== undefined) {
      const raw = Array.isArray(creds.logs) ? creds.logs.join('\n') : String(creds.logs || '');
      const clean = raw.replace(/\x1b\[[0-9;]*[a-zA-Z]/g, '');
      const ts = fmtClock();
      logEntries = clean.split('\n').filter(Boolean).map((line) => ({
        ts,
        text: line,
        stream: /error|err!|failed|exception/i.test(line) ? 'stderr' : 'stdout'
      }));
      renderLogsTerminal();
      return;
    }
    if (!creds?.socket || !creds?.token) {
      logEntries.push({ ts: fmtClock(), text: '[lance] No WebSocket stream available; switch to Build / Deploy logs.', stream: 'stderr' });
      renderLogsTerminal();
      return;
    }
    const ws = new WebSocket(creds.socket);
    activeLogSocket = ws;
    ws.onopen = () => {
      ws.send(JSON.stringify({ event: 'auth', args: [creds.token] }));
    };
    ws.onmessage = (evt) => {
      if (logsPaused) return;
      let msg;
      try { msg = JSON.parse(evt.data); } catch { msg = null; }
      if (msg?.event === 'console output') {
        const line = (Array.isArray(msg.args) ? msg.args.join(' ') : String(msg.args || '')).replace(/\x1b\[[0-9;]*[a-zA-Z]/g, '');
        logEntries.push({
          ts: fmtClock(),
          text: line,
          stream: /error|err!|failed|exception/i.test(line) ? 'stderr' : 'stdout'
        });
        if (logEntries.length > 600) logEntries.shift();
        renderLogsTerminal();
      }
    };
  } catch (err) {
    logEntries.push({ ts: fmtClock(), text: `[lance] ${err.message}`, stream: 'stderr' });
    renderLogsTerminal();
  }
}

document.getElementById('logsSearchInput').addEventListener('input', renderLogsTerminal);
document.getElementById('logsOutputFilter').addEventListener('change', renderLogsTerminal);
document.getElementById('logsStreamSelect').addEventListener('change', (e) => {
  logsStreamMode = e.target.value;
  const app = getActiveApp();
  if (app) startLogsStream(app);
});
document.getElementById('logsPauseBtn').addEventListener('click', (e) => {
  logsPaused = !logsPaused;
  e.currentTarget.textContent = logsPaused ? 'Resume' : 'Pause';
  const pill = document.getElementById('logsLivePill');
  pill.className = logsPaused ? 'pill pill-building' : 'pill pill-live';
  pill.textContent = logsPaused ? 'Paused' : 'Live';
  if (!logsPaused) {
    const app = getActiveApp();
    if (app && logsStreamMode === 'build') startDeployStatusPolling(app, true);
  }
});
document.getElementById('downloadLogsBtn').addEventListener('click', () => {
  const app = getActiveApp();
  const content = logEntries.map((l) => `[${l.ts}] ${l.text}`).join('\n');
  const blob = new Blob([content || 'No logs'], { type: 'text/plain;charset=utf-8' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `${app?.subdomain || 'lance'}-logs.txt`;
  a.click();
  URL.revokeObjectURL(a.href);
  showToast('Logs downloaded.', 'ok');
});

// --- APP SETTINGS (Env, Firewall, CDN, Delete) ---
function appendEnvRow(container, key = '', val = '') {
  const row = document.createElement('div');
  row.className = 'env-row';
  row.innerHTML = `
    <input type="text" class="input mono env-key" placeholder="KEY" value="${esc(key)}" autocomplete="off" />
    <input type="password" class="input mono env-val" placeholder="VALUE" value="${esc(val)}" autocomplete="off" />
    <button type="button" class="icon-square-btn env-eye" title="Show/hide">&#128065;</button>
    <button type="button" class="icon-square-btn danger env-del" title="Remove">&times;</button>
  `;
  row.querySelector('.env-eye').addEventListener('click', () => {
    const inp = row.querySelector('.env-val');
    inp.type = inp.type === 'password' ? 'text' : 'password';
  });
  row.querySelector('.env-del').addEventListener('click', () => row.remove());
  container.appendChild(row);
}

function collectEnv(container) {
  const out = {};
  container.querySelectorAll('.env-row').forEach((r) => {
    const k = r.querySelector('.env-key').value.trim();
    const v = r.querySelector('.env-val').value;
    if (k) out[k] = v;
  });
  return out;
}

async function loadSettingsTab(app) {
  const box = document.getElementById('setEnvRows');
  box.innerHTML = `<div class="skeleton" style="height: 32px;"></div>`;
  document.getElementById('setRateLimit').value = app.firewall?.rateLimit ?? 0;
  document.getElementById('setAllowIps').value = Array.isArray(app.firewall?.allowIps) ? app.firewall.allowIps.join('\n') : (app.firewall?.allowIps || '');
  document.getElementById('setCdnToggle').value = String(Boolean(app.cdn?.compression ?? true));

  try {
    const res = await getServerEnv(app.id);
    let vars = {};
    if (res && typeof res.envVars === 'object' && res.envVars) {
      vars = res.envVars;
    } else if (Array.isArray(res?.variables)) {
      res.variables.forEach((v) => {
        const k = v.env_variable || v.key || v.name;
        if (k) vars[k] = v.server_value ?? v.value ?? '';
      });
    } else if (res && typeof res === 'object') {
      const skip = new Set(['ok', 'id', 'serverId', 'status', 'message']);
      Object.entries(res).forEach(([k, v]) => {
        if (!skip.has(k) && typeof v !== 'object') vars[k] = String(v ?? '');
      });
    }
    box.innerHTML = '';
    const entries = Object.entries(vars);
    if (!entries.length) appendEnvRow(box);
    else entries.forEach(([k, v]) => appendEnvRow(box, k, v));
  } catch {
    box.innerHTML = '';
    const fallback = Object.entries(app.envVars || {});
    if (!fallback.length) appendEnvRow(box);
    else fallback.forEach(([k, v]) => appendEnvRow(box, k, v));
  }
}

document.getElementById('setAddEnvBtn').addEventListener('click', () => appendEnvRow(document.getElementById('setEnvRows')));
document.getElementById('setSaveEnvBtn').addEventListener('click', async (e) => {
  const app = getActiveApp();
  if (!app) return;
  const btn = e.currentTarget;
  btn.disabled = true;
  btn.textContent = 'Saving...';
  try {
    const vars = collectEnv(document.getElementById('setEnvRows'));
    await updateServerEnv(app.id, vars);
    showToast('Environment variables saved.', 'ok');
    recordActivity(app.name || app.subdomain, 'Updated environment variables');
  } catch (err) {
    if (err?.status === 404 || /resource could not be found/i.test(err?.message || '')) {
      showToast('Backend returned 404 for this server\'s env endpoint (container may not exist on Pelican or requires backend Docker env support).', 'err');
    } else {
      showToast(err.message || 'Could not save env variables.', 'err');
    }
  } finally {
    btn.disabled = false;
    btn.textContent = 'Save Changes';
  }
});

document.getElementById('setFirewallForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const app = getActiveApp();
  if (!app) return;
  const btn = document.getElementById('setSaveNetBtn');
  btn.disabled = true;
  btn.textContent = 'Saving...';
  try {
    const rateLimit = Math.max(0, Number(document.getElementById('setRateLimit').value) || 0);
    const allowIps = document.getElementById('setAllowIps').value.split(/[\n,]+/).map((s) => s.trim()).filter(Boolean);
    const compression = document.getElementById('setCdnToggle').value === 'true';
    await Promise.all([
      updateFirewall(app.id, { rateLimit, allowIps }),
      updateCdn(app.id, { compression })
    ]);
    showToast('Networking & CDN settings saved.', 'ok');
  } catch (err) {
    showToast(err.message || 'Could not save networking settings.', 'err');
  } finally {
    btn.disabled = false;
    btn.textContent = 'Save Networking';
  }
});

// Delete Modal
const deleteModal = document.getElementById('deleteModal');
function closeDeleteModal() { deleteModal.classList.remove('open'); deleteModal.setAttribute('aria-hidden', 'true'); }
document.getElementById('openDeleteModalBtn').addEventListener('click', () => {
  const app = getActiveApp();
  if (!app) return;
  document.getElementById('deleteModalTitle').textContent = `Delete "${app.name || app.subdomain}"?`;
  deleteModal.classList.add('open');
  deleteModal.setAttribute('aria-hidden', 'false');
});
document.getElementById('closeDeleteModal').addEventListener('click', closeDeleteModal);
document.getElementById('cancelDeleteBtn').addEventListener('click', closeDeleteModal);
deleteModal.addEventListener('click', (e) => { if (e.target === deleteModal) closeDeleteModal(); });
document.getElementById('confirmDeleteBtn').addEventListener('click', async (e) => {
  const app = getActiveApp();
  if (!app) return;
  const btn = e.currentTarget;
  btn.disabled = true;
  btn.textContent = 'Deleting...';
  try {
    await deleteServer(app.id, app.subdomain);
    allServers = allServers.filter((s) => s.id !== app.id);
    closeDeleteModal();
    showToast(`Deleted ${app.name || app.subdomain}.`, 'ok');
    recordActivity(app.name || app.subdomain, 'Deleted app');
    navigate('home');
  } catch (err) {
    closeDeleteModal();
    showToast(err.message || 'Could not delete app.', 'err');
  } finally {
    btn.disabled = false;
    btn.textContent = 'Delete App';
  }
});

// --- COMMAND PALETTE (Ctrl+K / Cmd+K) ---
const cmdModal = document.getElementById('cmdModal');
const cmdSearchInput = document.getElementById('cmdSearchInput');
const cmdResultsList = document.getElementById('cmdResultsList');

function renderCmdResults(q = '') {
  const term = q.trim().toLowerCase();
  const pages = [
    { label: 'Home', sub: '/dashboard', action: () => navigate('home') },
    { label: 'Apps', sub: '/apps', action: () => navigate('apps') },
    { label: 'Domains', sub: '/domains', action: () => navigate('domains') },
    { label: 'Billing', sub: '/billing', action: () => navigate('billing') },
    { label: 'Error Log (3-day)', sub: '/errors', action: () => navigate('errors') },
    { label: 'Create new app', sub: 'Action', action: () => openDeployModal() }
  ].filter((p) => !term || `${p.label} ${p.sub}`.toLowerCase().includes(term));

  const apps = allServers
    .filter((s) => !term || `${s.name} ${s.subdomain} ${s.repoUrl}`.toLowerCase().includes(term))
    .map((s) => ({
      label: s.name || s.subdomain,
      sub: `${s.subdomain || ''}.lancehost.space`,
      action: () => navigate('app', { appId: s.id, tab: 'overview' })
    }));

  const items = [];
  let html = '';
  if (apps.length) {
    html += `<div class="cmd-group-label">Apps</div>`;
    apps.forEach((a) => {
      const idx = items.length;
      items.push(a);
      html += `<button type="button" class="cmd-item" data-cmd-idx="${idx}"><span>${esc(a.label)}</span><span class="cmd-item-sub">${esc(a.sub)}</span></button>`;
    });
  }
  if (pages.length) {
    html += `<div class="cmd-group-label">Navigation &amp; Actions</div>`;
    pages.forEach((p) => {
      const idx = items.length;
      items.push(p);
      html += `<button type="button" class="cmd-item" data-cmd-idx="${idx}"><span>${esc(p.label)}</span><span class="cmd-item-sub">${esc(p.sub)}</span></button>`;
    });
  }
  if (!items.length) {
    html = `<div style="padding: 20px; text-align: center; font-size: 13px; color: var(--text-muted);">No matching results.</div>`;
  }
  cmdResultsList.innerHTML = html;
  cmdResultsList.querySelectorAll('[data-cmd-idx]').forEach((btn) => {
    btn.addEventListener('click', () => {
      closeCmdModal();
      items[Number(btn.dataset.cmdIdx)]?.action();
    });
  });
}

function openCmdModal() {
  cmdSearchInput.value = '';
  renderCmdResults('');
  cmdModal.classList.add('open');
  cmdModal.setAttribute('aria-hidden', 'false');
  setTimeout(() => cmdSearchInput.focus(), 20);
}
function closeCmdModal() {
  cmdModal.classList.remove('open');
  cmdModal.setAttribute('aria-hidden', 'true');
}

document.getElementById('openCmdBtn').addEventListener('click', openCmdModal);
cmdSearchInput.addEventListener('input', (e) => renderCmdResults(e.target.value));
cmdModal.addEventListener('click', (e) => { if (e.target === cmdModal) closeCmdModal(); });

// --- 3-STEP CREATE APP WIZARD ---
const deployModal = document.getElementById('deployModal');
const deployError = document.getElementById('deployError');
const deployPaymentBox = document.getElementById('deployPaymentBox');
const deployPaymentMsg = document.getElementById('deployPaymentMsg');
const deployUpgradeBtn = document.getElementById('deployUpgradeBtn');
const repoUrlInput = document.getElementById('repoUrlInput');
const branchInput = document.getElementById('branchInput');
const mainFileInput = document.getElementById('mainFileInput');
const appNameInput = document.getElementById('appNameInput');
const subdomainInput = document.getElementById('subdomainInput');
const accessPasswordInput = document.getElementById('accessPasswordInput');
const wizEnvRows = document.getElementById('wizEnvRows');

function showWizError(msg) {
  deployError.textContent = msg;
  deployError.className = 'alert-box err';
  saveErrorRecord({ source: 'build', message: msg });
}
function clearWizAlerts() {
  deployError.textContent = '';
  deployError.className = 'alert-box';
  deployPaymentBox.className = 'alert-box';
}

function selectAppType(type) {
  const valid = ['static', 'node', 'vite', 'nextjs', 'dockerfile'].includes(type) ? type : 'node';
  selectedAppType = valid;
  document.getElementById('runtimeBadge').textContent = APP_TYPE_LABELS[valid];
  document.querySelectorAll('[data-apptype]').forEach((b) => b.classList.toggle('selected', b.dataset.apptype === valid));
  document.getElementById('mainFileFieldWrap').style.display = valid === 'node' ? 'flex' : 'none';
  document.getElementById('dockerFieldsWrap').style.display = valid === 'dockerfile' ? 'grid' : 'none';
  if (valid === 'static') mainFileInput.value = 'index.html';
  else if (valid === 'node' && mainFileInput.value === 'index.html') mainFileInput.value = 'index.js';
}

function goToWizStep(step) {
  clearWizAlerts();
  wizStep = step;
  ['step1Pane', 'step2Pane', 'step3Pane'].forEach((id, idx) => {
    document.getElementById(id).classList.toggle('active', idx + 1 === step);
  });
  document.querySelectorAll('[data-step-ind]').forEach((el) => {
    const n = Number(el.dataset.stepInd);
    el.classList.toggle('active', n === step);
    el.classList.toggle('done', n < step);
  });
  if (step === 3) {
    const sub = subdomainInput.value.trim().toLowerCase();
    const envCount = Object.keys(collectEnv(wizEnvRows)).length;
    const port = Number(document.getElementById('containerPortInput').value) || 3000;
    const dfPath = (document.getElementById('dockerfilePathInput').value || 'Dockerfile').trim();
    const rtDesc = selectedAppType === 'dockerfile'
      ? `Dockerfile (${dfPath} · Port ${port})`
      : (selectedAppType === 'node' ? `Node.js (${mainFileInput.value.trim() || 'index.js'})` : APP_TYPE_LABELS[selectedAppType]);
    document.getElementById('sumRepo').textContent = sourceMode === 'upload'
      ? `Upload: ${selectedZipFile?.name || 'archive.zip'}`
      : `${repoUrlInput.value.trim().replace(/^https?:\/\/(www\.)?github\.com\//i, '')} (${branchInput.value.trim() || 'main'})`;
    document.getElementById('sumMain').textContent = rtDesc;
    document.getElementById('sumUrl').textContent = `https://${sub}.lancehost.space`;
    const ps = PLAN_SPECS[selectedPlan] || PLAN_SPECS.spark;
    document.getElementById('sumPlan').textContent = `${ps.label} (${ps.price})`;
    document.getElementById('sumEnv').textContent = `${envCount} ${envCount === 1 ? 'variable' : 'variables'}`;
  }
}

function setSourceMode(mode) {
  clearWizAlerts();
  sourceMode = mode;
  document.querySelectorAll('[data-source-tab]').forEach((t) => t.classList.toggle('active', t.dataset.sourceTab === mode));
  document.getElementById('sourceGithubPane').classList.toggle('active', mode === 'github');
  document.getElementById('sourceUploadPane').classList.toggle('active', mode === 'upload');
}
document.querySelectorAll('[data-source-tab]').forEach((t) => t.addEventListener('click', () => setSourceMode(t.dataset.sourceTab)));

function parseGhUrl(raw) {
  const m = raw.trim().match(/^https?:\/\/(?:www\.)?github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?(?:\/.*)?$/i);
  return m ? { owner: m[1], repo: m[2] } : null;
}

function decodeB64(b64) {
  const bin = atob(b64.replace(/\s+/g, ''));
  return new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0)));
}

async function scanRepo(optOwner, optRepo, optBranch) {
  clearWizAlerts();
  const parsed = (optOwner && optRepo) ? { owner: optOwner, repo: optRepo } : parseGhUrl(repoUrlInput.value);
  const notice = document.getElementById('scanNotice');
  if (!parsed) { notice.textContent = 'Enter a valid GitHub URL'; return; }

  const headers = githubToken ? { 'Authorization': `Bearer ${githubToken}` } : {};
  notice.textContent = 'Scanning...';
  try {
    let defBranch = optBranch || '';
    if (!defBranch) {
      const r = await fetch(`https://api.github.com/repos/${parsed.owner}/${parsed.repo}`, { headers });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const d = await r.json();
      defBranch = d.default_branch || 'main';
      if (!appNameInput.value.trim()) appNameInput.value = d.name || parsed.repo;
      if (!subdomainInput.value.trim()) subdomainInput.value = sanitizeSub(d.name || parsed.repo);
    }
    branchInput.value = defBranch;

    const pkgRes = await fetch(`https://api.github.com/repos/${parsed.owner}/${parsed.repo}/contents/package.json`, { headers });
    if (pkgRes.ok) {
      const pf = await pkgRes.json();
      let mainFile = 'index.js';
      let autoType = 'node';
      if (pf.content) {
        const pkg = JSON.parse(decodeB64(pf.content));
        if (pkg.main) mainFile = pkg.main.replace(/^\.\//, '');
        else if (pkg.scripts?.start) {
          const sm = pkg.scripts.start.match(/node\s+([^\s&;]+)/);
          if (sm) mainFile = sm[1].replace(/^\.\//, '');
        }
        const deps = { ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}) };
        if (deps.next) autoType = 'nextjs';
        else if (deps.vite) autoType = 'vite';
      }
      selectAppType(autoType);
      if (autoType === 'node') mainFileInput.value = mainFile;
      notice.textContent = `Detected ${APP_TYPE_LABELS[autoType]}`;
    } else {
      const dfRes = await fetch(`https://api.github.com/repos/${parsed.owner}/${parsed.repo}/contents/Dockerfile`, { headers });
      selectAppType(dfRes.ok ? 'dockerfile' : 'static');
      notice.textContent = dfRes.ok ? 'Detected Dockerfile' : 'Detected Static Site';
    }
  } catch (err) {
    notice.textContent = err.message;
  }
}

function renderGhList(q = '') {
  const el = document.getElementById('ghRepoList');
  const list = ghRepos.filter((r) => !q || r.full_name.toLowerCase().includes(q.toLowerCase()));
  if (!list.length) {
    el.innerHTML = `<div style="padding: 14px; text-align: center; font-size: 12px; color: var(--text-muted);">No matching repositories.</div>`;
    return;
  }
  el.innerHTML = list.map((r) => `
    <div class="gh-repo-row ${selectedGhRepoFull === r.full_name ? 'selected' : ''}">
      <div style="min-width: 0;">
        <div style="display: flex; align-items: center; gap: 6px;">
          <span class="mono" style="font-size: 12.5px; font-weight: 500;">${esc(r.name)}</span>
          <span class="pill pill-muted">${r.private ? 'Private' : 'Public'}</span>
        </div>
        <div style="font-size: 11.5px; color: var(--text-muted);">${esc(r.language || 'Code')} · ${esc(fmtRelative(r.updated_at))}</div>
      </div>
      <button type="button" class="btn btn-sm ${selectedGhRepoFull === r.full_name ? 'btn-primary' : 'btn-secondary'}" data-pick="${esc(r.full_name)}">${selectedGhRepoFull === r.full_name ? 'Selected' : 'Select'}</button>
    </div>
  `).join('');
  el.querySelectorAll('[data-pick]').forEach((b) => {
    b.addEventListener('click', () => {
      const r = ghRepos.find((x) => x.full_name === b.dataset.pick);
      if (!r) return;
      selectedGhRepoFull = r.full_name;
      repoUrlInput.value = r.html_url;
      branchInput.value = r.default_branch || 'main';
      appNameInput.value = r.name;
      subdomainInput.value = sanitizeSub(r.name);
      renderGhList(document.getElementById('ghSearchInput').value);
      scanRepo(r.owner.login, r.name, r.default_branch || 'main');
    });
  });
}

async function loadGhRepos() {
  if (!githubToken) return;
  document.getElementById('ghConnectBox').style.display = 'none';
  document.getElementById('ghPickerWrap').classList.add('active');
  try {
    const res = await fetch('https://api.github.com/user/repos?sort=updated&per_page=100', {
      headers: { 'Authorization': `Bearer ${githubToken}` }
    });
    if (!res.ok) throw new Error('Token expired');
    ghRepos = await res.json();
    renderGhList();
  } catch {
    document.getElementById('ghConnectBox').style.display = 'flex';
    document.getElementById('ghPickerWrap').classList.remove('active');
  }
}

document.getElementById('connectGhBtn').addEventListener('click', async () => {
  clearWizAlerts();
  try {
    githubToken = await connectGitHubAccount();
    await loadGhRepos();
  } catch (err) {
    showWizError(err.message || 'Could not connect GitHub.');
  }
});
document.getElementById('ghSearchInput').addEventListener('input', (e) => renderGhList(e.target.value));
document.getElementById('refreshGhReposBtn').addEventListener('click', loadGhRepos);
document.getElementById('scanRepoBtn').addEventListener('click', () => scanRepo());
repoUrlInput.addEventListener('paste', () => setTimeout(() => { if (parseGhUrl(repoUrlInput.value)) scanRepo(); }, 30));

// Zip dropzone
const zipInput = document.getElementById('zipFileInput');
const zipZone = document.getElementById('zipDropzone');
function handleZip(file) {
  clearWizAlerts();
  if (!file) return;
  if (!file.name.toLowerCase().endsWith('.zip')) return showWizError('Please choose a .zip file.');
  if (file.size > 50 * 1024 * 1024) return showWizError('Max file size is 50 MB.');
  selectedZipFile = file;
  document.getElementById('zipFileName').textContent = file.name;
  document.getElementById('zipFileSize').textContent = `${(file.size / (1024 * 1024)).toFixed(2)} MB`;
  document.getElementById('zipSelectedCard').classList.add('show');
  const base = file.name.replace(/\.zip$/i, '');
  if (!appNameInput.value.trim()) appNameInput.value = base;
  if (!subdomainInput.value.trim()) subdomainInput.value = sanitizeSub(base);
}
zipZone.addEventListener('click', () => zipInput.click());
zipInput.addEventListener('change', () => handleZip(zipInput.files[0]));
zipZone.addEventListener('dragover', (e) => { e.preventDefault(); zipZone.classList.add('dragover'); });
zipZone.addEventListener('dragleave', () => zipZone.classList.remove('dragover'));
zipZone.addEventListener('drop', (e) => { e.preventDefault(); zipZone.classList.remove('dragover'); handleZip(e.dataTransfer.files[0]); });
document.getElementById('clearZipBtn').addEventListener('click', () => {
  selectedZipFile = null; zipInput.value = ''; document.getElementById('zipSelectedCard').classList.remove('show');
});

document.querySelectorAll('[data-apptype]').forEach((b) => b.addEventListener('click', () => selectAppType(b.dataset.apptype)));
document.querySelectorAll('[data-plan]').forEach((b) => b.addEventListener('click', () => {
  selectedPlan = b.dataset.plan;
  document.querySelectorAll('[data-plan]').forEach((x) => x.classList.toggle('selected', x.dataset.plan === selectedPlan));
}));
document.getElementById('addWizEnvBtn').addEventListener('click', () => appendEnvRow(wizEnvRows));
subdomainInput.addEventListener('input', () => {
  const c = subdomainInput.value.toLowerCase().replace(/[^a-z0-9-]/g, '');
  if (subdomainInput.value !== c) subdomainInput.value = c;
});

document.getElementById('toStep2Btn').addEventListener('click', () => {
  if (sourceMode === 'upload' && !selectedZipFile) return showWizError('Please upload a .zip archive.');
  if (sourceMode === 'github' && !repoUrlInput.value.trim()) return showWizError('Pick a GitHub repo or paste a repository URL.');
  goToWizStep(2);
});
document.getElementById('toStep3Btn').addEventListener('click', () => {
  if (!appNameInput.value.trim()) return showWizError('Please enter an App Name.');
  if (!/^[a-z0-9-]+$/.test(subdomainInput.value.trim().toLowerCase())) return showWizError('Subdomain must use lowercase letters, numbers, or hyphens.');
  goToWizStep(3);
});
document.getElementById('backToStep1Btn').addEventListener('click', () => goToWizStep(1));
document.getElementById('backToStep2Btn').addEventListener('click', () => goToWizStep(2));

deployUpgradeBtn.addEventListener('click', () => triggerBillingCheckout(selectedPlan, deployUpgradeBtn));

document.getElementById('submitDeployBtn').addEventListener('click', async () => {
  clearWizAlerts();
  const btn = document.getElementById('submitDeployBtn');
  btn.disabled = true;
  try {
    const isUp = sourceMode === 'upload';
    const effectiveMain = selectedAppType === 'static' ? 'index.html' : (mainFileInput.value.trim() || 'index.js');
    const containerPort = Number(document.getElementById('containerPortInput').value) || 3000;
    const dockerfilePath = (document.getElementById('dockerfilePathInput').value || 'Dockerfile').trim();
    const res = await deployNode({
      sourceType: sourceMode,
      appType: selectedAppType,
      containerPort,
      dockerfilePath,
      name: appNameInput.value.trim(),
      subdomain: subdomainInput.value.trim().toLowerCase(),
      repoUrl: isUp ? '' : repoUrlInput.value.trim(),
      branch: branchInput.value.trim() || 'main',
      mainFile: effectiveMain,
      plan: selectedPlan,
      envVars: collectEnv(wizEnvRows),
      githubToken: isUp ? '' : githubToken,
      zipFile: isUp ? selectedZipFile : null,
      accessPassword: accessPasswordInput.value,
      onProgress: (label) => { btn.textContent = label; }
    });
    closeDeployModal();
    showToast(`Deploying ${appNameInput.value.trim()}...`, 'ok');
    recordActivity(appNameInput.value.trim(), 'Initial deploy started');
    if (res?.id) {
      setTimeout(() => {
        if (allServers.some((s) => s.id === res.id)) {
          navigate('app', { appId: res.id, tab: 'overview' });
        }
      }, 600);
    }
  } catch (err) {
    if (err?.status === 402 && !billingState.isAdmin) {
      const ps = PLAN_SPECS[selectedPlan] || PLAN_SPECS.spark;
      deployPaymentMsg.textContent = err.message || `An active ${ps.label} (${ps.price}) plan is required to deploy.`;
      deployUpgradeBtn.textContent = `Upgrade to ${ps.label}`;
      deployPaymentBox.className = 'alert-box pay';
    } else {
      showWizError(err.message || 'Deployment failed.');
    }
  } finally {
    btn.disabled = false;
    btn.textContent = 'Deploy app';
  }
});

function openDeployModal(planOverride) {
  setSourceMode('github');
  selectAppType('node');
  selectedGhRepoFull = '';
  selectedZipFile = null;
  zipInput.value = '';
  document.getElementById('zipSelectedCard').classList.remove('show');
  repoUrlInput.value = '';
  branchInput.value = 'main';
  mainFileInput.value = 'index.js';
  appNameInput.value = '';
  subdomainInput.value = '';
  accessPasswordInput.value = '';
  document.getElementById('scanNotice').textContent = '';
  wizEnvRows.innerHTML = '';
  appendEnvRow(wizEnvRows);
  if (planOverride && ['spark', 'lodge', 'peak'].includes(planOverride.toLowerCase())) {
    selectedPlan = planOverride.toLowerCase();
    document.querySelectorAll('[data-plan]').forEach((x) => x.classList.toggle('selected', x.dataset.plan === selectedPlan));
  }
  if (githubToken) loadGhRepos();
  goToWizStep(1);
  deployModal.classList.add('open');
  deployModal.setAttribute('aria-hidden', 'false');
}

function closeDeployModal() {
  deployModal.classList.remove('open');
  deployModal.setAttribute('aria-hidden', 'true');
}

document.querySelectorAll('[data-open-create]').forEach((b) => b.addEventListener('click', () => openDeployModal()));
document.getElementById('closeDeployModal').addEventListener('click', closeDeployModal);
document.getElementById('cancelStep1').addEventListener('click', closeDeployModal);
deployModal.addEventListener('click', (e) => { if (e.target === deployModal) closeDeployModal(); });

// Keyboard shortcuts: Ctrl+K / Cmd+K and Escape
document.addEventListener('keydown', (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
    e.preventDefault();
    if (cmdModal.classList.contains('open')) closeCmdModal();
    else openCmdModal();
  } else if (e.key === 'Escape') {
    closeCmdModal();
    closeDeployModal();
    closeDeleteModal();
    closeAllDropdowns();
  }
});

// --- Auth Lifecycle ---
document.getElementById('signOutBtn').addEventListener('click', async () => {
  stopLiveStreams();
  if (unsubscribeServers) unsubscribeServers();
  await signOutUser();
  window.location.href = 'login.html';
});

onAuthChange((user) => {
  if (!user) {
    stopLiveStreams();
    if (unsubscribeServers) unsubscribeServers();
    window.location.href = `login.html${window.location.search || ''}`;
    return;
  }

  currentUser = user;
  const displayName = user.displayName || 'Personal';
  document.getElementById('workspaceNameLabel').textContent = displayName;
  document.getElementById('userAvatarBtn').textContent = displayName[0].toUpperCase();
  document.getElementById('menuUserName').textContent = displayName;
  document.getElementById('menuUserEmail').textContent = user.email || '';
  document.getElementById('dashRoot').style.opacity = '1';

  loadBillingStatus();
  checkBillingQueryBanner();
  renderErrorBadgesAndViews();

  if (unsubscribeServers) unsubscribeServers();
  let initialRouteHandled = false;
  unsubscribeServers = subscribeServers(
    user.uid,
    (servers) => {
      allServers = servers;
      if (!initialRouteHandled) {
        initialRouteHandled = true;
        handleHashRoute();
      } else {
        if (activeRoute === 'home') renderHomeView();
        else if (activeRoute === 'apps') renderAppsListView();
        else if (activeRoute === 'domains') renderDomainsView();
        else if (activeRoute === 'app') {
          if (!getActiveApp()) navigate('home');
          else {
            renderAppChrome();
            if (activeAppTab === 'overview' || activeAppTab === 'deployments') {
              applyDeployStatusToViews(getActiveApp(), latestDeployStatus || { status: getActiveApp().status, commit: getActiveApp().currentCommit });
            }
          }
        }
      }
    },
    (err) => {
      showToast(`Sync notice: ${err.message}`, 'err');
    }
  );

  const params = new URLSearchParams(window.location.search);
  const planParam = params.get('plan');
  if (planParam && ['spark', 'lodge', 'peak'].includes(planParam.toLowerCase())) {
    openDeployModal(planParam.toLowerCase());
  }
});
