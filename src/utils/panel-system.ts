export const PANEL_NAME = 'Blessing运维面板';
export const PANEL_VERSION = '0.1';
export const GITHUB_REPO = 'fucakine/blessing-panel';

export function compareVersions(a: string, b: string): number {
  const pa = a.replace(/^v/i, '').split('.').map((n) => parseInt(n, 10) || 0);
  const pb = b.replace(/^v/i, '').split('.').map((n) => parseInt(n, 10) || 0);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const va = pa[i] || 0;
    const vb = pb[i] || 0;
    if (va > vb) return 1;
    if (va < vb) return -1;
  }
  return 0;
}

export async function updatePanelServicePort(port: number): Promise<{ updatedFiles: string[] }> {
  const fsMod = ['node', 'fs'].join(':');
  const cpMod = ['node', 'child_process'].join(':');
  const fs = (await import(fsMod)) as typeof import('node:fs');
  const { execSync } = (await import(cpMod)) as typeof import('node:child_process');

  const updatedFiles: string[] = [];
  const systemdUnit = '/etc/systemd/system/vps-panel.service';
  if (fs.existsSync(systemdUnit)) {
    let content = fs.readFileSync(systemdUnit, 'utf8');
    if (/^Environment=PORT=\d+/m.test(content)) {
      content = content.replace(/^Environment=PORT=\d+/m, `Environment=PORT=${port}`);
    } else {
      content = content.replace(/(\[Service\]\r?\n)/, `$1Environment=PORT=${port}\n`);
    }
    fs.writeFileSync(systemdUnit, content, 'utf8');
    updatedFiles.push(systemdUnit);
    try {
      execSync('systemctl daemon-reload', { stdio: 'ignore' });
    } catch {
      // ignore if systemd is not active
    }
  }

  const openrcInit = '/etc/init.d/vps-panel';
  if (fs.existsSync(openrcInit)) {
    let content = fs.readFileSync(openrcInit, 'utf8');
    if (/export PORT=\d+/.test(content)) {
      content = content.replace(/export PORT=\d+/g, `export PORT=${port}`);
    } else {
      content = content.replace(/(start_pre\(\)\s*\{\r?\n)/, `$1  export PORT=${port}\n`);
    }
    fs.writeFileSync(openrcInit, content, 'utf8');
    updatedFiles.push(openrcInit);
  }

  try {
    execSync(
      `sh -c 'if command -v firewall-cmd >/dev/null 2>&1 && systemctl is-active --quiet firewalld 2>/dev/null; then firewall-cmd --permanent --add-port=${port}/tcp >/dev/null 2>&1 || true; firewall-cmd --reload >/dev/null 2>&1 || true; fi'`,
      { stdio: 'ignore' }
    );
  } catch {
    // ignore firewalld errors
  }

  return { updatedFiles };
}

export function schedulePanelRestart(exitCurrent = true): void {
  setTimeout(async () => {
    try {
      const cpMod = ['node', 'child_process'].join(':');
      const { spawn } = (await import(cpMod)) as typeof import('node:child_process');
      const child = spawn(
        'sh',
        ['-c', 'systemctl restart vps-panel >/dev/null 2>&1 || rc-service vps-panel restart >/dev/null 2>&1 || true'],
        { detached: true, stdio: 'ignore' }
      );
      child.unref();
    } catch {
      // ignore
    }
    if (exitCurrent) {
      setTimeout(() => process.exit(0), 200);
    }
  }, 300);
}

export interface ReleaseCheckResult {
  ok: boolean;
  repo: string;
  currentVersion: string;
  latestVersion: string | null;
  hasUpdate: boolean;
  releaseName?: string;
  releaseNotes?: string;
  publishedAt?: string;
  htmlUrl?: string;
  downloadUrl?: string;
  message?: string;
}

export async function checkGithubReleaseUpdate(): Promise<ReleaseCheckResult> {
  const apiUrl = `https://api.github.com/repos/${GITHUB_REPO}/releases/latest`;
  const res = await fetch(apiUrl, {
    headers: {
      Accept: 'application/vnd.github+json',
      'User-Agent': `Blessing-Panel/${PANEL_VERSION}`
    },
    signal: AbortSignal.timeout(10_000)
  });

  if (res.status === 404) {
    return {
      ok: true,
      repo: GITHUB_REPO,
      currentVersion: PANEL_VERSION,
      latestVersion: null,
      hasUpdate: false,
      htmlUrl: `https://github.com/${GITHUB_REPO}/releases`,
      message: '当前仓库暂无已发布的 Release 版本'
    };
  }
  if (!res.ok) {
    throw new Error(`GitHub API 返回 HTTP ${res.status}`);
  }

  const data = (await res.json()) as {
    tag_name?: string;
    name?: string;
    body?: string;
    published_at?: string;
    html_url?: string;
    tarball_url?: string;
    assets?: Array<{ name?: string; browser_download_url?: string }>;
  };

  const rawTag = String(data.tag_name || '').trim();
  const latestVersion = rawTag.replace(/^v/i, '');
  const tarAsset = (data.assets || []).find((a) => /\.(tar\.gz|tgz)$/i.test(a.name || ''));
  const downloadUrl =
    tarAsset?.browser_download_url ||
    (rawTag ? `https://github.com/${GITHUB_REPO}/archive/refs/tags/${encodeURIComponent(rawTag)}.tar.gz` : data.tarball_url || '');

  return {
    ok: true,
    repo: GITHUB_REPO,
    currentVersion: PANEL_VERSION,
    latestVersion: latestVersion || null,
    hasUpdate: Boolean(latestVersion && compareVersions(latestVersion, PANEL_VERSION) > 0),
    releaseName: data.name || rawTag,
    releaseNotes: data.body || '',
    publishedAt: data.published_at || '',
    htmlUrl: data.html_url || `https://github.com/${GITHUB_REPO}/releases`,
    downloadUrl
  };
}

export async function performPanelUpgrade(downloadUrl: string): Promise<{ backupPath: string }> {
  const allowed =
    downloadUrl.startsWith(`https://github.com/${GITHUB_REPO}/`) ||
    downloadUrl.startsWith(`https://api.github.com/repos/${GITHUB_REPO}/`) ||
    downloadUrl.startsWith('https://objects.githubusercontent.com/');
  if (!allowed) {
    throw new Error('非法的升级包下载地址');
  }

  const fsMod = ['node', 'fs'].join(':');
  const pathMod = ['node', 'path'].join(':');
  const cpMod = ['node', 'child_process'].join(':');
  const fs = (await import(fsMod)) as typeof import('node:fs');
  const path = (await import(pathMod)) as typeof import('node:path');
  const { execSync } = (await import(cpMod)) as typeof import('node:child_process');

  const appDir = process.cwd();
  const dbPath = process.env.DB_PATH || path.resolve(appDir, 'data/panel.db');
  const ts = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  let backupPath = '';
  if (fs.existsSync(dbPath)) {
    backupPath = `${dbPath}.bak-${ts}`;
    fs.copyFileSync(dbPath, backupPath);
  }

  const tmpArchive = `/tmp/blessing-upgrade-${ts}.tar.gz`;
  const tmpDir = `/tmp/blessing-upgrade-${ts}`;
  fs.mkdirSync(tmpDir, { recursive: true });

  try {
    const res = await fetch(downloadUrl, {
      headers: { 'User-Agent': `Blessing-Panel/${PANEL_VERSION}` },
      redirect: 'follow',
      signal: AbortSignal.timeout(60_000)
    });
    if (!res.ok) {
      throw new Error(`下载升级包失败: HTTP ${res.status}`);
    }
    const buf = Buffer.from(await res.arrayBuffer());
    fs.writeFileSync(tmpArchive, buf);

    execSync(`tar -xzf "${tmpArchive}" -C "${tmpDir}"`, { stdio: 'pipe' });

    let sourceDir = tmpDir;
    if (!fs.existsSync(path.join(sourceDir, 'package.json'))) {
      const entries = fs.readdirSync(tmpDir, { withFileTypes: true }).filter((d) => d.isDirectory());
      if (entries.length === 1 && fs.existsSync(path.join(tmpDir, entries[0].name, 'package.json'))) {
        sourceDir = path.join(tmpDir, entries[0].name);
      } else {
        throw new Error('升级包结构无效：未找到 package.json');
      }
    }

    const skipTop = new Set(['data', 'node_modules', '.node', '.git', '.wrangler']);
    for (const entry of fs.readdirSync(sourceDir, { withFileTypes: true })) {
      if (skipTop.has(entry.name)) continue;
      const srcPath = path.join(sourceDir, entry.name);
      const dstPath = path.join(appDir, entry.name);
      fs.cpSync(srcPath, dstPath, { recursive: true, force: true });
    }

    const nodeBinDir = path.dirname(process.execPath);
    const env = { ...process.env, PATH: `${nodeBinDir}:${process.env.PATH || ''}` };
    const hasPrebuiltDist = fs.existsSync(path.join(sourceDir, 'dist', 'server.js'));
    if (hasPrebuiltDist) {
      execSync('npm install --omit=dev --no-audit --no-fund', { cwd: appDir, env, stdio: 'pipe', timeout: 120_000 });
    } else {
      execSync('npm install --no-audit --no-fund && npm run build:node', { cwd: appDir, env, stdio: 'pipe', timeout: 180_000 });
    }

    return { backupPath };
  } finally {
    fs.rmSync(tmpArchive, { force: true });
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}
