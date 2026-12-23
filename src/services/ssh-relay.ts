import type { DbAdapter, SshExecResult, SshExecutor, SshTarget } from '../types/index.js';

interface EncryptedEnvelope {
  v: number;
  alg: string;
  iv: string;
  tag: string;
  data: string;
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function base64ToBytes(b64: string): Uint8Array {
  const binary = atob(b64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

async function deriveAesKey(token: string): Promise<CryptoKey> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token));
  return crypto.subtle.importKey('raw', digest, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
}

async function encryptPayload(token: string, payload: unknown): Promise<EncryptedEnvelope> {
  const key = await deriveAesKey(token);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const plain = new TextEncoder().encode(JSON.stringify(payload));
  const encrypted = new Uint8Array(
    await crypto.subtle.encrypt({ name: 'AES-GCM', iv: iv as BufferSource }, key, plain as BufferSource)
  );
  const data = encrypted.subarray(0, encrypted.length - 16);
  const tag = encrypted.subarray(encrypted.length - 16);
  return {
    v: 1,
    alg: 'aes-256-gcm',
    iv: bytesToBase64(iv),
    tag: bytesToBase64(tag),
    data: bytesToBase64(data)
  };
}

async function decryptPayload<T>(token: string, env: EncryptedEnvelope): Promise<T> {
  if (!env || env.v !== 1 || env.alg !== 'aes-256-gcm' || !env.iv || !env.tag || !env.data) {
    throw new Error('无效的加密响应格式');
  }
  const key = await deriveAesKey(token);
  const iv = base64ToBytes(env.iv);
  const data = base64ToBytes(env.data);
  const tag = base64ToBytes(env.tag);
  const combined = new Uint8Array(data.length + tag.length);
  combined.set(data, 0);
  combined.set(tag, data.length);
  const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: iv as BufferSource }, key, combined as BufferSource);
  return JSON.parse(new TextDecoder().decode(plain)) as T;
}

export class RelaySshExecutor implements SshExecutor {
  readonly mode = 'http-relay' as const;

  constructor(private readonly db: DbAdapter) {}

  async exec(target: SshTarget, command: string, timeoutMs = 30_000): Promise<SshExecResult> {
    const start = Date.now();
    const urlRow = await this.db.queryOne<{ value: string }>(
      `SELECT value FROM panel_settings WHERE key = 'ssh_relay_url'`
    );
    const tokenRow = await this.db.queryOne<{ value: string }>(
      `SELECT value FROM panel_settings WHERE key = 'ssh_relay_token'`
    );

    const relayUrl = urlRow?.value?.trim();
    const relayToken = tokenRow?.value?.trim();

    if (!relayUrl) {
      return {
        success: false,
        code: -1,
        stdout: '',
        stderr:
          'Cloudflare Workers 环境无法直接发起原生 TCP SSH 握手。请在「面板管理 -> SSH 中继设置」中配置 SSH Relay 服务地址，或在 Debian/Ubuntu 上直接运行本面板。',
        durationMs: Date.now() - start
      };
    }

    if (!relayToken) {
      return {
        success: false,
        code: -1,
        stdout: '',
        stderr: 'SSH 中继 Bearer Token 不能为空（用于鉴权及 AES-256-GCM 端到端加密），请在面板设置中补充。',
        durationMs: Date.now() - start
      };
    }

    try {
      const envelope = await encryptPayload(relayToken, {
        target,
        command,
        timeoutMs,
        ts: Date.now()
      });

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      const res = await fetch(`${relayUrl.replace(/\/$/, '')}/exec`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${relayToken}`
        },
        body: JSON.stringify(envelope),
        signal: controller.signal
      });
      clearTimeout(timer);

      if (!res.ok) {
        const text = await res.text();
        return {
          success: false,
          code: res.status,
          stdout: '',
          stderr: `SSH Relay 请求失败 (${res.status}): ${text}`,
          durationMs: Date.now() - start
        };
      }

      const rawResp = (await res.json()) as EncryptedEnvelope;
      const data = await decryptPayload<Partial<SshExecResult>>(relayToken, rawResp);
      return {
        success: Boolean(data.success),
        code: data.code ?? (data.success ? 0 : 1),
        stdout: data.stdout ?? '',
        stderr: data.stderr ?? '',
        durationMs: Date.now() - start
      };
    } catch (err) {
      return {
        success: false,
        code: -1,
        stdout: '',
        stderr: `SSH Relay 连接异常: ${err instanceof Error ? err.message : String(err)}`,
        durationMs: Date.now() - start
      };
    }
  }
}
