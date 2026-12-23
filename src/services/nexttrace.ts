export type RouteTier = '精品线路' | '优化线路' | '普通线路';

export function stripAnsi(str: string): string {
  // eslint-disable-next-line no-control-regex
  return str.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '');
}

export interface IspRouteResult {
  isp: '电信' | '联通' | '移动';
  ip: string;
  tier: RouteTier;
  asnSummary: string;
  raw: string;
}

export interface VpsRouteReport {
  city: string;
  ipVersion?: 'ipv4' | 'ipv6';
  testedAt: string;
  nexttraceVersion: string;
  customArgs: string;
  telecom: IspRouteResult;
  unicom: IspRouteResult;
  mobile: IspRouteResult;
}

export const CHECK_NEXTTRACE_CMD = `bash -c '
NT_BIN=$(command -v nexttrace || echo "/usr/local/bin/nexttrace")
if [ -x "$NT_BIN" ]; then
  $NT_BIN --version 2>&1 | head -n 1
else
  echo "NOT_INSTALLED"
fi
'`;

export const INSTALL_NEXTTRACE_CMD = `bash -c 'set -e
NT_BIN=$(command -v nexttrace || echo "/usr/local/bin/nexttrace")
if [ -x "$NT_BIN" ]; then
  $NT_BIN --version 2>&1 | head -n 1
  exit 0
fi
ARCH=$(uname -m)
case "$ARCH" in
  x86_64|amd64) FILE="nexttrace_linux_amd64" ;;
  aarch64|arm64) FILE="nexttrace_linux_arm64" ;;
  *) echo "Unsupported arch: $ARCH"; exit 1 ;;
esac
python3 - "$FILE" << "PYEOF"
import sys, urllib.request, os, stat
fname = sys.argv[1]
urls = [
    f"https://github.com/nxtrace/NTrace-core/releases/latest/download/{fname}",
    f"https://ghproxy.net/https://github.com/nxtrace/NTrace-core/releases/latest/download/{fname}"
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
/usr/local/bin/nexttrace --version 2>&1 | head -n 1
'`;

export function buildNexttraceTraceCmd(
  ip: string,
  customArgs = '',
  ipVersion: 'ipv4' | 'ipv6' = 'ipv4'
): string {
  // Sanitize customArgs to prevent shell injection while allowing valid CLI flags
  const safeArgs = customArgs.replace(/[^a-zA-Z0-9\s\-_=.,:/]/g, '').trim();
  const flags = safeArgs || `--${ipVersion} -q 1 -M`;
  return `bash -c '
NT_BIN=$(command -v nexttrace || echo "/usr/local/bin/nexttrace")
timeout 25 $NT_BIN ${flags} ${ip} 2>&1 || true
'`;
}

export function classifyRouteOutput(
  isp: '电信' | '联通' | '移动',
  ip: string,
  raw: string
): IspRouteResult {
  const clean = stripAnsi(raw);
  const upper = clean.toUpperCase();
  const asns = Array.from(new Set(upper.match(/AS\d+/g) || []));

  let tier: RouteTier = '普通线路';

  if (isp === '电信') {
    const has4809 = upper.includes('AS4809') || upper.includes('CN2') || /59\.43\./.test(clean);
    const has4134 = upper.includes('AS4134');
    if (has4809 && !has4134) {
      tier = '精品线路'; // CN2 GIA
    } else if (has4809 && has4134) {
      tier = '优化线路'; // CN2 GT
    } else if (upper.includes('AS23764') || upper.includes('CTGNET')) {
      tier = '精品线路';
    } else {
      tier = '普通线路'; // 163 骨干
    }
  } else if (isp === '联通') {
    if (upper.includes('AS9929') || upper.includes('CUII')) {
      tier = '精品线路'; // 联通 A 网
    } else if (upper.includes('AS10099')) {
      tier = '优化线路'; // 联通 CUG
    } else {
      tier = '普通线路'; // AS4837 169 骨干
    }
  } else if (isp === '移动') {
    if (upper.includes('AS58807') || upper.includes('CMIN2')) {
      tier = '精品线路'; // 移动 CMIN2
    } else if (upper.includes('AS58453')) {
      tier = '优化线路'; // 移动 CMI 优化直连
    } else {
      tier = '普通线路'; // AS9808 CMNET
    }
  }

  const asnSummary = asns.length ? asns.slice(0, 6).join(' -> ') : '未识别 ASN';
  return {
    isp,
    ip,
    tier,
    asnSummary,
    raw: raw.trim().slice(0, 8000)
  };
}
