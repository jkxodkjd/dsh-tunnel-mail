# dsh-tunnel-mail

DeepSeek Harness（dsh）的纯 Cordis 插件：把 DSH 的 Web 入口映射到公网，并把公网链接通过
SMTP 邮件发送出去。支持**双隧道轮换**：当前隧道启动失败、进程退出或健康检查连续失败时，
自动换下一条隧道，循环轮换；有固定域名的 cloudflared 命名隧道时优先使用它。

## 目录

| 文件 | 说明 |
| --- | --- |
| `index.js` | Host 插件：隧道轮换、健康检查、SMTP 发信、`dsh_tunnel_mail` 工具、控制台数据 |
| `client.js` | Web UI 客户端插件：左侧栏「隧道邮件」→ 网页版控制台 |
| `dashboard.js` | 网页版控制台 HTML（`/dsh-tunnel-mail/dashboard`，可复制链接、启动/停止/轮换） |
| `cordis.patch.yml` | bundle 补丁：插入 `dsh-tunnel-mail` 插件行，读取 `$DSH_HOME/tunnel-mail/config.json` |
| `config.example.json` | 配置文件模板（复制到 `$DSH_HOME/tunnel-mail/config.json` 修改） |
| `locale/*.json` / `icon.svg` | 插件管理页的标题、描述和图标 |

## 安装（自己或别人）

1. 把整个 `dsh-tunnel-mail/` 目录放到任意位置。
2. 在 dsh 的 Profile 里安装 bundle（插件管理页的「安装本地插件」走的就是这个）：
   - 编程方式：`plugin_manager` 工具 → `install_bundle` → `target` 填该目录的绝对路径。
   - 或命令行：`dsh plugin --profile web add /path/to/dsh-tunnel-mail`，然后把
     `dsh-tunnel-mail` 加进该 profile 的 `dsh.profile.bundles`。
3. 把 `config.example.json` 复制为 `$DSH_HOME/tunnel-mail/config.json` 并改好（见下）。
4. 加载后会自动开始：按 `tunnels[]` 顺序启动隧道 → 就绪 → 发邮件。

## 配置文件 `$DSH_HOME/tunnel-mail/config.json`

```jsonc
{
  "target": "http://127.0.0.1:3080",   // 要映射的 DSH Web 上游（默认取 DSH_WEB_URL）
  "preferFixed": true,                  // true：固定域名的 named 隧道永远排最前
  "autoStart": true,

  "tunnels": [
    // 一、固定域名：Cloudflare 命名隧道（dsh-mobile docs/CLOUDFLARE_TUNNEL.md 的字段）
    { "id": "fixed", "type": "cloudflared-named",
      "hostname": "dsh.example.com",       // Cloudflare 控制台 Published application 的 公网主机名
      "token": "eyJhIjoi..." },             // 控制台 Networking → Tunnels 的连接器令牌

    // 二、兜底：cloudflared 快速隧道（免账号，随机 *.trycloudflare.com）
    { "id": "quick", "type": "cloudflared-quick" },

    // 三、兜底：SSH 反向隧道（免账号）—— tunnl.gg / serveo.net / localhost.run
    { "id": "tunnl", "type": "ssh", "sshHost": "proxy.tunnl.gg" },
    { "id": "serveo", "type": "ssh", "sshHost": "serveo.net" },
    { "id": "lhr", "type": "ssh", "sshHost": "localhost.run", "user": "nokey" }
  ],

  "cloudflaredPath": "/root/.dsh/tunnel-mail/bin/cloudflared",  // 可省，默认从 PATH 找
  "startTimeoutMs": 90000,
  "retryDelayMs": 2000,
  "allFailedCooldownMs": 30000,
  "healthIntervalMs": 30000,
  "healthFailThreshold": 2,

  "mail": {
    "enabled": true,
    "smtp": { "host": "smtp.126.com", "port": 465, "secure": true,
              "user": "you@126.com", "password": "SMTP 授权码" },
    "from": "you@126.com",
    "to": ["a@example.com", "b@example.com"],
    "subjectPrefix": "[DSH] "
  }
}
```

字段与 `saya-ch/dsh-mobile` 的隧道配置对应：

- **cloudflared 命名隧道（固定域名）**：`hostname` + `token`，Cloudflare 控制台
  `Networking → Tunnels` 建隧道拿连接器令牌，`Routes → Published application` 把
  `公网主机名` 指向本机 DSH Web（https://127.0.0.1:3080 的 http 入口即可）；
  插件用 `cloudflared tunnel --no-autoupdate run`，令牌走 `TUNNEL_TOKEN` 环境变量。
- **cloudflared 快速隧道**：无需账号，`cloudflared tunnel --no-autoupdate --url <target>`，
  从输出里取 `https://*.trycloudflare.com` 地址。
- **SSH 反向隧道（ssh，免账号）**：`ssh -R 80:localhost:<port> <host>`，从输出里取 URL。
  支持 `proxy.tunnl.gg`（tunnl.gg，每日 5GB）、`serveo.net`（*.serveousercontent.com）、
  `localhost.run`（*.lhr.life）。配置 `{ "type": "ssh", "sshHost": "proxy.tunnl.gg" }`，
  `user`/`sshPort` 可选。实测 tunnl.gg 最快（2.1MB 的 bundle 4.7s），localhost.run 只有 ~2-4KB/s。
- 另支持 localtunnel：`{ "type": "localtunnel" }`（要 `npm i localtunnel`，在 config 的 `localtunnelEntry` 填它的 bin/lt.js 路径）。实测单资源 5～7s，但并发 7 个资源会有 502，稳定性不如 tunnl.gg。
- **ngrok 固定域名**（来自 jkxodkjd/dsh-web-deploy）：`{ "id": "ngrok-fixed", "type": "ngrok", "domain": "stowing-work-perpetual.ngrok-free.dev", "authtoken": "<NGROK_AUTHTOKEN>" }`，固定域名也算 `fixed`（排最前）。运行需要 ngrok 客户端，config 的 `ngrokPath` 填路径（如 `/root/.dsh/tunnel-mail/bin/ngrok`）。
- `preferFixed: true` 时 `tunnels[]` 中 `fixed`（named）项会被排到最前 —— 固定域名优先。

## 轮换规则

- 顺序启动 `tunnels[]`：第 1 条 → 启动就绪 → 发邮件 → 健康检查（`healthIntervalMs` 一次，
  连续 `healthFailThreshold` 次失败算不可用）。
- 启动失败（超时 / cloudflared 提前退出）或就绪后进程退出 / 健康检查失败：
  自动换 `tunnels[]` 的下一条；全部失败后等 `allFailedCooldownMs` 从第 1 条再来（固定域名重新优先）。
- 每次「就绪」或「轮换后新就绪」都会发一封包含公网链接的邮件。

## 工具

`dsh_tunnel_mail`（模型可调）：

| action | 作用 |
| --- | --- |
| `status` | 看当前 phase、隧道 id/type、公网链接、最近尝试、最近发信结果 |
| `start` / `stop` | 启动 / 停止隧道轮换 |
| `rotate` | 立刻切换到下一条隧道并重发邮件 |
| `send` | 重发当前公网链接邮件 |

## 控制台（原生 + 网页版）

- **网页版（Harness Web UI）**：左侧栏「隧道邮件」→ 打开 `/dsh-tunnel-mail/dashboard`。
  显示 phase、公网链接 + 一键「复制链接」、当前隧道、上次发信、隧道列表、最近尝试；
  按钮：启动隧道 / 停止 / 立即轮换 / 重发邮件 / 刷新（每 2 秒自动刷新）。
  同源 JSON API：`GET /dsh-tunnel-mail/api/state`，`POST /dsh-tunnel-mail/api/action`（`{action}`）。
  公网链接带 dsh web 的登录令牌 `?token=...`（由 `connection.authenticatedUrl()` 生成，跟 `dsh web` 启动时打印的 URL 同款）——点一下就会种登录 cookie，直接进页面；`state.origin` 是不带令牌的裸域名（只用于健康检查）。
- **原生（dsh-go App）**：输入框上方状态条 `隧道 已就绪 <主机>`（点它打开面板）；
  输入框上方胶囊「复制公网链接」「隧道状态」；面板「隧道邮件控制台」在
  对话详情页「插件」页签 / 全部功能。面板里同样有复制链接、立即轮换、重发邮件、
  启动、停止、刷新。
- 原生界面来自 `package.json` 的 `dshGo` 清单 + `index.js` 的 `ctx.inject(['dshGo'])`；
  网页版来自 `dsh.client` + `client.js` + `dashboard.js`。

## 分享给别人

复制整个目录即可（`cordis.patch.yml` 里只有 `configFile` 的 `!!js dshHomePath(...)` 表达式，
不含任何个人凭据）。别人安装后只需写自己的 `$DSH_HOME/tunnel-mail/config.json`：
填自己的 `tunnels`（有固定域名就填 named 的 hostname/token）、`mail.smtp` 和 `mail.to`。

## 备注

- 需要 Node 24（内置 fetch）与 `cloudflared` 可执行文件（`cloudflaredPath` 或 PATH 里）。
  Linux arm64 官方下载：`https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-arm64`
- SMTP 用 465 端口的隐式 TLS + AUTH LOGIN（126 邮箱的 SMTP 授权码，不是登录密码）。
- 该插件只做隧道 + 发信，不改 DSH 本身；DSH 的访问认证仍由 DSH 自身负责。

## 1.6.0 默认隧道（来自 jkxodkjd/dsh-web-deploy）

默认 `tunnels` 只有两条：

1. `ngrok-fixed`：`type: ngrok`，固定域名 `stowing-work-perpetual.ngrok-free.dev`，authtoken 在仓库 `deploy.sh`（`NGROK_AUTHTOKEN`）。
2. `cloudflare-quick`：`type: cloudflared-quick`，每次随机 `*.trycloudflare.com`（遇 429 会自动循环重试）。

插件包自带 `bin/cloudflared`（37.8MB）和 `bin/ngrok`（30.3MB），不用另外装（`cloudflaredPath`/`ngrokPath` 留空即用包内二进制）。
