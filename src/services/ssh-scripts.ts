import { aggregateGeoResults, type GeoCandidate, type GeoSourceResult } from '../utils/geo.js';

export const SYSINFO_COMMAND = `sh -c '
OS=$(grep -E "^PRETTY_NAME=" /etc/os-release 2>/dev/null | cut -d= -f2- | tr -d "\\"" || uname -s)
KERNEL=$(uname -r)
ARCH=$(uname -m)
VIRT=$(systemd-detect-virt 2>/dev/null || ([ -f /.dockerenv ] && echo docker) || ([ -f /proc/user_beancounters ] && echo openvz) || echo "")
CORES=$(nproc 2>/dev/null || grep -c "^processor" /proc/cpuinfo 2>/dev/null || echo 1)
CPU_MODEL=$(grep -m1 "model name" /proc/cpuinfo 2>/dev/null | cut -d: -f2- | xargs || lscpu 2>/dev/null | awk -F: "/Model name/ {print \\$2}" | xargs || echo "")
MEM_TOTAL=$(awk "/^MemTotal:/ {printf \\"%d\\", \\$2/1024}" /proc/meminfo 2>/dev/null || free -m 2>/dev/null | awk "/^Mem:/ {print \\$2}" || echo 0)
MEM_AVAIL=$(awk "/^MemAvailable:/ {printf \\"%d\\", \\$2/1024}" /proc/meminfo 2>/dev/null || echo "")
if [ -n "$MEM_AVAIL" ] && [ "$MEM_TOTAL" -gt 0 ] 2>/dev/null; then
  MEM_USED=$((MEM_TOTAL - MEM_AVAIL))
else
  MEM_USED=$(free -m 2>/dev/null | awk "/^Mem:/ {print \\$3}" || echo 0)
fi
DISK=$(df -h / 2>/dev/null | awk "NR==2 {print \\$3 \\"/\\" \\$2 \\" (\\" \\$5 \\")\\"}" || echo "unknown")
IPV6=$(ip -6 addr show scope global 2>/dev/null | awk "/inet6/ {print \\$2}" | cut -d/ -f1 | grep -viE "^(fe80:|fc|fd)" | head -n 1)
NIC_V4=$(ip -4 -o addr show 2>/dev/null | awk "!/ (lo|docker|veth|br-|wg|tun|warp)/ {print \\$4}" | cut -d/ -f1 | tr "\\n" " " | xargs)
OUT_V4=$(curl -4 -fsS --max-time 2 https://4.ipw.cn 2>/dev/null || curl -4 -fsS --max-time 2 https://api4.ipify.org 2>/dev/null || echo "")
OUT_V6=$(curl -6 -fsS --max-time 2 https://6.ipw.cn 2>/dev/null || curl -6 -fsS --max-time 2 https://api6.ipify.org 2>/dev/null || echo "")
UPTIME=$(uptime -p 2>/dev/null || uptime)
XRAY_BIN=$(command -v xray || echo "/usr/local/bin/xray")
if [ -x "$XRAY_BIN" ]; then
  XRAY_VER=$($XRAY_BIN version 2>/dev/null | head -n 1 | awk "{print \\$2}")
  if command -v systemctl >/dev/null 2>&1; then
    if systemctl is-active --quiet xray 2>/dev/null; then XRAY_STATE="running"; else XRAY_STATE="stopped"; fi
  elif command -v rc-service >/dev/null 2>&1; then
    if rc-service xray status >/dev/null 2>&1; then XRAY_STATE="running"; else XRAY_STATE="stopped"; fi
  elif pgrep -x xray >/dev/null 2>&1; then
    XRAY_STATE="running"
  else
    XRAY_STATE="stopped"
  fi
else
  XRAY_VER=""
  XRAY_STATE="not_installed"
fi
NT_BIN=$(command -v nexttrace || echo "/usr/local/bin/nexttrace")
if [ -x "$NT_BIN" ]; then
  NEXTTRACE_VER=$($NT_BIN --version 2>&1 | head -n 1 | sed -r "s/\\x1B\\[[0-9;]*[A-Za-z]//g" | awk "{print \\$2}")
else
  NEXTTRACE_VER=""
fi
echo "OS=$OS"
echo "KERNEL=$KERNEL"
echo "ARCH=$ARCH"
echo "VIRT=$VIRT"
echo "CORES=$CORES"
echo "CPU_MODEL=$CPU_MODEL"
echo "MEM_TOTAL=$MEM_TOTAL"
echo "MEM_USED=$MEM_USED"
echo "DISK=$DISK"
echo "IPV6=$IPV6"
echo "NIC_V4=$NIC_V4"
echo "OUT_V4=$OUT_V4"
echo "OUT_V6=$OUT_V6"
echo "UPTIME=$UPTIME"
echo "XRAY_VER=$XRAY_VER"
echo "XRAY_STATE=$XRAY_STATE"
echo "NEXTTRACE_VER=$NEXTTRACE_VER"
'`;

export function parseSysInfoOutput(stdout: string): {
  os_info: string;
  virt_type: string;
  ipv6: string;
  xray_status: 'running' | 'stopped' | 'not_installed' | 'unknown';
  xray_version: string;
  sys_info: Record<string, string>;
} {
  const map: Record<string, string> = {};
  for (const line of stdout.split(/\r?\n/)) {
    const idx = line.indexOf('=');
    if (idx > 0) {
      map[line.slice(0, idx).trim()] = line.slice(idx + 1).trim();
    }
  }
  const state = map.XRAY_STATE;
  const xray_status =
    state === 'running' || state === 'stopped' || state === 'not_installed' ? state : 'unknown';

  const virtRaw = (map.VIRT || '').toLowerCase();
  const virt_type = virtRaw === 'none' ? 'Physical' : virtRaw ? virtRaw.toUpperCase() : '';

  return {
    os_info: [map.OS, map.ARCH].filter(Boolean).join(' '),
    virt_type,
    ipv6: map.IPV6 || map.OUT_V6 || '',
    xray_status,
    xray_version: map.XRAY_VER || '',
    sys_info: map
  };
}

function isPrivateOrCgnatIpv4(ip: string): boolean {
  const parts = ip.trim().split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [a, b] = parts;
  if (a === 10 || a === 127 || a === 0) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 169 && b === 254) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  return false;
}

export function classifyVpsNetworkTypes(
  sysInfo: Record<string, string>,
  sshHost: string,
  sshPort: number
): {
  ip_type: 'dedicated' | 'nat' | 'shared_out' | 'none';
  ipv6_type: 'dedicated' | 'none';
} {
  const nicV4List = (sysInfo.NIC_V4 || '')
    .split(/\s+/)
    .map((s) => s.trim())
    .filter(Boolean);
  const hasPublicNicV4 = nicV4List.some((ip) => !isPrivateOrCgnatIpv4(ip));
  const outV4 = (sysInfo.OUT_V4 || '').trim();
  const hasAnyV6 = Boolean((sysInfo.IPV6 || '').trim() || (sysInfo.OUT_V6 || '').trim());

  let ip_type: 'dedicated' | 'nat' | 'shared_out' | 'none' = 'none';
  if (hasPublicNicV4) {
    ip_type = 'dedicated';
  } else if (outV4) {
    const connectedViaIpv6 = sshHost.includes(':');
    if (connectedViaIpv6 || (nicV4List.length === 0 && sshPort === 22)) {
      ip_type = 'shared_out';
    } else {
      ip_type = 'nat';
    }
  } else {
    ip_type = 'none';
  }

  return {
    ip_type,
    ipv6_type: hasAnyV6 ? 'dedicated' : 'none'
  };
}

export function buildPkgInstallSnippet(pkgs: string): string {
  return `if command -v apt-get >/dev/null 2>&1; then apt-get update -y && apt-get install -y ${pkgs}; elif command -v dnf >/dev/null 2>&1; then dnf install -y ${pkgs}; elif command -v yum >/dev/null 2>&1; then yum install -y ${pkgs}; elif command -v apk >/dev/null 2>&1; then apk add --no-cache ${pkgs}; elif command -v pacman >/dev/null 2>&1; then pacman -Sy --noconfirm ${pkgs}; elif command -v zypper >/dev/null 2>&1; then zypper --non-interactive install ${pkgs}; fi`;
}

function buildOpenrcXrayInstallSnippet(verTag = ''): string {
  const pathPart = verTag ? `releases/download/${verTag}` : 'releases/latest/download';
  return `ARCH=$(uname -m)
case "$ARCH" in
  x86_64|amd64) XARCH="64" ;;
  aarch64|arm64) XARCH="arm64-v8a" ;;
  armv7l|armhf) XARCH="arm32-v7a" ;;
  i386|i686) XARCH="32" ;;
  *) echo "Unsupported arch: $ARCH" >&2; exit 1 ;;
esac
TMP_ZIP=$(mktemp /tmp/xray.XXXXXX.zip)
TMP_DIR=$(mktemp -d /tmp/xray.XXXXXX)
curl -fsSL "https://github.com/XTLS/Xray-core/${pathPart}/Xray-linux-\${XARCH}.zip" -o "$TMP_ZIP"
unzip -oq "$TMP_ZIP" -d "$TMP_DIR"
install -m 755 "$TMP_DIR/xray" /usr/local/bin/xray
mkdir -p /usr/local/share/xray /usr/local/etc/xray /var/log/xray
[ -f "$TMP_DIR/geoip.dat" ] && cp -f "$TMP_DIR/geoip.dat" /usr/local/share/xray/ || true
[ -f "$TMP_DIR/geosite.dat" ] && cp -f "$TMP_DIR/geosite.dat" /usr/local/share/xray/ || true
[ -f /usr/local/etc/xray/config.json ] || echo "{\\"log\\":{\\"loglevel\\":\\"warning\\"},\\"inbounds\\":[],\\"outbounds\\":[{\\"protocol\\":\\"freedom\\"}]}" > /usr/local/etc/xray/config.json
rm -rf "$TMP_ZIP" "$TMP_DIR"
cat > /etc/init.d/xray << 'RCEOF'
#!/sbin/openrc-run
name="xray"
description="Xray Service"
command="/usr/local/bin/xray"
command_args="run -config /usr/local/etc/xray/config.json"
command_background=true
pidfile="/run/xray.pid"
depend() {
  need net
  after firewall
}
RCEOF
chmod +x /etc/init.d/xray
rc-update add xray default >/dev/null 2>&1 || true
rc-service xray restart`;
}

export function buildXrayActionCommand(action: string, version?: string): string {
  const safeVer = (version || '').replace(/[^a-zA-Z0-9._-]/g, '');
  const verFlag = safeVer ? ` --version ${safeVer}` : '';
  const verTag = safeVer ? (safeVer.startsWith('v') ? safeVer : `v${safeVer}`) : '';
  const ensureDeps = `if ! command -v curl >/dev/null 2>&1 || ! command -v unzip >/dev/null 2>&1; then
  ${buildPkgInstallSnippet('curl unzip ca-certificates')}
fi`;
  switch (action) {
    case 'install':
    case 'update':
    case 'switch_version':
      if (action === 'switch_version' && !safeVer) throw new Error('请指定目标 Xray 版本号');
      return `sh -c 'set -e
${ensureDeps}
if command -v systemctl >/dev/null 2>&1; then
  if ! command -v bash >/dev/null 2>&1; then
    ${buildPkgInstallSnippet('bash')}
  fi
  bash -c "$(curl -L https://github.com/XTLS/Xray-install/raw/main/install-release.sh)" @ install${verFlag}
  systemctl enable xray || true
  systemctl restart xray || true
elif command -v rc-service >/dev/null 2>&1; then
${buildOpenrcXrayInstallSnippet(verTag)}
else
  echo "Unsupported init system (need systemd or OpenRC)" >&2
  exit 1
fi
xray version | head -n 1'`;
    case 'uninstall':
      return `sh -c 'set -e
if command -v systemctl >/dev/null 2>&1; then
  bash -c "$(curl -L https://github.com/XTLS/Xray-install/raw/main/install-release.sh)" @ remove --purge || true
elif command -v rc-service >/dev/null 2>&1; then
  rc-service xray stop >/dev/null 2>&1 || true
  rc-update del xray default >/dev/null 2>&1 || true
  rm -f /etc/init.d/xray /usr/local/bin/xray
  rm -rf /usr/local/etc/xray
fi
echo "Xray uninstalled"'`;
    case 'restart':
      return `sh -c 'set -e
if command -v systemctl >/dev/null 2>&1; then
  systemctl restart xray
  systemctl status xray --no-pager -l | head -n 15
elif command -v rc-service >/dev/null 2>&1; then
  rc-service xray restart
  rc-service xray status
else
  echo "Unsupported init system" >&2
  exit 1
fi'`;
    case 'status':
      return SYSINFO_COMMAND;
    default:
      throw new Error(`Unsupported Xray action: ${action}`);
  }
}

export function buildNexttraceActionCommand(action: string, version?: string): string {
  const safeVer = (version || '').replace(/[^a-zA-Z0-9._-]/g, '');
  const installPython = (verTag: string) => `sh -c 'set -e
if ! command -v python3 >/dev/null 2>&1; then
  ${buildPkgInstallSnippet('python3')}
fi
ARCH=$(uname -m)
case "$ARCH" in
  x86_64|amd64) FILE="nexttrace_linux_amd64" ;;
  aarch64|arm64) FILE="nexttrace_linux_arm64" ;;
  *) echo "Unsupported arch: $ARCH"; exit 1 ;;
esac
python3 - "$FILE" "${verTag}" << "PYEOF"
import sys, urllib.request, os
fname, ver = sys.argv[1], sys.argv[2]
path = f"releases/download/{ver}/{fname}" if ver else f"releases/latest/download/{fname}"
urls = [
    f"https://github.com/nxtrace/NTrace-core/{path}",
    f"https://ghproxy.net/https://github.com/nxtrace/NTrace-core/{path}"
]
last_err = None
for u in urls:
    try:
        req = urllib.request.Request(u, headers={"User-Agent": "curl/8.0"})
        with urllib.request.urlopen(req, timeout=45) as resp, open("/usr/local/bin/nexttrace", "wb") as f:
            while True:
                chunk = resp.read(65536)
                if not chunk:
                    break
                f.write(chunk)
        os.chmod("/usr/local/bin/nexttrace", 0o755)
        sys.exit(0)
    except Exception as e:
        last_err = e
print("Download failed:", last_err, file=sys.stderr)
sys.exit(1)
PYEOF
/usr/local/bin/nexttrace --version 2>&1 | head -n 1'`;

  switch (action) {
    case 'install':
    case 'update':
      return installPython('');
    case 'switch_version':
      if (!safeVer) throw new Error('请指定目标 NextTrace 版本号');
      return installPython(safeVer.startsWith('v') ? safeVer : `v${safeVer}`);
    case 'uninstall':
      return `sh -c 'rm -f /usr/local/bin/nexttrace && echo "NextTrace uninstalled"'`;
    case 'status':
      return `sh -c 'NT_BIN=$(command -v nexttrace || echo "/usr/local/bin/nexttrace"); if [ -x "$NT_BIN" ]; then $NT_BIN --version 2>&1 | head -n 1; else echo "NOT_INSTALLED"; fi'`;
    default:
      throw new Error(`Unsupported NextTrace action: ${action}`);
  }
}

export function toBase64Utf8(str: string): string {
  const bytes = new TextEncoder().encode(str);
  let bin = '';
  for (let i = 0; i < bytes.length; i++) {
    bin += String.fromCharCode(bytes[i]);
  }
  return btoa(bin);
}

export function buildDeployXrayConfigCommand(configJson: string): string {
  const b64 = toBase64Utf8(configJson);
  return `sh -c 'set -e
mkdir -p /usr/local/etc/xray
if [ -f /usr/local/etc/xray/config.json ]; then
  cp /usr/local/etc/xray/config.json /usr/local/etc/xray/config.json.bak
fi
echo "${b64}" | base64 -d > /usr/local/etc/xray/config.json
XRAY_BIN=$(command -v xray || echo "/usr/local/bin/xray")
$XRAY_BIN run -test -config /usr/local/etc/xray/config.json
if command -v systemctl >/dev/null 2>&1; then
  systemctl enable xray >/dev/null 2>&1 || true
  systemctl restart xray
elif command -v rc-service >/dev/null 2>&1; then
  rc-update add xray default >/dev/null 2>&1 || true
  rc-service xray restart
else
  echo "Unsupported init system" >&2
  exit 1
fi
echo "DEPLOY_OK"'`;
}

export function buildGenerateRealityKeyCommand(): string {
  return `sh -c 'XRAY_BIN=$(command -v xray || echo "/usr/local/bin/xray"); $XRAY_BIN x25519'`;
}

export const QUERY_XRAY_STATS_CMD = `sh -c '
XRAY_BIN=$(command -v xray || echo "/usr/local/bin/xray")
$XRAY_BIN api statsquery --server=127.0.0.1:10085 -reset 2>&1
'`;

export const GEO_PROBE_COMMAND = `python3 - << 'PYEOF'
import json, socket, urllib.request
from concurrent.futures import ThreadPoolExecutor

# Force IPv4 resolution first
_orig_getaddrinfo = socket.getaddrinfo
def _ipv4_getaddrinfo(host, port, family=0, type=0, proto=0, flags=0):
    try:
        res = _orig_getaddrinfo(host, port, socket.AF_INET, type, proto, flags)
        if res:
            return res
    except Exception:
        pass
    return _orig_getaddrinfo(host, port, family, type, proto, flags)
socket.getaddrinfo = _ipv4_getaddrinfo

PROVIDERS = [
    ("ip-api.com", "http://ip-api.com/json/?lang=en", "city", "countryCode"),
    ("ipinfo.io", "https://ipinfo.io/json", "city", "country"),
    ("ipwho.is", "https://ipwho.is/", "city", "country_code"),
    ("ipapi.co", "https://ipapi.co/json/", "city", "country_code"),
    ("api.ip.sb", "https://api.ip.sb/geoip", "city", "country_code"),
]

def fetch_one(item):
    name, url, city_k, cc_k = item
    try:
        req = urllib.request.Request(url, headers={"User-Agent": "curl/8.0"})
        with urllib.request.urlopen(req, timeout=5) as resp:
            data = json.loads(resp.read().decode("utf-8", errors="ignore"))
            city = str(data.get(city_k) or "").strip()
            cc = str(data.get(cc_k) or "").strip().upper()
            if city and len(cc) == 2:
                return {"source": name, "city": city, "countryCode": cc, "formatted": f"{city}, {cc}"}
    except Exception:
        pass
    return None

with ThreadPoolExecutor(max_workers=5) as ex:
    results = [r for r in ex.map(fetch_one, PROVIDERS) if r]

print("GEO_JSON=" + json.dumps(results))
PYEOF`;

export function parseGeoProbeOutput(stdout: string): GeoCandidate[] {
  for (const line of stdout.split(/\r?\n/)) {
    if (line.startsWith('GEO_JSON=')) {
      try {
        const items = JSON.parse(line.slice('GEO_JSON='.length)) as GeoSourceResult[];
        return aggregateGeoResults(items);
      } catch {
        return [];
      }
    }
  }
  return [];
}
