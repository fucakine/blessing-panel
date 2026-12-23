import fs from 'node:fs';
import path from 'node:path';
import { serve } from '@hono/node-server';
import { serveStatic } from '@hono/node-server/serve-static';
import { Hono } from 'hono';
import { WebSocketServer } from 'ws';
import { Client as SshClient } from 'ssh2';
import type { AppEnv, AuthUser, VpsRecord } from './types/index.js';
import { createCoreApp } from './app.js';
import { SqliteAdapter } from './db/sqlite.js';
import { ensureDatabaseInitialized } from './db/migrate.js';
import { NodeSshExecutor } from './services/ssh-node.js';
import { decryptSecret, hashPassword, verifyJwt } from './utils/crypto.js';
import { schedulePanelRestart, updatePanelServicePort } from './utils/panel-system.js';

const PORT = Number(process.env.PORT || 3000);
const DB_PATH = process.env.DB_PATH || path.resolve(process.cwd(), 'data/panel.db');
const JWT_SECRET = process.env.JWT_SECRET || 'nebula-panel-node-jwt-secret-change-me';
const ENCRYPTION_KEY = process.env.ENCRYPTION_KEY || 'nebula-panel-node-enc-key-change-me';

fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });

const db = new SqliteAdapter(DB_PATH);
await ensureDatabaseInitialized(db);

const cliArgs = process.argv.slice(2);
if (cliArgs.length > 0) {
  const cmd = cliArgs[0];
  if (cmd === '--help' || cmd === '-h') {
    console.log(`Blessing运维面板 CLI:
  --reset-password [用户名] <新密码>   重置指定用户密码（省略用户名时默认重置 admin，密码至少 6 位）
  --set-port <端口号>                  修改面板监听端口 (1-65535) 并重启服务`);
    process.exit(0);
  }
  if (cmd === '--reset-password') {
    const targetUser = cliArgs.length >= 3 ? cliArgs[1] : 'admin';
    const newPassword = cliArgs.length >= 3 ? cliArgs[2] : cliArgs[1];
    if (!newPassword || newPassword.length < 6) {
      console.error('错误：新密码长度不能少于 6 位。用法: --reset-password [用户名] <新密码>');
      process.exit(1);
    }
    const existing = await db.queryOne<{ id: string }>(`SELECT id FROM users WHERE username = ?`, [targetUser]);
    if (!existing) {
      console.error(`错误：未找到用户 "${targetUser}"`);
      process.exit(1);
    }
    const hash = await hashPassword(newPassword);
    await db.execute(`UPDATE users SET password_hash = ?, enabled = 1 WHERE id = ?`, [hash, existing.id]);
    console.log(`用户 "${targetUser}" 密码已重置，并已启用该账号。`);
    process.exit(0);
  }
  if (cmd === '--set-port') {
    const portNum = Number(cliArgs[1]);
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
      console.error('错误：端口必须是 1 到 65535 之间的整数。用法: --set-port <端口号>');
      process.exit(1);
    }
    const { updatedFiles } = await updatePanelServicePort(portNum);
    console.log(`面板端口已更新为 ${portNum}${updatedFiles.length ? `（已修改 ${updatedFiles.join(', ')}）` : ''}`);
    if (updatedFiles.length > 0) {
      schedulePanelRestart(false);
      setTimeout(() => {
        console.log('已触发面板服务重启。');
        process.exit(0);
      }, 600);
    } else {
      console.log('未检测到 systemd/OpenRC 服务文件，如手动运行请使用 PORT=' + portNum + ' 重启进程。');
      process.exit(0);
    }
    await new Promise(() => {});
  }
}

const sshExecutor = new NodeSshExecutor();
const nodeApp = new Hono<AppEnv>();

nodeApp.use('*', async (c, next) => {
  c.set('db', db);
  c.set('ssh', sshExecutor);
  c.set('runtime', 'node');
  c.set('jwtSecret', JWT_SECRET);
  c.set('encryptionKey', ENCRYPTION_KEY);
  await next();
});

const core = createCoreApp();
nodeApp.route('/', core);

// Serve static SPA files from ./public
nodeApp.use('/*', serveStatic({ root: './public' }));
nodeApp.get('*', serveStatic({ path: './public/index.html' }));

const server = serve({
  fetch: nodeApp.fetch,
  port: PORT
});

// Interactive WebSocket SSH Terminal for Debian/Ubuntu Node.js mode
const wss = new WebSocketServer({ noServer: true });

server.on('upgrade', async (request, socket, head) => {
  try {
    const reqUrl = new URL(request.url || '/', `http://${request.headers.host || 'localhost'}`);
    const match = reqUrl.pathname.match(/^\/ws\/ssh\/([^/]+)$/);
    if (!match) {
      socket.destroy();
      return;
    }

    const vpsId = match[1];
    const token = reqUrl.searchParams.get('token') || '';
    const user = await verifyJwt<AuthUser>(token, JWT_SECRET);
    if (!user || (user.role !== 'admin' && user.role !== 'operator')) {
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
      socket.destroy();
      return;
    }

    const vps = await db.queryOne<VpsRecord>(`SELECT * FROM vps_assets WHERE id = ?`, [vpsId]);
    if (!vps) {
      socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
      socket.destroy();
      return;
    }

    const secret = await decryptSecret(vps.encrypted_secret, ENCRYPTION_KEY);

    wss.handleUpgrade(request, socket, head, (ws) => {
      const conn = new SshClient();

      conn.on('ready', () => {
        ws.send(`\r\n\x1b[32m[Connected to ${vps.name} (${vps.host})]\x1b[0m\r\n`);
        conn.shell({ term: 'xterm-256color', cols: 100, rows: 30 }, (err, stream) => {
          if (err) {
            ws.send(`\r\n\x1b[31m[Shell Error: ${err.message}]\x1b[0m\r\n`);
            ws.close();
            conn.end();
            return;
          }

          stream.on('data', (chunk: Buffer) => {
            if (ws.readyState === ws.OPEN) {
              ws.send(chunk.toString('utf8'));
            }
          });

          stream.on('close', () => {
            ws.close();
            conn.end();
          });

          ws.on('message', (raw) => {
            const msg = raw.toString();
            if (msg.startsWith('{"type":"resize"')) {
              try {
                const { cols, rows } = JSON.parse(msg);
                stream.setWindow(rows || 30, cols || 100, 0, 0);
                return;
              } catch {
                // fall through
              }
            }
            stream.write(msg);
          });

          ws.on('close', () => {
            stream.end();
            conn.end();
          });
        });
      });

      conn.on('error', (err) => {
        if (ws.readyState === ws.OPEN) {
          ws.send(`\r\n\x1b[31m[SSH Error: ${err.message}]\x1b[0m\r\n`);
          ws.close();
        }
      });

      const cfg: Record<string, unknown> = {
        host: vps.host,
        port: vps.ssh_port,
        username: vps.ssh_user,
        readyTimeout: 15_000
      };
      if (vps.auth_type === 'private_key') {
        cfg.privateKey = secret;
      } else {
        cfg.password = secret;
      }
      conn.connect(cfg);
    });
  } catch {
    socket.destroy();
  }
});

console.log(`Blessing运维面板 running on http://0.0.0.0:${PORT} (SQLite: ${DB_PATH})`);
