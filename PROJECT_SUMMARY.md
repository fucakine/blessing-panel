# NebulaVPS (`vps-xray-panel`) 项目总结与跨账号导入指南

> 本文档用于完整梳理当前项目架构、功能模块、数据库结构与迁移部署步骤，便于将本项目快速导入至其他服务器、Cloudflare 账号、Git 仓库或新的开发/AI 助手会话中继续维护。

---

## 1. 项目概述

- **项目名称**：`vps-xray-panel`（面板默认名称：**NebulaVPS**）
- **当前版本**：`1.0.0`
- **定位**：一个同时支持 **Debian / Ubuntu (Node.js + SQLite)** 与 **Cloudflare Workers + D1** 双运行时架构的 VPS 资产、域名、实时探针监控与 Xray 节点运维管理面板。
- **核心技术栈**：
  - **后端**：TypeScript + [Hono](https://hono.dev/) (`^4.6.14`)
  - **Node 运行时**：`@hono/node-server` + `better-sqlite3` + `ssh2` + `ws`
  - **Edge 运行时**：Cloudflare Workers + Cloudflare D1 + Assets
  - **前端**：原生 SPA（`public/index.html`、`public/styles.css`、`public/app.js`、`public/vendor/`）
  - **认证与加密**：PBKDF2-SHA256 密码哈希 + HMAC-SHA256 JWT + AES-GCM 凭据加密（`src/utils/crypto.ts`）

---

## 2. 目录结构与模块职责

```text
.
├── package.json              # 依赖与构建/运行脚本
├── tsconfig.json             # 通用 TypeScript 配置
├── tsconfig.node.json        # Node 构建输出配置（输出到 dist/）
├── wrangler.toml             # Cloudflare Workers + D1 配置
├── deploy/
│   ├── install-debian.sh     # Debian/Ubuntu 一键安装与 systemd 服务脚本
│   └── ssh-relay.mjs         # Workers 模式下的外部 SSH 中继服务
├── sql/
│   └── schema.sql            # 参考 SQL 表结构
├── public/
│   ├── index.html            # 前端单页应用骨架（7 大功能标签页与弹窗）
│   ├── styles.css            # 深色主题样式、吸顶侧边栏、表格与排序样式
│   ├── app.js                # 前端全部交互逻辑、表格渲染、弹窗与终端
│   └── vendor/               # 前端第三方静态依赖
└── src/
    ├── app.ts                # Hono 核心应用与全量 API 路由挂载
    ├── server.ts             # Node.js 入口（静态文件、HTTP 与 WebSocket SSH 终端）
    ├── worker.ts             # Cloudflare Workers 入口
    ├── types/index.ts        # 全局类型定义（AppEnv, DbAdapter 等）
    ├── db/
    │   ├── sqlite.ts         # better-sqlite3 适配器
    │   ├── d1.ts             # Cloudflare D1 适配器
    │   └── migrate.ts        # 自动建表与增量列迁移（共 13 张表）
    ├── middleware/
    │   └── auth.ts           # JWT 鉴权、角色权限校验（admin/operator/viewer）与审计日志
    ├── routes/
    │   ├── auth.ts           # 登录、改密、自助注册、当前用户信息
    │   ├── vps.ts            # VPS 资产 CRUD、服务商图标、续费、分组
    │   ├── vps-checks.ts     # 主机系统检测、单机/批量路由测速与回程检测
    │   ├── domains.ts        # 域名管理 CRUD、WHOIS 刷新与注册商图标挂载
    │   ├── monitor.ts        # 探针心跳上报、实时状态与在线率 SLA 统计
    │   ├── route-check.ts    # 路由检测城市管理
    │   ├── software.ts       # Xray / NextTrace / NebulaAgent 批量安装与任务记录
    │   ├── nodes.ts          # 节点模板管理与 Xray 节点批量下发
    │   ├── subscriptions.ts  # 订阅管理与 /sub/:token 公开订阅导出
    │   └── admin.ts          # 用户管理、面板设置、SSL 证书、审计日志、中继脚本
    ├── services/
    │   ├── agent-script.ts   # NebulaAgent 监控探针安装与上报脚本生成
    │   ├── checkers.ts       # 主机硬件/网络/IP 质量/端口检测脚本与解析
    │   ├── domain-whois.ts   # RDAP + TCP 43 WHOIS 查询、注册商标准化与隐私解析
    │   ├── host-network.ts   # 网络与连通性检测辅助
    │   ├── nexttrace.ts      # NextTrace 路由追踪安装与回程识别
    │   ├── provider-icons.ts # 服务商/注册商图标抓取（含 favicon.im 回退）、缓存与更新
    │   ├── ssh-node.ts       # Node.js 原生 ssh2 执行与交互式 PTY
    │   ├── ssh-relay.ts      # Workers 模式 SSH Relay 客户端
    │   └── ssh-scripts.ts    # Xray 安装与节点部署 Shell 脚本模板
    └── utils/
        ├── crypto.ts         # 密码哈希、JWT 签发校验、AES-GCM 加解密
        ├── dual-stack.ts     # IPv4 / IPv6 双栈探测辅助
        ├── geo.ts            # IP 地理位置与 ASN 解析
        ├── subscription.ts   # Base64 / Clash YAML / Sing-box JSON 订阅生成
        ├── traffic-cycle.ts  # 基于流量刷新日的月度周期流量统计
        └── xray-templates.ts # VLESS Reality / WS / VMess / Trojan 配置生成
```

---

## 3. 已实现核心功能清单

1. **仪表盘（实时监控与 SLA）**
   - 5 秒自动刷新，展示在线率、CPU / 内存 / 负载、实时上下行速率与探针心跳状态。
2. **资产管理（VPS）**
   - 隶属节点筛选、关键词搜索、按服务器名与到期日三态排序（升序/降序/取消）。
   - 主机信息一键检测（OS、内核、CPU、内存、磁盘、IPv4/IPv6、地区、路由）。
   - 服务信息：**流量刷新日**按月计算探针周期已用流量/总配额；支持 **导入 Invoice** 自动识别服务商、账单周期、金额、流量配额并保留主机检测与手动输入项；到期主机显示**已续费**快捷按钮（按周期延长）。
   - **服务商图标管理**：自动抓取与缓存图标，支持透明底自动识别（浅色图标自动垫白底）、手动上传/自定义 URL 与后台背景模式切换。
   - 内置 Web SSH 终端（Node 模式支持 `xterm.js` + WebSocket PTY）、重启/关机控制。
3. **域名管理**
   - 支持添加域名时自动通过 **RDAP（优先）+ TCP 43 WHOIS（Node 回退）** 查询注册商、注册日期、到期日期、WHOIS 更新日期、状态与 NS 记录。
   - **隐私保护列**：自动提取 WHOIS/RDAP 中未脱敏的注册人、组织、邮箱、电话；未暴露或受隐私保护的显示 `已保护`。
   - **注册商标准化与图标**：自动剥离 `Inc.`、`LLC`、`Ltd.`、`s.r.o.` 等公司后缀，统一“成都西维数码科技有限公司 / Chengdu West Dimension Digital Technology Co., Ltd.”为**西部数码**；预设 20 家主要注册商（含 Upflare、Crazy Domains、Spaceship、Cloudflare、Namecheap、Porkbun、西部数码等）并自动抓取/缓存注册商小图标。
   - 支持按域名、到期日期三态排序、批量刷新 WHOIS 与 WHOIS 摘要查看。
4. **软件管理**
   - 多选 VPS 批量管理 **Xray**、**NextTrace** 与 **NebulaAgent（监控探针）** 的安装、更新、重启与卸载。
5. **节点部署与订阅管理**
   - 内置多种 Xray 协议模板并支持自定义；批量下发并自动生成 UUID / Reality 密钥对。
   - 独立 Token 订阅输出，支持 **Base64 通用**、**Clash / Mihomo YAML**、**Sing-box JSON** 与二维码。
6. **面板管理**
   - 多用户与角色权限（`admin` / `operator` / `viewer`）、面板标题/会话/注册开关、SSL 证书管理、审计日志、Workers SSH 中继配置。

---

## 4. 数据库表结构（`src/db/migrate.ts`）

应用启动时会自动初始化并执行增量字段迁移，无需手动建表。共包含 13 张表：
- `users`：面板账号与角色权限
- `vps_assets`：VPS 主机、加密 SSH 凭据、服务商/资费、流量刷新日、探针累计流量等
- `software_tasks`：软件安装与运维任务日志
- `node_templates` / `deployed_nodes`：节点模板与已部署 Xray 节点
- `subscriptions`：订阅链接 Token 与筛选配置
- `ssl_certificates`：SSL 证书托管
- `panel_settings`：面板全局设置（含 `provider_icon_enabled`、中继配置等）
- `audit_logs`：操作审计记录
- `route_cities`：路由检测目标城市
- `vps_uptime_samples`：探针心跳与资源历史采样
- `provider_icons`：服务商与域名注册商图标缓存（含 `data_uri`、`bg_mode`）
- `domains`：域名列表、WHOIS 信息、隐私联系信息（`registrant_contact_json`）与备注

---

## 5. API 路由概览（`src/app.ts`）

- `GET /api/health`：健康检查与当前运行模式（`runtime` / `sshMode`）
- `/api/auth`：登录、注册、改密、当前用户
- `/api/vps`：VPS 资产与服务商图标管理
- `/api/checks`：主机系统与网络检测
- `/api/route`：路由测试与城市配置
- `/api/domains`：域名管理与 WHOIS 刷新
- `/api/monitor`：探针数据上报与监控看板数据
- `/api/software`：Xray / NextTrace / Agent 批量任务
- `/api/nodes`：节点模板与部署
- `/api/subscriptions` & `/sub`：订阅管理与公开订阅拉取
- `/api/admin` & `/api/public/relay-install.sh`：系统管理、SSL、日志与中继安装脚本

---

## 6. 导入其他账号 / 新环境迁移步骤

### 6.1 导入到新的 GitHub / Git 仓库
建议在 `.gitignore` 中排除运行产物与本地数据库文件后再推送：
- 排除目录/文件：`node_modules/`、`dist/`、`data/`、`*.db`、`*.db-wal`、`*.db-shm`、`.wrangler/`、`.env`

### 6.2 导入到新的 Linux 服务器（Debian / Ubuntu / CentOS / Rocky / Alpine）
1. 上传项目代码（或 `git clone`）至目标目录（例如 `/opt/vps-xray-panel`）：
   ```bash
   chmod +x deploy/install.sh
   sudo ./deploy/install.sh   # 安装过程将交互提示输入端口号，默认 13000
   ```
   如需非交互式安装：`sudo PORT=13000 ./deploy/install.sh`。
2. 常用 CLI 管理命令（支持 `blessing-panel` 或 `DB_PATH=./data/panel.db node dist/server.js`）：
   ```bash
   blessing-panel --reset-password 新密码          # 重置 admin 密码
   blessing-panel --reset-password 用户名 新密码   # 重置指定用户密码
   blessing-panel --set-port 13000                # 修改监听端口并重启服务
   ```
2. 或手动构建与运行：
   ```bash
   npm install
   npm run typecheck
   npm run build:node
   PORT=3000 DB_PATH=./data/panel.db JWT_SECRET=<随机长密钥> ENCRYPTION_KEY=<随机64位十六进制密钥> npm start
   ```
3. **如需迁移原服务器上的历史数据（VPS、域名、用户等）**：
   - 将原服务器上的 `data/panel.db`（建议先停止服务 `systemctl stop vps-panel` 以确保 WAL 落盘，或同时拷贝 `panel.db-wal`/`panel.db-shm`）复制到新服务器的 `DB_PATH` 位置。
   - **关键提示**：必须将原 `systemd` 服务中的 **`ENCRYPTION_KEY`**（以及 `JWT_SECRET`）一并迁移到新环境；否则新环境将无法解密原数据库中的 VPS SSH 密码与私钥。

### 6.3 导入到新的 Cloudflare 账号（Workers + D1）
1. 在新电脑/新环境登录目标 Cloudflare 账号：
   ```bash
   npx wrangler login
   npm install
   ```
2. 创建新的 D1 数据库并更新 `wrangler.toml` 中的 `database_id`：
   ```bash
   npx wrangler d1 create vps-panel-db
   ```
3. 在新 Cloudflare 账号下配置 Secrets（若需迁移加密数据，请保持 `ENCRYPTION_KEY` 与原环境一致）：
   ```bash
   npx wrangler secret put JWT_SECRET
   npx wrangler secret put ENCRYPTION_KEY
   ```
4. 部署 Worker：
   ```bash
   npm run deploy:worker
   ```
5. （可选）如需在 Workers 模式下执行 SSH 安装与终端操作，在任意一台 Linux 主机运行 `node deploy/ssh-relay.mjs`，并在新面板的「面板管理」中填写 Relay 地址与 Token。

---

## 7. 常用开发与验证命令

```bash
npm run typecheck      # TypeScript 类型检查
npm run build:node     # 编译 Node.js 服务端代码到 dist/
npm run dev:node       # 本地开发热重载
npm run dev:worker     # 本地 Cloudflare Workers 调试
npm run deploy:worker  # 发布至 Cloudflare Workers
node --check public/app.js  # 前端 JS 语法校验
```
