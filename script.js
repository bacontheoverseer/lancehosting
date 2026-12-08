const CONFIG = window.LANCE_CONFIG || {
  peakComingSoon: true,
  discordInvite: 'https://discord.gg/rBmuefxeMA',
  links: {}
};

// Wire central external links
document.querySelectorAll('[data-link]').forEach((el) => {
  const url = CONFIG.links?.[el.dataset.link];
  if (url) el.setAttribute('href', url);
});

// Apply Peak "Coming Soon" flag
function applyPeakAvailability() {
  const peakBadge = document.getElementById('peakBadge');
  const peakBtn = document.getElementById('peakBtn');

  if (CONFIG.peakComingSoon) {
    if (peakBadge) peakBadge.style.display = 'inline-block';
    if (peakBtn) {
      peakBtn.disabled = true;
      peakBtn.textContent = 'Coming Soon';
      peakBtn.classList.add('is-disabled');
    }
  } else {
    if (peakBadge) peakBadge.style.display = 'none';
    if (peakBtn) {
      peakBtn.disabled = false;
      peakBtn.textContent = 'Select Peak ($6.00/mo)';
      peakBtn.classList.remove('is-disabled');
    }
  }
}

applyPeakAvailability();

// Realistic Lance Panel Preview Data (strictly Lance's real features)
const CONTAINERS = {
  'ug-portal': {
    name: 'ug-portal',
    subtitle: 'Static HTML5 · Docker · Los Angeles, US',
    domain: 'math-notes-hq.org',
    domainCount: 'Domains (2)',
    statusTime: 'Live · 14d uptime',
    sftp: 'sftp://sftp.lancehost.space:2022',
    plan: 'Spark · $2.50/mo',
    runtime: 'Static HTML5 · nginx',
    region: 'Los Angeles, US (10 Gbps)',
    memNow: '68.4 MiB / 256 MiB',
    memPath: 'M0,58 L35,57 L70,58 L105,54 L140,56 L175,55 L210,49 L245,55 L280,56 L315,55 L350,56 L385,55 L420,55',
    memArea: 'M0,58 L35,57 L70,58 L105,54 L140,56 L175,55 L210,49 L245,55 L280,56 L315,55 L350,56 L385,55 L420,55 L420,76 L0,76 Z',
    logs: [
      '[16:02:11] container online · isolated Docker runtime',
      '[16:02:12] serving /public over 10 Gbps uplink',
      '[16:04:38] cloudflare proxy verified for math-notes-hq.org'
    ]
  },
  'portal-api': {
    name: 'portal-api',
    subtitle: 'Node.js 22 · Docker · Los Angeles, US',
    domain: 'play.study-deck.net',
    domainCount: 'Domains (3)',
    statusTime: 'Live · 9d uptime',
    sftp: 'sftp://sftp.lancehost.space:2022',
    plan: 'Lodge · $3.50/mo',
    runtime: 'Node.js 22 · Express',
    region: 'Los Angeles, US (10 Gbps)',
    memNow: '249.4 MiB / 512 MiB',
    memPath: 'M0,48 L35,46 L70,22 L105,45 L140,44 L175,38 L210,39 L245,40 L280,37 L315,41 L350,40 L385,39 L420,40',
    memArea: 'M0,48 L35,46 L70,22 L105,45 L140,44 L175,38 L210,39 L245,40 L280,37 L315,41 L350,40 L385,39 L420,40 L420,76 L0,76 Z',
    logs: [
      '[15:40:02] node server.js listening on port 3000',
      '[15:40:03] live chat & accounts active · 0 cold starts',
      '[16:05:19] GET /api/leaderboard 200 OK (6ms)'
    ]
  },
  'discord-bot': {
    name: 'discord-bot',
    subtitle: 'Node.js 22 · discord.js · Los Angeles, US',
    domain: 'No HTTP domain (Gateway)',
    domainCount: 'Connection',
    statusTime: 'Live · 21d uptime',
    sftp: 'sftp://sftp.lancehost.space:2022',
    plan: 'Spark · $2.50/mo',
    runtime: 'Node.js 22 · discord.js',
    region: 'Los Angeles, US (10 Gbps)',
    memNow: '112.8 MiB / 256 MiB',
    memPath: 'M0,52 L35,51 L70,51 L105,50 L140,52 L175,49 L210,50 L245,51 L280,50 L315,50 L350,51 L385,50 L420,50',
    memArea: 'M0,52 L35,51 L70,51 L105,50 L140,52 L175,49 L210,50 L245,51 L280,50 L315,50 L350,51 L385,50 L420,50 L420,76 L0,76 Z',
    logs: [
      '[12:00:04] connected to Discord Gateway (shard 0, 14ms)',
      '[12:00:05] registered 14 slash commands',
      '[16:05:00] heartbeat ack · always-on container'
    ]
  }
};

let activeContainer = 'portal-api';

function renderPanelPreview() {
  const c = CONTAINERS[activeContainer];
  if (!c) return;

  const setText = (id, val) => {
    const el = document.getElementById(id);
    if (el) el.textContent = val;
  };

  setText('lpTopApp', c.name);
  setText('lpSideTitle', c.name);
  setText('lpBreadApp', c.name);
  setText('lpAppTitle', c.name);
  setText('lpAppSub', c.subtitle);
  setText('lpDomainLabel', c.domainCount);
  setText('lpDomainVal', c.domain);
  setText('lpStatusTime', c.statusTime);
  setText('lpSftpVal', c.sftp);
  setText('lpPlanVal', c.plan);
  setText('lpRuntimeVal', c.runtime);
  setText('lpRegionVal', c.region);
  setText('lpMemNow', `Now ${c.memNow}`);

  const pathEl = document.getElementById('lpMemPath');
  const areaEl = document.getElementById('lpMemArea');
  if (pathEl) pathEl.setAttribute('d', c.memPath);
  if (areaEl) areaEl.setAttribute('d', c.memArea);

  const logEl = document.getElementById('lpConsoleOut');
  if (logEl) logEl.textContent = c.logs.join('\n');
}

// Switch between containers in the hero panel preview
document.querySelectorAll('[data-lp-app]').forEach((btn) => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('[data-lp-app]').forEach((b) => b.classList.remove('active'));
    btn.classList.add('active');
    activeContainer = btn.dataset.lpApp;
    renderPanelPreview();
  });
});

// Switch between Home view and App Overview inside the hero panel preview
document.querySelectorAll('[data-lp-view]').forEach((tab) => {
  tab.addEventListener('click', () => {
    const view = tab.dataset.lpView;
    document.querySelectorAll('[data-lp-view]').forEach((t) => t.classList.remove('active'));
    tab.classList.add('active');

    const homeView = document.getElementById('lpViewHome');
    const appView = document.getElementById('lpViewApp');
    if (view === 'home') {
      if (homeView) homeView.style.display = 'block';
      if (appView) appView.style.display = 'none';
    } else {
      if (homeView) homeView.style.display = 'none';
      if (appView) appView.style.display = 'grid';
    }
  });
});

const lpPowerBtn = document.getElementById('lpPowerBtn');
if (lpPowerBtn) {
  lpPowerBtn.addEventListener('click', () => {
    const orig = lpPowerBtn.textContent;
    lpPowerBtn.textContent = 'Restarted ✓';
    setTimeout(() => {
      lpPowerBtn.textContent = orig;
    }, 1600);
  });
}

renderPanelPreview();

// Discord Invite Reservation Popup Modal
const discordModal = document.getElementById('discordModal');
const closeModalBtn = document.getElementById('closeModalBtn');
const cancelModalBtn = document.getElementById('cancelModalBtn');
const continueDiscordBtn = document.getElementById('continueDiscordBtn');
const selectedPlanRow = document.getElementById('selectedPlanRow');
const selectedPlanName = document.getElementById('selectedPlanName');

const PLAN_LABELS = {
  Spark: 'Spark — $2.50 / month (256 MB RAM · 2 GB SSD)',
  Lodge: 'Lodge — $3.50 / month (512 MB RAM · 5 GB SSD)',
  Peak: 'Peak — $6.00 / month (1 GB RAM · 10 GB SSD)'
};

function openDiscordPopup(planKey) {
  if (planKey === 'Peak' && CONFIG.peakComingSoon) return;

  if (continueDiscordBtn) {
    continueDiscordBtn.setAttribute('href', CONFIG.discordInvite || 'https://discord.gg/rBmuefxeMA');
  }

  if (selectedPlanRow && selectedPlanName) {
    if (planKey && PLAN_LABELS[planKey]) {
      selectedPlanRow.style.display = 'flex';
      selectedPlanName.textContent = PLAN_LABELS[planKey];
    } else {
      selectedPlanRow.style.display = 'none';
    }
  }

  discordModal?.classList.add('open');
  discordModal?.setAttribute('aria-hidden', 'false');
}

function closeDiscordPopup() {
  discordModal?.classList.remove('open');
  discordModal?.setAttribute('aria-hidden', 'true');
}

document.querySelectorAll('[data-open-discord]').forEach((btn) => {
  btn.addEventListener('click', (e) => {
    e.preventDefault();
    openDiscordPopup(btn.dataset.openDiscord || '');
  });
});

closeModalBtn?.addEventListener('click', closeDiscordPopup);
cancelModalBtn?.addEventListener('click', closeDiscordPopup);
discordModal?.addEventListener('click', (e) => {
  if (e.target === discordModal) closeDiscordPopup();
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && discordModal?.classList.contains('open')) {
    closeDiscordPopup();
  }
});
