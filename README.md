# Blessing运维面板

一个同时支持 **Cloudflare Workers + D1** 与 **Linux (Node.js + SQLite，支持 Debian/Ubuntu/CentOS/Rocky/Alma/Fedora/Alpine)** 双栈运行的 VPS 资产、域名管理与 Xray 节点运维面板。

## 核心功能

1. **VPS 资产管理 & SSH 管理**
   - 添加/编辑/删除 VPS（IP/域名、SSH 端口、密码或私钥加密存储、服务商、地区、费用、到期时间、标签、备注）。
   - 一键 SSH 连通性与系统信息采集（OS、CPU 核数、内存、磁盘、Xray 状态与版本）。
   - 内置 Web SSH 终端（Debian/Ubuntu 模式支持 `xterm.js` + WebSocket 实时交互式 PTY 终端；Workers 模式支持通过 SSH Relay 执行命令）。
2. **批量软件安装（Xray）**
   - 多选 VPS，一键批量安装、更新、重启、状态检查、卸载 Xray，保留完整执行日志。
3. **节点模板批量部署**
   - 内置 `VLESS + Vision + Reality`、`VLESS + WS + TLS`、`VMess + WS`、`Trojan + TLS` 模板，支持自定义模板。
   - 批量部署时自动生成 UUID / Reality x25519 密钥对，写入 `/usr/local/etc/xray/config.json` 并校验重启。
4. **订阅链接生成**
   - 生成独立 Token 订阅链接，支持 **Base64 通用**、**Clash / Mihomo YAML**、**Sing-box JSON** 三种格式及二维码导出。
   - 支持节点筛选、Token 重置、启用/禁用与有效期控制。
5. **面板管理**
   - 登录认证与密码修改（PBKDF2-SHA256 + HMAC-SHA256 JWT）。
   - 多用户角色授权（`admin` / `operator` / `viewer`）。
   - 面板设置（标题、会话有效期、监听端口修改、GitHub 在线检查更新与一键升级、重启面板/本机、Workers SSH 中继配置）。
   - 配置管理（全量配置导入导出备份，跨环境自动重加密凭据）。
   - SSL 证书托管与到期管理，以及操作审计日志。

---

## 界面预览（示例数据）

### 1. 仪表盘（实时监控 & SLA 在线率）
![仪表盘](docs/screenshots/01-dashboard.png)

### 2. 资产管理（VPS 列表、流量周期与服务商图标）
![资产管理](docs/screenshots/02-vps.png)

### 3. 域名管理（WHOIS 信息、隐私保护与注册商图标）
![域名管理](docs/screenshots/03-domains.png)

### 4. 节点部署（模板管理 & Xray 节点下发）
![节点部署](docs/screenshots/04-nodes.png)

### 5. 订阅管理（多格式订阅输出）
![订阅管理](docs/screenshots/05-subscriptions.png)

### 6. 面板管理（基础设置、端口修改、在线升级与系统维护）
![面板管理](docs/screenshots/06-admin-settings.png)

---

## 部署方式一：Linux 服务器（Debian / Ubuntu / CentOS / Rocky / AlmaLinux / Fedora / Alpine）

### 一键远程安装（推荐，无需提前克隆仓库）

使用 `curl`（安装过程中将交互提示输入监听端口，默认 `13000`）：

```bash
curl -fsSL https://raw.githubusercontent.com/fucakine/blessing-panel/main/deploy/install.sh | sudo sh
```

或使用 `wget`：

```bash
wget -qO- https://raw.githubusercontent.com/fucakine/blessing-panel/main/deploy/install.sh | sudo sh
```

或非交互指定端口直接安装：

```bash
curl -fsSL https://raw.githubusercontent.com/fucakine/blessing-panel/main/deploy/install.sh | sudo PORT=13000 sh
```

### 本地源码安装

```bash
# 1. 进入项目目录并运行通用安装脚本（安装过程中将交互提示输入监听端口，默认 13000）
chmod +x deploy/install.sh
sudo ./deploy/install.sh
```

或手动运行开发模式：

```bash
npm install
npm run dev:node
```

默认访问地址：`http://<服务器IP>:13000`
默认管理员账号：`admin` / `admin123`（请登录后立即修改密码）。

### 面板 CLI 管理命令（忘记密码 / 修改端口）

一键脚本会自动安装全局命令 `blessing-panel`（手动部署时也可在项目目录直接执行 `node dist/server.js ...`）：

```bash
# 重置管理员 admin 的密码（密码至少 6 位，同时会重新启用账号）
blessing-panel --reset-password 新密码

# 重置指定用户名的密码
blessing-panel --reset-password 用户名 新密码

# 修改面板监听端口 (1-65535) 并自动更新 systemd/OpenRC 配置与重启服务
blessing-panel --set-port 13000

# 查看 CLI 帮助
blessing-panel --help
```

> 面板监听端口也可在登录后进入「面板管理 → 面板基础设置 → 监听端口」直接修改并重启生效。

---

## 部署方式二：Cloudflare Workers + D1

```bash
# 1. 安装依赖
npm install

# 2. 创建 D1 数据库并把返回的 database_id 填入 wrangler.toml
npx wrangler d1 create vps-panel-db

# 3. 设置加密密钥
npx wrangler secret put JWT_SECRET
npx wrangler secret put ENCRYPTION_KEY

# 4. 部署到 Cloudflare Workers
npm run deploy:worker
```

> **关于 Workers 模式下的 SSH**：Cloudflare Workers 沙盒不支持原生 TCP SSH 客户端握手。如需在 Workers 模式下执行 SSH 安装与节点下发，可在任意一台可控的 Linux 机器上运行 `node deploy/ssh-relay.mjs`，并在「面板管理 -> 面板设置 & SSH 中继」中填入 Relay 地址与 Token。
