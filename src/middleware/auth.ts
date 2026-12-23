import type { Context } from 'hono';
import type { AppEnv, AuthUser, UserRole } from '../types/index.js';
import { generateUuid, verifyJwt } from '../utils/crypto.js';

export async function logAudit(
  c: Context<AppEnv>,
  action: string,
  target = '',
  details = ''
): Promise<void> {
  const db = c.get('db');
  const user = c.get('user');
  const ip =
    c.req.header('cf-connecting-ip') ||
    c.req.header('x-forwarded-for')?.split(',')[0]?.trim() ||
    'unknown';
  await db.execute(
    `INSERT INTO audit_logs (id, user_id, username, action, target, details, ip, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      generateUuid(),
      user?.id || null,
      user?.username || 'system',
      action,
      target,
      details,
      ip,
      new Date().toISOString()
    ]
  );
}

export async function requireAuth(c: Context<AppEnv>, next: () => Promise<void>) {
  const authHeader = c.req.header('Authorization') || '';
  const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
  if (!token) {
    return c.json({ error: '未登录或缺少认证令牌' }, 401);
  }
  const payload = await verifyJwt<AuthUser>(token, c.get('jwtSecret'));
  if (!payload || !payload.id) {
    return c.json({ error: '登录已过期或令牌无效' }, 401);
  }

  const db = c.get('db');
  const dbUser = await db.queryOne<{ id: string; username: string; role: UserRole; enabled: number }>(
    `SELECT id, username, role, enabled FROM users WHERE id = ?`,
    [payload.id]
  );
  if (!dbUser || dbUser.enabled !== 1) {
    return c.json({ error: '账号已被禁用或不存在' }, 403);
  }

  c.set('user', { id: dbUser.id, username: dbUser.username, role: dbUser.role });
  await next();
}

export function requireRole(...roles: UserRole[]) {
  return async (c: Context<AppEnv>, next: () => Promise<void>) => {
    const user = c.get('user');
    if (!user || !roles.includes(user.role)) {
      return c.json({ error: '权限不足，需要角色: ' + roles.join(', ') }, 403);
    }
    await next();
  };
}
