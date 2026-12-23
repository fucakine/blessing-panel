/**
 * Lightweight Encrypted SSH Relay for Cloudflare Workers mode.
 * Run on any trusted Debian/Ubuntu node:
 *   RELAY_PORT=8788 RELAY_TOKEN=your-secret node deploy/ssh-relay.mjs
 */
import crypto from 'node:crypto';
import http from 'node:http';
import { Client } from 'ssh2';

const PORT = Number(process.env.RELAY_PORT || 8788);
const TOKEN = (process.env.RELAY_TOKEN || '').trim();
const MAX_SKEW_MS = 60_000;

if (!TOKEN) {
  console.error('[FATAL] RELAY_TOKEN 不能为空，出于安全与 AES-256-GCM 加密要求已拒绝启动。');
  process.exit(1);
}

const AES_KEY = crypto.createHash('sha256').update(TOKEN, 'utf8').digest();

function encryptEnvelope(payload) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', AES_KEY, iv);
  const plain = Buffer.from(JSON.stringify(payload), 'utf8');
  const encrypted = Buffer.concat([cipher.update(plain), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    v: 1,
    alg: 'aes-256-gcm',
    iv: iv.toString('base64'),
    tag: tag.toString('base64'),
    data: encrypted.toString('base64')
  };
}

function decryptEnvelope(env) {
  if (!env || env.v !== 1 || env.alg !== 'aes-256-gcm' || !env.iv || !env.tag || !env.data) {
    throw new Error('无效的加密请求格式');
  }
  const decipher = crypto.createDecipheriv('aes-256-gcm', AES_KEY, Buffer.from(env.iv, 'base64'));
  decipher.setAuthTag(Buffer.from(env.tag, 'base64'));
  const plain = Buffer.concat([decipher.update(Buffer.from(env.data, 'base64')), decipher.final()]);
  return JSON.parse(plain.toString('utf8'));
}

function execSsh(target, command, timeoutMs = 60000) {
  const start = Date.now();
  return new Promise((resolve) => {
    const conn = new Client();
    let settled = false;
    let stdout = '';
    let stderr = '';
    const finish = (res) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { conn.end(); } catch {}
      resolve({ ...res, durationMs: Date.now() - start });
    };
    const timer = setTimeout(() => finish({ success: false, code: -1, stdout, stderr: stderr + '\nTimeout' }), timeoutMs);
    conn.on('ready', () => {
      conn.exec(command, (err, stream) => {
        if (err) return finish({ success: false, code: -1, stdout, stderr: err.message });
        stream.on('close', (code) => finish({ success: (code ?? 0) === 0, code: code ?? 0, stdout, stderr }));
        stream.on('data', (d) => (stdout += d.toString('utf8')));
        stream.stderr.on('data', (d) => (stderr += d.toString('utf8')));
      });
    });
    conn.on('error', (err) => finish({ success: false, code: -1, stdout, stderr: err.message }));
    conn.connect({
      host: target.host,
      port: target.port || 22,
      username: target.username || 'root',
      readyTimeout: 15000,
      ...(target.authType === 'private_key' ? { privateKey: target.secret } : { password: target.secret })
    });
  });
}

http.createServer(async (req, res) => {
  if (req.method === 'GET' && req.url === '/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ ok: true, encrypted: true }));
    return;
  }
  if (req.method !== 'POST' || req.url !== '/exec') {
    res.writeHead(404).end('Not Found');
    return;
  }
  if (req.headers.authorization !== `Bearer ${TOKEN}`) {
    res.writeHead(401).end('Unauthorized');
    return;
  }
  let raw = '';
  for await (const chunk of req) raw += chunk;
  try {
    const env = JSON.parse(raw);
    const { target, command, timeoutMs, ts } = decryptEnvelope(env);
    if (!ts || Math.abs(Date.now() - Number(ts)) > MAX_SKEW_MS) {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Request timestamp expired or skewed' }));
      return;
    }
    const result = await execSsh(target, command, timeoutMs);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(encryptEnvelope(result)));
  } catch (err) {
    res.writeHead(400, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: err.message }));
  }
}).listen(PORT, '0.0.0.0', () => console.log(`Encrypted SSH Relay (AES-256-GCM) listening on :${PORT}`));
