import { Hono } from 'hono';
import type { AppEnv, VpsRecord } from '../types/index.js';
import { logAudit, requireAuth, requireRole } from '../middleware/auth.js';
import { mergeDualStackJson } from '../utils/dual-stack.js';
import { buildSshTarget } from './vps.js';
import {
  buildIpRiskCommand,
  buildMediaCheckCommand,
  IP_RISK_SCRIPTS,
  MEDIA_SCRIPTS,
  parseIpRiskOutput,
  parseMediaCheckOutput
} from '../services/checkers.js';

export const vpsCheckRoutes = new Hono<AppEnv>();

vpsCheckRoutes.use('*', requireAuth);

vpsCheckRoutes.get('/scripts', (c) => {
  return c.json({
    media: MEDIA_SCRIPTS,
    ipRisk: IP_RISK_SCRIPTS
  });
});

vpsCheckRoutes.post('/vps/:id/media', requireRole('admin', 'operator'), async (c) => {
  const id = c.req.param('id');
  const body = await c.req
    .json<{ scriptId?: string; ipVersion?: 'ipv4' | 'ipv6' }>()
    .catch(() => ({} as { scriptId?: string; ipVersion?: 'ipv4' | 'ipv6' }));
  const scriptId = body.scriptId || 'lmc999';
  const ipVersion = body.ipVersion === 'ipv6' ? 'ipv6' : 'ipv4';

  const db = c.get('db');
  const vps = await db.queryOne<VpsRecord>(`SELECT * FROM vps_assets WHERE id = ?`, [id]);
  if (!vps) return c.json({ error: 'VPS 不存在' }, 404);

  const target = await buildSshTarget(vps, c.get('encryptionKey'));
  const ssh = c.get('ssh');
  const enc = new TextEncoder();
  const cmd = buildMediaCheckCommand(scriptId, ipVersion);

  const stream = new ReadableStream({
    async start(controller) {
      const send = (ev: Record<string, unknown>) =>
        controller.enqueue(enc.encode(JSON.stringify(ev) + '\n'));

      try {
        send({
          type: 'log',
          message: `正在 ${vps.name} (${vps.host}) 上运行流媒体解锁检测 (${scriptId} · ${ipVersion.toUpperCase()})...`
        });
        const res = await ssh.exec(target, cmd, 120_000);
        const rawOut = [res.stdout, res.stderr].filter(Boolean).join('\n');
        const report = parseMediaCheckOutput(rawOut, scriptId, ipVersion);

        const mergedMediaJson = mergeDualStackJson(
          vps.media_result_json,
          ipVersion,
          report,
          (o) => Array.isArray(o.items)
        );

        await db.execute(
          `UPDATE vps_assets SET media_status = 'tested', media_result_json = ?, updated_at = ? WHERE id = ?`,
          [mergedMediaJson, report.testedAt, vps.id]
        );

        const summary = report.items.map((i) => `${i.platform}:${i.status}`).join(' ');
        await logAudit(c, 'vps.media_check', vps.name, `${scriptId} (${ipVersion}): ${summary}`);
        send({ type: 'done', report });
      } catch (err) {
        send({ type: 'error', message: err instanceof Error ? err.message : String(err) });
      } finally {
        controller.close();
      }
    }
  });

  return new Response(stream, {
    status: 200,
    headers: { 'Content-Type': 'application/x-ndjson; charset=utf-8', 'Cache-Control': 'no-cache' }
  });
});

vpsCheckRoutes.post('/vps/:id/ip-risk', requireRole('admin', 'operator'), async (c) => {
  const id = c.req.param('id');
  const body = await c.req
    .json<{ scriptId?: string; ipVersion?: 'ipv4' | 'ipv6' }>()
    .catch(() => ({} as { scriptId?: string; ipVersion?: 'ipv4' | 'ipv6' }));
  const scriptId = body.scriptId || 'ipquality';
  const ipVersion = body.ipVersion === 'ipv6' ? 'ipv6' : 'ipv4';

  const db = c.get('db');
  const vps = await db.queryOne<VpsRecord>(`SELECT * FROM vps_assets WHERE id = ?`, [id]);
  if (!vps) return c.json({ error: 'VPS 不存在' }, 404);

  const target = await buildSshTarget(vps, c.get('encryptionKey'));
  const ssh = c.get('ssh');
  const enc = new TextEncoder();
  const cmd = buildIpRiskCommand(scriptId, ipVersion);

  const stream = new ReadableStream({
    async start(controller) {
      const send = (ev: Record<string, unknown>) =>
        controller.enqueue(enc.encode(JSON.stringify(ev) + '\n'));

      try {
        send({
          type: 'log',
          message: `正在 ${vps.name} (${vps.host}) 上运行 IP 纯净度 / 风险评分检测 (${scriptId} · ${ipVersion.toUpperCase()})...`
        });
        const res = await ssh.exec(target, cmd, 100_000);
        const rawOut = [res.stdout, res.stderr].filter(Boolean).join('\n');
        const report = parseIpRiskOutput(rawOut, scriptId, ipVersion);

        const mergedRiskJson = mergeDualStackJson(
          vps.ip_risk_result_json,
          ipVersion,
          report,
          (o) => Boolean(o.testedAt)
        );

        await db.execute(
          `UPDATE vps_assets SET ip_risk_status = 'tested', ip_risk_result_json = ?, updated_at = ? WHERE id = ?`,
          [mergedRiskJson, report.testedAt, vps.id]
        );

        await logAudit(c, 'vps.ip_risk_check', vps.name, `${scriptId} (${ipVersion}): score=${report.score}, level=${report.riskLevel}`);
        send({ type: 'done', report });
      } catch (err) {
        send({ type: 'error', message: err instanceof Error ? err.message : String(err) });
      } finally {
        controller.close();
      }
    }
  });

  return new Response(stream, {
    status: 200,
    headers: { 'Content-Type': 'application/x-ndjson; charset=utf-8', 'Cache-Control': 'no-cache' }
  });
});
