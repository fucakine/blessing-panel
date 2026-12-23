import { buildPkgInstallSnippet, toBase64Utf8 } from './ssh-scripts.js';

export const AGENT_VERSION = 'v1.1.0';

export function resolveDefaultReportIntervalSec(runtime: string, savedVal?: string | null): number {
  const n = Number(savedVal);
  if (Number.isFinite(n) && n >= 2 && n <= 3600) return Math.round(n);
  return runtime === 'cloudflare-workers' ? 300 : 5;
}

export function computeAgentOfflineTimeoutMs(reportIntervalSec: number): number {
  const sec = Math.max(2, Math.min(3600, Number(reportIntervalSec) || 5));
  return Math.max(30_000, sec * 2000 + 15_000);
}

export function buildAgentPythonScript(
  reportUrl: string,
  token: string,
  collectIntervalSec = 5,
  reportIntervalSec = 5
): string {
  const safeCollect = Math.max(2, Math.min(60, Number(collectIntervalSec) || 5));
  const safeReport = Math.max(safeCollect, Math.min(3600, Number(reportIntervalSec) || safeCollect));
  return `#!/usr/bin/env python3
import http.client
import json
import os
import ssl
import time
import urllib.parse

REPORT_URL = ${JSON.stringify(reportUrl)}
TOKEN = ${JSON.stringify(token)}
COLLECT_INTERVAL = ${safeCollect}
REPORT_INTERVAL = ${safeReport}
VERSION = "${AGENT_VERSION}"

PARSED = urllib.parse.urlparse(REPORT_URL)
USE_HTTPS = PARSED.scheme == "https"
HOST = PARSED.hostname or "127.0.0.1"
PORT = PARSED.port or (443 if USE_HTTPS else 80)
PATH = (PARSED.path or "/api/monitor/report") + (f"?{PARSED.query}" if PARSED.query else "")
SSL_CTX = ssl.create_default_context() if USE_HTTPS else None
_CONN = None

def get_conn():
    global _CONN
    if _CONN is None:
        if USE_HTTPS:
            _CONN = http.client.HTTPSConnection(HOST, PORT, timeout=8, context=SSL_CTX)
        else:
            _CONN = http.client.HTTPConnection(HOST, PORT, timeout=8)
    return _CONN

def reset_conn():
    global _CONN
    if _CONN is not None:
        try:
            _CONN.close()
        except Exception:
            pass
        _CONN = None

def post_json(body_bytes):
    headers = {
        "Content-Type": "application/json",
        "Authorization": f"Bearer {TOKEN}",
        "User-Agent": f"BlessingAgent/{VERSION}",
        "Connection": "keep-alive",
    }
    for attempt in range(2):
        try:
            conn = get_conn()
            conn.request("POST", PATH, body=body_bytes, headers=headers)
            resp = conn.getresponse()
            resp.read()
            if 200 <= resp.status < 300:
                return True
            if resp.status >= 500:
                reset_conn()
            return False
        except Exception:
            reset_conn()
            if attempt == 1:
                return False
    return False

def read_cpu():
    with open("/proc/stat", "r") as f:
        parts = f.readline().split()[1:]
    vals = [int(x) for x in parts[:8]]
    idle = vals[3] + (vals[4] if len(vals) > 4 else 0)
    total = sum(vals)
    return total, idle

def read_mem():
    info = {}
    with open("/proc/meminfo", "r") as f:
        for line in f:
            k, v = line.split(":", 1)
            info[k.strip()] = int(v.strip().split()[0])
    total_kb = info.get("MemTotal", 0)
    avail_kb = info.get("MemAvailable", info.get("MemFree", 0))
    used_kb = max(0, total_kb - avail_kb)
    return round(used_kb / 1024, 1), round(total_kb / 1024, 1)

def read_net():
    rx, tx = 0, 0
    with open("/proc/net/dev", "r") as f:
        for line in f.readlines()[2:]:
            if ":" not in line:
                continue
            iface, data = line.split(":", 1)
            iface = iface.strip()
            if iface == "lo" or iface.startswith(("docker", "veth", "br-")):
                continue
            cols = data.split()
            rx += int(cols[0])
            tx += int(cols[8])
    return rx, tx

def read_disk():
    st = os.statvfs("/")
    total = st.f_blocks * st.f_frsize
    avail = st.f_bavail * st.f_frsize
    used = max(0, total - avail)
    if total <= 0:
        return 0.0, 0.0, 0.0
    pct = round(used / total * 100.0, 1)
    return pct, round(used / (1024 ** 3), 2), round(total / (1024 ** 3), 2)

def read_load_uptime():
    with open("/proc/loadavg", "r") as f:
        p = f.read().split()
        load1, load5, load15 = float(p[0]), float(p[1]), float(p[2])
    with open("/proc/uptime", "r") as f:
        up = int(float(f.read().split()[0]))
    return load1, load5, load15, up

prev_cpu = read_cpu()
prev_net = read_net()
prev_ts = time.monotonic()
last_report_ts = prev_ts
sample_buffer = []

while True:
    time.sleep(COLLECT_INTERVAL)
    try:
        now_ts = time.monotonic()
        dt = max(0.5, now_ts - prev_ts)

        cur_cpu = read_cpu()
        d_total = max(1, cur_cpu[0] - prev_cpu[0])
        d_idle = max(0, cur_cpu[1] - prev_cpu[1])
        cpu_pct = round((1.0 - d_idle / d_total) * 100.0, 1)
        prev_cpu = cur_cpu

        cur_net = read_net()
        rx_bps = int(max(0, cur_net[0] - prev_net[0]) / dt)
        tx_bps = int(max(0, cur_net[1] - prev_net[1]) / dt)
        prev_net = cur_net
        prev_ts = now_ts

        mem_used, mem_total = read_mem()
        load1, load5, load15, uptime_sec = read_load_uptime()
        disk_pct, disk_used_gb, disk_total_gb = read_disk()

        sample = {
            "ts": int(time.time()),
            "cpuPct": cpu_pct,
            "memUsedMb": mem_used,
            "memTotalMb": mem_total,
            "diskPct": disk_pct,
            "diskUsedGb": disk_used_gb,
            "diskTotalGb": disk_total_gb,
            "rxBps": rx_bps,
            "txBps": tx_bps,
            "rxTotalBytes": cur_net[0],
            "txTotalBytes": cur_net[1],
            "load1": load1,
            "load5": load5,
            "load15": load15,
            "uptimeSec": uptime_sec,
        }

        if REPORT_INTERVAL <= COLLECT_INTERVAL:
            body = json.dumps({"version": VERSION, **sample}).encode("utf-8")
            post_json(body)
        else:
            sample_buffer.append(sample)
            if len(sample_buffer) > 360:
                sample_buffer = sample_buffer[-360:]
            if now_ts - last_report_ts >= REPORT_INTERVAL:
                body = json.dumps({"version": VERSION, "samples": sample_buffer}).encode("utf-8")
                if post_json(body):
                    sample_buffer = []
                    last_report_ts = now_ts
    except Exception:
        pass
`;
}

export function buildInstallAgentCommand(
  panelBaseUrl: string,
  token: string,
  collectIntervalSec = 5,
  reportIntervalSec = 5
): string {
  const reportUrl = `${panelBaseUrl.replace(/\/$/, '')}/api/monitor/report`;
  const scriptB64 = toBase64Utf8(
    buildAgentPythonScript(reportUrl, token, collectIntervalSec, reportIntervalSec)
  );

  const unitContent = `[Unit]
Description=Blessing Read-Only Telemetry Agent
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
ExecStart=/usr/bin/python3 /opt/nebula-agent/agent.py
Restart=always
RestartSec=5
Nice=10

[Install]
WantedBy=multi-user.target
`;
  const unitB64 = toBase64Utf8(unitContent);

  return `sh -c 'set -e
if ! command -v python3 >/dev/null 2>&1; then
  ${buildPkgInstallSnippet('python3')}
fi
mkdir -p /opt/nebula-agent
echo "${scriptB64}" | base64 -d > /opt/nebula-agent/agent.py
chmod 700 /opt/nebula-agent/agent.py
if command -v systemctl >/dev/null 2>&1; then
  echo "${unitB64}" | base64 -d > /etc/systemd/system/nebula-agent.service
  systemctl daemon-reload
  systemctl enable nebula-agent >/dev/null 2>&1 || true
  systemctl restart nebula-agent
  sleep 1
  systemctl is-active nebula-agent
elif command -v rc-service >/dev/null 2>&1; then
  cat > /etc/init.d/nebula-agent << "RCEOF"
#!/sbin/openrc-run
name="nebula-agent"
description="Blessing Read-Only Telemetry Agent"
command="/usr/bin/python3"
command_args="/opt/nebula-agent/agent.py"
command_background=true
pidfile="/run/nebula-agent.pid"
depend() {
  need net
}
RCEOF
  chmod +x /etc/init.d/nebula-agent
  rc-update add nebula-agent default >/dev/null 2>&1 || true
  rc-service nebula-agent restart
  sleep 1
  rc-service nebula-agent status
else
  echo "Unsupported init system (need systemd or OpenRC)" >&2
  exit 1
fi
echo "BlessingAgent ${AGENT_VERSION} installed -> ${reportUrl}"'`;
}

export function buildUninstallAgentCommand(): string {
  return `sh -c '
if command -v systemctl >/dev/null 2>&1; then
  systemctl stop nebula-agent >/dev/null 2>&1 || true
  systemctl disable nebula-agent >/dev/null 2>&1 || true
  rm -f /etc/systemd/system/nebula-agent.service
  systemctl daemon-reload >/dev/null 2>&1 || true
elif command -v rc-service >/dev/null 2>&1; then
  rc-service nebula-agent stop >/dev/null 2>&1 || true
  rc-update del nebula-agent default >/dev/null 2>&1 || true
  rm -f /etc/init.d/nebula-agent
fi
rm -rf /opt/nebula-agent
echo "BlessingAgent uninstalled"'`;
}

export function buildAgentStatusCommand(): string {
  return `sh -c '
if command -v systemctl >/dev/null 2>&1 && systemctl is-active --quiet nebula-agent 2>/dev/null; then
  echo "RUNNING (${AGENT_VERSION})"
elif command -v rc-service >/dev/null 2>&1 && rc-service nebula-agent status >/dev/null 2>&1; then
  echo "RUNNING (${AGENT_VERSION})"
elif pgrep -f "/opt/nebula-agent/agent.py" >/dev/null 2>&1; then
  echo "RUNNING (${AGENT_VERSION})"
elif [ -f /opt/nebula-agent/agent.py ]; then
  echo "STOPPED"
else
  echo "NOT_INSTALLED"
fi'`;
}

export const SSH_PULL_METRICS_CMD = `python3 - << 'PYEOF'
import json, os, time

def read_cpu():
    with open("/proc/stat", "r") as f:
        parts = f.readline().split()[1:]
    vals = [int(x) for x in parts[:8]]
    idle = vals[3] + (vals[4] if len(vals) > 4 else 0)
    return sum(vals), idle

def read_net():
    rx, tx = 0, 0
    with open("/proc/net/dev", "r") as f:
        for line in f.readlines()[2:]:
            if ":" not in line: continue
            iface, data = line.split(":", 1)
            iface = iface.strip()
            if iface == "lo" or iface.startswith(("docker", "veth", "br-")): continue
            cols = data.split()
            rx += int(cols[0])
            tx += int(cols[8])
    return rx, tx

c1 = read_cpu()
n1 = read_net()
t1 = time.monotonic()
time.sleep(0.5)
c2 = read_cpu()
n2 = read_net()
dt = max(0.2, time.monotonic() - t1)

cpu_pct = round((1.0 - max(0, c2[1] - c1[1]) / max(1, c2[0] - c1[0])) * 100.0, 1)
rx_bps = int(max(0, n2[0] - n1[0]) / dt)
tx_bps = int(max(0, n2[1] - n1[1]) / dt)

info = {}
with open("/proc/meminfo", "r") as f:
    for line in f:
        k, v = line.split(":", 1)
        info[k.strip()] = int(v.strip().split()[0])
total_kb = info.get("MemTotal", 0)
avail_kb = info.get("MemAvailable", info.get("MemFree", 0))
used_kb = max(0, total_kb - avail_kb)

st = os.statvfs("/")
d_tot = st.f_blocks * st.f_frsize
d_avail = st.f_bavail * st.f_frsize
d_used = max(0, d_tot - d_avail)
disk_pct = round(d_used / d_tot * 100.0, 1) if d_tot > 0 else 0.0
disk_used_gb = round(d_used / (1024 ** 3), 2)
disk_total_gb = round(d_tot / (1024 ** 3), 2)

with open("/proc/loadavg", "r") as f:
    lp = f.read().split()
    load1, load5, load15 = float(lp[0]), float(lp[1]), float(lp[2])
with open("/proc/uptime", "r") as f: up = int(float(f.read().split()[0]))

print("METRICS_JSON=" + json.dumps({
    "cpuPct": cpu_pct,
    "memUsedMb": round(used_kb / 1024, 1),
    "memTotalMb": round(total_kb / 1024, 1),
    "diskPct": disk_pct,
    "diskUsedGb": disk_used_gb,
    "diskTotalGb": disk_total_gb,
    "rxBps": rx_bps,
    "txBps": tx_bps,
    "rxTotalBytes": n2[0],
    "txTotalBytes": n2[1],
    "load1": load1,
    "load5": load5,
    "load15": load15,
    "uptimeSec": up,
}))
PYEOF`;

export function parseSshPullMetrics(stdout: string): Record<string, number> | null {
  for (const line of stdout.split(/\r?\n/)) {
    if (line.startsWith('METRICS_JSON=')) {
      try {
        return JSON.parse(line.slice('METRICS_JSON='.length)) as Record<string, number>;
      } catch {
        return null;
      }
    }
  }
  return null;
}
