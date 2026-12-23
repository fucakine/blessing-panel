import { Hono } from 'hono';
import { cors } from 'hono/cors';
import type { AppEnv } from './types/index.js';
import { authRoutes } from './routes/auth.js';
import { vpsRoutes } from './routes/vps.js';
import { softwareRoutes } from './routes/software.js';
import { nodeRoutes } from './routes/nodes.js';
import { publicSubRoutes, subscriptionApiRoutes } from './routes/subscriptions.js';
import { adminRoutes, publicRelayInstallHandler } from './routes/admin.js';
import { routeCheckRoutes } from './routes/route-check.js';
import { vpsCheckRoutes } from './routes/vps-checks.js';
import { monitorRoutes } from './routes/monitor.js';
import { domainRoutes } from './routes/domains.js';

export function createCoreApp(): Hono<AppEnv> {
  const app = new Hono<AppEnv>();

  app.use('/api/*', cors());

  app.get('/api/health', (c) => {
    return c.json({
      ok: true,
      runtime: c.get('runtime'),
      sshMode: c.get('ssh').mode,
      timestamp: new Date().toISOString()
    });
  });

  app.route('/api/auth', authRoutes);
  app.route('/api/vps', vpsRoutes);
  app.route('/api/software', softwareRoutes);
  app.route('/api/nodes', nodeRoutes);
  app.route('/api/subscriptions', subscriptionApiRoutes);
  app.route('/api/admin', adminRoutes);
  app.get('/api/public/relay-install.sh', publicRelayInstallHandler);
  app.route('/api/route', routeCheckRoutes);
  app.route('/api/checks', vpsCheckRoutes);
  app.route('/api/monitor', monitorRoutes);
  app.route('/api/domains', domainRoutes);
  app.route('/sub', publicSubRoutes);

  return app;
}
