import type { DbAdapter } from '../types/index.js';
import { aggregateGeoResults, type GeoCandidate, type GeoSourceResult } from '../utils/geo.js';

export interface GeoLookupResult {
  ip: string;
  countryCode: string;
  country: string;
  city: string;
  isMainlandChina: boolean;
  votes?: GeoCandidate[];
}

export interface PanelExitInfo {
  isMainlandChina: boolean;
  countryCode: string;
  locationText: string;
  voteSummary?: string;
  exitIp: string;
  source: 'panel' | 'relay' | 'unknown';
}

export interface GfwCheckNodeResult {
  node: string;
  country: string;
  ok: boolean;
  rttMs?: number;
  error?: string;
}

export interface GfwBlockCheckResult {
  performed: boolean;
  suspectedBlocked: boolean | null;
  summary: string;
  nodes: GfwCheckNodeResult[];
}

const IPV4_REGEX = /^(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/;
const IPV6_REGEX = /^[0-9a-fA-F:]+$/;

const IPV4_PROBES = [
  'https://4.ipw.cn',
  'https://ip.3322.net',
  'https://api-ipv4.ip.sb/ip',
  'https://api4.ipify.org'
];

const IPV6_PROBES = [
  'https://6.ipw.cn',
  'https://api-ipv6.ip.sb/ip',
  'https://api6.ipify.org'
];

const geoCache = new Map<string, { ts: number; data: GeoLookupResult }>();
let exitCache: { key: string; ts: number; data: PanelExitInfo } | null = null;

async function fetchTextIp(url: string, version: 4 | 6): Promise<string> {
  const res = await fetch(url, {
    headers: { 'User-Agent': 'curl/8.5.0' },
    signal: AbortSignal.timeout(2500)
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const text = (await res.text()).trim();
  if (version === 4 && IPV4_REGEX.test(text)) return text;
  if (version === 6 && text.includes(':') && IPV6_REGEX.test(text)) return text;
  throw new Error('Invalid IP response');
}

export async function probePublicIpMulti(version: 4 | 6): Promise<string> {
  const urls = version === 4 ? IPV4_PROBES : IPV6_PROBES;
  try {
    return await Promise.any(urls.map((u) => fetchTextIp(u, version)));
  } catch {
    return '';
  }
}

async function resolveHostnameToIp(target: string): Promise<string> {
  if (IPV4_REGEX.test(target) || (target.includes(':') && IPV6_REGEX.test(target))) {
    return target;
  }
  try {
    const res = await fetch(
      `https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(target)}&type=A`,
      { headers: { Accept: 'application/dns-json' }, signal: AbortSignal.timeout(2200) }
    );
    if (res.ok) {
      const d = (await res.json()) as { Answer?: Array<{ type?: number; data?: string }> };
      const hit = d.Answer?.find((a) => a.type === 1 && a.data && IPV4_REGEX.test(a.data));
      if (hit?.data) return hit.data;
    }
  } catch {
    // ignore
  }
  return target;
}

async function queryGeoSource(
  source: string,
  url: string,
  extract: (d: Record<string, unknown>) => { city?: string; cc?: string; ip?: string } | null
): Promise<GeoSourceResult & { ip?: string }> {
  const res = await fetch(url, {
    headers: { 'User-Agent': 'Blessing/1.0', Accept: 'application/json' },
    signal: AbortSignal.timeout(2500)
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const d = (await res.json()) as Record<string, unknown>;
  const parsed = extract(d);
  const city = String(parsed?.city || '').trim();
  const cc = String(parsed?.cc || '').trim().toUpperCase();
  if (!city || cc.length !== 2) throw new Error('Incomplete geo');
  return { source, city, countryCode: cc, formatted: `${city}, ${cc}`, ip: parsed?.ip };
}

export async function lookupIpGeo(targetIpOrHost: string): Promise<GeoLookupResult | null> {
  const rawTarget = targetIpOrHost.trim();
  if (!rawTarget) return null;

  const target = await resolveHostnameToIp(rawTarget);
  const cached = geoCache.get(target);
  if (cached && Date.now() - cached.ts < 600_000) {
    return cached.data;
  }

  const enc = encodeURIComponent(target);
  const settled = await Promise.allSettled([
    queryGeoSource('ip-api.com', `http://ip-api.com/json/${enc}?fields=status,countryCode,city,query&lang=en`, (d) =>
      d.status === 'success' ? { city: String(d.city || ''), cc: String(d.countryCode || ''), ip: String(d.query || '') } : null
    ),
    queryGeoSource('ipinfo.io', `https://ipinfo.io/${enc}/json`, (d) =>
      d.country ? { city: String(d.city || ''), cc: String(d.country || ''), ip: String(d.ip || '') } : null
    ),
    queryGeoSource('ipwho.is', `https://ipwho.is/${enc}`, (d) =>
      d.success !== false ? { city: String(d.city || ''), cc: String(d.country_code || ''), ip: String(d.ip || '') } : null
    ),
    queryGeoSource('ip.sb', `https://api.ip.sb/geoip/${enc}`, (d) =>
      d.country_code ? { city: String(d.city || ''), cc: String(d.country_code || ''), ip: String(d.ip || '') } : null
    ),
    queryGeoSource('ipapi.co', `https://ipapi.co/${enc}/json/`, (d) =>
      !d.error && d.country_code ? { city: String(d.city || ''), cc: String(d.country_code || ''), ip: String(d.ip || '') } : null
    )
  ]);

  const rawHits: Array<GeoSourceResult & { ip?: string }> = [];
  for (const r of settled) {
    if (r.status === 'fulfilled') rawHits.push(r.value);
  }

  const votes = aggregateGeoResults(rawHits);
  const top = votes[0];
  if (!top) return null;

  const resolvedIp = rawHits.find((h) => h.ip)?.ip || target;
  const result: GeoLookupResult = {
    ip: resolvedIp,
    countryCode: top.countryCode,
    country: top.countryCode,
    city: top.city,
    isMainlandChina: top.countryCode === 'CN',
    votes
  };
  geoCache.set(target, { ts: Date.now(), data: result });
  return result;
}

function extractByDotPath(obj: unknown, pathStr: string): string {
  if (!obj || typeof obj !== 'object' || !pathStr) return '';
  let cur: unknown = obj;
  for (const seg of pathStr.split('.').map((s) => s.trim()).filter(Boolean)) {
    if (cur && typeof cur === 'object') {
      cur = (cur as Record<string, unknown>)[seg];
    } else {
      return '';
    }
  }
  return typeof cur === 'string' || typeof cur === 'number' ? String(cur).trim() : '';
}

export async function lookupDomesticIpGeo(
  ip: string,
  opts: { source: string; customUrl?: string; customField?: string }
): Promise<{ location: string; sourceLabel: string } | null> {
  const src = (opts.source || 'baidu').trim();
  if (!ip || src === 'off') return null;
  const enc = encodeURIComponent(ip);

  const tryBaidu = async (): Promise<{ location: string; sourceLabel: string } | null> => {
    try {
      const res = await fetch(
        `https://opendata.baidu.com/api.php?query=${enc}&co=&resource_id=6006&oe=utf8`,
        { headers: { 'User-Agent': 'Mozilla/5.0' }, signal: AbortSignal.timeout(2800) }
      );
      if (!res.ok) return null;
      const d = (await res.json()) as { data?: Array<{ location?: string }> };
      const loc = d.data?.[0]?.location?.trim();
      return loc ? { location: loc, sourceLabel: '百度 IP 库' } : null;
    } catch {
      return null;
    }
  };

  const tryPconline = async (): Promise<{ location: string; sourceLabel: string } | null> => {
    try {
      const res = await fetch(
        `https://whois.pconline.com.cn/ipJson.jsp?ip=${enc}&json=true`,
        { headers: { 'User-Agent': 'Mozilla/5.0' }, signal: AbortSignal.timeout(2800) }
      );
      if (!res.ok) return null;
      const buf = await res.arrayBuffer();
      let text = '';
      try {
        text = new TextDecoder('gbk').decode(buf);
      } catch {
        text = new TextDecoder('utf-8').decode(buf);
      }
      const d = JSON.parse(text.trim()) as { addr?: string; pro?: string; city?: string };
      const loc = (d.addr || `${d.pro || ''}${d.city || ''}`).trim();
      return loc ? { location: loc, sourceLabel: '太平洋 IP 库' } : null;
    } catch {
      return null;
    }
  };

  if (src === 'custom') {
    const tpl = (opts.customUrl || '').trim();
    if (!tpl) return null;
    const targetUrl = tpl.includes('{ip}') ? tpl.replace(/\{ip\}/g, enc) : tpl;
    try {
      const res = await fetch(targetUrl, {
        headers: { 'User-Agent': 'Blessing/1.0' },
        signal: AbortSignal.timeout(3000)
      });
      if (!res.ok) return null;
      const rawText = (await res.text()).trim();
      try {
        const json = JSON.parse(rawText) as Record<string, unknown>;
        if (opts.customField?.trim()) {
          const val = extractByDotPath(json, opts.customField.trim());
          if (val) return { location: val, sourceLabel: '自定义国内源' };
        }
        const autoPaths = [
          'location',
          'addr',
          'data.0.location',
          'data.location',
          'region',
          'city',
          'result.location'
        ];
        for (const p of autoPaths) {
          const val = extractByDotPath(json, p);
          if (val) return { location: val, sourceLabel: '自定义国内源' };
        }
        const pro = extractByDotPath(json, 'pro') || extractByDotPath(json, 'province');
        const city = extractByDotPath(json, 'city');
        if (pro || city) return { location: `${pro}${city}`, sourceLabel: '自定义国内源' };
      } catch {
        if (rawText && rawText.length <= 80 && !rawText.startsWith('<')) {
          return { location: rawText, sourceLabel: '自定义国内源' };
        }
      }
    } catch {
      return null;
    }
    return null;
  }

  if (src === 'pconline') {
    return (await tryPconline()) || (await tryBaidu());
  }

  return (await tryBaidu()) || (await tryPconline());
}

export async function detectPanelExitInfo(
  db: DbAdapter,
  runtime: 'node' | 'cloudflare-workers',
  knownPublicIp?: string
): Promise<PanelExitInfo> {
  const sRows = await db.queryAll<{ key: string; value: string }>(
    `SELECT key, value FROM panel_settings WHERE key IN ('ssh_relay_url', 'cn_geo_source', 'cn_geo_custom_url', 'cn_geo_custom_field')`
  );
  const sMap = new Map(sRows.map((r) => [r.key, r.value]));

  let relayHost = '';
  if (runtime === 'cloudflare-workers') {
    const relayVal = sMap.get('ssh_relay_url') || '';
    if (relayVal) {
      try {
        relayHost = new URL(relayVal).hostname;
      } catch {
        relayHost = '';
      }
    }
  }

  const cnSource = sMap.get('cn_geo_source') || 'baidu';
  const cnCustomUrl = sMap.get('cn_geo_custom_url') || '';
  const cnCustomField = sMap.get('cn_geo_custom_field') || '';

  const cacheKey = `${runtime}::${relayHost}::${knownPublicIp || ''}::${cnSource}::${cnCustomUrl}::${cnCustomField}`;
  if (exitCache && exitCache.key === cacheKey && Date.now() - exitCache.ts < 300_000) {
    return exitCache.data;
  }

  let data: PanelExitInfo = {
    isMainlandChina: false,
    countryCode: '',
    locationText: '',
    exitIp: '',
    source: 'unknown'
  };

  const resolveExitGeo = async (target: string, srcType: 'panel' | 'relay') => {
    const geo = await lookupIpGeo(target);
    if (!geo) return;
    const topVote = geo.votes?.[0];
    let locationText = topVote ? topVote.value : [geo.city, geo.country].filter(Boolean).join(', ');
    let voteSummary = topVote ? `${topVote.count}票: ${topVote.sources.join(', ')}` : '';

    if (geo.isMainlandChina && cnSource !== 'off') {
      const cnGeo = await lookupDomesticIpGeo(geo.ip, {
        source: cnSource,
        customUrl: cnCustomUrl,
        customField: cnCustomField
      });
      if (cnGeo) {
        locationText = cnGeo.location;
        voteSummary = voteSummary ? `${cnGeo.sourceLabel} · 海外${voteSummary}` : cnGeo.sourceLabel;
      }
    }

    data = {
      isMainlandChina: geo.isMainlandChina,
      countryCode: geo.countryCode,
      locationText,
      voteSummary,
      exitIp: geo.ip,
      source: srcType
    };
  };

  if (runtime === 'cloudflare-workers') {
    if (relayHost) await resolveExitGeo(relayHost, 'relay');
  } else {
    const ip = knownPublicIp || (await probePublicIpMulti(4)) || (await probePublicIpMulti(6));
    if (ip) await resolveExitGeo(ip, 'panel');
  }

  exitCache = { key: cacheKey, ts: Date.now(), data };
  return data;
}

export async function runOverseasGfwTcpCheck(host: string, port: number): Promise<GfwBlockCheckResult> {
  const target = host.includes(':') ? `[${host}]:${port}` : `${host}:${port}`;
  try {
    const startRes = await fetch(
      `https://check-host.net/check-tcp?host=${encodeURIComponent(target)}&max_nodes=4`,
      {
        headers: { Accept: 'application/json' },
        signal: AbortSignal.timeout(4000)
      }
    );
    if (!startRes.ok) {
      return {
        performed: false,
        suspectedBlocked: null,
        summary: `被墙检测服务请求失败 (HTTP ${startRes.status})`,
        nodes: []
      };
    }
    const startData = (await startRes.json()) as {
      ok?: number;
      request_id?: string;
      nodes?: Record<string, [string, string, string]>;
    };
    if (!startData.ok || !startData.request_id) {
      return {
        performed: false,
        suspectedBlocked: null,
        summary: '被墙检测服务未返回有效任务 ID',
        nodes: []
      };
    }

    await new Promise((r) => setTimeout(r, 2500));

    const resResp = await fetch(`https://check-host.net/check-result/${startData.request_id}`, {
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(4000)
    });
    if (!resResp.ok) {
      return {
        performed: false,
        suspectedBlocked: null,
        summary: `获取被墙检测结果失败 (HTTP ${resResp.status})`,
        nodes: []
      };
    }
    const rawResults = (await resResp.json()) as Record<
      string,
      Array<{ time?: number; address?: string; error?: string } | null> | null
    >;

    const nodes: GfwCheckNodeResult[] = [];
    for (const [nodeId, arr] of Object.entries(rawResults)) {
      const meta = startData.nodes?.[nodeId];
      const country = meta?.[0]?.toUpperCase() || nodeId.split('.')[0].toUpperCase();
      if (country === 'CN') continue; // Focus on overseas vantage points
      const entry = Array.isArray(arr) ? arr[0] : null;
      if (!entry) continue;
      if (entry.error) {
        nodes.push({ node: nodeId, country, ok: false, error: entry.error });
      } else if (typeof entry.time === 'number') {
        nodes.push({ node: nodeId, country, ok: true, rttMs: Math.round(entry.time * 1000) });
      }
    }

    if (nodes.length === 0) {
      return {
        performed: false,
        suspectedBlocked: null,
        summary: '海外检测节点暂未返回结果，请稍后重试',
        nodes: []
      };
    }

    const okCount = nodes.filter((n) => n.ok).length;
    if (okCount > 0) {
      return {
        performed: true,
        suspectedBlocked: true,
        summary: `海外节点 (${okCount}/${nodes.length}) 可正常连通 ${target}，但当前中国大陆面板机/中继连接无响应，高度疑似该主机或端口已被墙（需更换海外面板机或海外 SSH 中继）。`,
        nodes
      };
    }

    return {
      performed: true,
      suspectedBlocked: false,
      summary: `海外节点 (0/${nodes.length}) 同样无法连通 ${target}，可能是目标主机离线、SSH 服务未启动或防火墙拦截，而非单向被墙。`,
      nodes
    };
  } catch (err) {
    return {
      performed: false,
      suspectedBlocked: null,
      summary: `被墙检测请求异常: ${err instanceof Error ? err.message : String(err)}`,
      nodes: []
    };
  }
}
