export type RuntimeMode = 'node' | 'cloudflare-workers';

export type UserRole = 'admin' | 'operator' | 'viewer';

export interface UserRecord {
  id: string;
  username: string;
  password_hash: string;
  role: UserRole;
  enabled: number;
  last_login_at: string | null;
  created_at: string;
}

export interface AuthUser {
  id: string;
  username: string;
  role: UserRole;
}

export interface VpsRecord {
  id: number;
  name: string;
  node_group: string;
  host: string;
  ip_type: 'dedicated' | 'nat' | 'shared_out' | 'none';
  ipv6: string;
  ipv6_type?: 'dedicated' | 'none' | 'unknown';
  ssh_port: number;
  ssh_user: string;
  auth_type: 'password' | 'private_key';
  encrypted_secret: string;
  provider: string;
  provider_url: string;
  provider_icon_key?: string;
  region: string;
  os_info: string;
  virt_type: string;
  cn_route: string;
  traffic_quota: string;
  traffic_reset_day?: string;
  traffic_cycle_json?: string;
  bandwidth: string;
  kyc_required: number;
  currency: string;
  price: string;
  billing_cycle: string;
  payment_day: string;
  expires_at: string;
  tags: string;
  notes: string;
  status: 'online' | 'offline' | 'unknown';
  xray_status: 'running' | 'stopped' | 'not_installed' | 'unknown';
  xray_version: string;
  sys_info_json: string;
  geo_candidates_json: string;
  route_status: 'untested' | 'tested';
  route_result_json: string;
  media_status: 'untested' | 'tested';
  media_result_json: string;
  ip_risk_status: 'untested' | 'tested';
  ip_risk_result_json: string;
  agent_token: string;
  agent_status: 'not_installed' | 'online' | 'offline';
  agent_version: string;
  agent_last_seen: string;
  metrics_json: string;
  last_checked_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface SshTarget {
  host: string;
  port: number;
  username: string;
  authType: 'password' | 'private_key';
  secret: string;
}

export interface SshExecResult {
  success: boolean;
  code: number;
  stdout: string;
  stderr: string;
  durationMs: number;
}

export interface SshExecutor {
  readonly mode: 'native-ssh2' | 'http-relay';
  exec(target: SshTarget, command: string, timeoutMs?: number): Promise<SshExecResult>;
}

export interface DbAdapter {
  queryAll<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]>;
  queryOne<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T | null>;
  execute(sql: string, params?: unknown[]): Promise<{ changes: number; lastInsertRowid?: number }>;
  execRaw(sql: string): Promise<void>;
}

export interface AppEnv {
  Bindings: {
    DB?: D1Database;
    JWT_SECRET?: string;
    ENCRYPTION_KEY?: string;
    RUNTIME_ENV?: string;
    ASSETS?: Fetcher;
  };
  Variables: {
    db: DbAdapter;
    ssh: SshExecutor;
    runtime: RuntimeMode;
    jwtSecret: string;
    encryptionKey: string;
    user?: AuthUser;
  };
}
