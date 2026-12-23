import { Hono } from 'hono';
import type { AppEnv } from '../types/index.js';
import { generateUuid, randomHex } from '../utils/crypto.js';
import { logAudit, requireAuth, requireRole } from '../middleware/auth.js';
import { DeployedNodeRow, formatSubscription } from '../utils/subscription.js';

export const subscriptionApiRoutes = new Hono<AppEnv>();
export const publicSubRoutes = new Hono<AppEnv>();

subscriptionApiRoutes.use('*', requireAuth);

interface SubRow {
  id: string;
  name: string;
  token: string;
  user_id: string;
  node_ids_json: string;
  default_format: string;
  enabled: number;
  expires_at: string;
  access_count: number;
  last_accessed_at: string | null;
  created_at: string;
}

subscriptionApiRoutes.get('/', async (c) => {
  const db = c.get('db');
  const rows = await db.queryAll<SubRow>(`SELECT * FROM subscriptions ORDER BY created_at DESC`);
  return c.json({ items: rows });
});

subscriptionApiRoutes.post('/', requireRole('admin', 'operator'), async (c) => {
  const body = await c.req.json<{
    name?: string;
    nodeIds?: string[];
    defaultFormat?: 'base64' | 'clash' | 'singbox';
    expiresAt?: string;
  }>();

  if (!body.name) {
    return c.json({ error: '订阅名称不能为空' }, 400);
  }

  const db = c.get('db');
  const id = generateUuid();
  const token = randomHex(18);
  const user = c.get('user')!;

  await db.execute(
    `INSERT INTO subscriptions (id, name, token, user_id, node_ids_json, default_format, enabled, expires_at, created_at)
     VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)`,
    [
      id,
      body.name.trim(),
      token,
      user.id,
      JSON.stringify(Array.isArray(body.nodeIds) ? body.nodeIds : []),
      body.defaultFormat || 'base64',
      body.expiresAt || '',
      new Date().toISOString()
    ]
  );

  await logAudit(c, 'subscription.create', body.name);
  const created = await db.queryOne<SubRow>(`SELECT * FROM subscriptions WHERE id = ?`, [id]);
  return c.json({ item: created }, 201);
});

subscriptionApiRoutes.post('/:id/reset-token', requireRole('admin', 'operator'), async (c) => {
  const id = c.req.param('id');
  const newToken = randomHex(18);
  const db = c.get('db');
  await db.execute(`UPDATE subscriptions SET token = ? WHERE id = ?`, [newToken, id]);
  await logAudit(c, 'subscription.reset_token', id);
  return c.json({ ok: true, token: newToken });
});

subscriptionApiRoutes.patch('/:id', requireRole('admin', 'operator'), async (c) => {
  const id = c.req.param('id');
  const body = await c.req.json<{ enabled?: boolean; defaultFormat?: string; nodeIds?: string[] }>();
  const db = c.get('db');
  const sub = await db.queryOne<SubRow>(`SELECT * FROM subscriptions WHERE id = ?`, [id]);
  if (!sub) return c.json({ error: '订阅不存在' }, 404);

  await db.execute(
    `UPDATE subscriptions SET enabled = ?, default_format = ?, node_ids_json = ? WHERE id = ?`,
    [
      body.enabled !== undefined ? (body.enabled ? 1 : 0) : sub.enabled,
      body.defaultFormat ?? sub.default_format,
      body.nodeIds !== undefined ? JSON.stringify(body.nodeIds) : sub.node_ids_json,
      id
    ]
  );
  return c.json({ ok: true });
});

subscriptionApiRoutes.delete('/:id', requireRole('admin', 'operator'), async (c) => {
  const id = c.req.param('id');
  const db = c.get('db');
  await db.execute(`DELETE FROM subscriptions WHERE id = ?`, [id]);
  await logAudit(c, 'subscription.delete', id);
  return c.json({ ok: true });
});

// Public subscription endpoint: /sub/:token?format=base64|clash|singbox
publicSubRoutes.get('/:token', async (c) => {
  const token = c.req.param('token');
  const db = c.get('db');

  const sub = await db.queryOne<SubRow>(`SELECT * FROM subscriptions WHERE token = ?`, [token]);
  if (!sub || sub.enabled !== 1) {
    return c.text('Subscription not found or disabled', 404);
  }
  if (sub.expires_at && new Date(sub.expires_at).getTime() < Date.now()) {
    return c.text('Subscription expired', 403);
  }

  await db.execute(
    `UPDATE subscriptions SET access_count = access_count + 1, last_accessed_at = ? WHERE id = ?`,
    [new Date().toISOString(), sub.id]
  );

  let selectedIds: string[] = [];
  try {
    selectedIds = JSON.parse(sub.node_ids_json || '[]');
  } catch {
    selectedIds = [];
  }

  let nodes = await db.queryAll<DeployedNodeRow>(
    `SELECT * FROM deployed_nodes WHERE enabled = 1 ORDER BY deployed_at DESC`
  );
  if (selectedIds.length > 0) {
    const idSet = new Set(selectedIds);
    nodes = nodes.filter((n) => idSet.has(n.id));
  }

  const format = c.req.query('format') || sub.default_format || 'base64';
  const { contentType, body } = formatSubscription(nodes, format);

  return new Response(body, {
    status: 200,
    headers: {
      'Content-Type': contentType,
      'Profile-Update-Interval': '12',
      'Cache-Control': 'no-store'
    }
  });
});
