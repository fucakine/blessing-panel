import { Hono } from 'hono';
import type { AppEnv } from './types/index.js';
import { createCoreApp } from './app.js';
import { D1Adapter } from './db/d1.js';
import { ensureDatabaseInitialized } from './db/migrate.js';
import { RelaySshExecutor } from './services/ssh-relay.js';

const workerApp = new Hono<AppEnv>();

workerApp.use('*', async (c, next) => {
  if (!c.env.DB) {
    return c.json({ error: 'D1 database binding "DB" is not configured in wrangler.toml' }, 500);
  }
  const db = new D1Adapter(c.env.DB);
  await ensureDatabaseInitialized(db);

  c.set('db', db);
  c.set('ssh', new RelaySshExecutor(db));
  c.set('runtime', 'cloudflare-workers');
  c.set('jwtSecret', c.env.JWT_SECRET || 'dev-jwt-secret-change-me-in-workers');
  c.set('encryptionKey', c.env.ENCRYPTION_KEY || 'dev-encryption-key-change-me');
  await next();
});

const core = createCoreApp();
workerApp.route('/', core);

// Serve static SPA assets on Cloudflare Workers
workerApp.all('*', async (c) => {
  if (c.env.ASSETS) {
    return c.env.ASSETS.fetch(c.req.raw);
  }
  return c.text('Static ASSETS binding not configured', 404);
});

export default workerApp;
