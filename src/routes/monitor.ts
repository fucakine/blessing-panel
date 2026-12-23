import { Hono } from 'hono';
import type { AppEnv, VpsRecord } from '../types/index.js';
import { generateUuid, randomHex } from '../utils/crypto.js';
import { logAudit, requireAuth, requireRole } from '../middleware/auth.js';
import { buildSshTarget } from './vps.js';
import {
  AGENT_VERSION,
  buildAgentStatusCommand,
  buildInstallAgentCommand,
  buildUninstallAgentCommand,
  computeAgentOfflineTimeoutMs,
  parseSshPullMetrics,
  resolveDefaultReportIntervalSec,
  SSH_PULL_METRICS_CMD
} from '../services/agent-script.js';
import { updateTrafficCycleState } from '../utils/traffic-cycle.js';

export const monitorRoutes = new Hono<AppEnv>();

// Public telemetry ingestion endpoint authenticated by per-VPS agent_token
monitorRoutes.post('/report', async (c) => {
  const auth = c.req.header('Authorization') || '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
  if (!token) {
    return c.json({ error: 'Missing agent token' }, 401);
  }

  const db = c.get('db');
  const vps = await db.queryOne<VpsRecord>(
    `SELECT id, agent_status, traffic_reset_day, traffic_cycle_json FROM vps_assets WHERE agent_token = ?`,
    [token]
  );
  if (!vps) {
    return c.json({ error: 'Invalid agent token' }, 403);
  }

  const body = await c.req
    .json<Record<string, unknown>>()
    .catch(() => ({}) as Record<string, unknown>);
  const now = new Date().toISOString();

  const rawSamples = Array.isArray(body.samples) && body.samples.length > 0
    ? (body.samples.slice(-360) as Array<Record<string, unknown>>)
    : [body];

  const normalizeSample = (s: Record<string, unknown>, fallbackIso: string) => {
    const memUsed = Number(s.memUsedMb || 0);
    const memTotal = Number(s.memTotalMb || 0);
    const memPct = memTotal > 0 ? Math.round((memUsed / memTotal) * 1000) / 10 : 0;
    const rawTs = Number(s.ts || 0);
    const tsMs = rawTs > 1_000_000_000_000 ? rawTs : rawTs > 1_000_000_000 ? rawTs * 1000 : Date.parse(fallbackIso);
    const createdAt = Number.isFinite(tsMs) ? new Date(tsMs).toISOString() : fallbackIso;
    return {
      cpuPct: Number(s.cpuPct || 0),
      memUsedMb: memUsed,
      memTotalMb: memTotal,
      memPct,
      diskPct: Number(s.diskPct || 0),
      diskUsedGb: Number(s.diskUsedGb || 0),
      diskTotalGb: Number(s.diskTotalGb || 0),
      rxBps: Number(s.rxBps || 0),
      txBps: Number(s.txBps || 0),
      rxTotalBytes: Number(s.rxTotalBytes || 0),
      txTotalBytes: Number(s.txTotalBytes || 0),
      load1: Number(s.load1 || 0),
      load5: Number(s.load5 || 0),
      load15: Number(s.load15 || 0),
      uptimeSec: Number(s.uptimeSec || 0),
      reportedAt: createdAt,
      tsMs: Number.isFinite(tsMs) ? tsMs : Date.now()
    };
  };

  const normalized = rawSamples
    .map((s) => normalizeSample(s, now))
    .sort((a, b) => a.tsMs - b.tsMs);
  const latest = normalized[normalized.length - 1];
  const nextCycle = updateTrafficCycleState(
    vps.traffic_cycle_json,
    vps.traffic_reset_day,
    latest.rxTotalBytes,
    latest.txTotalBytes
  );

  await db.execute(
    `UPDATE vps_assets
     SET status = 'online', agent_status = 'online', agent_version = ?, agent_last_seen = ?, metrics_json = ?, traffic_cycle_json = ?, updated_at = ?
     WHERE id = ?`,
    [
      String(body.version || AGENT_VERSION),
      now,
      JSON.stringify({ ...latest, reportedAt: now }),
      JSON.stringify(nextCycle),
      now,
      vps.id
    ]
  );

  // Persist samples with ~15s minimum spacing using chunked multi-row INSERT
  const lastSample = await db.queryOne<{ created_at: string }>(
    `SELECT created_at FROM vps_uptime_samples WHERE vps_id = ? ORDER BY id DESC LIMIT 1`,
    [vps.id]
  );
  let lastSavedMs = lastSample ? Date.parse(lastSample.created_at) : 0;
  const toInsert: typeof normalized = [];
  for (const s of normalized) {
    if (!lastSavedMs || s.tsMs - lastSavedMs >= 14_500) {
      toInsert.push(s);
      lastSavedMs = s.tsMs;
    }
  }

  if (toInsert.length > 0) {
    const CHUNK = 25;
    for (let i = 0; i < toInsert.length; i += CHUNK) {
      const slice = toInsert.slice(i, i + CHUNK);
      const placeholders = slice.map(() => `(?, 1, ?, ?, ?, ?, ?)`).join(', ');
      const params: unknown[] = [];
      for (const s of slice) {
        params.push(vps.id, s.cpuPct, s.memPct, s.rxBps, s.txBps, s.reportedAt);
      }
      await db.execute(
        `INSERT INTO vps_uptime_samples (vps_id, online, cpu_pct, mem_pct, rx_bps, tx_bps, created_at) VALUES ${placeholders}`,
        params
      );
    }
    const cutoff = new Date(Date.now() - 30 * 86400_000).toISOString();
    await db.execute(`DELETE FROM vps_uptime_samples WHERE created_at < ?`, [cutoff]);
  }

  return c.json({ ok: true, accepted: normalized.length, stored: toInsert.length });
});

monitorRoutes.get('/summary', requireAuth, async (c) => {
  const db = c.get('db');
  const vpsRows = await db.queryAll<VpsRecord>(
    `SELECT id, name, host, node_group, region, status, agent_status, agent_version, agent_last_seen, metrics_json
     FROM vps_assets ORDER BY id ASC`
  );

  const nowMs = Date.now();
  const d1 = new Date(nowMs - 86400_000).toISOString();
  const d7 = new Date(nowMs - 7 * 86400_000).toISOString();
  const d30 = new Date(nowMs - 30 * 86400_000).toISOString();

  const samples = await db.queryAll<{ vps_id: number; online: number; created_at: string }>(
    `SELECT vps_id, online, created_at FROM vps_uptime_samples WHERE created_at >= ?`,
    [d30]
  );

  const samplesByVps = new Map<number, typeof samples>();
  for (const s of samples) {
    const arr = samplesByVps.get(s.vps_id) || [];
    arr.push(s);
    samplesByVps.set(s.vps_id, arr);
  }

  const calcSla = (list: typeof samples, sinceIso: string): number | null => {
    const sub = list.filter((x) => x.created_at >= sinceIso);
    if (!sub.length) return null;
    const up = sub.filter((x) => x.online === 1).length;
    return Math.round((up / sub.length) * 1000) / 10;
  };

  const settingsRows = await db.queryAll<{ key: string; value: string }>(
    `SELECT key, value FROM panel_settings WHERE key IN ('agent_report_url', 'agent_interval_sec', 'agent_report_interval_sec', 'monitor_mode')`
  );
  const cfg: Record<string, string> = {};
  for (const r of settingsRows) cfg[r.key] = r.value;

  const agentIntervalSec = Math.max(2, Math.min(60, Number(cfg.agent_interval_sec || 5)));
  const agentReportIntervalSec = resolveDefaultReportIntervalSec(c.get('runtime'), cfg.agent_report_interval_sec);
  const offlineTimeoutMs = computeAgentOfflineTimeoutMs(agentReportIntervalSec);

  const items = vpsRows.map((v) => {
    let metrics: Record<string, unknown> = {};
    try {
      metrics = JSON.parse(v.metrics_json || '{}');
    } catch {
      metrics = {};
    }
    const lastSeenMs = v.agent_last_seen ? Date.parse(v.agent_last_seen) : 0;
    let liveStatus = v.agent_status || 'not_installed';
    if (liveStatus !== 'not_installed') {
      liveStatus = lastSeenMs && nowMs - lastSeenMs <= offlineTimeoutMs ? 'online' : 'offline';
    }
    const list = samplesByVps.get(v.id) || [];
    return {
      id: v.id,
      name: v.name,
      host: v.host,
      node_group: v.node_group,
      region: v.region,
      status: v.status,
      agent_status: liveStatus,
      agent_version: v.agent_version,
      agent_last_seen: v.agent_last_seen,
      metrics,
      sla: {
        h24: calcSla(list, d1),
        d7: calcSla(list, d7),
        d30: calcSla(list, d30)
      }
    };
  });

  return c.json({
    items,
    agentReportUrl: cfg.agent_report_url || '',
    agentIntervalSec,
    agentReportIntervalSec,
    offlineTimeoutSec: Math.round(offlineTimeoutMs / 1000),
    monitorMode: cfg.monitor_mode || 'push'
  });
});

monitorRoutes.put('/config', requireAuth, requireRole('admin', 'operator'), async (c) => {
  const body = await c.req.json<{
    agentReportUrl?: string;
    agentIntervalSec?: number;
    agentReportIntervalSec?: number;
    monitorMode?: 'push' | 'ssh_pull';
    applyToInstalled?: boolean;
  }>();

  const db = c.get('db');
  const now = new Date().toISOString();
  const mode = body.monitorMode === 'ssh_pull' ? 'ssh_pull' : 'push';
  const interval = Math.max(2, Math.min(60, Number(body.agentIntervalSec || 5)));
  const defaultReport = c.get('runtime') === 'cloudflare-workers' ? 300 : interval;
  const reportInterval = Math.max(interval, Math.min(3600, Number(body.agentReportIntervalSec || defaultReport)));
  const url = (body.agentReportUrl || '').trim().replace(/\/$/, '');

  const pairs: Array<[string, string]> = [
    ['monitor_mode', mode],
    ['agent_interval_sec', String(interval)],
    ['agent_report_interval_sec', String(reportInterval)],
    ['agent_report_url', url]
  ];
  for (const [k, v] of pairs) {
    await db.execute(
      `INSERT INTO panel_settings (key, value, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      [k, v, now]
    );
  }

  let appliedCount = 0;
  if (body.applyToInstalled) {
    const installed = await db.queryAll<VpsRecord>(
      `SELECT * FROM vps_assets WHERE agent_status != 'not_installed'`
    );
    const ssh = c.get('ssh');
    const encKey = c.get('encryptionKey');
    const effectiveUrl = url || new URL(c.req.url).origin;

    await Promise.all(
      installed.map(async (vps) => {
        const token = vps.agent_token || randomHex(24);
        if (!vps.agent_token) {
          await db.execute(`UPDATE vps_assets SET agent_token = ? WHERE id = ?`, [token, vps.id]);
        }
        const target = await buildSshTarget(vps, encKey);
        const res = await ssh.exec(
          target,
          buildInstallAgentCommand(effectiveUrl, token, interval, reportInterval),
          30_000
        );
        if (res.success) appliedCount += 1;
      })
    );
  }

  await logAudit(c, 'monitor.config_update', mode, `collect=${interval}s, report=${reportInterval}s, applied=${appliedCount}`);
  return c.json({
    ok: true,
    appliedCount,
    agentIntervalSec: interval,
    agentReportIntervalSec: reportInterval,
    offlineTimeoutSec: Math.round(computeAgentOfflineTimeoutMs(reportInterval) / 1000)
  });
});

monitorRoutes.post('/pull-ssh', requireAuth, requireRole('admin', 'operator'), async (c) => {
  const body = await c.req
    .json<{ vpsIds?: (string | number)[] }>()
    .catch(() => ({}) as { vpsIds?: (string | number)[] });

  const db = c.get('db');
  const ssh = c.get('ssh');
  const encKey = c.get('encryptionKey');

  let targets = await db.queryAll<VpsRecord>(`SELECT * FROM vps_assets ORDER BY id ASC`);
  if (Array.isArray(body.vpsIds) && body.vpsIds.length > 0) {
    const set = new Set(body.vpsIds.map(String));
    targets = targets.filter((v) => set.has(String(v.id)));
  }

  const results = await Promise.all(
    targets.map(async (vps) => {
      const target = await buildSshTarget(vps, encKey);
      const res = await ssh.exec(target, SSH_PULL_METRICS_CMD, 15_000);
      const now = new Date().toISOString();

      if (!res.success) {
        return { vpsId: vps.id, name: vps.name, success: false, error: res.stderr || res.stdout };
      }
      const parsed = parseSshPullMetrics(res.stdout);
      if (!parsed) {
        return { vpsId: vps.id, name: vps.name, success: false, error: '无法解析采集输出' };
      }

      const memPct = parsed.memTotalMb > 0 ? Math.round((parsed.memUsedMb / parsed.memTotalMb) * 1000) / 10 : 0;
      const metrics = {
        ...parsed,
        memPct,
        source: 'ssh_pull',
        reportedAt: now
      };

      const nextCycle = updateTrafficCycleState(
        vps.traffic_cycle_json,
        vps.traffic_reset_day,
        Number(parsed.rxTotalBytes || 0),
        Number(parsed.txTotalBytes || 0)
      );

      await db.execute(
        `UPDATE vps_assets
         SET status = 'online', agent_last_seen = ?, metrics_json = ?, traffic_cycle_json = ?, last_checked_at = ?, updated_at = ?
         WHERE id = ?`,
        [now, JSON.stringify(metrics), JSON.stringify(nextCycle), now, now, vps.id]
      );

      // Record SLA & history sample (throttled ~15s)
      const lastSample = await db.queryOne<{ created_at: string }>(
        `SELECT created_at FROM vps_uptime_samples WHERE vps_id = ? ORDER BY id DESC LIMIT 1`,
        [vps.id]
      );
      const lastTs = lastSample ? Date.parse(lastSample.created_at) : 0;
      if (!lastTs || Date.now() - lastTs >= 14_500) {
        await db.execute(
          `INSERT INTO vps_uptime_samples (vps_id, online, cpu_pct, mem_pct, rx_bps, tx_bps, created_at)
           VALUES (?, 1, ?, ?, ?, ?, ?)`,
          [vps.id, parsed.cpuPct ?? 0, memPct, parsed.rxBps ?? 0, parsed.txBps ?? 0, now]
        );
      }

      return { vpsId: vps.id, name: vps.name, success: true, metrics };
    })
  );

  return c.json({ ok: true, results });
});

monitorRoutes.get('/vps/:id/history', requireAuth, async (c) => {
  const id = Number(c.req.param('id'));
  const range = (c.req.query('range') || '1h').toLowerCase();

  const rangeMap: Record<string, { durationMs: number; bucketMs: number }> = {
    '5m': { durationMs: 5 * 60_000, bucketMs: 0 },
    '1h': { durationMs: 60 * 60_000, bucketMs: 60_000 },
    '24h': { durationMs: 24 * 3600_000, bucketMs: 10 * 60_000 },
    '7d': { durationMs: 7 * 86400_000, bucketMs: 3600_000 },
    '30d': { durationMs: 30 * 86400_000, bucketMs: 4 * 3600_000 }
  };
  const cfg = rangeMap[range] || rangeMap['1h'];
  const sinceIso = new Date(Date.now() - cfg.durationMs).toISOString();

  const db = c.get('db');
  const rows = await db.queryAll<{
    online: number;
    cpu_pct: number;
    mem_pct: number;
    rx_bps: number;
    tx_bps: number;
    created_at: string;
  }>(
    `SELECT online, cpu_pct, mem_pct, rx_bps, tx_bps, created_at
     FROM vps_uptime_samples
     WHERE vps_id = ? AND created_at >= ?
     ORDER BY created_at ASC`,
    [id, sinceIso]
  );

  if (cfg.bucketMs === 0) {
    return c.json({
      range,
      points: rows.map((r) => ({
        ts: r.created_at,
        cpuPct: Number(r.cpu_pct || 0),
        memPct: Number(r.mem_pct || 0),
        rxBps: Number(r.rx_bps || 0),
        txBps: Number(r.tx_bps || 0)
      }))
    });
  }

  const buckets = new Map<
    number,
    { count: number; cpuSum: number; memSum: number; rxSum: number; txSum: number }
  >();
  for (const r of rows) {
    const ms = Date.parse(r.created_at);
    if (!ms) continue;
    const key = Math.floor(ms / cfg.bucketMs) * cfg.bucketMs;
    const b = buckets.get(key) || { count: 0, cpuSum: 0, memSum: 0, rxSum: 0, txSum: 0 };
    b.count += 1;
    b.cpuSum += Number(r.cpu_pct || 0);
    b.memSum += Number(r.mem_pct || 0);
    b.rxSum += Number(r.rx_bps || 0);
    b.txSum += Number(r.tx_bps || 0);
    buckets.set(key, b);
  }

  const points = Array.from(buckets.entries())
    .sort((a, b) => a[0] - b[0])
    .map(([tsMs, b]) => ({
      ts: new Date(tsMs).toISOString(),
      cpuPct: Math.round((b.cpuSum / b.count) * 10) / 10,
      memPct: Math.round((b.memSum / b.count) * 10) / 10,
      rxBps: Math.round(b.rxSum / b.count),
      txBps: Math.round(b.txSum / b.count)
    }));

  return c.json({ range, points });
});

monitorRoutes.post('/agent/batch', requireAuth, requireRole('admin', 'operator'), async (c) => {
  const body = await c.req.json<{
    vpsIds?: (string | number)[];
    action?: 'install' | 'restart' | 'uninstall' | 'status';
    panelUrl?: string;
    intervalSec?: number;
  }>();

  if (!Array.isArray(body.vpsIds) || !body.vpsIds.length) {
    return c.json({ error: '请至少选择一台 VPS' }, 400);
  }
  const action = body.action;
  if (!action || !['install', 'restart', 'uninstall', 'status'].includes(action)) {
    return c.json({ error: '无效的操作类型' }, 400);
  }

  const db = c.get('db');
  const ssh = c.get('ssh');
  const encKey = c.get('encryptionKey');
  const user = c.get('user')!;
  const taskId = generateUuid();
  const createdAt = new Date().toISOString();

  if (action === 'install' && body.panelUrl?.trim()) {
    await db.execute(
      `INSERT INTO panel_settings (key, value, updated_at) VALUES ('agent_report_url', ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      [body.panelUrl.trim().replace(/\/$/, ''), createdAt]
    );
  }

  const savedUrlRow = await db.queryOne<{ value: string }>(
    `SELECT value FROM panel_settings WHERE key = 'agent_report_url'`
  );
  const savedIntRow = await db.queryOne<{ value: string }>(
    `SELECT value FROM panel_settings WHERE key = 'agent_interval_sec'`
  );
  const savedRepRow = await db.queryOne<{ value: string }>(
    `SELECT value FROM panel_settings WHERE key = 'agent_report_interval_sec'`
  );
  const originFallback = new URL(c.req.url).origin;
  const panelUrl = (body.panelUrl?.trim() || savedUrlRow?.value || originFallback).replace(/\/$/, '');
  const intervalSec = Number(body.intervalSec || savedIntRow?.value || 5);
  const reportIntervalSec = resolveDefaultReportIntervalSec(c.get('runtime'), savedRepRow?.value);

  await db.execute(
    `INSERT INTO software_tasks (id, software, action, target_vps_ids_json, status, results_json, created_by, created_at)
     VALUES (?, 'agent', ?, ?, 'running', '[]', ?, ?)`,
    [taskId, action, JSON.stringify(body.vpsIds), user.username, createdAt]
  );

  const results = await Promise.all(
    body.vpsIds.map(async (vpsId) => {
      const vps = await db.queryOne<VpsRecord>(`SELECT * FROM vps_assets WHERE id = ?`, [vpsId]);
      if (!vps) {
        return { vpsId, name: '未知', success: false, output: 'VPS 记录不存在', durationMs: 0 };
      }

      let agentToken = vps.agent_token;
      if (action === 'install' && !agentToken) {
        agentToken = randomHex(24);
        await db.execute(`UPDATE vps_assets SET agent_token = ? WHERE id = ?`, [agentToken, vps.id]);
      }

      let cmd = '';
      if (action === 'install') {
        cmd = buildInstallAgentCommand(panelUrl, agentToken, intervalSec, reportIntervalSec);
      } else if (action === 'restart') {
        cmd = `sh -c 'if command -v systemctl >/dev/null 2>&1; then systemctl restart nebula-agent && systemctl is-active nebula-agent; elif command -v rc-service >/dev/null 2>&1; then rc-service nebula-agent restart && rc-service nebula-agent status; fi'`;
      } else if (action === 'uninstall') {
        cmd = buildUninstallAgentCommand();
      } else {
        cmd = buildAgentStatusCommand();
      }

      const target = await buildSshTarget(vps, encKey);
      const res = await ssh.exec(target, cmd, 30_000);
      const now = new Date().toISOString();

      if (res.success) {
        if (action === 'install' || action === 'restart') {
          await db.execute(
            `UPDATE vps_assets SET agent_status = 'online', agent_version = ?, updated_at = ? WHERE id = ?`,
            [AGENT_VERSION, now, vps.id]
          );
        } else if (action === 'uninstall') {
          await db.execute(
            `UPDATE vps_assets SET agent_status = 'not_installed', agent_version = '', metrics_json = '{}', updated_at = ? WHERE id = ?`,
            [now, vps.id]
          );
        }
      }

      return {
        vpsId: vps.id,
        name: vps.name,
        host: vps.host,
        success: res.success,
        code: res.code,
        output: [res.stdout, res.stderr].filter(Boolean).join('\n').trim(),
        durationMs: res.durationMs
      };
    })
  );

  const successCount = results.filter((r) => r.success).length;
  const finalStatus =
    successCount === results.length ? 'completed' : successCount === 0 ? 'failed' : 'partial';

  await db.execute(
    `UPDATE software_tasks SET status = ?, results_json = ?, finished_at = ? WHERE id = ?`,
    [finalStatus, JSON.stringify(results), new Date().toISOString(), taskId]
  );

  await logAudit(c, `software.agent.${action}`, `${body.vpsIds.length} 台 VPS`, `status=${finalStatus}`);
  return c.json({ taskId, status: finalStatus, results });
});
