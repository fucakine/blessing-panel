import type { DbAdapter } from '../types/index.js';
import { generateUuid, hashPassword } from '../utils/crypto.js';

const SCHEMA_STATEMENTS = [
  `CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    username TEXT NOT NULL UNIQUE,
    password_hash TEXT NOT NULL,
    role TEXT NOT NULL DEFAULT 'viewer',
    enabled INTEGER NOT NULL DEFAULT 1,
    last_login_at TEXT,
    created_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS vps_assets (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    node_group TEXT DEFAULT '',
    host TEXT NOT NULL,
    ip_type TEXT DEFAULT 'dedicated',
    ipv6 TEXT DEFAULT '',
    ipv6_type TEXT DEFAULT 'unknown',
    ssh_port INTEGER NOT NULL DEFAULT 22,
    ssh_user TEXT NOT NULL DEFAULT 'root',
    auth_type TEXT NOT NULL DEFAULT 'password',
    encrypted_secret TEXT NOT NULL,
    provider TEXT DEFAULT '',
    provider_url TEXT DEFAULT '',
    provider_icon_key TEXT DEFAULT '',
    region TEXT DEFAULT '',
    os_info TEXT DEFAULT '',
    virt_type TEXT DEFAULT '',
    cn_route TEXT DEFAULT '',
    traffic_quota TEXT DEFAULT '',
    traffic_reset_day TEXT DEFAULT '',
    traffic_cycle_json TEXT DEFAULT '{}',
    bandwidth TEXT DEFAULT '',
    kyc_required INTEGER NOT NULL DEFAULT 0,
    currency TEXT DEFAULT 'USD',
    price TEXT DEFAULT '',
    billing_cycle TEXT DEFAULT 'monthly',
    payment_day TEXT DEFAULT '',
    expires_at TEXT DEFAULT '',
    tags TEXT DEFAULT '',
    notes TEXT DEFAULT '',
    status TEXT NOT NULL DEFAULT 'unknown',
    xray_status TEXT NOT NULL DEFAULT 'unknown',
    xray_version TEXT DEFAULT '',
    sys_info_json TEXT DEFAULT '{}',
    geo_candidates_json TEXT DEFAULT '[]',
    route_status TEXT DEFAULT 'untested',
    route_result_json TEXT DEFAULT '{}',
    media_status TEXT DEFAULT 'untested',
    media_result_json TEXT DEFAULT '{}',
    ip_risk_status TEXT DEFAULT 'untested',
    ip_risk_result_json TEXT DEFAULT '{}',
    agent_token TEXT DEFAULT '',
    agent_status TEXT DEFAULT 'not_installed',
    agent_version TEXT DEFAULT '',
    agent_last_seen TEXT DEFAULT '',
    metrics_json TEXT DEFAULT '{}',
    last_checked_at TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS software_tasks (
    id TEXT PRIMARY KEY,
    software TEXT NOT NULL DEFAULT 'xray',
    action TEXT NOT NULL,
    target_vps_ids_json TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    results_json TEXT NOT NULL DEFAULT '[]',
    created_by TEXT NOT NULL,
    created_at TEXT NOT NULL,
    finished_at TEXT
  )`,
  `CREATE TABLE IF NOT EXISTS node_templates (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    protocol TEXT NOT NULL,
    transport TEXT NOT NULL DEFAULT 'tcp',
    security TEXT NOT NULL DEFAULT 'reality',
    default_port INTEGER NOT NULL DEFAULT 443,
    template_json TEXT NOT NULL,
    description TEXT DEFAULT '',
    is_builtin INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS deployed_nodes (
    id TEXT PRIMARY KEY,
    vps_id INTEGER NOT NULL,
    template_id TEXT,
    name TEXT NOT NULL,
    protocol TEXT NOT NULL,
    host TEXT NOT NULL,
    port INTEGER NOT NULL,
    credential TEXT NOT NULL,
    node_params_json TEXT NOT NULL,
    share_uri TEXT NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 1,
    uplink_bytes INTEGER NOT NULL DEFAULT 0,
    downlink_bytes INTEGER NOT NULL DEFAULT 0,
    stats_updated_at TEXT DEFAULT '',
    deployed_at TEXT NOT NULL,
    FOREIGN KEY (vps_id) REFERENCES vps_assets(id) ON DELETE CASCADE
  )`,
  `CREATE TABLE IF NOT EXISTS subscriptions (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    token TEXT NOT NULL UNIQUE,
    user_id TEXT NOT NULL,
    node_ids_json TEXT NOT NULL DEFAULT '[]',
    default_format TEXT NOT NULL DEFAULT 'base64',
    enabled INTEGER NOT NULL DEFAULT 1,
    expires_at TEXT DEFAULT '',
    access_count INTEGER NOT NULL DEFAULT 0,
    last_accessed_at TEXT,
    created_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS ssl_certificates (
    id TEXT PRIMARY KEY,
    domain TEXT NOT NULL UNIQUE,
    provider TEXT NOT NULL DEFAULT 'custom',
    status TEXT NOT NULL DEFAULT 'active',
    cert_pem TEXT DEFAULT '',
    encrypted_key_pem TEXT DEFAULT '',
    expires_at TEXT DEFAULT '',
    auto_renew INTEGER NOT NULL DEFAULT 1,
    notes TEXT DEFAULT '',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS panel_settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS audit_logs (
    id TEXT PRIMARY KEY,
    user_id TEXT,
    username TEXT,
    action TEXT NOT NULL,
    target TEXT DEFAULT '',
    details TEXT DEFAULT '',
    ip TEXT DEFAULT '',
    created_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS route_cities (
    id TEXT PRIMARY KEY,
    city TEXT NOT NULL UNIQUE,
    ct_ip TEXT NOT NULL,
    cu_ip TEXT NOT NULL,
    cm_ip TEXT NOT NULL,
    is_builtin INTEGER NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS vps_uptime_samples (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    vps_id INTEGER NOT NULL,
    online INTEGER NOT NULL DEFAULT 1,
    cpu_pct REAL DEFAULT 0,
    mem_pct REAL DEFAULT 0,
    rx_bps INTEGER DEFAULT 0,
    tx_bps INTEGER DEFAULT 0,
    created_at TEXT NOT NULL,
    FOREIGN KEY (vps_id) REFERENCES vps_assets(id) ON DELETE CASCADE
  )`,
  `CREATE TABLE IF NOT EXISTS provider_icons (
    cache_key TEXT PRIMARY KEY,
    origin TEXT DEFAULT '',
    data_uri TEXT DEFAULT '',
    source_type TEXT NOT NULL DEFAULT 'auto',
    source_url TEXT DEFAULT '',
    bg_mode TEXT NOT NULL DEFAULT 'auto',
    status TEXT NOT NULL DEFAULT 'none',
    error_msg TEXT DEFAULT '',
    updated_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS domains (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    domain TEXT NOT NULL UNIQUE,
    registrar TEXT DEFAULT '',
    registrar_url TEXT DEFAULT '',
    status TEXT DEFAULT '',
    registered_at TEXT DEFAULT '',
    expires_at TEXT DEFAULT '',
    whois_updated_at TEXT DEFAULT '',
    nameservers_json TEXT DEFAULT '[]',
    registrant_contact_json TEXT DEFAULT '{}',
    whois_raw TEXT DEFAULT '',
    last_whois_at TEXT DEFAULT '',
    notes TEXT DEFAULT '',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`
];

let initialized = false;

export async function ensureDatabaseInitialized(db: DbAdapter): Promise<void> {
  if (initialized) return;

  for (const stmt of SCHEMA_STATEMENTS) {
    await db.execute(stmt);
  }

  // Migrate legacy TEXT id on vps_assets to INTEGER AUTOINCREMENT if needed
  const vpsCols = await db.queryAll<{ name: string; type: string }>(`PRAGMA table_info(vps_assets)`);
  const idCol = vpsCols.find((col) => col.name === 'id');
  if (idCol && idCol.type.toUpperCase() === 'TEXT') {
    await db.execRaw(`
      PRAGMA foreign_keys = OFF;
      CREATE TABLE vps_assets_new (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL,
        host TEXT NOT NULL,
        ssh_port INTEGER NOT NULL DEFAULT 22,
        ssh_user TEXT NOT NULL DEFAULT 'root',
        auth_type TEXT NOT NULL DEFAULT 'password',
        encrypted_secret TEXT NOT NULL,
        provider TEXT DEFAULT '',
        region TEXT DEFAULT '',
        os_info TEXT DEFAULT '',
        price TEXT DEFAULT '',
        billing_cycle TEXT DEFAULT 'monthly',
        expires_at TEXT DEFAULT '',
        tags TEXT DEFAULT '',
        notes TEXT DEFAULT '',
        status TEXT NOT NULL DEFAULT 'unknown',
        xray_status TEXT NOT NULL DEFAULT 'unknown',
        xray_version TEXT DEFAULT '',
        sys_info_json TEXT DEFAULT '{}',
        last_checked_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      INSERT INTO vps_assets_new (
        name, host, ssh_port, ssh_user, auth_type, encrypted_secret,
        provider, region, os_info, price, billing_cycle, expires_at,
        tags, notes, status, xray_status, xray_version, sys_info_json,
        last_checked_at, created_at, updated_at
      )
      SELECT
        name, host, ssh_port, ssh_user, auth_type, encrypted_secret,
        provider, region, os_info, price, billing_cycle, expires_at,
        tags, notes, status, xray_status, xray_version, sys_info_json,
        last_checked_at, created_at, updated_at
      FROM vps_assets;
      DROP TABLE vps_assets;
      ALTER TABLE vps_assets_new RENAME TO vps_assets;
      PRAGMA foreign_keys = ON;
    `);
  }

  // Ensure new asset columns exist on existing databases
  const currentVpsCols = await db.queryAll<{ name: string }>(`PRAGMA table_info(vps_assets)`);
  const existingNames = new Set(currentVpsCols.map((c) => c.name));
  const extraVpsColumns: Array<[string, string]> = [
    ['node_group', "TEXT DEFAULT ''"],
    ['ip_type', "TEXT DEFAULT 'dedicated'"],
    ['ipv6', "TEXT DEFAULT ''"],
    ['ipv6_type', "TEXT DEFAULT 'unknown'"],
    ['virt_type', "TEXT DEFAULT ''"],
    ['cn_route', "TEXT DEFAULT ''"],
    ['traffic_quota', "TEXT DEFAULT ''"],
    ['traffic_reset_day', "TEXT DEFAULT ''"],
    ['traffic_cycle_json', "TEXT DEFAULT '{}'"],
    ['bandwidth', "TEXT DEFAULT ''"],
    ['kyc_required', 'INTEGER NOT NULL DEFAULT 0'],
    ['currency', "TEXT DEFAULT 'USD'"],
    ['payment_day', "TEXT DEFAULT ''"],
    ['geo_candidates_json', "TEXT DEFAULT '[]'"],
    ['route_status', "TEXT DEFAULT 'untested'"],
    ['route_result_json', "TEXT DEFAULT '{}'"],
    ['media_status', "TEXT DEFAULT 'untested'"],
    ['media_result_json', "TEXT DEFAULT '{}'"],
    ['ip_risk_status', "TEXT DEFAULT 'untested'"],
    ['ip_risk_result_json', "TEXT DEFAULT '{}'"],
    ['provider_url', "TEXT DEFAULT ''"],
    ['provider_icon_key', "TEXT DEFAULT ''"],
    ['agent_token', "TEXT DEFAULT ''"],
    ['agent_status', "TEXT DEFAULT 'not_installed'"],
    ['agent_version', "TEXT DEFAULT ''"],
    ['agent_last_seen', "TEXT DEFAULT ''"],
    ['metrics_json', "TEXT DEFAULT '{}'"]
  ];
  for (const [colName, colDef] of extraVpsColumns) {
    if (!existingNames.has(colName)) {
      await db.execute(`ALTER TABLE vps_assets ADD COLUMN ${colName} ${colDef}`);
    }
  }

  // Ensure traffic stats columns exist on deployed_nodes
  const nodeCols = await db.queryAll<{ name: string }>(`PRAGMA table_info(deployed_nodes)`);
  const existingNodeCols = new Set(nodeCols.map((c) => c.name));
  const extraNodeColumns: Array<[string, string]> = [
    ['uplink_bytes', 'INTEGER NOT NULL DEFAULT 0'],
    ['downlink_bytes', 'INTEGER NOT NULL DEFAULT 0'],
    ['stats_updated_at', "TEXT DEFAULT ''"]
  ];
  for (const [colName, colDef] of extraNodeColumns) {
    if (!existingNodeCols.has(colName)) {
      await db.execute(`ALTER TABLE deployed_nodes ADD COLUMN ${colName} ${colDef}`);
    }
  }

  // Ensure bg_mode column exists on provider_icons
  const iconCols = await db.queryAll<{ name: string }>(`PRAGMA table_info(provider_icons)`);
  if (!iconCols.some((c) => c.name === 'bg_mode')) {
    await db.execute(`ALTER TABLE provider_icons ADD COLUMN bg_mode TEXT NOT NULL DEFAULT 'auto'`);
  }

  // Ensure whois_updated_at and registrant_contact_json exist on domains
  const domainCols = await db.queryAll<{ name: string }>(`PRAGMA table_info(domains)`);
  const existingDomainCols = new Set(domainCols.map((c) => c.name));
  const extraDomainColumns: Array<[string, string]> = [
    ['whois_updated_at', "TEXT DEFAULT ''"],
    ['registrant_contact_json', "TEXT DEFAULT '{}'"]
  ];
  for (const [colName, colDef] of extraDomainColumns) {
    if (!existingDomainCols.has(colName)) {
      await db.execute(`ALTER TABLE domains ADD COLUMN ${colName} ${colDef}`);
    }
  }

  const now = new Date().toISOString();

  // Seed default admin if no users exist
  const userCount = await db.queryOne<{ cnt: number }>('SELECT COUNT(*) as cnt FROM users');
  if (!userCount || userCount.cnt === 0) {
    const defaultHash = await hashPassword('admin123');
    await db.execute(
      `INSERT INTO users (id, username, password_hash, role, enabled, created_at) VALUES (?, ?, ?, ?, ?, ?)`,
      [generateUuid(), 'admin', defaultHash, 'admin', 1, now]
    );
  }

  // Seed built-in Xray node templates if empty
  const tplCount = await db.queryOne<{ cnt: number }>('SELECT COUNT(*) as cnt FROM node_templates');
  if (!tplCount || tplCount.cnt === 0) {
    const builtins = [
      {
        id: 'tpl-vless-reality',
        name: 'VLESS + Vision + Reality (推荐)',
        protocol: 'vless',
        transport: 'tcp',
        security: 'reality',
        default_port: 443,
        description: '免证书抗封锁方案，使用 XTLS-Vision 与 Reality 伪装目标域名。',
        template_json: JSON.stringify({
          sni: 'www.fastly.com',
          dest: 'www.fastly.com:443',
          fingerprint: 'chrome',
          flow: 'xtls-rprx-vision',
          shortId: '',
          publicKey: '',
          privateKey: ''
        })
      },
      {
        id: 'tpl-vless-ws-tls',
        name: 'VLESS + WebSocket + TLS (CDN 兼容)',
        protocol: 'vless',
        transport: 'ws',
        security: 'tls',
        default_port: 443,
        description: '适合套 Cloudflare CDN 或 Nginx 反代的 WebSocket 节点。',
        template_json: JSON.stringify({
          path: '/vless-ws',
          sni: '',
          fingerprint: 'chrome',
          allowInsecure: false
        })
      },
      {
        id: 'tpl-vmess-ws',
        name: 'VMess + WebSocket',
        protocol: 'vmess',
        transport: 'ws',
        security: 'none',
        default_port: 8080,
        description: '通用 VMess WebSocket 节点，可配合 Nginx/Caddy 反代 TLS。',
        template_json: JSON.stringify({
          path: '/vmess-ws',
          alterId: 0
        })
      },
      {
        id: 'tpl-trojan-tls',
        name: 'Trojan + TLS',
        protocol: 'trojan',
        transport: 'tcp',
        security: 'tls',
        default_port: 443,
        description: '经典 Trojan TLS 协议，需配置有效域名与 SSL 证书。',
        template_json: JSON.stringify({
          sni: '',
          certPath: '/etc/ssl/panel/fullchain.pem',
          keyPath: '/etc/ssl/panel/privkey.pem',
          allowInsecure: false
        })
      }
    ];

    for (const tpl of builtins) {
      await db.execute(
        `INSERT INTO node_templates (id, name, protocol, transport, security, default_port, template_json, description, is_builtin, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?)`,
        [tpl.id, tpl.name, tpl.protocol, tpl.transport, tpl.security, tpl.default_port, tpl.template_json, tpl.description, now]
      );
    }
  }

  // Seed default panel settings
  const defaultSettings: Record<string, string> = {
    panel_title: 'Blessing运维面板',
    allow_registration: 'false',
    session_ttl_hours: '168',
    ssh_relay_url: '',
    ssh_relay_token: '',
    default_sub_domain: '',
    ssl_auto_renew: 'true',
    acme_email: '',
    provider_icon_enabled: 'true',
    provider_icon_cache_days: '30',
    cn_geo_source: 'baidu',
    cn_geo_custom_url: '',
    cn_geo_custom_field: ''
  };

  for (const [k, v] of Object.entries(defaultSettings)) {
    await db.execute(
      `INSERT OR IGNORE INTO panel_settings (key, value, updated_at) VALUES (?, ?, ?)`,
      [k, v, now]
    );
  }

  // Seed mainland China major cities for NextTrace 3-ISP route testing
  const cityCount = await db.queryOne<{ cnt: number }>('SELECT COUNT(*) as cnt FROM route_cities');
  if (!cityCount || cityCount.cnt === 0) {
    const builtinCities = [
      { id: 'city-bj', city: '北京', ct_ip: '219.141.136.10', cu_ip: '202.106.0.20', cm_ip: '221.130.33.52' },
      { id: 'city-sh', city: '上海', ct_ip: '202.96.209.5', cu_ip: '210.22.70.3', cm_ip: '211.136.112.50' },
      { id: 'city-gz', city: '广州', ct_ip: '202.96.128.86', cu_ip: '210.21.196.6', cm_ip: '211.136.192.6' },
      { id: 'city-sz', city: '深圳', ct_ip: '202.96.134.133', cu_ip: '221.4.66.66', cm_ip: '221.179.38.7' },
      { id: 'city-hz', city: '杭州', ct_ip: '202.101.172.35', cu_ip: '221.12.1.227', cm_ip: '211.140.13.188' },
      { id: 'city-cd', city: '成都', ct_ip: '61.139.2.69', cu_ip: '119.6.6.6', cm_ip: '211.137.96.205' },
      { id: 'city-nj', city: '南京', ct_ip: '218.2.135.1', cu_ip: '221.6.4.66', cm_ip: '221.131.143.69' },
      { id: 'city-wh', city: '武汉', ct_ip: '202.103.24.68', cu_ip: '218.104.111.114', cm_ip: '211.137.58.20' }
    ];
    for (const c of builtinCities) {
      await db.execute(
        `INSERT INTO route_cities (id, city, ct_ip, cu_ip, cm_ip, is_builtin, updated_at) VALUES (?, ?, ?, ?, ?, 1, ?)`,
        [c.id, c.city, c.ct_ip, c.cu_ip, c.cm_ip, now]
      );
    }
  }

  initialized = true;
}
