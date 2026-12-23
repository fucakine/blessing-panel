import type { DbAdapter } from '../types/index.js';

export interface ProviderIconRow {
  cache_key: string;
  origin: string;
  data_uri: string;
  source_type: 'auto' | 'custom_url' | 'upload';
  source_url: string;
  bg_mode?: 'auto' | 'light' | 'dark';
  status: 'ok' | 'none' | 'error';
  error_msg: string;
  updated_at: string;
}

export interface ProviderIconSettings {
  enabled: boolean;
  cacheDays: number;
}

const PRESET_PROVIDER_URLS: Record<string, string> = {
  bandwagon: 'https://bwh81.net/clientarea.php',
  racknerd: 'https://my.racknerd.com/clientarea.php',
  dmit: 'https://www.dmit.io/clientarea.php',
  buyvm: 'https://my.frantech.ca/clientarea.php',
  dartnode: 'https://app.dartnode.com/',
  bytevirt: 'https://bytevirt.com/clientarea.php',
  chunkserve: 'https://chunkserve.com/',
  cloudnium: 'https://cloudnium.net/',
  'nosla cloud': 'https://ccp.nosla.cloud/',
  dogyun: 'https://www.dogyun.com/',
  wawo: 'https://wawo.wiki/',
  natvps: 'https://natvps.net/',
  纳泰云: 'https://www.vpsnat.com/'
};

const MAX_ICON_BYTES = 128 * 1024;
const FETCH_TIMEOUT_MS = 7000;
const BROWSER_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const inFlight = new Map<string, Promise<ProviderIconRow | null>>();

export function resolveProviderUrlBackend(provider?: string | null, customUrl?: string | null): string {
  const trimmed = (customUrl || '').trim();
  if (trimmed) return trimmed;
  const low = (provider || '').trim().toLowerCase();
  return PRESET_PROVIDER_URLS[low] || '';
}

export function extractOrigin(rawUrl: string): string {
  try {
    const u = new URL(rawUrl);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return '';
    return u.origin;
  } catch {
    return '';
  }
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function detectImageMime(bytes: Uint8Array, contentType: string, url: string): string | null {
  const ct = (contentType || '').split(';')[0].trim().toLowerCase();
  if (bytes.length >= 4) {
    if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return 'image/png';
    if (bytes[0] === 0x00 && bytes[1] === 0x00 && bytes[2] === 0x01 && bytes[3] === 0x00) return 'image/x-icon';
    if (bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46) return 'image/gif';
    if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
    if (
      bytes.length >= 12 &&
      bytes[0] === 0x52 &&
      bytes[1] === 0x49 &&
      bytes[2] === 0x46 &&
      bytes[3] === 0x46 &&
      bytes[8] === 0x57 &&
      bytes[9] === 0x45 &&
      bytes[10] === 0x42 &&
      bytes[11] === 0x50
    ) {
      return 'image/webp';
    }
  }
  const headText = new TextDecoder().decode(bytes.subarray(0, 256)).trimStart().toLowerCase();
  if (headText.startsWith('<svg') || (headText.startsWith('<?xml') && headText.includes('<svg'))) {
    return 'image/svg+xml';
  }
  if (ct.startsWith('image/') && !headText.startsWith('<!doctype') && !headText.startsWith('<html')) {
    return ct;
  }
  if (url.toLowerCase().endsWith('.ico') && bytes.length > 0 && !headText.startsWith('<')) {
    return 'image/x-icon';
  }
  return null;
}

function parseIconCandidatesFromHtml(html: string, baseUrl: string): string[] {
  const candidates: Array<{ url: string; priority: number }> = [];
  const linkRegex = /<link\b([^>]*?)>/gi;
  let match: RegExpExecArray | null;
  while ((match = linkRegex.exec(html)) !== null) {
    const attrs = match[1];
    const relMatch = attrs.match(/\brel\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i);
    const hrefMatch = attrs.match(/\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i);
    const rel = (relMatch?.[1] ?? relMatch?.[2] ?? relMatch?.[3] ?? '').toLowerCase();
    const href = (hrefMatch?.[1] ?? hrefMatch?.[2] ?? hrefMatch?.[3] ?? '').trim();
    if (!href || !rel.includes('icon')) continue;
    if (rel.includes('mask-icon')) continue;

    let resolved = href;
    if (!href.startsWith('data:')) {
      try {
        resolved = new URL(href, baseUrl).toString();
      } catch {
        continue;
      }
    }
    const priority = rel.includes('shortcut') ? 1 : rel === 'icon' ? 0 : 2;
    candidates.push({ url: resolved, priority });
  }
  candidates.sort((a, b) => a.priority - b.priority);
  return candidates.map((c) => c.url);
}

export async function downloadIconAsDataUri(
  iconUrl: string
): Promise<{ ok: true; dataUri: string; sourceUrl: string } | { ok: false; error: string }> {
  const trimmed = iconUrl.trim();
  if (trimmed.startsWith('data:image/')) {
    if (trimmed.length > MAX_ICON_BYTES * 1.4) {
      return { ok: false, error: '内联图标体积超过 128KB 限制' };
    }
    return { ok: true, dataUri: trimmed, sourceUrl: 'inline' };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, error: '无效的图标 URL' };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, error: '仅支持 http/https 图标链接' };
  }

  try {
    const res = await fetch(parsed.toString(), {
      headers: { 'User-Agent': BROWSER_UA, Accept: 'image/*,*/*;q=0.8' },
      redirect: 'follow',
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS)
    });
    if (!res.ok) {
      return { ok: false, error: `HTTP ${res.status}` };
    }
    const buf = new Uint8Array(await res.arrayBuffer());
    if (buf.length === 0) {
      return { ok: false, error: '图标内容为空' };
    }
    if (buf.length > MAX_ICON_BYTES) {
      return { ok: false, error: `图标体积过大 (${Math.round(buf.length / 1024)}KB > 128KB)` };
    }
    const mime = detectImageMime(buf, res.headers.get('content-type') || '', res.url || parsed.toString());
    if (!mime) {
      return { ok: false, error: '返回内容不是有效的图片格式' };
    }
    const dataUri = `data:${mime};base64,${bytesToBase64(buf)}`;
    return { ok: true, dataUri, sourceUrl: res.url || parsed.toString() };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : '下载失败' };
  }
}

export async function detectWebsiteIcon(
  pageUrl: string
): Promise<{ ok: true; dataUri: string; sourceUrl: string } | { ok: false; status: 'none' | 'error'; error: string }> {
  const origin = extractOrigin(pageUrl);
  if (!origin) return { ok: false, status: 'error', error: '无效的服务商链接' };

  const candidates: string[] = [];
  let lastError = '';
  const pagesToInspect = pageUrl === origin || pageUrl === `${origin}/` ? [pageUrl] : [pageUrl, `${origin}/`];

  for (const target of pagesToInspect) {
    try {
      const res = await fetch(target, {
        headers: {
          'User-Agent': BROWSER_UA,
          Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8'
        },
        redirect: 'follow',
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS)
      });
      if (!res.ok) {
        lastError = `站点返回 HTTP ${res.status}`;
        continue;
      }
      const ct = (res.headers.get('content-type') || '').toLowerCase();
      if (ct.includes('text/html') || ct.includes('application/xhtml')) {
        const html = (await res.text()).slice(0, 120_000);
        for (const c of parseIconCandidatesFromHtml(html, res.url || target)) {
          if (!candidates.includes(c)) candidates.push(c);
        }
        if (candidates.length > 0) break;
      }
    } catch (err) {
      lastError = err instanceof Error ? err.message : '请求失败';
    }
  }

  const faviconFallback = `${origin}/favicon.ico`;
  if (!candidates.includes(faviconFallback)) {
    candidates.push(faviconFallback);
  }
  try {
    const hostname = new URL(origin).hostname;
    if (hostname) {
      const parts = hostname.split('.');
      const rootDomain = parts.length > 2 ? parts.slice(-2).join('.') : hostname;
      const extraCandidates = [
        rootDomain !== hostname ? `https://www.${rootDomain}/favicon.ico` : '',
        `https://favicon.im/${encodeURIComponent(hostname)}?larger=true`,
        rootDomain !== hostname ? `https://favicon.im/${encodeURIComponent(rootDomain)}?larger=true` : '',
        `https://www.google.com/s2/favicons?domain=${encodeURIComponent(hostname)}&sz=64`,
        `https://icons.duckduckgo.com/ip3/${encodeURIComponent(hostname)}.ico`
      ].filter(Boolean);
      for (const c of extraCandidates) {
        if (!candidates.includes(c)) candidates.push(c);
      }
    }
  } catch {
    // ignore invalid URL
  }

  for (const candidate of candidates) {
    const dl = await downloadIconAsDataUri(candidate);
    if (dl.ok) return dl;
    lastError = dl.error;
  }

  return {
    ok: false,
    status: lastError ? 'error' : 'none',
    error: lastError || '未检测到自定义图标'
  };
}

export async function getIconSettings(db: DbAdapter): Promise<ProviderIconSettings> {
  const rows = await db.queryAll<{ key: string; value: string }>(
    `SELECT key, value FROM panel_settings WHERE key IN ('provider_icon_enabled', 'provider_icon_cache_days')`
  );
  const map = new Map(rows.map((r) => [r.key, r.value]));
  const enabled = (map.get('provider_icon_enabled') ?? 'true') !== 'false';
  const rawDays = Number(map.get('provider_icon_cache_days') ?? '30');
  const cacheDays = Number.isFinite(rawDays) && rawDays >= 0 ? Math.min(3650, Math.round(rawDays)) : 30;
  return { enabled, cacheDays };
}

export async function saveIconSettings(
  db: DbAdapter,
  settings: Partial<ProviderIconSettings>
): Promise<ProviderIconSettings> {
  const current = await getIconSettings(db);
  const nextEnabled = typeof settings.enabled === 'boolean' ? settings.enabled : current.enabled;
  const nextDays =
    settings.cacheDays !== undefined && Number.isFinite(Number(settings.cacheDays))
      ? Math.max(0, Math.min(3650, Math.round(Number(settings.cacheDays))))
      : current.cacheDays;
  const now = new Date().toISOString();

  await db.execute(
    `INSERT INTO panel_settings (key, value, updated_at) VALUES ('provider_icon_enabled', ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    [nextEnabled ? 'true' : 'false', now]
  );
  await db.execute(
    `INSERT INTO panel_settings (key, value, updated_at) VALUES ('provider_icon_cache_days', ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    [String(nextDays), now]
  );
  return { enabled: nextEnabled, cacheDays: nextDays };
}

export function isIconCacheExpired(row: ProviderIconRow | null | undefined, cacheDays: number): boolean {
  if (!row) return true;
  if (row.source_type === 'custom_url' || row.source_type === 'upload') return false;
  if (cacheDays === 0) return false;
  const updatedMs = Date.parse(row.updated_at || '');
  if (!updatedMs) return true;
  return Date.now() - updatedMs > cacheDays * 24 * 60 * 60 * 1000;
}

export async function refreshOriginIcon(
  db: DbAdapter,
  targetUrl: string,
  force = false
): Promise<ProviderIconRow | null> {
  const origin = extractOrigin(targetUrl);
  if (!origin) return null;

  const existing = await db.queryOne<ProviderIconRow>(`SELECT * FROM provider_icons WHERE cache_key = ?`, [origin]);
  const settings = await getIconSettings(db);
  if (!force) {
    if (!settings.enabled) return existing ?? null;
    if (existing && !isIconCacheExpired(existing, settings.cacheDays)) {
      return existing;
    }
  }

  const inflightKey = `${origin}::${force ? 'force' : 'auto'}`;
  const running = inFlight.get(inflightKey);
  if (running) return running;

  const job = (async (): Promise<ProviderIconRow | null> => {
    const res = await detectWebsiteIcon(targetUrl);
    const now = new Date().toISOString();
    const row: ProviderIconRow = res.ok
      ? {
          cache_key: origin,
          origin,
          data_uri: res.dataUri,
          source_type: 'auto',
          source_url: res.sourceUrl,
          status: 'ok',
          error_msg: '',
          updated_at: now
        }
      : {
          cache_key: origin,
          origin,
          data_uri: '',
          source_type: 'auto',
          source_url: targetUrl,
          status: res.status,
          error_msg: res.error,
          updated_at: now
        };

    await db.execute(
      `INSERT INTO provider_icons (cache_key, origin, data_uri, source_type, source_url, status, error_msg, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(cache_key) DO UPDATE SET
         origin = excluded.origin,
         data_uri = excluded.data_uri,
         source_type = excluded.source_type,
         source_url = excluded.source_url,
         status = excluded.status,
         error_msg = excluded.error_msg,
         updated_at = excluded.updated_at`,
      [row.cache_key, row.origin, row.data_uri, row.source_type, row.source_url, row.status, row.error_msg, row.updated_at]
    );
    return row;
  })().finally(() => {
    inFlight.delete(inflightKey);
  });

  inFlight.set(inflightKey, job);
  return job;
}

export async function setVpsCustomUrlIcon(
  db: DbAdapter,
  vpsId: number | string,
  iconUrl: string
): Promise<{ ok: true; row: ProviderIconRow } | { ok: false; error: string }> {
  const dl = await downloadIconAsDataUri(iconUrl);
  if (!dl.ok) return { ok: false, error: dl.error };

  const cacheKey = `vps:${vpsId}`;
  const now = new Date().toISOString();
  const row: ProviderIconRow = {
    cache_key: cacheKey,
    origin: extractOrigin(iconUrl),
    data_uri: dl.dataUri,
    source_type: 'custom_url',
    source_url: dl.sourceUrl,
    status: 'ok',
    error_msg: '',
    updated_at: now
  };

  await db.execute(
    `INSERT INTO provider_icons (cache_key, origin, data_uri, source_type, source_url, status, error_msg, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(cache_key) DO UPDATE SET
       origin = excluded.origin,
       data_uri = excluded.data_uri,
       source_type = excluded.source_type,
       source_url = excluded.source_url,
       status = excluded.status,
       error_msg = excluded.error_msg,
       updated_at = excluded.updated_at`,
    [row.cache_key, row.origin, row.data_uri, row.source_type, row.source_url, row.status, row.error_msg, row.updated_at]
  );
  await db.execute(`UPDATE vps_assets SET provider_icon_key = ?, updated_at = ? WHERE id = ?`, [cacheKey, now, vpsId]);
  return { ok: true, row };
}

export async function setVpsUploadedIcon(
  db: DbAdapter,
  vpsId: number | string,
  dataUri: string
): Promise<{ ok: true; row: ProviderIconRow } | { ok: false; error: string }> {
  const trimmed = (dataUri || '').trim();
  const validPrefix = /^data:image\/(?:png|jpeg|jpg|gif|webp|svg\+xml|x-icon|vnd\.microsoft\.icon);base64,/i;
  if (!validPrefix.test(trimmed)) {
    return { ok: false, error: '仅支持 PNG / JPG / GIF / WEBP / SVG / ICO 图片格式' };
  }
  if (trimmed.length > MAX_ICON_BYTES * 1.4) {
    return { ok: false, error: '上传图标体积不能超过 128KB' };
  }

  const cacheKey = `vps:${vpsId}`;
  const now = new Date().toISOString();
  const row: ProviderIconRow = {
    cache_key: cacheKey,
    origin: '',
    data_uri: trimmed,
    source_type: 'upload',
    source_url: 'local-upload',
    status: 'ok',
    error_msg: '',
    updated_at: now
  };

  await db.execute(
    `INSERT INTO provider_icons (cache_key, origin, data_uri, source_type, source_url, status, error_msg, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(cache_key) DO UPDATE SET
       origin = excluded.origin,
       data_uri = excluded.data_uri,
       source_type = excluded.source_type,
       source_url = excluded.source_url,
       status = excluded.status,
       error_msg = excluded.error_msg,
       updated_at = excluded.updated_at`,
    [row.cache_key, row.origin, row.data_uri, row.source_type, row.source_url, row.status, row.error_msg, row.updated_at]
  );
  await db.execute(`UPDATE vps_assets SET provider_icon_key = ?, updated_at = ? WHERE id = ?`, [cacheKey, now, vpsId]);
  return { ok: true, row };
}
