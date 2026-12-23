import { Hono } from 'hono';
import type { AppEnv, UserRecord } from '../types/index.js';
import { generateUuid, hashPassword, signJwt, verifyPassword } from '../utils/crypto.js';
import { logAudit, requireAuth } from '../middleware/auth.js';

export const authRoutes = new Hono<AppEnv>();

authRoutes.post('/login', async (c) => {
  const { username, password } = await c.req.json<{ username?: string; password?: string }>();
  if (!username || !password) {
    return c.json({ error: '请输入用户名和密码' }, 400);
  }

  const db = c.get('db');
  const user = await db.queryOne<UserRecord>(`SELECT * FROM users WHERE username = ?`, [username.trim()]);
  if (!user || !(await verifyPassword(password, user.password_hash))) {
    return c.json({ error: '用户名或密码错误' }, 401);
  }
  if (user.enabled !== 1) {
    return c.json({ error: '该账号已被禁用' }, 403);
  }

  const ttlRow = await db.queryOne<{ value: string }>(
    `SELECT value FROM panel_settings WHERE key = 'session_ttl_hours'`
  );
  const ttlHours = Math.max(1, Number(ttlRow?.value || 168));
  const token = await signJwt(
    { id: user.id, username: user.username, role: user.role },
    c.get('jwtSecret'),
    ttlHours * 3600
  );

  await db.execute(`UPDATE users SET last_login_at = ? WHERE id = ?`, [
    new Date().toISOString(),
    user.id
  ]);

  c.set('user', { id: user.id, username: user.username, role: user.role });
  await logAudit(c, 'auth.login', user.username, `runtime=${c.get('runtime')}`);

  return c.json({
    token,
    user: { id: user.id, username: user.username, role: user.role },
    runtime: c.get('runtime'),
    sshMode: c.get('ssh').mode
  });
});

authRoutes.post('/register', async (c) => {
  const db = c.get('db');
  const allowRow = await db.queryOne<{ value: string }>(
    `SELECT value FROM panel_settings WHERE key = 'allow_registration'`
  );
  if (allowRow?.value !== 'true') {
    return c.json({ error: '当前面板未开放自助注册' }, 403);
  }

  const { username, password } = await c.req.json<{ username?: string; password?: string }>();
  if (!username || !password || password.length < 6) {
    return c.json({ error: '用户名不能为空且密码至少 6 位' }, 400);
  }

  const exists = await db.queryOne(`SELECT id FROM users WHERE username = ?`, [username.trim()]);
  if (exists) {
    return c.json({ error: '用户名已存在' }, 409);
  }

  const id = generateUuid();
  await db.execute(
    `INSERT INTO users (id, username, password_hash, role, enabled, created_at) VALUES (?, ?, ?, 'viewer', 1, ?)`,
    [id, username.trim(), await hashPassword(password), new Date().toISOString()]
  );
  return c.json({ ok: true, id });
});

authRoutes.get('/me', requireAuth, async (c) => {
  const db = c.get('db');
  const titleRow = await db.queryOne<{ value: string }>(
    `SELECT value FROM panel_settings WHERE key = 'panel_title'`
  );
  return c.json({
    user: c.get('user'),
    runtime: c.get('runtime'),
    sshMode: c.get('ssh').mode,
    panelTitle: titleRow?.value || 'Blessing运维面板'
  });
});

authRoutes.post('/change-password', requireAuth, async (c) => {
  const { oldPassword, newPassword } = await c.req.json<{
    oldPassword?: string;
    newPassword?: string;
  }>();
  if (!oldPassword || !newPassword || newPassword.length < 6) {
    return c.json({ error: '新密码至少 6 位' }, 400);
  }

  const db = c.get('db');
  const authUser = c.get('user')!;
  const user = await db.queryOne<UserRecord>(`SELECT * FROM users WHERE id = ?`, [authUser.id]);
  if (!user || !(await verifyPassword(oldPassword, user.password_hash))) {
    return c.json({ error: '原密码错误' }, 400);
  }

  await db.execute(`UPDATE users SET password_hash = ? WHERE id = ?`, [
    await hashPassword(newPassword),
    authUser.id
  ]);
  await logAudit(c, 'auth.change_password', authUser.username);
  return c.json({ ok: true });
});
