import { Hono } from 'hono';
import type { AppEnv, VpsRecord } from '../types/index.js';
import { generateUuid, randomHex } from '../utils/crypto.js';
import { logAudit, requireAuth, requireRole } from '../middleware/auth.js';
import { buildSshTarget } from './vps.js';
import {
  buildDeployXrayConfigCommand,
  buildGenerateRealityKeyCommand,
  QUERY_XRAY_STATS_CMD
} from '../services/ssh-scripts.js';
import {
  buildShareUri,
  buildXrayInbound,
  buildXrayServerConfig
} from '../utils/xray-templates.js';

export const nodeRoutes = new Hono<AppEnv>();

nodeRoutes.use('*', requireAuth);

interface TemplateRow {
  id: string;
  name: string;
  protocol: 'vless' | 'vmess' | 'trojan';
  transport: 'tcp' | 'ws' | 'grpc';
  security: 'reality' | 'tls' | 'none';
  default_port: number;
  template_json: string;
  description: string;
  is_builtin: number;
  created_at: string;
}

nodeRoutes.get('/templates', async (c) => {
  const db = c.get('db');
  const rows = await db.queryAll<TemplateRow>(`SELECT * FROM node_templates ORDER BY is_builtin DESC, created_at DESC`);
  return c.json({ items: rows });
});

nodeRoutes.post('/templates', requireRole('admin', 'operator'), async (c) => {
  const body = await c.req.json<{
    name?: string;
    protocol?: 'vless' | 'vmess' | 'trojan';
    transport?: 'tcp' | 'ws' | 'grpc';
    security?: 'reality' | 'tls' | 'none';
    default_port?: number;
    template_json?: Record<string, unknown>;
    description?: string;
  }>();

  if (!body.name || !body.protocol) {
    return c.json({ error: '模板名称和协议不能为空' }, 400);
  }

  const id = generateUuid();
  const db = c.get('db');
  await db.execute(
    `INSERT INTO node_templates (id, name, protocol, transport, security, default_port, template_json, description, is_builtin, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?)`,
    [
      id,
      body.name.trim(),
      body.protocol,
      body.transport || 'tcp',
      body.security || 'none',
      Number(body.default_port || 443),
      JSON.stringify(body.template_json || {}),
      body.description || '',
      new Date().toISOString()
    ]
  );

  await logAudit(c, 'node_template.create', body.name);
  return c.json({ ok: true, id }, 201);
});

nodeRoutes.delete('/templates/:id', requireRole('admin', 'operator'), async (c) => {
  const id = c.req.param('id');
  const db = c.get('db');
  const tpl = await db.queryOne<TemplateRow>(`SELECT is_builtin FROM node_templates WHERE id = ?`, [id]);
  if (!tpl) return c.json({ error: '模板不存在' }, 404);
  if (tpl.is_builtin === 1) return c.json({ error: '内置模板不可删除' }, 400);

  await db.execute(`DELETE FROM node_templates WHERE id = ?`, [id]);
  return c.json({ ok: true });
});

nodeRoutes.post('/sync-stats', requireRole('admin', 'operator'), async (c) => {
  const db = c.get('db');
  const ssh = c.get('ssh');
  const encKey = c.get('encryptionKey');

  const nodes = await db.queryAll<{ id: string; vps_id: number; name: string; port: number }>(
    `SELECT id, vps_id, name, port FROM deployed_nodes`
  );
  if (!nodes.length) {
    return c.json({ ok: true, results: [] });
  }

  const byVps = new Map<number, typeof nodes>();
  for (const n of nodes) {
    const arr = byVps.get(n.vps_id) || [];
    arr.push(n);
    byVps.set(n.vps_id, arr);
  }

  const results = await Promise.all(
    Array.from(byVps.entries()).map(async ([vpsId, vpsNodes]) => {
      const vps = await db.queryOne<VpsRecord>(`SELECT * FROM vps_assets WHERE id = ?`, [vpsId]);
      if (!vps) return { vpsId, name: '未知', success: false, message: 'VPS 不存在' };

      const target = await buildSshTarget(vps, encKey);
      const res = await ssh.exec(target, QUERY_XRAY_STATS_CMD, 20_000);
      if (!res.success) {
        return {
          vpsId,
          name: vps.name,
          success: false,
          message: '未检测到 Xray Stats API (请编辑节点并勾选同步下发 Xray 配置以开启流量统计)'
        };
      }

      let statList: Array<{ name?: string; value?: number | string }> = [];
      try {
        const parsed = JSON.parse(res.stdout.trim()) as { stat?: Array<{ name?: string; value?: number | string }> };
        statList = parsed.stat || [];
      } catch {
        return {
          vpsId,
          name: vps.name,
          success: false,
          message: `解析流量统计失败: ${res.stdout.slice(0, 120)}`
        };
      }

      const now = new Date().toISOString();
      for (const node of vpsNodes) {
        const tagPrefix = `inbound>>>inbound-${node.port}>>>traffic>>>`;
        let up = 0;
        let down = 0;
        for (const s of statList) {
          if (s.name === `${tagPrefix}uplink`) up += Number(s.value || 0);
          if (s.name === `${tagPrefix}downlink`) down += Number(s.value || 0);
        }
        await db.execute(
          `UPDATE deployed_nodes
           SET uplink_bytes = uplink_bytes + ?, downlink_bytes = downlink_bytes + ?, stats_updated_at = ?
           WHERE id = ?`,
          [up, down, now, node.id]
        );
      }

      return { vpsId, name: vps.name, success: true, message: `已同步 ${vpsNodes.length} 个节点流量` };
    })
  );

  return c.json({ ok: true, results });
});

nodeRoutes.get('/', async (c) => {
  const db = c.get('db');
  const rows = await db.queryAll(
    `SELECT dn.*, va.name as vps_name, va.region as vps_region
     FROM deployed_nodes dn
     LEFT JOIN vps_assets va ON dn.vps_id = va.id
     ORDER BY dn.deployed_at DESC`
  );
  return c.json({ items: rows });
});

nodeRoutes.put('/:id', requireRole('admin', 'operator'), async (c) => {
  const id = c.req.param('id');
  const db = c.get('db');
  const existing = await db.queryOne<{
    id: string;
    vps_id: number;
    template_id: string | null;
    name: string;
    protocol: 'vless' | 'vmess' | 'trojan';
    host: string;
    port: number;
    credential: string;
    node_params_json: string;
    share_uri: string;
    enabled: number;
  }>(`SELECT * FROM deployed_nodes WHERE id = ?`, [id]);

  if (!existing) return c.json({ error: '节点不存在' }, 404);

  const body = await c.req.json<{
    name?: string;
    protocol?: 'vless' | 'vmess' | 'trojan';
    host?: string;
    port?: number;
    credential?: string;
    enabled?: boolean | number;
    params?: Record<string, unknown>;
    syncToVps?: boolean;
  }>();

  let oldParams: Record<string, unknown> = {};
  try {
    oldParams = JSON.parse(existing.node_params_json || '{}');
  } catch {
    oldParams = {};
  }

  const nextParams: Record<string, unknown> = {
    ...oldParams,
    ...(body.params || {})
  };
  const protocol = (body.protocol || existing.protocol) as 'vless' | 'vmess' | 'trojan';
  const transport = (nextParams.transport || 'tcp') as 'tcp' | 'ws' | 'grpc';
  const security = (nextParams.security || 'none') as 'reality' | 'tls' | 'none';
  const nextName = (body.name ?? existing.name).trim();
  const nextHost = (body.host ?? existing.host).trim();
  const nextPort = Number(body.port ?? existing.port);
  const nextCred = (body.credential ?? existing.credential).trim();
  const nextEnabled =
    body.enabled !== undefined ? (body.enabled === true || body.enabled === 1 ? 1 : 0) : existing.enabled;

  const buildInput = {
    name: nextName,
    host: nextHost,
    port: nextPort,
    protocol,
    transport,
    security,
    credential: nextCred,
    params: nextParams
  };

  let deployedMessage = '已更新面板节点记录';
  if (body.syncToVps) {
    const vps = await db.queryOne<VpsRecord>(`SELECT * FROM vps_assets WHERE id = ?`, [existing.vps_id]);
    if (!vps) return c.json({ error: '关联的 VPS 不存在，无法下发' }, 404);
    const target = await buildSshTarget(vps, c.get('encryptionKey'));
    const inbound = buildXrayInbound(buildInput);
    const serverConfig = buildXrayServerConfig([inbound]);
    const deployRes = await c.get('ssh').exec(target, buildDeployXrayConfigCommand(serverConfig), 30_000);
    if (!deployRes.success) {
      return c.json({ error: `下发到 VPS 失败: ${deployRes.stderr || deployRes.stdout}` }, 500);
    }
    deployedMessage = '已更新配置并同步重启 VPS 上的 Xray';
  }

  const shareUri = buildShareUri(buildInput);
  await db.execute(
    `UPDATE deployed_nodes
     SET name = ?, protocol = ?, host = ?, port = ?, credential = ?, node_params_json = ?, share_uri = ?, enabled = ?
     WHERE id = ?`,
    [nextName, protocol, nextHost, nextPort, nextCred, JSON.stringify(nextParams), shareUri, nextEnabled, id]
  );

  await logAudit(c, 'node.update', nextName, `syncToVps=${Boolean(body.syncToVps)}`);
  const updated = await db.queryOne(`SELECT * FROM deployed_nodes WHERE id = ?`, [id]);
  return c.json({ ok: true, message: deployedMessage, item: updated });
});

nodeRoutes.delete('/:id', requireRole('admin', 'operator'), async (c) => {
  const id = c.req.param('id');
  const db = c.get('db');
  await db.execute(`DELETE FROM deployed_nodes WHERE id = ?`, [id]);
  await logAudit(c, 'node.delete', id);
  return c.json({ ok: true });
});

nodeRoutes.post('/deploy-batch', requireRole('admin', 'operator'), async (c) => {
  const body = await c.req.json<{
    vpsIds?: string[];
    templateId?: string;
    port?: number;
    nodeNamePrefix?: string;
    overrides?: Record<string, unknown>;
  }>();

  if (!Array.isArray(body.vpsIds) || body.vpsIds.length === 0 || !body.templateId) {
    return c.json({ error: '请选择目标 VPS 和节点模板' }, 400);
  }

  const db = c.get('db');
  const ssh = c.get('ssh');
  const encKey = c.get('encryptionKey');

  const tpl = await db.queryOne<TemplateRow>(`SELECT * FROM node_templates WHERE id = ?`, [
    body.templateId
  ]);
  if (!tpl) return c.json({ error: '节点模板不存在' }, 404);

  let baseParams: Record<string, unknown> = {};
  try {
    baseParams = JSON.parse(tpl.template_json || '{}');
  } catch {
    baseParams = {};
  }

  const port = Number(body.port || tpl.default_port || 443);

  const results = await Promise.all(
    body.vpsIds.map(async (vpsId) => {
      const vps = await db.queryOne<VpsRecord>(`SELECT * FROM vps_assets WHERE id = ?`, [vpsId]);
      if (!vps) {
        return { vpsId, name: '未知', success: false, message: 'VPS 不存在' };
      }

      const target = await buildSshTarget(vps, encKey);
      const params: Record<string, unknown> = {
        ...baseParams,
        ...(body.overrides || {}),
        transport: tpl.transport,
        security: tpl.security
      };

      // Auto-generate Reality keypair on the target VPS if needed
      if (tpl.security === 'reality' && (!params.privateKey || !params.publicKey)) {
        const keyRes = await ssh.exec(target, buildGenerateRealityKeyCommand(), 20_000);
        if (!keyRes.success) {
          return {
            vpsId: vps.id,
            name: vps.name,
            success: false,
            message: `生成 Reality 密钥失败 (请确认已安装 Xray): ${keyRes.stderr || keyRes.stdout}`
          };
        }
        const privMatch = keyRes.stdout.match(/(?:Private\s*key|PrivateKey)\s*:\s*(\S+)/i);
        const pubMatch = keyRes.stdout.match(
          /(?:Password\s*\(PublicKey\)|Public\s*key|PublicKey)\s*:\s*(\S+)/i
        );
        if (!privMatch || !pubMatch) {
          return {
            vpsId: vps.id,
            name: vps.name,
            success: false,
            message: `无法解析 xray x25519 输出: ${keyRes.stdout}`
          };
        }
        params.privateKey = privMatch[1];
        params.publicKey = pubMatch[1];
        if (!params.shortId) params.shortId = randomHex(8);
      }

      const credential = tpl.protocol === 'trojan' ? randomHex(12) : generateUuid();
      const nodeName = `${body.nodeNamePrefix ? body.nodeNamePrefix + '-' : ''}${vps.name}`;

      const buildInput = {
        name: nodeName,
        host: vps.host,
        port,
        protocol: tpl.protocol,
        transport: tpl.transport,
        security: tpl.security,
        credential,
        params
      };

      const inbound = buildXrayInbound(buildInput);
      const serverConfig = buildXrayServerConfig([inbound]);
      const deployRes = await ssh.exec(target, buildDeployXrayConfigCommand(serverConfig), 30_000);

      if (!deployRes.success) {
        return {
          vpsId: vps.id,
          name: vps.name,
          success: false,
          message: deployRes.stderr || deployRes.stdout
        };
      }

      const shareUri = buildShareUri(buildInput);
      const nodeId = generateUuid();
      const now = new Date().toISOString();

      await db.execute(
        `INSERT INTO deployed_nodes (id, vps_id, template_id, name, protocol, host, port, credential, node_params_json, share_uri, enabled, deployed_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)`,
        [
          nodeId,
          vps.id,
          tpl.id,
          nodeName,
          tpl.protocol,
          vps.host,
          port,
          credential,
          JSON.stringify(params),
          shareUri,
          now
        ]
      );

      await db.execute(
        `UPDATE vps_assets SET status = 'online', xray_status = 'running', updated_at = ? WHERE id = ?`,
        [now, vps.id]
      );

      return {
        vpsId: vps.id,
        name: vps.name,
        nodeId,
        success: true,
        shareUri,
        message: '部署成功并已重启 Xray'
      };
    })
  );

  await logAudit(c, 'node.deploy_batch', tpl.name, `targets=${body.vpsIds.length}`);
  return c.json({ results });
});
