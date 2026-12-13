# moni-rs

[![CI](https://github.com/xingcanlee/moni-rs/actions/workflows/ci.yml/badge.svg)](https://github.com/xingcanlee/moni-rs/actions/workflows/ci.yml)
[![Deploy](https://github.com/xingcanlee/moni-rs/actions/workflows/deploy.yml/badge.svg)](https://github.com/xingcanlee/moni-rs/actions/workflows/deploy.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

**简体中文** | [English](README.en.md)

用 Rust 编写的 VPS 监控，完全运行在 **Cloudflare 免费额度**内：不需要自建服务器，Fork 后填好 Secrets，用 GitHub Actions 一键部署。

![总览](docs/screenshots/theme-clay-light.png)

## 特点

- **零成本、零运维**：后端是编译为 WebAssembly 的 Rust Worker 加一个单例 Durable Object（内置 SQLite），前端作为 Workers 静态资源托管。没有数据库、服务器或容器要维护。
- **实时**：Agent 和看板都通过可休眠的 WebSocket 连接。有人查看时每 2 秒推送一帧，无人查看时自动降到 30 秒，节省额度。
- **断网补发**：Agent 每秒采样，每分钟汇总一次。默认在内存中保留最近 1,440 条未确认汇总，重连后补发。进程重启会丢失未确认数据，队列满后淘汰最旧记录。
- **历史与流量**：提供 1 小时到 90 天的历史曲线（CPU、内存/Swap、网络、磁盘、负载），并统计每台服务器的本月流量。
- **告警**：支持阈值告警和离线告警，通过 Telegram 或 Webhook 通知。
- **安全**：每台服务器使用独立 token，比较时间恒定。Agent 以非 root 用户运行并启用 systemd 加固，升级包需要通过 RSA 签名和 SHA-256 校验，失败时自动回滚。
- **可选公开看板**：默认需要登录。开启公开访问后，访客可以查看总览和历史，但看不到主机名、内核、IP、token、告警规则等敏感信息。管理功能需要登录。
- **7 套主题、明暗模式和移动端适配**：管理员可以设置站点默认主题，访客也可以自行切换。

## 性能指标

| 项目 | 数据 |
|---|---|
| Agent 内存 | RSS 约 4 MB，CPU ≈ 0% |
| Agent 体积 | musl 静态二进制，约 3 MB（amd64 / arm64） |
| Worker 包体积 | 约 916 KiB wasm（gzip 后约 353 KiB），免费计划上限为 3 MiB |
| 前端体积 | 首页 JS 约 232 KB、CSS 约 20 KB（gzip）；详情与管理页按需加载 |
| 采样 / 上报 | 1 秒采样；实时帧间隔 2 秒（有人查看）或 30 秒（无人查看）；每分钟 1 条聚合数据 |
| 数据保留 | 分钟粒度 7 天，小时粒度 90 天 |
| 免费额度容量 | 建议先按 **20–25 台**规划。30 台稳态约消耗每日 91,464 行写入，告警、补发和管理操作另计，详见 [design §5.4](docs/design.md) |

## 截图

<table>
  <tr>
    <td><img src="docs/screenshots/theme-clay-dark.png" alt="陶土 · 暗色"><br><sub>陶土 · 暗色</sub></td>
    <td><img src="docs/screenshots/theme-cyberpunk-dark.png" alt="赛博朋克"><br><sub>赛博朋克</sub></td>
  </tr>
  <tr>
    <td><img src="docs/screenshots/theme-material-light.png" alt="Material"><br><sub>Material</sub></td>
    <td><img src="docs/screenshots/theme-cloudflare-light.png" alt="Cloudflare"><br><sub>Cloudflare</sub></td>
  </tr>
  <tr>
    <td><img src="docs/screenshots/theme-terminal-dark.png" alt="终端"><br><sub>终端</sub></td>
    <td><img src="docs/screenshots/theme-nord-dark.png" alt="Nord"><br><sub>Nord</sub></td>
  </tr>
  <tr>
    <td><img src="docs/screenshots/theme-geist-light.png" alt="Geist"><br><sub>Geist</sub></td>
    <td><img src="docs/screenshots/theme-clay-light.png" alt="陶土 · 亮色"><br><sub>陶土 · 亮色（默认）</sub></td>
  </tr>
</table>

**移动端**

<p>
  <img src="docs/screenshots/mobile-overview.png" alt="移动端总览" width="260">
  <img src="docs/screenshots/mobile-detail.png" alt="移动端详情" width="260">
</p>

<details>
<summary>服务器详情页</summary>

![详情](docs/screenshots/detail.png)

</details>

## 快速开始

部署看板可以在浏览器中完成。独立发布 Agent 还需要准备签名密钥。

1. **准备 Cloudflare**：登录后打开一次 **Workers & Pages**，完成 `*.workers.dev` 子域注册。记下 **Account ID**，再用 *Edit Cloudflare Workers* 模板创建一个 **API Token**。
2. **Fork 本仓库**，在 **Actions** 页签中启用 workflows。
3. **添加 Secrets**（Settings → Secrets and variables → Actions）：

   | Secret | 必填 | 说明 |
   |---|:---:|---|
   | `CLOUDFLARE_API_TOKEN` / `CLOUDFLARE_ACCOUNT_ID` | ✅ | 第 1 步获取的凭据 |
   | `ADMIN_PASSWORD` | ✅ | 看板登录密码 |
   | `ADMIN_API_TOKEN` | | 可选，至少 32 字节。配置后 CLI 只接受此 Bearer 凭据。未配置时继续接受管理员密码 |
   | `AUTH_SECRET` | ✅ | 至少 32 字节的随机串，可用 `openssl rand -hex 32` 生成。**更换后所有会话和 Agent token 都会失效** |
   | `TG_BOT_TOKEN` / `TG_CHAT_ID` / `WEBHOOK_URL` | | 可选，告警通知渠道 |

4. **发布 Agent**。公开仓库需先按 [签名更新说明](docs/agent-updates.md) 配置 `AGENT_RELEASE_SIGNING_KEY`，同步仓库和安装器中的公钥，再推送与 `Cargo.toml` 版本一致的 tag，例如 `v0.1.4`。
5. **部署看板**。手动运行 **Actions → Deploy → Run workflow**，或等待 main 分支 CI 通过后自动部署。每次部署读取最新完整稳定版作为升级目标。先部署后发版时，请在发布后再运行一次 Deploy。删除可选 Secret 后，下一次部署会同步清除 Worker 中的对应值。
6. **接入服务器**。登录部署摘要中的看板地址，在 **管理 → 服务器 → 添加服务器** 中分别保存 Token 和安装命令。用普通用户在 VPS 执行命令。命令会先核对安装器 SHA-256，再通过 sudo 运行，按提示粘贴 Token。远程连接需要 `wss://`。

已有安装可用已核验的安装器执行 `sudo sh install-agent.sh` 升级，添加 `--auto-update` 开启每 6 小时检查。卸载使用 `sudo sh install-agent.sh --uninstall`。可选配置见 [scripts/agent.env.example](scripts/agent.env.example)。

## 本地开发

需要 Rust ≥ 1.94（含 `wasm32-unknown-unknown` target）、`worker-build` 0.8.7、Node 22+ 和 pnpm 10。

```sh
pnpm install && cp crates/worker/.dev.vars.example crates/worker/.dev.vars
pnpm build:web
pnpm dev                                      # http://127.0.0.1:8787
read -rsp "Agent token: " MONI_TOKEN && export MONI_TOKEN
cargo run -p moni-agent -- --server ws://127.0.0.1:8787/ws/agent
unset MONI_TOKEN
scripts/e2e.sh --quick --ui                   # 端到端测试 + 浏览器冒烟测试
pnpm --filter moni-web screenshots           # 用模拟数据重新生成 docs/screenshots
```

## 常见问题

**中国大陆无法访问？** `*.workers.dev` 在大陆无法直接访问。请在 Worker 中绑定一个托管在 Cloudflare 的自定义域名，安装命令中的 `--server` 也要改用这个域名。

**如何公开看板？** 把 `crates/worker/wrangler.jsonc` 中的 `PUBLIC_DASHBOARD` 改成 `"true"`，然后重新部署。

## 文档

[架构](docs/architecture.md) · [设计](docs/design.md) · [API](docs/api.md) · [Agent 签名更新](docs/agent-updates.md) · [ADR](docs/adr/)

## License

[MIT](LICENSE) © xingcanlee
