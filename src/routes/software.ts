import { Hono, type Context } from 'hono';
import type { AppEnv, VpsRecord } from '../types/index.js';
import { generateUuid } from '../utils/crypto.js';
import { logAudit, requireAuth, requireRole } from '../middleware/auth.js';
import { buildSshTarget } from './vps.js';
import {
  buildNexttraceActionCommand,
  buildXrayActionCommand,
  parseSysInfoOutput
} from '../services/ssh-scripts.js';
import { stripAnsi } from '../services/nexttrace.js';

export const softwareRoutes = new Hono<AppEnv>();

softwareRoutes.use('*', requireAuth);

const releaseCache = new Map<string, { ts: number; versions: string[] }>();

const FALLBACK_RELEASES: Record<string, string[]> = {
  xray: ['v25.1.30', 'v24.12.31', 'v24.11.30', 'v1.8.24', 'v1.8.23'],
  nexttrace: ['v1.7.6', 'v1.7.5', 'v1.7.4', 'v1.3.9', 'v1.3.8']
};

softwareRoutes.get('/:software/releases', async (c) => {
  const sw = c.req.param('software');
  if (sw !== 'xray' && sw !== 'nexttrace') {
    return c.json({ error: '不支持的软件类型' }, 400);
  }

  const cached = releaseCache.get(sw);
  if (cached && Date.now() - cached.ts < 600_000) {
    return c.json({ items: cached.versions, cached: true });
  }

  const repo = sw === 'xray' ? 'XTLS/Xray-core' : 'nxtrace/NTrace-core';
  try {
    const res = await fetch(`https://api.github.com/repos/${repo}/releases?per_page=15`, {
      headers: { 'User-Agent': 'Blessing-Panel' },
      signal: AbortSignal.timeout(6000)
    });
    if (res.ok) {
      const data = (await res.json()) as Array<{ tag_name?: string }>;
      const versions = data.map((r) => r.tag_name || '').filter(Boolean);
      if (versions.length > 0) {
        releaseCache.set(sw, { ts: Date.now(), versions });
        return c.json({ items: versions });
      }
    }
  } catch {
    // fallback below
  }

  return c.json({ items: FALLBACK_RELEASES[sw] || [], fallback: true });
});

softwareRoutes.get('/tasks', async (c) => {
  const db = c.get('db');
  const rows = await db.queryAll(`SELECT * FROM software_tasks ORDER BY created_at DESC LIMIT 50`);
  return c.json({ items: rows });
});

async function handleBatchSoftware(
  c: Context<AppEnv>,
  defaultSoftware?: 'xray' | 'nexttrace'
) {
  const body = await c.req.json<{
    software?: 'xray' | 'nexttrace';
    vpsIds?: (string | number)[];
    action?: 'install' | 'update' | 'uninstall' | 'restart' | 'status' | 'switch_version';
    version?: string;
  }>();

  const software = body.software || defaultSoftware || 'xray';
  if (software !== 'xray' && software !== 'nexttrace') {
    return c.json({ error: '不支持的软件类型' }, 400);
  }

  const vpsIds = body.vpsIds;
  if (!Array.isArray(vpsIds) || vpsIds.length === 0) {
    return c.json({ error: '请至少选择一台 VPS' }, 400);
  }

  const allowed = ['install', 'update', 'uninstall', 'restart', 'status', 'switch_version'];
  const action = body.action;
  if (!action || !allowed.includes(action)) {
    return c.json({ error: '无效的操作类型' }, 400);
  }
  if (action === 'switch_version' && !body.version?.trim()) {
    return c.json({ error: '请选择或输入目标版本号' }, 400);
  }

  const cmd =
    software === 'xray'
      ? buildXrayActionCommand(action, body.version)
      : buildNexttraceActionCommand(action, body.version);

  const db = c.get('db');
  const ssh = c.get('ssh');
  const encKey = c.get('encryptionKey');
  const user = c.get('user')!;
  const taskId = generateUuid();
  const createdAt = new Date().toISOString();
  const actionLabel = action === 'switch_version' ? `switch:${body.version}` : action;

  await db.execute(
    `INSERT INTO software_tasks (id, software, action, target_vps_ids_json, status, results_json, created_by, created_at)
     VALUES (?, ?, ?, ?, 'running', '[]', ?, ?)`,
    [taskId, software, actionLabel, JSON.stringify(vpsIds), user.username, createdAt]
  );

  const results = await Promise.all(
    vpsIds.map(async (vpsId) => {
      const vps = await db.queryOne<VpsRecord>(`SELECT * FROM vps_assets WHERE id = ?`, [vpsId]);
      if (!vps) {
        return { vpsId, name: '未知', success: false, output: 'VPS 记录不存在', durationMs: 0 };
      }

      const target = await buildSshTarget(vps, encKey);
      const res = await ssh.exec(target, cmd, 120_000);
      const now = new Date().toISOString();
      const cleanOut = stripAnsi([res.stdout, res.stderr].filter(Boolean).join('\n')).trim();

      if (res.success) {
        if (software === 'xray') {
          if (action === 'install' || action === 'update' || action === 'restart' || action === 'switch_version') {
            const verMatch = cleanOut.match(/Xray\s+([0-9.]+)/i);
            await db.execute(
              `UPDATE vps_assets SET status = 'online', xray_status = 'running', xray_version = COALESCE(NULLIF(?, ''), xray_version), last_checked_at = ?, updated_at = ? WHERE id = ?`,
              [verMatch?.[1] || '', now, now, vps.id]
            );
          } else if (action === 'uninstall') {
            await db.execute(
              `UPDATE vps_assets SET status = 'online', xray_status = 'not_installed', xray_version = '', last_checked_at = ?, updated_at = ? WHERE id = ?`,
              [now, now, vps.id]
            );
          } else if (action === 'status') {
            const parsed = parseSysInfoOutput(res.stdout);
            await db.execute(
              `UPDATE vps_assets SET status = 'online', os_info = ?, xray_status = ?, xray_version = ?, sys_info_json = ?, last_checked_at = ?, updated_at = ? WHERE id = ?`,
              [parsed.os_info, parsed.xray_status, parsed.xray_version, JSON.stringify(parsed.sys_info), now, now, vps.id]
            );
          }
        } else if (software === 'nexttrace') {
          let sysInfo: Record<string, unknown> = {};
          try {
            sysInfo = JSON.parse(vps.sys_info_json || '{}');
          } catch {
            sysInfo = {};
          }
          if (action === 'uninstall') {
            sysInfo.NEXTTRACE_VER = '';
          } else {
            const m = cleanOut.match(/NextTrace\s+(v?[0-9.]+)/i);
            if (m?.[1]) sysInfo.NEXTTRACE_VER = m[1];
          }
          await db.execute(
            `UPDATE vps_assets SET status = 'online', sys_info_json = ?, last_checked_at = ?, updated_at = ? WHERE id = ?`,
            [JSON.stringify(sysInfo), now, now, vps.id]
          );
        }
      }

      return {
        vpsId: vps.id,
        name: vps.name,
        host: vps.host,
        success: res.success,
        code: res.code,
        output: cleanOut,
        durationMs: res.durationMs
      };
    })
  );

  const successCount = results.filter((r) => r.success).length;
  const finalStatus =
    successCount === results.length ? 'completed' : successCount === 0 ? 'failed' : 'partial';
  const finishedAt = new Date().toISOString();

  await db.execute(
    `UPDATE software_tasks SET status = ?, results_json = ?, finished_at = ? WHERE id = ?`,
    [finalStatus, JSON.stringify(results), finishedAt, taskId]
  );

  await logAudit(c, `software.${software}.${actionLabel}`, `${vpsIds.length} 台 VPS`, `status=${finalStatus}`);

  return c.json({
    taskId,
    status: finalStatus,
    results
  });
}

softwareRoutes.post('/batch', requireRole('admin', 'operator'), (c) => handleBatchSoftware(c));
softwareRoutes.post('/xray/batch', requireRole('admin', 'operator'), (c) => handleBatchSoftware(c, 'xray'));
