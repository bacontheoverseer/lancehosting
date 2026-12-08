const CONFIG = window.LANCE_CONFIG || { peakComingSoon: true, links: {} };

// Wire central external links
document.querySelectorAll('[data-link]').forEach((el) => {
  const url = CONFIG.links?.[el.dataset.link];
  if (url) el.setAttribute('href', url);
});

// Apply Peak "Coming Soon" flag
function applyPeakAvailability() {
  const peakBadge = document.getElementById('peakBadge');
  const peakBtn = document.getElementById('peakBtn');
  const peakOption = document.querySelector('#planSelect option[value="Peak"]');

  if (CONFIG.peakComingSoon) {
    if (peakBadge) peakBadge.style.display = 'inline-block';
    if (peakBtn) {
      peakBtn.disabled = true;
      peakBtn.textContent = 'Coming Soon';
      peakBtn.classList.add('is-disabled');
    }
    if (peakOption) {
      peakOption.disabled = true;
      peakOption.textContent = 'Peak — $6.00/mo (Coming Soon)';
    }
  } else {
    if (peakBadge) peakBadge.style.display = 'none';
    if (peakBtn) {
      peakBtn.disabled = false;
      peakBtn.textContent = 'Deploy Peak ($6.00/mo)';
      peakBtn.classList.remove('is-disabled');
    }
    if (peakOption) {
      peakOption.disabled = false;
      peakOption.textContent = 'Peak — $6.00/mo';
    }
  }
}

applyPeakAvailability();

const PRESETS = {
  ugsite: {
    title: 'ug-portal',
    sub: 'Static HTML5 / WebGL · 256 MB RAM · 2 GB SSD',
    price: '$2.50 / mo',
    runtime: 'docker · nginx-static',
    logs: [
      '[09:14:02] Isolated Docker container online in {region}',
      '[09:14:03] Cloudflare edge caching active · SSL Full (Strict)',
      '[09:14:04] Uplink: 10 Gbps · Zero surprise overage charges',
      '[09:14:05] Managed via the Lance Panel & SFTP'
    ]
  },
  backend: {
    title: 'portal-api',
    sub: 'Node.js 22 · 512 MB RAM · 5 GB SSD',
    price: '$3.50 / mo',
    runtime: 'docker · node:22-alpine',
    logs: [
      '[09:11:04] Booted isolated Node.js container in {region}',
      '[09:11:05] Live chat, accounts & API endpoints ready',
      '[09:11:06] Custom domain proxied through Cloudflare',
      '[09:11:07] Always-on container active (no cold starts)'
    ]
  },
  bot: {
    title: 'discord-bot',
    sub: 'Node.js / Static · 256 MB RAM · Always-On 24/7',
    price: '$2.50 / mo',
    runtime: 'docker · node:22-alpine',
    logs: [
      '[09:10:11] Connected to Discord Gateway (shard 0/1, 14ms)',
      '[09:10:12] Synced slash commands for community server',
      '[09:10:12] Zero auto-sleep · 24/7 isolated Docker container',
      '[09:10:13] SFTP & live console connected ({region})'
    ]
  },
  multiplayer: {
    title: 'peak-api',
    sub: 'Peak Tier · 1 GB RAM · 10 GB SSD',
    price: '$6.00 / mo',
    runtime: 'docker · node:22-alpine',
    logs: [
      '[09:08:00] Booted high-traffic API container in {region}',
      '[09:08:01] Custom domain + SFTP active via the Lance Panel',
      '[09:08:02] 10 Gbps uplink with Anti-DDoS mitigation active',
      '[09:08:03] Priority Discord support enabled'
    ]
  }
};

let currentPreset = 'ugsite';
let currentRegion = 'us-west-la';

function renderStage() {
  const data = PRESETS[currentPreset];
  document.getElementById('stageTitle').textContent = data.title;
  document.getElementById('stageCrumb').textContent = data.title;
  document.getElementById('stageSub').textContent = data.sub;
  document.getElementById('stagePrice').textContent = data.price;
  document.getElementById('stageRuntime').textContent = data.runtime;
  document.getElementById('stageLog').textContent = data.logs
    .map((line) => line.replace(/\{region\}/g, currentRegion))
    .join('\n');
}

document.querySelectorAll('.app-nav-item').forEach((btn) => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.app-nav-item').forEach((b) => b.classList.remove('active'));
    btn.classList.add('active');
    currentPreset = btn.dataset.preset;
    document.getElementById('stageStatus').textContent = 'Online · 24/7';
    renderStage();
  });
});

document.querySelectorAll('.region-pill').forEach((pill) => {
  pill.addEventListener('click', () => {
    document.querySelectorAll('.region-pill').forEach((p) => p.classList.remove('active'));
    pill.classList.add('active');
    currentRegion = pill.dataset.region;
    renderStage();
  });
});

document.getElementById('stageDeployBtn').addEventListener('click', () => {
  const status = document.getElementById('stageStatus');
  status.textContent = 'Container restarted (0.4s)';
  setTimeout(() => {
    status.textContent = 'Online · 24/7';
  }, 2400);
});

renderStage();

// Copy SFTP command
const copyCliBtn = document.getElementById('copyCliBtn');
const cliCopyLabel = document.getElementById('cliCopyLabel');
copyCliBtn.addEventListener('click', () => {
  const cmd = document.getElementById('cliText').textContent;
  navigator.clipboard?.writeText(cmd);
  cliCopyLabel.textContent = 'Copied';
  setTimeout(() => {
    cliCopyLabel.textContent = 'Copy';
  }, 1600);
});

// Provision & Pay Upfront Modal
const provisionModal = document.getElementById('provisionModal');
const closeModalBtn = document.getElementById('closeModalBtn');
const planSelect = document.getElementById('planSelect');
const upfrontPrice = document.getElementById('upfrontPrice');
const provisionForm = document.getElementById('provisionForm');

function openProvisionModal(planName) {
  if (planName === 'Peak' && CONFIG.peakComingSoon) return;
  if (planName && planSelect) {
    planSelect.value = planName;
    updateUpfrontPrice();
  }
  provisionModal?.classList.add('open');
  provisionModal?.setAttribute('aria-hidden', 'false');
}

function closeProvisionModal() {
  provisionModal?.classList.remove('open');
  provisionModal?.setAttribute('aria-hidden', 'true');
}

function updateUpfrontPrice() {
  const opt = planSelect?.options[planSelect.selectedIndex];
  if (opt && upfrontPrice) {
    upfrontPrice.textContent = opt.dataset.price || '$3.50';
  }
}

document.querySelectorAll('[data-open-provision]').forEach((btn) => {
  btn.addEventListener('click', () => openProvisionModal(btn.dataset.openProvision));
});

closeModalBtn?.addEventListener('click', closeProvisionModal);
provisionModal?.addEventListener('click', (e) => {
  if (e.target === provisionModal) closeProvisionModal();
});
planSelect?.addEventListener('change', updateUpfrontPrice);

provisionForm?.addEventListener('submit', (e) => {
  e.preventDefault();
  const ownerName = document.getElementById('ownerName').value.trim() || 'Founder';
  const siteName = document.getElementById('siteName').value.trim() || 'My UG Portal';
  const siteDomain = document.getElementById('siteDomain').value.trim().replace(/^https?:\/\//, '') || 'my-ug-site.org';
  const plan = planSelect.value;
  const price = planSelect.options[planSelect.selectedIndex].dataset.price;
  const aspects = Array.from(document.querySelectorAll('input[name="aspects"]:checked')).map((el) => el.value);

  const payload = {
    ownerName,
    siteName,
    siteDomain,
    plan,
    price,
    aspects: aspects.length ? aspects : ['Static UG Portal', 'Cloudflare Edge'],
    provisionedAt: new Date().toISOString()
  };

  localStorage.setItem('lance_provisioned_site', JSON.stringify(payload));
  window.location.href = 'dashboard.html';
});
