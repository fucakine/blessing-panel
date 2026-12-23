-- VPS & Xray Panel Unified SQLite / D1 Schema

CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  username TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'viewer', -- admin | operator | viewer
  enabled INTEGER NOT NULL DEFAULT 1,
  last_login_at TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS vps_assets (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  node_group TEXT DEFAULT '',
  host TEXT NOT NULL,
  ip_type TEXT DEFAULT 'dedicated', -- dedicated | nat
  ipv6 TEXT DEFAULT '',
  ssh_port INTEGER NOT NULL DEFAULT 22,
  ssh_user TEXT NOT NULL DEFAULT 'root',
  auth_type TEXT NOT NULL DEFAULT 'password', -- password | private_key
  encrypted_secret TEXT NOT NULL,
  provider TEXT DEFAULT '',
  provider_url TEXT DEFAULT '',
  region TEXT DEFAULT '',
  os_info TEXT DEFAULT '',
  virt_type TEXT DEFAULT '',
  cn_route TEXT DEFAULT '',
  traffic_quota TEXT DEFAULT '',
  bandwidth TEXT DEFAULT '',
  kyc_required INTEGER NOT NULL DEFAULT 0,
  currency TEXT DEFAULT 'USD',
  price TEXT DEFAULT '',
  billing_cycle TEXT DEFAULT 'monthly',
  payment_day TEXT DEFAULT '',
  expires_at TEXT DEFAULT '',
  tags TEXT DEFAULT '',
  notes TEXT DEFAULT '',
  status TEXT NOT NULL DEFAULT 'unknown', -- online | offline | unknown
  xray_status TEXT NOT NULL DEFAULT 'unknown', -- running | stopped | not_installed | unknown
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
);

CREATE TABLE IF NOT EXISTS software_tasks (
  id TEXT PRIMARY KEY,
  software TEXT NOT NULL DEFAULT 'xray',
  action TEXT NOT NULL, -- install | update | uninstall | restart | status
  target_vps_ids_json TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending', -- pending | running | completed | partial | failed
  results_json TEXT NOT NULL DEFAULT '[]',
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  finished_at TEXT
);

CREATE TABLE IF NOT EXISTS node_templates (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  protocol TEXT NOT NULL, -- vless | vmess | trojan
  transport TEXT NOT NULL DEFAULT 'tcp', -- tcp | ws | grpc
  security TEXT NOT NULL DEFAULT 'reality', -- reality | tls | none
  default_port INTEGER NOT NULL DEFAULT 443,
  template_json TEXT NOT NULL,
  description TEXT DEFAULT '',
  is_builtin INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS deployed_nodes (
  id TEXT PRIMARY KEY,
  vps_id INTEGER NOT NULL,
  template_id TEXT,
  name TEXT NOT NULL,
  protocol TEXT NOT NULL,
  host TEXT NOT NULL,
  port INTEGER NOT NULL,
  credential TEXT NOT NULL, -- UUID or password
  node_params_json TEXT NOT NULL,
  share_uri TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  uplink_bytes INTEGER NOT NULL DEFAULT 0,
  downlink_bytes INTEGER NOT NULL DEFAULT 0,
  stats_updated_at TEXT DEFAULT '',
  deployed_at TEXT NOT NULL,
  FOREIGN KEY (vps_id) REFERENCES vps_assets(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS subscriptions (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  token TEXT NOT NULL UNIQUE,
  user_id TEXT NOT NULL,
  node_ids_json TEXT NOT NULL DEFAULT '[]', -- empty = all enabled nodes
  default_format TEXT NOT NULL DEFAULT 'base64', -- base64 | clash | singbox
  enabled INTEGER NOT NULL DEFAULT 1,
  expires_at TEXT DEFAULT '',
  access_count INTEGER NOT NULL DEFAULT 0,
  last_accessed_at TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS ssl_certificates (
  id TEXT PRIMARY KEY,
  domain TEXT NOT NULL UNIQUE,
  provider TEXT NOT NULL DEFAULT 'custom', -- custom | acme | cloudflare
  status TEXT NOT NULL DEFAULT 'active', -- active | pending | expired | error
  cert_pem TEXT DEFAULT '',
  encrypted_key_pem TEXT DEFAULT '',
  expires_at TEXT DEFAULT '',
  auto_renew INTEGER NOT NULL DEFAULT 1,
  notes TEXT DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS panel_settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS audit_logs (
  id TEXT PRIMARY KEY,
  user_id TEXT,
  username TEXT,
  action TEXT NOT NULL,
  target TEXT DEFAULT '',
  details TEXT DEFAULT '',
  ip TEXT DEFAULT '',
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS route_cities (
  id TEXT PRIMARY KEY,
  city TEXT NOT NULL UNIQUE,
  ct_ip TEXT NOT NULL,
  cu_ip TEXT NOT NULL,
  cm_ip TEXT NOT NULL,
  is_builtin INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS vps_uptime_samples (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  vps_id INTEGER NOT NULL,
  online INTEGER NOT NULL DEFAULT 1,
  cpu_pct REAL DEFAULT 0,
  mem_pct REAL DEFAULT 0,
  rx_bps INTEGER DEFAULT 0,
  tx_bps INTEGER DEFAULT 0,
  created_at TEXT NOT NULL,
  FOREIGN KEY (vps_id) REFERENCES vps_assets(id) ON DELETE CASCADE
);
