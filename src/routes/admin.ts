import { Hono, type Context } from 'hono';
import type { AppEnv, UserRecord, UserRole } from '../types/index.js';
import { decryptSecret, encryptSecret, generateUuid, hashPassword } from '../utils/crypto.js';
import {
  checkGithubReleaseUpdate,
  PANEL_NAME,
  PANEL_VERSION,
  performPanelUpgrade,
  schedulePanelRestart,
  updatePanelServicePort
} from '../utils/panel-system.js';
import { logAudit, requireAuth, requireRole } from '../middleware/auth.js';
import { detectPanelExitInfo, probePublicIpMulti } from '../services/host-network.js';
import { computeAgentOfflineTimeoutMs, resolveDefaultReportIntervalSec } from '../services/agent-script.js';

function randomTicketHex(bytes = 24): string {
  const arr = new Uint8Array(bytes);
  crypto.getRandomValues(arr);
  return Array.from(arr, (b) => b.toString(16).padStart(2, '0')).join('');
}

export function buildRelayInstallScript(port: number, token: string): string {
  const safePort = Number.isFinite(port) && port > 0 && port <= 65535 ? Math.round(port) : 8788;
  const safeToken = token.replace(/'/g, "'\\''");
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
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(encryptEnvelope(result)));
  } catch (err) {
    res.writeHead(400, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: err.message }));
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
curl -fsS "http://127.0.0.1:\${RELAY_PORT}/health" && echo " -> Encrypted SSH Relay 部署成功!"
`;
}

export async function publicRelayInstallHandler(c: Context<AppEnv>) {
  const ticket = (c.req.query('ticket') || '').trim();
  if (!ticket) return c.text('# Missing install ticket\nexit 1\n', 400);

  const db = c.get('db');
  const row = await db.queryOne<{ value: string }>(
    `SELECT value FROM panel_settings WHERE key = 'relay_install_ticket'`
  );
  if (!row?.value) {
    return c.text('# Install ticket invalid or already used\nexit 1\n', 404);
  }

  let parsed: { ticket?: string; port?: number; token?: string; expiresAt?: number } = {};
  try {
    parsed = JSON.parse(row.value);
  } catch {
    return c.text('# Corrupted ticket\nexit 1\n', 400);
  }

  if (parsed.ticket !== ticket || !parsed.token || !parsed.expiresAt || Date.now() > parsed.expiresAt) {
    return c.text('# Install ticket invalid or expired\nexit 1\n', 403);
  }

  // One-time use: delete immediately
  await db.execute(`DELETE FROM panel_settings WHERE key = 'relay_install_ticket'`);

  const script = buildRelayInstallScript(Number(parsed.port || 8788), parsed.token);
  return c.text(script, 200, {
    'Content-Type': 'text/x-shellscript; charset=utf-8',
    'Cache-Control': 'no-store'
  });
}

export const adminRoutes = new Hono<AppEnv>();

adminRoutes.use('*', requireAuth);

// --- Users & Authorization Management ---
adminRoutes.get('/users', requireRole('admin'), async (c) => {
  const db = c.get('db');
  const rows = await db.queryAll<Omit<UserRecord, 'password_hash'>>(
    `SELECT id, username, role, enabled, last_login_at, created_at FROM users ORDER BY created_at ASC`
  );
  return c.json({ items: rows });
});

adminRoutes.post('/users', requireRole('admin'), async (c) => {
  const { username, password, role } = await c.req.json<{
    username?: string;
    password?: string;
    role?: UserRole;
  }>();
  if (!username || !password || password.length < 6) {
    return c.json({ error: '用户名不能为空且密码至少 6 位' }, 400);
  }
  const db = c.get('db');
  const exists = await db.queryOne(`SELECT id FROM users WHERE username = ?`, [username.trim()]);
  if (exists) return c.json({ error: '用户名已存在' }, 409);

  const id = generateUuid();
  const validRole: UserRole = role === 'admin' || role === 'operator' ? role : 'viewer';
  await db.execute(
    `INSERT INTO users (id, username, password_hash, role, enabled, created_at) VALUES (?, ?, ?, ?, 1, ?)`,
    [id, username.trim(), await hashPassword(password), validRole, new Date().toISOString()]
  );

  await logAudit(c, 'admin.user_create', username, `role=${validRole}`);
  return c.json({ ok: true, id }, 201);
});

adminRoutes.patch('/users/:id', requireRole('admin'), async (c) => {
  const id = c.req.param('id');
  const { role, enabled, password } = await c.req.json<{
    role?: UserRole;
    enabled?: boolean;
    password?: string;
  }>();
  const db = c.get('db');
  const user = await db.queryOne<UserRecord>(`SELECT * FROM users WHERE id = ?`, [id]);
  if (!user) return c.json({ error: '用户不存在' }, 404);

  const nextRole = role === 'admin' || role === 'operator' || role === 'viewer' ? role : user.role;
  const nextEnabled = enabled !== undefined ? (enabled ? 1 : 0) : user.enabled;
  const nextHash = password && password.length >= 6 ? await hashPassword(password) : user.password_hash;

  await db.execute(`UPDATE users SET role = ?, enabled = ?, password_hash = ? WHERE id = ?`, [
    nextRole,
    nextEnabled,
    nextHash,
    id
  ]);

  await logAudit(c, 'admin.user_update', user.username, `role=${nextRole},enabled=${nextEnabled}`);
  return c.json({ ok: true });
});

adminRoutes.delete('/users/:id', requireRole('admin'), async (c) => {
  const id = c.req.param('id');
  const me = c.get('user')!;
  if (me.id === id) return c.json({ error: '不能删除当前登录账号' }, 400);

  const db = c.get('db');
  await db.execute(`DELETE FROM users WHERE id = ?`, [id]);
  await logAudit(c, 'admin.user_delete', id);
  return c.json({ ok: true });
});

// --- Panel Settings ---
adminRoutes.get('/settings', requireRole('admin'), async (c) => {
  const db = c.get('db');
  const rows = await db.queryAll<{ key: string; value: string; updated_at: string }>(
    `SELECT key, value, updated_at FROM panel_settings`
  );
  const settings: Record<string, string> = {};
  for (const r of rows) {
    if (r.key === 'relay_install_ticket') continue;
    settings[r.key] = r.value;
  }
  return c.json({
    settings,
    runtime: c.get('runtime'),
    sshMode: c.get('ssh').mode,
    panelPort: c.get('runtime') === 'node' ? Number(process.env.PORT || 3000) : null
  });
});

adminRoutes.put('/settings', requireRole('admin'), async (c) => {
  const body = await c.req.json<Record<string, string>>();
  const db = c.get('db');
  const now = new Date().toISOString();

  const existingRows = await db.queryAll<{ key: string; value: string }>(
    `SELECT key, value FROM panel_settings WHERE key IN ('ssh_relay_url', 'ssh_relay_token')`
  );
  const existingMap = new Map(existingRows.map((r) => [r.key, r.value]));
  const nextRelayUrl = (body.ssh_relay_url ?? existingMap.get('ssh_relay_url') ?? '').trim();
  const nextRelayToken = (body.ssh_relay_token ?? existingMap.get('ssh_relay_token') ?? '').trim();
  if (nextRelayUrl && !nextRelayToken) {
    return c.json(
      { error: '配置 SSH 中继服务 URL 时，SSH 中继 Bearer Token 不能为空（用于鉴权及 AES-256-GCM 加密）' },
      400
    );
  }

  for (const [k, v] of Object.entries(body)) {
    await db.execute(
      `INSERT INTO panel_settings (key, value, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      [k, String(v), now]
    );
  }

  await logAudit(c, 'admin.settings_update', Object.keys(body).join(','));
  return c.json({ ok: true });
});

adminRoutes.post('/system/restart-panel', requireRole('admin'), async (c) => {
  if (c.get('runtime') !== 'node') {
    return c.json({ error: '仅 Debian/Ubuntu (Node.js) 本地部署支持重启面板' }, 400);
  }
  await logAudit(c, 'admin.restart_panel', 'panel_service');
  schedulePanelRestart(true);
  return c.json({ ok: true, message: '面板正在重启，请稍候...' });
});

adminRoutes.post('/system/port', requireRole('admin'), async (c) => {
  if (c.get('runtime') !== 'node') {
    return c.json({ error: '仅 Node.js 本地部署支持修改监听端口' }, 400);
  }
  const body = await c.req.json<{ port?: number }>().catch(() => ({} as { port?: number }));
  const port = Number(body.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return c.json({ error: '端口必须是 1 到 65535 之间的整数' }, 400);
  }
  await updatePanelServicePort(port);
  await logAudit(c, 'admin.port_update', String(port));
  schedulePanelRestart(true);
  return c.json({ ok: true, port, message: `监听端口已修改为 ${port}，面板正在重启...` });
});

adminRoutes.get('/system/check-update', requireRole('admin'), async (c) => {
  try {
    const result = await checkGithubReleaseUpdate();
    return c.json(result);
  } catch (err) {
    return c.json({ ok: false, error: err instanceof Error ? err.message : '检查更新失败' }, 502);
  }
});

adminRoutes.post('/system/upgrade', requireRole('admin'), async (c) => {
  if (c.get('runtime') !== 'node') {
    return c.json({ error: '仅 Linux (Node.js) 本地部署支持面板在线升级' }, 400);
  }
  try {
    const body = await c.req
      .json<{ downloadUrl?: string; targetVersion?: string }>()
      .catch(() => ({} as { downloadUrl?: string; targetVersion?: string }));
    let url = String(body.downloadUrl || '').trim();
    let targetVer = String(body.targetVersion || '').trim();
    if (!url) {
      const check = await checkGithubReleaseUpdate();
      if (!check.hasUpdate || !check.downloadUrl) {
        return c.json({ error: check.message || '当前已是最新版本，无需升级' }, 400);
      }
      url = check.downloadUrl;
      targetVer = check.latestVersion || '';
    }
    const { backupPath } = await performPanelUpgrade(url);
    await logAudit(c, 'admin.system_upgrade', targetVer || url, backupPath ? `backup=${backupPath}` : '');
    schedulePanelRestart(true);
    return c.json({
      ok: true,
      targetVersion: targetVer,
      backupPath,
      message: `已升级${targetVer ? `至 v${targetVer}` : ''}，面板正在重启...`
    });
  } catch (err) {
    return c.json({ error: err instanceof Error ? err.message : '升级失败' }, 500);
  }
});

adminRoutes.post('/system/reboot-host', requireRole('admin'), async (c) => {
  if (c.get('runtime') !== 'node') {
    return c.json({ error: '仅 Debian/Ubuntu (Node.js) 本地部署支持重启本机' }, 400);
  }
  await logAudit(c, 'admin.reboot_host', 'host_machine');

  setTimeout(async () => {
    try {
      const cpMod = ['node', 'child_process'].join(':');
      const { spawn } = (await import(cpMod)) as typeof import('node:child_process');
      const child = spawn('sh', ['-c', 'systemctl reboot >/dev/null 2>&1 || reboot'], {
        detached: true,
        stdio: 'ignore'
      });
      child.unref();
    } catch {
      // ignore
    }
  }, 400);

  return c.json({ ok: true, message: '本机正在重启，预计 30~60 秒后恢复访问' });
});

// --- Backup Export & Import (Migration) ---
adminRoutes.get('/backup/export', requireRole('admin'), async (c) => {
  const db = c.get('db');
  const encKey = c.get('encryptionKey');

  const [
    panelSettings,
    vpsRows,
    domains,
    nodeTemplates,
    deployedNodes,
    subscriptions,
    sslRows,
    routeCities,
    providerIcons,
    users
  ] = await Promise.all([
    db.queryAll<Record<string, unknown>>(`SELECT * FROM panel_settings WHERE key != 'relay_install_ticket'`),
    db.queryAll<Record<string, unknown>>(`SELECT * FROM vps_assets ORDER BY id ASC`),
    db.queryAll<Record<string, unknown>>(`SELECT * FROM domains ORDER BY id ASC`),
    db.queryAll<Record<string, unknown>>(`SELECT * FROM node_templates ORDER BY created_at ASC`),
    db.queryAll<Record<string, unknown>>(`SELECT * FROM deployed_nodes ORDER BY deployed_at ASC`),
    db.queryAll<Record<string, unknown>>(`SELECT * FROM subscriptions ORDER BY created_at ASC`),
    db.queryAll<Record<string, unknown>>(`SELECT * FROM ssl_certificates ORDER BY created_at ASC`),
    db.queryAll<Record<string, unknown>>(`SELECT * FROM route_cities ORDER BY city ASC`),
    db.queryAll<Record<string, unknown>>(`SELECT * FROM provider_icons ORDER BY cache_key ASC`),
    db.queryAll<Record<string, unknown>>(`SELECT * FROM users ORDER BY created_at ASC`)
  ]);

  const vpsAssets = await Promise.all(
    vpsRows.map(async (row) => {
      let plain_secret = '';
      try {
        if (row.encrypted_secret) {
          plain_secret = await decryptSecret(String(row.encrypted_secret), encKey);
        }
      } catch {
        plain_secret = '';
      }
      return { ...row, plain_secret };
    })
  );

  const sslCertificates = await Promise.all(
    sslRows.map(async (row) => {
      let plain_key_pem = '';
      try {
        if (row.encrypted_key_pem) {
          plain_key_pem = await decryptSecret(String(row.encrypted_key_pem), encKey);
        }
      } catch {
        plain_key_pem = '';
      }
      return { ...row, plain_key_pem };
    })
  );

  const counts = {
    panel_settings: panelSettings.length,
    vps_assets: vpsAssets.length,
    domains: domains.length,
    node_templates: nodeTemplates.length,
    deployed_nodes: deployedNodes.length,
    subscriptions: subscriptions.length,
    ssl_certificates: sslCertificates.length,
    route_cities: routeCities.length,
    provider_icons: providerIcons.length,
    users: users.length
  };

  await logAudit(c, 'admin.backup_export', 'full_config', JSON.stringify(counts));

  return c.json({
    format: 'blessing-backup',
    version: 1,
    exportedAt: new Date().toISOString(),
    runtime: c.get('runtime'),
    counts,
    data: {
      panel_settings: panelSettings,
      vps_assets: vpsAssets,
      domains,
      node_templates: nodeTemplates,
      deployed_nodes: deployedNodes,
      subscriptions,
      ssl_certificates: sslCertificates,
      route_cities: routeCities,
      provider_icons: providerIcons,
      users
    }
  });
});

adminRoutes.post('/backup/import', requireRole('admin'), async (c) => {
  const body = await c.req.json<{
    backup?: {
      format?: string;
      version?: number;
      data?: Record<string, Array<Record<string, unknown>>>;
    };
    mode?: 'merge' | 'overwrite';
    includeUsers?: boolean;
  }>();

  const backup = body?.backup;
  if (!backup || (backup.format !== 'blessing-backup' && backup.format !== 'nebulavps-backup') || !backup.data || typeof backup.data !== 'object') {
    return c.json({ error: '无效的 Blessing运维面板 备份文件格式' }, 400);
  }

  const mode = body.mode === 'overwrite' ? 'overwrite' : 'merge';
  const includeUsers = body.includeUsers !== false;
  const db = c.get('db');
  const encKey = c.get('encryptionKey');
  const currentUser = c.get('user');
  const now = new Date().toISOString();
  const d = backup.data;

  if (mode === 'overwrite') {
    await db.execute(`DELETE FROM deployed_nodes`);
    await db.execute(`DELETE FROM subscriptions`);
    await db.execute(`DELETE FROM vps_assets`);
    await db.execute(`DELETE FROM domains`);
    await db.execute(`DELETE FROM node_templates WHERE is_builtin = 0`);
    await db.execute(`DELETE FROM ssl_certificates`);
    await db.execute(`DELETE FROM route_cities WHERE is_builtin = 0`);
    await db.execute(`DELETE FROM provider_icons`);
    await db.execute(`DELETE FROM panel_settings WHERE key != 'relay_install_ticket'`);
    if (includeUsers && currentUser?.id) {
      await db.execute(`DELETE FROM users WHERE id != ?`, [currentUser.id]);
    }
  }

  const summary: Record<string, number> = {
    panel_settings: 0,
    vps_assets: 0,
    domains: 0,
    node_templates: 0,
    deployed_nodes: 0,
    subscriptions: 0,
    ssl_certificates: 0,
    route_cities: 0,
    provider_icons: 0,
    users: 0
  };

  for (const row of d.panel_settings || []) {
    const key = String(row.key || '').trim();
    if (!key || key === 'relay_install_ticket') continue;
    await db.execute(
      `INSERT INTO panel_settings (key, value, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      [key, String(row.value ?? ''), String(row.updated_at || now)]
    );
    summary.panel_settings += 1;
  }

  for (const row of d.vps_assets || []) {
    let encryptedSecret = String(row.encrypted_secret || '');
    if (typeof row.plain_secret === 'string' && row.plain_secret.length > 0) {
      encryptedSecret = await encryptSecret(row.plain_secret, encKey);
    }
    const idNum = Number(row.id);
    const hasId = Number.isFinite(idNum) && idNum > 0;
    const cols = [
      'name', 'node_group', 'host', 'ip_type', 'ipv6', 'ipv6_type',
      'ssh_port', 'ssh_user', 'auth_type', 'encrypted_secret',
      'provider', 'provider_url', 'provider_icon_key', 'region', 'os_info', 'virt_type', 'cn_route',
      'traffic_quota', 'traffic_reset_day', 'traffic_cycle_json', 'bandwidth',
      'kyc_required', 'currency', 'price', 'billing_cycle', 'payment_day', 'expires_at', 'tags', 'notes',
      'status', 'xray_status', 'xray_version', 'sys_info_json', 'geo_candidates_json',
      'route_status', 'route_result_json', 'media_status', 'media_result_json', 'ip_risk_status', 'ip_risk_result_json',
      'agent_token', 'agent_status', 'agent_version', 'agent_last_seen', 'metrics_json',
      'last_checked_at', 'created_at', 'updated_at'
    ];
    const vals = [
      String(row.name || 'VPS'), String(row.node_group || ''), String(row.host || ''), String(row.ip_type || 'dedicated'),
      String(row.ipv6 || ''), String(row.ipv6_type || 'unknown'),
      Number(row.ssh_port || 22), String(row.ssh_user || 'root'), String(row.auth_type || 'password'), encryptedSecret,
      String(row.provider || ''), String(row.provider_url || ''), String(row.provider_icon_key || ''), String(row.region || ''),
      String(row.os_info || ''), String(row.virt_type || ''), String(row.cn_route || ''),
      String(row.traffic_quota || ''), String(row.traffic_reset_day || ''), String(row.traffic_cycle_json || '{}'), String(row.bandwidth || ''),
      Number(row.kyc_required || 0), String(row.currency || 'USD'), String(row.price || ''), String(row.billing_cycle || 'monthly'),
      String(row.payment_day || ''), String(row.expires_at || ''), String(row.tags || ''), String(row.notes || ''),
      String(row.status || 'unknown'), String(row.xray_status || 'unknown'), String(row.xray_version || ''),
      String(row.sys_info_json || '{}'), String(row.geo_candidates_json || '[]'),
      String(row.route_status || 'untested'), String(row.route_result_json || '{}'),
      String(row.media_status || 'untested'), String(row.media_result_json || '{}'),
      String(row.ip_risk_status || 'untested'), String(row.ip_risk_result_json || '{}'),
      String(row.agent_token || ''), String(row.agent_status || 'not_installed'), String(row.agent_version || ''),
      String(row.agent_last_seen || ''), String(row.metrics_json || '{}'),
      row.last_checked_at ? String(row.last_checked_at) : null, String(row.created_at || now), String(row.updated_at || now)
    ];

    if (hasId) {
      const updateSet = cols.map((col) => `${col} = excluded.${col}`).join(', ');
      await db.execute(
        `INSERT INTO vps_assets (id, ${cols.join(', ')}) VALUES (?, ${cols.map(() => '?').join(', ')})
         ON CONFLICT(id) DO UPDATE SET ${updateSet}`,
        [idNum, ...vals]
      );
    } else {
      await db.execute(
        `INSERT INTO vps_assets (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`,
        vals
      );
    }
    summary.vps_assets += 1;
  }

  for (const row of d.domains || []) {
    const domain = String(row.domain || '').trim().toLowerCase();
    if (!domain) continue;
    await db.execute(
      `INSERT INTO domains
       (domain, registrar, registrar_url, status, registered_at, expires_at, whois_updated_at, nameservers_json, registrant_contact_json, whois_raw, last_whois_at, notes, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(domain) DO UPDATE SET
         registrar = excluded.registrar, registrar_url = excluded.registrar_url, status = excluded.status,
         registered_at = excluded.registered_at, expires_at = excluded.expires_at, whois_updated_at = excluded.whois_updated_at,
         nameservers_json = excluded.nameservers_json, registrant_contact_json = excluded.registrant_contact_json,
         whois_raw = excluded.whois_raw, last_whois_at = excluded.last_whois_at, notes = excluded.notes, updated_at = excluded.updated_at`,
      [
        domain, String(row.registrar || ''), String(row.registrar_url || ''), String(row.status || ''),
        String(row.registered_at || ''), String(row.expires_at || ''), String(row.whois_updated_at || ''),
        String(row.nameservers_json || '[]'), String(row.registrant_contact_json || '{}'), String(row.whois_raw || ''),
        String(row.last_whois_at || ''), String(row.notes || ''), String(row.created_at || now), String(row.updated_at || now)
      ]
    );
    summary.domains += 1;
  }

  for (const row of d.node_templates || []) {
    const id = String(row.id || generateUuid());
    await db.execute(
      `INSERT INTO node_templates (id, name, protocol, transport, security, default_port, template_json, description, is_builtin, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         name = excluded.name, protocol = excluded.protocol, transport = excluded.transport, security = excluded.security,
         default_port = excluded.default_port, template_json = excluded.template_json, description = excluded.description`,
      [
        id, String(row.name || 'Template'), String(row.protocol || 'vless'), String(row.transport || 'tcp'),
        String(row.security || 'reality'), Number(row.default_port || 443), String(row.template_json || '{}'),
        String(row.description || ''), Number(row.is_builtin || 0), String(row.created_at || now)
      ]
    );
    summary.node_templates += 1;
  }

  for (const row of d.deployed_nodes || []) {
    const vpsId = Number(row.vps_id);
    const vpsExists = Number.isFinite(vpsId) && (await db.queryOne(`SELECT id FROM vps_assets WHERE id = ?`, [vpsId]));
    if (!vpsExists) continue;
    const id = String(row.id || generateUuid());
    await db.execute(
      `INSERT INTO deployed_nodes
       (id, vps_id, template_id, name, protocol, host, port, credential, node_params_json, share_uri, enabled, uplink_bytes, downlink_bytes, stats_updated_at, deployed_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         vps_id = excluded.vps_id, template_id = excluded.template_id, name = excluded.name, protocol = excluded.protocol,
         host = excluded.host, port = excluded.port, credential = excluded.credential, node_params_json = excluded.node_params_json,
         share_uri = excluded.share_uri, enabled = excluded.enabled, uplink_bytes = excluded.uplink_bytes,
         downlink_bytes = excluded.downlink_bytes, stats_updated_at = excluded.stats_updated_at`,
      [
        id, vpsId, row.template_id ? String(row.template_id) : null, String(row.name || 'Node'),
        String(row.protocol || 'vless'), String(row.host || ''), Number(row.port || 443),
        String(row.credential || ''), String(row.node_params_json || '{}'), String(row.share_uri || ''),
        Number(row.enabled ?? 1), Number(row.uplink_bytes || 0), Number(row.downlink_bytes || 0),
        String(row.stats_updated_at || ''), String(row.deployed_at || now)
      ]
    );
    summary.deployed_nodes += 1;
  }

  for (const row of d.subscriptions || []) {
    const id = String(row.id || generateUuid());
    const token = String(row.token || generateUuid());
    await db.execute(
      `INSERT INTO subscriptions (id, name, token, user_id, node_ids_json, default_format, enabled, expires_at, access_count, last_accessed_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         name = excluded.name, token = excluded.token, node_ids_json = excluded.node_ids_json,
         default_format = excluded.default_format, enabled = excluded.enabled, expires_at = excluded.expires_at`,
      [
        id, String(row.name || 'Subscription'), token, String(row.user_id || currentUser?.id || ''),
        String(row.node_ids_json || '[]'), String(row.default_format || 'base64'), Number(row.enabled ?? 1),
        String(row.expires_at || ''), Number(row.access_count || 0),
        row.last_accessed_at ? String(row.last_accessed_at) : null, String(row.created_at || now)
      ]
    );
    summary.subscriptions += 1;
  }

  for (const row of d.ssl_certificates || []) {
    const domain = String(row.domain || '').trim();
    if (!domain) continue;
    let encryptedKey = String(row.encrypted_key_pem || '');
    if (typeof row.plain_key_pem === 'string' && row.plain_key_pem.length > 0) {
      encryptedKey = await encryptSecret(row.plain_key_pem, encKey);
    }
    await db.execute(
      `INSERT INTO ssl_certificates (id, domain, provider, status, cert_pem, encrypted_key_pem, expires_at, auto_renew, notes, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(domain) DO UPDATE SET
         provider = excluded.provider, status = excluded.status, cert_pem = excluded.cert_pem,
         encrypted_key_pem = excluded.encrypted_key_pem, expires_at = excluded.expires_at,
         auto_renew = excluded.auto_renew, notes = excluded.notes, updated_at = excluded.updated_at`,
      [
        String(row.id || generateUuid()), domain, String(row.provider || 'custom'), String(row.status || 'active'),
        String(row.cert_pem || ''), encryptedKey, String(row.expires_at || ''),
        Number(row.auto_renew ?? 1), String(row.notes || ''), String(row.created_at || now), String(row.updated_at || now)
      ]
    );
    summary.ssl_certificates += 1;
  }

  for (const row of d.route_cities || []) {
    const city = String(row.city || '').trim();
    if (!city) continue;
    await db.execute(
      `INSERT INTO route_cities (id, city, ct_ip, cu_ip, cm_ip, is_builtin, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(city) DO UPDATE SET
         ct_ip = excluded.ct_ip, cu_ip = excluded.cu_ip, cm_ip = excluded.cm_ip, updated_at = excluded.updated_at`,
      [
        String(row.id || generateUuid()), city, String(row.ct_ip || ''), String(row.cu_ip || ''),
        String(row.cm_ip || ''), Number(row.is_builtin || 0), String(row.updated_at || now)
      ]
    );
    summary.route_cities += 1;
  }

  for (const row of d.provider_icons || []) {
    const cacheKey = String(row.cache_key || '').trim();
    if (!cacheKey) continue;
    await db.execute(
      `INSERT INTO provider_icons (cache_key, origin, data_uri, source_type, source_url, bg_mode, status, error_msg, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(cache_key) DO UPDATE SET
         origin = excluded.origin, data_uri = excluded.data_uri, source_type = excluded.source_type,
         source_url = excluded.source_url, bg_mode = excluded.bg_mode, status = excluded.status,
         error_msg = excluded.error_msg, updated_at = excluded.updated_at`,
      [
        cacheKey, String(row.origin || ''), String(row.data_uri || ''), String(row.source_type || 'auto'),
        String(row.source_url || ''), String(row.bg_mode || 'auto'), String(row.status || 'none'),
        String(row.error_msg || ''), String(row.updated_at || now)
      ]
    );
    summary.provider_icons += 1;
  }

  if (includeUsers) {
    for (const row of d.users || []) {
      const username = String(row.username || '').trim();
      if (!username || (currentUser && username === currentUser.username)) continue;
      const role = row.role === 'admin' || row.role === 'operator' ? row.role : 'viewer';
      await db.execute(
        `INSERT INTO users (id, username, password_hash, role, enabled, last_login_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(username) DO UPDATE SET
           password_hash = excluded.password_hash, role = excluded.role, enabled = excluded.enabled`,
        [
          String(row.id || generateUuid()), username, String(row.password_hash || ''),
          role, Number(row.enabled ?? 1), row.last_login_at ? String(row.last_login_at) : null,
          String(row.created_at || now)
        ]
      );
      summary.users += 1;
    }
  }

  await logAudit(c, 'admin.backup_import', mode, JSON.stringify(summary));
  return c.json({ ok: true, mode, summary });
});

adminRoutes.post('/relay-install-ticket', requireRole('admin'), async (c) => {
  const body = await c.req.json<{ port?: number; token?: string }>();
  const token = String(body.token || '').trim();
  if (!token) {
    return c.json({ error: 'Bearer Token 不能为空' }, 400);
  }
  const port = Number(body.port || 8788);
  if (!Number.isFinite(port) || port < 1 || port > 65535) {
    return c.json({ error: '中继监听端口无效 (1-65535)' }, 400);
  }

  const db = c.get('db');
  const now = new Date().toISOString();
  const ticket = randomTicketHex(24);
  const ticketPayload = JSON.stringify({
    ticket,
    port: Math.round(port),
    token,
    expiresAt: Date.now() + 10 * 60_000
  });

  await db.execute(
    `INSERT INTO panel_settings (key, value, updated_at) VALUES ('ssh_relay_token', ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    [token, now]
  );
  await db.execute(
    `INSERT INTO panel_settings (key, value, updated_at) VALUES ('relay_install_ticket', ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    [ticketPayload, now]
  );

  await logAudit(c, 'admin.relay_install_ticket', `port=${Math.round(port)}`);
  return c.json({ ticket, expiresInSec: 600 });
});

function isPrivateOrLocalUrl(rawUrl: string): boolean {
  try {
    const host = new URL(rawUrl).hostname.toLowerCase();
    return (
      host === 'localhost' ||
      host === '127.0.0.1' ||
      host === '::1' ||
      host.startsWith('10.') ||
      host.startsWith('192.168.') ||
      /^172\.(1[6-9]|2\d|3[0-1])\./.test(host)
    );
  } catch {
    return false;
  }
}

adminRoutes.get('/host-info', requireRole('admin'), async (c) => {
  const db = c.get('db');
  const runtime = c.get('runtime');
  const sshMode = c.get('ssh').mode;
  const panelOrigin = new URL(c.req.url).origin;

  let dbOk = false;
  let vpsTotal = 0;
  let vpsOnline = 0;
  let agentInstalled = 0;
  let agentOnline = 0;
  const settingsMap = new Map<string, string>();

  try {
    await db.queryOne(`SELECT 1 as ok`);
    dbOk = true;
    const stats = await db.queryOne<{ total: number; online: number; agent_inst: number }>(
      `SELECT COUNT(*) as total,
              SUM(CASE WHEN status = 'online' THEN 1 ELSE 0 END) as online,
              SUM(CASE WHEN agent_status != 'not_installed' THEN 1 ELSE 0 END) as agent_inst
       FROM vps_assets`
    );
    vpsTotal = Number(stats?.total || 0);
    vpsOnline = Number(stats?.online || 0);
    agentInstalled = Number(stats?.agent_inst || 0);

    const sRows = await db.queryAll<{ key: string; value: string }>(
      `SELECT key, value FROM panel_settings WHERE key IN ('monitor_mode', 'agent_report_url', 'agent_report_interval_sec', 'ssh_relay_url', 'ssh_relay_token', 'provider_icon_enabled')`
    );
    for (const r of sRows) settingsMap.set(r.key, r.value);

    const agentRows = await db.queryAll<{ agent_status: string; agent_last_seen: string }>(
      `SELECT agent_status, agent_last_seen FROM vps_assets WHERE agent_status != 'not_installed'`
    );
    const offlineTimeoutMs = computeAgentOfflineTimeoutMs(
      resolveDefaultReportIntervalSec(runtime, settingsMap.get('agent_report_interval_sec'))
    );
    const nowMs = Date.now();
    agentOnline = agentRows.filter(
      (r) => r.agent_last_seen && nowMs - Date.parse(r.agent_last_seen) <= offlineTimeoutMs
    ).length;
  } catch {
    dbOk = false;
  }

  const monitorMode = settingsMap.get('monitor_mode') || 'push';
  const agentReportUrl = settingsMap.get('agent_report_url') || '';
  const relayUrl = (settingsMap.get('ssh_relay_url') || '').trim();
  const hasRelayToken = Boolean((settingsMap.get('ssh_relay_token') || '').trim());
  const iconEnabled = (settingsMap.get('provider_icon_enabled') ?? 'true') !== 'false';

  let system = {
    hostname: 'cloudflare-edge',
    osName: 'Cloudflare Workers (V8 Isolate)',
    kernel: '-',
    arch: 'wasm/v8',
    cpuModel: 'Serverless Edge',
    cpuCores: 0,
    loadAvg: [] as number[],
    memTotalMb: 0,
    memUsedMb: 0,
    memPct: 0,
    diskTotalGb: 0,
    diskFreeGb: 0,
    diskPct: 0
  };
  let localIpv4: string[] = [];
  let localIpv6: string[] = [];
  let hasGlobalIpv6 = false;
  let nodeVersion = '';
  let pid = 0;
  let processUptimeSec = 0;

  if (runtime === 'node') {
    try {
      const osMod = ['node', 'os'].join(':');
      const fsMod = ['node', 'fs'].join(':');
      const os = (await import(osMod)) as typeof import('node:os');
      const fs = (await import(fsMod)) as typeof import('node:fs');

      let osName = `${os.type()} ${os.release()}`;
      try {
        const releaseTxt = fs.readFileSync('/etc/os-release', 'utf8');
        const m = releaseTxt.match(/^PRETTY_NAME="?(.*?)"?$/m);
        if (m?.[1]) osName = m[1];
      } catch {
        // ignore on non-linux
      }

      const cpus = os.cpus() || [];
      const totalMb = Math.round(os.totalmem() / 1024 / 1024);
      const freeMb = Math.round(os.freemem() / 1024 / 1024);
      const usedMb = Math.max(0, totalMb - freeMb);
      let diskTotalGb = 0;
      let diskFreeGb = 0;
      let diskPct = 0;
      try {
        const st = fs.statfsSync(process.cwd());
        const bsize = Number(st.bsize || 4096);
        const totalBytes = Number(st.blocks || 0) * bsize;
        const freeBytes = Number(st.bavail || st.bfree || 0) * bsize;
        if (totalBytes > 0) {
          diskTotalGb = Number((totalBytes / 1024 / 1024 / 1024).toFixed(1));
          diskFreeGb = Number((freeBytes / 1024 / 1024 / 1024).toFixed(1));
          diskPct = Math.round(((totalBytes - freeBytes) / totalBytes) * 100);
        }
      } catch {
        // ignore if statfsSync unavailable
      }

      const ifaces = os.networkInterfaces();
      for (const list of Object.values(ifaces)) {
        for (const info of list || []) {
          if (info.internal) continue;
          if (info.family === 'IPv4') {
            localIpv4.push(info.address);
          } else if (info.family === 'IPv6') {
            localIpv6.push(info.address);
            const low = info.address.toLowerCase();
            if (!low.startsWith('fe80:') && !low.startsWith('fc') && !low.startsWith('fd') && low !== '::1') {
              hasGlobalIpv6 = true;
            }
          }
        }
      }

      system = {
        hostname: os.hostname(),
        osName,
        kernel: os.release(),
        arch: os.arch(),
        cpuModel: cpus[0]?.model?.trim() || 'Unknown CPU',
        cpuCores: cpus.length,
        loadAvg: os.loadavg().map((n) => Number(n.toFixed(2))),
        memTotalMb: totalMb,
        memUsedMb: usedMb,
        memPct: totalMb > 0 ? Math.round((usedMb / totalMb) * 100) : 0,
        diskTotalGb,
        diskFreeGb,
        diskPct
      };
      nodeVersion = process.version;
      pid = process.pid;
      processUptimeSec = Math.round(process.uptime());
    } catch {
      // ignore
    }
  }

  // Probe outbound IPv4 / IPv6 (multi-source) and SSH relay health in parallel
  const [publicIpv4, publicIpv6, relayHealth] = await Promise.all([
    probePublicIpMulti(4),
    probePublicIpMulti(6),
    (async () => {
      if (!relayUrl) return { status: 'unconfigured' as const, encrypted: false, errorMsg: '' };
      try {
        const res = await fetch(`${relayUrl.replace(/\/$/, '')}/health`, { signal: AbortSignal.timeout(2500) });
        if (!res.ok) return { status: 'error' as const, encrypted: false, errorMsg: `HTTP ${res.status}` };
        const data = (await res.json().catch(() => ({}))) as { ok?: boolean; encrypted?: boolean };
        return data.ok
          ? { status: 'online' as const, encrypted: Boolean(data.encrypted), errorMsg: '' }
          : { status: 'error' as const, encrypted: false, errorMsg: '健康检查返回异常' };
      } catch (err) {
        return {
          status: 'error' as const,
          encrypted: false,
          errorMsg: err instanceof Error ? err.message : '连接失败'
        };
      }
    })()
  ]);

  const ipv6Reachable = Boolean(publicIpv6 || hasGlobalIpv6);
  const relayRequired = runtime === 'cloudflare-workers';

  const pureIpv6Cap =
    runtime === 'cloudflare-workers'
      ? {
          supported: 'relay',
          label: '依赖 SSH 中继机',
          detail: 'Workers 本身不直连 SSH，能否管理纯 IPv6 主机取决于你配置的 SSH 中继服务器是否具备 IPv6 出站能力。'
        }
      : ipv6Reachable
        ? {
            supported: true,
            label: '支持',
            detail: publicIpv6
              ? `面板机已检测到公网 IPv6 出站 (${publicIpv6})，可直接管理纯 IPv6 主机。`
              : `面板机网卡具备全局 IPv6 地址 (${localIpv6[0]})，支持管理纯 IPv6 主机。`
          }
        : {
            supported: false,
            label: '不支持',
            detail: '面板机当前未检测到全局 IPv6 地址或 IPv6 公网出站连通性，无法直接 SSH 连接纯 IPv6 主机。'
          };

  const effectivePushUrl = agentReportUrl || panelOrigin;
  const agentReceiveCap =
    monitorMode === 'ssh_pull'
      ? {
          ready: true,
          label: 'SSH 保底拉取模式',
          detail: '当前使用面板机主动通过 SSH 拉取受控机指标，即使面板机位于内网也能接收监控数据。'
        }
      : isPrivateOrLocalUrl(effectivePushUrl)
        ? {
            ready: 'warn',
            label: '仅内网可达 (Push)',
            detail: `当前探针上报地址 (${effectivePushUrl}) 为内网/本地地址，仅同一内网主机可主动上报；公网主机请配置公网 HTTPS 地址或切换为 SSH 保底拉取模式。`
          }
        : {
            ready: true,
            label: '公网可接收 (Push)',
            detail: `探针将向 ${effectivePushUrl} 主动上报监控指标。`
          };

  const sshRelayCap = relayRequired
    ? relayHealth.status === 'online'
      ? {
          required: true,
          label: '必需 · 在线',
          detail: `Workers 模式必须使用 SSH 中继；当前中继 (${relayUrl}) 在线${relayHealth.encrypted ? '（AES-256-GCM 加密）' : ''}。`
        }
      : {
          required: true,
          label: relayUrl ? '必需 · 异常' : '必需 · 未配置',
          detail: relayUrl
            ? `Workers 模式必须使用 SSH 中继；当前中继 (${relayUrl}) 检测失败: ${relayHealth.errorMsg}`
            : 'Workers 模式必须配置 SSH 中继服务，否则无法执行 SSH 操作。'
        }
    : {
        required: false,
        label: '无需中继',
        detail:
          relayUrl && relayHealth.status === 'online'
            ? `当前为 Node.js 原生 ssh2 直连模式，无需中继（检测到已配置备用中继 ${relayUrl} 在线）。`
            : '当前为 Node.js 原生 ssh2 直连模式，面板机直接与受控机通信，无需配置 SSH 中继。'
      };

  const exitInfo = await detectPanelExitInfo(db, runtime, publicIpv4 || publicIpv6);
  const gfwBlockedHostsCap = exitInfo.isMainlandChina
    ? {
        supported: 'warn',
        label: '警告 · 无法控制被墙主机',
        detail: `检测到${exitInfo.source === 'relay' ? 'SSH 中继' : '面板机'}出口 IP (${exitInfo.exitIp}) 位于中国大陆 (${exitInfo.locationText})，无法直接连接已被 GFW 阻断端口或被墙的海外主机。`
      }
    : exitInfo.countryCode
      ? {
          supported: true,
          label: '支持 · 海外出口',
          detail: `检测到${exitInfo.source === 'relay' ? 'SSH 中继' : '面板机'}出口 IP (${exitInfo.exitIp}) 位于海外 (${exitInfo.locationText})，可正常控制被大陆方向阻断的主机。`
        }
      : {
          supported: 'unknown',
          label: '未检测到出口归属地',
          detail: '未能识别面板机或 SSH 中继的公网出口归属地。'
        };

  return c.json({
    deployment: {
      panelName: PANEL_NAME,
      panelVersion: PANEL_VERSION,
      runtime,
      runtimeLabel: runtime === 'cloudflare-workers' ? 'Cloudflare Workers + D1 (Serverless)' : 'Debian/Ubuntu (Node.js + SQLite)',
      sshMode,
      sshModeLabel: sshMode === 'native-ssh2' ? '原生 ssh2 TCP 直连' : 'HTTP(S) + AES-256-GCM 中继转发',
      nodeVersion,
      pid,
      processUptimeSec,
      panelOrigin
    },
    system,
    network: {
      localIpv4,
      localIpv6,
      publicIpv4,
      publicIpv6,
      hasGlobalIpv6,
      ipv6Reachable,
      exitInfo
    },
    components: {
      dbType: runtime === 'cloudflare-workers' ? 'Cloudflare D1' : 'SQLite',
      dbOk,
      vpsTotal,
      vpsOnline,
      agentInstalled,
      agentOnline,
      monitorMode,
      agentReportUrl: effectivePushUrl,
      wsTerminalAvailable: runtime === 'node',
      iconServiceAvailable: iconEnabled
    },
    relay: {
      required: relayRequired,
      url: relayUrl,
      hasToken: hasRelayToken,
      ...relayHealth
    },
    capabilities: {
      pureIpv6Hosts: pureIpv6Cap,
      agentReceive: agentReceiveCap,
      sshRelay: sshRelayCap,
      gfwBlockedHosts: gfwBlockedHostsCap
    }
  });
});

function extractCloudflaredToken(input: string): string {
  const raw = (input || '').trim();
  const svcMatch = raw.match(/cloudflared\s+service\s+install\s+([A-Za-z0-9_.-=]{20,})/);
  if (svcMatch?.[1]) return svcMatch[1];
  const runMatch = raw.match(/--token\s+([A-Za-z0-9_.-=]{20,})/);
  if (runMatch?.[1]) return runMatch[1];
  const jwtLike = raw.match(/\b(eyJ[A-Za-z0-9_=-]{20,})\b/);
  if (jwtLike?.[1]) return jwtLike[1];
  if (/^[A-Za-z0-9_.-=]{20,}$/.test(raw)) return raw;
  return '';
}

adminRoutes.post('/cloudflared/install', requireRole('admin'), async (c) => {
  if (c.get('runtime') !== 'node') {
    return c.json({ error: '仅 Debian/Ubuntu (Node.js) 本地部署支持在面板机安装 cloudflared' }, 400);
  }
  const body = await c.req
    .json<{ commandText?: string; installCmd?: string; serviceCmd?: string; manualCmd?: string }>()
    .catch(() => ({} as { commandText?: string; installCmd?: string; serviceCmd?: string; manualCmd?: string }));
  const combinedInput = [body.serviceCmd, body.manualCmd, body.commandText, body.installCmd].filter(Boolean).join('\n');
  const token = extractCloudflaredToken(combinedInput);
  if (!token || !/^[A-Za-z0-9_.-=]+$/.test(token)) {
    return c.json(
      { error: '未识别到有效的 Cloudflare Tunnel Token，请在「Install as service」或「Or, run tunnel」框中粘贴命令' },
      400
    );
  }

  const cpMod = ['node', 'child_process'].join(':');
  const osMod = ['node', 'os'].join(':');
  const { execFile } = (await import(cpMod)) as typeof import('node:child_process');
  const os = (await import(osMod)) as typeof import('node:os');

  const archMap: Record<string, string> = { x64: 'amd64', arm64: 'arm64', arm: 'armhf', ia32: '386' };
  const rpmArchMap: Record<string, string> = { x64: 'x86_64', arm64: 'aarch64', arm: 'armhf', ia32: 'i386' };
  const cfArch = archMap[os.arch()] || 'amd64';
  const cfRpmArch = rpmArchMap[os.arch()] || 'x86_64';

  const script = `set -e
if ! command -v cloudflared >/dev/null 2>&1; then
  if command -v apt-get >/dev/null 2>&1; then
    mkdir -p --mode=0755 /usr/share/keyrings
    if curl -fsSL https://pkg.cloudflare.com/cloudflare-main.gpg -o /usr/share/keyrings/cloudflare-main.gpg; then
      echo 'deb [signed-by=/usr/share/keyrings/cloudflare-main.gpg] https://pkg.cloudflare.com/cloudflared any main' > /etc/apt/sources.list.d/cloudflared.list
      apt-get update -y && apt-get install -y cloudflared || true
    fi
    if ! command -v cloudflared >/dev/null 2>&1; then
      TMP_DEB="/tmp/cloudflared-linux-${cfArch}.deb"
      curl -fsSL "https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-${cfArch}.deb" -o "$TMP_DEB"
      dpkg -i "$TMP_DEB" || apt-get install -f -y
      rm -f "$TMP_DEB"
    fi
  elif command -v dnf >/dev/null 2>&1 || command -v yum >/dev/null 2>&1; then
    TMP_RPM="/tmp/cloudflared-linux-${cfRpmArch}.rpm"
    if curl -fsSL "https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-${cfRpmArch}.rpm" -o "$TMP_RPM"; then
      if command -v dnf >/dev/null 2>&1; then dnf install -y "$TMP_RPM" || true; else yum localinstall -y "$TMP_RPM" || rpm -Uvh "$TMP_RPM" || true; fi
      rm -f "$TMP_RPM"
    fi
  fi
  if ! command -v cloudflared >/dev/null 2>&1; then
    curl -fsSL "https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-${cfArch}" -o /usr/local/bin/cloudflared
    chmod +x /usr/local/bin/cloudflared
  fi
fi
if command -v systemctl >/dev/null 2>&1; then
  cloudflared service uninstall >/dev/null 2>&1 || true
  cloudflared service install "$CF_TUNNEL_TOKEN"
  if [ -f /etc/systemd/system/cloudflared.service ] && ! grep -q -- '--protocol http2' /etc/systemd/system/cloudflared.service; then
    sed -i 's/tunnel run/tunnel --protocol http2 run/' /etc/systemd/system/cloudflared.service
  fi
  systemctl daemon-reload
  systemctl enable cloudflared >/dev/null 2>&1 || true
  systemctl restart cloudflared
  sleep 1
  echo "CLOUDFLARED_VER=$(cloudflared --version 2>&1 | head -n 1)"
  echo "SERVICE_STATUS=$(systemctl is-active cloudflared)"
elif command -v rc-service >/dev/null 2>&1; then
  mkdir -p /etc/cloudflared
  printf '%s' "$CF_TUNNEL_TOKEN" > /etc/cloudflared/token
  chmod 600 /etc/cloudflared/token
  cat > /etc/init.d/cloudflared << 'RCEOF'
#!/sbin/openrc-run
name="cloudflared"
description="Cloudflare Tunnel client"
command="/usr/local/bin/cloudflared"
command_args="--no-autoupdate tunnel --protocol http2 run --token-file /etc/cloudflared/token"
command_background=true
pidfile="/run/cloudflared.pid"
depend() {
  need net
}
RCEOF
  chmod +x /etc/init.d/cloudflared
  rc-update add cloudflared default >/dev/null 2>&1 || true
  rc-service cloudflared restart
  sleep 1
  echo "CLOUDFLARED_VER=$(cloudflared --version 2>&1 | head -n 1)"
  echo "SERVICE_STATUS=$(rc-service cloudflared status >/dev/null 2>&1 && echo active || echo inactive)"
fi
`;

  const result = await new Promise<{ ok: boolean; stdout: string; stderr: string }>((resolve) => {
    execFile(
      'sh',
      ['-c', script],
      { env: { ...process.env, CF_TUNNEL_TOKEN: token }, timeout: 90_000, maxBuffer: 1024 * 1024 },
      (err, stdout, stderr) => {
        resolve({
          ok: !err,
          stdout: (stdout || '').trim(),
          stderr: (stderr || '').trim() || (err ? err.message : '')
        });
      }
    );
  });

  await logAudit(c, 'admin.cloudflared_install', result.ok ? 'success' : 'failed');
  if (!result.ok) {
    return c.json({ error: result.stderr || result.stdout || '安装失败', ...result }, 500);
  }
  return c.json({
    ...result,
    message: 'cloudflared 已安装并强制启用 --protocol http2，服务运行中'
  });
});

// --- SSL Certificate Management ---
adminRoutes.get('/ssl', requireRole('admin', 'operator'), async (c) => {
  const db = c.get('db');
  const rows = await db.queryAll(
    `SELECT id, domain, provider, status, expires_at, auto_renew, notes, created_at, updated_at,
            CASE WHEN cert_pem != '' THEN 1 ELSE 0 END as has_cert
     FROM ssl_certificates ORDER BY created_at DESC`
  );
  return c.json({ items: rows });
});

adminRoutes.post('/ssl', requireRole('admin'), async (c) => {
  const body = await c.req.json<{
    domain?: string;
    provider?: 'custom' | 'acme' | 'cloudflare';
    cert_pem?: string;
    key_pem?: string;
    expires_at?: string;
    auto_renew?: boolean;
    notes?: string;
  }>();

  if (!body.domain) {
    return c.json({ error: '域名不能为空' }, 400);
  }

  const db = c.get('db');
  const now = new Date().toISOString();
  const id = generateUuid();
  const encKeyPem = body.key_pem ? await encryptSecret(body.key_pem, c.get('encryptionKey')) : '';

  await db.execute(
    `INSERT INTO ssl_certificates (id, domain, provider, status, cert_pem, encrypted_key_pem, expires_at, auto_renew, notes, created_at, updated_at)
     VALUES (?, ?, ?, 'active', ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(domain) DO UPDATE SET
       provider = excluded.provider,
       status = 'active',
       cert_pem = COALESCE(NULLIF(excluded.cert_pem, ''), ssl_certificates.cert_pem),
       encrypted_key_pem = COALESCE(NULLIF(excluded.encrypted_key_pem, ''), ssl_certificates.encrypted_key_pem),
       expires_at = excluded.expires_at,
       auto_renew = excluded.auto_renew,
       notes = excluded.notes,
       updated_at = excluded.updated_at`,
    [
      id,
      body.domain.trim(),
      body.provider || 'custom',
      body.cert_pem || '',
      encKeyPem,
      body.expires_at || '',
      body.auto_renew === false ? 0 : 1,
      body.notes || '',
      now,
      now
    ]
  );

  await logAudit(c, 'admin.ssl_upsert', body.domain);
  return c.json({ ok: true }, 201);
});

adminRoutes.delete('/ssl/:id', requireRole('admin'), async (c) => {
  const id = c.req.param('id');
  const db = c.get('db');
  await db.execute(`DELETE FROM ssl_certificates WHERE id = ?`, [id]);
  await logAudit(c, 'admin.ssl_delete', id);
  return c.json({ ok: true });
});

// --- Audit Logs ---
adminRoutes.get('/audit-logs', requireRole('admin'), async (c) => {
  const db = c.get('db');
  const rows = await db.queryAll(`SELECT * FROM audit_logs ORDER BY created_at DESC LIMIT 100`);
  return c.json({ items: rows });
});
