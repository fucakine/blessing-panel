import { Hono } from 'hono';
import type { AppEnv, VpsRecord } from '../types/index.js';
import { generateUuid } from '../utils/crypto.js';
import { mergeDualStackJson } from '../utils/dual-stack.js';
import { logAudit, requireAuth, requireRole } from '../middleware/auth.js';
import { buildSshTarget } from './vps.js';
import {
  buildNexttraceTraceCmd,
  CHECK_NEXTTRACE_CMD,
  classifyRouteOutput,
  INSTALL_NEXTTRACE_CMD,
  stripAnsi,
  type VpsRouteReport
} from '../services/nexttrace.js';

export const routeCheckRoutes = new Hono<AppEnv>();

routeCheckRoutes.use('*', requireAuth);

interface CityRow {
  id: string;
  city: string;
  ct_ip: string;
  cu_ip: string;
  cm_ip: string;
  is_builtin: number;
  updated_at: string;
}

routeCheckRoutes.get('/cities', async (c) => {
  const db = c.get('db');
  const items = await db.queryAll<CityRow>(`SELECT * FROM route_cities ORDER BY is_builtin DESC, city ASC`);
  return c.json({ items });
});

routeCheckRoutes.post('/cities', requireRole('admin', 'operator'), async (c) => {
  const body = await c.req.json<{
    city?: string;
    ct_ip?: string;
    cu_ip?: string;
    cm_ip?: string;
  }>();

  if (!body.city?.trim() || !body.ct_ip?.trim() || !body.cu_ip?.trim() || !body.cm_ip?.trim()) {
    return c.json({ error: '城市名与电信/联通/移动 3 个测试 IP 均为必填项' }, 400);
  }

  const db = c.get('db');
  const now = new Date().toISOString();
  const id = generateUuid();

  await db.execute(
    `INSERT INTO route_cities (id, city, ct_ip, cu_ip, cm_ip, is_builtin, updated_at)
     VALUES (?, ?, ?, ?, ?, 0, ?)
     ON CONFLICT(city) DO UPDATE SET
       ct_ip = excluded.ct_ip,
       cu_ip = excluded.cu_ip,
       cm_ip = excluded.cm_ip,
       updated_at = excluded.updated_at`,
    [id, body.city.trim(), body.ct_ip.trim(), body.cu_ip.trim(), body.cm_ip.trim(), now]
  );

  await logAudit(c, 'route.city_upsert', body.city.trim());
  const items = await db.queryAll<CityRow>(`SELECT * FROM route_cities ORDER BY is_builtin DESC, city ASC`);
  return c.json({ ok: true, items }, 201);
});

routeCheckRoutes.delete('/cities/:id', requireRole('admin', 'operator'), async (c) => {
  const id = c.req.param('id');
  const db = c.get('db');
  const row = await db.queryOne<CityRow>(`SELECT is_builtin FROM route_cities WHERE id = ?`, [id]);
  if (!row) return c.json({ error: '城市不存在' }, 404);
  if (row.is_builtin === 1) return c.json({ error: '内置主要城市不可删除，但可更新 IP' }, 400);
  await db.execute(`DELETE FROM route_cities WHERE id = ?`, [id]);
  return c.json({ ok: true });
});

// Auto-fetch & refresh test IPs from public looking-glass / DNS sources
async function resolveDohIpv4(domain: string): Promise<string | null> {
  try {
    const res = await fetch(`https://dns.alidns.com/resolve?name=${encodeURIComponent(domain)}&type=1`, {
      signal: AbortSignal.timeout(4000)
    });
    if (!res.ok) return null;
    const data = (await res.json()) as { Answer?: Array<{ type: number; data: string }> };
    const a = data.Answer?.find((x) => x.type === 1 && /^\d+\.\d+\.\d+\.\d+$/.test(x.data));
    return a?.data || null;
  } catch {
    return null;
  }
}

routeCheckRoutes.post('/cities/refresh', requireRole('admin', 'operator'), async (c) => {
  const db = c.get('db');
  const now = new Date().toISOString();
  let updatedCount = 0;

  // 1. Try fetching curated looking-glass / speedtest IP feeds (if reachable)
  const dohTargets: Record<string, { ct?: string; cu?: string; cm?: string }> = {
    北京: { ct: 'bj.189.cn', cu: 'bj.10010.com' },
    上海: { ct: 'sh.189.cn', cu: 'sh.10010.com' },
    广州: { ct: 'gd.189.cn', cu: 'gd.10010.com' },
    成都: { ct: 'sc.189.cn' },
    杭州: { ct: 'zj.189.cn' }
  };

  const cities = await db.queryAll<CityRow>(`SELECT * FROM route_cities`);
  for (const row of cities) {
    const targets = dohTargets[row.city];
    let nextCt = row.ct_ip;
    let nextCu = row.cu_ip;
    const nextCm = row.cm_ip;

    if (targets?.ct) {
      const ip = await resolveDohIpv4(targets.ct);
      if (ip) nextCt = ip;
    }
    if (targets?.cu) {
      const ip = await resolveDohIpv4(targets.cu);
      if (ip) nextCu = ip;
    }

    await db.execute(
      `UPDATE route_cities SET ct_ip = ?, cu_ip = ?, cm_ip = ?, updated_at = ? WHERE id = ?`,
      [nextCt, nextCu, nextCm, now, row.id]
    );
    updatedCount += 1;
  }

  await logAudit(c, 'route.cities_refresh', `${updatedCount} cities`);
  const items = await db.queryAll<CityRow>(`SELECT * FROM route_cities ORDER BY is_builtin DESC, city ASC`);
  return c.json({ ok: true, updatedCount, items });
});

routeCheckRoutes.get('/vps/:id/nexttrace', async (c) => {
  const id = c.req.param('id');
  const db = c.get('db');
  const vps = await db.queryOne<VpsRecord>(`SELECT * FROM vps_assets WHERE id = ?`, [id]);
  if (!vps) return c.json({ error: 'VPS 不存在' }, 404);

  const target = await buildSshTarget(vps, c.get('encryptionKey'));
  const res = await c.get('ssh').exec(target, CHECK_NEXTTRACE_CMD, 15_000);
  if (!res.success) {
    return c.json({ installed: false, version: '', error: res.stderr || res.stdout });
  }
  const out = stripAnsi(res.stdout).trim();
  if (!out || out.includes('NOT_INSTALLED')) {
    return c.json({ installed: false, version: '' });
  }
  return c.json({ installed: true, version: out });
});

routeCheckRoutes.post('/vps/:id/run', requireRole('admin', 'operator'), async (c) => {
  const id = c.req.param('id');
  const { cityId, customArgs, ipVersion } = await c.req.json<{
    cityId?: string;
    customArgs?: string;
    ipVersion?: 'ipv4' | 'ipv6';
  }>();
  const ver: 'ipv4' | 'ipv6' = ipVersion === 'ipv6' ? 'ipv6' : 'ipv4';

  const db = c.get('db');
  const vps = await db.queryOne<VpsRecord>(`SELECT * FROM vps_assets WHERE id = ?`, [id]);
  if (!vps) return c.json({ error: 'VPS 不存在' }, 404);

  const cityRow = cityId
    ? await db.queryOne<CityRow>(`SELECT * FROM route_cities WHERE id = ?`, [cityId])
    : await db.queryOne<CityRow>(`SELECT * FROM route_cities ORDER BY is_builtin DESC LIMIT 1`);
  if (!cityRow) return c.json({ error: '未找到目标测试城市' }, 404);

  const target = await buildSshTarget(vps, c.get('encryptionKey'));
  const ssh = c.get('ssh');
  const enc = new TextEncoder();

  const stream = new ReadableStream({
    async start(controller) {
      const sendEvent = (event: Record<string, unknown>) => {
        controller.enqueue(enc.encode(JSON.stringify(event) + '\n'));
      };

      try {
        sendEvent({ type: 'log', message: `[1/4] 检查目标 VPS (${vps.name}) NextTrace 状态...` });
        const chk = await ssh.exec(target, CHECK_NEXTTRACE_CMD, 15_000);
        let ntVersion = stripAnsi(chk.stdout).trim();

        if (!chk.success || !ntVersion || ntVersion.includes('NOT_INSTALLED')) {
          sendEvent({ type: 'log', message: `未检测到 NextTrace，正在自动下载并安装...` });
          const inst = await ssh.exec(target, INSTALL_NEXTTRACE_CMD, 90_000);
          if (!inst.success) {
            sendEvent({ type: 'error', message: `NextTrace 安装失败: ${stripAnsi(inst.stderr || inst.stdout)}` });
            controller.close();
            return;
          }
          ntVersion = stripAnsi(inst.stdout).trim();
          sendEvent({ type: 'log', message: `NextTrace 安装成功: ${ntVersion}`, nexttraceVersion: ntVersion });
        } else {
          sendEvent({ type: 'log', message: `已安装 NextTrace: ${ntVersion}`, nexttraceVersion: ntVersion });
        }

        const argsStr = customArgs?.trim() || `--${ver} -q 1 -M`;
        // Use public mainland China ISP IPv6 backbone targets when testing IPv6
        const ctTarget = ver === 'ipv6' ? '240e:18:10:a00::1' : cityRow.ct_ip;
        const cuTarget = ver === 'ipv6' ? '2408:8000:1010::1' : cityRow.cu_ip;
        const cmTarget = ver === 'ipv6' ? '2409:8000:1010::1' : cityRow.cm_ip;

        sendEvent({ type: 'log', message: `[2/4] 正在测试 [${cityRow.city} · 电信 (${ver.toUpperCase()})] (${ctTarget})...` });
        const ctRes = await ssh.exec(target, buildNexttraceTraceCmd(ctTarget, argsStr, ver), 35_000);
        const telecom = classifyRouteOutput('电信', ctTarget, ctRes.stdout + '\n' + ctRes.stderr);
        sendEvent({ type: 'isp', data: telecom });

        sendEvent({ type: 'log', message: `[3/4] 正在测试 [${cityRow.city} · 联通 (${ver.toUpperCase()})] (${cuTarget})...` });
        const cuRes = await ssh.exec(target, buildNexttraceTraceCmd(cuTarget, argsStr, ver), 35_000);
        const unicom = classifyRouteOutput('联通', cuTarget, cuRes.stdout + '\n' + cuRes.stderr);
        sendEvent({ type: 'isp', data: unicom });

        sendEvent({ type: 'log', message: `[4/4] 正在测试 [${cityRow.city} · 移动 (${ver.toUpperCase()})] (${cmTarget})...` });
        const cmRes = await ssh.exec(target, buildNexttraceTraceCmd(cmTarget, argsStr, ver), 35_000);
        const mobile = classifyRouteOutput('移动', cmTarget, cmRes.stdout + '\n' + cmRes.stderr);
        sendEvent({ type: 'isp', data: mobile });

        const now = new Date().toISOString();
        const report: VpsRouteReport = {
          city: cityRow.city,
          ipVersion: ver,
          testedAt: now,
          nexttraceVersion: ntVersion,
          customArgs: argsStr,
          telecom,
          unicom,
          mobile
        };
        const summaryText = `${ver.toUpperCase()} 电信:${telecom.tier} / 联通:${unicom.tier} / 移动:${mobile.tier}`;
        const mergedRouteJson = mergeDualStackJson(
          vps.route_result_json,
          ver,
          report,
          (o) => Boolean(o.telecom)
        );

        await db.execute(
          `UPDATE vps_assets SET route_status = 'tested', cn_route = ?, route_result_json = ?, updated_at = ? WHERE id = ?`,
          [summaryText, mergedRouteJson, now, vps.id]
        );

        await logAudit(c, 'vps.route_check', vps.name, `${cityRow.city}: ${summaryText}`);
        sendEvent({ type: 'done', report });
      } catch (err) {
        sendEvent({ type: 'error', message: err instanceof Error ? err.message : String(err) });
      } finally {
        controller.close();
      }
    }
  });

  return new Response(stream, {
    status: 200,
    headers: {
      'Content-Type': 'application/x-ndjson; charset=utf-8',
      'Cache-Control': 'no-cache'
    }
  });
});
