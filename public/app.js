const state = {
  token: localStorage.getItem('nebula_token') || '',
  user: null,
  runtime: 'unknown',
  sshMode: 'unknown',
  vpsList: [],
  domains: [],
  vpsSort: { key: null, dir: null },
  domainSort: { key: null, dir: null },
  iconSettings: { enabled: true, cacheDays: 30 },
  templates: [],
  nodes: [],
  subscriptions: [],
  terminalSessions: [],
  terminalSeq: 0,
  terminalZ: 310
};

const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => Array.from(document.querySelectorAll(sel));

function esc(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

async function api(path, opts = {}) {
  const headers = { 'Content-Type': 'application/json', ...(opts.headers || {}) };
  if (state.token) headers.Authorization = `Bearer ${state.token}`;
  const res = await fetch(path, { ...opts, headers });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    if (res.status === 401 && !path.includes('/auth/login')) {
      logout();
    }
    throw new Error(data.error || `请求失败 (${res.status})`);
  }
  return data;
}

function openModal(title, html, sizeClass = '') {
  const card = $('#modal-backdrop .modal-card');
  card.classList.remove('modal-lg', 'modal-xl');
  if (sizeClass) card.classList.add(sizeClass);
  $('#modal-title').textContent = title;
  $('#modal-body').innerHTML = html;
  $('#modal-backdrop').classList.remove('hidden');
}

function closeModal() {
  if (typeof destroyActiveCharts === 'function') destroyActiveCharts();
  const card = $('#modal-backdrop .modal-card');
  card.classList.remove('modal-lg', 'modal-xl');
  $('#modal-backdrop').classList.add('hidden');
  $('#modal-body').innerHTML = '';
}

$('#modal-close').addEventListener('click', closeModal);
$('#modal-backdrop').addEventListener('click', (e) => {
  if (e.target.id === 'modal-backdrop') closeModal();
});

function logout() {
  localStorage.removeItem('nebula_token');
  state.token = '';
  state.user = null;
  $('#app-view').classList.add('hidden');
  $('#login-view').classList.remove('hidden');
}

// --- Auth ---
$('#login-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const errEl = $('#login-error');
  errEl.classList.add('hidden');
  try {
    const data = await api('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({
        username: $('#login-username').value.trim(),
        password: $('#login-password').value
      })
    });
    state.token = data.token;
    localStorage.setItem('nebula_token', data.token);
    await initApp();
  } catch (err) {
    errEl.textContent = err.message;
    errEl.classList.remove('hidden');
  }
});

$('#btn-logout').addEventListener('click', logout);

$('#btn-change-pwd').addEventListener('click', () => {
  openModal(
    '修改登录密码',
    `<form id="pwd-form">
      <div class="form-group"><label>原密码</label><input type="password" name="oldPassword" autocomplete="current-password" required /></div>
      <div class="form-group"><label>新密码 (至少 6 位)</label><input type="password" name="newPassword" autocomplete="new-password" minlength="6" required /></div>
      <button type="submit" class="btn btn-primary btn-full">确认修改</button>
    </form>`
  );
  $('#pwd-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    try {
      await api('/api/auth/change-password', {
        method: 'POST',
        body: JSON.stringify(Object.fromEntries(fd))
      });
      closeModal();
      alert('密码已修改，请重新登录');
      logout();
    } catch (err) {
      alert(err.message);
    }
  });
});

// --- Navigation ---
let monitorTimer = null;

function stopMonitorPolling() {
  if (monitorTimer) {
    clearInterval(monitorTimer);
    monitorTimer = null;
  }
}

function startMonitorPolling() {
  stopMonitorPolling();
  if ($('#monitor-auto-refresh')?.checked) {
    monitorTimer = setInterval(() => {
      if ($('#tab-dashboard')?.classList.contains('active')) {
        loadMonitorSummary();
      } else {
        stopMonitorPolling();
      }
    }, 5000);
  }
}

(function initSidebarCollapse() {
  const sidebar = $('.sidebar');
  const toggleBtn = $('#btn-toggle-sidebar');
  if (!sidebar || !toggleBtn) return;
  const applyState = (collapsed) => {
    sidebar.classList.toggle('collapsed', collapsed);
    toggleBtn.textContent = collapsed ? '»' : '«';
    toggleBtn.title = collapsed ? '展开侧边栏' : '收起侧边栏';
  };
  applyState(localStorage.getItem('sidebar_collapsed') === '1');
  toggleBtn.addEventListener('click', () => {
    const next = !sidebar.classList.contains('collapsed');
    localStorage.setItem('sidebar_collapsed', next ? '1' : '0');
    applyState(next);
  });
})();

$$('.nav-item').forEach((btn) => {
  btn.addEventListener('click', () => {
    $$('.nav-item').forEach((b) => b.classList.remove('active'));
    $$('.tab-panel').forEach((p) => p.classList.remove('active'));
    btn.classList.add('active');
    $(`#tab-${btn.dataset.tab}`).classList.add('active');
    if (btn.dataset.tab === 'admin') loadAdminData();
    if (btn.dataset.tab === 'dashboard') {
      loadMonitorSummary();
      startMonitorPolling();
    } else {
      stopMonitorPolling();
    }
  });
});

$$('.subtab').forEach((btn) => {
  btn.addEventListener('click', () => {
    $$('.subtab').forEach((b) => b.classList.remove('active'));
    $$('.admin-panel').forEach((p) => p.classList.remove('active'));
    btn.classList.add('active');
    $(`#admin-${btn.dataset.admintab}`).classList.add('active');
  });
});

// --- App Init & Refresh ---
async function initApp() {
  if (!state.token) return;
  try {
    const me = await api('/api/auth/me');
    state.user = me.user;
    state.runtime = me.runtime;
    state.sshMode = me.sshMode;

    $('#panel-title-text').textContent = me.panelTitle || 'Blessing运维面板';
    $('#current-user-name').textContent = me.user.username;
    $('#current-user-role').textContent = me.user.role;

    $('#login-view').classList.add('hidden');
    $('#app-view').classList.remove('hidden');

    try {
      await refreshAll();
    } catch (renderErr) {
      console.error('refreshAll error:', renderErr);
      showToast(`数据加载异常: ${renderErr.message}`, true);
    }
  } catch {
    logout();
  }
}

async function refreshAll() {
  const [vpsRes, domainsRes, tplRes, nodesRes, subsRes, tasksRes] = await Promise.all([
    api('/api/vps'),
    api('/api/domains').catch(() => ({ items: [] })),
    api('/api/nodes/templates'),
    api('/api/nodes'),
    api('/api/subscriptions'),
    api('/api/software/tasks')
  ]);
  state.vpsList = vpsRes.items || [];
  state.domains = domainsRes.items || [];
  if (vpsRes.iconSettings) state.iconSettings = vpsRes.iconSettings;
  state.templates = tplRes.items || [];
  state.nodes = nodesRes.items || [];
  state.subscriptions = subsRes.items || [];

  renderDashboard();
  if ($('#tab-dashboard')?.classList.contains('active')) {
    loadMonitorSummary();
    startMonitorPolling();
  }
  renderVpsTable();
  renderDomainsTable();
  renderSoftwareChecklist();
  renderSoftwareTasks(tasksRes.items || []);
  renderDeploySection();
  renderNodesTable();
  renderSubsTable();
}

window.appRefresh = refreshAll;

function renderDashboard() {
  const onlineVps = state.vpsList.filter((v) => v.status === 'online').length;
  const agentOnline = state.vpsList.filter((v) => v.agent_status === 'online').length;
  const xrayRunning = state.vpsList.filter((v) => v.xray_status === 'running').length;

  $('#dashboard-stats').innerHTML = `
    <div class="stat-card"><div class="muted">主机总数</div><div class="stat-value">${state.vpsList.length}</div></div>
    <div class="stat-card"><div class="muted">在线主机</div><div class="stat-value" style="color:#56d39a">${onlineVps}</div></div>
    <div class="stat-card"><div class="muted">探针在线</div><div class="stat-value" style="color:#38bdf8">${agentOnline}</div></div>
    <div class="stat-card"><div class="muted">Xray 运行中</div><div class="stat-value" style="color:#8aa8ff">${xrayRunning}</div></div>
    <div class="stat-card"><div class="muted">已部署节点</div><div class="stat-value">${state.nodes.length}</div></div>
    <div class="stat-card"><div class="muted">订阅链接数</div><div class="stat-value">${state.subscriptions.length}</div></div>
  `;

  $('#runtime-info-desc').innerHTML =
    state.runtime === 'cloudflare-workers'
      ? `当前运行在 <strong>Cloudflare Workers + D1</strong> 模式。SSH 操作通过 <code>SSH Relay (${esc(state.sshMode)})</code> 转发；若需原生直连 SSH 与 WebSocket 交互终端，可在 Debian/Ubuntu 上运行本面板或配置 SSH 中继服务。`
      : `当前运行在 <strong>Debian/Ubuntu (Node.js + SQLite)</strong> 模式。支持原生 <code>ssh2</code> 直连、WebSocket 交互式 SSH 终端、批量软件安装与 Xray 节点下发。`;
}

// --- VPS Management ---
function statusBadge(s) {
  if (s === 'online' || s === 'running' || s === 'active' || s === 'completed')
    return `<span class="badge badge-success">${esc(s)}</span>`;
  if (s === 'offline' || s === 'stopped' || s === 'failed' || s === 'expired')
    return `<span class="badge badge-danger">${esc(s)}</span>`;
  if (s === 'partial' || s === 'pending')
    return `<span class="badge badge-warning">${esc(s)}</span>`;
  return `<span class="badge">${esc(s)}</span>`;
}

function ansiToHtml(raw) {
  const escaped = esc(raw || '');
  const colorMap = {
    '30': '#64748b',
    '31': '#f87171',
    '32': '#4ade80',
    '33': '#facc15',
    '34': '#60a5fa',
    '35': '#c084fc',
    '36': '#22d3ee',
    '37': '#f1f5f9',
    '90': '#94a3b8',
    '91': '#fca5a5',
    '92': '#86efac',
    '93': '#fde047',
    '94': '#93c5fd',
    '95': '#d8b4fe',
    '96': '#67e8f9',
    '97': '#ffffff'
  };
  let openSpan = false;
  // eslint-disable-next-line no-control-regex
  const html = escaped.replace(/\x1b\[([0-9;]*)m/g, (_, codesStr) => {
    const codes = codesStr ? codesStr.split(';') : ['0'];
    if (codes.includes('0')) {
      const out = openSpan ? '</span>' : '';
      openSpan = false;
      return out;
    }
    let color = '';
    let bold = false;
    for (const c of codes) {
      if (c === '1') bold = true;
      else if (colorMap[c]) color = colorMap[c];
    }
    const prefix = openSpan ? '</span>' : '';
    const styles = [];
    if (color) styles.push(`color:${color}`);
    if (bold) styles.push('font-weight:600');
    if (!styles.length) return prefix;
    openSpan = true;
    return `${prefix}<span style="${styles.join(';')}">`;
  });
  return openSpan ? html + '</span>' : html;
}

function routeTierBadge(isp, tier, extraAttrs = '') {
  const cls =
    tier === '精品线路' ? 'badge-premium' : tier === '优化线路' ? 'badge-opt' : '';
  return `<span class="badge ${cls}" ${extraAttrs}>${esc(isp)}:${esc(tier)}</span>`;
}

function renderRouteStackLine(v, ver, rr) {
  if (!rr || !rr.telecom) {
    return `<div class="stack-row">
      <span class="badge">${ver.toUpperCase()}</span>
      <span class="muted small">未检测</span>
    </div>`;
  }
  return `<div class="stack-row">
    <span class="badge badge-info">${ver.toUpperCase()}</span>
    ${routeTierBadge('电信', rr.telecom.tier, `data-route-vps-id="${v.id}" data-route-isp="telecom" data-ip-version="${ver}"`)
      .replace('class="badge ', 'class="badge route-hover-trigger ')}
    ${routeTierBadge('联通', rr.unicom.tier, `data-route-vps-id="${v.id}" data-route-isp="unicom" data-ip-version="${ver}"`)
      .replace('class="badge ', 'class="badge route-hover-trigger ')}
    ${routeTierBadge('移动', rr.mobile.tier, `data-route-vps-id="${v.id}" data-route-isp="mobile" data-ip-version="${ver}"`)
      .replace('class="badge ', 'class="badge route-hover-trigger ')}
  </div>`;
}

function renderRouteCell(v) {
  const dual = v.route_result;
  const hasV6 = Boolean((v.ipv6 && v.ipv6.trim()) || dual?.ipv6);
  if (!dual || (!dual.ipv4 && !dual.ipv6)) {
    return `<div class="kv-line kv-line-center kv-line-check">
      <span class="kv-label">三网路由:</span>
      <span class="muted kv-check-empty">未检测</span>
      <div class="kv-check-actions">
        <button class="btn btn-secondary btn-sm btn-inline-check" onclick="window.openRouteCheck('${v.id}')">检测</button>
      </div>
    </div>`;
  }

  return `<div class="kv-line kv-line-center kv-line-check">
    <span class="kv-label">三网路由:</span>
    <div class="stack-group">
      ${renderRouteStackLine(v, 'ipv4', dual.ipv4)}
      ${hasV6 ? renderRouteStackLine(v, 'ipv6', dual.ipv6) : ''}
    </div>
    <div class="kv-check-actions">
      <button class="btn btn-secondary btn-sm btn-inline-check" onclick="window.openRouteCheck('${v.id}')">检测</button>
    </div>
  </div>`;
}

const UNLOCK_CAT_ORDER = ['media', 'ai', 'cdn'];
const UNLOCK_CAT_LABELS = { media: '流媒体', ai: 'AI', cdn: 'CDN' };

function getUnlockCategory(vpsId) {
  const saved = localStorage.getItem(`unlock_cat_${vpsId}`);
  return UNLOCK_CAT_ORDER.includes(saved) ? saved : 'media';
}

window.cycleUnlockCategory = (vpsId) => {
  const cur = getUnlockCategory(vpsId);
  const next = UNLOCK_CAT_ORDER[(UNLOCK_CAT_ORDER.indexOf(cur) + 1) % UNLOCK_CAT_ORDER.length];
  localStorage.setItem(`unlock_cat_${vpsId}`, next);
  renderVpsTable();
};

function inferUnlockItemCategory(item) {
  if (item.category) return item.category;
  if (['GPT', 'Claude', 'Gemini'].includes(item.platform)) return 'ai';
  if (['YT-CDN', 'NF-CDN', 'Google免验证', 'Google'].includes(item.platform)) return 'cdn';
  return 'media';
}

function mediaItemBadge(item) {
  const cls =
    item.status === '解锁' || item.status === '是'
      ? 'badge-success'
      : item.status === '仅自制' || item.status === '无会员'
        ? 'badge-warning'
        : item.status === '未解锁' || item.status === '需验证'
          ? 'badge-danger'
          : '';
  const text = item.status === '解锁' && item.region ? `${item.platform}:${item.region}` : `${item.platform}:${item.status}`;
  return `<span class="badge ${cls}">${esc(text)}</span>`;
}

function parseUnlockCategoryFromRaw(raw, cat) {
  if (!raw) return [];
  // eslint-disable-next-line no-control-regex
  const plain = raw.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '');
  const lines = plain.split(/\r?\n|\r/).map((l) => l.trim()).filter(Boolean);
  const findLine = (patterns) => {
    for (const p of patterns) {
      const hit = lines.find((l) => p.test(l));
      if (hit) return hit;
    }
    return '';
  };
  const parseStd = (patterns) => {
    const line = findLine(patterns);
    if (!line) return { status: '未知' };
    const lower = line.toLowerCase();
    const rm = line.match(/\(\s*Region:\s*([A-Z]{2})\s*\)/i) || line.match(/:\s*([A-Z]{2})(?:\s|$|\(|\[)/);
    const region = rm?.[1]?.toUpperCase();
    if (lower.includes('originals only') || line.includes('仅限自制') || line.includes('仅自制')) return { status: '仅自制', region };
    if (lower.includes('yes') || line.includes('解锁')) return { status: '解锁', region };
    if (lower.includes('no') || lower.includes('failed') || line.includes('未解锁') || line.includes('不支持')) return { status: '未解锁', region };
    if (region) return { status: '解锁', region };
    return { status: '未知' };
  };
  const parseCdn = (patterns) => {
    const line = findLine(patterns);
    if (!line) return { status: '未知' };
    if (/failed|not found|no\b/i.test(line)) return { status: '未命中' };
    const m = line.match(/:\s*\[([A-Za-z0-9_-]+)\]/);
    return m ? { status: '解锁', region: m[1] } : { status: '解锁' };
  };
  if (cat === 'ai') {
    return [
      { platform: 'GPT', ...parseStd([/^ChatGPT\b/i, /^OpenAI\b/i]) },
      { platform: 'Claude', ...parseStd([/^Claude\b/i]) },
      { platform: 'Gemini', ...parseStd([/^Google Gemini\b/i, /^Gemini\b/i]) }
    ];
  }
  if (cat === 'cdn') {
    const gRaw = parseStd([/^Google Search CAPTCHA Free\b/i, /^Google Search\b/i]);
    const gSearch = {
      status: gRaw.status === '解锁' ? '是' : gRaw.status === '未解锁' ? '需验证' : '未知'
    };
    return [
      { platform: 'YT-CDN', ...parseCdn([/^YouTube CDN\b/i]) },
      { platform: 'NF-CDN', ...parseCdn([/^Netflix Preferred CDN\b/i]) },
      { platform: 'Google免验证', ...gSearch }
    ];
  }
  return [];
}

function normalizeDisplayUnlockItems(items, cat) {
  if (cat === 'media') {
    return items
      .filter((it) => inferUnlockItemCategory(it) === 'media')
      .map((it) => (it.platform === 'YT' && it.status === '未解锁' ? { ...it, status: '无会员' } : it));
  }
  if (cat === 'ai') {
    return items.filter((it) => inferUnlockItemCategory(it) === 'ai' && it.platform !== 'Bing');
  }
  if (cat === 'cdn') {
    return items
      .filter((it) => inferUnlockItemCategory(it) === 'cdn' && it.platform !== 'Steam')
      .map((it) => {
        if (it.platform === 'Google') {
          return {
            ...it,
            platform: 'Google免验证',
            status: it.status === '解锁' ? '是' : it.status === '未解锁' ? '需验证' : '未知',
            region: undefined
          };
        }
        return it;
      });
  }
  return items;
}

function renderMediaStackLine(v, ver, mr, cat) {
  if (!mr || !Array.isArray(mr.items)) {
    return `<div class="stack-row">
      <span class="badge">${ver.toUpperCase()}</span>
      <span class="muted small">未检测</span>
    </div>`;
  }
  const hasNewSchema = mr.items.some((it) => it.category === 'ai' || it.category === 'cdn');
  let displayItems;
  if (hasNewSchema) {
    displayItems = normalizeDisplayUnlockItems(mr.items, cat);
  } else if (cat === 'media') {
    displayItems = normalizeDisplayUnlockItems(mr.items, 'media');
  } else {
    displayItems = parseUnlockCategoryFromRaw(mr.raw || '', cat);
  }
  return `<div class="stack-row route-hover-trigger" data-popover-type="media" data-route-vps-id="${v.id}" data-ip-version="${ver}">
    <span class="badge badge-info">${ver.toUpperCase()}</span>
    ${displayItems.length ? displayItems.map(mediaItemBadge).join('') : '<span class="muted small">无数据</span>'}
  </div>`;
}

function renderMediaCell(v) {
  const dual = v.media_result;
  const hasV6 = Boolean((v.ipv6 && v.ipv6.trim()) || dual?.ipv6);
  const cat = getUnlockCategory(v.id);
  const catLabel = UNLOCK_CAT_LABELS[cat];

  if (!dual || (!dual.ipv4 && !dual.ipv6)) {
    return `<div class="kv-line kv-line-center kv-line-check">
      <span class="kv-label">解锁:</span>
      <span class="muted kv-check-empty">未检测</span>
      <div class="kv-check-actions">
        <button class="btn btn-secondary btn-sm btn-inline-check" onclick="window.openMediaCheck('${v.id}')">检测</button>
      </div>
    </div>`;
  }
  return `<div class="kv-line kv-line-center kv-line-check">
    <span class="kv-label">解锁:</span>
    <div class="stack-group">
      ${renderMediaStackLine(v, 'ipv4', dual.ipv4, cat)}
      ${hasV6 ? renderMediaStackLine(v, 'ipv6', dual.ipv6, cat) : ''}
    </div>
    <div class="kv-check-actions">
      <button class="btn btn-secondary btn-sm btn-inline-check" onclick="window.openMediaCheck('${v.id}')">检测</button>
      <button type="button" class="unlock-cat-btn" title="点击切换 流媒体 / AI / CDN" onclick="window.cycleUnlockCategory('${v.id}')">${esc(catLabel)} ⇄</button>
    </div>
  </div>`;
}

function ipRiskBadges(rr) {
  const scoreCls =
    rr.score === null || rr.score === undefined
      ? ''
      : rr.score <= 15
        ? 'badge-success'
        : rr.score <= 35
          ? 'badge-info'
          : rr.score <= 65
            ? 'badge-warning'
            : 'badge-danger';
  const scoreText = rr.score !== null && rr.score !== undefined ? `${rr.score}/100 (${rr.riskLevel})` : rr.riskLevel;
  return `
    <span class="badge ${scoreCls}">${esc(scoreText)}</span>
    <span class="badge">${esc(rr.usageType || '未知')}</span>
  `;
}

function renderIpRiskStackLine(v, ver, ir) {
  if (!ir) {
    return `<div class="stack-row">
      <span class="badge">${ver.toUpperCase()}</span>
      <span class="muted small">未检测</span>
    </div>`;
  }
  return `<div class="stack-row route-hover-trigger" data-popover-type="ip_risk" data-route-vps-id="${v.id}" data-ip-version="${ver}">
    <span class="badge badge-info">${ver.toUpperCase()}</span>
    ${ipRiskBadges(ir)}
  </div>`;
}

function renderIpRiskCell(v) {
  const dual = v.ip_risk_result;
  const hasV6 = Boolean((v.ipv6 && v.ipv6.trim()) || dual?.ipv6);
  if (!dual || (!dual.ipv4 && !dual.ipv6)) {
    return `<div class="kv-line kv-line-center kv-line-check">
      <span class="kv-label">IP风险:</span>
      <span class="muted kv-check-empty">未检测</span>
      <div class="kv-check-actions">
        <button class="btn btn-secondary btn-sm btn-inline-check" onclick="window.openIpRiskCheck('${v.id}')">检测</button>
      </div>
    </div>`;
  }
  return `<div class="kv-line kv-line-center kv-line-check">
    <span class="kv-label">IP风险:</span>
    <div class="stack-group">
      ${renderIpRiskStackLine(v, 'ipv4', dual.ipv4)}
      ${hasV6 ? renderIpRiskStackLine(v, 'ipv6', dual.ipv6) : ''}
    </div>
    <div class="kv-check-actions">
      <button class="btn btn-secondary btn-sm btn-inline-check" onclick="window.openIpRiskCheck('${v.id}')">检测</button>
    </div>
  </div>`;
}

let popoverShowTimer = null;
let popoverHideTimer = null;
const popoverEl = $('#global-route-popover');

function bindRawToggle(container, report) {
  const btn = container.querySelector('.btn-toggle-raw');
  const term = container.querySelector('.ansi-terminal');
  if (!btn || !term || !report) return;
  let showingRaw = false;
  btn.addEventListener('click', () => {
    showingRaw = !showingRaw;
    term.innerHTML = ansiToHtml(showingRaw ? report.rawUnfiltered || report.raw : report.raw || '');
    btn.textContent = showingRaw ? '恢复屏蔽广告输出' : '显示原输出内容';
  });
}

function rawToggleButtonHtml(report) {
  if (!report?.rawUnfiltered || report.rawUnfiltered.trim() === (report.raw || '').trim()) {
    return '';
  }
  return `<div class="row between mt-8">
    <span class="muted small">已自动屏蔽广告/推广内容</span>
    <button type="button" class="btn btn-ghost btn-sm btn-toggle-raw">显示原输出内容</button>
  </div>`;
}

function positionPopover(triggerEl) {
  popoverEl.classList.remove('hidden');
  const rect = triggerEl.getBoundingClientRect();
  const popRect = popoverEl.getBoundingClientRect();
  let top = rect.bottom + 8;
  if (top + popRect.height > window.innerHeight - 12) {
    top = Math.max(12, rect.top - popRect.height - 8);
  }
  let left = rect.left;
  if (left + popRect.width > window.innerWidth - 12) {
    left = Math.max(12, window.innerWidth - popRect.width - 12);
  }
  popoverEl.style.top = `${top}px`;
  popoverEl.style.left = `${left}px`;
}

function showRoutePopover(triggerEl, vpsId, ispKey, popoverType = 'route', ipVersion = 'ipv4') {
  const v = state.vpsList.find((x) => String(x.id) === String(vpsId));
  if (!v) return;

  clearTimeout(popoverHideTimer);
  const ver = ipVersion === 'ipv6' ? 'ipv6' : 'ipv4';

  if (popoverType === 'media') {
    const mr = v.media_result?.[ver];
    if (!mr) return;
    popoverEl.innerHTML = `
      <div class="row between wrap">
        <div class="row gap-8 wrap">
          <strong>${esc(v.name)} · 流媒体解锁完整报告 (${ver.toUpperCase()})</strong>
          ${(mr.items || []).map(mediaItemBadge).join('')}
        </div>
        <span class="muted small">${esc(mr.testedAt || '')}</span>
      </div>
      <div class="muted small mt-4">协议栈: <code>${ver.toUpperCase()}</code> · 检测脚本: <code>${esc(mr.scriptName || '')}</code></div>
      <div class="ansi-terminal">${ansiToHtml(mr.raw || '')}</div>
      ${rawToggleButtonHtml(mr)}
    `;
    bindRawToggle(popoverEl, mr);
    return positionPopover(triggerEl);
  }

  if (popoverType === 'ip_risk') {
    const ir = v.ip_risk_result?.[ver];
    if (!ir) return;
    popoverEl.innerHTML = `
      <div class="row between wrap">
        <div class="row gap-8 wrap">
          <strong>${esc(v.name)} · IP 纯净度 / 风险评分报告 (${ver.toUpperCase()})</strong>
          ${ipRiskBadges(ir)}
        </div>
        <span class="muted small">${esc(ir.testedAt || '')}</span>
      </div>
      <div class="muted small mt-4">协议栈: <code>${ver.toUpperCase()}</code> · 检测脚本: <code>${esc(ir.scriptName || '')}</code> ${ir.isp ? `· ISP: ${esc(ir.isp)}` : ''}</div>
      <div class="ansi-terminal">${ansiToHtml(ir.raw || '')}</div>
      ${rawToggleButtonHtml(ir)}
    `;
    bindRawToggle(popoverEl, ir);
    return positionPopover(triggerEl);
  }

  const rr = v.route_result?.[ver];
  const item = rr?.[ispKey];
  if (!rr || !item) return;

  popoverEl.innerHTML = `
    <div class="row between wrap">
      <div class="row gap-8 wrap">
        <strong>${esc(v.name)} · ${esc(rr.city)} (${esc(item.isp)} · ${ver.toUpperCase()})</strong>
        ${routeTierBadge(item.isp, item.tier)}
      </div>
      <span class="muted small">${esc(rr.testedAt || '')}</span>
    </div>
    <div class="muted small mt-4">
      目标: <code>${esc(item.ip)}</code> · ASN: ${esc(item.asnSummary || '-')} · NextTrace: ${esc(rr.nexttraceVersion || '-')}
    </div>
    <div class="ansi-terminal">${ansiToHtml(item.raw || '')}</div>
  `;
  positionPopover(triggerEl);
}

function scheduleHideRoutePopover() {
  clearTimeout(popoverShowTimer);
  clearTimeout(popoverHideTimer);
  popoverHideTimer = setTimeout(() => {
    popoverEl.classList.add('hidden');
  }, 180);
}

document.addEventListener('mouseover', (e) => {
  const trigger = e.target.closest?.('.route-hover-trigger');
  if (trigger) {
    clearTimeout(popoverHideTimer);
    clearTimeout(popoverShowTimer);
    popoverShowTimer = setTimeout(() => {
      showRoutePopover(
        trigger,
        trigger.dataset.routeVpsId,
        trigger.dataset.routeIsp,
        trigger.dataset.popoverType || 'route',
        trigger.dataset.ipVersion || 'ipv4'
      );
    }, 420);
  }
});

document.addEventListener('mouseout', (e) => {
  const trigger = e.target.closest?.('.route-hover-trigger');
  if (trigger) {
    scheduleHideRoutePopover();
  }
});

popoverEl.addEventListener('mouseenter', () => clearTimeout(popoverHideTimer));
popoverEl.addEventListener('mouseleave', scheduleHideRoutePopover);

const BILLING_CYCLE_LABELS = {
  monthly: '月付',
  quarterly: '季付',
  yearly: '年付',
  onetime: '一次性'
};

const PRESET_PROVIDERS = [
  { name: 'Bandwagon', url: 'https://bwh81.net/clientarea.php' },
  { name: 'RackNerd', url: 'https://my.racknerd.com/clientarea.php' },
  { name: 'DMIT', url: 'https://www.dmit.io/clientarea.php' },
  { name: 'BuyVM', url: 'https://my.frantech.ca/clientarea.php' },
  { name: 'DartNode', url: 'https://app.dartnode.com/' },
  { name: 'ByteVirt', url: 'https://bytevirt.com/clientarea.php' },
  { name: 'ChunkServe', url: 'https://chunkserve.com/' },
  { name: 'Cloudnium', url: 'https://cloudnium.net/' },
  { name: 'NoSLA Cloud', url: 'https://ccp.nosla.cloud/' },
  { name: 'DogYun', url: 'https://www.dogyun.com/' },
  { name: 'Wawo', url: 'https://wawo.wiki/' },
  { name: 'NATVPS', url: 'https://natvps.net/' },
  { name: '纳泰云', url: 'https://www.vpsnat.com/' }
];

function resolveProviderUrl(providerName, customUrl) {
  if (customUrl && customUrl.trim()) return customUrl.trim();
  const low = (providerName || '').trim().toLowerCase();
  const matched = PRESET_PROVIDERS.find((p) => p.name.toLowerCase() === low);
  return matched ? matched.url : '';
}

const PRESET_REGISTRARS = [
  { name: 'Cloudflare', url: 'https://dash.cloudflare.com/', match: /cloudflare/i },
  { name: 'Namecheap', url: 'https://ap.www.namecheap.com/', match: /namecheap/i },
  { name: 'Porkbun', url: 'https://porkbun.com/account/domainsSpeedy', match: /porkbun/i },
  { name: 'Spaceship', url: 'https://www.spaceship.com/', match: /spaceship/i },
  { name: 'Upflare', url: 'https://upflare.com/', match: /upflare/i },
  { name: 'Crazy Domains', url: 'https://www.crazydomains.com/', match: /crazy\s*domains|dreamscape\s+networks/i },
  { name: 'GoDaddy', url: 'https://dcc.godaddy.com/control/portfolio', match: /godaddy/i },
  { name: 'NameSilo', url: 'https://www.namesilo.com/account_domains.php', match: /namesilo/i },
  { name: 'Dynadot', url: 'https://www.dynadot.com/account/domain/name/list.html', match: /dynadot/i },
  { name: 'Gandi', url: 'https://admin.gandi.net/', match: /gandi/i },
  { name: 'OVHcloud', url: 'https://www.ovh.com/manager/', match: /ovh/i },
  { name: 'Squarespace Domains', url: 'https://account.squarespace.com/domains', match: /squarespace|google\s*domains/i },
  { name: 'Name.com', url: 'https://www.name.com/account/domain', match: /name\.com/i },
  { name: 'Hover', url: 'https://www.hover.com/control_panel', match: /hover/i },
  { name: 'Sav.com', url: 'https://www.sav.com/domains', match: /sav\.com|\bsav\b/i },
  { name: 'Njalla', url: 'https://njal.la/domains/', match: /njalla/i },
  { name: 'IONOS', url: 'https://my.ionos.com/domains', match: /ionos|1&1/i },
  { name: 'AWS Route 53', url: 'https://console.aws.amazon.com/route53/', match: /amazon|aws|route\s*53/i },
  { name: 'Gransy', url: 'https://subreg.cz/', match: /gransy/i },
  { name: '西部数码', url: 'https://www.west.cn/', match: /west\.cn|西部数码|成都西维数码|chengdu\s+west\s+dimension/i }
];

function resolveRegistrarUrl(registrarName, customUrl) {
  if (customUrl && customUrl.trim()) return customUrl.trim();
  const r = (registrarName || '').trim();
  if (!r) return '';
  const matched = PRESET_REGISTRARS.find((p) => p.name.toLowerCase() === r.toLowerCase() || p.match.test(r));
  return matched ? matched.url : '';
}

async function safeCopyText(text) {
  if (navigator.clipboard && window.isSecureContext) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // fallback below
    }
  }
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.setAttribute('readonly', '');
  ta.style.position = 'fixed';
  ta.style.left = '-9999px';
  ta.style.top = '0';
  document.body.appendChild(ta);
  ta.focus();
  ta.select();
  let ok = false;
  try {
    ok = document.execCommand('copy');
  } catch {
    ok = false;
  }
  document.body.removeChild(ta);
  return ok;
}

function showToast(msg, isError = false) {
  let container = $('#toast-container');
  if (!container) {
    container = document.createElement('div');
    container.id = 'toast-container';
    container.className = 'toast-container';
    document.body.appendChild(container);
  }
  const el = document.createElement('div');
  el.className = `toast-msg${isError ? ' error' : ''}`;
  el.textContent = msg;
  container.appendChild(el);
  setTimeout(() => {
    el.classList.add('fade-out');
    setTimeout(() => el.remove(), 260);
  }, 2200);
}

function renderQrCode(containerEl, text, size = 220) {
  if (!containerEl) return;
  if (typeof window.qrcode === 'function') {
    try {
      const qr = window.qrcode(0, 'M');
      qr.addData(text);
      qr.make();
      const count = qr.getModuleCount();
      const pad = 10;
      const cell = Math.max(2, Math.floor((size - pad * 2) / count));
      const realSize = count * cell + pad * 2;
      const canvas = document.createElement('canvas');
      canvas.width = realSize;
      canvas.height = realSize;
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, realSize, realSize);
      ctx.fillStyle = '#000000';
      for (let r = 0; r < count; r++) {
        for (let c = 0; c < count; c++) {
          if (qr.isDark(r, c)) {
            ctx.fillRect(pad + c * cell, pad + r * cell, cell, cell);
          }
        }
      }
      containerEl.innerHTML = '';
      containerEl.appendChild(canvas);
      return;
    } catch {
      // fallback below
    }
  }
  containerEl.innerHTML = `<img src="https://api.qrserver.com/v1/create-qr-code/?size=${size}x${size}&data=${encodeURIComponent(text)}" width="${size}" height="${size}" alt="QR Code" style="display:block" />`;
}

window.copyField = async (btn, text) => {
  const ok = await safeCopyText(text);
  if (!ok) return showToast('复制失败，请手动复制', true);
  showToast('已复制到剪贴板');
  const orig = btn.textContent;
  btn.textContent = '✓';
  setTimeout(() => {
    btn.textContent = orig;
  }, 1200);
};

window.copyVpsSecret = async (btn, vpsId) => {
  try {
    const res = await api(`/api/vps/${vpsId}/secret`);
    const ok = await safeCopyText(res.secret || '');
    if (!ok) return showToast('复制失败，请手动复制', true);
    showToast('已复制 SSH 凭据');
    const orig = btn.textContent;
    btn.textContent = '✓';
    setTimeout(() => {
      btn.textContent = orig;
    }, 1200);
  } catch (err) {
    showToast(err.message, true);
  }
};

const iconBgDetectCache = new Map();

function applyIconBgToElement(targetEl, dataUri, bgMode) {
  if (!targetEl || !dataUri) return;
  if (bgMode === 'light') {
    targetEl.classList.add('bg-light');
    targetEl.classList.remove('bg-dark');
    return;
  }
  if (bgMode === 'dark') {
    targetEl.classList.remove('bg-light');
    targetEl.classList.add('bg-dark');
    return;
  }
  const cached = iconBgDetectCache.get(dataUri);
  if (cached) {
    targetEl.classList.toggle('bg-light', cached === 'light');
    targetEl.classList.toggle('bg-dark', cached === 'dark');
    return;
  }
  const img = new Image();
  img.onload = () => {
    try {
      const size = 24;
      const canvas = document.createElement('canvas');
      canvas.width = size;
      canvas.height = size;
      const ctx = canvas.getContext('2d');
      ctx.drawImage(img, 0, 0, size, size);
      const data = ctx.getImageData(0, 0, size, size).data;
      let transparentCount = 0;
      let opaqueCount = 0;
      let lumSum = 0;
      const total = size * size;
      for (let i = 0; i < data.length; i += 4) {
        const a = data[i + 3];
        if (a < 230) transparentCount += 1;
        if (a >= 40) {
          opaqueCount += 1;
          lumSum += 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
        }
      }
      const avgLum = opaqueCount > 0 ? lumSum / opaqueCount : 255;
      const mode = transparentCount / total >= 0.08 && avgLum < 125 ? 'light' : 'dark';
      iconBgDetectCache.set(dataUri, mode);
      document.querySelectorAll('.provider-icon[data-bg-mode="auto"]').forEach((el) => {
        if (el.getAttribute('src') === dataUri) {
          el.classList.toggle('bg-light', mode === 'light');
          el.classList.toggle('bg-dark', mode === 'dark');
        }
      });
      const pv = $('#icon-mgr-preview');
      const pvImg = pv?.querySelector('img');
      if (pv && pvImg && pvImg.getAttribute('src') === dataUri && ($('#icon-mgr-bg-mode')?.value || 'auto') === 'auto') {
        pv.classList.toggle('bg-light', mode === 'light');
      }
    } catch {
      iconBgDetectCache.set(dataUri, 'dark');
    }
  };
  img.src = dataUri;
}

function parseQuotaBytes(quotaStr) {
  const m = String(quotaStr || '').match(/(\d+(?:\.\d+)?)\s*(TB|TiB|T|GB|GiB|G|MB|MiB|M)/i);
  if (!m) return null;
  const num = Number(m[1]);
  if (!Number.isFinite(num) || num <= 0) return null;
  const u = m[2].toUpperCase();
  if (u.startsWith('T')) return num * 1024 * 1024 * 1024 * 1024;
  if (u.startsWith('G')) return num * 1024 * 1024 * 1024;
  if (u.startsWith('M')) return num * 1024 * 1024;
  return null;
}

function renderTrafficQuotaLine(v) {
  const tc = v.traffic_cycle;
  const hasAgentData = Boolean(v.metrics && (v.metrics.rxTotalBytes > 0 || v.metrics.txTotalBytes > 0)) || (tc && tc.totalUsedBytes > 0);
  const usedBytes = tc ? Number(tc.totalUsedBytes || 0) : 0;
  const usedStr = hasAgentData ? formatBytes(usedBytes) : '未采集';
  const totalStr = v.traffic_quota ? esc(v.traffic_quota) : '-';
  const quotaBytes = parseQuotaBytes(v.traffic_quota);
  const pct = hasAgentData && quotaBytes ? Math.min(100, Math.round((usedBytes / quotaBytes) * 1000) / 10) : null;
  const titleTip = tc
    ? `周期起始: ${tc.cycleStart} · ↓ ${formatBytes(tc.accumulatedRx || 0)} / ↑ ${formatBytes(tc.accumulatedTx || 0)}`
    : '';
  return `<div class="kv-line" style="align-items:center" title="${esc(titleTip)}">
    <span class="kv-label">流量额度:</span>
    <div>
      <div>${esc(usedStr)} / ${totalStr}${pct !== null ? ` <span class="muted small">(${pct}%)</span>` : ''}</div>
      ${pct !== null ? progressHtml(pct) : ''}
    </div>
  </div>`;
}

function sortRowsBySpec(rows, sortSpec) {
  if (!sortSpec || !sortSpec.key || !sortSpec.dir) return rows;
  const { key, dir } = sortSpec;
  const factor = dir === 'asc' ? 1 : -1;
  return [...rows].sort((a, b) => {
    const va = String(a?.[key] || '').trim();
    const vb = String(b?.[key] || '').trim();
    if (!va && !vb) return 0;
    if (!va) return 1;
    if (!vb) return -1;
    if (key === 'expires_at') {
      return va.localeCompare(vb) * factor;
    }
    return va.localeCompare(vb, 'zh-CN', { numeric: true, sensitivity: 'base' }) * factor;
  });
}

function syncSortButtons(tableName, sortSpec) {
  $$(`.sort-btn[data-table="${tableName}"]`).forEach((btn) => {
    const active = sortSpec.dir && btn.dataset.sort === sortSpec.key;
    btn.classList.toggle('active', Boolean(active));
    btn.textContent = active ? (sortSpec.dir === 'asc' ? '↑' : '↓') : '⇅';
  });
}

$$('.sort-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    const table = btn.dataset.table;
    const key = btn.dataset.sort;
    const spec = table === 'vps' ? state.vpsSort : state.domainSort;
    if (spec.key !== key) {
      spec.key = key;
      spec.dir = 'asc';
    } else if (spec.dir === 'asc') {
      spec.dir = 'desc';
    } else {
      spec.key = null;
      spec.dir = null;
    }
    syncSortButtons(table, spec);
    if (table === 'vps') renderVpsTable();
    else renderDomainsTable();
  });
});

function renderVpsTable() {
  const groupSelect = $('#vps-group-filter');
  const prevGroup = groupSelect.value;
  const groups = Array.from(new Set(state.vpsList.map((v) => v.node_group).filter(Boolean)));
  groupSelect.innerHTML =
    `<option value="">全部隶属节点</option>` +
    groups.map((g) => `<option value="${esc(g)}" ${g === prevGroup ? 'selected' : ''}>${esc(g)}</option>`).join('');

  const keyword = ($('#vps-search')?.value || '').trim().toLowerCase();
  const selectedGroup = groupSelect.value;

  const filtered = state.vpsList.filter((v) => {
    if (selectedGroup && v.node_group !== selectedGroup) return false;
    if (keyword) {
      const hay = [v.name, v.node_group, v.host, v.ipv6, v.region, v.provider, v.cn_route, v.tags]
        .join(' ')
        .toLowerCase();
      if (!hay.includes(keyword)) return false;
    }
    return true;
  });

  const tbody = $('#vps-table-body');
  if (!filtered.length) {
    tbody.innerHTML = `<tr><td colspan="6" class="muted">${state.vpsList.length ? '没有匹配的 VPS 资产' : '暂无 VPS，请点击右上角「+ 添加 VPS」'}</td></tr>`;
    return;
  }

  const sorted = sortRowsBySpec(filtered, state.vpsSort);

  tbody.innerHTML = sorted
    .map((v) => {
      const si = v.sys_info || {};
      const osText = si.OS || v.os_info || '-';
      const kernelText = si.KERNEL || '-';
      let cpuModelMain = si.CPU_MODEL || '';
      let cpuModelSub = si.CORES ? `${si.CORES} 核` : '';
      if (cpuModelMain.includes(' @ ')) {
        const parts = cpuModelMain.split(' @ ');
        cpuModelMain = parts[0].replace(/\s+CPU$/i, '').trim();
        cpuModelSub = `${parts[1].trim()}${si.CORES ? ` · ${si.CORES} 核` : ''}`;
      } else if (cpuModelMain && si.CORES) {
        cpuModelSub = `${si.CORES} 核`;
      }

      const memUsed = Number(si.MEM_USED || 0);
      const memTotal = Number(si.MEM_TOTAL || 0);
      const memPctNum = memTotal > 0 ? Math.round((memUsed / memTotal) * 1000) / 10 : (v.metrics?.memPct ?? null);
      const ramText = memTotal ? `${memUsed}/${memTotal} MB (${memPctNum}%)` : '-';

      const diskText = si.DISK || '-';
      const diskPctMatch = diskText.match(/(\d+(?:\.\d+)?)%/);
      const diskPctNum = diskPctMatch ? Number(diskPctMatch[1]) : (v.metrics?.diskPct ?? null);
      const virtText = v.virt_type || (si.VIRT ? si.VIRT.toUpperCase() : '-');
      const v4Badge =
        v.ip_type === 'nat'
          ? '<span class="badge badge-v4-nat">NAT v4</span>'
          : v.ip_type === 'shared_out'
            ? '<span class="badge badge-v4-shared">共享v4出口</span>'
            : v.ip_type === 'none'
              ? '<span class="badge badge-v4-none">无v4</span>'
              : '<span class="badge badge-v4-dedicated">独立v4</span>';
      const hasV6Addr = Boolean(v.ipv6 && v.ipv6.trim());
      const v6Type = v.ipv6_type && v.ipv6_type !== 'unknown' ? v.ipv6_type : hasV6Addr ? 'dedicated' : v.last_checked_at ? 'none' : 'unknown';
      const v6Badge =
        v6Type === 'dedicated'
          ? '<span class="badge badge-v6-dedicated">独立v6</span>'
          : v6Type === 'none'
            ? '<span class="badge badge-v6-none">无v6</span>'
            : '';
      const ipFlagBadge = `${v4Badge}${v6Badge}`;
      const kycBadge = v.kyc_required
        ? '<span class="badge badge-danger">需实名</span>'
        : '<span class="badge badge-success">免实名</span>';
      const cycleLabel = BILLING_CYCLE_LABELS[v.billing_cycle] || v.billing_cycle || '-';
      const priceText = v.price ? `${v.currency || 'USD'} ${v.price}` : '-';
      const providerUrl = resolveProviderUrl(v.provider, v.provider_url);
      const iconBgMode = v.provider_icon_bg || v.provider_icon_meta?.bgMode || 'auto';
      const resolvedCachedBg = iconBgMode === 'auto' ? iconBgDetectCache.get(v.provider_icon || '') || '' : iconBgMode;
      const providerIconHtml = v.provider_icon
        ? `<img src="${esc(v.provider_icon)}" class="provider-icon${resolvedCachedBg === 'light' ? ' bg-light' : ''}" data-bg-mode="${esc(iconBgMode)}" alt="" />`
        : '';
      const providerHtml = v.provider
        ? providerUrl
          ? `<span class="provider-link-wrap">${providerIconHtml}<a href="${esc(providerUrl)}" target="_blank" rel="noopener noreferrer" class="provider-link" title="打开 ${esc(v.provider)} 面板/官网">${esc(v.provider)}</a></span>`
          : `<span class="provider-link-wrap">${providerIconHtml}<span>${esc(v.provider)}</span></span>`
        : `<span class="muted">未填服务商</span>`;

      return `<tr>
        <td>
          <div class="row gap-8 wrap">
            <strong>${esc(v.name)}</strong>
            ${statusBadge(v.status)}
          </div>
          <div class="kv-line mt-4">
            <span class="kv-label">隶属节点:</span>
            <span>${v.node_group ? `<span class="badge badge-info">${esc(v.node_group)}</span>` : '<span class="muted">未分组</span>'}</span>
          </div>
          <div class="kv-line">
            <span class="kv-label">Xray:</span>
            <span>${statusBadge(v.xray_status)} ${esc(v.xray_version || '')}</span>
          </div>
        </td>
        <td>
          ${(() => {
            const hostIsV6 = Boolean(v.host && v.host.includes(':'));
            const nicPubV4 = (si.NIC_V4 || '')
              .split(/\s+/)
              .find((ip) => ip && !/^(10\.|127\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.|169\.254\.)/.test(ip));
            const displayV4 = hostIsV6 ? ((si.OUT_V4 || '').trim() || nicPubV4 || '') : v.host;
            const displayV6 = (v.ipv6 && v.ipv6.trim()) || (hostIsV6 ? v.host : '');
            return `
              <div class="kv-line" style="align-items:center;flex-wrap:wrap;gap:4px">
                <span class="kv-label">IPv4:</span>
                ${
                  displayV4
                    ? `<code>${esc(displayV4)}</code><button type="button" class="copy-icon-btn" title="复制 IPv4" onclick="window.copyField(this, '${esc(displayV4)}')">📋</button>`
                    : '<span class="muted">-</span>'
                }
                ${ipFlagBadge}
              </div>
              <div class="kv-line mt-4" style="align-items:center">
                <span class="kv-label">IPv6:</span>
                ${
                  displayV6
                    ? `<code>${esc(displayV6)}</code><button type="button" class="copy-icon-btn" title="复制 IPv6" onclick="window.copyField(this, '${esc(displayV6)}')">📋</button>`
                    : '<span class="muted">-</span>'
                }
              </div>`;
          })()}
          <div class="kv-line" style="align-items:center">
            <span class="kv-label">SSH:</span>
            <span class="muted">${esc(v.ssh_user)}@${v.ssh_port} (${v.auth_type === 'private_key' ? '证书' : '密码'})</span>
            <button type="button" class="copy-icon-btn" title="复制 SSH 密码/私钥" onclick="window.copyVpsSecret(this, '${v.id}')">📋</button>
          </div>
        </td>
        <td>
          <div class="kv-line"><span class="kv-label">发行版:</span><span>${esc(osText)}</span></div>
          <div class="kv-line"><span class="kv-label">内核:</span><span>${esc(kernelText)}</span></div>
          <div class="kv-line"><span class="kv-label">架构:</span><span>${virtText !== '-' ? `<span class="badge">${esc(virtText)}</span>` : '-'}</span></div>
          <div class="kv-line" style="align-items:flex-start">
            <span class="kv-label">CPU:</span>
            <div>
              ${cpuModelMain ? `<div>${esc(cpuModelMain)}</div><div class="muted small">${esc(cpuModelSub)}</div>` : `<span>${esc(cpuModelSub || '-')}</span>`}
            </div>
          </div>
          <div class="kv-line" style="align-items:center">
            <span class="kv-label">RAM:</span>
            <div>
              <div>${esc(ramText)}</div>
              ${memPctNum !== null ? progressHtml(memPctNum) : ''}
            </div>
          </div>
          <div class="kv-line" style="align-items:center">
            <span class="kv-label">存储:</span>
            <div>
              <div>${esc(diskText)}</div>
              ${diskPctNum !== null ? progressHtml(diskPctNum) : ''}
            </div>
          </div>
        </td>
        <td>
          <div class="kv-line"><span class="kv-label">地区:</span><span>${esc(v.region || '-')}</span></div>
          ${renderRouteCell(v)}
          ${renderMediaCell(v)}
          ${renderIpRiskCell(v)}
          ${renderTrafficQuotaLine(v)}
          <div class="kv-line"><span class="kv-label">接口带宽:</span><span>${esc(v.bandwidth || '-')}</span></div>
        </td>
        <td>
          <div class="row gap-8 wrap">
            ${providerHtml}
            ${kycBadge}
          </div>
          <div class="kv-line mt-4"><span class="kv-label">价格:</span><span>${esc(priceText)}</span></div>
          <div class="kv-line"><span class="kv-label">计费周期:</span><span>${esc(cycleLabel)}</span></div>
          <div class="kv-line"><span class="kv-label">付款日:</span><span>${esc(v.payment_day || '-')}</span></div>
          <div class="kv-line"><span class="kv-label">流量刷新日:</span><span>每月 ${Number(v.traffic_reset_day) || 1} 日${!v.traffic_reset_day ? ' <span class="muted small">(默认)</span>' : ''}</span></div>
          <div class="kv-line" style="align-items:center;flex-wrap:wrap;gap:4px">
            <span class="kv-label">到期日:</span>
            ${(() => {
              if (!v.expires_at) return '<span>-</span>';
              const nowD = new Date();
              const todayStr = `${nowD.getFullYear()}-${String(nowD.getMonth() + 1).padStart(2, '0')}-${String(nowD.getDate()).padStart(2, '0')}`;
              const isExpired = /^\d{4}-\d{2}-\d{2}$/.test(v.expires_at) && v.expires_at < todayStr;
              return isExpired
                ? `<span style="color:#ff7b7f;font-weight:500">${esc(v.expires_at)}</span><button type="button" class="btn btn-primary btn-sm" style="padding:1px 7px;font-size:11px" onclick="window.renewVps('${v.id}')">已续费</button>`
                : `<span>${esc(v.expires_at)}</span>`;
            })()}
          </div>
        </td>
        <td>
          <div class="vps-actions-col">
            <button class="btn btn-secondary btn-sm btn-inline-check" onclick="window.checkVps('${v.id}')">检测</button>
            <button class="btn btn-secondary btn-sm btn-inline-check" onclick="window.editVps('${v.id}')">编辑</button>
            <button class="btn btn-secondary btn-sm btn-inline-check" onclick="window.openImportInvoice('${v.id}')">导入Invoice</button>
            <button class="btn btn-primary btn-sm btn-inline-check" onclick="window.openSsh('${v.id}')">终端</button>
            <div class="vps-actions-row">
              <button class="btn btn-warning btn-sm btn-inline-check" onclick="window.powerVps('${v.id}', 'reboot')">重启</button>
              <button class="btn btn-danger btn-sm btn-inline-check" onclick="window.powerVps('${v.id}', 'shutdown')">关机</button>
            </div>
            <button class="btn btn-danger btn-sm btn-inline-check" onclick="window.deleteVps('${v.id}')">删除</button>
          </div>
        </td>
      </tr>`;
    })
    .join('');

  tbody.querySelectorAll('.provider-icon[data-bg-mode="auto"]').forEach((el) => {
    const src = el.getAttribute('src');
    if (src) applyIconBgToElement(el, src, 'auto');
  });
}

$('#vps-group-filter')?.addEventListener('change', renderVpsTable);
$('#vps-search')?.addEventListener('input', renderVpsTable);

// --- Domain Management ---
function renderDomainsTable() {
  const tbody = $('#domains-table-body');
  if (!tbody) return;
  const kw = ($('#domain-search')?.value || '').trim().toLowerCase();
  const filtered = state.domains.filter((d) => {
    if (!kw) return true;
    const rc = d.registrant_contact || {};
    return [d.domain, d.registrar, d.status, d.notes, rc.name, rc.org, rc.email, rc.phone, ...(d.nameservers || [])]
      .join(' ')
      .toLowerCase()
      .includes(kw);
  });

  if (!filtered.length) {
    tbody.innerHTML = `<tr><td colspan="8" class="muted">${state.domains.length ? '没有匹配的域名' : '暂无域名记录，点击右上角「+ 添加域名」即可自动拉取 WHOIS'}</td></tr>`;
    return;
  }

  const nowD = new Date();
  const todayStr = `${nowD.getFullYear()}-${String(nowD.getMonth() + 1).padStart(2, '0')}-${String(nowD.getDate()).padStart(2, '0')}`;
  const todayMs = Date.parse(todayStr);

  const sorted = sortRowsBySpec(filtered, state.domainSort);

  tbody.innerHTML = sorted
    .map((d) => {
      const regIconBgMode = d.registrar_icon_bg || 'auto';
      const resolvedRegBg = regIconBgMode === 'auto' ? iconBgDetectCache.get(d.registrar_icon || '') || '' : regIconBgMode;
      const regIconHtml = d.registrar_icon
        ? `<img src="${esc(d.registrar_icon)}" class="provider-icon${resolvedRegBg === 'light' ? ' bg-light' : ''}" data-bg-mode="${esc(regIconBgMode)}" alt="" />`
        : '';
      const regUrl = d.registrar_url || resolveRegistrarUrl(d.registrar, '');
      const regHtml = d.registrar
        ? regUrl
          ? `<span class="provider-link-wrap">${regIconHtml}<a href="${esc(regUrl)}" target="_blank" rel="noopener noreferrer" class="provider-link">${esc(d.registrar)}</a></span>`
          : `<span class="provider-link-wrap">${regIconHtml}<span>${esc(d.registrar)}</span></span>`
        : '<span class="muted">-</span>';

      const nsList = Array.isArray(d.nameservers) ? d.nameservers : [];
      const statusHtml = d.status
        ? d.status
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean)
            .slice(0, 3)
            .map((s) => `<span class="badge">${esc(s)}</span>`)
            .join(' ')
        : '<span class="muted small">未查询状态</span>';

      const rc = d.registrant_contact || {};
      const contactLines = [];
      if (rc.name) contactLines.push(`<div class="kv-line"><span class="kv-label">注册人:</span><span class="small">${esc(rc.name)}</span></div>`);
      if (rc.org) contactLines.push(`<div class="kv-line"><span class="kv-label">组织:</span><span class="small">${esc(rc.org)}</span></div>`);
      if (rc.email) contactLines.push(`<div class="kv-line"><span class="kv-label">邮箱:</span><span class="small">${esc(rc.email)}</span></div>`);
      if (rc.phone) contactLines.push(`<div class="kv-line"><span class="kv-label">电话:</span><span class="small">${esc(rc.phone)}</span></div>`);
      const privacyHtml = contactLines.length
        ? `<div class="small">${contactLines.join('')}</div>`
        : d.last_whois_at || d.whois_raw
          ? '<span class="badge badge-success">已保护</span>'
          : '<span class="muted small">已保护</span>';

      let expHtml = '<span class="muted">-</span>';
      if (d.expires_at) {
        const expMs = Date.parse(d.expires_at);
        const daysLeft = Number.isFinite(expMs) ? Math.ceil((expMs - todayMs) / 86400_000) : null;
        if (daysLeft !== null && daysLeft < 0) {
          expHtml = `<span style="color:#ff7b7f;font-weight:500">${esc(d.expires_at)}</span> <span class="badge badge-danger">已过期 ${Math.abs(daysLeft)} 天</span>`;
        } else if (daysLeft !== null && daysLeft <= 30) {
          expHtml = `<span style="color:#f7c05c;font-weight:500">${esc(d.expires_at)}</span> <span class="badge badge-warning">剩 ${daysLeft} 天</span>`;
        } else if (daysLeft !== null) {
          expHtml = `<span>${esc(d.expires_at)}</span> <span class="muted small">(剩 ${daysLeft} 天)</span>`;
        } else {
          expHtml = `<span>${esc(d.expires_at)}</span>`;
        }
      }

      const updDateDisplay = d.whois_updated_at || (d.last_whois_at ? d.last_whois_at.slice(0, 10) : '未查询');

      return `<tr>
        <td>
          <div class="row gap-8" style="gap:4px">
            <strong>${esc(d.domain)}</strong>
            <button type="button" class="copy-icon-btn" title="复制域名" onclick="window.copyField(this, '${esc(d.domain)}')">📋</button>
          </div>
        </td>
        <td>
          <div class="row gap-8 wrap" style="gap:4px">${statusHtml}</div>
          <div class="kv-line mt-4" style="align-items:flex-start">
            <span class="kv-label">NS:</span>
            <div class="small">${nsList.length ? nsList.map((ns) => `<div><code>${esc(ns)}</code></div>`).join('') : '<span class="muted">-</span>'}</div>
          </div>
          ${d.whois_raw ? `<button type="button" class="btn btn-ghost btn-sm mt-4" style="padding:1px 6px;font-size:11px" onclick="window.showDomainWhoisRaw('${d.id}')">查看 WHOIS 摘要</button>` : ''}
        </td>
        <td>${privacyHtml}</td>
        <td>${expHtml}</td>
        <td>
          <div class="kv-line"><span class="kv-label">注册:</span><span class="muted small">${esc(d.registered_at || '-')}</span></div>
          <div class="kv-line"><span class="kv-label">更新:</span><span class="muted small">${esc(updDateDisplay)}</span></div>
        </td>
        <td>${regHtml}</td>
        <td><span class="small">${esc(d.notes || '-')}</span></td>
        <td>
          <div class="vps-actions-col">
            <button class="btn btn-secondary btn-sm btn-inline-check" onclick="window.refreshDomainWhois('${d.id}', this)">WHOIS</button>
            <button class="btn btn-secondary btn-sm btn-inline-check" onclick="window.editDomain('${d.id}')">编辑</button>
            <button class="btn btn-danger btn-sm btn-inline-check" onclick="window.deleteDomain('${d.id}')">删除</button>
          </div>
        </td>
      </tr>`;
    })
    .join('');

  tbody.querySelectorAll('.provider-icon[data-bg-mode="auto"]').forEach((el) => {
    const src = el.getAttribute('src');
    if (src) applyIconBgToElement(el, src, 'auto');
  });
}

function showDomainForm(d = null) {
  const isEdit = Boolean(d);
  const currentReg = (d?.registrar || '').trim();
  const matchedPreset = currentReg
    ? PRESET_REGISTRARS.find((p) => p.name.toLowerCase() === currentReg.toLowerCase())
    : null;
  const isCustomReg = Boolean(currentReg && !matchedPreset);

  openModal(
    isEdit ? `编辑域名 · ${esc(d.domain)}` : '添加域名 (自动查询 WHOIS)',
    `<form id="domain-form">
      <div class="form-group">
        <label>域名 *</label>
        <input name="domain" value="${esc(d?.domain || '')}" required placeholder="example.com" />
      </div>
      <div class="grid-2">
        <div class="form-group">
          <label>注册商 (留空则自动识别)</label>
          <select id="domain-registrar-select">
            <option value="">-- 留空自动识别或选择 --</option>
            ${PRESET_REGISTRARS.map(
              (p) =>
                `<option value="${esc(p.name)}" ${matchedPreset && matchedPreset.name === p.name ? 'selected' : ''}>${esc(p.name)}</option>`
            ).join('')}
            <option value="__custom__" ${isCustomReg ? 'selected' : ''}>自定义...</option>
          </select>
          <input name="registrar" id="domain-registrar-input" class="${
            isCustomReg ? 'mt-4' : 'hidden mt-4'
          }" value="${esc(currentReg)}" placeholder="输入自定义注册商名称" />
        </div>
        <div class="form-group">
          <label>注册商管理链接 (可选)</label>
          <input name="registrar_url" id="domain-registrar-url" value="${esc(d?.registrar_url || resolveRegistrarUrl(currentReg, ''))}" placeholder="https://..." />
        </div>
        <div class="form-group"><label>注册日期 (可选)</label><input type="date" name="registered_at" value="${esc(d?.registered_at || '')}" /></div>
        <div class="form-group"><label>到期日期 (留空则自动识别)</label><input type="date" name="expires_at" value="${esc(d?.expires_at || '')}" /></div>
      </div>
      <div class="form-group"><label>备注</label><input name="notes" value="${esc(d?.notes || '')}" placeholder="用途说明、托管账号等" /></div>
      ${!isEdit ? '<p class="muted small mb-12">提交后将自动通过 RDAP/WHOIS 查询注册商、到期日与 NS 记录，填过的字段保持您的输入不变。</p>' : ''}
      <button type="submit" class="btn btn-primary btn-full">${isEdit ? '保存更新' : '添加并查询 WHOIS'}</button>
    </form>`
  );

  const regSelect = $('#domain-registrar-select');
  const regInput = $('#domain-registrar-input');
  const regUrlInput = $('#domain-registrar-url');
  if (regSelect && regInput) {
    regSelect.addEventListener('change', () => {
      if (regSelect.value === '__custom__') {
        regInput.classList.remove('hidden');
        regInput.focus();
      } else {
        regInput.classList.add('hidden');
        regInput.value = regSelect.value;
        if (regUrlInput) {
          regUrlInput.value = regSelect.value ? resolveRegistrarUrl(regSelect.value, '') : '';
        }
      }
    });
  }

  $('#domain-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const payload = Object.fromEntries(new FormData(e.target));
    const btn = e.target.querySelector('button[type="submit"]');
    if (btn) {
      btn.disabled = true;
      btn.textContent = isEdit ? '保存中...' : '添加并查询 WHOIS 中...';
    }
    try {
      await api(isEdit ? `/api/domains/${d.id}` : '/api/domains', {
        method: isEdit ? 'PUT' : 'POST',
        body: JSON.stringify(payload)
      });
      closeModal();
      showToast(isEdit ? '域名信息已更新' : '域名已添加');
      await refreshAll();
    } catch (err) {
      showToast(err.message, true);
      if (btn) {
        btn.disabled = false;
        btn.textContent = isEdit ? '保存更新' : '添加并查询 WHOIS';
      }
    }
  });
}

$('#domain-search')?.addEventListener('input', renderDomainsTable);
$('#btn-add-domain')?.addEventListener('click', () => showDomainForm(null));

window.editDomain = (id) => {
  const d = state.domains.find((x) => String(x.id) === String(id));
  if (d) showDomainForm(d);
};

window.refreshDomainWhois = async (id, btn) => {
  if (btn) {
    btn.disabled = true;
    btn.textContent = '查询中...';
  }
  try {
    await api(`/api/domains/${id}/whois`, { method: 'POST' });
    showToast('WHOIS 信息已刷新');
    await refreshAll();
  } catch (err) {
    showToast(err.message, true);
    if (btn) {
      btn.disabled = false;
      btn.textContent = 'WHOIS';
    }
  }
};

window.showDomainWhoisRaw = (id) => {
  const d = state.domains.find((x) => String(x.id) === String(id));
  if (!d) return;
  openModal(
    `WHOIS 详情 · ${esc(d.domain)}`,
    `<pre class="code-box" style="max-height:420px">${esc(d.whois_raw || '暂无数据')}</pre>`,
    'lg'
  );
};

window.deleteDomain = async (id) => {
  if (!confirm('确认删除该域名记录吗？')) return;
  try {
    await api(`/api/domains/${id}`, { method: 'DELETE' });
    showToast('域名已删除');
    await refreshAll();
  } catch (err) {
    showToast(err.message, true);
  }
};

$('#btn-refresh-all-whois')?.addEventListener('click', async () => {
  if (!state.domains.length) return showToast('暂无域名记录', true);
  const btn = $('#btn-refresh-all-whois');
  btn.disabled = true;
  btn.textContent = '批量查询中...';
  let okCnt = 0;
  for (const d of state.domains) {
    try {
      await api(`/api/domains/${d.id}/whois`, { method: 'POST' });
      okCnt += 1;
    } catch {
      // continue next
    }
  }
  btn.disabled = false;
  btn.textContent = '批量刷新 WHOIS';
  showToast(`已刷新 ${okCnt}/${state.domains.length} 个域名的 WHOIS 信息`);
  await refreshAll();
});

function showVpsForm(vps = null) {
  const isEdit = Boolean(vps);
  const initialAuth = vps?.auth_type === 'private_key' ? 'private_key' : 'password';

  const geoCandidates = Array.isArray(vps?.geo_candidates) ? vps.geo_candidates : [];
  const currentRegion = vps?.region || '';
  const regionInCandidates = geoCandidates.some((c) => c.value === currentRegion);
  const useCustomRegion = geoCandidates.length === 0 || (currentRegion && !regionInCandidates);

  const regionControlHtml =
    geoCandidates.length > 0
      ? `<div class="form-group">
          <label>地理位置 (按多源命中数降序)</label>
          <select id="vps-region-select">
            ${geoCandidates
              .map(
                (c) =>
                  `<option value="${esc(c.value)}" ${c.value === currentRegion ? 'selected' : ''}>${esc(c.value)} (${c.count}票: ${esc(c.sources.join(', '))})</option>`
              )
              .join('')}
            <option value="__custom__" ${useCustomRegion ? 'selected' : ''}>自定义...</option>
          </select>
          <input name="region" id="vps-region-input" class="${useCustomRegion ? 'mt-4' : 'hidden mt-4'}" value="${esc(currentRegion || geoCandidates[0]?.value || '')}" placeholder="格式: Los Angeles, US" />
        </div>`
      : `<div class="form-group"><label>地理位置</label><input name="region" id="vps-region-input" value="${esc(currentRegion)}" placeholder="如: Los Angeles, US (点击检测可自动识别)" /></div>`;

  const editFieldsHtml = isEdit
    ? `<div class="section-divider">基础与归属</div>
      <div class="grid-2">
        <div class="form-group"><label>服务器名</label><input name="name" value="${esc(vps?.name || '')}" required placeholder="如: LAX01 / HKG01" /></div>
        <div class="form-group"><label>隶属节点 (2位国家代码或分组)</label><input name="node_group" value="${esc(vps?.node_group || '')}" placeholder="如: US / HK / JP" /></div>
        <div class="form-group"><label>IPv4 网络类型</label>
          <select name="ip_type">
            <option value="dedicated" ${!vps?.ip_type || vps.ip_type === 'dedicated' ? 'selected' : ''}>独立v4</option>
            <option value="nat" ${vps?.ip_type === 'nat' ? 'selected' : ''}>NAT v4</option>
            <option value="shared_out" ${vps?.ip_type === 'shared_out' ? 'selected' : ''}>共享v4出口</option>
            <option value="none" ${vps?.ip_type === 'none' ? 'selected' : ''}>无v4</option>
          </select>
        </div>
        <div class="form-group"><label>IPv6 网络类型</label>
          <select name="ipv6_type">
            <option value="unknown" ${!vps?.ipv6_type || vps.ipv6_type === 'unknown' ? 'selected' : ''}>自动检测</option>
            <option value="dedicated" ${vps?.ipv6_type === 'dedicated' ? 'selected' : ''}>独立v6</option>
            <option value="none" ${vps?.ipv6_type === 'none' ? 'selected' : ''}>无v6</option>
          </select>
        </div>
        <div class="form-group"><label>IPv6 地址</label><input name="ipv6" value="${esc(vps?.ipv6 || '')}" placeholder="2001:db8::1 (检测时可自动获取)" /></div>
      </div>

      <div class="section-divider">主机与网络信息</div>
      <div class="grid-2">
        <div class="form-group"><label>虚拟化架构</label><input name="virt_type" value="${esc(vps?.virt_type || '')}" placeholder="KVM / LXC / OpenVZ / Physical" /></div>
        ${regionControlHtml}
        <div class="form-group"><label>流量额度</label><input name="traffic_quota" value="${esc(vps?.traffic_quota || '')}" placeholder="如: 1TB/月 或 无限" /></div>
        <div class="form-group"><label>接口带宽</label><input name="bandwidth" value="${esc(vps?.bandwidth || '')}" placeholder="如: 1Gbps / 500Mbps" /></div>
        <div class="form-group"><label>标签</label><input name="tags" value="${esc(vps?.tags || '')}" placeholder="逗号分隔" /></div>
      </div>

      <div class="section-divider">服务与资费信息</div>
      <div class="grid-2">
        <div class="form-group">
          <label>服务商</label>
          <select id="vps-provider-select">
            <option value="">-- 请选择或自定义 --</option>
            ${PRESET_PROVIDERS.map(
              (p) =>
                `<option value="${esc(p.name)}" ${(vps?.provider || '').toLowerCase() === p.name.toLowerCase() ? 'selected' : ''}>${esc(p.name)}</option>`
            ).join('')}
            <option value="__custom__" ${
              vps?.provider && !PRESET_PROVIDERS.some((p) => p.name.toLowerCase() === vps.provider.toLowerCase())
                ? 'selected'
                : ''
            }>自定义...</option>
          </select>
          <input name="provider" id="vps-provider-input" class="${
            vps?.provider && !PRESET_PROVIDERS.some((p) => p.name.toLowerCase() === vps.provider.toLowerCase())
              ? 'mt-4'
              : 'hidden mt-4'
          }" value="${esc(vps?.provider || '')}" placeholder="输入自定义服务商名称" />
        </div>
        <div class="form-group">
          <label>服务商 ClientArea / 自定义链接</label>
          <input name="provider_url" id="vps-provider-url" value="${esc(vps?.provider_url || resolveProviderUrl(vps?.provider, ''))}" placeholder="https://.../clientarea.php" />
        </div>
      </div>
      <div class="section-divider">服务商图标管理</div>
      <div class="icon-mgr-box">
        <div class="row between wrap gap-8" style="margin-bottom:10px">
          <div class="row gap-8">
            <span class="icon-preview-box" id="icon-mgr-preview">${
              vps?.provider_icon ? `<img src="${esc(vps.provider_icon)}" alt="" />` : '<span class="muted small">无</span>'
            }</span>
            <div>
              <div class="small" id="icon-mgr-status">${esc(
                !state.iconSettings.enabled
                  ? '全局图标展示已关闭'
                  : vps?.provider_icon_meta?.status === 'ok'
                    ? `已缓存 (${
                        vps.provider_icon_meta.sourceType === 'upload'
                          ? '本地上传'
                          : vps.provider_icon_meta.sourceType === 'custom_url'
                            ? '自定义 URL'
                            : '自动抓取'
                      })`
                    : vps?.provider_icon_meta?.errorMsg || '尚未抓取或未检测到自定义图标'
              )}</div>
            </div>
          </div>
          <div class="row gap-8">
            <select id="icon-mgr-bg-mode" title="图标背景适配" style="width:auto;padding:3px 6px;font-size:12px">
              <option value="auto" ${(vps?.provider_icon_bg || 'auto') === 'auto' ? 'selected' : ''}>背景: 自动</option>
              <option value="light" ${vps?.provider_icon_bg === 'light' ? 'selected' : ''}>背景: 白底</option>
              <option value="dark" ${vps?.provider_icon_bg === 'dark' ? 'selected' : ''}>背景: 暗底</option>
            </select>
            <button type="button" class="btn btn-secondary btn-sm" id="icon-mgr-refresh">手动刷新</button>
            <button type="button" class="btn btn-ghost btn-sm" id="icon-mgr-clear">清除</button>
          </div>
        </div>
        <div class="row wrap gap-8" style="margin-bottom:10px">
          <label class="row gap-8" style="cursor:pointer;margin:0">
            <input type="checkbox" id="icon-mgr-enabled" ${state.iconSettings.enabled ? 'checked' : ''} style="width:auto" />
            <span class="small">启用服务商图标（总开关）</span>
          </label>
          <span class="muted small">缓存周期(天, 0=长期):</span>
          <input type="number" id="icon-mgr-cache-days" value="${state.iconSettings.cacheDays ?? 30}" min="0" max="3650" style="width:78px;padding:3px 6px" />
          <button type="button" class="btn btn-secondary btn-sm" id="icon-mgr-save-settings">保存设置</button>
        </div>
        <div class="row gap-8" style="margin-bottom:8px">
          <input type="url" id="icon-mgr-custom-url" placeholder="自定义图标图片 URL (https://.../favicon.png)" value="${
            vps?.provider_icon_meta?.sourceType === 'custom_url' ? esc(vps.provider_icon_meta.sourceUrl || '') : ''
          }" />
          <button type="button" class="btn btn-secondary btn-sm" id="icon-mgr-apply-url" style="white-space:nowrap">应用URL</button>
        </div>
        <div class="row between wrap gap-8">
          <span class="muted small">自定义上传 (PNG / ICO / SVG / WEBP / JPG, ≤128KB)</span>
          <label class="btn btn-secondary btn-sm" style="cursor:pointer;margin:0">
            选择图片上传
            <input type="file" id="icon-mgr-file" class="hidden" accept="image/*,.ico" />
          </label>
        </div>
      </div>
      <div class="grid-2">
        <div class="form-group"><label>实名制标志</label>
          <select name="kyc_required">
            <option value="0" ${!vps?.kyc_required ? 'selected' : ''}>免实名</option>
            <option value="1" ${vps?.kyc_required ? 'selected' : ''}>需实名</option>
          </select>
        </div>
        <div class="form-group"><label>计费周期</label>
          <select name="billing_cycle">
            <option value="monthly" ${vps?.billing_cycle === 'monthly' ? 'selected' : ''}>月付</option>
            <option value="quarterly" ${vps?.billing_cycle === 'quarterly' ? 'selected' : ''}>季付</option>
            <option value="yearly" ${vps?.billing_cycle === 'yearly' ? 'selected' : ''}>年付</option>
            <option value="onetime" ${vps?.billing_cycle === 'onetime' ? 'selected' : ''}>一次性</option>
          </select>
        </div>
        <div class="form-group"><label>币种</label>
          <select name="currency">
            <option value="USD" ${(vps?.currency || 'USD') === 'USD' ? 'selected' : ''}>USD ($)</option>
            <option value="CNY" ${vps?.currency === 'CNY' ? 'selected' : ''}>CNY (¥)</option>
            <option value="EUR" ${vps?.currency === 'EUR' ? 'selected' : ''}>EUR (€)</option>
            <option value="HKD" ${vps?.currency === 'HKD' ? 'selected' : ''}>HKD (HK$)</option>
            <option value="GBP" ${vps?.currency === 'GBP' ? 'selected' : ''}>GBP (£)</option>
            <option value="JPY" ${vps?.currency === 'JPY' ? 'selected' : ''}>JPY (¥)</option>
          </select>
        </div>
        <div class="form-group"><label>价格 (金额)</label><input name="price" value="${esc(vps?.price || '')}" placeholder="如: 5.00 或 35" /></div>
        <div class="form-group"><label>付款日</label><input name="payment_day" value="${esc(vps?.payment_day || '')}" placeholder="如: 每月15日 或 2026-12-15" /></div>
        <div class="form-group"><label>流量刷新日 (1-31, 留空按1日)</label><input type="number" name="traffic_reset_day" value="${esc(vps?.traffic_reset_day || '')}" min="1" max="31" placeholder="默认每月 1 日" /></div>
        <div class="form-group"><label>到期日期</label><input type="date" name="expires_at" value="${esc(vps?.expires_at || '')}" /></div>
      </div>
      <div class="form-group"><label>备注</label><input name="notes" value="${esc(vps?.notes || '')}" /></div>`
    : '';

  openModal(
    isEdit ? `编辑 VPS: ${esc(vps.name)}` : '添加 VPS',
    `<form id="vps-form">
      <div class="grid-2">
        <div class="form-group"><label>IP 或域名 *</label><input name="host" value="${esc(vps?.host || '')}" required placeholder="192.168.0.21 或 node.example.com" /></div>
        <div class="form-group"><label>SSH 端口</label><input type="number" name="ssh_port" value="${vps?.ssh_port || 22}" min="1" max="65535" /></div>
        <div class="form-group"><label>SSH 用户名</label><input name="ssh_user" value="${esc(vps?.ssh_user || 'root')}" /></div>
        <div class="form-group"><label>认证方式</label>
          <select name="auth_type" id="vps-auth-type">
            <option value="password" ${initialAuth === 'password' ? 'selected' : ''}>密码认证</option>
            <option value="private_key" ${initialAuth === 'private_key' ? 'selected' : ''}>证书 / 私钥认证</option>
          </select>
        </div>
      </div>

      <div id="auth-password-box" class="form-group ${initialAuth === 'private_key' ? 'hidden' : ''}">
        <label>SSH 密码 ${isEdit ? '(留空则不修改)' : '*'}</label>
        <input type="text" class="masked-secret" id="vps-secret-pwd" autocomplete="off" spellcheck="false" placeholder="输入 SSH 登录密码" ${!isEdit && initialAuth === 'password' ? 'required' : ''} />
      </div>

      <div id="auth-key-box" class="form-group ${initialAuth === 'password' ? 'hidden' : ''}">
        <div class="row between">
          <label>SSH 私钥证书内容 ${isEdit ? '(留空则不修改)' : '*'}</label>
          <label class="btn btn-secondary btn-sm" style="cursor:pointer;margin-bottom:5px">
            导入私钥文件
            <input type="file" id="vps-key-file" class="hidden" accept=".pem,.key,.txt,*" />
          </label>
        </div>
        <textarea id="vps-secret-key" rows="4" placeholder="粘贴 -----BEGIN OPENSSH PRIVATE KEY----- 或点击右上角导入文件" ${!isEdit && initialAuth === 'private_key' ? 'required' : ''}></textarea>
      </div>

      ${editFieldsHtml}
      ${!isEdit ? '<p class="muted small mb-12" style="margin-bottom:12px">服务器名称将自动生成，服务商、资费、到期时间等可在添加后点击「编辑」补充。</p>' : ''}
      <button type="submit" class="btn btn-primary btn-full">${isEdit ? '保存更新' : '确认添加'}</button>
    </form>`
  );

  const authSelect = $('#vps-auth-type');
  const pwdBox = $('#auth-password-box');
  const keyBox = $('#auth-key-box');
  const pwdInput = $('#vps-secret-pwd');
  const keyInput = $('#vps-secret-key');

  authSelect.addEventListener('change', () => {
    const isKey = authSelect.value === 'private_key';
    pwdBox.classList.toggle('hidden', isKey);
    keyBox.classList.toggle('hidden', !isKey);
    if (!isEdit) {
      pwdInput.required = !isKey;
      keyInput.required = isKey;
    }
  });

  $('#vps-key-file').addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    keyInput.value = await file.text();
  });

  const regionSelect = $('#vps-region-select');
  const regionInput = $('#vps-region-input');
  if (regionSelect && regionInput) {
    regionSelect.addEventListener('change', () => {
      if (regionSelect.value === '__custom__') {
        regionInput.classList.remove('hidden');
        regionInput.focus();
      } else {
        regionInput.classList.add('hidden');
        regionInput.value = regionSelect.value;
      }
    });
  }

  const providerSelect = $('#vps-provider-select');
  const providerInput = $('#vps-provider-input');
  const providerUrlInput = $('#vps-provider-url');
  if (providerSelect && providerInput) {
    providerSelect.addEventListener('change', () => {
      if (providerSelect.value === '__custom__') {
        providerInput.classList.remove('hidden');
        providerInput.focus();
      } else {
        providerInput.classList.add('hidden');
        providerInput.value = providerSelect.value;
        if (providerUrlInput) {
          providerUrlInput.value = resolveProviderUrl(providerSelect.value, '');
        }
      }
    });
  }

  if (isEdit) {
    const previewEl = $('#icon-mgr-preview');
    const statusEl = $('#icon-mgr-status');
    const bgSelectEl = $('#icon-mgr-bg-mode');
    const syncPreviewBg = (iconUri, mode) => {
      if (!previewEl) return;
      if (!iconUri) {
        previewEl.classList.remove('bg-light', 'bg-dark');
        return;
      }
      applyIconBgToElement(previewEl, iconUri, mode || bgSelectEl?.value || 'auto');
    };
    const setPreview = (iconUri, msg, bgMode) => {
      if (previewEl) {
        previewEl.innerHTML = iconUri ? `<img src="${esc(iconUri)}" alt="" />` : '<span class="muted small">无</span>';
      }
      if (bgMode && bgSelectEl) bgSelectEl.value = bgMode;
      syncPreviewBg(iconUri, bgMode || bgSelectEl?.value || 'auto');
      if (statusEl && msg) statusEl.textContent = msg;
    };
    if (vps?.provider_icon) {
      syncPreviewBg(vps.provider_icon, vps.provider_icon_bg || 'auto');
    }

    bgSelectEl?.addEventListener('change', async () => {
      const nextMode = bgSelectEl.value;
      try {
        await api(`/api/vps/${vps.id}/icon/bg`, {
          method: 'PUT',
          body: JSON.stringify({ bgMode: nextMode })
        });
        const curImg = previewEl?.querySelector('img')?.getAttribute('src') || vps?.provider_icon || '';
        syncPreviewBg(curImg, nextMode);
        showToast('图标背景已更新');
        await refreshAll();
      } catch (err) {
        showToast(err.message, true);
      }
    });

    $('#icon-mgr-save-settings')?.addEventListener('click', async () => {
      const enabled = Boolean($('#icon-mgr-enabled')?.checked);
      const cacheDays = Number($('#icon-mgr-cache-days')?.value ?? 30);
      try {
        const res = await api('/api/vps/icon-settings', {
          method: 'PUT',
          body: JSON.stringify({ enabled, cacheDays })
        });
        state.iconSettings = res.settings;
        if (statusEl) statusEl.textContent = enabled ? `全局已启用（缓存 ${res.settings.cacheDays} 天）` : '全局图标展示已关闭';
        await refreshAll();
      } catch (err) {
        alert(err.message);
      }
    });

    $('#icon-mgr-refresh')?.addEventListener('click', async () => {
      if (statusEl) statusEl.textContent = '正在抓取站点图标...';
      try {
        const curProvider = providerSelect?.value === '__custom__' ? providerInput?.value : providerSelect?.value || vps.provider;
        const curUrl = providerUrlInput?.value ?? vps.provider_url;
        const res = await api(`/api/vps/${vps.id}/icon/refresh`, {
          method: 'POST',
          body: JSON.stringify({ provider: curProvider, provider_url: curUrl })
        });
        if (res.ok && res.icon) {
          setPreview(res.icon, '已缓存 (自动抓取)');
        } else {
          setPreview('', res.meta?.errorMsg || '未检测到自定义图标');
        }
        await refreshAll();
      } catch (err) {
        setPreview('', err.message);
      }
    });

    $('#icon-mgr-clear')?.addEventListener('click', async () => {
      try {
        await api(`/api/vps/${vps.id}/icon`, { method: 'DELETE' });
        setPreview('', '已清除图标');
        await refreshAll();
      } catch (err) {
        alert(err.message);
      }
    });

    $('#icon-mgr-apply-url')?.addEventListener('click', async () => {
      const url = ($('#icon-mgr-custom-url')?.value || '').trim();
      if (!url) return alert('请输入自定义图标 URL');
      if (statusEl) statusEl.textContent = '正在下载自定义图标...';
      try {
        const res = await api(`/api/vps/${vps.id}/icon/custom-url`, {
          method: 'POST',
          body: JSON.stringify({ url })
        });
        setPreview(res.icon, '已缓存 (自定义 URL)');
        await refreshAll();
      } catch (err) {
        if (statusEl) statusEl.textContent = err.message;
        alert(err.message);
      }
    });

    $('#icon-mgr-file')?.addEventListener('change', (e) => {
      const file = e.target.files?.[0];
      if (!file) return;
      if (file.size > 128 * 1024) {
        e.target.value = '';
        return alert('图标文件大小不能超过 128KB');
      }
      const reader = new FileReader();
      reader.onload = async () => {
        try {
          const dataUri = String(reader.result || '');
          const res = await api(`/api/vps/${vps.id}/icon/upload`, {
            method: 'POST',
            body: JSON.stringify({ data_uri: dataUri })
          });
          setPreview(res.icon, '已缓存 (本地上传)');
          await refreshAll();
        } catch (err) {
          alert(err.message);
        }
      };
      reader.readAsDataURL(file);
    });
  }

  $('#vps-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const payload = Object.fromEntries(new FormData(e.target));
    const secret = authSelect.value === 'private_key' ? keyInput.value.trim() : pwdInput.value;
    if (secret) {
      payload.secret = secret;
    } else if (!isEdit) {
      return alert('请填写 SSH 密码或私钥证书');
    }
    try {
      const saved = await api(isEdit ? `/api/vps/${vps.id}` : '/api/vps', {
        method: isEdit ? 'PUT' : 'POST',
        body: JSON.stringify(payload)
      });
      closeModal();
      await refreshAll();
      if (!isEdit && saved?.item?.id) {
        api(`/api/vps/${saved.item.id}/check`, { method: 'POST' })
          .then(async (checkRes) => {
            await refreshAll();
            if (!checkRes.ok && checkRes.gfwCheck) {
              alert(
                `主机「${saved.item.name}」连接无响应（${checkRes.error || '超时'}），已自动执行被墙检测：\n\n${checkRes.gfwCheck.summary}`
              );
            }
          })
          .catch(() => {});
      }
    } catch (err) {
      alert(err.message);
    }
  });
}

$('#btn-add-vps').addEventListener('click', () => showVpsForm(null));

window.editVps = (id) => {
  const v = state.vpsList.find((x) => String(x.id) === String(id));
  if (v) showVpsForm(v);
};

function addMonthsClamped(dateStr, months) {
  const m = String(dateStr || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return '';
  const y = Number(m[1]);
  const mon = Number(m[2]) - 1;
  const d = Number(m[3]);
  const targetMonthTotal = mon + months;
  const ny = y + Math.floor(targetMonthTotal / 12);
  const nm = ((targetMonthTotal % 12) + 12) % 12;
  const maxDay = new Date(Date.UTC(ny, nm + 1, 0)).getUTCDate();
  const nd = Math.min(d, maxDay);
  return `${ny}-${String(nm + 1).padStart(2, '0')}-${String(nd).padStart(2, '0')}`;
}

window.renewVps = (id) => {
  const v = state.vpsList.find((x) => String(x.id) === String(id));
  if (!v) return;
  const cycle = v.billing_cycle || 'monthly';
  const monthsPerCycle = cycle === 'yearly' ? 12 : cycle === 'quarterly' ? 3 : 1;
  const cycleText = BILLING_CYCLE_LABELS[cycle] || '月付';
  const nowD = new Date();
  const todayStr = `${nowD.getFullYear()}-${String(nowD.getMonth() + 1).padStart(2, '0')}-${String(nowD.getDate()).padStart(2, '0')}`;

  openModal(
    `续费确认 · ${esc(v.name)}`,
    `<form id="renew-vps-form">
      <div class="kv-line"><span class="kv-label">当前到期日:</span><span style="color:#ff7b7f">${esc(v.expires_at || '-')}</span></div>
      <div class="kv-line mb-12"><span class="kv-label">计费周期:</span><span class="badge">${esc(cycleText)}</span></div>
      <div class="grid-2">
        <div class="form-group">
          <label>续费周期数 (默认 1 个${esc(cycleText)}周期)</label>
          <input type="number" id="renew-periods" value="1" min="1" max="120" required />
        </div>
        <div class="form-group">
          <label>起算基准</label>
          <select id="renew-base-mode">
            <option value="expires" selected>从原到期日顺延 (${esc(v.expires_at)})</option>
            <option value="today">从今天起算 (${todayStr})</option>
          </select>
        </div>
      </div>
      <div class="form-group">
        <label>续费后新到期日 (可微调)</label>
        <input type="date" id="renew-next-expires" required />
      </div>
      <button type="submit" class="btn btn-primary btn-full">确认已续费并更新到期日</button>
    </form>`
  );

  const periodsEl = $('#renew-periods');
  const baseEl = $('#renew-base-mode');
  const nextEl = $('#renew-next-expires');

  const recalc = () => {
    const count = Math.max(1, Math.round(Number(periodsEl?.value || 1)));
    const baseDate = baseEl?.value === 'today' ? todayStr : v.expires_at || todayStr;
    if (nextEl) nextEl.value = addMonthsClamped(baseDate, monthsPerCycle * count);
  };
  periodsEl?.addEventListener('input', recalc);
  baseEl?.addEventListener('change', recalc);
  recalc();

  $('#renew-vps-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const nextDate = nextEl?.value;
    if (!nextDate) return;
    try {
      await api(`/api/vps/${v.id}`, {
        method: 'PUT',
        body: JSON.stringify({ expires_at: nextDate })
      });
      closeModal();
      showToast(`已更新「${v.name}」到期日为 ${nextDate}`);
      await refreshAll();
    } catch (err) {
      showToast(err.message, true);
    }
  });
};

function parseInvoiceText(rawText) {
  const text = String(rawText || '').trim();
  if (!text) return {};
  const low = text.toLowerCase();

  // 1. Provider matching (presets + company/seller aliases)
  const providerAliases = [
    { re: /cloudnium/i, name: 'Cloudnium' },
    { re: /哇沃|wawo/i, name: 'Wawo' },
    { re: /bytevirt/i, name: 'ByteVirt' },
    { re: /it7 networks|bandwagon|bwhncxnvxv/i, name: 'Bandwagon' },
    { re: /racknerd/i, name: 'RackNerd' },
    { re: /dmit/i, name: 'DMIT' },
    { re: /buyvm|frantech/i, name: 'BuyVM' },
    { re: /dartnode/i, name: 'DartNode' },
    { re: /chunkserve/i, name: 'ChunkServe' },
    { re: /nosla|bitsflow/i, name: 'NoSLA Cloud' },
    { re: /dogyun|狗云/i, name: 'DogYun' },
    { re: /natvps/i, name: 'NATVPS' },
    { re: /纳泰云|vpsnat/i, name: '纳泰云' }
  ];
  let provider = '';
  for (const a of providerAliases) {
    if (a.re.test(text)) {
      provider = a.name;
      break;
    }
  }
  if (!provider) {
    const sellerMatch = text.match(/(?:^|\n)\s*(?:From|Seller|支付给|Pay To)[:：\s]*\r?\n\s*([^\r\n]{2,50})/i);
    if (sellerMatch?.[1] && !/^(?:您好|Hello|http)/i.test(sellerMatch[1].trim())) {
      provider = sellerMatch[1].trim();
    }
  }
  let provider_url = resolveProviderUrl(provider, '');
  if (!provider_url) {
    const urlMatch = text.match(/https?:\/\/[a-z0-9.-]+(?::\d+)?(?:\/[^\s)\]]*)?/i);
    if (urlMatch?.[0]) {
      try {
        provider_url = new URL(urlMatch[0]).origin + '/';
      } catch {
        // ignore
      }
    }
  }

  // 2. Date format detection (DD/MM/YYYY vs MM/DD/YYYY vs YYYY-MM-DD / YYYY/MM/DD)
  let preferDmy = false;
  const slashMatches = Array.from(text.matchAll(/\b(\d{1,2})\/(\d{1,2})\/(\d{4})\b/g));
  for (const m of slashMatches) {
    if (Number(m[1]) > 12) {
      preferDmy = true;
      break;
    }
  }
  const parseDateStr = (s) => {
    if (!s) return null;
    let m = s.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})$/);
    if (m) {
      return { y: Number(m[1]), m: Number(m[2]), d: Number(m[3]) };
    }
    m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
    if (m) {
      const a = Number(m[1]);
      const b = Number(m[2]);
      const y = Number(m[3]);
      if (a > 12) return { y, m: b, d: a };
      if (b > 12) return { y, m: a, d: b };
      return preferDmy ? { y, m: b, d: a } : { y, m: a, d: b };
    }
    return null;
  };
  const fmtDate = (d) =>
    d ? `${d.y}-${String(d.m).padStart(2, '0')}-${String(d.d).padStart(2, '0')}` : '';

  // 3. Billing cycle, payment day & expires_at from "(start - end)" period
  let billing_cycle = '';
  let payment_day = '';
  let expires_at = '';
  let traffic_reset_day = '';

  const periodRe = /\((\d{4}[-/]\d{1,2}[-/]\d{1,2}|\d{1,2}\/\d{1,2}\/\d{4})\s*[-–]\s*(\d{4}[-/]\d{1,2}[-/]\d{1,2}|\d{1,2}\/\d{1,2}\/\d{4})\)/;
  const periodMatch = text.match(periodRe);
  if (periodMatch) {
    const startObj = parseDateStr(periodMatch[1]);
    const endObj = parseDateStr(periodMatch[2]);
    if (startObj && endObj) {
      expires_at = fmtDate(endObj);
      const t1 = Date.UTC(startObj.y, startObj.m - 1, startObj.d);
      const t2 = Date.UTC(endObj.y, endObj.m - 1, endObj.d);
      const diffDays = Math.round((t2 - t1) / 86400_000);
      if (diffDays >= 25 && diffDays <= 35) {
        billing_cycle = 'monthly';
        payment_day = `每月${startObj.d}日`;
      } else if (diffDays >= 85 && diffDays <= 100) {
        billing_cycle = 'quarterly';
        payment_day = `每季${startObj.d}日`;
      } else if (diffDays >= 340 && diffDays <= 380) {
        billing_cycle = 'yearly';
        payment_day = `每年${startObj.m}月${startObj.d}日`;
      }
      traffic_reset_day = String(startObj.d);
    }
  }
  if (!expires_at) {
    const dueMatch = text.match(/(?:Due Date|Due|到期日|到期时间)[:：\s]+(\d{4}[-/]\d{1,2}[-/]\d{1,2}|\d{1,2}\/\d{1,2}\/\d{4})/i);
    if (dueMatch) {
      const dueObj = parseDateStr(dueMatch[1]);
      if (dueObj) expires_at = fmtDate(dueObj);
    }
  }
  if (!billing_cycle) {
    if (/\bmonthly\b|月付/i.test(text)) billing_cycle = 'monthly';
    else if (/\bquarterly\b|季付/i.test(text)) billing_cycle = 'quarterly';
    else if (/\bannually\b|\byearly\b|年付/i.test(text)) billing_cycle = 'yearly';
  }

  // 4. Total price & currency (supports single-line & multi-line like "总计\n$8.00 USD")
  let price = '';
  let currency = '';
  const totalRegexes = [
    /(?:^|\n)\s*(?:Total\b|总计|应付金额|Amount Due\b)[:：\s\r\n]*([¥$€£])?\s*([\d,]+(?:\.\d{1,2})?)\s*(USD|CNY|RMB|EUR|GBP|HKD|JPY)?/i,
    /(?:^|\n)\s*(?:Sub\s*Total\b|Subtotal\b|小计)[:：\s\r\n]*([¥$€£])?\s*([\d,]+(?:\.\d{1,2})?)\s*(USD|CNY|RMB|EUR|GBP|HKD|JPY)?/i
  ];
  for (const re of totalRegexes) {
    const m = text.match(re);
    if (m?.[2]) {
      price = m[2].replace(/,/g, '');
      const sym = m[1] || '';
      const code = (m[3] || '').toUpperCase();
      if (code === 'RMB' || code === 'CNY') currency = 'CNY';
      else if (code) currency = code;
      else if (sym === '¥') currency = low.includes('jpy') ? 'JPY' : 'CNY';
      else if (sym === '€') currency = 'EUR';
      else if (sym === '£') currency = 'GBP';
      else if (sym === '$') currency = 'USD';
      break;
    }
  }

  // 5. Bandwidth / Traffic quota (supports "TB x 2" and "1000 GB" / "2TB" / "Unlimited")
  let traffic_quota = '';
  const unitFirstMatch = text.match(/(?:Bandwidth(?:\s*limit)?|Traffic|月流量|流量)[:：\s]*\b(TB|GB|MB)\s*[x×*]\s*(\d+(?:\.\d+)?)/i);
  const numFirstMatch = text.match(/(?:Bandwidth(?:\s*limit)?|Traffic|月流量|流量)[:：\s]*(\d+(?:\.\d+)?)\s*(TB|GB|MB)\b/i);
  if (unitFirstMatch) {
    traffic_quota = `${unitFirstMatch[2]}${unitFirstMatch[1].toUpperCase()}`;
  } else if (numFirstMatch) {
    traffic_quota = `${numFirstMatch[1]}${numFirstMatch[2].toUpperCase()}`;
  } else if (/(?:Bandwidth|Traffic|流量)[:：\s]*(?:Unlimited|无限)/i.test(text)) {
    traffic_quota = '无限';
  }

  // 6. Port speed / Interface bandwidth
  let bandwidth = '';
  const speedMatch = text.match(/(?:Port\s*Speed|Network\s*Rate|Port|带宽|速率)[:：\s]*(\d+(?:\.\d+)?\s*(?:Gbps|Mbps|G\b|M\b))/i);
  if (speedMatch?.[1]) {
    bandwidth = speedMatch[1].replace(/\s+/g, ' ').trim();
  }

  return {
    provider,
    provider_url,
    currency,
    price,
    billing_cycle,
    payment_day,
    traffic_reset_day,
    expires_at,
    traffic_quota,
    bandwidth
  };
}

window.openImportInvoice = (id) => {
  const v = state.vpsList.find((x) => String(x.id) === String(id));
  if (!v) return;

  const fieldDefs = [
    { key: 'provider', label: '服务商' },
    { key: 'provider_url', label: '服务商链接' },
    { key: 'currency', label: '币种' },
    { key: 'price', label: '价格' },
    { key: 'billing_cycle', label: '计费周期' },
    { key: 'payment_day', label: '付款日' },
    { key: 'traffic_reset_day', label: '流量刷新日 (1-31)' },
    { key: 'expires_at', label: '到期日' },
    { key: 'traffic_quota', label: '总流量额度' },
    { key: 'bandwidth', label: '接口带宽' }
  ];

  openModal(
    `导入 Invoice · ${esc(v.name)}`,
    `<div class="form-group">
      <div class="row between mb-4">
        <label style="margin:0">粘贴账单 (Invoice) 文本内容</label>
        <button type="button" class="btn btn-primary btn-sm" id="btn-parse-invoice">解析账单</button>
      </div>
      <textarea id="invoice-raw-input" rows="7" placeholder="粘贴 WHMCS / HostBill / 搬瓦工等账单文本（仅提取服务商、资费、周期、流量等字段，不会覆盖主机检测信息）" style="font-size:12px"></textarea>
    </div>
    <div id="invoice-preview-area" class="hidden">
      <div class="section-divider">识别结果预览（已有值默认保留不覆盖，可按需勾选修改）</div>
      <div id="invoice-fields-list"></div>
      <div class="row between mt-12">
        <span class="muted small">注：主机检测出的 OS / CPU / IP 等信息保持不变</span>
        <button type="button" class="btn btn-primary" id="btn-apply-invoice">确认导入选中项</button>
      </div>
    </div>`,
    'lg'
  );

  const renderPreview = (parsed) => {
    const area = $('#invoice-preview-area');
    const list = $('#invoice-fields-list');
    if (!area || !list) return;
    area.classList.remove('hidden');

    const rowsHtml = fieldDefs
      .map((f) => {
        const curVal = String(v[f.key] ?? '').trim();
        const newVal = String(parsed[f.key] ?? '').trim();
        if (!newVal) return '';
        const hasExisting = Boolean(curVal && !(f.key === 'billing_cycle' && curVal === 'monthly' && !v.price));
        const checked = !hasExisting;
        return `<div class="row gap-8" style="margin-bottom:8px;align-items:center">
          <input type="checkbox" class="inv-field-chk" data-key="${f.key}" ${checked ? 'checked' : ''} style="width:auto" />
          <span class="kv-label" style="min-width:120px">${esc(f.label)}:</span>
          <input type="text" class="inv-field-val" data-key="${f.key}" value="${esc(newVal)}" style="flex:1;padding:4px 8px" />
          <span class="muted small" style="min-width:130px">${
            hasExisting ? `当前: ${esc(curVal)} (默认保留)` : '当前为空 (将填入)'
          }</span>
        </div>`;
      })
      .filter(Boolean)
      .join('');

    list.innerHTML = rowsHtml || '<p class="muted small">未从文本中识别到可导入的账单字段，请确认粘贴内容完整。</p>';
  };

  $('#btn-parse-invoice')?.addEventListener('click', () => {
    const raw = ($('#invoice-raw-input')?.value || '').trim();
    if (!raw) return showToast('请先粘贴 Invoice 文本', true);
    renderPreview(parseInvoiceText(raw));
  });

  $('#btn-apply-invoice')?.addEventListener('click', async () => {
    const updates = {};
    $('#invoice-fields-list')
      ?.querySelectorAll('.inv-field-chk')
      .forEach((chk) => {
        if (!chk.checked) return;
        const k = chk.getAttribute('data-key');
        const valEl = $('#invoice-fields-list')?.querySelector(`.inv-field-val[data-key="${k}"]`);
        if (k && valEl) {
          updates[k] = valEl.value.trim();
        }
      });
    if (!Object.keys(updates).length) {
      return showToast('未勾选任何需要导入的字段', true);
    }
    try {
      await api(`/api/vps/${v.id}`, {
        method: 'PUT',
        body: JSON.stringify(updates)
      });
      closeModal();
      showToast(`已成功导入 ${Object.keys(updates).length} 项账单信息`);
      await refreshAll();
    } catch (err) {
      showToast(err.message, true);
    }
  });
};

window.deleteVps = async (id) => {
  if (!confirm('确定删除该 VPS 及其关联节点记录吗？')) return;
  await api(`/api/vps/${id}`, { method: 'DELETE' });
  await refreshAll();
};

window.powerVps = async (id, action) => {
  const v = state.vpsList.find((x) => String(x.id) === String(id));
  if (!v) return;

  if (action === 'reboot') {
    if (!confirm(`确认重启 VPS「${v.name} (${v.host})」吗？\n\n重启期间 SSH 与节点服务将短暂中断。`)) {
      return;
    }
  } else if (action === 'shutdown') {
    if (
      !confirm(
        `⚠️ 高危操作警告：确认要关闭 VPS「${v.name} (${v.host})」吗？\n\n特别提醒：一旦关机，本面板无法通过 SSH 唤醒，需要您前往服务商管理面板手动开机！`
      )
    ) {
      return;
    }
  }

  try {
    const res = await api(`/api/vps/${id}/power`, {
      method: 'POST',
      body: JSON.stringify({ action })
    });
    alert(res.message || '指令已发送');
    await refreshAll();
  } catch (err) {
    alert(err.message);
  }
};

window.checkVps = async (id) => {
  try {
    const res = await api(`/api/vps/${id}/check`, { method: 'POST' });
    if (!res.ok) {
      const gfwTip = res.gfwCheck ? `\n\n[被墙检测结果]\n${res.gfwCheck.summary}` : '';
      alert(`检测失败: ${res.error}${gfwTip}`);
    }
    await refreshAll();
  } catch (err) {
    alert(err.message);
  }
};

function ipVersionSelectHtml(vps, id) {
  const hasV6 = Boolean(vps?.ipv6 && vps.ipv6.trim());
  return `<div class="form-group">
    <label>IP 协议版本</label>
    <select id="${id}">
      <option value="ipv4" selected>IPv4</option>
      <option value="ipv6" ${hasV6 ? '' : 'disabled'}>${hasV6 ? 'IPv6' : 'IPv6 (该 VPS 未检测到 IPv6)'}</option>
    </select>
  </div>`;
}

window.openMediaCheck = (vpsId) => {
  const v = state.vpsList.find((x) => String(x.id) === String(vpsId));
  if (!v) return;
  openModal(
    `流媒体解锁检测 · ${esc(v.name)} (${esc(v.host)})`,
    `<div class="grid-2">
      <div class="form-group">
        <label>选择检测脚本 (已自动屏蔽广告与推广)</label>
        <select id="media-script-select">
          <option value="lmc999">lmc999/RegionRestrictionCheck (经典推荐)</option>
          <option value="1stream">1-stream/RegionRestrictionCheck (OneStream 分支)</option>
          <option value="unlocktest">HsukqiLee/MediaUnlockTest (Go 极速版)</option>
        </select>
      </div>
      ${ipVersionSelectHtml(v, 'media-ip-version')}
    </div>
    <button type="button" class="btn btn-primary btn-full mt-8" id="btn-start-media-check">开始流媒体检测</button>
    <div id="media-check-badges" class="row gap-8 wrap mt-12"></div>
    <div id="media-check-log" class="ansi-terminal mt-12 hidden"></div>
    <div id="media-check-raw-toggle"></div>`,
    'modal-xl'
  );

  api('/api/checks/scripts')
    .then((r) => {
      if (Array.isArray(r.media) && r.media.length) {
        $('#media-script-select').innerHTML = r.media
          .map((s) => `<option value="${esc(s.id)}">${esc(s.name)}</option>`)
          .join('');
      }
    })
    .catch(() => {});

  $('#btn-start-media-check').addEventListener('click', async () => {
    const btn = $('#btn-start-media-check');
    const badgesEl = $('#media-check-badges');
    const logEl = $('#media-check-log');
    const scriptId = $('#media-script-select').value;
    const ipVersion = $('#media-ip-version').value;
    btn.disabled = true;
    btn.textContent = '正在运行流媒体解锁检测 (约 15~60 秒)...';
    logEl.classList.remove('hidden');
    logEl.textContent = '正在连接目标 VPS 并执行检测脚本...\n';
    badgesEl.innerHTML = '';

    try {
      const resp = await fetch(`/api/checks/vps/${vpsId}/media`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${state.token}` },
        body: JSON.stringify({ scriptId, ipVersion })
      });
      const reader = resp.body.getReader();
      const decoder = new TextDecoder();
      let buf = '';
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        const lines = buf.split('\n');
        buf = lines.pop() || '';
        for (const line of lines) {
          if (!line.trim()) continue;
          const ev = JSON.parse(line);
          if (ev.type === 'log') {
            logEl.textContent += ev.message + '\n';
          } else if (ev.type === 'error') {
            logEl.textContent += `[ERROR] ${ev.message}\n`;
          } else if (ev.type === 'done') {
            badgesEl.innerHTML = (ev.report.items || []).map(mediaItemBadge).join('');
            logEl.innerHTML = ansiToHtml(ev.report.raw || '');
            const toggleBox = $('#media-check-raw-toggle');
            toggleBox.innerHTML = rawToggleButtonHtml(ev.report);
            bindRawToggle($('#modal-body'), ev.report);
            await refreshAll();
          }
        }
      }
    } catch (err) {
      logEl.textContent += `[异常] ${err.message}\n`;
    } finally {
      btn.disabled = false;
      btn.textContent = '重新检测流媒体解锁';
    }
  });
};

window.openIpRiskCheck = (vpsId) => {
  const v = state.vpsList.find((x) => String(x.id) === String(vpsId));
  if (!v) return;
  openModal(
    `IP 纯净度 / 风险评分检测 · ${esc(v.name)} (${esc(v.host)})`,
    `<div class="grid-2">
      <div class="form-group">
        <label>选择检测脚本 (已自动屏蔽广告与推广)</label>
        <select id="risk-script-select">
          <option value="ipquality">xykt/IPQuality (IP.Check.Place 权威体检)</option>
          <option value="multisource">Multi-Source Fast Check (内置多源极速评估)</option>
          <option value="ecs_ip">spiritLHLS/ecs-ip (融合怪 IP 质量模块)</option>
        </select>
      </div>
      ${ipVersionSelectHtml(v, 'risk-ip-version')}
    </div>
    <button type="button" class="btn btn-primary btn-full mt-8" id="btn-start-risk-check">开始 IP 风险评分检测</button>
    <div id="risk-check-badges" class="row gap-8 wrap mt-12"></div>
    <div id="risk-check-log" class="ansi-terminal mt-12 hidden"></div>
    <div id="risk-check-raw-toggle"></div>`,
    'modal-xl'
  );

  api('/api/checks/scripts')
    .then((r) => {
      if (Array.isArray(r.ipRisk) && r.ipRisk.length) {
        $('#risk-script-select').innerHTML = r.ipRisk
          .map((s) => `<option value="${esc(s.id)}">${esc(s.name)}</option>`)
          .join('');
      }
    })
    .catch(() => {});

  $('#btn-start-risk-check').addEventListener('click', async () => {
    const btn = $('#btn-start-risk-check');
    const badgesEl = $('#risk-check-badges');
    const logEl = $('#risk-check-log');
    const scriptId = $('#risk-script-select').value;
    const ipVersion = $('#risk-ip-version').value;
    btn.disabled = true;
    btn.textContent = '正在执行 IP 质量体检 (约 10~45 秒)...';
    logEl.classList.remove('hidden');
    logEl.textContent = '正在连接目标 VPS 并执行 IP 风险检测...\n';
    badgesEl.innerHTML = '';

    try {
      const resp = await fetch(`/api/checks/vps/${vpsId}/ip-risk`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${state.token}` },
        body: JSON.stringify({ scriptId, ipVersion })
      });
      const reader = resp.body.getReader();
      const decoder = new TextDecoder();
      let buf = '';
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        const lines = buf.split('\n');
        buf = lines.pop() || '';
        for (const line of lines) {
          if (!line.trim()) continue;
          const ev = JSON.parse(line);
          if (ev.type === 'log') {
            logEl.textContent += ev.message + '\n';
          } else if (ev.type === 'error') {
            logEl.textContent += `[ERROR] ${ev.message}\n`;
          } else if (ev.type === 'done') {
            badgesEl.innerHTML = ipRiskBadges(ev.report);
            logEl.innerHTML = ansiToHtml(ev.report.raw || '');
            const toggleBox = $('#risk-check-raw-toggle');
            toggleBox.innerHTML = rawToggleButtonHtml(ev.report);
            bindRawToggle($('#modal-body'), ev.report);
            await refreshAll();
          }
        }
      }
    } catch (err) {
      logEl.textContent += `[异常] ${err.message}\n`;
    } finally {
      btn.disabled = false;
      btn.textContent = '重新检测 IP 风险评分';
    }
  });
};

// --- Three-ISP Route Check (NextTrace) ---
window.openRouteCheck = async (vpsId) => {
  const v = state.vpsList.find((x) => String(x.id) === String(vpsId));
  if (!v) return;

  openModal(
    `三网路由检测 · ${esc(v.name)} (${esc(v.host)})`,
    `<div class="row between wrap gap-8">
      <div>NextTrace 状态：<span id="nt-version-badge" class="badge">正在检查...</span></div>
      <button class="btn btn-secondary btn-sm" id="btn-refresh-cities">自动更新测试 IP</button>
    </div>

    <div class="grid-2 mt-12">
      <div class="form-group">
        <div class="row between">
          <label>检测目标城市</label>
          <button type="button" class="btn btn-ghost btn-sm" id="btn-toggle-add-city">+ 添加自定义城市</button>
        </div>
        <select id="route-city-select"></select>
        <div id="route-city-ips" class="muted small mt-4"></div>
      </div>
      ${ipVersionSelectHtml(v, 'route-ip-version')}
    </div>
    <div class="form-group">
      <label class="row gap-8" style="cursor:pointer">
        <input type="checkbox" id="route-use-custom-args" style="width:auto" />
        <span>使用自定义 NextTrace 参数</span>
      </label>
      <input type="text" id="route-custom-args" class="mt-4" value="--ipv4 -q 1 -M" disabled />
    </div>

    <div id="add-city-box" class="card hidden mt-8" style="background:var(--bg);padding:12px">
      <div class="grid-2">
        <div class="form-group"><label>城市名称 *</label><input id="new-city-name" placeholder="如: 厦门 / 青岛" /></div>
        <div class="form-group"><label>电信测试 IP *</label><input id="new-city-ct" placeholder="例如 202.101.103.55" /></div>
        <div class="form-group"><label>联通测试 IP *</label><input id="new-city-cu" placeholder="例如 221.4.8.1" /></div>
        <div class="form-group"><label>移动测试 IP *</label><input id="new-city-cm" placeholder="例如 211.138.151.161" /></div>
      </div>
      <button type="button" class="btn btn-secondary btn-sm" id="btn-save-city">保存自定义城市</button>
    </div>

    <button type="button" class="btn btn-primary btn-full mt-12" id="btn-start-route-check">开始三网路由检测</button>
    <div id="route-progress-summary" class="row gap-8 wrap mt-12"></div>
    <div id="route-progress-log" class="code-box mt-8 hidden"></div>
    <div id="route-isp-panels" class="mt-12"></div>`,
    'modal-xl'
  );

  let cities = [];
  const citySelect = $('#route-city-select');
  const cityIpsEl = $('#route-city-ips');

  const renderCities = () => {
    const prev = citySelect.value;
    citySelect.innerHTML = cities
      .map((c) => `<option value="${esc(c.id)}">${esc(c.city)} ${c.is_builtin ? '' : '(自定义)'}</option>`)
      .join('');
    if (prev && cities.some((c) => c.id === prev)) citySelect.value = prev;
    updateSelectedCityIps();
  };

  const updateSelectedCityIps = () => {
    const c = cities.find((x) => x.id === citySelect.value);
    if (!c) {
      cityIpsEl.textContent = '';
      return;
    }
    cityIpsEl.innerHTML = `电信: <code>${esc(c.ct_ip)}</code> · 联通: <code>${esc(c.cu_ip)}</code> · 移动: <code>${esc(c.cm_ip)}</code>`;
  };

  citySelect.addEventListener('change', updateSelectedCityIps);

  $('#route-use-custom-args').addEventListener('change', (e) => {
    $('#route-custom-args').disabled = !e.target.checked;
  });

  $('#route-ip-version').addEventListener('change', (e) => {
    const isV6 = e.target.value === 'ipv6';
    if (!$('#route-use-custom-args').checked) {
      $('#route-custom-args').value = isV6 ? '--ipv6 -q 1 -M' : '--ipv4 -q 1 -M';
    }
  });

  $('#btn-toggle-add-city').addEventListener('click', () => {
    $('#add-city-box').classList.toggle('hidden');
  });

  $('#btn-save-city').addEventListener('click', async () => {
    try {
      const res = await api('/api/route/cities', {
        method: 'POST',
        body: JSON.stringify({
          city: $('#new-city-name').value.trim(),
          ct_ip: $('#new-city-ct').value.trim(),
          cu_ip: $('#new-city-cu').value.trim(),
          cm_ip: $('#new-city-cm').value.trim()
        })
      });
      cities = res.items || [];
      renderCities();
      $('#add-city-box').classList.add('hidden');
    } catch (err) {
      alert(err.message);
    }
  });

  $('#btn-refresh-cities').addEventListener('click', async () => {
    const btn = $('#btn-refresh-cities');
    btn.disabled = true;
    btn.textContent = '抓取更新中...';
    try {
      const res = await api('/api/route/cities/refresh', { method: 'POST' });
      cities = res.items || [];
      renderCities();
      alert(`已更新 ${res.updatedCount} 个城市的测试 IP`);
    } catch (err) {
      alert(err.message);
    } finally {
      btn.disabled = false;
      btn.textContent = '自动更新测试 IP';
    }
  });

  // Load cities and NextTrace version concurrently
  api('/api/route/cities')
    .then((r) => {
      cities = r.items || [];
      renderCities();
    })
    .catch(() => {});

  api(`/api/route/vps/${vpsId}/nexttrace`)
    .then((r) => {
      const badge = $('#nt-version-badge');
      if (r.installed) {
        badge.className = 'badge badge-success';
        badge.textContent = r.version;
      } else {
        badge.className = 'badge badge-warning';
        badge.textContent = '未安装 (检测时自动安装)';
      }
    })
    .catch(() => {
      $('#nt-version-badge').textContent = '检查失败';
    });

  $('#btn-start-route-check').addEventListener('click', async () => {
    const btn = $('#btn-start-route-check');
    const logEl = $('#route-progress-log');
    const sumEl = $('#route-progress-summary');
    const panelsEl = $('#route-isp-panels');
    btn.disabled = true;
    btn.textContent = '正在检测三网路由，请稍候...';
    logEl.classList.remove('hidden');
    logEl.textContent = '';
    sumEl.innerHTML = '';
    panelsEl.innerHTML = '';

    const customArgs = $('#route-use-custom-args').checked
      ? $('#route-custom-args').value.trim()
      : '';

    try {
      const resp = await fetch(`/api/route/vps/${vpsId}/run`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${state.token}`
        },
        body: JSON.stringify({
          cityId: citySelect.value,
          ipVersion: $('#route-ip-version').value,
          customArgs
        })
      });

      const reader = resp.body.getReader();
      const decoder = new TextDecoder();
      let buf = '';

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        const lines = buf.split('\n');
        buf = lines.pop() || '';
        for (const line of lines) {
          if (!line.trim()) continue;
          const ev = JSON.parse(line);
          if (ev.type === 'log') {
            logEl.textContent += ev.message + '\n';
            if (ev.nexttraceVersion) {
              const badge = $('#nt-version-badge');
              badge.className = 'badge badge-success';
              badge.textContent = ev.nexttraceVersion;
            }
          } else if (ev.type === 'isp') {
            sumEl.innerHTML += routeTierBadge(ev.data.isp, ev.data.tier);
            panelsEl.innerHTML += `
              <div class="card mt-8" style="background:var(--bg);padding:12px">
                <div class="row between wrap gap-8">
                  <div>${routeTierBadge(ev.data.isp, ev.data.tier)} <code>${esc(ev.data.ip)}</code></div>
                  <span class="muted small">ASN: ${esc(ev.data.asnSummary || '-')}</span>
                </div>
                <div class="ansi-terminal">${ansiToHtml(ev.data.raw || '')}</div>
              </div>`;
          } else if (ev.type === 'error') {
            logEl.textContent += `[ERROR] ${ev.message}\n`;
          } else if (ev.type === 'done') {
            logEl.textContent += '=== 检测完成 ===\n';
            await refreshAll();
          }
          logEl.scrollTop = logEl.scrollHeight;
        }
      }
    } catch (err) {
      logEl.textContent += `[异常] ${err.message}\n`;
    } finally {
      btn.disabled = false;
      btn.textContent = '重新开始三网路由检测';
    }
  });
};

// --- Floating Multi-Terminal Windows & Dock ---
function renderTerminalDock() {
  const dock = $('#terminal-dock');
  if (!dock) return;
  const minimized = state.terminalSessions.filter((s) => s.minimized);
  if (minimized.length === 0) {
    dock.classList.add('hidden');
    dock.innerHTML = '';
    return;
  }
  dock.classList.remove('hidden');
  dock.innerHTML =
    `<span class="term-dock-label">最小化终端 (${minimized.length}):</span>` +
    minimized
      .map((s) => {
        const dotCls = s.connState === 'connected' ? 'connected' : s.connState === 'closed' ? 'closed' : '';
        return `<div class="term-dock-item" data-restore-sid="${s.sid}" title="点击恢复终端窗口">
          <span class="term-status-dot ${dotCls}"></span>
          <span>${esc(s.shortTitle)}</span>
          <button type="button" class="term-dock-close" data-close-sid="${s.sid}" title="关闭终端">×</button>
        </div>`;
      })
      .join('');

  dock.querySelectorAll('[data-restore-sid]').forEach((item) => {
    item.addEventListener('click', (e) => {
      if (e.target.closest('[data-close-sid]')) return;
      restoreTerminalSession(Number(item.getAttribute('data-restore-sid')));
    });
  });
  dock.querySelectorAll('[data-close-sid]').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      closeTerminalSession(Number(btn.getAttribute('data-close-sid')));
    });
  });
}

function focusTerminalSession(sid) {
  state.terminalZ += 1;
  state.terminalSessions.forEach((s) => {
    const isTarget = s.sid === sid;
    s.winEl.classList.toggle('focused', isTarget);
    if (isTarget) {
      s.winEl.style.zIndex = String(state.terminalZ);
      s.term?.focus();
    }
  });
}

function fitTerminalSession(s) {
  if (!s || s.minimized || !s.term || !s.hostEl) return;
  try {
    if (s.fitAddon) {
      s.fitAddon.fit();
    } else {
      const rect = s.hostEl.getBoundingClientRect();
      if (rect.width > 40 && rect.height > 40) {
        const cols = Math.max(40, Math.floor((rect.width - 14) / 7.8));
        const rows = Math.max(10, Math.floor((rect.height - 8) / 16));
        s.term.resize(cols, rows);
      }
    }
    if (s.ws && s.ws.readyState === WebSocket.OPEN) {
      s.ws.send(JSON.stringify({ type: 'resize', cols: s.term.cols, rows: s.term.rows }));
    }
  } catch {
    // ignore fit errors when hidden
  }
}

function minimizeTerminalSession(sid) {
  const s = state.terminalSessions.find((x) => x.sid === sid);
  if (!s) return;
  s.minimized = true;
  s.winEl.classList.add('minimized');
  renderTerminalDock();
}

function restoreTerminalSession(sid) {
  const s = state.terminalSessions.find((x) => x.sid === sid);
  if (!s) return;
  s.minimized = false;
  s.winEl.classList.remove('minimized');
  focusTerminalSession(sid);
  renderTerminalDock();
  requestAnimationFrame(() => fitTerminalSession(s));
}

function toggleMaximizeTerminalSession(sid) {
  const s = state.terminalSessions.find((x) => x.sid === sid);
  if (!s) return;
  s.maximized = !s.maximized;
  s.winEl.classList.toggle('maximized', s.maximized);
  const maxBtn = s.winEl.querySelector('[data-action="maximize"]');
  if (maxBtn) {
    maxBtn.textContent = s.maximized ? '❐' : '□';
    maxBtn.title = s.maximized ? '还原' : '最大化';
  }
  focusTerminalSession(sid);
  requestAnimationFrame(() => fitTerminalSession(s));
}

function closeTerminalSession(sid) {
  const idx = state.terminalSessions.findIndex((x) => x.sid === sid);
  if (idx === -1) return;
  const [s] = state.terminalSessions.splice(idx, 1);
  if (s.resizeObserver) s.resizeObserver.disconnect();
  if (s.ws) {
    try {
      s.ws.close();
    } catch {
      // ignore
    }
  }
  if (s.term) {
    try {
      s.term.dispose();
    } catch {
      // ignore
    }
  }
  s.winEl.remove();
  renderTerminalDock();
}

window.openSsh = (id) => {
  const v = state.vpsList.find((x) => String(x.id) === String(id));
  if (!v) return;
  const layer = $('#terminal-windows-layer');
  if (!layer) return;

  state.terminalSeq += 1;
  const sid = state.terminalSeq;
  const sameVpsCount = state.terminalSessions.filter((s) => String(s.vpsId) === String(id)).length;
  const suffix = sameVpsCount > 0 ? ` #${sameVpsCount + 1}` : '';
  const shortTitle = `${v.name}${suffix}`;
  const fullTitle = `${v.name}${suffix} · ${v.ssh_user}@${v.host}:${v.ssh_port}`;

  const w = Math.min(780, Math.round(window.innerWidth * 0.84));
  const h = Math.min(480, Math.round(window.innerHeight * 0.72));
  const offset = ((state.terminalSessions.length % 6) * 26);
  const left = Math.max(12, Math.min(window.innerWidth - w - 12, Math.round((window.innerWidth - w) / 2) + offset));
  const top = Math.max(12, Math.min(window.innerHeight - h - 56, Math.round((window.innerHeight - h) / 2) + offset));

  const winEl = document.createElement('div');
  winEl.className = 'terminal-window focused';
  state.terminalZ += 1;
  winEl.style.cssText = `left:${left}px;top:${top}px;width:${w}px;height:${h}px;z-index:${state.terminalZ};`;
  winEl.innerHTML = `
    <div class="term-win-header">
      <div class="term-win-title">
        <span class="term-status-dot"></span>
        <span>${esc(fullTitle)}</span>
      </div>
      <div class="term-win-controls">
        <button type="button" class="term-win-btn" data-action="minimize" title="最小化">—</button>
        <button type="button" class="term-win-btn" data-action="maximize" title="最大化">□</button>
        <button type="button" class="term-win-btn close" data-action="close" title="关闭">×</button>
      </div>
    </div>
    <div class="term-win-body">
      <div class="term-xterm-host"></div>
    </div>
    <div class="term-quick-bar">
      <input type="text" class="term-quick-input" placeholder="单次命令执行 (如: systemctl status xray)" />
      <button type="button" class="btn btn-primary btn-sm term-quick-btn">执行</button>
    </div>
    <pre class="term-quick-out hidden"></pre>
    <div class="term-resize-handle" title="拖拽缩放窗口"></div>
  `;
  layer.appendChild(winEl);

  const dotEl = winEl.querySelector('.term-status-dot');
  const hostEl = winEl.querySelector('.term-xterm-host');
  const headerEl = winEl.querySelector('.term-win-header');
  const resizeHandle = winEl.querySelector('.term-resize-handle');
  const quickInput = winEl.querySelector('.term-quick-input');
  const quickBtn = winEl.querySelector('.term-quick-btn');
  const quickOut = winEl.querySelector('.term-quick-out');

  const session = {
    sid,
    vpsId: id,
    shortTitle,
    winEl,
    hostEl,
    term: null,
    fitAddon: null,
    ws: null,
    resizeObserver: null,
    minimized: false,
    maximized: false,
    connState: 'connecting'
  };
  state.terminalSessions.push(session);
  focusTerminalSession(sid);

  if (state.runtime === 'node' && window.Terminal) {
    const term = new window.Terminal({
      cursorBlink: true,
      fontSize: 13,
      theme: { background: '#000000' }
    });
    const FitCtor = window.FitAddon?.FitAddon || window.FitAddon;
    if (typeof FitCtor === 'function') {
      const fitAddon = new FitCtor();
      term.loadAddon(fitAddon);
      session.fitAddon = fitAddon;
    }
    term.open(hostEl);
    session.term = term;

    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const ws = new WebSocket(`${proto}//${location.host}/ws/ssh/${id}?token=${encodeURIComponent(state.token)}`);
    session.ws = ws;
    ws.onopen = () => {
      session.connState = 'connected';
      dotEl?.classList.remove('closed');
      dotEl?.classList.add('connected');
      fitTerminalSession(session);
      renderTerminalDock();
    };
    ws.onmessage = (ev) => term.write(ev.data);
    ws.onclose = () => {
      session.connState = 'closed';
      dotEl?.classList.remove('connected');
      dotEl?.classList.add('closed');
      term.write('\r\n\x1b[33m[连接已断开]\x1b[0m\r\n');
      renderTerminalDock();
    };
    term.onData((data) => {
      if (ws.readyState === WebSocket.OPEN) ws.send(data);
    });

    if (typeof ResizeObserver !== 'undefined') {
      const ro = new ResizeObserver(() => fitTerminalSession(session));
      ro.observe(hostEl);
      session.resizeObserver = ro;
    }
    requestAnimationFrame(() => fitTerminalSession(session));
  } else {
    winEl.querySelector('.term-win-body')?.classList.add('hidden');
    session.connState = 'connected';
    dotEl?.classList.add('connected');
  }

  // Focus on click
  winEl.addEventListener('mousedown', () => focusTerminalSession(sid));

  // Window buttons
  winEl.querySelector('[data-action="minimize"]')?.addEventListener('click', (e) => {
    e.stopPropagation();
    minimizeTerminalSession(sid);
  });
  winEl.querySelector('[data-action="maximize"]')?.addEventListener('click', (e) => {
    e.stopPropagation();
    toggleMaximizeTerminalSession(sid);
  });
  winEl.querySelector('[data-action="close"]')?.addEventListener('click', (e) => {
    e.stopPropagation();
    closeTerminalSession(sid);
  });
  headerEl?.addEventListener('dblclick', (e) => {
    if (e.target.closest('button')) return;
    toggleMaximizeTerminalSession(sid);
  });

  // Drag window by header
  headerEl?.addEventListener('mousedown', (e) => {
    if (e.target.closest('button') || session.maximized) return;
    e.preventDefault();
    const startX = e.clientX;
    const startY = e.clientY;
    const rect = winEl.getBoundingClientRect();
    const onMove = (ev) => {
      const nextL = Math.max(0, Math.min(window.innerWidth - 120, rect.left + (ev.clientX - startX)));
      const nextT = Math.max(0, Math.min(window.innerHeight - 60, rect.top + (ev.clientY - startY)));
      winEl.style.left = `${nextL}px`;
      winEl.style.top = `${nextT}px`;
    };
    const onUp = () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  });

  // Resize window by bottom-right handle
  resizeHandle?.addEventListener('mousedown', (e) => {
    if (session.maximized) return;
    e.preventDefault();
    e.stopPropagation();
    const startX = e.clientX;
    const startY = e.clientY;
    const rect = winEl.getBoundingClientRect();
    const onMove = (ev) => {
      const nextW = Math.max(400, Math.min(window.innerWidth - rect.left - 8, rect.width + (ev.clientX - startX)));
      const nextH = Math.max(260, Math.min(window.innerHeight - rect.top - 8, rect.height + (ev.clientY - startY)));
      winEl.style.width = `${nextW}px`;
      winEl.style.height = `${nextH}px`;
      fitTerminalSession(session);
    };
    const onUp = () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
      fitTerminalSession(session);
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  });

  // Quick single-command fallback bar
  const runQuick = async () => {
    const cmd = quickInput?.value.trim();
    if (!cmd || !quickOut) return;
    quickOut.classList.remove('hidden');
    quickOut.textContent = '执行中...';
    try {
      const res = await api(`/api/vps/${id}/exec`, {
        method: 'POST',
        body: JSON.stringify({ command: cmd })
      });
      quickOut.textContent = `[Exit ${res.code} | ${res.durationMs}ms]\n${res.stdout}\n${res.stderr}`.trim();
    } catch (err) {
      quickOut.textContent = `错误: ${err.message}`;
    }
  };
  quickBtn?.addEventListener('click', runQuick);
  quickInput?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      runQuick();
    }
  });
};

// --- Software Management (Xray & NextTrace) ---
let activeSoftware = 'xray';

async function loadSoftwareReleases(sw) {
  const select = $('#sw-version-select');
  select.innerHTML = `<option value="">加载版本列表中...</option>`;
  try {
    const res = await api(`/api/software/${sw}/releases`);
    const items = res.items || [];
    select.innerHTML = items.length
      ? items.map((v) => `<option value="${esc(v)}">${esc(v)}</option>`).join('')
      : `<option value="">暂无版本列表</option>`;
  } catch {
    select.innerHTML = `<option value="">获取失败，请手动输入</option>`;
  }
}

$$('[data-sw]').forEach((btn) => {
  btn.addEventListener('click', () => {
    $$('[data-sw]').forEach((b) => b.classList.remove('active'));
    btn.classList.add('active');
    activeSoftware = btn.dataset.sw;
    const isAgent = activeSoftware === 'agent';
    $('#sw-target-label').textContent =
      activeSoftware === 'xray'
        ? 'Xray 批量管理'
        : activeSoftware === 'nexttrace'
          ? 'NextTrace 批量管理'
          : 'BlessingAgent 只读监控探针';
    $('#btn-sw-restart').classList.toggle('hidden', activeSoftware === 'nexttrace');
    $('#btn-sw-update').classList.toggle('hidden', isAgent);
    $('#sw-version-row').classList.toggle('hidden', isAgent);
    $('#sw-version-custom').placeholder =
      activeSoftware === 'xray' ? '或手动输入版本号 (如 v1.8.24)' : '或手动输入版本号 (如 v1.7.6)';
    renderSoftwareChecklist();
    if (!isAgent) {
      loadSoftwareReleases(activeSoftware);
    }
  });
});

function renderSoftwareChecklist() {
  const el = $('#software-vps-checklist');
  if (!state.vpsList.length) {
    el.innerHTML = `<span class="muted">请先添加 VPS</span>`;
    return;
  }
  el.innerHTML = state.vpsList
    .map((v) => {
      const verInfo =
        activeSoftware === 'xray'
          ? `Xray: ${v.xray_status}${v.xray_version ? ' (' + v.xray_version + ')' : ''}`
          : activeSoftware === 'nexttrace'
            ? `NextTrace: ${v.sys_info?.NEXTTRACE_VER || '未检测/未安装'}`
            : `探针: ${v.agent_status}${v.agent_version ? ' (' + v.agent_version + ')' : ''}`;
      return `<label class="check-card">
        <input type="checkbox" name="sw-vps" value="${v.id}" />
        <div>
          <div><strong>${esc(v.name)}</strong></div>
          <div class="muted small">${esc(v.host)} · ${esc(verInfo)}</div>
        </div>
      </label>`;
    })
    .join('');
}

function renderSoftwareTasks(tasks) {
  const el = $('#software-tasks-list');
  if (!tasks.length) {
    el.innerHTML = `<p class="muted">暂无任务记录</p>`;
    return;
  }
  el.innerHTML = tasks
    .slice(0, 10)
    .map((t) => {
      let results = [];
      try {
        results = JSON.parse(t.results_json || '[]');
      } catch {}
      const detailHtml = results
        .map(
          (r) => `<div class="mt-4">
            ${r.success ? '✅' : '❌'} <strong>${esc(r.name)}</strong> (${r.durationMs || 0}ms)
            <pre class="code-box mt-4">${esc(r.output || '')}</pre>
          </div>`
        )
        .join('');
      return `<div class="card mt-8" style="background:var(--bg)">
        <div class="row between">
          <div><strong>${esc((t.software || 'xray').toUpperCase())} · ${esc(t.action)}</strong> <span class="muted small">by ${esc(t.created_by)} · ${esc(t.created_at)}</span></div>
          ${statusBadge(t.status)}
        </div>
        ${detailHtml}
      </div>`;
    })
    .join('');
}

async function runSoftwareBatch(action, version, triggerBtn) {
  const vpsIds = $$('input[name="sw-vps"]:checked').map((i) => i.value);
  if (!vpsIds.length) return alert('请至少选择一台 VPS');
  if (
    action === 'uninstall' &&
    !confirm(`确定要从选中的 ${vpsIds.length} 台 VPS 卸载 ${activeSoftware.toUpperCase()} 吗？`)
  ) {
    return;
  }

  triggerBtn.disabled = true;
  const origText = triggerBtn.textContent;
  triggerBtn.textContent = '执行中...';
  try {
    if (activeSoftware === 'agent') {
      await api('/api/monitor/agent/batch', {
        method: 'POST',
        body: JSON.stringify({ vpsIds, action })
      });
    } else {
      await api('/api/software/batch', {
        method: 'POST',
        body: JSON.stringify({ software: activeSoftware, vpsIds, action, version })
      });
    }
    await refreshAll();
  } catch (err) {
    alert(err.message);
  } finally {
    triggerBtn.disabled = false;
    triggerBtn.textContent = origText;
  }
}

$$('[data-sw-action]').forEach((btn) => {
  btn.addEventListener('click', () => runSoftwareBatch(btn.dataset.swAction, '', btn));
});

$('#btn-sw-switch').addEventListener('click', () => {
  const ver = $('#sw-version-custom').value.trim() || $('#sw-version-select').value;
  if (!ver) return alert('请选择或输入目标版本号');
  runSoftwareBatch('switch_version', ver, $('#btn-sw-switch'));
});

// --- Real-time Monitor & SLA ---
function formatSpeed(bps) {
  return `${formatBytes(bps)}/s`;
}

function formatUptime(sec) {
  const s = Number(sec || 0);
  if (!s) return '-';
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  return d > 0 ? `${d}d ${h}h` : h > 0 ? `${h}h ${m}m` : `${m}m`;
}

function progressHtml(pct) {
  const val = Math.max(0, Math.min(100, Number(pct || 0)));
  const cls = val >= 85 ? 'danger' : val >= 65 ? 'warn' : '';
  return `<div class="progress-bar"><div class="progress-fill ${cls}" style="width:${val}%"></div></div>`;
}

function slaText(val) {
  if (val === null || val === undefined) return '<span class="muted">-</span>';
  const cls = val >= 99 ? 'badge-success' : val >= 95 ? 'badge-warning' : 'badge-danger';
  return `<span class="badge ${cls}">${val}%</span>`;
}

let monitorMode = 'push';
let monitorPulling = false;

async function triggerSshPull(showAlert = false) {
  if (monitorPulling) return;
  monitorPulling = true;
  const pullBtn = $('#btn-monitor-ssh-pull');
  if (pullBtn) {
    pullBtn.disabled = true;
    pullBtn.textContent = 'SSH 采集中...';
  }
  try {
    await api('/api/monitor/pull-ssh', { method: 'POST', body: '{}' });
    await loadMonitorSummary(false);
  } catch (err) {
    if (showAlert) alert(err.message);
  } finally {
    monitorPulling = false;
    if (pullBtn) {
      pullBtn.disabled = false;
      pullBtn.textContent = 'SSH 保底拉取一次';
    }
  }
}

async function loadMonitorSummary(allowAutoPull = true) {
  try {
    const res = await api('/api/monitor/summary');
    monitorMode = res.monitorMode || 'push';

    if (!$('#cfg-agent-url').value) {
      $('#cfg-agent-url').value = res.agentReportUrl || location.origin;
    }
    if ($('#cfg-monitor-mode')) $('#cfg-monitor-mode').value = monitorMode;
    if ($('#cfg-agent-interval')) $('#cfg-agent-interval').value = res.agentIntervalSec || 5;
    if ($('#cfg-agent-report-interval')) {
      $('#cfg-agent-report-interval').value = res.agentReportIntervalSec || (state.runtime === 'cloudflare-workers' ? 300 : 5);
      updateOfflineThresholdHint();
    }

    if (allowAutoPull && monitorMode === 'ssh_pull') {
      await triggerSshPull(false);
      return;
    }

    const tbody = $('#monitor-table-body');
    const items = res.items || [];
    if (!items.length) {
      tbody.innerHTML = `<tr><td colspan="10" class="muted">暂无 VPS，请先添加 VPS 并在「软件管理 -> BlessingAgent」中安装探针</td></tr>`;
      return;
    }
    tbody.innerHTML = items
      .map((v) => {
        const m = v.metrics || {};
        const hasM = typeof m.cpuPct === 'number';
        const isPull = m.source === 'ssh_pull';
        const stateHtml = isPull
          ? `${statusBadge('online')} <span class="badge badge-info">SSH拉取</span>`
          : `${statusBadge(v.agent_status)}<div class="muted small mt-4">${esc(v.agent_version || '')}</div>`;
        return `<tr>
          <td><strong>${esc(v.name)}</strong><div class="muted small"><code>${esc(v.host)}</code> ${v.node_group ? `· ${esc(v.node_group)}` : ''}</div></td>
          <td>${stateHtml}</td>
          <td>${hasM ? `<div>${m.cpuPct}%</div>${progressHtml(m.cpuPct)}` : '<span class="muted">-</span>'}</td>
          <td>${hasM ? `<div class="small">${m.memPct}% (${Math.round(m.memUsedMb)}/${Math.round(m.memTotalMb)}MB)</div>${progressHtml(m.memPct)}` : '<span class="muted">-</span>'}</td>
          <td>${hasM ? `<div class="small">${m.diskPct}% ${m.diskTotalGb ? `(${m.diskUsedGb}/${m.diskTotalGb} GB)` : ''}</div>${progressHtml(m.diskPct)}` : '<span class="muted">-</span>'}</td>
          <td>${hasM ? `<div class="small">↑ ${formatSpeed(m.txBps)}</div><div class="small">↓ ${formatSpeed(m.rxBps)}</div>` : '<span class="muted">-</span>'}</td>
          <td>${hasM && m.rxTotalBytes !== undefined ? `<div class="small">↑ ${formatBytes(m.txTotalBytes)}</div><div class="small">↓ ${formatBytes(m.rxTotalBytes)}</div>` : '<span class="muted">-</span>'}</td>
          <td>${hasM ? `<div class="small">负载: ${[m.load1, m.load5 ?? '-', m.load15 ?? '-'].join(', ')}</div><div class="muted small">在线: ${formatUptime(m.uptimeSec)}</div>` : '<span class="muted">-</span>'}</td>
          <td>
            <div class="row gap-8 wrap" style="gap:4px">
              ${slaText(v.sla?.h24)} ${slaText(v.sla?.d7)} ${slaText(v.sla?.d30)}
            </div>
          </td>
          <td>
            <button class="btn btn-secondary btn-sm" onclick="window.openMonitorCharts('${v.id}', '${esc(v.name)}')">趋势图</button>
          </td>
        </tr>`;
      })
      .join('');
  } catch (err) {
    console.error(err);
  }
}

let activeCharts = [];

function destroyActiveCharts() {
  for (const ch of activeCharts) {
    try {
      ch.destroy();
    } catch {}
  }
  activeCharts = [];
}

window.openMonitorCharts = async (vpsId, vpsName) => {
  destroyActiveCharts();
  openModal(
    `历史监控趋势 · ${esc(vpsName)}`,
    `<div class="row between wrap gap-8">
      <div class="subtabs" id="chart-range-tabs" style="margin:0">
        <button class="subtab" data-range="5m">5m</button>
        <button class="subtab active" data-range="1h">1h</button>
        <button class="subtab" data-range="24h">24h</button>
        <button class="subtab" data-range="7d">7d</button>
        <button class="subtab" data-range="30d">30d</button>
      </div>
      <span id="chart-points-info" class="muted small">加载中...</span>
    </div>
    <div class="card mt-12" style="background:var(--bg)">
      <div class="muted small" style="margin-bottom:6px">CPU &amp; 内存使用率 (%)</div>
      <div style="height:210px"><canvas id="chart-cpu-mem"></canvas></div>
    </div>
    <div class="card mt-12" style="background:var(--bg)">
      <div class="muted small" style="margin-bottom:6px">实时网速趋势 (↑ 上行 / ↓ 下行, KB/s)</div>
      <div style="height:210px"><canvas id="chart-net-speed"></canvas></div>
    </div>`,
    'modal-xl'
  );

  const loadRange = async (range) => {
    $('#chart-points-info').textContent = '加载中...';
    try {
      const res = await api(`/api/monitor/vps/${vpsId}/history?range=${encodeURIComponent(range)}`);
      const pts = res.points || [];
      $('#chart-points-info').textContent = `共 ${pts.length} 个采样点 (${range})`;

      const labels = pts.map((p) => {
        const d = new Date(p.ts);
        if (range === '5m' || range === '1h') {
          return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
        }
        if (range === '24h') {
          return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
        }
        return `${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, '0')}:00`;
      });

      destroyActiveCharts();
      if (!window.Chart) {
        $('#chart-points-info').textContent = 'Chart.js 未加载，请检查网络';
        return;
      }

      const commonOpts = {
        responsive: true,
        maintainAspectRatio: false,
        interaction: { mode: 'index', intersect: false },
        plugins: { legend: { labels: { color: '#cbd5e1' } } },
        scales: {
          x: { ticks: { color: '#8f9bb8', maxTicksLimit: 10 }, grid: { color: 'rgba(255,255,255,0.06)' } },
          y: { ticks: { color: '#8f9bb8' }, grid: { color: 'rgba(255,255,255,0.06)' }, beginAtZero: true }
        }
      };

      const ch1 = new window.Chart($('#chart-cpu-mem'), {
        type: 'line',
        data: {
          labels,
          datasets: [
            {
              label: 'CPU %',
              data: pts.map((p) => p.cpuPct),
              borderColor: '#4f7cff',
              backgroundColor: 'rgba(79,124,255,0.15)',
              tension: 0.25,
              pointRadius: pts.length > 60 ? 0 : 2
            },
            {
              label: '内存 %',
              data: pts.map((p) => p.memPct),
              borderColor: '#30a46c',
              backgroundColor: 'rgba(48,164,108,0.12)',
              tension: 0.25,
              pointRadius: pts.length > 60 ? 0 : 2
            }
          ]
        },
        options: {
          ...commonOpts,
          scales: {
            ...commonOpts.scales,
            y: { ...commonOpts.scales.y, max: 100 }
          }
        }
      });

      const ch2 = new window.Chart($('#chart-net-speed'), {
        type: 'line',
        data: {
          labels,
          datasets: [
            {
              label: '↑ 上行 (KB/s)',
              data: pts.map((p) => Math.round((p.txBps / 1024) * 10) / 10),
              borderColor: '#f5a623',
              backgroundColor: 'rgba(245,166,35,0.12)',
              tension: 0.25,
              pointRadius: pts.length > 60 ? 0 : 2
            },
            {
              label: '↓ 下行 (KB/s)',
              data: pts.map((p) => Math.round((p.rxBps / 1024) * 10) / 10),
              borderColor: '#22d3ee',
              backgroundColor: 'rgba(34,211,238,0.12)',
              tension: 0.25,
              pointRadius: pts.length > 60 ? 0 : 2
            }
          ]
        },
        options: commonOpts
      });

      activeCharts.push(ch1, ch2);
    } catch (err) {
      $('#chart-points-info').textContent = `加载失败: ${err.message}`;
    }
  };

  $$('#chart-range-tabs .subtab').forEach((btn) => {
    btn.addEventListener('click', () => {
      $$('#chart-range-tabs .subtab').forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      loadRange(btn.dataset.range);
    });
  });

  loadRange('1h');
};

$('#btn-monitor-refresh')?.addEventListener('click', () => loadMonitorSummary(true));
$('#btn-monitor-ssh-pull')?.addEventListener('click', () => triggerSshPull(true));
$('#btn-toggle-monitor-cfg')?.addEventListener('click', () => {
  $('#monitor-cfg-card').classList.toggle('hidden');
});

function updateOfflineThresholdHint() {
  const el = $('#cfg-offline-threshold-hint');
  const inp = $('#cfg-agent-report-interval');
  if (!el || !inp) return;
  const sec = Math.max(2, Math.min(3600, Number(inp.value) || 5));
  const thresholdSec = Math.max(30, sec * 2 + 15);
  el.textContent = `离线判定阈值: ${thresholdSec} 秒（联动上报间隔）`;
}

$('#cfg-agent-report-interval')?.addEventListener('input', updateOfflineThresholdHint);

const MONITOR_PRESETS = {
  home_tunnel: {
    mode: 'push',
    collect: 5,
    report: 5,
    guide: `
      <div><strong>🏠 家宽/内网 (Cloudflare Tunnel)</strong>：5s 采集 + 5s 实时上报（不计入 CF 额度、不开家宽端口）。</div>
      <div style="margin-top:6px;padding-top:6px;border-top:1px dashed var(--border)">
        <div><strong>Cloudflare 配置教程（5 步完成）：</strong></div>
        <div>1. 登录 Cloudflare → 左侧 <strong>保护与连接 → Tunnels</strong> → 点击 <strong>创建隧道</strong> → 选择 <strong>Cloudflared</strong>，命名后保存。</div>
        <div>2. 将 Cloudflare 页面提供的三段命令分别粘贴到下方（支持一键读取剪贴板；其中第 2 项或第 3 项任填一个即可提取 Token），面板机将自动安装并<strong>强制改用 <code>--protocol http2</code></strong>：</div>
        <div style="margin:6px 0;padding:8px 10px;border-radius:6px;background:rgba(7,11,21,0.75);border:1px solid var(--border)">
          <div class="form-group" style="margin-bottom:8px">
            <div class="row between mb-4">
              <label style="margin:0">① Install cloudflared (可选，留空由面板自动安装)</label>
              <button type="button" class="btn btn-secondary btn-sm cf-paste-btn" data-target="cf-tunnel-cmd-install">读取剪贴板</button>
            </div>
            <textarea id="cf-tunnel-cmd-install" rows="2" placeholder="粘贴 Install cloudflared 命令..." style="font-family:ui-monospace,monospace;font-size:11px"></textarea>
          </div>
          <div class="form-group" style="margin-bottom:8px">
            <div class="row between mb-4">
              <label style="margin:0">② Install as service (必填其一)</label>
              <button type="button" class="btn btn-secondary btn-sm cf-paste-btn" data-target="cf-tunnel-cmd-service">读取剪贴板</button>
            </div>
            <textarea id="cf-tunnel-cmd-service" rows="2" placeholder="sudo cloudflared service install eyJ..." style="font-family:ui-monospace,monospace;font-size:11px"></textarea>
          </div>
          <div class="form-group" style="margin-bottom:8px">
            <div class="row between mb-4">
              <label style="margin:0">③ Or, run tunnel (manual) (可选，若未填②则从此处提取 Token)</label>
              <button type="button" class="btn btn-secondary btn-sm cf-paste-btn" data-target="cf-tunnel-cmd-manual">读取剪贴板</button>
            </div>
            <textarea id="cf-tunnel-cmd-manual" rows="2" placeholder="cloudflared tunnel run --token eyJ..." style="font-family:ui-monospace,monospace;font-size:11px"></textarea>
          </div>
          <div class="row between wrap gap-8 mt-8">
            <span class="muted small" id="cf-tunnel-install-status">仅提取 Token 安全安装，不会执行任意脚本</span>
            <button type="button" class="btn btn-primary btn-sm" id="btn-cf-tunnel-install">面板机自动安装并启用 HTTP/2</button>
          </div>
          <pre id="cf-tunnel-install-log" class="code-box mt-8 hidden" style="max-height:120px;font-size:11px"></pre>
        </div>
        <div>3. 在 Cloudflare 页面点击隧道名 → <strong>添加路由</strong> → <strong>已发布的应用程序</strong>，选择域并填入子域名，Service URL 填入 <code>http://localhost:${esc(location.port || '3000')}</code>（对应面板实际端口），点击 <strong>添加路由</strong> 保存。</div>
        <div>4. <em>（可选防缓存）</em>在域名 <strong>缓存 (Caching) → Cache Rules</strong> 加一条规则：URI Path 以 <code>/api/</code> 开头时设为 <strong>Bypass cache</strong>。</div>
        <div>5. 回到此处，将下方「探针上报基准 URL」改为 <code>https://panel.yourdomain.com</code>，勾选「同步更新并重启已安装的探针」并保存。</div>
      </div>`
  },
  public_vps: {
    mode: 'push',
    collect: 5,
    report: 5,
    guide:
      '<strong>🖥️ 公网独立 VPS</strong>：5s 采集 + 5s 实时上报，原生直连低延迟。建议为面板配置 Caddy/Nginx HTTPS 反代，并将下方「探针上报基准 URL」核对为公网 HTTPS 地址（如 <code>https://panel.yourdomain.com</code>）。'
  },
  cf_workers: {
    mode: 'push',
    collect: 5,
    report: 300,
    guide:
      '<strong>☁️ Cloudflare Workers + D1</strong>：本地每 5s 采集、每 <strong>300s (5分钟)</strong> 批量上报一次（离线阈值自动联动为 615s），兼顾 5s 粒度图表与 D1 免费额度。请确保「探针上报基准 URL」为 Workers 域名，并在「面板管理 → SSH 中继设置」配好加密中继。'
  },
  home_pull: {
    mode: 'ssh_pull',
    collect: 5,
    report: 5,
    guide:
      '<strong>🔒 无域名内网 (SSH 保底拉取)</strong>：无需域名、无需 Tunnel、零入站端口，由面板机通过 SSH 主动拉取指标（适合纯内网面板或临时保底，需手动或等待面板拉取）。'
  }
};

$('#monitor-preset-bar')?.querySelectorAll('[data-preset]').forEach((btn) => {
  btn.addEventListener('click', () => {
    const key = btn.getAttribute('data-preset');
    const p = MONITOR_PRESETS[key];
    if (!p) return;

    $('#monitor-preset-bar')
      ?.querySelectorAll('[data-preset]')
      .forEach((b) => {
        const active = b === btn;
        b.classList.toggle('btn-primary', active);
        b.classList.toggle('btn-secondary', !active && b.getAttribute('data-preset') !== 'home_pull');
        b.classList.toggle('btn-ghost', !active && b.getAttribute('data-preset') === 'home_pull');
      });

    if ($('#cfg-monitor-mode')) $('#cfg-monitor-mode').value = p.mode;
    if ($('#cfg-agent-interval')) $('#cfg-agent-interval').value = p.collect;
    if ($('#cfg-agent-report-interval')) $('#cfg-agent-report-interval').value = p.report;
    updateOfflineThresholdHint();

    const urlInput = $('#cfg-agent-url');
    if (urlInput && p.mode === 'push') {
      const cur = urlInput.value.trim();
      const isLocal = /^https?:\/\/(127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|localhost)/i.test(cur);
      if (key === 'home_tunnel' && (!cur || isLocal)) {
        urlInput.placeholder = '请填写 Tunnel 公网 HTTPS 域名，例如 https://panel.yourdomain.com';
        urlInput.focus();
      } else if ((key === 'public_vps' || key === 'cf_workers') && !cur) {
        urlInput.value = location.origin;
      }
    }

    const guideEl = $('#monitor-preset-guide');
    if (guideEl) {
      guideEl.innerHTML = p.guide;
      if (key === 'home_tunnel') {
        guideEl.querySelectorAll('.cf-paste-btn').forEach((pBtn) => {
          pBtn.addEventListener('click', async () => {
            const targetId = pBtn.getAttribute('data-target');
            const ta = targetId ? document.getElementById(targetId) : null;
            if (!ta) return;
            if (!navigator.clipboard || typeof navigator.clipboard.readText !== 'function') {
              ta.focus();
              return showToast('当前非 HTTPS 环境浏览器限制自动读取剪贴板，请直接 Ctrl+V 粘贴', true);
            }
            try {
              const txt = await navigator.clipboard.readText();
              if (!txt) return showToast('剪贴板为空', true);
              ta.value = txt.trim();
              showToast('已从剪贴板填入');
            } catch {
              ta.focus();
              showToast('无法读取剪贴板（需授予权限或使用 HTTPS），请直接 Ctrl+V 粘贴', true);
            }
          });
        });

        $('#btn-cf-tunnel-install')?.addEventListener('click', () => {
          const installCmd = ($('#cf-tunnel-cmd-install')?.value || '').trim();
          const serviceCmd = ($('#cf-tunnel-cmd-service')?.value || '').trim();
          const manualCmd = ($('#cf-tunnel-cmd-manual')?.value || '').trim();
          const statusEl = $('#cf-tunnel-install-status');
          const logEl = $('#cf-tunnel-install-log');
          const btnEl = $('#btn-cf-tunnel-install');
          if (!serviceCmd && !manualCmd) {
            return showToast('请至少在「Install as service」或「Or, run tunnel」框中粘贴命令', true);
          }

          openModal(
            '⚠️ 公网暴露与口令安全风险提示',
            `<div class="error-banner" style="line-height:1.7">
              <div><strong>重要安全警告：</strong></div>
              <div>1. 完成下一步（绑定 Cloudflare 公共主机名）后，<strong>整个面板（含所有主机的 SSH 凭据与终端控制权）都将可通过公网访问</strong>！</div>
              <div>2. 若面板当前仍在使用初始密码（<code>admin123</code>）或弱口令，极易遭到扫描爆破，导致全部受控主机失陷。</div>
              <div>3. 建议：立即更换高强度管理员密码，关闭不必要的自助注册，并可在 Cloudflare Zero Trust 为面板域名额外开启 Access 认证。</div>
            </div>
            <label class="row gap-8 mt-12" style="cursor:pointer;align-items:flex-start">
              <input type="checkbox" id="cf-risk-ack-check" style="width:auto;margin-top:3px" />
              <span class="small">我已知晓配置 Tunnel 后面板将暴露于公网，并已确认当前未使用初始密码或弱口令（或将立即修改强密码）。</span>
            </label>
            <div class="row between wrap gap-8 mt-16">
              <button type="button" class="btn btn-secondary btn-sm" id="cf-risk-go-pwd">先去修改密码</button>
              <div class="row gap-8">
                <button type="button" class="btn btn-ghost btn-sm" id="cf-risk-cancel">取消</button>
                <button type="button" class="btn btn-danger btn-sm" id="cf-risk-confirm" disabled>确认已知情，继续安装</button>
              </div>
            </div>`
          );

          const ackCheck = $('#cf-risk-ack-check');
          const confirmBtn = $('#cf-risk-confirm');
          ackCheck?.addEventListener('change', () => {
            if (confirmBtn) confirmBtn.disabled = !ackCheck.checked;
          });
          $('#cf-risk-cancel')?.addEventListener('click', closeModal);
          $('#cf-risk-go-pwd')?.addEventListener('click', () => {
            closeModal();
            $('#btn-change-pwd')?.click();
          });

          confirmBtn?.addEventListener('click', async () => {
            if (!ackCheck?.checked) return;
            closeModal();
            btnEl.disabled = true;
            btnEl.textContent = '正在安装并配置 HTTP/2...';
            if (statusEl) statusEl.textContent = '正在面板机执行安装，请稍候（约 5~30 秒）...';
            try {
              const res = await api('/api/admin/cloudflared/install', {
                method: 'POST',
                body: JSON.stringify({ installCmd, serviceCmd, manualCmd })
              });
              if (statusEl) statusEl.textContent = res.message || '安装并启动成功';
              if (logEl) {
                logEl.classList.remove('hidden');
                logEl.textContent = [res.stdout, res.stderr].filter(Boolean).join('\n') || 'Done';
              }
              showToast('cloudflared 已安装并启用 HTTP/2');
            } catch (err) {
              if (statusEl) statusEl.textContent = `安装失败: ${err.message}`;
              if (logEl) {
                logEl.classList.remove('hidden');
                logEl.textContent = err.message;
              }
              showToast(err.message, true);
            } finally {
              btnEl.disabled = false;
              btnEl.textContent = '面板机自动安装并启用 HTTP/2';
            }
          });
        });
      }
    }
  });
});

$('#monitor-cfg-form')?.addEventListener('submit', async (e) => {
  e.preventDefault();
  const btn = $('#btn-save-monitor-cfg');
  btn.disabled = true;
  btn.textContent = '保存中...';
  try {
    const collectSec = Number($('#cfg-agent-interval').value || 5);
    const reportSec = Number($('#cfg-agent-report-interval')?.value || collectSec);
    const res = await api('/api/monitor/config', {
      method: 'PUT',
      body: JSON.stringify({
        monitorMode: $('#cfg-monitor-mode').value,
        agentIntervalSec: collectSec,
        agentReportIntervalSec: reportSec,
        agentReportUrl: $('#cfg-agent-url').value.trim(),
        applyToInstalled: $('#cfg-apply-installed').checked
      })
    });
    alert(
      $('#cfg-apply-installed').checked
        ? `配置已保存，已同步更新 ${res.appliedCount || 0} 台已安装探针`
        : '探针与采集配置已保存'
    );
    await loadMonitorSummary(true);
  } catch (err) {
    alert(err.message);
  } finally {
    btn.disabled = false;
    btn.textContent = '保存探针配置';
  }
});

$('#monitor-auto-refresh')?.addEventListener('change', () => {
  if ($('#monitor-auto-refresh').checked) startMonitorPolling();
  else stopMonitorPolling();
});

// Load initial releases when app starts
loadSoftwareReleases(activeSoftware);

// --- Node Deployment ---
function renderDeploySection() {
  const select = $('#deploy-template-select');
  select.innerHTML = state.templates
    .map((t) => `<option value="${t.id}">${esc(t.name)} (${t.protocol}/${t.transport}/${t.security})</option>`)
    .join('');

  const sniSelect = $('#deploy-sni-select');
  const sniInput = $('#deploy-sni');
  if (sniSelect && sniInput) {
    sniSelect.onchange = () => {
      if (sniSelect.value === '__custom__') {
        sniInput.classList.remove('hidden');
        sniInput.focus();
      } else {
        sniInput.classList.add('hidden');
        sniInput.value = sniSelect.value;
      }
    };
  }

  const updateTplInfo = () => {
    const tpl = state.templates.find((t) => t.id === select.value);
    if (!tpl) return;
    $('#deploy-template-desc').textContent = tpl.description || '';
    $('#deploy-port').value = tpl.default_port || 443;
    try {
      const p = JSON.parse(tpl.template_json || '{}');
      const sniVal = p.sni || (tpl.security === 'reality' ? 'www.fastly.com' : '');
      if (sniSelect && sniInput) {
        const hasOpt = Array.from(sniSelect.options).some((o) => o.value === sniVal);
        if (hasOpt) {
          sniSelect.value = sniVal;
          sniInput.classList.add('hidden');
          sniInput.value = sniVal;
        } else if (sniVal) {
          sniSelect.value = '__custom__';
          sniInput.classList.remove('hidden');
          sniInput.value = sniVal;
        } else {
          sniSelect.value = 'www.fastly.com';
          sniInput.classList.add('hidden');
          sniInput.value = tpl.security === 'reality' ? 'www.fastly.com' : '';
        }
      }
      $('#deploy-path').value = p.path || '';
    } catch {}
  };
  select.onchange = updateTplInfo;
  updateTplInfo();

  const cl = $('#deploy-vps-checklist');
  cl.innerHTML = state.vpsList.length
    ? state.vpsList
        .map(
          (v) => `<label class="check-card">
            <input type="checkbox" name="dep-vps" value="${v.id}" />
            <div><strong>${esc(v.name)}</strong><div class="muted small">${esc(v.host)}</div></div>
          </label>`
        )
        .join('')
    : `<span class="muted">请先添加 VPS</span>`;
}

function formatBytes(bytes) {
  const b = Number(bytes || 0);
  if (!b) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.min(units.length - 1, Math.floor(Math.log(b) / Math.log(1024)));
  return `${(b / Math.pow(1024, i)).toFixed(i === 0 ? 0 : 2)} ${units[i]}`;
}

function renderNodesTable() {
  const tbody = $('#nodes-table-body');
  if (!state.nodes.length) {
    tbody.innerHTML = `<tr><td colspan="5" class="muted">暂无已部署节点</td></tr>`;
    return;
  }
  tbody.innerHTML = state.nodes
    .map((n) => {
      const up = Number(n.uplink_bytes || 0);
      const down = Number(n.downlink_bytes || 0);
      const total = up + down;
      return `<tr>
        <td><strong>${esc(n.name)}</strong><div class="muted small">${esc(n.vps_name || '')}</div></td>
        <td><span class="badge badge-info">${esc(n.protocol.toUpperCase())}</span></td>
        <td><code>${esc(n.host)}:${n.port}</code></td>
        <td>
          <div class="kv-line"><span class="kv-label">↑ 上传:</span><span>${formatBytes(up)}</span></div>
          <div class="kv-line"><span class="kv-label">↓ 下载:</span><span>${formatBytes(down)}</span></div>
          <div class="kv-line"><span class="kv-label">总流量:</span><strong>${formatBytes(total)}</strong></div>
        </td>
        <td>
          <div class="row gap-8 wrap">
            <button class="btn btn-secondary btn-sm" onclick="window.copyNodeUri(this, '${esc(n.id)}')">复制链接</button>
            <button class="btn btn-primary btn-sm" onclick="window.showNodeQr('${esc(n.id)}')">二维码</button>
            <button class="btn btn-secondary btn-sm" onclick="window.editNode('${esc(n.id)}')">编辑</button>
            <button class="btn btn-danger btn-sm" onclick="window.deleteNode('${esc(n.id)}')">删除</button>
          </div>
        </td>
      </tr>`;
    })
    .join('');
}

$('#btn-sync-node-stats')?.addEventListener('click', async () => {
  const btn = $('#btn-sync-node-stats');
  btn.disabled = true;
  const orig = btn.textContent;
  btn.textContent = '同步中...';
  try {
    const res = await api('/api/nodes/sync-stats', { method: 'POST' });
    await refreshAll();
    const errs = (res.results || []).filter((r) => !r.success);
    if (errs.length) {
      alert(errs.map((e) => `${e.name}: ${e.message}`).join('\n'));
    }
  } catch (err) {
    alert(err.message);
  } finally {
    btn.disabled = false;
    btn.textContent = orig;
  }
});

window.copyText = async (txt) => {
  const ok = await safeCopyText(txt);
  showToast(ok ? '已复制到剪贴板' : '复制失败，请手动复制', !ok);
};

window.copyNodeUri = async (btn, nodeId) => {
  const n = state.nodes.find((x) => String(x.id) === String(nodeId));
  if (!n) return;
  const ok = await safeCopyText(n.share_uri);
  if (!ok) {
    showToast('当前环境限制自动写入剪贴板，请手动复制', true);
    return;
  }
  showToast('已复制节点链接');
  const orig = btn.textContent;
  btn.textContent = '✓ 已复制';
  setTimeout(() => {
    btn.textContent = orig;
  }, 1500);
};

window.showNodeQr = (nodeId) => {
  const n = state.nodes.find((x) => String(x.id) === String(nodeId));
  if (!n) return;
  openModal(
    `节点分享二维码 · ${esc(n.name)}`,
    `<div style="text-align:center">
      <div id="node-qr-wrap" style="display:inline-block;background:#fff;padding:6px;border-radius:10px"></div>
      <div class="form-group mt-12" style="text-align:left">
        <label>节点链接 (${esc(n.protocol.toUpperCase())})</label>
        <textarea id="node-qr-uri" rows="3" readonly onclick="this.select()">${esc(n.share_uri)}</textarea>
      </div>
      <button type="button" class="btn btn-primary btn-full" onclick="window.copyNodeUri(this, '${esc(n.id)}')">复制节点链接</button>
    </div>`
  );
  renderQrCode($('#node-qr-wrap'), n.share_uri, 220);
};

window.editNode = (nodeId) => {
  const n = state.nodes.find((x) => String(x.id) === String(nodeId));
  if (!n) return;
  let p = {};
  try {
    p = JSON.parse(n.node_params_json || '{}');
  } catch {
    p = {};
  }

  openModal(
    `编辑节点 · ${esc(n.name)}`,
    `<form id="edit-node-form">
      <div class="section-divider">基础配置</div>
      <div class="grid-2">
        <div class="form-group"><label>节点名称 *</label><input name="name" value="${esc(n.name)}" required /></div>
        <div class="form-group"><label>协议</label>
          <select name="protocol">
            <option value="vless" ${n.protocol === 'vless' ? 'selected' : ''}>VLESS</option>
            <option value="vmess" ${n.protocol === 'vmess' ? 'selected' : ''}>VMess</option>
            <option value="trojan" ${n.protocol === 'trojan' ? 'selected' : ''}>Trojan</option>
          </select>
        </div>
        <div class="form-group"><label>服务器地址 (IP/域名) *</label><input name="host" value="${esc(n.host)}" required /></div>
        <div class="form-group"><label>监听端口 *</label><input type="text" inputmode="numeric" name="port" value="${esc(n.port)}" required /></div>
        <div class="form-group"><label>UUID / 密码 *</label><input name="credential" value="${esc(n.credential)}" required /></div>
        <div class="form-group"><label>状态</label>
          <select name="enabled">
            <option value="1" ${n.enabled ? 'selected' : ''}>启用 (包含在订阅中)</option>
            <option value="0" ${!n.enabled ? 'selected' : ''}>禁用</option>
          </select>
        </div>
      </div>

      <div class="section-divider">传输与安全设置</div>
      <div class="grid-2">
        <div class="form-group"><label>传输方式 (network)</label>
          <select name="transport">
            <option value="tcp" ${(p.transport || 'tcp') === 'tcp' ? 'selected' : ''}>TCP</option>
            <option value="ws" ${p.transport === 'ws' ? 'selected' : ''}>WebSocket (ws)</option>
            <option value="grpc" ${p.transport === 'grpc' ? 'selected' : ''}>gRPC</option>
          </select>
        </div>
        <div class="form-group"><label>安全类型 (security)</label>
          <select name="security">
            <option value="reality" ${(p.security || 'none') === 'reality' ? 'selected' : ''}>Reality</option>
            <option value="tls" ${p.security === 'tls' ? 'selected' : ''}>TLS</option>
            <option value="none" ${(p.security || 'none') === 'none' ? 'selected' : ''}>None</option>
          </select>
        </div>
        <div class="form-group"><label>SNI / 伪装域名</label><input name="sni" value="${esc(p.sni || '')}" placeholder="www.fastly.com" /></div>
        <div class="form-group"><label>Reality Dest (目标地址:端口)</label><input name="dest" value="${esc(p.dest || '')}" placeholder="www.fastly.com:443" /></div>
        <div class="form-group"><label>uTLS Fingerprint (fp)</label>
          <select name="fingerprint">
            <option value="chrome" ${(p.fingerprint || 'chrome') === 'chrome' ? 'selected' : ''}>chrome</option>
            <option value="firefox" ${p.fingerprint === 'firefox' ? 'selected' : ''}>firefox</option>
            <option value="safari" ${p.fingerprint === 'safari' ? 'selected' : ''}>safari</option>
            <option value="ios" ${p.fingerprint === 'ios' ? 'selected' : ''}>ios</option>
            <option value="android" ${p.fingerprint === 'android' ? 'selected' : ''}>android</option>
            <option value="random" ${p.fingerprint === 'random' ? 'selected' : ''}>random</option>
          </select>
        </div>
        <div class="form-group"><label>VLESS Flow</label>
          <select name="flow">
            <option value="" ${!p.flow ? 'selected' : ''}>无 (留空，WS/gRPC 等适用)</option>
            <option value="xtls-rprx-vision" ${p.flow === 'xtls-rprx-vision' ? 'selected' : ''}>xtls-rprx-vision</option>
            <option value="xtls-rprx-vision-udp443" ${p.flow === 'xtls-rprx-vision-udp443' ? 'selected' : ''}>xtls-rprx-vision-udp443</option>
          </select>
        </div>
      </div>

      <div class="section-divider">Reality / WS / gRPC / TLS 详细参数</div>
      <div class="grid-2">
        <div class="form-group"><label>Reality PublicKey (pbk)</label><input name="publicKey" value="${esc(p.publicKey || '')}" /></div>
        <div class="form-group"><label>Reality PrivateKey</label><input name="privateKey" value="${esc(p.privateKey || '')}" /></div>
        <div class="form-group"><label>Reality ShortId (sid, 留空则分享链接不带)</label><input name="shortId" value="${esc(p.shortId || '')}" placeholder="留空表示不启用 sid" /></div>
        <div class="form-group"><label>WebSocket Path</label><input name="path" value="${esc(p.path || '')}" placeholder="/vless-ws" /></div>
        <div class="form-group"><label>gRPC ServiceName</label><input name="serviceName" value="${esc(p.serviceName || '')}" placeholder="grpc" /></div>
        <div class="form-group"><label>VMess AlterId</label><input type="text" inputmode="numeric" name="alterId" value="${esc(p.alterId ?? 0)}" /></div>
        <div class="form-group"><label>TLS 证书路径 (certPath)</label><input name="certPath" value="${esc(p.certPath || '')}" placeholder="/etc/ssl/panel/fullchain.pem" /></div>
        <div class="form-group"><label>TLS 私钥路径 (keyPath)</label><input name="keyPath" value="${esc(p.keyPath || '')}" placeholder="/etc/ssl/panel/privkey.pem" /></div>
      </div>

      <label class="row gap-8 mt-8" style="cursor:pointer;margin-bottom:12px">
        <input type="checkbox" name="syncToVps" checked style="width:auto" />
        <span>保存后同步下发 config.json 到 VPS 并重启 Xray</span>
      </label>

      <button type="submit" class="btn btn-primary btn-full" id="btn-save-edit-node">保存节点配置</button>
    </form>`,
    'modal-xl'
  );

  $('#edit-node-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = $('#btn-save-edit-node');
    const fd = new FormData(e.target);
    const syncToVps = fd.get('syncToVps') === 'on';
    const payload = {
      name: fd.get('name'),
      protocol: fd.get('protocol'),
      host: fd.get('host'),
      port: Number(fd.get('port') || 443),
      credential: fd.get('credential'),
      enabled: Number(fd.get('enabled') || 1),
      syncToVps,
      params: {
        transport: fd.get('transport'),
        security: fd.get('security'),
        sni: fd.get('sni'),
        dest: fd.get('dest') || (fd.get('sni') ? `${fd.get('sni')}:443` : ''),
        fingerprint: fd.get('fingerprint'),
        flow: fd.get('flow'),
        publicKey: fd.get('publicKey'),
        privateKey: fd.get('privateKey'),
        shortId: fd.get('shortId'),
        path: fd.get('path'),
        serviceName: fd.get('serviceName'),
        alterId: Number(fd.get('alterId') || 0),
        certPath: fd.get('certPath'),
        keyPath: fd.get('keyPath')
      }
    };

    btn.disabled = true;
    btn.textContent = syncToVps ? '正在保存并下发重启 Xray...' : '正在保存...';
    try {
      const res = await api(`/api/nodes/${n.id}`, {
        method: 'PUT',
        body: JSON.stringify(payload)
      });
      closeModal();
      await refreshAll();
      if (res.message) alert(res.message);
    } catch (err) {
      alert(err.message);
    } finally {
      btn.disabled = false;
      btn.textContent = '保存节点配置';
    }
  });
};

window.deleteNode = async (id) => {
  if (!confirm('确认删除该节点记录？')) return;
  await api(`/api/nodes/${id}`, { method: 'DELETE' });
  await refreshAll();
};

$('#btn-deploy-batch').addEventListener('click', async () => {
  const vpsIds = $$('input[name="dep-vps"]:checked').map((i) => i.value);
  const templateId = $('#deploy-template-select').value;
  if (!vpsIds.length || !templateId) return alert('请选择模板和目标 VPS');

  const overrides = {};
  const sni = $('#deploy-sni').value.trim();
  const path = $('#deploy-path').value.trim();
  if (sni) {
    overrides.sni = sni;
    overrides.dest = `${sni}:443`;
  }
  if (path) overrides.path = path;

  const btn = $('#btn-deploy-batch');
  btn.disabled = true;
  btn.textContent = '正在下发配置并重启 Xray...';
  try {
    const res = await api('/api/nodes/deploy-batch', {
      method: 'POST',
      body: JSON.stringify({
        vpsIds,
        templateId,
        port: Number($('#deploy-port').value || 443),
        nodeNamePrefix: $('#deploy-prefix').value.trim(),
        overrides
      })
    });
    $('#deploy-results').innerHTML = (res.results || [])
      .map(
        (r) =>
          `<div class="mt-4">${r.success ? '✅' : '❌'} <strong>${esc(r.name)}</strong>: ${esc(r.message)}</div>`
      )
      .join('');
    await refreshAll();
  } catch (err) {
    alert(err.message);
  } finally {
    btn.disabled = false;
    btn.textContent = '一键批量部署节点';
  }
});

$('#btn-add-template').addEventListener('click', () => {
  openModal(
    '新建节点模板',
    `<form id="tpl-form">
      <div class="form-group"><label>模板名称</label><input name="name" required placeholder="自定义 VLESS WS" /></div>
      <div class="grid-2">
        <div class="form-group"><label>协议</label><select name="protocol"><option value="vless">VLESS</option><option value="vmess">VMess</option><option value="trojan">Trojan</option></select></div>
        <div class="form-group"><label>传输</label><select name="transport"><option value="tcp">TCP</option><option value="ws">WebSocket</option><option value="grpc">gRPC</option></select></div>
        <div class="form-group"><label>安全</label><select name="security"><option value="reality">Reality</option><option value="tls">TLS</option><option value="none">None</option></select></div>
        <div class="form-group"><label>默认端口</label><input type="number" name="default_port" value="443" /></div>
      </div>
      <div class="form-group"><label>说明</label><input name="description" /></div>
      <button type="submit" class="btn btn-primary btn-full">保存模板</button>
    </form>`
  );
  $('#tpl-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const payload = Object.fromEntries(new FormData(e.target));
    await api('/api/nodes/templates', { method: 'POST', body: JSON.stringify(payload) });
    closeModal();
    await refreshAll();
  });
});

// --- Subscriptions ---
function renderSubsTable() {
  const tbody = $('#subs-table-body');
  if (!state.subscriptions.length) {
    tbody.innerHTML = `<tr><td colspan="5" class="muted">暂无订阅链接，请点击右上角「+ 新建订阅」</td></tr>`;
    return;
  }
  tbody.innerHTML = state.subscriptions
    .map((s) => {
      const baseUrl = `${location.origin}/sub/${s.token}`;
      return `<tr>
        <td><strong>${esc(s.name)}</strong><div class="muted small">${esc(s.expires_at || '永久有效')}</div></td>
        <td>${s.access_count}</td>
        <td>${s.enabled ? '<span class="badge badge-success">启用</span>' : '<span class="badge badge-danger">禁用</span>'}</td>
        <td>
          <div class="row gap-8 wrap">
            <button class="btn btn-secondary btn-sm" onclick="window.copyText('${baseUrl}?format=base64')">Base64</button>
            <button class="btn btn-secondary btn-sm" onclick="window.copyText('${baseUrl}?format=clash')">Clash</button>
            <button class="btn btn-secondary btn-sm" onclick="window.copyText('${baseUrl}?format=singbox')">Sing-box</button>
            <button class="btn btn-primary btn-sm" onclick="window.showQr('${baseUrl}')">二维码</button>
          </div>
        </td>
        <td>
          <div class="row gap-8">
            <button class="btn btn-secondary btn-sm" onclick="window.resetSubToken('${s.id}')">重置Token</button>
            <button class="btn btn-danger btn-sm" onclick="window.deleteSub('${s.id}')">删除</button>
          </div>
        </td>
      </tr>`;
    })
    .join('');
}

window.showQr = (baseUrl, initialFmt = 'base64') => {
  const formats = [
    { id: 'base64', label: 'Base64' },
    { id: 'clash', label: 'Clash' },
    { id: 'singbox', label: 'Sing-box' }
  ];
  let curFmt = formats.some((f) => f.id === initialFmt) ? initialFmt : 'base64';

  openModal(
    '订阅二维码',
    `<div style="text-align:center">
      <div class="row gap-8" style="justify-content:center;margin-bottom:12px" id="sub-qr-tabs">
        ${formats
          .map(
            (f) =>
              `<button type="button" class="btn btn-sm ${f.id === curFmt ? 'btn-primary' : 'btn-secondary'}" data-qrfmt="${f.id}">${f.label}</button>`
          )
          .join('')}
      </div>
      <div id="sub-qr-wrap" style="display:inline-block;background:#fff;padding:6px;border-radius:10px"></div>
      <p id="sub-qr-url" class="muted small mt-8" style="word-break:break-all"></p>
      <button type="button" class="btn btn-primary btn-full mt-8" id="sub-qr-copy">复制当前格式链接</button>
    </div>`
  );

  const updateQr = (fmt) => {
    curFmt = fmt;
    const fullUrl = `${baseUrl}?format=${fmt}`;
    $('#sub-qr-tabs')?.querySelectorAll('[data-qrfmt]').forEach((b) => {
      const active = b.getAttribute('data-qrfmt') === fmt;
      b.classList.toggle('btn-primary', active);
      b.classList.toggle('btn-secondary', !active);
    });
    const urlEl = $('#sub-qr-url');
    if (urlEl) urlEl.textContent = fullUrl;
    renderQrCode($('#sub-qr-wrap'), fullUrl, 220);
  };

  $('#sub-qr-tabs')?.querySelectorAll('[data-qrfmt]').forEach((btn) => {
    btn.addEventListener('click', () => updateQr(btn.getAttribute('data-qrfmt')));
  });
  $('#sub-qr-copy')?.addEventListener('click', () => window.copyText(`${baseUrl}?format=${curFmt}`));

  updateQr(curFmt);
};

window.resetSubToken = async (id) => {
  if (!confirm('重置后旧订阅链接将立即失效，确认继续？')) return;
  await api(`/api/subscriptions/${id}/reset-token`, { method: 'POST' });
  await refreshAll();
};

window.deleteSub = async (id) => {
  if (!confirm('确认删除该订阅？')) return;
  await api(`/api/subscriptions/${id}`, { method: 'DELETE' });
  await refreshAll();
};

$('#btn-add-sub').addEventListener('click', () => {
  const nodeChecks = state.nodes
    .map(
      (n) => `<label class="check-card"><input type="checkbox" name="sub-node" value="${n.id}" /><span>${esc(n.name)}</span></label>`
    )
    .join('');
  openModal(
    '新建订阅链接',
    `<form id="sub-form">
      <div class="grid-2">
        <div class="form-group"><label>订阅名称 *</label><input name="name" required placeholder="主力订阅" /></div>
        <div class="form-group"><label>过期时间 (可选)</label><input type="date" name="expiresAt" /></div>
      </div>
      <div class="form-group">
        <label>包含节点 (不选则默认包含全部启用节点)</label>
        <div class="checklist-grid mt-4">${nodeChecks || '<span class="muted small">暂无节点</span>'}</div>
      </div>
      <button type="submit" class="btn btn-primary btn-full">生成订阅</button>
    </form>`
  );
  $('#sub-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    const nodeIds = $$('input[name="sub-node"]:checked').map((i) => i.value);
    await api('/api/subscriptions', {
      method: 'POST',
      body: JSON.stringify({
        name: fd.get('name'),
        defaultFormat: fd.get('defaultFormat'),
        expiresAt: fd.get('expiresAt'),
        nodeIds
      })
    });
    closeModal();
    await refreshAll();
  });
});

// --- Panel Admin ---
async function loadAdminData() {
  if (state.user?.role !== 'admin') return;
  try {
    const [usersRes, settingsRes, sslRes, auditRes] = await Promise.all([
      api('/api/admin/users'),
      api('/api/admin/settings'),
      api('/api/admin/ssl'),
      api('/api/admin/audit-logs')
    ]);

    $('#users-table-body').innerHTML = (usersRes.items || [])
      .map(
        (u) => `<tr>
          <td><strong>${esc(u.username)}</strong></td>
          <td><span class="badge badge-info">${esc(u.role)}</span></td>
          <td>${u.enabled ? '<span class="badge badge-success">正常</span>' : '<span class="badge badge-danger">禁用</span>'}</td>
          <td class="muted small">${esc(u.last_login_at || '-')}</td>
          <td>
            <div class="row gap-8">
              <button class="btn btn-secondary btn-sm" onclick="window.toggleUser('${u.id}', ${u.enabled ? 'false' : 'true'})">${u.enabled ? '禁用' : '启用'}</button>
              <button class="btn btn-danger btn-sm" onclick="window.deleteUser('${u.id}')">删除</button>
            </div>
          </td>
        </tr>`
      )
      .join('');

    const form = $('#settings-form');
    const relayForm = $('#relay-settings-form');
    for (const [k, v] of Object.entries(settingsRes.settings || {})) {
      if (form?.elements[k]) form.elements[k].value = v;
      if (relayForm?.elements[k]) relayForm.elements[k].value = v;
    }
    syncCnGeoCustomVisibility();
    const portSection = $('#panel-port-section');
    const portInput = $('#panel-port-input');
    if (portSection && portInput) {
      if (settingsRes.runtime === 'node' && settingsRes.panelPort) {
        portSection.classList.remove('hidden');
        portInput.value = settingsRes.panelPort;
      } else {
        portSection.classList.add('hidden');
      }
    }
    initRelayScriptGenerator(settingsRes.settings?.ssh_relay_token || '');
    loadHostInfo();

    $('#ssl-table-body').innerHTML = (sslRes.items || []).length
      ? sslRes.items
          .map(
            (s) => `<tr>
              <td><strong>${esc(s.domain)}</strong></td>
              <td>${esc(s.provider)}</td>
              <td>${statusBadge(s.status)}</td>
              <td class="muted small">${esc(s.expires_at || '-')}</td>
              <td>${s.auto_renew ? '是' : '否'}</td>
              <td><button class="btn btn-danger btn-sm" onclick="window.deleteSsl('${s.id}')">删除</button></td>
            </tr>`
          )
          .join('')
      : `<tr><td colspan="6" class="muted">暂无托管证书</td></tr>`;

    $('#audit-table-body').innerHTML = (auditRes.items || [])
      .map(
        (l) => `<tr>
          <td class="muted small">${esc(l.created_at)}</td>
          <td>${esc(l.username)}</td>
          <td><code>${esc(l.action)}</code></td>
          <td>${esc(l.target)}</td>
          <td class="muted small">${esc(l.details)}</td>
          <td class="muted small">${esc(l.ip)}</td>
        </tr>`
      )
      .join('');
  } catch (err) {
    console.error(err);
  }
}

async function loadHostInfo() {
  const el = $('#host-info-content');
  if (!el) return;
  el.innerHTML = '<div class="muted">正在检测本机系统、网络与组件状态...</div>';
  try {
    const info = await api('/api/admin/host-info');
    const d = info.deployment || {};
    const s = info.system || {};
    const n = info.network || {};
    const comp = info.components || {};
    const cap = info.capabilities || {};
    const relay = info.relay || {};

    const capBadge = (ok, label) => {
      const cls = ok === true ? 'badge-success' : ok === false ? 'badge-danger' : 'badge-warning';
      return `<span class="badge ${cls}">${esc(label)}</span>`;
    };
    const fmtUptime = (sec) => {
      if (!sec) return '-';
      const days = Math.floor(sec / 86400);
      const hrs = Math.floor((sec % 86400) / 3600);
      const mins = Math.floor((sec % 3600) / 60);
      return `${days > 0 ? `${days}天 ` : ''}${hrs}小时 ${mins}分`;
    };

    el.innerHTML = `
      <div class="grid-2">
        <div class="card" style="background:rgba(15,22,40,0.6)">
          <h4 style="margin:0 0 10px">部署方式与系统信息</h4>
          <div class="kv-line"><span class="kv-label">面板名称 / 版本:</span><span><strong>${esc(d.panelName || 'Blessing运维面板')}</strong> <span class="badge badge-info">v${esc(d.panelVersion || '0.1')}</span></span></div>
          <div class="kv-line"><span class="kv-label">部署方式:</span><span class="badge badge-info">${esc(d.runtimeLabel)}</span></div>
          <div class="kv-line"><span class="kv-label">SSH 引擎:</span><span>${esc(d.sshModeLabel)}</span></div>
          <div class="kv-line"><span class="kv-label">面板地址:</span><code>${esc(d.panelOrigin)}</code></div>
          <div class="kv-line"><span class="kv-label">主机名:</span><span>${esc(s.hostname)}</span></div>
          <div class="kv-line"><span class="kv-label">操作系统:</span><span>${esc(s.osName)}</span></div>
          <div class="kv-line"><span class="kv-label">内核 / 架构:</span><span>${esc(s.kernel)} · ${esc(s.arch)}</span></div>
          <div class="kv-line"><span class="kv-label">CPU:</span><span>${esc(s.cpuModel)} ${s.cpuCores ? `(${s.cpuCores} 核)` : ''}</span></div>
          <div class="kv-line"><span class="kv-label">平均负载:</span><span>${s.loadAvg?.length ? esc(s.loadAvg.join(', ')) : '-'}</span></div>
          <div class="kv-line"><span class="kv-label">内存使用:</span><span>${s.memTotalMb ? `${s.memUsedMb} / ${s.memTotalMb} MB (${s.memPct}%)` : '-'}</span></div>
          <div class="kv-line"><span class="kv-label">磁盘剩余:</span><span>${s.diskTotalGb ? `${s.diskFreeGb} GB 可用 / ${s.diskTotalGb} GB (已用 ${s.diskPct}%)` : '-'}</span></div>
          <div class="kv-line"><span class="kv-label">进程环境:</span><span>${d.nodeVersion ? `Node ${esc(d.nodeVersion)} · PID ${d.pid} · 运行 ${esc(fmtUptime(d.processUptimeSec))}` : 'Serverless Isolate'}</span></div>
        </div>

        <div class="card" style="background:rgba(15,22,40,0.6)">
          <h4 style="margin:0 0 10px">本机网络与组件状态</h4>
          <div class="kv-line"><span class="kv-label">网卡 IPv4:</span><span>${n.localIpv4?.length ? n.localIpv4.map((ip) => `<code>${esc(ip)}</code>`).join(' ') : '<span class="muted">无</span>'}</span></div>
          <div class="kv-line"><span class="kv-label">网卡 IPv6:</span><span style="word-break:break-all">${n.localIpv6?.length ? n.localIpv6.map((ip) => `<code>${esc(ip)}</code>`).join(' ') : '<span class="muted">无</span>'}</span></div>
          <div class="kv-line"><span class="kv-label">公网出站 IPv4:</span><span>${n.publicIpv4 ? `<code>${esc(n.publicIpv4)}</code>` : '<span class="muted">未检测到或超时</span>'}</span></div>
          <div class="kv-line"><span class="kv-label">公网出站 IPv6:</span><span>${n.publicIpv6 ? `<code>${esc(n.publicIpv6)}</code>` : '<span class="muted">无 IPv6 公网出站</span>'}</span></div>
          <div class="kv-line"><span class="kv-label">出口归属地:</span><span>${
            n.exitInfo?.locationText
              ? `${esc(n.exitInfo.locationText)} ${n.exitInfo.isMainlandChina ? '<span class="badge badge-warning">中国大陆</span>' : '<span class="badge badge-success">海外</span>'}${n.exitInfo.voteSummary ? ` <span class="muted small">(${esc(n.exitInfo.voteSummary)})</span>` : ''}`
              : '<span class="muted">未知</span>'
          }</span></div>
          <div class="section-divider" style="margin:10px 0 8px">核心组件</div>
          <div class="kv-line"><span class="kv-label">数据库:</span>${capBadge(comp.dbOk, `${comp.dbType} · ${comp.dbOk ? '正常' : '异常'}`)} <span class="muted small">(${comp.vpsTotal} 台主机, ${comp.vpsOnline} 在线)</span></div>
          <div class="kv-line"><span class="kv-label">WebSocket 终端:</span>${capBadge(comp.wsTerminalAvailable, comp.wsTerminalAvailable ? '可用 (原生交互终端)' : '不可用 (仅单次命令)')}</div>
          <div class="kv-line"><span class="kv-label">服务商图标:</span>${capBadge(comp.iconServiceAvailable, comp.iconServiceAvailable ? '已启用' : '已关闭')}</div>
          <div class="kv-line"><span class="kv-label">探针采集:</span><span class="badge badge-info">${comp.monitorMode === 'ssh_pull' ? 'SSH 保底拉取' : '探针主动上报 (Push)'}</span> <span class="muted small">(${comp.agentOnline}/${comp.agentInstalled} 在线)</span></div>
          <div class="kv-line"><span class="kv-label">SSH 中继状态:</span>${
            relay.required
              ? capBadge(relay.status === 'online', relay.status === 'online' ? '必需 · 在线' : relay.url ? '必需 · 异常' : '必需 · 未配置')
              : capBadge(true, relay.status === 'online' ? '无需中继 (备用在线)' : '无需中继')
          }</div>
        </div>
      </div>

      <div class="card mt-12" style="background:rgba(15,22,40,0.6)">
        <h4 style="margin:0 0 10px">面板功能支持评估</h4>
        <div class="kv-line">
          <span class="kv-label" style="min-width:130px">管理纯 IPv6 主机:</span>
          ${capBadge(cap.pureIpv6Hosts?.supported, cap.pureIpv6Hosts?.label || '-')}
          <span class="muted small">${esc(cap.pureIpv6Hosts?.detail || '')}</span>
        </div>
        <div class="kv-line">
          <span class="kv-label" style="min-width:130px">探针信息接收能力:</span>
          ${capBadge(cap.agentReceive?.ready, cap.agentReceive?.label || '-')}
          <span class="muted small">${esc(cap.agentReceive?.detail || '')}</span>
        </div>
        <div class="kv-line">
          <span class="kv-label" style="min-width:130px">SSH 中继依赖:</span>
          ${capBadge(!cap.sshRelay?.required || relay.status === 'online', cap.sshRelay?.label || '-')}
          <span class="muted small">${esc(cap.sshRelay?.detail || '')}</span>
        </div>
        <div class="kv-line">
          <span class="kv-label" style="min-width:130px">控制被墙主机:</span>
          ${capBadge(cap.gfwBlockedHosts?.supported, cap.gfwBlockedHosts?.label || '-')}
          <span class="muted small">${esc(cap.gfwBlockedHosts?.detail || '')}</span>
        </div>
      </div>
    `;
  } catch (err) {
    el.innerHTML = `<div class="error-banner">获取本机信息失败: ${esc(err.message)}</div>`;
  }
}

$('#btn-refresh-host-info')?.addEventListener('click', loadHostInfo);

function syncCnGeoCustomVisibility() {
  const sel = $('#cn-geo-source-select');
  const wrap = $('#cn-geo-custom-wrap');
  if (sel && wrap) {
    wrap.classList.toggle('hidden', sel.value !== 'custom');
  }
}

$('#cn-geo-source-select')?.addEventListener('change', syncCnGeoCustomVisibility);

$('#settings-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const payload = Object.fromEntries(new FormData(e.target));
  try {
    await api('/api/admin/settings', { method: 'PUT', body: JSON.stringify(payload) });
    alert('基础设置已保存');
    await initApp();
  } catch (err) {
    alert(err.message);
  }
});

function pollPanelRecovery(maxAttempts = 20) {
  let attempts = 0;
  const timer = setInterval(async () => {
    attempts += 1;
    try {
      const res = await fetch('/api/health', { cache: 'no-store' });
      if (res.ok) {
        clearInterval(timer);
        showToast('面板已恢复运行，正在刷新页面...');
        setTimeout(() => location.reload(), 600);
        return;
      }
    } catch {
      // still restarting
    }
    if (attempts >= maxAttempts) {
      clearInterval(timer);
    }
  }, 1500);
}

$('#btn-check-update')?.addEventListener('click', async () => {
  const btn = $('#btn-check-update');
  const box = $('#update-check-result');
  if (btn) {
    btn.disabled = true;
    btn.textContent = '检查中...';
  }
  try {
    const res = await api('/api/admin/system/check-update');
    if ($('#panel-current-ver') && res.currentVersion) {
      $('#panel-current-ver').textContent = `v${res.currentVersion}`;
    }
    if (box) {
      box.classList.remove('hidden');
      if (res.hasUpdate) {
        box.innerHTML = `<div class="card" style="background:rgba(15,22,40,0.6);padding:12px">
          <div class="row between wrap gap-8">
            <div>
              <strong>发现新版本：v${esc(res.latestVersion)}</strong>
              <span class="muted small">（当前 v${esc(res.currentVersion)}）</span>
            </div>
            <button type="button" id="btn-do-upgrade" class="btn btn-primary btn-sm">⬆️ 一键升级到 v${esc(res.latestVersion)}</button>
          </div>
          ${res.releaseNotes ? `<pre class="code-box mt-8" style="max-height:140px">${esc(res.releaseNotes)}</pre>` : ''}
        </div>`;
        $('#btn-do-upgrade')?.addEventListener('click', () => {
          openModal(
            '确认在线升级',
            `<p class="mb-12">即将从 GitHub 下载 <strong>v${esc(res.latestVersion)}</strong> 并覆盖更新面板程序，升级前会自动备份 <code>panel.db</code>，完成后自动重启面板。</p>
             <div class="row gap-8" style="justify-content:flex-end">
               <button type="button" class="btn btn-secondary" id="cancel-do-upgrade">取消</button>
               <button type="button" class="btn btn-primary" id="confirm-do-upgrade">确认升级</button>
             </div>`
          );
          $('#cancel-do-upgrade')?.addEventListener('click', closeModal);
          $('#confirm-do-upgrade')?.addEventListener('click', async () => {
            const cbtn = $('#confirm-do-upgrade');
            if (cbtn) {
              cbtn.disabled = true;
              cbtn.textContent = '正在下载并升级...';
            }
            try {
              const up = await api('/api/admin/system/upgrade', {
                method: 'POST',
                body: JSON.stringify({ downloadUrl: res.downloadUrl, targetVersion: res.latestVersion })
              });
              closeModal();
              showToast(up.message || '升级完成，正在重启面板...');
              pollPanelRecovery(25);
            } catch (err) {
              showToast(err.message || '升级失败', true);
              if (cbtn) {
                cbtn.disabled = false;
                cbtn.textContent = '确认升级';
              }
            }
          });
        });
      } else {
        box.innerHTML = `<div class="muted small">${esc(res.message || `当前 v${res.currentVersion} 已是最新版本`)}</div>`;
      }
    }
  } catch (err) {
    showToast(err.message || '检查更新失败', true);
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.textContent = '🔍 检查更新';
    }
  }
});

$('#btn-save-panel-port')?.addEventListener('click', () => {
  const port = Number($('#panel-port-input')?.value);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return showToast('请输入 1 到 65535 之间的有效端口号', true);
  }
  openModal(
    '确认修改监听端口',
    `<p class="mb-12">即将把面板监听端口修改为 <strong>${port}</strong> 并立即重启面板服务。</p>
     <p class="muted small mb-12">若您当前通过 IP:端口 直接访问面板，重启后需要使用新端口访问。</p>
     <div class="row gap-8" style="justify-content:flex-end">
       <button type="button" class="btn btn-secondary" id="cancel-save-port">取消</button>
       <button type="button" class="btn btn-primary" id="confirm-save-port">确认修改并重启</button>
     </div>`
  );
  $('#cancel-save-port')?.addEventListener('click', closeModal);
  $('#confirm-save-port')?.addEventListener('click', async () => {
    const btn = $('#confirm-save-port');
    if (btn) {
      btn.disabled = true;
      btn.textContent = '正在应用...';
    }
    try {
      const data = await api('/api/admin/system/port', {
        method: 'POST',
        body: JSON.stringify({ port })
      });
      closeModal();
      showToast(data.message || `端口已修改为 ${port}，正在重启...`);
      const nextOrigin = location.port
        ? `${location.protocol}//${location.hostname}:${port}`
        : location.origin;
      setTimeout(() => {
        if (location.port) {
          location.href = nextOrigin;
        } else {
          pollPanelRecovery(15);
        }
      }, 2800);
    } catch (err) {
      showToast(err.message, true);
      if (btn) {
        btn.disabled = false;
        btn.textContent = '确认修改并重启';
      }
    }
  });
});

$('#btn-restart-panel')?.addEventListener('click', () => {
  openModal(
    '确认重启面板',
    `<p class="mb-12">即将重启 <strong>Blessing运维面板</strong> 面板服务，期间页面将短暂断开约 2~5 秒，不会影响已运行的 Xray 节点与宿主机。</p>
     <div class="row gap-8" style="justify-content:flex-end">
       <button type="button" class="btn btn-secondary" id="cancel-restart-panel">取消</button>
       <button type="button" class="btn btn-warning" id="confirm-restart-panel">确认重启面板</button>
     </div>`
  );
  $('#cancel-restart-panel')?.addEventListener('click', closeModal);
  $('#confirm-restart-panel')?.addEventListener('click', async () => {
    const btn = $('#confirm-restart-panel');
    if (btn) {
      btn.disabled = true;
      btn.textContent = '正在重启...';
    }
    try {
      const data = await api('/api/admin/system/restart-panel', { method: 'POST' });
      closeModal();
      showToast(data.message || '面板正在重启，请稍候...');
      pollPanelRecovery(15);
    } catch (err) {
      showToast(err.message, true);
      if (btn) {
        btn.disabled = false;
        btn.textContent = '确认重启面板';
      }
    }
  });
});

$('#btn-reboot-host')?.addEventListener('click', () => {
  openModal(
    '⚠️ 高危操作：确认重启本机',
    `<p class="mb-12">即将立即重启面板所在的<strong>宿主机操作系统</strong>，所有 SSH 会话、面板服务及本机运行的代理/容器服务均会中断约 30~60 秒。</p>
     <div class="row gap-8" style="justify-content:flex-end">
       <button type="button" class="btn btn-secondary" id="cancel-reboot-host">取消</button>
       <button type="button" class="btn btn-danger" id="confirm-reboot-host">确认重启本机</button>
     </div>`
  );
  $('#cancel-reboot-host')?.addEventListener('click', closeModal);
  $('#confirm-reboot-host')?.addEventListener('click', async () => {
    const btn = $('#confirm-reboot-host');
    if (btn) {
      btn.disabled = true;
      btn.textContent = '正在下发重启...';
    }
    try {
      const data = await api('/api/admin/system/reboot-host', { method: 'POST' });
      closeModal();
      showToast(data.message || '本机正在重启...');
      pollPanelRecovery(40);
    } catch (err) {
      showToast(err.message, true);
      if (btn) {
        btn.disabled = false;
        btn.textContent = '确认重启本机';
      }
    }
  });
});

// --- Backup Export & Import ---
let pendingBackupData = null;

$('#btn-export-backup')?.addEventListener('click', async () => {
  const btn = $('#btn-export-backup');
  if (btn) {
    btn.disabled = true;
    btn.textContent = '正在导出...';
  }
  try {
    const data = await api('/api/admin/backup/export');
    const json = JSON.stringify(data, null, 2);
    const blob = new Blob([json], { type: 'application/json;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    const ts = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    a.href = url;
    a.download = `blessing-backup-${ts}.json`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
    showToast(`配置已导出（VPS ${data.counts?.vps_assets ?? 0} 台，域名 ${data.counts?.domains ?? 0} 个）`);
  } catch (err) {
    showToast(err.message || '导出失败', true);
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.textContent = '📤 导出完整配置备份 (JSON)';
    }
  }
});

$('#backup-file-input')?.addEventListener('change', async (e) => {
  const file = e.target.files?.[0];
  const preview = $('#backup-preview');
  const importBtn = $('#btn-import-backup');
  pendingBackupData = null;
  if (importBtn) importBtn.disabled = true;
  if (!file) {
    preview?.classList.add('hidden');
    return;
  }
  try {
    const text = await file.text();
    const parsed = JSON.parse(text);
    if (!parsed || (parsed.format !== 'blessing-backup' && parsed.format !== 'nebulavps-backup') || !parsed.data) {
      throw new Error('文件不是有效的 Blessing运维面板 配置备份 (format 不匹配)');
    }
    pendingBackupData = parsed;
    const c = parsed.counts || {};
    const lines = [
      `备份格式: ${parsed.format} (v${parsed.version || 1})`,
      `导出时间: ${parsed.exportedAt || '-'}`,
      `来源运行环境: ${parsed.runtime || '-'}`,
      `包含内容: VPS ${c.vps_assets ?? (parsed.data.vps_assets?.length || 0)} 台 · 域名 ${c.domains ?? (parsed.data.domains?.length || 0)} 个 · 节点 ${c.deployed_nodes ?? (parsed.data.deployed_nodes?.length || 0)} 个 · 模板 ${c.node_templates ?? (parsed.data.node_templates?.length || 0)} 个 · 订阅 ${c.subscriptions ?? (parsed.data.subscriptions?.length || 0)} 条 · 证书 ${c.ssl_certificates ?? (parsed.data.ssl_certificates?.length || 0)} 个 · 设置 ${c.panel_settings ?? (parsed.data.panel_settings?.length || 0)} 项 · 用户 ${c.users ?? (parsed.data.users?.length || 0)} 个`
    ];
    if (preview) {
      preview.textContent = lines.join('\n');
      preview.classList.remove('hidden');
    }
    if (importBtn) importBtn.disabled = false;
  } catch (err) {
    if (preview) {
      preview.textContent = `解析失败: ${err.message}`;
      preview.classList.remove('hidden');
    }
    showToast(err.message || '备份文件解析失败', true);
  }
});

$('#btn-import-backup')?.addEventListener('click', async () => {
  if (!pendingBackupData) return showToast('请先选择有效的备份文件', true);
  const mode = $('#backup-import-mode')?.value === 'overwrite' ? 'overwrite' : 'merge';
  const includeUsers = Boolean($('#backup-import-users')?.checked);
  const warnText =
    mode === 'overwrite'
      ? '确认使用「覆盖恢复」模式导入配置吗？这将清空当前面板的原有配置并替换为备份内容！'
      : '确认使用「增量合并」模式导入配置吗？相同 ID/域名/键名的记录将被更新。';
  if (!confirm(warnText)) return;

  const btn = $('#btn-import-backup');
  if (btn) {
    btn.disabled = true;
    btn.textContent = '正在导入...';
  }
  try {
    const res = await api('/api/admin/backup/import', {
      method: 'POST',
      body: JSON.stringify({ backup: pendingBackupData, mode, includeUsers })
    });
    const s = res.summary || {};
    showToast(`导入成功：VPS ${s.vps_assets ?? 0} 台、域名 ${s.domains ?? 0} 个、节点 ${s.deployed_nodes ?? 0} 个、设置 ${s.panel_settings ?? 0} 项`);
    await initApp();
  } catch (err) {
    showToast(err.message || '导入失败', true);
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.textContent = '📥 开始导入配置';
    }
  }
});

$('#relay-settings-form')?.addEventListener('submit', async (e) => {
  e.preventDefault();
  const payload = Object.fromEntries(new FormData(e.target));
  if (String(payload.ssh_relay_url || '').trim() && !String(payload.ssh_relay_token || '').trim()) {
    alert('配置 SSH 中继服务 URL 时，SSH 中继 Bearer Token 不能为空（用于鉴权及 AES-256-GCM 加密）');
    e.target.elements.ssh_relay_token?.focus();
    return;
  }
  try {
    await api('/api/admin/settings', { method: 'PUT', body: JSON.stringify(payload) });
    alert('SSH 中继设置已保存');
    await initApp();
  } catch (err) {
    alert(err.message);
  }
});

function generateRelayToken() {
  const arr = new Uint8Array(16);
  crypto.getRandomValues(arr);
  return Array.from(arr, (b) => b.toString(16).padStart(2, '0')).join('');
}

function buildRelayInstallScript(port, token) {
  const safePort = Number(port) > 0 && Number(port) <= 65535 ? Number(port) : 8788;
  const trimmedToken = String(token || '').trim();
  if (!trimmedToken) {
    return '# 请先填写或点击「随机生成」获取非空 Bearer Token（强制要求，用于鉴权与 AES-256-GCM 加密）。';
  }
  const safeToken = trimmedToken.replace(/'/g, "'\\''");
  return `#!/usr/bin/env bash
set -e

RELAY_PORT="${safePort}"
RELAY_TOKEN='${safeToken}'
INSTALL_DIR="/opt/nebula-ssh-relay"

if ! command -v node >/dev/null 2>&1 || [ "$(node -v | sed 's/v//;s/\\..*//')" -lt 18 ]; then
  if command -v apt-get >/dev/null 2>&1; then
    curl -fsSL https://deb.nodesource.com/setup_20.x | bash -
    apt-get install -y nodejs
  elif command -v dnf >/dev/null 2>&1; then
    curl -fsSL https://rpm.nodesource.com/setup_20.x | bash -
    dnf install -y nodejs
  elif command -v yum >/dev/null 2>&1; then
    curl -fsSL https://rpm.nodesource.com/setup_20.x | bash -
    yum install -y nodejs
  elif command -v apk >/dev/null 2>&1; then
    apk add --no-cache nodejs npm
  else
    echo "Unsupported package manager, please install Node.js >= 18 manually" >&2
    exit 1
  fi
fi

mkdir -p "$INSTALL_DIR"
cd "$INSTALL_DIR"
[ -f package.json ] || echo '{"type":"module"}' > package.json
npm install --no-audit --no-fund ssh2

cat > "$INSTALL_DIR/ssh-relay.mjs" <<'EOF'
import crypto from 'node:crypto';
import http from 'node:http';
import { Client } from 'ssh2';

const PORT = Number(process.env.RELAY_PORT || 8788);
const TOKEN = (process.env.RELAY_TOKEN || '').trim();
const MAX_SKEW_MS = 60_000;

if (!TOKEN) {
  console.error('[FATAL] RELAY_TOKEN 不能为空，已拒绝启动。');
  process.exit(1);
}

const AES_KEY = crypto.createHash('sha256').update(TOKEN, 'utf8').digest();

function encryptEnvelope(payload) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', AES_KEY, iv);
  const plain = Buffer.from(JSON.stringify(payload), 'utf8');
  const encrypted = Buffer.concat([cipher.update(plain), cipher.final()]);
  const tag = cipher.getAuthTag();
  return { v: 1, alg: 'aes-256-gcm', iv: iv.toString('base64'), tag: tag.toString('base64'), data: encrypted.toString('base64') };
}

function decryptEnvelope(env) {
  if (!env || env.v !== 1 || env.alg !== 'aes-256-gcm' || !env.iv || !env.tag || !env.data) {
    throw new Error('无效的加密请求格式');
  }
  const decipher = crypto.createDecipheriv('aes-256-gcm', AES_KEY, Buffer.from(env.iv, 'base64'));
  decipher.setAuthTag(Buffer.from(env.tag, 'base64'));
  const plain = Buffer.concat([decipher.update(Buffer.from(env.data, 'base64')), decipher.final()]);
  return JSON.parse(plain.toString('utf8'));
}

function execSsh(target, command, timeoutMs = 60000) {
  const start = Date.now();
  return new Promise((resolve) => {
    const conn = new Client();
    let settled = false, stdout = '', stderr = '';
    const finish = (res) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { conn.end(); } catch {}
      resolve({ ...res, durationMs: Date.now() - start });
    };
    const timer = setTimeout(() => finish({ success: false, code: -1, stdout, stderr: stderr + '\\nTimeout' }), timeoutMs);
    conn.on('ready', () => {
      conn.exec(command, (err, stream) => {
        if (err) return finish({ success: false, code: -1, stdout, stderr: err.message });
        stream.on('close', (code) => finish({ success: (code ?? 0) === 0, code: code ?? 0, stdout, stderr }));
        stream.on('data', (d) => (stdout += d.toString('utf8')));
        stream.stderr.on('data', (d) => (stderr += d.toString('utf8')));
      });
    });
    conn.on('error', (err) => finish({ success: false, code: -1, stdout, stderr: err.message }));
    conn.connect({
      host: target.host,
      port: target.port || 22,
      username: target.username || 'root',
      readyTimeout: 15000,
      ...(target.authType === 'private_key' ? { privateKey: target.secret } : { password: target.secret })
    });
  });
}

http.createServer(async (req, res) => {
  if (req.method === 'GET' && req.url === '/health') {
    return res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ ok: true, encrypted: true }));
  }
  if (req.method !== 'POST' || req.url !== '/exec') {
    return res.writeHead(404).end('Not Found');
  }
  if (req.headers.authorization !== \`Bearer \${TOKEN}\`) {
    return res.writeHead(401).end('Unauthorized');
  }
  let raw = '';
  for await (const chunk of req) raw += chunk;
  try {
    const { target, command, timeoutMs, ts } = decryptEnvelope(JSON.parse(raw));
    if (!ts || Math.abs(Date.now() - Number(ts)) > MAX_SKEW_MS) {
      return res.writeHead(403, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: 'Request timestamp expired or skewed' }));
    }
    const result = await execSsh(target, command, timeoutMs);
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(encryptEnvelope(result)));
  } catch (err) {
    res.writeHead(400, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: err.message }));
  }
}).listen(PORT, '0.0.0.0', () => console.log('Encrypted SSH Relay (AES-256-GCM) listening on :' + PORT));
EOF

cat > /etc/systemd/system/nebula-ssh-relay.service <<EOF
[Unit]
Description=Blessing Encrypted SSH Relay Service
After=network.target

[Service]
Type=simple
WorkingDirectory=$INSTALL_DIR
Environment=RELAY_PORT=$RELAY_PORT
Environment=RELAY_TOKEN=$RELAY_TOKEN
ExecStart=$(command -v node) $INSTALL_DIR/ssh-relay.mjs
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
EOF

systemctl daemon-reload
systemctl enable --now nebula-ssh-relay
systemctl restart nebula-ssh-relay
curl -fsS "http://127.0.0.1:\${RELAY_PORT}/health" && echo " -> Encrypted SSH Relay 部署成功!"`;
}

function renderRelayInstallScript() {
  const pre = $('#relay-install-script');
  if (!pre) return;
  const port = $('#relay-gen-port')?.value || '8788';
  const token = $('#relay-gen-token')?.value || '';
  pre.textContent = buildRelayInstallScript(port, token);
}

function initRelayScriptGenerator(existingToken) {
  const tokenInput = $('#relay-gen-token');
  if (tokenInput && !tokenInput.value) {
    tokenInput.value = existingToken || generateRelayToken();
  }
  renderRelayInstallScript();
}

$('#relay-gen-port')?.addEventListener('input', renderRelayInstallScript);
$('#relay-gen-token')?.addEventListener('input', renderRelayInstallScript);
$('#btn-relay-rand-token')?.addEventListener('click', () => {
  const tokenInput = $('#relay-gen-token');
  if (tokenInput) tokenInput.value = generateRelayToken();
  renderRelayInstallScript();
});
$('#relay-install-script')?.addEventListener('copy', (e) => {
  e.preventDefault();
  showToast('请使用「复制部署脚本」按钮复制，系统会自动记录并保存密钥', true);
});
async function generateAndCopyRelayOneliner(tool) {
  const token = ($('#relay-gen-token')?.value || '').trim();
  const port = Number($('#relay-gen-port')?.value || 8788);
  if (!token) {
    return showToast('请先填写或点击「随机生成」获取非空 Bearer Token', true);
  }
  try {
    const res = await api('/api/admin/relay-install-ticket', {
      method: 'POST',
      body: JSON.stringify({ port, token })
    });
    const form = $('#relay-settings-form');
    if (form?.elements?.ssh_relay_token) {
      form.elements.ssh_relay_token.value = token;
    }
    const dlUrl = `${location.origin}/api/public/relay-install.sh?ticket=${encodeURIComponent(res.ticket)}`;
    const cmd =
      tool === 'wget'
        ? `wget -qO install-relay.sh "${dlUrl}" && chmod +x install-relay.sh && bash install-relay.sh`
        : `curl -fsSL "${dlUrl}" -o install-relay.sh && chmod +x install-relay.sh && bash install-relay.sh`;
    const box = $('#relay-oneliner-cmd');
    if (box) box.textContent = cmd;
    const ok = await safeCopyText(cmd);
    showToast(
      ok
        ? `已复制 ${tool} 一键命令并自动保存 Bearer Token（链接 10 分钟内一次性有效）`
        : '一键命令已生成并保存 Bearer Token，请手动复制',
      !ok
    );
  } catch (err) {
    showToast(`生成失败: ${err.message}`, true);
  }
}

$('#btn-relay-cmd-curl')?.addEventListener('click', () => generateAndCopyRelayOneliner('curl'));
$('#btn-relay-cmd-wget')?.addEventListener('click', () => generateAndCopyRelayOneliner('wget'));

$('#btn-copy-relay-script')?.addEventListener('click', async () => {
  const token = ($('#relay-gen-token')?.value || '').trim();
  if (!token) {
    return showToast('请先填写或点击「随机生成」获取非空 Bearer Token', true);
  }
  const text = $('#relay-install-script')?.textContent || '';
  if (!text) return;
  const ok = await safeCopyText(text);
  if (!ok) {
    return showToast('复制失败，请检查浏览器剪贴板权限', true);
  }
  const form = $('#relay-settings-form');
  if (form?.elements?.ssh_relay_token) {
    form.elements.ssh_relay_token.value = token;
  }
  try {
    await api('/api/admin/settings', {
      method: 'PUT',
      body: JSON.stringify({ ssh_relay_token: token })
    });
    showToast('部署脚本已复制，并已自动保存当前 Bearer Token');
  } catch (err) {
    showToast(`脚本已复制，但自动保存密钥失败: ${err.message}`, true);
  }
});

$('#btn-add-user').addEventListener('click', () => {
  openModal(
    '新建授权用户',
    `<form id="user-form">
      <div class="form-group"><label>用户名</label><input name="username" required /></div>
      <div class="form-group"><label>初始密码 (至少 6 位)</label><input type="text" class="masked-secret" name="password" autocomplete="off" minlength="6" required /></div>
      <div class="form-group"><label>角色权限</label>
        <select name="role">
          <option value="operator">operator (可管理 VPS、部署节点、生成订阅)</option>
          <option value="viewer">viewer (只读查看)</option>
          <option value="admin">admin (完全管理员权限)</option>
        </select>
      </div>
      <button type="submit" class="btn btn-primary btn-full">创建用户</button>
    </form>`
  );
  $('#user-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      await api('/api/admin/users', {
        method: 'POST',
        body: JSON.stringify(Object.fromEntries(new FormData(e.target)))
      });
      closeModal();
      loadAdminData();
    } catch (err) {
      alert(err.message);
    }
  });
});

window.toggleUser = async (id, enabled) => {
  await api(`/api/admin/users/${id}`, { method: 'PATCH', body: JSON.stringify({ enabled }) });
  loadAdminData();
};

window.deleteUser = async (id) => {
  if (!confirm('确认删除该用户？')) return;
  try {
    await api(`/api/admin/users/${id}`, { method: 'DELETE' });
    loadAdminData();
  } catch (err) {
    alert(err.message);
  }
};

$('#btn-add-ssl').addEventListener('click', () => {
  openModal(
    '添加 / 上传 SSL 证书',
    `<form id="ssl-form">
      <div class="form-group"><label>域名 *</label><input name="domain" required placeholder="node.example.com" /></div>
      <div class="grid-2">
        <div class="form-group"><label>签发方式</label>
          <select name="provider"><option value="acme">ACME / Let's Encrypt</option><option value="cloudflare">Cloudflare Origin/Edge</option><option value="custom">自定义上传</option></select>
        </div>
        <div class="form-group"><label>到期日期</label><input type="date" name="expires_at" /></div>
      </div>
      <div class="form-group"><label>证书内容 (fullchain.pem)</label><textarea name="cert_pem" rows="3"></textarea></div>
      <div class="form-group"><label>私钥内容 (privkey.pem，将加密存储)</label><textarea name="key_pem" rows="3"></textarea></div>
      <button type="submit" class="btn btn-primary btn-full">保存证书</button>
    </form>`
  );
  $('#ssl-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    await api('/api/admin/ssl', {
      method: 'POST',
      body: JSON.stringify(Object.fromEntries(new FormData(e.target)))
    });
    closeModal();
    loadAdminData();
  });
});

window.deleteSsl = async (id) => {
  if (!confirm('确认删除该证书记录？')) return;
  await api(`/api/admin/ssl/${id}`, { method: 'DELETE' });
  loadAdminData();
};

if (state.token) {
  initApp();
}
