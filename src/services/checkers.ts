import { stripAnsi } from './nexttrace.js';
import { buildPkgInstallSnippet } from './ssh-scripts.js';

export type IpVersion = 'ipv4' | 'ipv6';

export interface MediaSummaryItem {
  platform: string;
  category?: 'media' | 'ai' | 'cdn';
  status: string; // 解锁 | 仅自制 | 未解锁 | 未知
  region?: string;
}

export interface MediaCheckReport {
  testedAt: string;
  ipVersion: IpVersion;
  scriptName: string;
  items: MediaSummaryItem[];
  raw: string;
  rawUnfiltered?: string;
}

export interface IpRiskReport {
  testedAt: string;
  ipVersion: IpVersion;
  scriptName: string;
  score: number | null;
  riskLevel: '极低风险' | '低风险' | '中等风险' | '高风险' | '未知';
  usageType: string;
  isp: string;
  raw: string;
  rawUnfiltered?: string;
}

export const MEDIA_SCRIPTS = [
  { id: 'lmc999', name: 'lmc999/RegionRestrictionCheck (经典推荐)' },
  { id: '1stream', name: '1-stream/RegionRestrictionCheck (OneStream 分支)' },
  { id: 'unlocktest', name: 'HsukqiLee/MediaUnlockTest (Go 极速版)' }
] as const;

export const IP_RISK_SCRIPTS = [
  { id: 'ipquality', name: 'xykt/IPQuality (IP.Check.Place 权威体检)' },
  { id: 'multisource', name: 'Multi-Source Fast Check (内置多源极速评估)' },
  { id: 'ecs_ip', name: 'spiritLHLS/ecs-ip (融合怪 IP 质量模块)' }
] as const;

const AD_PATTERNS: RegExp[] = [
  /t\.me\//i,
  /telegram/i,
  /频道|交流群|电报群|通知群|qq群|微信群|公众号/i,
  /赞助|sponsor|advert|promo|promotion|推广|广告|优惠码|aff=|ref=|invite/i,
  /欢迎关注|欢迎订阅|一键脚本.*blog|项目地址[:：]?\s*https?:\/\//i,
  /github\.com\/(lmc999|1-stream|xykt|spiritLHLS|HsukqiLee)/i,
  /lisahost|ig-music|了解详情|请访问网站|价格低至|双ISP原生住宅/i,
  /★.*★|👉\s*网站/i,
  /^\s*Copyright\b/i,
  /^\s*Powered\s+by\b/i
];

const AD_BLOCK_HINT =
  /lisahost|ig-music|了解详情|请访问网站|价格低至|双ISP|网站[:：]|https?:\/\/|t\.me\/|telegram|赞助|sponsor|推广|广告|优惠|USD\s*\d|★.*★|👉/i;

export function cleanScriptOutput(raw: string): string {
  const lines = raw.split(/\r?\n/);

  // Pass 1: Remove ==== ... ==== banner blocks that contain promotional/ad content
  const withoutAdBlocks: string[] = [];
  let i = 0;
  while (i < lines.length) {
    const plain = stripAnsi(lines[i]).trim();
    if (/^={10,}$/.test(plain)) {
      let j = i + 1;
      const blockLines: string[] = [];
      while (j < lines.length && !/^={10,}$/.test(stripAnsi(lines[j]).trim()) && j - i < 25) {
        blockLines.push(lines[j]);
        j++;
      }
      if (j < lines.length && /^={10,}$/.test(stripAnsi(lines[j]).trim())) {
        const blockText = blockLines.map((l) => stripAnsi(l)).join('\n');
        if (AD_BLOCK_HINT.test(blockText)) {
          // Skip entire ==== ad block ==== (including closing ====)
          i = j + 1;
          continue;
        }
      }
    }
    withoutAdBlocks.push(lines[i]);
    i++;
  }

  // Pass 2: Line-level ad filter & collapse extra blank lines
  const kept: string[] = [];
  let blankStreak = 0;
  for (const line of withoutAdBlocks) {
    const plain = stripAnsi(line).trim();
    if (!plain) {
      blankStreak += 1;
      if (blankStreak <= 1 && kept.length > 0) {
        kept.push('');
      }
      continue;
    }
    if (AD_PATTERNS.some((p) => p.test(plain))) {
      continue;
    }
    blankStreak = 0;
    kept.push(line);
  }

  return kept.join('\n').trim();
}

export function buildMediaCheckCommand(scriptId = 'lmc999', ipVersion: IpVersion = 'ipv4'): string {
  const modeNum = ipVersion === 'ipv6' ? '6' : '4';

  if (scriptId === 'unlocktest') {
    return `sh -s << 'OUTER_EOF'
if ! command -v python3 >/dev/null 2>&1; then
  (${buildPkgInstallSnippet('python3')}) >/dev/null 2>&1 || true
fi
ARCH=$(uname -m)
case "$ARCH" in
  x86_64|amd64) BIN="unlock-test_linux_amd64" ;;
  aarch64|arm64) BIN="unlock-test_linux_arm64" ;;
  *) BIN="unlock-test_linux_amd64" ;;
esac
TMP_BIN=$(mktemp /tmp/ut.XXXXXX)
python3 - "$TMP_BIN" "$BIN" << 'PYEOF'
import sys, urllib.request
urls = [
    f"https://github.com/HsukqiLee/MediaUnlockTest/releases/latest/download/{sys.argv[2]}",
    f"https://ghfast.top/https://github.com/HsukqiLee/MediaUnlockTest/releases/latest/download/{sys.argv[2]}"
]
for u in urls:
    try:
        req = urllib.request.Request(u, headers={"User-Agent": "curl/8.0"})
        with urllib.request.urlopen(req, timeout=20) as r, open(sys.argv[1], "wb") as f:
            f.write(r.read())
        sys.exit(0)
    except Exception:
        pass
sys.exit(1)
PYEOF
if [ -s "$TMP_BIN" ]; then
  chmod +x "$TMP_BIN"
  timeout 60 "$TMP_BIN" -m ${modeNum} -u 2>&1 || true
  rm -f "$TMP_BIN"
else
  echo "Failed to download MediaUnlockTest"
  exit 1
fi
OUTER_EOF`;
  }

  const repoPath =
    scriptId === '1stream'
      ? '1-stream/RegionRestrictionCheck/main/check.sh'
      : 'lmc999/RegionRestrictionCheck/main/check.sh';

  return `sh -s << 'OUTER_EOF'
if ! command -v curl >/dev/null 2>&1 || ! command -v python3 >/dev/null 2>&1 || ! command -v bash >/dev/null 2>&1; then
  (${buildPkgInstallSnippet('curl python3 bash')}) >/dev/null 2>&1 || true
fi
SCRIPT=$(mktemp /tmp/rrc.XXXXXX.sh)
python3 - "$SCRIPT" "${repoPath}" << 'PYEOF'
import sys, urllib.request
repo = sys.argv[2]
urls = [
    f"https://raw.githubusercontent.com/{repo}",
    f"https://cdn.jsdelivr.net/gh/{repo.replace('/main/', '@main/')}",
    f"https://ghfast.top/https://raw.githubusercontent.com/{repo}"
]
for u in urls:
    try:
        req = urllib.request.Request(u, headers={"User-Agent": "curl/8.0"})
        with urllib.request.urlopen(req, timeout=12) as r, open(sys.argv[1], "wb") as f:
            f.write(r.read())
        sys.exit(0)
    except Exception:
        pass
sys.exit(1)
PYEOF
if [ -s "$SCRIPT" ]; then
  chmod +x "$SCRIPT"
  timeout 90 bash -c "printf '0\n' | bash '$SCRIPT' -M ${modeNum}" 2>&1 || true
  rm -f "$SCRIPT"
else
  echo "Failed to download RegionRestrictionCheck"
  exit 1
fi
OUTER_EOF`;
}

export function parseMediaCheckOutput(
  raw: string,
  scriptId = 'lmc999',
  ipVersion: IpVersion = 'ipv4'
): MediaCheckReport {
  const cleanedRaw = cleanScriptOutput(raw);
  const plain = stripAnsi(cleanedRaw);
  const lines = plain.split(/\r?\n|\r/).map((l) => l.trim()).filter(Boolean);

  const findLine = (patterns: RegExp[]): string => {
    for (const p of patterns) {
      for (const line of lines) {
        if (p.test(line)) return line;
      }
    }
    return '';
  };

  const findPlatform = (patterns: RegExp[]): { status: string; region?: string } => {
    const line = findLine(patterns);
    if (!line) return { status: '未知' };
    const lower = line.toLowerCase();
    const regionMatch =
      line.match(/\(\s*Region:\s*([A-Z]{2})\s*\)/i) ||
      line.match(/:\s*([A-Z]{2})(?:\s|$|\(|\[)/);
    const region = regionMatch?.[1]?.toUpperCase();
    if (/\boriginals\b/i.test(line) || line.includes('仅限自制') || line.includes('仅自制')) {
      return { status: '仅自制', region };
    }
    if (lower.includes('yes') || line.includes('解锁')) {
      return { status: '解锁', region };
    }
    if (
      lower.includes('no') ||
      lower.includes('failed') ||
      line.includes('未解锁') ||
      line.includes('不支持')
    ) {
      return { status: '未解锁', region };
    }
    if (region) return { status: '解锁', region };
    return { status: '未知' };
  };

  const parseCdnNode = (patterns: RegExp[]): { status: string; region?: string } => {
    const line = findLine(patterns);
    if (!line) return { status: '未知' };
    if (/failed|not found|no\b/i.test(line)) return { status: '未命中' };
    const m = line.match(/:\s*\[([A-Za-z0-9_-]+)\]/);
    if (m) return { status: '解锁', region: m[1] };
    return { status: '解锁' };
  };

  const nf = findPlatform([/^Netflix\b/i]);
  const ytRaw = findPlatform([/^YouTube Premium\b/i, /^YouTube\s*:/i]);
  const yt = ytRaw.status === '未解锁' ? { status: '无会员' } : ytRaw;
  const dp = findPlatform([/^Disney\+/i]);
  const tt = findPlatform([/^TikTok\b/i]);

  const gpt = findPlatform([/^ChatGPT\b/i, /^OpenAI\b/i]);
  const claude = findPlatform([/^Claude\b/i]);
  const gemini = findPlatform([/^Google Gemini\b/i, /^Gemini\b/i]);

  const ytCdn = parseCdnNode([/^YouTube CDN\b/i]);
  const nfCdn = parseCdnNode([/^Netflix Preferred CDN\b/i]);
  const gSearchRaw = findPlatform([/^Google Search CAPTCHA Free\b/i, /^Google Search\b/i]);
  const gSearch = {
    status: gSearchRaw.status === '解锁' ? '是' : gSearchRaw.status === '未解锁' ? '需验证' : '未知'
  };

  const meta = MEDIA_SCRIPTS.find((s) => s.id === scriptId);
  return {
    testedAt: new Date().toISOString(),
    ipVersion,
    scriptName: meta ? meta.name : scriptId,
    items: [
      { platform: 'NF', category: 'media', ...nf },
      { platform: 'YT', category: 'media', ...yt },
      { platform: 'D+', category: 'media', ...dp },
      { platform: 'TT', category: 'media', ...tt },
      { platform: 'GPT', category: 'ai', ...gpt },
      { platform: 'Claude', category: 'ai', ...claude },
      { platform: 'Gemini', category: 'ai', ...gemini },
      { platform: 'YT-CDN', category: 'cdn', ...ytCdn },
      { platform: 'NF-CDN', category: 'cdn', ...nfCdn },
      { platform: 'Google免验证', category: 'cdn', ...gSearch }
    ],
    raw: cleanedRaw.slice(0, 14000),
    rawUnfiltered: raw.trim().slice(0, 16000)
  };
}

function buildMultisourcePython(ipVersion: IpVersion): string {
  const afLine = ipVersion === 'ipv6' ? 'socket.AF_INET6' : 'socket.AF_INET';
  const ipLookupUrl = ipVersion === 'ipv6' ? 'https://api64.ipify.org?format=json' : 'https://api.ipify.org?format=json';
  return `python3 - << 'PYEOF'
import json, socket, urllib.request
from concurrent.futures import ThreadPoolExecutor

_orig = socket.getaddrinfo
def _force_family(h, p, f=0, t=0, pr=0, fl=0):
    try:
        r = _orig(h, p, ${afLine}, t, pr, fl)
        if r: return r
    except Exception: pass
    return _orig(h, p, f, t, pr, fl)
socket.getaddrinfo = _force_family

def get_json(url):
    try:
        req = urllib.request.Request(url, headers={"User-Agent": "curl/8.0"})
        with urllib.request.urlopen(req, timeout=6) as r:
            return json.loads(r.read().decode("utf-8", errors="ignore"))
    except Exception:
        return {}

ext_ip = get_json("${ipLookupUrl}").get("ip", "")
with ThreadPoolExecutor(max_workers=3) as ex:
    q = f"?q={ext_ip}" if ext_ip else ""
    f_ipapi = ex.submit(get_json, f"http://ip-api.com/json/{ext_ip}?fields=status,country,city,isp,org,as,proxy,hosting,query")
    f_ipinfo = ex.submit(get_json, f"https://ipinfo.io/{ext_ip}/json" if ext_ip else "https://ipinfo.io/json")
    f_ipapi_is = ex.submit(get_json, f"https://api.ipapi.is/{q}")
    ip_info = f_ipapi.result()
    ipinfo = f_ipinfo.result()
    ipapi_is = f_ipapi_is.result()

abuser = ipapi_is.get("company") if isinstance(ipapi_is.get("company"), dict) else {}
dc = ipapi_is.get("is_datacenter", ip_info.get("hosting", False))
proxy = ipapi_is.get("is_proxy", ip_info.get("proxy", False))
vpn = ipapi_is.get("is_vpn", False)
tor = ipapi_is.get("is_tor", False)
abuser_score = ipapi_is.get("abuser_score", "")
company_type = abuser.get("type", "hosting" if dc else "isp")

score = 10
if dc: score += 25
if proxy: score += 25
if vpn: score += 15
if tor: score += 35
if isinstance(abuser_score, str) and "(" in abuser_score:
    try:
        pct = float(abuser_score.split("(")[0].strip().replace("%",""))
        score = max(score, int(round(pct)))
    except Exception:
        pass
score = min(100, score)

ip_addr = ext_ip or ip_info.get("query") or ipinfo.get("ip") or ipapi_is.get("ip") or "unknown"
isp_str = ip_info.get("isp") or ipinfo.get("org") or ""
asn_str = ip_info.get("as") or ""

print("=== IP Risk & Purity Report (Multi-Source, ${ipVersion.toUpperCase()}) ===")
print(f"IP: {ip_addr}")
print(f"Location: {ip_info.get('city', '')}, {ip_info.get('country', '')}")
print(f"ISP / Org: {isp_str}")
print(f"ASN: {asn_str}")
print(f"Usage Type: {company_type}")
print(f"Datacenter: {dc} | Proxy: {proxy} | VPN: {vpn} | Tor: {tor}")
print(f"Abuser Score: {abuser_score or 'N/A'}")
print(f"Fraud Score: {score}/100")
PYEOF`;
}

export function buildIpRiskCommand(scriptId = 'ipquality', ipVersion: IpVersion = 'ipv4'): string {
  const multiPy = buildMultisourcePython(ipVersion);
  const ipqFlag = ipVersion === 'ipv6' ? '-6' : '-4';

  if (scriptId === 'multisource') {
    return multiPy;
  }

  if (scriptId === 'ecs_ip') {
    return `sh -s << 'OUTER_EOF'
if ! command -v curl >/dev/null 2>&1 || ! command -v bash >/dev/null 2>&1; then
  (${buildPkgInstallSnippet('curl bash')}) >/dev/null 2>&1 || true
fi
if command -v curl >/dev/null 2>&1 && command -v bash >/dev/null 2>&1; then
  OUT=$(timeout 60 bash -c "curl -sL --connect-timeout 8 https://raw.githubusercontent.com/spiritLHLS/ecs/main/archive/securityCheck.sh | bash" 2>&1 || true)
  if [ -n "$OUT" ] && echo "$OUT" | grep -qiE "IP|Score|Risk|Proxy|ASN"; then
    echo "$OUT"
    exit 0
  fi
fi
${multiPy}
OUTER_EOF`;
  }

  return `sh -s << 'OUTER_EOF'
if ! command -v curl >/dev/null 2>&1 || ! command -v bash >/dev/null 2>&1; then
  (${buildPkgInstallSnippet('curl bash')}) >/dev/null 2>&1 || true
fi
if command -v curl >/dev/null 2>&1 && command -v bash >/dev/null 2>&1; then
  OUT=$(timeout 60 bash -c "curl -sL --connect-timeout 8 https://IP.Check.Place | bash -s -- ${ipqFlag} -E en -n" 2>&1 || true)
  if echo "$OUT" | grep -qiE "Fraud|Risk|Score|IPQuality"; then
    echo "$OUT"
    exit 0
  fi
fi
${multiPy}
OUTER_EOF`;
}

export function parseIpRiskOutput(
  raw: string,
  scriptId = 'ipquality',
  ipVersion: IpVersion = 'ipv4'
): IpRiskReport {
  const cleanedRaw = cleanScriptOutput(raw);
  const plain = stripAnsi(cleanedRaw);

  let score: number | null = null;
  const scorePatterns = [
    /Fraud\s*Score\s*[:：]\s*(\d{1,3})/i,
    /Risk\s*Score\s*[:：]\s*(\d{1,3})/i,
    /欺诈评分\s*[:：]\s*(\d{1,3})/,
    /风险评分\s*[:：]\s*(\d{1,3})/,
    /Scamalytics.*?(\d{1,3})\s*\/\s*100/i,
    /(\d{1,3})\s*\/\s*100/
  ];
  for (const p of scorePatterns) {
    const m = plain.match(p);
    if (m) {
      const val = Number(m[1]);
      if (val >= 0 && val <= 100) {
        score = val;
        break;
      }
    }
  }

  let riskLevel: IpRiskReport['riskLevel'] = '未知';
  if (score !== null) {
    if (score <= 15) riskLevel = '极低风险';
    else if (score <= 35) riskLevel = '低风险';
    else if (score <= 65) riskLevel = '中等风险';
    else riskLevel = '高风险';
  }

  let usageType = '未知';
  if (/residential|家宽|isp/i.test(plain) && !/Datacenter:\s*True/i.test(plain) && !/hosting/i.test(plain)) {
    usageType = '家宽住宅';
  } else if (/business|商宽/i.test(plain)) {
    usageType = '商宽';
  } else if (/datacenter:\s*true|hosting|idc|机房/i.test(plain)) {
    usageType = 'IDC机房';
  }

  const ispMatch = plain.match(/(?:ISP\s*\/\s*Org|ISP|ASN)\s*[:：]\s*(.+)/i);
  const isp = ispMatch ? ispMatch[1].trim().slice(0, 60) : '';

  const meta = IP_RISK_SCRIPTS.find((s) => s.id === scriptId);
  const actualName = plain.includes('Multi-Source')
    ? `Multi-Source Fast Check (${ipVersion.toUpperCase()})`
    : meta
      ? `${meta.name} (${ipVersion.toUpperCase()})`
      : scriptId;

  return {
    testedAt: new Date().toISOString(),
    ipVersion,
    scriptName: actualName,
    score,
    riskLevel,
    usageType,
    isp,
    raw: cleanedRaw.slice(0, 14000),
    rawUnfiltered: raw.trim().slice(0, 16000)
  };
}
