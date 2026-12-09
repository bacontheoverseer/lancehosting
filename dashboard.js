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
  rollbackDeployment,
  fetchServerLogs,
  getTraces,
  getAnalytics,
  getSpeedInsights,
  getResources,
  updateFirewall,
  updateCdn,
  getServerEnv,
  updateServerEnv,
  addCustomDomain,
  removeCustomDomain,
  getBillingStatus,
  createBillingCheckout
} from './lance-backend.js';

// --- Global State ---
let currentUser = null;
let allServers = [];
let activeProjectId = null;
let activeTab = 'overview';
let unsubscribeServers = null;
let obsInterval = null;
let deployStatusTimer = null;
let deployStatusProjId = null;
let activeLogSocket = null;
let cachedTraces = [];
let billingState = { plan: 'free', status: 'inactive', isAdmin: false, loaded: false };

const PLAN_META = {
  spark: { label: 'Spark', price: '$2.50/mo', ramMb: 256, diskMb: 2048, specs: 'Spark · 256MB RAM · 2GB Disk · US Cloud' },
  lodge: { label: 'Lodge', price: '$3.50/mo', ramMb: 512, diskMb: 5120, specs: 'Lodge · 512MB RAM · 5GB Disk · US Cloud' },
  peak: { label: 'Peak', price: '$6.00/mo', ramMb: 1024, diskMb: 10240, specs: 'Peak · 1GB RAM · 10GB Disk · US Cloud' }
};

// Wizard State
let wizardStep = 1;
let sourceMode = 'github';
let selectedAppType = 'node'; // 'static' | 'node' | 'vite' | 'nextjs' | 'dockerfile'
let githubToken = getStoredGitHubToken();
let ghRepos = [];
let selectedGhRepoFull = '';
let selectedZipFile = null;
let selectedPlan = 'spark';
let detectedRuntime = 'Node.js';

const APP_TYPE_LABELS = {
  static: 'Static Site',
  node: 'Node.js / Bot',
  vite: 'Vite / React',
  nextjs: 'Next.js',
  dockerfile: 'Dockerfile'
};

function selectAppType(type) {
  const valid = ['static', 'node', 'vite', 'nextjs', 'dockerfile'].includes(type) ? type : 'node';
  selectedAppType = valid;
  detectedRuntime = APP_TYPE_LABELS[valid];
  const badge = document.getElementById('runtimeBadge');
  if (badge) badge.textContent = detectedRuntime;

  document.querySelectorAll('.apptype-opt').forEach((btn) => {
    btn.classList.toggle('selected', btn.dataset.apptype === valid);
  });

  const mainWrap = document.getElementById('mainFileFieldWrap');
  const mainInp = document.getElementById('mainFileInput');
  const portWrap = document.getElementById('containerPortFieldWrap');

  if (valid === 'node') {
    if (mainWrap) mainWrap.style.display = 'flex';
    if (portWrap) portWrap.style.display = 'none';
    if (mainInp && mainInp.value === 'index.html') mainInp.value = 'index.js';
  } else if (valid === 'dockerfile') {
    if (mainWrap) mainWrap.style.display = 'none';
    if (portWrap) portWrap.style.display = 'grid';
  } else {
    if (mainWrap) mainWrap.style.display = 'none';
    if (portWrap) portWrap.style.display = 'none';
    if (valid === 'static' && mainInp) mainInp.value = 'index.html';
  }
}

// --- Helpers ---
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
  const diff = Date.now() - ms;
  const mins = Math.floor(diff / 60000);
  if (mins < 1) return 'Just now';
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  return `${Math.floor(hrs / 24)}d ago`;
}

function fmtBytes(bytes) {
  const n = Number(bytes || 0);
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function fmtUptime(raw) {
  let s = Number(raw || 0);
  if (!s || s <= 0) return '0s';
  // Pterodactyl/Wings returns uptime in milliseconds; convert ms -> seconds
  if (s >= 1000) s = Math.floor(s / 1000);
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = Math.floor(s % 60);
  if (d > 0) return `${d}d ${h}h ${m}m`;
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return `${m}m ${sec}s`;
  return `${sec}s`;
}

function extractResources(data) {
  const src = (data && typeof data.resources === 'object' && data.resources) ? data.resources : (data || {});
  const cpu = Number(src.cpu_absolute ?? data?.cpu_absolute ?? src.cpuPercent ?? src.cpu ?? 0);
  const memBytes = Number(src.memory_bytes ?? data?.memory_bytes ?? src.memoryBytes ?? (src.memoryMb ? src.memoryMb * 1024 * 1024 : 0));
  const diskBytes = Number(src.disk_bytes ?? data?.disk_bytes ?? src.diskBytes ?? (src.diskMb ? src.diskMb * 1024 * 1024 : 0));
  const rxBytes = Number(src.network_rx_bytes ?? data?.network_rx_bytes ?? src.networkRxBytes ?? src.rxBytes ?? 0);
  const txBytes = Number(src.network_tx_bytes ?? data?.network_tx_bytes ?? src.networkTxBytes ?? src.txBytes ?? 0);
  const uptime = Number(src.uptime ?? data?.uptime ?? src.uptimeSeconds ?? 0);
  let state = String(data?.current_state ?? src.current_state ?? 'running').toLowerCase();
  if (state === 'starting' && (uptime > 0 || memBytes > 0)) {
    state = 'running';
  }
  return { state, cpu, memBytes, diskBytes, rxBytes, txBytes, uptime };
}

function statusMeta(raw) {
  const s = String(raw || 'provisioning').toLowerCase();
  const online = s === 'online' || s === 'running' || s === 'active';
  const err = s === 'error' || s === 'failed' || s === 'stopped' || s === 'offline';
  return {
    text: s,
    badgeClass: online ? 'online' : (err ? 'error' : 'provisioning'),
    dotClass: online ? 'dot-emerald' : 'dot-amber'
  };
}

function getActiveProject() {
  return allServers.find((s) => s.id === activeProjectId) || null;
}

function showPanelFeedback(msg, isErr = false) {
  const el = document.getElementById('panelFeedback');
  el.textContent = msg;
  el.className = `panel-feedback ${isErr ? 'err' : 'ok'}`;
}

function clearPanelFeedback() {
  const el = document.getElementById('panelFeedback');
  el.textContent = '';
  el.className = 'panel-feedback';
}

function stopLiveStreams() {
  if (obsInterval) {
    clearInterval(obsInterval);
    obsInterval = null;
  }
  if (deployStatusTimer) {
    clearTimeout(deployStatusTimer);
    deployStatusTimer = null;
  }
  deployStatusProjId = null;
  if (activeLogSocket) {
    try { activeLogSocket.close(); } catch {}
    activeLogSocket = null;
  }
}

// --- Routing: /dashboard <-> /dashboard/project/:id (via hash #/project/:id) ---
function readProjectFromHash() {
  const m = window.location.hash.match(/^#\/project\/([^/?]+)/);
  return m ? decodeURIComponent(m[1]) : null;
}

function navigateToOverview() {
  stopLiveStreams();
  activeProjectId = null;
  clearPanelFeedback();
  document.getElementById('projectView').classList.remove('active');
  document.getElementById('overviewView').style.display = 'block';
  document.getElementById('topbarSearchWrap').style.display = '';
  document.getElementById('mobileSidebarBtn').style.display = 'none';
  document.getElementById('projectSidebar').classList.remove('mobile-open');
  if (window.location.hash) {
    history.replaceState(null, '', window.location.pathname + window.location.search);
  }
}

function navigateToProject(projectId, tab = 'overview') {
  const proj = allServers.find((s) => s.id === projectId);
  if (!proj) return;
  activeProjectId = proj.id;
  clearPanelFeedback();

  document.getElementById('overviewView').style.display = 'none';
  document.getElementById('projectView').classList.add('active');
  document.getElementById('topbarSearchWrap').style.display = 'none';
  document.getElementById('mobileSidebarBtn').style.display = '';

  const targetHash = `#/project/${encodeURIComponent(proj.id)}`;
  if (window.location.hash !== targetHash) {
    history.pushState(null, '', targetHash);
  }

  renderProjectSwitcher();
  selectProjectTab(tab);
}

window.addEventListener('hashchange', () => {
  const id = readProjectFromHash();
  if (id && allServers.some((s) => s.id === id)) {
    if (activeProjectId !== id) navigateToProject(id, 'overview');
  } else if (!id && activeProjectId) {
    navigateToOverview();
  }
});

// --- 1. Main Dashboard Rendering ---
function renderOverview() {
  const filter = (document.getElementById('projectSearchInput').value || '').trim().toLowerCase();
  const filtered = allServers.filter((s) => {
    if (!filter) return true;
    const hay = `${s.name || ''} ${s.subdomain || ''} ${s.repoUrl || ''} ${s.plan || ''}`.toLowerCase();
    return hay.includes(filter);
  });

  // Summary bar
  const total = allServers.length;
  const onlineCount = allServers.filter((s) => ['online', 'running', 'active'].includes(String(s.status || '').toLowerCase())).length;

  document.getElementById('sumTotalNodes').textContent = String(total);
  document.getElementById('sumOnlineNodes').textContent = `${onlineCount} online`;
  document.getElementById('projectsCountMeta').textContent = `${filtered.length} ${filtered.length === 1 ? 'project' : 'projects'}`;

  const grid = document.getElementById('projectsGridContainer');
  if (filtered.length === 0) {
    grid.innerHTML = total === 0
      ? `<div class="empty-state">No projects deployed yet. Click <strong>+ Deploy a Node</strong> in the top bar to launch your first container.</div>`
      : `<div class="empty-state">No projects match "${esc(filter)}".</div>`;
    return;
  }

  grid.innerHTML = `<div class="projects-grid">${filtered.map((s) => {
    const st = statusMeta(s.status);
    const liveUrl = s.url || (s.subdomain ? `https://${s.subdomain}.lancehost.space` : '');
    const sourceText = s.sourceType === 'upload' || !s.repoUrl
      ? 'Uploaded Archive'
      : `${s.repoUrl.replace(/^https?:\/\/(www\.)?github\.com\//i, '')} (${s.branch || 'main'})`;

    return `
      <article class="ui-sheet project-card" data-open-project="${esc(s.id)}">
        <div class="project-card-top">
          <div class="project-title-row">
            <span class="${st.dotClass}"></span>
            <span class="project-title">${esc(s.name || s.subdomain || 'Untitled')}</span>
          </div>
          <span class="plan-pill">${esc(s.plan || 'spark')}</span>
        </div>

        ${liveUrl
          ? `<a class="project-url" href="${esc(liveUrl)}" target="_blank" rel="noopener">${esc(liveUrl)} &#8599;</a>`
          : `<span class="project-url">Provisioning URL...</span>`}

        <div class="project-foot">
          <span class="mono" style="overflow: hidden; text-overflow: ellipsis; white-space: nowrap;">${esc(sourceText)}</span>
          <span class="status-badge ${st.badgeClass}">${esc(st.text)}</span>
        </div>
      </article>
    `;
  }).join('')}</div>`;

  grid.querySelectorAll('[data-open-project]').forEach((card) => {
    card.addEventListener('click', (e) => {
      if (e.target.closest('a, button')) return;
      navigateToProject(card.dataset.openProject, 'overview');
    });
  });
}

document.getElementById('projectSearchInput').addEventListener('input', renderOverview);

// --- 2. Project Sidebar & Tab Switching ---
function renderProjectSwitcher() {
  const sel = document.getElementById('projectSwitcher');
  sel.innerHTML = allServers.map((s) =>
    `<option value="${esc(s.id)}" ${s.id === activeProjectId ? 'selected' : ''}>${esc(s.name || s.subdomain)}</option>`
  ).join('');
}

document.getElementById('projectSwitcher').addEventListener('change', (e) => {
  navigateToProject(e.target.value, activeTab);
});

document.getElementById('backToDashBtn').addEventListener('click', navigateToOverview);
document.getElementById('mobileSidebarBtn').addEventListener('click', () => {
  document.getElementById('projectSidebar').classList.toggle('mobile-open');
});

function selectProjectTab(tabName) {
  stopLiveStreams();
  clearPanelFeedback();
  activeTab = tabName;

  document.querySelectorAll('.side-tab').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.tab === tabName);
  });
  document.querySelectorAll('.tab-pane').forEach((pane) => {
    pane.classList.toggle('active', pane.id === `tab-${tabName}`);
  });
  document.getElementById('projectSidebar').classList.remove('mobile-open');

  const proj = getActiveProject();
  if (!proj) return;

  switch (tabName) {
    case 'overview': loadOverviewTab(proj); break;
    case 'deployments': loadDeploymentsTab(proj); break;
    case 'ci': loadCiTab(proj); break;
    case 'logs': connectLiveLogs(proj); break;
    case 'traces': loadTracesTab(proj); break;
    case 'analytics': loadAnalyticsTab(proj); break;
    case 'speed': loadSpeedTab(proj); break;
    case 'observability': startObservabilityPolling(proj); break;
    case 'firewall': loadFirewallTab(proj); break;
    case 'cdn': loadCdnTab(proj); break;
    case 'env': loadEnvTab(proj); break;
    case 'domains': loadDomainsTab(proj); break;
  }
}

document.querySelectorAll('.side-tab').forEach((btn) => {
  btn.addEventListener('click', () => selectProjectTab(btn.dataset.tab));
});
document.querySelectorAll('[data-jump-tab]').forEach((btn) => {
  btn.addEventListener('click', () => selectProjectTab(btn.dataset.jumpTab));
});

// --- TAB 1: OVERVIEW ---
function renderRunningCommit(commit) {
  const badge = document.getElementById('ovCommitBadge');
  const shaEl = document.getElementById('ovCommitSha');
  const msgEl = document.getElementById('ovCommitMsg');
  const authorEl = document.getElementById('ovCommitAuthor');
  if (!badge) return;

  if (commit && commit.sha) {
    const shortSha = String(commit.sha).trim().slice(0, 7);
    shaEl.textContent = shortSha;
    shaEl.title = String(commit.sha);
    msgEl.textContent = commit.message ? String(commit.message).split('\n')[0] : '';
    msgEl.title = commit.message ? String(commit.message) : '';
    authorEl.textContent = commit.author ? `· ${commit.author}` : '';
    badge.style.display = 'inline-flex';
  } else {
    badge.style.display = 'none';
  }
}

function renderDeployStatus(data) {
  const pill = document.getElementById('deployStatusPill');
  const term = document.getElementById('deployLogsTerminal');
  const st = String(data?.status || '').trim().toLowerCase();

  if (pill) {
    if (['cloning', 'scanning', 'building', 'starting'].includes(st)) {
      pill.className = 'deploy-status-pill ds-building';
      pill.innerHTML = `<span class="deploy-spinner"></span><span>${esc(st)}</span>`;
    } else if (st === 'ready') {
      pill.className = 'deploy-status-pill ds-ready';
      pill.innerHTML = `<span class="dot-emerald"></span><span>ready</span>`;
    } else if (st === 'failed') {
      pill.className = 'deploy-status-pill ds-failed';
      pill.innerHTML = `<span class="dot-red"></span><span>failed</span>`;
    } else {
      pill.className = 'deploy-status-pill ds-idle';
      pill.textContent = st || 'idle';
    }
  }

  if (data?.commit?.sha) {
    renderRunningCommit(data.commit);
  }

  if (term) {
    const rawLogs = Array.isArray(data?.logs) ? data.logs.join('\n') : String(data?.logs ?? '');
    const cleanLogs = rawLogs.replace(/\x1b\[[0-9;]*[a-zA-Z]/g, '');
    const isNearBottom = (term.scrollHeight - term.scrollTop - term.clientHeight) < 48;
    const prevText = term.textContent;
    const nextText = cleanLogs.trim() ? cleanLogs : (
      ['cloning', 'scanning', 'building', 'starting'].includes(st)
        ? `[lance] Status: ${st}... waiting for build output...\n`
        : '[lance] No build logs available yet.\n'
    );
    if (prevText !== nextText) {
      term.textContent = nextText;
      if (isNearBottom || prevText.startsWith('Fetching latest build logs')) {
        term.scrollTop = term.scrollHeight;
      }
    }
  }
}

async function pollDeployStatusOnce(proj) {
  const reqId = proj.id;
  try {
    const data = await getDeployStatus(reqId);
    if (activeProjectId !== reqId || activeTab !== 'overview') return;
    renderDeployStatus(data);

    const st = String(data?.status || '').trim().toLowerCase();
    if (st && st !== 'ready' && st !== 'failed') {
      deployStatusTimer = setTimeout(() => {
        const cur = getActiveProject();
        if (cur && cur.id === reqId && activeTab === 'overview') {
          pollDeployStatusOnce(cur);
        }
      }, 2000);
    }
  } catch (err) {
    if (activeProjectId !== reqId || activeTab !== 'overview') return;
    const pill = document.getElementById('deployStatusPill');
    const term = document.getElementById('deployLogsTerminal');
    if (pill) {
      pill.className = 'deploy-status-pill ds-idle';
      pill.textContent = 'unavailable';
    }
    if (term && term.textContent.startsWith('Fetching latest build logs')) {
      term.textContent = `[lance] Could not load deploy status: ${err.message}\n`;
    }
  }
}

function startDeployStatusPolling(proj, forceReset = false) {
  if (!forceReset && deployStatusProjId === proj.id) return;
  if (deployStatusTimer) {
    clearTimeout(deployStatusTimer);
    deployStatusTimer = null;
  }
  deployStatusProjId = proj.id;
  const pill = document.getElementById('deployStatusPill');
  const term = document.getElementById('deployLogsTerminal');
  if (pill) {
    pill.className = 'deploy-status-pill ds-idle';
    pill.textContent = 'Checking...';
  }
  if (term) {
    term.textContent = 'Fetching latest build logs...';
  }
  pollDeployStatusOnce(proj);
}

document.getElementById('refreshDeployStatusBtn').addEventListener('click', () => {
  const p = getActiveProject();
  if (p) startDeployStatusPolling(p, true);
});

async function loadOverviewTab(proj) {
  const st = statusMeta(proj.status);
  const liveUrl = proj.url || (proj.subdomain ? `https://${proj.subdomain}.lancehost.space` : '');
  const plan = String(proj.plan || 'spark').toLowerCase();

  document.getElementById('ovName').textContent = proj.name || proj.subdomain;
  document.getElementById('ovPlan').textContent = plan;
  document.getElementById('ovStatusBadge').className = `status-badge ${st.badgeClass}`;
  document.getElementById('ovStatusDot').className = st.dotClass;
  document.getElementById('ovStatusText').textContent = st.text;
  document.getElementById('ovSub').textContent = liveUrl || 'Provisioning...';
  document.getElementById('ovVisitBtn').href = liveUrl || '#';
  document.getElementById('ovFrameUrl').textContent = (liveUrl || '').replace(/^https?:\/\//, '');

  if (proj.currentCommit?.sha) {
    renderRunningCommit(proj.currentCommit);
  } else if (deployStatusProjId !== proj.id) {
    renderRunningCommit(null);
  }
  startDeployStatusPolling(proj, false);

  const iframe = document.getElementById('ovPreviewIframe');
  if (liveUrl) {
    if (iframe.dataset.loadedUrl !== liveUrl) {
      iframe.src = liveUrl;
      iframe.dataset.loadedUrl = liveUrl;
    }
  } else {
    iframe.removeAttribute('src');
    delete iframe.dataset.loadedUrl;
  }

  const domLink = document.getElementById('ovDomainLink');
  domLink.textContent = liveUrl || 'Pending';
  domLink.href = liveUrl || '#';

  const repoLink = document.getElementById('ovRepoLink');
  if (proj.repoUrl) {
    repoLink.textContent = proj.repoUrl.replace(/^https?:\/\/(www\.)?github\.com\//i, '');
    repoLink.href = proj.repoUrl;
  } else {
    repoLink.textContent = 'Uploaded Archive';
    repoLink.removeAttribute('href');
  }

  document.getElementById('ovEntry').textContent = `${proj.branch || 'main'} · ${proj.mainFile || 'index.js'}`;
  document.getElementById('ovSpecs').textContent = (PLAN_META[plan] || PLAN_META.spark).specs;

  // Fetch mini Observability + Analytics in parallel
  document.getElementById('miniCpu').textContent = '—';
  document.getElementById('miniRam').textContent = '—';
  document.getElementById('miniReqs').textContent = '—';
  document.getElementById('miniVisitors').textContent = '—';

  const reqProjId = proj.id;
  getResources(proj.id).then((raw) => {
    if (activeProjectId !== reqProjId) return;
    const m = extractResources(raw);
    document.getElementById('miniCpu').textContent = `${m.cpu.toFixed(1)}%`;
    document.getElementById('miniRam').textContent = fmtBytes(m.memBytes);
    if (m.state === 'running') {
      document.getElementById('ovStatusBadge').className = 'status-badge online';
      document.getElementById('ovStatusDot').className = 'dot-emerald';
      document.getElementById('ovStatusText').textContent = 'online';
    }
  }).catch(() => {});

  getAnalytics(proj.id).then((a) => {
    if (activeProjectId !== reqProjId) return;
    document.getElementById('miniReqs').textContent = String(a.totalRequests ?? a.requests ?? 0);
    document.getElementById('miniVisitors').textContent = String(a.uniqueVisitors ?? a.visitors ?? 0);
  }).catch(() => {});
}

// Power Controls (Start, Stop, Restart, Kill -> { signal })
document.querySelectorAll('[data-signal]').forEach((btn) => {
  btn.addEventListener('click', async () => {
    const proj = getActiveProject();
    if (!proj) return;
    const signal = btn.dataset.signal;
    clearPanelFeedback();
    btn.disabled = true;
    const orig = btn.textContent;
    btn.textContent = `${orig}...`;
    try {
      await sendServerPower(proj.id, signal);
      showPanelFeedback(`Sent "${signal}" signal to ${proj.name || proj.subdomain}.`);
    } catch (err) {
      showPanelFeedback(err.message || `Failed to send ${signal}.`, true);
    } finally {
      btn.disabled = false;
      btn.textContent = orig;
    }
  });
});

async function triggerRedeploy(btn) {
  const proj = getActiveProject();
  if (!proj) return;
  clearPanelFeedback();
  btn.disabled = true;
  const orig = btn.textContent;
  btn.textContent = 'Redeploying...';
  try {
    await redeployServer(proj.id);
    showPanelFeedback(`Redeploy triggered for ${proj.name || proj.subdomain}.`);
    if (activeTab === 'deployments') loadDeploymentsTab(proj);
    if (activeTab === 'overview') startDeployStatusPolling(proj, true);
  } catch (err) {
    showPanelFeedback(err.message || 'Redeploy failed.', true);
  } finally {
    btn.disabled = false;
    btn.textContent = orig;
  }
}

document.getElementById('ovRedeployBtn').addEventListener('click', (e) => triggerRedeploy(e.currentTarget));
document.getElementById('depRedeployBtn').addEventListener('click', (e) => triggerRedeploy(e.currentTarget));

// Delete Project Modal
const deleteModal = document.getElementById('deleteModal');
document.getElementById('openDeleteModalBtn').addEventListener('click', () => {
  const proj = getActiveProject();
  if (!proj) return;
  document.getElementById('deleteModalTitle').textContent = `Delete "${proj.name || proj.subdomain}"?`;
  deleteModal.classList.add('open');
  deleteModal.setAttribute('aria-hidden', 'false');
});
function closeDeleteModal() {
  deleteModal.classList.remove('open');
  deleteModal.setAttribute('aria-hidden', 'true');
}
document.getElementById('closeDeleteModal').addEventListener('click', closeDeleteModal);
document.getElementById('cancelDeleteBtn').addEventListener('click', closeDeleteModal);
deleteModal.addEventListener('click', (e) => {
  if (e.target === deleteModal) closeDeleteModal();
});
document.getElementById('confirmDeleteBtn').addEventListener('click', async () => {
  const proj = getActiveProject();
  if (!proj) return;
  stopLiveStreams();
  const btn = document.getElementById('confirmDeleteBtn');
  btn.disabled = true;
  btn.textContent = 'Deleting...';
  try {
    await deleteServer(proj.id, proj.subdomain);
    // Immediately remove from local UI state so it vanishes right away
    allServers = allServers.filter((s) => s.id !== proj.id);
    closeDeleteModal();
    navigateToOverview();
    renderOverview();
  } catch (err) {
    closeDeleteModal();
    showPanelFeedback(err.message || 'Could not delete project.', true);
  } finally {
    btn.disabled = false;
    btn.textContent = 'Delete Project';
  }
});

// --- TAB 2: DEPLOYMENTS ---
async function loadDeploymentsTab(proj) {
  const box = document.getElementById('deploymentsContainer');
  box.innerHTML = `<div class="empty-state" style="border: none;">Loading deployments...</div>`;
  try {
    const res = await getDeployments(proj.id);
    const list = Array.isArray(res) ? res : (res.deployments || []);
    if (list.length === 0) {
      box.innerHTML = `<div class="empty-state" style="border: none;">No deployments recorded yet.</div>`;
      return;
    }
    box.innerHTML = `
      <table class="data-table">
        <thead>
          <tr><th>Type</th><th>Branch</th><th>Commit</th><th>Status</th><th>Time</th><th>Action</th></tr>
        </thead>
        <tbody>
          ${list.map((d) => {
            const st = statusMeta(d.status || 'online');
            const sha = d.commitSha || d.sha || '';
            const shortSha = sha ? sha.slice(0, 7) : '—';
            return `
              <tr>
                <td><span class="type-pill">${esc(d.type || 'initial')}</span></td>
                <td class="mono">${esc(d.branch || proj.branch || 'main')}</td>
                <td><span class="mono">${esc(shortSha)}</span> <span style="color: var(--gray-500); margin-left: 6px;">${esc(d.commitMessage || d.message || '')}</span></td>
                <td><span class="status-badge ${st.badgeClass}">${esc(st.text)}</span></td>
                <td style="color: var(--gray-500);">${esc(fmtRelative(d.createdAt || d.timestamp))}</td>
                <td>${sha ? `<button type="button" class="ui-button ui-button-secondary ui-button-sm" data-rollback="${esc(sha)}">Instant Rollback</button>` : '—'}</td>
              </tr>
            `;
          }).join('')}
        </tbody>
      </table>
    `;

    box.querySelectorAll('[data-rollback]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        clearPanelFeedback();
        btn.disabled = true;
        btn.textContent = 'Rolling back...';
        try {
          await rollbackDeployment(proj.id, btn.dataset.rollback);
          showPanelFeedback(`Rollback to ${btn.dataset.rollback.slice(0, 7)} initiated.`);
          loadDeploymentsTab(proj);
        } catch (err) {
          showPanelFeedback(err.message || 'Rollback failed.', true);
          btn.disabled = false;
          btn.textContent = 'Instant Rollback';
        }
      });
    });
  } catch (err) {
    box.innerHTML = `<div class="empty-state" style="border: none;">Could not load deployments: ${esc(err.message)}</div>`;
  }
}
document.getElementById('refreshDeploymentsBtn').addEventListener('click', () => {
  const p = getActiveProject(); if (p) loadDeploymentsTab(p);
});

// --- TAB 3: CI (AUTO-DEPLOY) ---
function loadCiTab(proj) {
  document.getElementById('ciWebhookUrl').value = `https://api.lancehost.space/api/webhooks/github/${proj.id}`;
}
document.getElementById('copyWebhookBtn').addEventListener('click', (e) => {
  navigator.clipboard?.writeText(document.getElementById('ciWebhookUrl').value);
  e.target.textContent = 'Copied';
  setTimeout(() => { e.target.textContent = 'Copy'; }, 1500);
});

// --- TAB 4: LOGS (LIVE WEBSOCKET CONSOLE) ---
function setWsStatus(state) {
  const text = document.getElementById('wsStatusText');
  const dot = document.getElementById('wsStatusDot');
  const badge = document.getElementById('wsStatusBadge');
  if (state === 'connected') {
    text.textContent = 'Connected'; dot.className = 'dot-emerald'; badge.className = 'status-badge online';
  } else if (state === 'connecting') {
    text.textContent = 'Connecting...'; dot.className = 'dot-amber'; badge.className = 'status-badge provisioning';
  } else {
    text.textContent = 'Disconnected'; dot.className = 'dot-amber'; badge.className = 'status-badge error';
  }
}

async function connectLiveLogs(proj) {
  stopLiveStreams();
  const term = document.getElementById('liveTerminal');
  term.textContent = '[lance] Fetching container logs...\n';
  setWsStatus('connecting');

  try {
    const creds = await fetchServerLogs(proj.id);

    // Plain-text / Dockerfile logs response: { logs: "..." }
    if (creds && creds.logs !== undefined) {
      const raw = Array.isArray(creds.logs) ? creds.logs.join('\n') : String(creds.logs || '');
      const clean = raw.replace(/\x1b\[[0-9;]*[a-zA-Z]/g, '');
      term.textContent = clean.trim() ? clean : '[lance] No log output yet.\n';
      term.scrollTop = term.scrollHeight;
      const text = document.getElementById('wsStatusText');
      const dot = document.getElementById('wsStatusDot');
      const badge = document.getElementById('wsStatusBadge');
      text.textContent = 'Docker Logs';
      dot.className = 'dot-emerald';
      badge.className = 'status-badge online';
      return;
    }

    if (!creds.socket || !creds.token) {
      term.textContent += `[lance] Backend did not return logs or socket credentials.\n`;
      setWsStatus('disconnected');
      return;
    }

    const ws = new WebSocket(creds.socket);
    activeLogSocket = ws;

    ws.onopen = () => {
      setWsStatus('connected');
      term.textContent += `[lance] Connected. Authenticating...\n`;
      ws.send(JSON.stringify({ event: 'auth', args: [creds.token] }));
    };

    ws.onmessage = (evt) => {
      let msg;
      try { msg = JSON.parse(evt.data); } catch { msg = null; }
      if (msg?.event === 'auth success') {
        term.textContent += `[lance] Authenticated. Streaming live output...\n`;
      } else if (msg?.event === 'console output') {
        const line = Array.isArray(msg.args) ? msg.args.join(' ') : String(msg.args || '');
        // Strip ANSI escape codes cleanly
        const clean = line.replace(/\x1b\[[0-9;]*[a-zA-Z]/g, '');
        term.textContent += clean + (clean.endsWith('\n') ? '' : '\n');
      } else if (typeof evt.data === 'string' && !msg) {
        term.textContent += evt.data + '\n';
      }
      term.scrollTop = term.scrollHeight;
    };

    ws.onerror = () => {
      setWsStatus('disconnected');
      term.textContent += `[lance] WebSocket error.\n`;
    };

    ws.onclose = () => {
      if (activeLogSocket === ws) {
        setWsStatus('disconnected');
        term.textContent += `[lance] Console connection closed.\n`;
      }
    };
  } catch (err) {
    setWsStatus('disconnected');
    term.textContent += `[lance] Error: ${err.message}\n`;
  }
}

document.getElementById('reconnectLogsBtn').addEventListener('click', () => {
  const p = getActiveProject(); if (p) connectLiveLogs(p);
});
document.getElementById('clearLogsBtn').addEventListener('click', () => {
  document.getElementById('liveTerminal').textContent = '';
});

// --- TAB 5: TRACES ---
function renderTracesTable() {
  const box = document.getElementById('tracesContainer');
  const q = (document.getElementById('traceFilterInput').value || '').trim().toLowerCase();
  const rows = cachedTraces.filter((t) => {
    if (!q) return true;
    return `${t.method || ''} ${t.path || ''} ${t.status || t.statusCode || ''} ${t.clientIp || t.ip || ''}`.toLowerCase().includes(q);
  });

  if (rows.length === 0) {
    box.innerHTML = `<div class="empty-state" style="border: none;">No HTTP traces recorded yet.</div>`;
    return;
  }

  box.innerHTML = `
    <table class="data-table">
      <thead>
        <tr><th>Time</th><th>Method</th><th>Path</th><th>Status</th><th>Total</th><th>Origin</th><th>Client IP</th></tr>
      </thead>
      <tbody>
        ${rows.map((t) => {
          const code = Number(t.status ?? t.statusCode ?? 200);
          const codeClass = code >= 500 ? 'code-5xx' : (code >= 400 ? 'code-4xx' : (code >= 300 ? 'code-3xx' : 'code-2xx'));
          return `
            <tr>
              <td style="color: var(--gray-500);">${esc(fmtRelative(t.timestamp || t.time))}</td>
              <td class="mono" style="font-weight: 600;">${esc(t.method || 'GET')}</td>
              <td class="mono">${esc(t.path || '/')}</td>
              <td><span class="code-pill ${codeClass}">${code}</span></td>
              <td class="mono">${esc(t.totalDurationMs ?? t.durationMs ?? t.duration ?? 0)} ms</td>
              <td class="mono">${esc(t.originDurationMs ?? t.originMs ?? 0)} ms</td>
              <td class="mono" style="color: var(--gray-500);">${esc(t.clientIp || t.ip || '—')}</td>
            </tr>
          `;
        }).join('')}
      </tbody>
    </table>
  `;
}

async function loadTracesTab(proj) {
  document.getElementById('tracesContainer').innerHTML = `<div class="empty-state" style="border: none;">Loading traces...</div>`;
  try {
    const res = await getTraces(proj.id);
    cachedTraces = Array.isArray(res) ? res : (res.traces || []);
    renderTracesTable();
  } catch (err) {
    document.getElementById('tracesContainer').innerHTML = `<div class="empty-state" style="border: none;">Could not load traces: ${esc(err.message)}</div>`;
  }
}
document.getElementById('traceFilterInput').addEventListener('input', renderTracesTable);
document.getElementById('refreshTracesBtn').addEventListener('click', () => {
  const p = getActiveProject(); if (p) loadTracesTab(p);
});

// --- TAB 6: ANALYTICS ---
async function loadAnalyticsTab(proj) {
  document.getElementById('topPathsContainer').innerHTML = `<div class="empty-state" style="border: none;">Loading analytics...</div>`;
  try {
    const a = await getAnalytics(proj.id);
    const sc = a.statusCodes || a.statusBreakdown || {};
    document.getElementById('anTotalReqs').textContent = String(a.totalRequests ?? a.requests ?? 0);
    document.getElementById('anUnique').textContent = String(a.uniqueVisitors ?? a.visitors ?? 0);
    document.getElementById('anOkCodes').textContent = `${sc['2xx'] ?? sc.s2xx ?? 0} / ${sc['3xx'] ?? sc.s3xx ?? 0}`;
    document.getElementById('anErrCodes').textContent = `${sc['4xx'] ?? sc.s4xx ?? 0} / ${sc['5xx'] ?? sc.s5xx ?? 0}`;

    const paths = a.topPaths || [];
    const box = document.getElementById('topPathsContainer');
    if (!paths.length) {
      box.innerHTML = `<div class="empty-state" style="border: none;">No path data yet.</div>`;
      return;
    }
    box.innerHTML = `
      <table class="data-table">
        <thead><tr><th>Path</th><th style="text-align: right;">Requests</th></tr></thead>
        <tbody>
          ${paths.map((p) => `<tr><td class="mono">${esc(p.path)}</td><td class="mono" style="text-align: right;">${esc(p.count ?? p.requests ?? 0)}</td></tr>`).join('')}
        </tbody>
      </table>
    `;
  } catch (err) {
    document.getElementById('topPathsContainer').innerHTML = `<div class="empty-state" style="border: none;">Could not load analytics: ${esc(err.message)}</div>`;
  }
}
document.getElementById('refreshAnalyticsBtn').addEventListener('click', () => {
  const p = getActiveProject(); if (p) loadAnalyticsTab(p);
});

// --- TAB 7: SPEED INSIGHTS ---
async function loadSpeedTab(proj) {
  try {
    const s = await getSpeedInsights(proj.id);
    const samples = Number(s?.samples ?? s?.count ?? 0);
    const avg = Number(s?.avgMs ?? s?.avg ?? s?.average ?? 0);
    const p50 = Number(s?.p50Ms ?? s?.p50 ?? s?.median ?? 0);
    const p95 = Number(s?.p95Ms ?? s?.p95 ?? 0);

    if (samples > 0) {
      document.getElementById('spdAvg').textContent = `${Math.round(avg)} ms`;
      document.getElementById('spdP50').textContent = `${Math.round(p50)} ms`;
      document.getElementById('spdP95').textContent = `${Math.round(p95)} ms`;
      document.getElementById('spdSamples').textContent = samples.toLocaleString();
    } else {
      document.getElementById('spdAvg').textContent = '0 ms';
      document.getElementById('spdP50').textContent = '0 ms';
      document.getElementById('spdP95').textContent = '0 ms';
      document.getElementById('spdSamples').textContent = '0 (no traffic yet)';
    }
  } catch (err) {
    showPanelFeedback(`Could not load speed insights: ${err.message}`, true);
  }
}
document.getElementById('refreshSpeedBtn').addEventListener('click', () => {
  const p = getActiveProject(); if (p) loadSpeedTab(p);
});

// --- TAB 8: OBSERVABILITY (5s polling) ---
async function pollResourcesOnce(proj) {
  const plan = String(proj.plan || 'spark').toLowerCase();
  const planInfo = PLAN_META[plan] || PLAN_META.spark;
  const ramLimitMb = planInfo.ramMb;
  const diskLimitMb = planInfo.diskMb;
  try {
    const raw = await getResources(proj.id);
    const m = extractResources(raw);
    const ramMb = m.memBytes / (1024 * 1024);
    const diskMb = m.diskBytes / (1024 * 1024);

    const statePill = document.getElementById('obsStatePill');
    if (statePill) {
      const isUp = m.state === 'running';
      statePill.innerHTML = `<span class="${isUp ? 'dot-emerald' : 'dot-amber'}"></span>${esc(m.state)} · Polling 5s`;
    }

    document.getElementById('obsCpuText').textContent = `${m.cpu.toFixed(1)}%`;
    document.getElementById('obsCpuBar').style.width = `${Math.min(100, Math.max(0, m.cpu))}%`;

    document.getElementById('obsRamText').textContent = `${fmtBytes(m.memBytes)} / ${ramLimitMb} MB`;
    document.getElementById('obsRamBar').style.width = `${Math.min(100, Math.max(0, (ramMb / ramLimitMb) * 100))}%`;

    document.getElementById('obsDiskText').textContent = `${fmtBytes(m.diskBytes)} / ${diskLimitMb} MB`;
    document.getElementById('obsDiskBar').style.width = `${Math.min(100, Math.max(0, (diskMb / diskLimitMb) * 100))}%`;

    document.getElementById('obsNetText').textContent = `${fmtBytes(m.rxBytes)} ↓ / ${fmtBytes(m.txBytes)} ↑`;
    document.getElementById('obsUptimeText').textContent = fmtUptime(m.uptime);
  } catch (err) {
    document.getElementById('obsCpuText').textContent = 'Unavailable';
  }
}

function startObservabilityPolling(proj) {
  pollResourcesOnce(proj);
  obsInterval = setInterval(() => {
    const cur = getActiveProject();
    if (cur && activeTab === 'observability') pollResourcesOnce(cur);
  }, 5000);
}

// --- TAB 9: FIREWALL ---
function loadFirewallTab(proj) {
  const fw = proj.firewall || {};
  document.getElementById('fwRateLimit').value = fw.rateLimit ?? 0;
  const ips = Array.isArray(fw.allowIps) ? fw.allowIps.join('\n') : (fw.allowIps || '');
  document.getElementById('fwAllowIps').value = ips;
}

document.getElementById('firewallForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const proj = getActiveProject();
  if (!proj) return;
  clearPanelFeedback();
  const btn = document.getElementById('saveFirewallBtn');
  btn.disabled = true;
  btn.textContent = 'Saving...';
  try {
    const rateLimit = Math.max(0, Number(document.getElementById('fwRateLimit').value) || 0);
    const allowIps = document.getElementById('fwAllowIps').value
      .split(/[\n,]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    await updateFirewall(proj.id, { rateLimit, allowIps });
    showPanelFeedback('Firewall settings saved.');
  } catch (err) {
    showPanelFeedback(err.message || 'Could not save firewall settings.', true);
  } finally {
    btn.disabled = false;
    btn.textContent = 'Save Firewall Settings';
  }
});

// --- TAB 10: CDN ---
function loadCdnTab(proj) {
  const toggle = document.getElementById('cdnCompressionToggle');
  toggle.checked = Boolean(proj.cdn?.compression ?? proj.compression ?? true);
}

document.getElementById('cdnCompressionToggle').addEventListener('change', async (e) => {
  const proj = getActiveProject();
  if (!proj) return;
  clearPanelFeedback();
  try {
    await updateCdn(proj.id, { compression: e.target.checked });
    showPanelFeedback(`Gzip / Brotli compression ${e.target.checked ? 'enabled' : 'disabled'}.`);
  } catch (err) {
    e.target.checked = !e.target.checked;
    showPanelFeedback(err.message || 'Could not update CDN settings.', true);
  }
});

// --- TAB 11: ENVIRONMENT VARIABLES ---
function appendEnvRow(container, key = '', val = '') {
  const row = document.createElement('div');
  row.className = 'env-row';
  row.innerHTML = `
    <input type="text" class="env-key" placeholder="KEY" value="${esc(key)}" autocomplete="off" />
    <input type="password" class="env-val" placeholder="VALUE" value="${esc(val)}" autocomplete="off" />
    <button type="button" class="icon-btn env-eye" title="Show/hide" aria-label="Show or hide">
      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/></svg>
    </button>
    <button type="button" class="icon-btn danger env-del" title="Remove" aria-label="Remove">
      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14H6L5 6"/></svg>
    </button>
  `;
  row.querySelector('.env-eye').addEventListener('click', () => {
    const inp = row.querySelector('.env-val');
    inp.type = inp.type === 'password' ? 'text' : 'password';
  });
  row.querySelector('.env-del').addEventListener('click', () => row.remove());
  container.appendChild(row);
}

function collectEnvFrom(container) {
  const out = {};
  container.querySelectorAll('.env-row').forEach((row) => {
    const k = row.querySelector('.env-key').value.trim();
    const v = row.querySelector('.env-val').value;
    if (k) out[k] = v;
  });
  return out;
}

async function loadEnvTab(proj) {
  const box = document.getElementById('projEnvRows');
  box.innerHTML = `<div class="empty-state" style="border: none; padding: 18px;">Loading environment variables...</div>`;
  try {
    const res = await getServerEnv(proj.id);
    const vars = res.envVars || res || {};
    box.innerHTML = '';
    const entries = Object.entries(vars);
    if (!entries.length) appendEnvRow(box);
    else entries.forEach(([k, v]) => appendEnvRow(box, k, v));
  } catch {
    box.innerHTML = '';
    const fallback = Object.entries(proj.envVars || {});
    if (!fallback.length) appendEnvRow(box);
    else fallback.forEach(([k, v]) => appendEnvRow(box, k, v));
  }
}

document.getElementById('projAddEnvBtn').addEventListener('click', () => {
  appendEnvRow(document.getElementById('projEnvRows'));
});

document.getElementById('projSaveEnvBtn').addEventListener('click', async (e) => {
  const proj = getActiveProject();
  if (!proj) return;
  clearPanelFeedback();
  const btn = e.currentTarget;
  btn.disabled = true;
  btn.textContent = 'Saving...';
  try {
    await updateServerEnv(proj.id, collectEnvFrom(document.getElementById('projEnvRows')));
    showPanelFeedback('Environment variables saved.');
  } catch (err) {
    showPanelFeedback(err.message || 'Could not save environment variables.', true);
  } finally {
    btn.disabled = false;
    btn.textContent = 'Save Changes';
  }
});

// --- TAB 12: DOMAINS ---
function loadDomainsTab(proj) {
  const primary = proj.url || `https://${proj.subdomain}.lancehost.space`;
  const customs = Array.isArray(proj.domains) ? proj.domains : (Array.isArray(proj.customDomains) ? proj.customDomains : []);
  const listEl = document.getElementById('projDomainList');

  listEl.innerHTML = `
    <div class="domain-row">
      <div><a href="${esc(primary)}" target="_blank" rel="noopener" class="mono" style="color: var(--gray-950); font-weight: 500; text-decoration: none;">${esc(primary)}</a> <span style="color: var(--gray-500); margin-left: 6px;">Primary</span></div>
      <span class="status-badge online"><span class="dot-emerald"></span>Default</span>
    </div>
    ${customs.map((d) => `
      <div class="domain-row">
        <span class="mono">${esc(d)}</span>
        <button type="button" class="ui-button btn-danger-outline ui-button-sm" data-rm-dom="${esc(d)}">Remove</button>
      </div>
    `).join('')}
  `;

  listEl.querySelectorAll('[data-rm-dom]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      clearPanelFeedback();
      btn.disabled = true;
      try {
        await removeCustomDomain(proj.id, btn.dataset.rmDom);
        showPanelFeedback(`Removed ${btn.dataset.rmDom}.`);
      } catch (err) {
        showPanelFeedback(err.message || 'Could not remove domain.', true);
        btn.disabled = false;
      }
    });
  });
}

document.getElementById('addDomainBtn').addEventListener('click', async (e) => {
  const proj = getActiveProject();
  const inp = document.getElementById('newDomainInput');
  const domain = inp.value.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '');
  if (!proj || !domain) return;
  clearPanelFeedback();
  const btn = e.currentTarget;
  btn.disabled = true;
  btn.textContent = 'Adding...';
  try {
    await addCustomDomain(proj.id, domain);
    inp.value = '';
    showPanelFeedback(`Added ${domain}. Point its A record to 162.35.58.55.`);
  } catch (err) {
    showPanelFeedback(err.message || 'Could not add domain.', true);
  } finally {
    btn.disabled = false;
    btn.textContent = 'Add Domain';
  }
});

// --- 3-STEP DEPLOY WIZARD (GitHub OAuth Picker + Upload .zip) ---
const deployModal = document.getElementById('deployModal');
const deployError = document.getElementById('deployError');
const repoUrlInput = document.getElementById('repoUrlInput');
const branchInput = document.getElementById('branchInput');
const mainFileInput = document.getElementById('mainFileInput');
const appNameInput = document.getElementById('appNameInput');
const subdomainInput = document.getElementById('subdomainInput');
const accessPasswordInput = document.getElementById('accessPasswordInput');
const scanNotice = document.getElementById('scanNotice');
const runtimeBadge = document.getElementById('runtimeBadge');
const envRowsEl = document.getElementById('envRows');

const deployPaymentBox = document.getElementById('deployPaymentBox');
const deployPaymentMsg = document.getElementById('deployPaymentMsg');
const deployUpgradeBtn = document.getElementById('deployUpgradeBtn');
const upgradeModal = document.getElementById('upgradeModal');
const upgradeError = document.getElementById('upgradeError');

function showWizError(msg) { deployError.textContent = msg; deployError.classList.add('show'); }
function clearWizError() {
  deployError.textContent = '';
  deployError.classList.remove('show');
  deployPaymentBox.classList.remove('show');
}

function formatPlanName(plan) {
  const key = String(plan || 'free').trim().toLowerCase();
  if (PLAN_META[key]) return PLAN_META[key].label;
  if (!key || key === 'none' || key === 'free') return 'Free';
  return key.charAt(0).toUpperCase() + key.slice(1);
}

function renderBillingUI() {
  const group = document.getElementById('billingTopbarGroup');
  const topBadge = document.getElementById('topbarBillingBadge');
  const topUpgradeBtn = document.getElementById('openUpgradeBtn');
  const sumPlan = document.getElementById('sumBillingPlan');
  const sumMeta = document.getElementById('sumBillingMeta');
  const sumUpgradeBtn = document.getElementById('summaryUpgradeBtn');
  const betaGateBox = document.getElementById('betaGateBox');

  group.style.display = 'inline-flex';

  if (billingState.isAdmin) {
    topBadge.textContent = 'Admin (Unlimited)';
    topBadge.className = 'billing-badge admin';
    topUpgradeBtn.style.display = 'none';
    sumPlan.textContent = 'Admin (Unlimited)';
    sumMeta.textContent = 'Unlimited deployments · No billing limits';
    sumUpgradeBtn.style.display = 'none';
    if (betaGateBox) betaGateBox.style.display = 'none';
  } else {
    const planKey = String(billingState.plan || 'free').toLowerCase();
    const planName = formatPlanName(planKey);
    const statusText = String(billingState.status || '').toLowerCase();
    const isPaid = Boolean(PLAN_META[planKey] && (statusText === 'active' || statusText === 'trialing' || statusText === 'paid'));

    topBadge.textContent = isPaid ? `${planName} Plan` : 'Free Plan';
    topBadge.className = isPaid ? 'billing-badge active-plan' : 'billing-badge';
    topUpgradeBtn.style.display = '';
    sumPlan.textContent = isPaid ? `${planName} (${PLAN_META[planKey].price})` : 'Free Plan';
    sumMeta.textContent = isPaid
      ? `Status: ${statusText} · Manage or upgrade anytime`
      : 'Upgrade to Spark, Lodge, or Peak to deploy';
    sumUpgradeBtn.style.display = '';
    if (betaGateBox) betaGateBox.style.display = 'flex';
  }

  document.querySelectorAll('[data-upgrade-card]').forEach((card) => {
    const cardPlan = card.dataset.upgradeCard;
    const isCurrent = !billingState.isAdmin && String(billingState.plan || '').toLowerCase() === cardPlan && String(billingState.status || '').toLowerCase() === 'active';
    const curTag = card.querySelector('.upgrade-current-tag');
    if (curTag) curTag.style.display = isCurrent ? 'inline-flex' : 'none';
  });
}

async function loadBillingStatus() {
  try {
    const data = await getBillingStatus();
    billingState = {
      plan: data?.plan || 'free',
      status: data?.status || 'inactive',
      isAdmin: Boolean(data?.isAdmin),
      loaded: true
    };
  } catch {
    billingState = { plan: 'free', status: 'inactive', isAdmin: false, loaded: true };
  }
  renderBillingUI();
}

async function startPolarCheckout(plan, triggerBtn, errEl) {
  const cleanPlan = String(plan || 'spark').toLowerCase();
  if (errEl) {
    errEl.textContent = '';
    errEl.classList.remove('show');
  }
  const origText = triggerBtn ? triggerBtn.textContent : '';
  if (triggerBtn) {
    triggerBtn.disabled = true;
    triggerBtn.textContent = 'Redirecting...';
  }
  try {
    const res = await createBillingCheckout(cleanPlan);
    if (!res?.url) {
      throw new Error('Checkout URL was not returned by the billing server.');
    }
    window.location.href = res.url;
  } catch (err) {
    if (errEl) {
      errEl.textContent = err.message || 'Could not start checkout. Please try again.';
      errEl.classList.add('show');
    }
    if (triggerBtn) {
      triggerBtn.disabled = false;
      triggerBtn.textContent = origText;
    }
  }
}

function openUpgradeModal() {
  upgradeError.textContent = '';
  upgradeError.classList.remove('show');
  upgradeModal.classList.add('open');
  upgradeModal.setAttribute('aria-hidden', 'false');
}

function closeUpgradeModal() {
  upgradeModal.classList.remove('open');
  upgradeModal.setAttribute('aria-hidden', 'true');
}

document.getElementById('openUpgradeBtn').addEventListener('click', openUpgradeModal);
document.getElementById('summaryUpgradeBtn').addEventListener('click', openUpgradeModal);
document.getElementById('closeUpgradeModal').addEventListener('click', closeUpgradeModal);
upgradeModal.addEventListener('click', (e) => {
  if (e.target === upgradeModal) closeUpgradeModal();
});
document.querySelectorAll('[data-checkout-plan]').forEach((btn) => {
  btn.addEventListener('click', () => {
    startPolarCheckout(btn.dataset.checkoutPlan, btn, upgradeError);
  });
});
deployUpgradeBtn.addEventListener('click', () => {
  startPolarCheckout(selectedPlan, deployUpgradeBtn, deployError);
});

function goToWizStep(step) {
  clearWizError();
  wizardStep = step;
  document.getElementById('wizardSteps').style.display = step === 4 ? 'none' : 'grid';
  document.getElementById('step1Pane').classList.toggle('active', step === 1);
  document.getElementById('step2Pane').classList.toggle('active', step === 2);
  document.getElementById('step3Pane').classList.toggle('active', step === 3);
  document.getElementById('successPane').classList.toggle('active', step === 4);
  document.querySelectorAll('[data-step-ind]').forEach((el) => {
    const n = Number(el.dataset.stepInd);
    el.classList.toggle('active', n === step);
    el.classList.toggle('done', n < step);
  });
  if (step === 3) populateWizSummary();
}

function setSourceMode(mode) {
  clearWizError();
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
  clearWizError();
  const parsed = (optOwner && optRepo) ? { owner: optOwner, repo: optRepo } : parseGhUrl(repoUrlInput.value);
  if (!parsed) { scanNotice.textContent = 'Enter a valid GitHub URL.'; scanNotice.className = 'scan-notice warn'; return; }

  const headers = githubToken ? { 'Authorization': `Bearer ${githubToken}` } : {};
  scanNotice.textContent = `Scanning ${parsed.owner}/${parsed.repo}...`;
  scanNotice.className = 'scan-notice';
  try {
    let defBranch = optBranch || '';
    if (!defBranch) {
      const r = await fetch(`https://api.github.com/repos/${parsed.owner}/${parsed.repo}`, { headers });
      if (!r.ok) throw new Error(`GitHub returned HTTP ${r.status}`);
      const d = await r.json();
      defBranch = d.default_branch || 'main';
      if (!appNameInput.value.trim()) appNameInput.value = d.name || parsed.repo;
      if (!subdomainInput.value.trim()) subdomainInput.value = sanitizeSub(d.name || parsed.repo);
    }
    branchInput.value = defBranch;

    let mainFile = 'index.js';
    let autoType = 'node';
    const pkgRes = await fetch(`https://api.github.com/repos/${parsed.owner}/${parsed.repo}/contents/package.json`, { headers });
    if (pkgRes.ok) {
      const pf = await pkgRes.json();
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
        else autoType = 'node';
      }
      selectAppType(autoType);
      if (autoType === 'node') mainFileInput.value = mainFile;
      scanNotice.textContent = `Detected ${APP_TYPE_LABELS[autoType]} on "${defBranch}"${autoType === 'node' ? ` (${mainFile})` : ''}.`;
      scanNotice.className = 'scan-notice ok';
    } else {
      // Check if a Dockerfile exists before falling back to Static Site
      const dfRes = await fetch(`https://api.github.com/repos/${parsed.owner}/${parsed.repo}/contents/Dockerfile`, { headers });
      if (dfRes.ok) {
        selectAppType('dockerfile');
        scanNotice.textContent = `Found ${parsed.owner}/${parsed.repo} — detected Dockerfile.`;
      } else {
        selectAppType('static');
        scanNotice.textContent = `Found ${parsed.owner}/${parsed.repo} — no package.json detected, auto-selected Static Site.`;
      }
      scanNotice.className = 'scan-notice ok';
    }
  } catch (err) {
    scanNotice.textContent = `${err.message}. You can still edit settings manually.`;
    scanNotice.className = 'scan-notice warn';
  }
}

function renderGhList(q = '') {
  const listEl = document.getElementById('ghRepoList');
  const filtered = ghRepos.filter((r) => !q || r.full_name.toLowerCase().includes(q.toLowerCase()));
  if (!filtered.length) {
    listEl.innerHTML = `<div style="padding: 14px; text-align: center; font-size: 12.5px; color: var(--gray-500);">No matching repos.</div>`;
    return;
  }
  listEl.innerHTML = filtered.map((r) => `
    <div class="gh-repo-row ${selectedGhRepoFull === r.full_name ? 'selected' : ''}">
      <div>
        <div class="gh-repo-name"><span class="mono">${esc(r.name)}</span><span class="vis-pill ${r.private ? 'priv' : ''}">${r.private ? 'Private' : 'Public'}</span></div>
        <div class="gh-repo-sub">${esc(r.language || 'Code')} · Updated ${esc(fmtRelative(r.updated_at))}</div>
      </div>
      <button type="button" class="ui-button ${selectedGhRepoFull === r.full_name ? 'ui-button-accent' : 'ui-button-secondary'} ui-button-sm" data-pick="${esc(r.full_name)}">${selectedGhRepoFull === r.full_name ? 'Selected' : 'Select'}</button>
    </div>
  `).join('');
  listEl.querySelectorAll('[data-pick]').forEach((b) => {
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
  document.getElementById('ghConnectCard').style.display = 'none';
  document.getElementById('ghPickerWrap').classList.add('active');
  document.getElementById('ghRepoList').innerHTML = `<div style="padding: 14px; text-align: center; font-size: 12.5px; color: var(--gray-500);">Loading repos...</div>`;
  try {
    const res = await fetch('https://api.github.com/user/repos?sort=updated&per_page=100', {
      headers: { 'Authorization': `Bearer ${githubToken}` }
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    ghRepos = await res.json();
    renderGhList();
  } catch {
    document.getElementById('ghConnectCard').style.display = 'flex';
    document.getElementById('ghPickerWrap').classList.remove('active');
  }
}

document.getElementById('connectGhBtn').addEventListener('click', async () => {
  clearWizError();
  try {
    githubToken = await connectGitHubAccount();
    await loadGhRepos();
  } catch (err) {
    showWizError(err.message || 'Could not connect GitHub.');
  }
});
document.getElementById('ghSearchInput').addEventListener('input', (e) => renderGhList(e.target.value));
document.getElementById('refreshGhReposBtn').addEventListener('click', loadGhRepos);
document.getElementById('togglePublicUrlBtn').addEventListener('click', () => document.getElementById('publicUrlBox').classList.toggle('open'));
document.getElementById('scanRepoBtn').addEventListener('click', () => scanRepo());
repoUrlInput.addEventListener('paste', () => setTimeout(() => { if (parseGhUrl(repoUrlInput.value)) scanRepo(); }, 30));

// Zip Dropzone
const zipInput = document.getElementById('zipFileInput');
const zipZone = document.getElementById('zipDropzone');
function handleZip(file) {
  clearWizError();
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
document.getElementById('clearZipBtn').addEventListener('click', () => { selectedZipFile = null; zipInput.value = ''; document.getElementById('zipSelectedCard').classList.remove('show'); });

document.querySelectorAll('.apptype-opt').forEach((btn) => {
  btn.addEventListener('click', () => selectAppType(btn.dataset.apptype));
});

document.querySelectorAll('.plan-opt').forEach((btn) => {
  btn.addEventListener('click', () => {
    selectedPlan = btn.dataset.plan;
    document.querySelectorAll('.plan-opt').forEach((b) => b.classList.toggle('selected', b.dataset.plan === selectedPlan));
  });
});

document.getElementById('addEnvBtn').addEventListener('click', () => appendEnvRow(envRowsEl));
document.getElementById('toggleEnvPasteBtn').addEventListener('click', () => document.getElementById('envPasteBox').classList.toggle('open'));
document.getElementById('cancelEnvPasteBtn').addEventListener('click', () => document.getElementById('envPasteBox').classList.remove('open'));
document.getElementById('applyEnvPasteBtn').addEventListener('click', () => {
  document.getElementById('envPasteArea').value.split(/\r?\n/).forEach((line) => {
    const t = line.trim();
    if (!t || t.startsWith('#')) return;
    const i = t.indexOf('=');
    if (i <= 0) return;
    appendEnvRow(envRowsEl, t.slice(0, i).trim(), t.slice(i + 1).trim().replace(/^["']|["']$/g, ''));
  });
  document.getElementById('envPasteArea').value = '';
  document.getElementById('envPasteBox').classList.remove('open');
});

subdomainInput.addEventListener('input', () => {
  const c = subdomainInput.value.toLowerCase().replace(/[^a-z0-9-]/g, '');
  if (subdomainInput.value !== c) subdomainInput.value = c;
});

document.getElementById('toStep2Btn').addEventListener('click', () => {
  if (sourceMode === 'upload' && !selectedZipFile) return showWizError('Please upload a .zip file.');
  if (sourceMode === 'github' && !repoUrlInput.value.trim()) return showWizError('Please pick a repo or paste a public GitHub URL.');
  goToWizStep(2);
});
document.getElementById('toStep3Btn').addEventListener('click', () => {
  if (!appNameInput.value.trim()) return showWizError('Please enter an App Name.');
  if (!/^[a-z0-9-]+$/.test(subdomainInput.value.trim().toLowerCase())) return showWizError('Invalid subdomain.');
  goToWizStep(3);
});
document.getElementById('backToStep1Btn').addEventListener('click', () => goToWizStep(1));
document.getElementById('backToStep2Btn').addEventListener('click', () => goToWizStep(2));

function populateWizSummary() {
  const sub = subdomainInput.value.trim().toLowerCase();
  const envCount = Object.keys(collectEnvFrom(envRowsEl)).length;
  const portVal = Number(document.getElementById('containerPortInput')?.value) || 3000;
  const dfPath = (document.getElementById('dockerfilePathInput')?.value || 'Dockerfile').trim();
  const effectiveMain = selectedAppType === 'static'
    ? 'index.html'
    : (selectedAppType === 'node'
      ? (mainFileInput.value.trim() || 'index.js')
      : (selectedAppType === 'dockerfile'
        ? `${dfPath} · Port ${portVal}`
        : (selectedAppType === 'vite' ? '/dist' : 'npm start')));

  if (sourceMode === 'upload') {
    document.getElementById('sumRepo').textContent = `Upload: ${selectedZipFile?.name || 'archive.zip'}`;
  } else {
    document.getElementById('sumRepo').textContent = `${repoUrlInput.value.trim().replace(/^https?:\/\/(www\.)?github\.com\//i, '')} (${branchInput.value.trim() || 'main'})`;
  }
  document.getElementById('sumMain').textContent = `${APP_TYPE_LABELS[selectedAppType]} · ${effectiveMain}`;
  document.getElementById('sumUrl').textContent = `https://${sub}.lancehost.space`;
  const planInfo = PLAN_META[selectedPlan] || PLAN_META.spark;
  document.getElementById('sumPlan').textContent = `${planInfo.label} (${planInfo.price}) · US Cloud`;
  document.getElementById('sumEnv').textContent = envCount === 1 ? '1 variable configured' : `${envCount} variables configured`;
}

document.getElementById('submitDeployBtn').addEventListener('click', async () => {
  clearWizError();
  const pw = accessPasswordInput.value;
  const btn = document.getElementById('submitDeployBtn');
  btn.disabled = true;
  try {
    const isUp = sourceMode === 'upload';
    const effectiveMain = selectedAppType === 'static' ? 'index.html' : (mainFileInput.value.trim() || 'index.js');
    const containerPort = Number(document.getElementById('containerPortInput')?.value) || 3000;
    const dockerfilePath = (document.getElementById('dockerfilePathInput')?.value || 'Dockerfile').trim();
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
      envVars: collectEnvFrom(envRowsEl),
      githubToken: isUp ? '' : githubToken,
      zipFile: isUp ? selectedZipFile : null,
      accessPassword: pw,
      onProgress: (label) => { btn.textContent = label; }
    });
    document.getElementById('successTitle').textContent = `${appNameInput.value.trim()} is deploying`;
    document.getElementById('successSub').textContent = `Your container is provisioning on our US cloud and will update live in your dashboard.`;
    document.getElementById('successOpenUrl').href = res.url;
    goToWizStep(4);
  } catch (err) {
    if (err?.status === 402 && !billingState.isAdmin) {
      const planInfo = PLAN_META[selectedPlan] || PLAN_META.spark;
      deployPaymentMsg.textContent = err.message || `An active ${planInfo.label} (${planInfo.price}) subscription is required to deploy this node.`;
      deployUpgradeBtn.textContent = `Upgrade Plan (${planInfo.label})`;
      deployPaymentBox.classList.add('show');
    } else {
      showWizError(err.message || 'Deployment failed.');
    }
  } finally {
    btn.disabled = false;
    btn.textContent = 'Deploy Node';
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
  envRowsEl.innerHTML = '';
  appendEnvRow(envRowsEl);
  if (planOverride && ['spark', 'lodge', 'peak'].includes(planOverride.toLowerCase())) {
    selectedPlan = planOverride.toLowerCase();
    document.querySelectorAll('.plan-opt').forEach((b) => b.classList.toggle('selected', b.dataset.plan === selectedPlan));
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

document.getElementById('openDeployBtn').addEventListener('click', () => openDeployModal());
document.getElementById('closeDeployModal').addEventListener('click', closeDeployModal);
document.getElementById('cancelStep1').addEventListener('click', closeDeployModal);
document.getElementById('returnDashBtn').addEventListener('click', closeDeployModal);
deployModal.addEventListener('click', (e) => {
  if (e.target === deployModal) closeDeployModal();
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    if (deployModal.classList.contains('open')) closeDeployModal();
    if (deleteModal.classList.contains('open')) closeDeleteModal();
    if (upgradeModal.classList.contains('open')) closeUpgradeModal();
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
  document.getElementById('userNameChip').textContent = user.displayName;
  document.getElementById('userAvatar').textContent = (user.displayName || 'L')[0].toUpperCase();
  document.getElementById('dashRoot').style.opacity = '1';

  loadBillingStatus();

  if (unsubscribeServers) unsubscribeServers();
  const warnEl = document.getElementById('firestoreWarn');
  unsubscribeServers = subscribeServers(
    user.uid,
    (servers) => {
      warnEl.classList.remove('show');
      allServers = servers;
      renderOverview();

      const hashId = readProjectFromHash();
      if (activeProjectId) {
        const cur = getActiveProject();
        if (cur) {
          renderProjectSwitcher();
          if (activeTab === 'overview') loadOverviewTab(cur);
          if (activeTab === 'domains') loadDomainsTab(cur);
        } else {
          navigateToOverview();
        }
      } else if (hashId && allServers.some((s) => s.id === hashId)) {
        navigateToProject(hashId, 'overview');
      }
    },
    (err) => {
      warnEl.textContent = `Firestore sync notice: ${err.message}`;
      warnEl.classList.add('show');
    }
  );

  const params = new URLSearchParams(window.location.search);
  const planParam = params.get('plan');
  if (planParam && ['spark', 'lodge', 'peak'].includes(planParam.toLowerCase())) {
    openDeployModal(planParam.toLowerCase());
  }
});
