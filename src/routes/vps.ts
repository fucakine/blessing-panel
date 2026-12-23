import { Hono, type Context } from 'hono';
import type { AppEnv, SshTarget, VpsRecord } from '../types/index.js';
import { decryptSecret, encryptSecret } from '../utils/crypto.js';
import { logAudit, requireAuth, requireRole } from '../middleware/auth.js';
import {
  classifyVpsNetworkTypes,
  GEO_PROBE_COMMAND,
  parseGeoProbeOutput,
  parseSysInfoOutput,
  SYSINFO_COMMAND
} from '../services/ssh-scripts.js';
import { generateNextCityHostname, type GeoCandidate } from '../utils/geo.js';
import { normalizeDualStack } from '../utils/dual-stack.js';
import { detectPanelExitInfo, runOverseasGfwTcpCheck } from '../services/host-network.js';
import { computeAgentOfflineTimeoutMs, resolveDefaultReportIntervalSec } from '../services/agent-script.js';
import { parseTrafficCycleState } from '../utils/traffic-cycle.js';
import {
  extractOrigin,
  getIconSettings,
  isIconCacheExpired,
  type ProviderIconRow,
  refreshOriginIcon,
  resolveProviderUrlBackend,
  saveIconSettings,
  setVpsCustomUrlIcon,
  setVpsUploadedIcon
} from '../services/provider-icons.js';

export const vpsRoutes = new Hono<AppEnv>();

vpsRoutes.use('*', requireAuth);

function sanitizeVps(row: VpsRecord, agentOfflineTimeoutMs = 30_000) {
  const { encrypted_secret: _secret, agent_token: _agentToken, ...rest } = row;
  let sysInfo: Record<string, unknown> = {};
  let geoCandidates: GeoCandidate[] = [];
  let metrics: Record<string, unknown> | null = null;
  try {
    sysInfo = JSON.parse(row.sys_info_json || '{}');
  } catch {
    sysInfo = {};
  }
  try {
    geoCandidates = JSON.parse(row.geo_candidates_json || '[]');
  } catch {
    geoCandidates = [];
  }
  try {
    const m = JSON.parse(row.metrics_json || '{}');
    if (m && typeof m.cpuPct === 'number') metrics = m;
  } catch {
    metrics = null;
  }
  const routeResult = normalizeDualStack(row.route_result_json, (o) => Boolean(o.telecom));
  const mediaResult = normalizeDualStack(row.media_result_json, (o) => Array.isArray(o.items));
  const ipRiskResult = normalizeDualStack(row.ip_risk_result_json, (o) => Boolean(o.testedAt));

  let liveAgentStatus = row.agent_status || 'not_installed';
  if (liveAgentStatus !== 'not_installed') {
    const lastMs = row.agent_last_seen ? Date.parse(row.agent_last_seen) : 0;
    liveAgentStatus = lastMs && Date.now() - lastMs <= agentOfflineTimeoutMs ? 'online' : 'offline';
  }

  let liveStatus = row.status || 'unknown';
  if (liveAgentStatus === 'online') {
    liveStatus = 'online';
  } else if (liveAgentStatus === 'offline' && liveStatus === 'online') {
    const checkedMs = row.last_checked_at ? Date.parse(row.last_checked_at) : 0;
    if (!checkedMs || Date.now() - checkedMs > agentOfflineTimeoutMs) {
      liveStatus = 'offline';
    }
  }

  const trafficCycle = parseTrafficCycleState(row.traffic_cycle_json, row.traffic_reset_day);

  return {
    ...rest,
    status: liveStatus,
    agent_status: liveAgentStatus,
    sys_info: sysInfo,
    geo_candidates: geoCandidates,
    metrics,
    traffic_cycle: {
      cycleStart: trafficCycle.cycleStart,
      accumulatedRx: trafficCycle.accumulatedRx,
      accumulatedTx: trafficCycle.accumulatedTx,
      totalUsedBytes: trafficCycle.accumulatedRx + trafficCycle.accumulatedTx
    },
    route_result: routeResult,
    media_result: mediaResult,
    ip_risk_result: ipRiskResult,
    has_secret: Boolean(_secret)
  };
}

export async function buildSshTarget(
  vps: VpsRecord,
  encryptionKey: string
): Promise<SshTarget> {
  const secret = await decryptSecret(vps.encrypted_secret, encryptionKey);
  return {
    host: vps.host,
    port: vps.ssh_port,
    username: vps.ssh_user,
    authType: vps.auth_type,
    secret
  };
}

function runBackground(c: Context<AppEnv>, p: Promise<unknown>) {
  try {
    if (c.executionCtx && typeof c.executionCtx.waitUntil === 'function') {
      c.executionCtx.waitUntil(p);
      return;
    }
  } catch {
    // Node.js runtime does not have executionCtx
  }
  void p;
}

async function attachProviderIcons(c: Context<AppEnv>, rows: VpsRecord[], triggerBgRefresh: boolean) {
  const db = c.get('db');
  const settings = await getIconSettings(db);
  const reportIntRow = await db.queryOne<{ value: string }>(
    `SELECT value FROM panel_settings WHERE key = 'agent_report_interval_sec'`
  );
  const agentOfflineTimeoutMs = computeAgentOfflineTimeoutMs(
    resolveDefaultReportIntervalSec(c.get('runtime'), reportIntRow?.value)
  );
  const iconRows = await db.queryAll<ProviderIconRow>(`SELECT * FROM provider_icons`);
  const iconMap = new Map(iconRows.map((r) => [r.cache_key, r]));
  const pendingOrigins = new Map<string, string>();

  const items = rows.map((row) => {
    const base = sanitizeVps(row, agentOfflineTimeoutMs);
    const targetUrl = resolveProviderUrlBackend(row.provider, row.provider_url);
    const origin = targetUrl ? extractOrigin(targetUrl) : '';
    const key = row.provider_icon_key && iconMap.has(row.provider_icon_key) ? row.provider_icon_key : origin;
    const iconRow = key ? iconMap.get(key) : undefined;

    if (
      triggerBgRefresh &&
      settings.enabled &&
      !row.provider_icon_key &&
      origin &&
      isIconCacheExpired(iconRow, settings.cacheDays)
    ) {
      pendingOrigins.set(origin, targetUrl);
    }

    return {
      ...base,
      provider_icon: settings.enabled && iconRow?.status === 'ok' ? iconRow.data_uri : '',
      provider_icon_bg: iconRow?.bg_mode || 'auto',
      provider_icon_meta: iconRow
        ? {
            cacheKey: iconRow.cache_key,
            sourceType: iconRow.source_type,
            sourceUrl: iconRow.source_url,
            bgMode: iconRow.bg_mode || 'auto',
            status: iconRow.status,
            errorMsg: iconRow.error_msg,
            updatedAt: iconRow.updated_at
          }
        : null
    };
  });

  if (pendingOrigins.size > 0) {
    const bgJob = Promise.allSettled(
      Array.from(pendingOrigins.values()).map((url) => refreshOriginIcon(db, url, false))
    );
    runBackground(c, bgJob);
  }

  return { items, iconSettings: settings };
}

vpsRoutes.get('/icon-settings', async (c) => {
  const settings = await getIconSettings(c.get('db'));
  return c.json({ settings });
});

vpsRoutes.put('/icon-settings', requireRole('admin', 'operator'), async (c) => {
  const body = await c.req.json<{ enabled?: boolean; cacheDays?: number }>();
  const settings = await saveIconSettings(c.get('db'), {
    enabled: typeof body.enabled === 'boolean' ? body.enabled : undefined,
    cacheDays: body.cacheDays !== undefined ? Number(body.cacheDays) : undefined
  });
  await logAudit(c, 'vps.icon_settings', `enabled=${settings.enabled}`, `cacheDays=${settings.cacheDays}`);
  return c.json({ settings });
});

vpsRoutes.get('/', async (c) => {
  const db = c.get('db');
  const rows = await db.queryAll<VpsRecord>(`SELECT * FROM vps_assets ORDER BY created_at DESC`);
  const { items, iconSettings } = await attachProviderIcons(c, rows, true);
  return c.json({ items, iconSettings });
});

vpsRoutes.post('/', requireRole('admin', 'operator'), async (c) => {
  const body = await c.req.json<{
    name?: string;
    host?: string;
    ssh_port?: number;
    ssh_user?: string;
    auth_type?: 'password' | 'private_key';
    secret?: string;
    provider?: string;
    region?: string;
    price?: string;
    billing_cycle?: string;
    expires_at?: string;
    tags?: string;
    notes?: string;
  }>();

  if (!body.host?.trim() || !body.secret) {
    return c.json({ error: '主机 IP/域名、SSH 密码/私钥为必填项' }, 400);
  }

  const db = c.get('db');
  const now = new Date().toISOString();
  const host = body.host.trim();
  const customName = body.name?.trim();
  const encrypted = await encryptSecret(body.secret, c.get('encryptionKey'));

  const insertRes = await db.execute(
    `INSERT INTO vps_assets
     (name, host, ssh_port, ssh_user, auth_type, encrypted_secret, provider, region, price, billing_cycle, expires_at, tags, notes, status, xray_status, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'unknown', 'unknown', ?, ?)`,
    [
      customName || host,
      host,
      Number(body.ssh_port || 22),
      (body.ssh_user || 'root').trim(),
      body.auth_type === 'private_key' ? 'private_key' : 'password',
      encrypted,
      body.provider || '',
      body.region || '',
      body.price || '',
      body.billing_cycle || 'monthly',
      body.expires_at || '',
      body.tags || '',
      body.notes || '',
      now,
      now
    ]
  );

  const id = insertRes.lastInsertRowid;
  let finalName = customName;
  if (!finalName && id !== undefined) {
    finalName = `VPS-${id} (${host})`;
    await db.execute(`UPDATE vps_assets SET name = ? WHERE id = ?`, [finalName, id]);
  }

  await logAudit(c, 'vps.create', finalName || host, host);
  const created = await db.queryOne<VpsRecord>(`SELECT * FROM vps_assets WHERE id = ?`, [id]);
  if (created) {
    const targetUrl = resolveProviderUrlBackend(created.provider, created.provider_url);
    if (targetUrl) runBackground(c, refreshOriginIcon(db, targetUrl, false));
  }
  return c.json({ item: created ? sanitizeVps(created) : null }, 201);
});

vpsRoutes.put('/:id', requireRole('admin', 'operator'), async (c) => {
  const id = c.req.param('id');
  const db = c.get('db');
  const existing = await db.queryOne<VpsRecord>(`SELECT * FROM vps_assets WHERE id = ?`, [id]);
  if (!existing) return c.json({ error: 'VPS 不存在' }, 404);

  const body = await c.req.json<Record<string, unknown>>();
  const encrypted = body.secret
    ? await encryptSecret(String(body.secret), c.get('encryptionKey'))
    : existing.encrypted_secret;

  const now = new Date().toISOString();
  const kycVal =
    body.kyc_required === true || body.kyc_required === 1 || body.kyc_required === '1' || body.kyc_required === 'true'
      ? 1
      : body.kyc_required === false || body.kyc_required === 0 || body.kyc_required === '0' || body.kyc_required === 'false'
        ? 0
        : existing.kyc_required;

  const validIpTypes = new Set(['dedicated', 'nat', 'shared_out', 'none']);
  const nextIpType = validIpTypes.has(String(body.ip_type || ''))
    ? String(body.ip_type)
    : existing.ip_type || 'dedicated';
  const validV6Types = new Set(['dedicated', 'none', 'unknown']);
  const nextIpv6Type = validV6Types.has(String(body.ipv6_type || ''))
    ? String(body.ipv6_type)
    : existing.ipv6_type || 'unknown';

  const rawResetDay = body.traffic_reset_day !== undefined ? String(body.traffic_reset_day).trim() : (existing.traffic_reset_day ?? '');
  const nextResetDay =
    rawResetDay && Number.isFinite(Number(rawResetDay))
      ? String(Math.max(1, Math.min(31, Math.round(Number(rawResetDay)))))
      : '';

  await db.execute(
    `UPDATE vps_assets SET
      name = ?, node_group = ?, host = ?, ip_type = ?, ipv6 = ?, ipv6_type = ?,
      ssh_port = ?, ssh_user = ?, auth_type = ?, encrypted_secret = ?,
      provider = ?, provider_url = ?, region = ?, virt_type = ?, cn_route = ?, traffic_quota = ?, traffic_reset_day = ?, bandwidth = ?,
      kyc_required = ?, currency = ?, price = ?, billing_cycle = ?, payment_day = ?, expires_at = ?, tags = ?, notes = ?, updated_at = ?
     WHERE id = ?`,
    [
      String(body.name ?? existing.name),
      String(body.node_group ?? existing.node_group ?? ''),
      String(body.host ?? existing.host),
      nextIpType,
      String(body.ipv6 ?? existing.ipv6 ?? ''),
      nextIpv6Type,
      Number(body.ssh_port ?? existing.ssh_port),
      String(body.ssh_user ?? existing.ssh_user),
      body.auth_type === 'private_key' ? 'private_key' : (body.auth_type === 'password' ? 'password' : existing.auth_type),
      encrypted,
      String(body.provider ?? existing.provider),
      String(body.provider_url ?? existing.provider_url ?? ''),
      String(body.region ?? existing.region),
      String(body.virt_type ?? existing.virt_type ?? ''),
      String(body.cn_route ?? existing.cn_route ?? ''),
      String(body.traffic_quota ?? existing.traffic_quota ?? ''),
      nextResetDay,
      String(body.bandwidth ?? existing.bandwidth ?? ''),
      kycVal,
      String(body.currency ?? existing.currency ?? 'USD'),
      String(body.price ?? existing.price),
      String(body.billing_cycle ?? existing.billing_cycle),
      String(body.payment_day ?? existing.payment_day ?? ''),
      String(body.expires_at ?? existing.expires_at),
      String(body.tags ?? existing.tags),
      String(body.notes ?? existing.notes),
      now,
      id
    ]
  );

  await logAudit(c, 'vps.update', String(body.name ?? existing.name), id);
  const updated = await db.queryOne<VpsRecord>(`SELECT * FROM vps_assets WHERE id = ?`, [id]);
  if (updated && !updated.provider_icon_key) {
    const targetUrl = resolveProviderUrlBackend(updated.provider, updated.provider_url);
    if (targetUrl) runBackground(c, refreshOriginIcon(db, targetUrl, false));
  }
  if (!updated) return c.json({ item: null });
  const { items } = await attachProviderIcons(c, [updated], false);
  return c.json({ item: items[0] });
});

vpsRoutes.delete('/:id', requireRole('admin', 'operator'), async (c) => {
  const id = c.req.param('id');
  const db = c.get('db');
  await db.execute(`DELETE FROM vps_assets WHERE id = ?`, [id]);
  await logAudit(c, 'vps.delete', id);
  return c.json({ ok: true });
});

vpsRoutes.get('/:id/secret', requireRole('admin', 'operator'), async (c) => {
  const id = c.req.param('id');
  const db = c.get('db');
  const vps = await db.queryOne<VpsRecord>(`SELECT id, name, auth_type, encrypted_secret FROM vps_assets WHERE id = ?`, [id]);
  if (!vps) return c.json({ error: 'VPS 不存在' }, 404);
  const secret = await decryptSecret(vps.encrypted_secret, c.get('encryptionKey'));
  await logAudit(c, 'vps.copy_secret', vps.name, String(id));
  return c.json({ secret, auth_type: vps.auth_type });
});

vpsRoutes.post('/:id/check', requireRole('admin', 'operator'), async (c) => {
  const id = c.req.param('id');
  const db = c.get('db');
  const vps = await db.queryOne<VpsRecord>(`SELECT * FROM vps_assets WHERE id = ?`, [id]);
  if (!vps) return c.json({ error: 'VPS 不存在' }, 404);

  const target = await buildSshTarget(vps, c.get('encryptionKey'));
  const ssh = c.get('ssh');
  const [res, geoRes] = await Promise.all([
    ssh.exec(target, SYSINFO_COMMAND, 25_000),
    ssh.exec(target, GEO_PROBE_COMMAND, 20_000)
  ]);
  const now = new Date().toISOString();

  if (!res.success) {
    await db.execute(
      `UPDATE vps_assets SET status = 'offline', last_checked_at = ?, updated_at = ? WHERE id = ?`,
      [now, now, id]
    );
    let gfwCheck = null;
    try {
      const exitInfo = await detectPanelExitInfo(db, c.get('runtime'));
      if (exitInfo.isMainlandChina) {
        gfwCheck = await runOverseasGfwTcpCheck(vps.host, vps.ssh_port);
      }
    } catch {
      // ignore check error
    }
    return c.json({
      ok: false,
      status: 'offline',
      error: res.stderr || res.stdout,
      gfwCheck,
      durationMs: res.durationMs
    });
  }

  const parsed = parseSysInfoOutput(res.stdout);
  const netTypes = classifyVpsNetworkTypes(parsed.sys_info, vps.host, vps.ssh_port);
  const geoCandidates = geoRes.success ? parseGeoProbeOutput(geoRes.stdout) : [];
  const topGeo = geoCandidates[0];

  let nextName = vps.name;
  let nextRegion = vps.region;
  let nextGroup = vps.node_group;

  if (topGeo) {
    if (!nextRegion) nextRegion = topGeo.value;
    if (!nextGroup) nextGroup = topGeo.countryCode;
    const isAutoPlaceholder = vps.name === `VPS-${vps.id} (${vps.host})` || vps.name === vps.host;
    if (isAutoPlaceholder) {
      nextName = await generateNextCityHostname(db, topGeo.city, vps.id);
    }
  }

  await db.execute(
    `UPDATE vps_assets SET
      status = 'online',
      name = ?,
      node_group = ?,
      region = ?,
      os_info = ?,
      virt_type = COALESCE(NULLIF(virt_type, ''), ?),
      ipv6 = COALESCE(NULLIF(ipv6, ''), ?),
      ip_type = ?,
      ipv6_type = ?,
      xray_status = ?,
      xray_version = ?,
      sys_info_json = ?,
      geo_candidates_json = ?,
      last_checked_at = ?,
      updated_at = ?
     WHERE id = ?`,
    [
      nextName,
      nextGroup,
      nextRegion,
      parsed.os_info,
      parsed.virt_type,
      parsed.ipv6,
      netTypes.ip_type,
      netTypes.ipv6_type,
      parsed.xray_status,
      parsed.xray_version,
      JSON.stringify(parsed.sys_info),
      geoCandidates.length ? JSON.stringify(geoCandidates) : vps.geo_candidates_json || '[]',
      now,
      now,
      id
    ]
  );

  const updated = await db.queryOne<VpsRecord>(`SELECT * FROM vps_assets WHERE id = ?`, [id]);
  return c.json({ ok: true, item: updated ? sanitizeVps(updated) : null, durationMs: res.durationMs });
});

vpsRoutes.post('/:id/exec', requireRole('admin', 'operator'), async (c) => {
  const id = c.req.param('id');
  const { command } = await c.req.json<{ command?: string }>();
  if (!command || !command.trim()) {
    return c.json({ error: '命令不能为空' }, 400);
  }

  const db = c.get('db');
  const vps = await db.queryOne<VpsRecord>(`SELECT * FROM vps_assets WHERE id = ?`, [id]);
  if (!vps) return c.json({ error: 'VPS 不存在' }, 404);

  const target = await buildSshTarget(vps, c.get('encryptionKey'));
  const res = await c.get('ssh').exec(target, command, 60_000);
  await logAudit(c, 'vps.ssh_exec', vps.name, command.slice(0, 120));

  return c.json(res);
});

vpsRoutes.post('/:id/power', requireRole('admin', 'operator'), async (c) => {
  const id = c.req.param('id');
  const { action } = await c.req.json<{ action?: 'reboot' | 'shutdown' }>();
  if (action !== 'reboot' && action !== 'shutdown') {
    return c.json({ error: '无效的电源操作，仅支持 reboot 或 shutdown' }, 400);
  }

  const db = c.get('db');
  const vps = await db.queryOne<VpsRecord>(`SELECT * FROM vps_assets WHERE id = ?`, [id]);
  if (!vps) return c.json({ error: 'VPS 不存在' }, 404);

  const cmd =
    action === 'reboot'
      ? `nohup bash -c 'sleep 1; reboot' >/dev/null 2>&1 & echo "REBOOT_SENT"`
      : `nohup bash -c 'sleep 1; poweroff' >/dev/null 2>&1 & echo "SHUTDOWN_SENT"`;

  const target = await buildSshTarget(vps, c.get('encryptionKey'));
  const res = await c.get('ssh').exec(target, cmd, 15_000);
  if (!res.success) {
    return c.json({ error: res.stderr || res.stdout || '电源指令发送失败' }, 500);
  }

  const now = new Date().toISOString();
  await db.execute(`UPDATE vps_assets SET status = 'offline', updated_at = ? WHERE id = ?`, [
    now,
    vps.id
  ]);
  await logAudit(c, `vps.power.${action}`, vps.name, vps.host);

  return c.json({
    ok: true,
    message: action === 'reboot' ? '已发送重启指令，VPS 将在 1 秒后重启' : '已发送关机指令，VPS 将在 1 秒后关机'
  });
});

vpsRoutes.post('/:id/icon/refresh', requireRole('admin', 'operator'), async (c) => {
  const id = c.req.param('id');
  const db = c.get('db');
  const vps = await db.queryOne<VpsRecord>(`SELECT * FROM vps_assets WHERE id = ?`, [id]);
  if (!vps) return c.json({ error: 'VPS 不存在' }, 404);

  const body = await c.req.json<{ provider?: string; provider_url?: string }>().catch(() => ({} as { provider?: string; provider_url?: string }));
  const targetUrl = resolveProviderUrlBackend(body.provider ?? vps.provider, body.provider_url ?? vps.provider_url);
  if (!targetUrl) {
    return c.json({ error: '请先填写服务商链接后再刷新图标' }, 400);
  }

  // Clear per-VPS override so auto-fetched origin icon takes effect
  if (vps.provider_icon_key) {
    await db.execute(`UPDATE vps_assets SET provider_icon_key = '' WHERE id = ?`, [vps.id]);
  }
  const row = await refreshOriginIcon(db, targetUrl, true);
  await logAudit(c, 'vps.icon_refresh', vps.name, targetUrl);

  return c.json({
    ok: row?.status === 'ok',
    icon: row?.status === 'ok' ? row.data_uri : '',
    meta: row
      ? {
          cacheKey: row.cache_key,
          sourceType: row.source_type,
          sourceUrl: row.source_url,
          status: row.status,
          errorMsg: row.error_msg,
          updatedAt: row.updated_at
        }
      : null
  });
});

vpsRoutes.post('/:id/icon/custom-url', requireRole('admin', 'operator'), async (c) => {
  const id = c.req.param('id');
  const db = c.get('db');
  const vps = await db.queryOne<VpsRecord>(`SELECT * FROM vps_assets WHERE id = ?`, [id]);
  if (!vps) return c.json({ error: 'VPS 不存在' }, 404);

  const { url } = await c.req.json<{ url?: string }>();
  if (!url || !url.trim()) return c.json({ error: '请输入图标 URL' }, 400);

  const res = await setVpsCustomUrlIcon(db, vps.id, url.trim());
  if (!res.ok) return c.json({ error: res.error }, 400);

  await logAudit(c, 'vps.icon_custom_url', vps.name, url.trim());
  return c.json({
    ok: true,
    icon: res.row.data_uri,
    meta: {
      cacheKey: res.row.cache_key,
      sourceType: res.row.source_type,
      sourceUrl: res.row.source_url,
      status: res.row.status,
      errorMsg: res.row.error_msg,
      updatedAt: res.row.updated_at
    }
  });
});

vpsRoutes.post('/:id/icon/upload', requireRole('admin', 'operator'), async (c) => {
  const id = c.req.param('id');
  const db = c.get('db');
  const vps = await db.queryOne<VpsRecord>(`SELECT * FROM vps_assets WHERE id = ?`, [id]);
  if (!vps) return c.json({ error: 'VPS 不存在' }, 404);

  const { data_uri } = await c.req.json<{ data_uri?: string }>();
  if (!data_uri) return c.json({ error: '未收到上传的图标数据' }, 400);

  const res = await setVpsUploadedIcon(db, vps.id, data_uri);
  if (!res.ok) return c.json({ error: res.error }, 400);

  await logAudit(c, 'vps.icon_upload', vps.name, 'local-upload');
  return c.json({
    ok: true,
    icon: res.row.data_uri,
    meta: {
      cacheKey: res.row.cache_key,
      sourceType: res.row.source_type,
      sourceUrl: res.row.source_url,
      status: res.row.status,
      errorMsg: res.row.error_msg,
      updatedAt: res.row.updated_at
    }
  });
});

vpsRoutes.delete('/:id/icon', requireRole('admin', 'operator'), async (c) => {
  const id = c.req.param('id');
  const db = c.get('db');
  const vps = await db.queryOne<VpsRecord>(`SELECT * FROM vps_assets WHERE id = ?`, [id]);
  if (!vps) return c.json({ error: 'VPS 不存在' }, 404);

  const now = new Date().toISOString();
  if (vps.provider_icon_key) {
    await db.execute(`DELETE FROM provider_icons WHERE cache_key = ?`, [vps.provider_icon_key]);
    await db.execute(`UPDATE vps_assets SET provider_icon_key = '', updated_at = ? WHERE id = ?`, [now, vps.id]);
  }
  const targetUrl = resolveProviderUrlBackend(vps.provider, vps.provider_url);
  const origin = targetUrl ? extractOrigin(targetUrl) : '';
  if (origin) {
    await db.execute(
      `UPDATE provider_icons SET data_uri = '', status = 'none', error_msg = '已手动清除', updated_at = ? WHERE cache_key = ?`,
      [now, origin]
    );
  }
  await logAudit(c, 'vps.icon_clear', vps.name);
  return c.json({ ok: true });
});

vpsRoutes.put('/:id/icon/bg', requireRole('admin', 'operator'), async (c) => {
  const id = c.req.param('id');
  const db = c.get('db');
  const vps = await db.queryOne<VpsRecord>(`SELECT * FROM vps_assets WHERE id = ?`, [id]);
  if (!vps) return c.json({ error: 'VPS 不存在' }, 404);

  const { bgMode } = await c.req.json<{ bgMode?: string }>();
  if (bgMode !== 'auto' && bgMode !== 'light' && bgMode !== 'dark') {
    return c.json({ error: '无效的背景模式，仅支持 auto / light / dark' }, 400);
  }

  const targetUrl = resolveProviderUrlBackend(vps.provider, vps.provider_url);
  const origin = targetUrl ? extractOrigin(targetUrl) : '';
  const cacheKey = vps.provider_icon_key || origin;
  if (!cacheKey) {
    return c.json({ error: '当前服务商暂无图标缓存记录，请先获取或上传图标' }, 400);
  }

  const existing = await db.queryOne<{ cache_key: string }>(
    `SELECT cache_key FROM provider_icons WHERE cache_key = ?`,
    [cacheKey]
  );
  if (!existing) {
    return c.json({ error: '当前服务商暂无图标缓存记录，请先获取或上传图标' }, 400);
  }

  await db.execute(`UPDATE provider_icons SET bg_mode = ? WHERE cache_key = ?`, [bgMode, cacheKey]);
  await logAudit(c, 'vps.icon_bg', vps.name, `${cacheKey} -> ${bgMode}`);
  return c.json({ ok: true, bgMode });
});
