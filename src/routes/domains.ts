import { Hono, type Context } from 'hono';
import type { AppEnv } from '../types/index.js';
import { logAudit, requireAuth, requireRole } from '../middleware/auth.js';
import { lookupDomainWhois, resolveRegistrarUrl, type RegistrantContact } from '../services/domain-whois.js';
import {
  extractOrigin,
  getIconSettings,
  isIconCacheExpired,
  refreshOriginIcon,
  type ProviderIconRow
} from '../services/provider-icons.js';

export interface DomainRecord {
  id: number;
  domain: string;
  registrar: string;
  registrar_url: string;
  status: string;
  registered_at: string;
  expires_at: string;
  whois_updated_at: string;
  nameservers_json: string;
  registrant_contact_json: string;
  whois_raw: string;
  last_whois_at: string;
  notes: string;
  created_at: string;
  updated_at: string;
}

export const domainRoutes = new Hono<AppEnv>();

domainRoutes.use('*', requireAuth);

function sanitizeDomain(row: DomainRecord) {
  let nameservers: string[] = [];
  try {
    nameservers = JSON.parse(row.nameservers_json || '[]');
    if (!Array.isArray(nameservers)) nameservers = [];
  } catch {
    nameservers = [];
  }
  let registrantContact: RegistrantContact = {};
  try {
    const parsed = JSON.parse(row.registrant_contact_json || '{}');
    if (parsed && typeof parsed === 'object') registrantContact = parsed as RegistrantContact;
  } catch {
    registrantContact = {};
  }
  return {
    ...row,
    nameservers,
    registrant_contact: registrantContact
  };
}

function normalizeDomainInput(raw: string): string {
  let s = (raw || '').trim().toLowerCase();
  s = s.replace(/^https?:\/\//, '').split('/')[0].split(':')[0];
  return s.replace(/^\.+|\.+$/g, '');
}

function runBackground(c: Context<AppEnv>, p: Promise<unknown>) {
  try {
    if (c.executionCtx && typeof c.executionCtx.waitUntil === 'function') {
      c.executionCtx.waitUntil(p);
      return;
    }
  } catch {
    // Node.js runtime does not have executionCtx
  }
  void p;
}

async function attachRegistrarIcons(c: Context<AppEnv>, rows: DomainRecord[], triggerBgRefresh: boolean) {
  const db = c.get('db');
  const settings = await getIconSettings(db);
  const iconRows = await db.queryAll<ProviderIconRow>(`SELECT * FROM provider_icons`);
  const iconMap = new Map(iconRows.map((r) => [r.cache_key, r]));
  const pendingOrigins = new Map<string, string>();

  const items = rows.map((row) => {
    const base = sanitizeDomain(row);
    const targetUrl = resolveRegistrarUrl(row.registrar, row.registrar_url);
    const origin = targetUrl ? extractOrigin(targetUrl) : '';
    const iconRow = origin ? iconMap.get(origin) : undefined;

    if (triggerBgRefresh && settings.enabled && origin && isIconCacheExpired(iconRow, settings.cacheDays)) {
      pendingOrigins.set(origin, targetUrl);
    }

    return {
      ...base,
      registrar_icon: settings.enabled && iconRow?.status === 'ok' ? iconRow.data_uri : '',
      registrar_icon_bg: iconRow?.bg_mode || 'auto'
    };
  });

  if (pendingOrigins.size > 0) {
    const bgJob = Promise.allSettled(
      Array.from(pendingOrigins.values()).map((url) => refreshOriginIcon(db, url, false))
    );
    runBackground(c, bgJob);
  }

  return items;
}

domainRoutes.get('/', async (c) => {
  const db = c.get('db');
  const rows = await db.queryAll<DomainRecord>(
    `SELECT * FROM domains ORDER BY CASE WHEN expires_at = '' THEN 1 ELSE 0 END, expires_at ASC, id DESC`
  );
  const items = await attachRegistrarIcons(c, rows, true);
  return c.json({ items });
});

domainRoutes.post('/', requireRole('admin', 'operator'), async (c) => {
  const body = await c.req.json<{
    domain?: string;
    registrar?: string;
    registrar_url?: string;
    expires_at?: string;
    notes?: string;
    autoWhois?: boolean;
  }>();

  const domain = normalizeDomainInput(body.domain || '');
  if (!domain || !domain.includes('.')) {
    return c.json({ error: '请输入有效的域名（如 example.com）' }, 400);
  }

  const db = c.get('db');
  const exists = await db.queryOne(`SELECT id FROM domains WHERE domain = ?`, [domain]);
  if (exists) return c.json({ error: '该域名已存在' }, 409);

  let registrar = (body.registrar || '').trim();
  let registrarUrl = resolveRegistrarUrl(registrar, body.registrar_url);
  let status = '';
  let registeredAt = '';
  let expiresAt = (body.expires_at || '').trim();
  let whoisUpdatedAt = '';
  let nameservers: string[] = [];
  let registrantContact: RegistrantContact = {};
  let whoisRaw = '';
  let lastWhoisAt = '';

  if (body.autoWhois !== false) {
    const w = await lookupDomainWhois(domain, c.get('runtime'));
    if (w.ok) {
      if (!registrar && w.registrar) registrar = w.registrar;
      if (!registrarUrl && w.registrarUrl) registrarUrl = w.registrarUrl;
      status = w.status;
      registeredAt = w.registeredAt;
      if (!expiresAt && w.expiresAt) expiresAt = w.expiresAt;
      whoisUpdatedAt = w.whoisUpdatedAt || '';
      nameservers = w.nameservers;
      registrantContact = w.registrantContact || {};
      whoisRaw = w.whoisRaw;
      lastWhoisAt = new Date().toISOString();
    }
  }

  const now = new Date().toISOString();
  const res = await db.execute(
    `INSERT INTO domains
     (domain, registrar, registrar_url, status, registered_at, expires_at, whois_updated_at, nameservers_json, registrant_contact_json, whois_raw, last_whois_at, notes, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      domain,
      registrar,
      registrarUrl,
      status,
      registeredAt,
      expiresAt,
      whoisUpdatedAt,
      JSON.stringify(nameservers),
      JSON.stringify(registrantContact),
      whoisRaw,
      lastWhoisAt,
      (body.notes || '').trim(),
      now,
      now
    ]
  );

  await logAudit(c, 'domain.create', domain);
  const targetIconUrl = resolveRegistrarUrl(registrar, registrarUrl);
  if (targetIconUrl) runBackground(c, refreshOriginIcon(db, targetIconUrl, false));
  const created = await db.queryOne<DomainRecord>(`SELECT * FROM domains WHERE id = ?`, [res.lastInsertRowid]);
  const items = created ? await attachRegistrarIcons(c, [created], false) : [];
  return c.json({ item: items[0] || null }, 201);
});

domainRoutes.put('/:id', requireRole('admin', 'operator'), async (c) => {
  const id = c.req.param('id');
  const db = c.get('db');
  const existing = await db.queryOne<DomainRecord>(`SELECT * FROM domains WHERE id = ?`, [id]);
  if (!existing) return c.json({ error: '域名不存在' }, 404);

  const body = await c.req.json<Record<string, unknown>>();
  const nextDomain = body.domain ? normalizeDomainInput(String(body.domain)) : existing.domain;
  const nextRegistrar = body.registrar !== undefined ? String(body.registrar).trim() : existing.registrar;
  const nextRegUrl =
    body.registrar_url !== undefined
      ? String(body.registrar_url).trim()
      : existing.registrar_url || resolveRegistrarUrl(nextRegistrar);
  const now = new Date().toISOString();

  await db.execute(
    `UPDATE domains SET
      domain = ?, registrar = ?, registrar_url = ?, registered_at = ?, expires_at = ?, notes = ?, updated_at = ?
     WHERE id = ?`,
    [
      nextDomain,
      nextRegistrar,
      nextRegUrl,
      body.registered_at !== undefined ? String(body.registered_at).trim() : existing.registered_at,
      body.expires_at !== undefined ? String(body.expires_at).trim() : existing.expires_at,
      body.notes !== undefined ? String(body.notes).trim() : existing.notes,
      now,
      id
    ]
  );

  await logAudit(c, 'domain.update', nextDomain);
  const targetIconUrl = resolveRegistrarUrl(nextRegistrar, nextRegUrl);
  if (targetIconUrl) runBackground(c, refreshOriginIcon(db, targetIconUrl, false));
  const updated = await db.queryOne<DomainRecord>(`SELECT * FROM domains WHERE id = ?`, [id]);
  const items = updated ? await attachRegistrarIcons(c, [updated], false) : [];
  return c.json({ item: items[0] || null });
});

domainRoutes.post('/:id/whois', requireRole('admin', 'operator'), async (c) => {
  const id = c.req.param('id');
  const db = c.get('db');
  const existing = await db.queryOne<DomainRecord>(`SELECT * FROM domains WHERE id = ?`, [id]);
  if (!existing) return c.json({ error: '域名不存在' }, 404);

  const w = await lookupDomainWhois(existing.domain, c.get('runtime'));
  if (!w.ok) {
    return c.json({ ok: false, error: w.error || 'WHOIS 查询失败' }, 502);
  }

  const now = new Date().toISOString();
  const nextRegistrar = w.registrar || existing.registrar;
  const nextRegUrl = existing.registrar_url || w.registrarUrl || resolveRegistrarUrl(nextRegistrar);
  const nextExpires = w.expiresAt || existing.expires_at;
  const nextRegAt = w.registeredAt || existing.registered_at;

  await db.execute(
    `UPDATE domains SET
      registrar = ?, registrar_url = ?, status = ?, registered_at = ?, expires_at = ?,
      whois_updated_at = ?, nameservers_json = ?, registrant_contact_json = ?, whois_raw = ?, last_whois_at = ?, updated_at = ?
     WHERE id = ?`,
    [
      nextRegistrar,
      nextRegUrl,
      w.status,
      nextRegAt,
      nextExpires,
      w.whoisUpdatedAt || '',
      JSON.stringify(w.nameservers),
      JSON.stringify(w.registrantContact || {}),
      w.whoisRaw,
      now,
      now,
      id
    ]
  );

  await logAudit(c, 'domain.whois_refresh', existing.domain);
  const targetIconUrl = resolveRegistrarUrl(nextRegistrar, nextRegUrl);
  if (targetIconUrl) runBackground(c, refreshOriginIcon(db, targetIconUrl, false));
  const updated = await db.queryOne<DomainRecord>(`SELECT * FROM domains WHERE id = ?`, [id]);
  const items = updated ? await attachRegistrarIcons(c, [updated], false) : [];
  return c.json({ ok: true, item: items[0] || null });
});

domainRoutes.delete('/:id', requireRole('admin', 'operator'), async (c) => {
  const id = c.req.param('id');
  const db = c.get('db');
  await db.execute(`DELETE FROM domains WHERE id = ?`, [id]);
  await logAudit(c, 'domain.delete', id);
  return c.json({ ok: true });
});
