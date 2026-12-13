# moni-rs

[![CI](https://github.com/xingcanlee/moni-rs/actions/workflows/ci.yml/badge.svg)](https://github.com/xingcanlee/moni-rs/actions/workflows/ci.yml)
[![Deploy](https://github.com/xingcanlee/moni-rs/actions/workflows/deploy.yml/badge.svg)](https://github.com/xingcanlee/moni-rs/actions/workflows/deploy.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

[简体中文](README.md) | **English**

A VPS monitor written in Rust that runs entirely on the **Cloudflare free tier**. You don't need a server of your own: fork the repo, add a few secrets, and deploy with one GitHub Actions run.

![Overview](docs/screenshots/theme-clay-light.png)

## Highlights

- **No cost and nothing to operate**: the back end is a Rust Worker compiled to WebAssembly plus one singleton Durable Object with built-in SQLite. The dashboard is served as Workers static assets. There is no database, server or container to maintain.
- **Live updates**: agents and dashboards connect over hibernating WebSockets. Frames arrive every 2 s while someone is watching and drop to every 30 s when nobody is, to save quota.
- **Offline buffering** — the agent samples every second and sends one rollup per minute, keeping each until the server acknowledges it. It keeps up to 1,440 unacknowledged minutes in memory. A full queue evicts the oldest record and a process restart clears the queue.
- **History and traffic**: charts from 1 h to 90 d (CPU, memory/swap, network, disk, load), plus monthly traffic for each server.
- **Alerts**: threshold and offline alerts, sent to Telegram or a webhook.
- **Secure by default**: each server has its own token, compared in constant time. The agent runs as a non-root user under systemd hardening. Updates must pass an RSA signature check and a SHA-256 check, and roll back automatically if they fail.
- **Optional public dashboard** — Sign-in is required by default. When enabled, visitors can see the overview and history, but not hostnames, kernels, IPs, tokens or alert rules. Managing servers requires signing in.
- **Seven themes, light/dark modes and phone layouts**: the admin sets a site default, and visitors can pick their own theme.

## Performance

| Item | Figure |
|---|---|
| Agent memory | RSS about 4 MB, CPU ≈ 0% |
| Agent binary | static musl build, about 3 MB (amd64 / arm64) |
| Worker bundle | about 916 KiB of wasm (about 353 KiB gzipped); the free-plan limit is 3 MiB |
| Front end | landing page about 232 KB of JS and 20 KB of CSS (gzipped); detail and admin pages load on demand |
| Sampling / reporting | samples every 1 s; live frames every 2 s (someone watching) or 30 s (nobody watching); one rollup per minute |
| Retention | per-minute data for 7 days, per-hour data for 90 days |
| Free-tier capacity | Plan for **20–25 servers** to start. At 30 servers, steady writes reach about 91,464 rows a day before alerts and catch-up. See [design §5.4](docs/design.md) |

## Screenshots

<table>
  <tr>
    <td><img src="docs/screenshots/theme-clay-dark.png" alt="Clay, dark"><br><sub>Clay (dark)</sub></td>
    <td><img src="docs/screenshots/theme-cyberpunk-dark.png" alt="Cyberpunk"><br><sub>Cyberpunk</sub></td>
  </tr>
  <tr>
    <td><img src="docs/screenshots/theme-material-light.png" alt="Material"><br><sub>Material</sub></td>
    <td><img src="docs/screenshots/theme-cloudflare-light.png" alt="Cloudflare"><br><sub>Cloudflare</sub></td>
  </tr>
  <tr>
    <td><img src="docs/screenshots/theme-terminal-dark.png" alt="Terminal"><br><sub>Terminal</sub></td>
    <td><img src="docs/screenshots/theme-nord-dark.png" alt="Nord"><br><sub>Nord</sub></td>
  </tr>
  <tr>
    <td><img src="docs/screenshots/theme-geist-light.png" alt="Geist"><br><sub>Geist</sub></td>
    <td><img src="docs/screenshots/theme-clay-light.png" alt="Clay, light"><br><sub>Clay (light, default)</sub></td>
  </tr>
</table>

**Mobile**

<p>
  <img src="docs/screenshots/mobile-overview.png" alt="Mobile overview" width="260">
  <img src="docs/screenshots/mobile-detail.png" alt="Mobile detail" width="260">
</p>

<details>
<summary>Server detail page</summary>

![Detail](docs/screenshots/detail.png)

</details>

> The dashboard UI is in Simplified Chinese.

## Quick start

The dashboard can be deployed in a browser. Publishing the agent requires a signing key.

1. **Set up Cloudflare**: open **Workers & Pages** once and register your `*.workers.dev` subdomain. Note your **Account ID**, then create an **API Token** from the *Edit Cloudflare Workers* template.
2. **Fork this repo** and enable workflows on the **Actions** tab.
3. **Add secrets** (Settings → Secrets and variables → Actions):

   | Secret | Required | Notes |
   |---|:---:|---|
   | `CLOUDFLARE_API_TOKEN` / `CLOUDFLARE_ACCOUNT_ID` | ✅ | The credentials from step 1 |
   | `ADMIN_PASSWORD` | ✅ | Dashboard sign-in password |
   | `ADMIN_API_TOKEN` | | Optional, at least 32 bytes. When set, use it for CLI Bearer auth. Otherwise the admin password still works. |
   | `AUTH_SECRET` | ✅ | A random string of at least 32 bytes, e.g. from `openssl rand -hex 32`. **Changing it invalidates every session and agent token** |
   | `TG_BOT_TOKEN` / `TG_CHAT_ID` / `WEBHOOK_URL` | | Optional alert channels |

4. **Release the agent** from a public repository. Configure `AGENT_RELEASE_SIGNING_KEY` and both copies of the public key as described in [agent-updates.md](docs/agent-updates.md). Push a tag matching the workspace version, e.g. `v0.1.4`.
5. **Deploy** using **Actions → Deploy → Run workflow**. Pushes to main deploy after CI passes. Each deployment picks up the latest complete stable release and removes any optional Worker secrets that were cleared in Actions. If you release after deploying, run Deploy again to update the target.
6. **Add a server** in the dashboard under **管理 → 服务器 → 添加服务器**. Save the token and the command separately. Run the command as a regular user on the VPS. It verifies the installer checksum before invoking sudo. Paste the token when prompted. Remote endpoints require `wss://`.

For an existing installation, use a verified copy of the installer and run `sudo sh install-agent.sh` to upgrade. Add `--auto-update` for checks every six hours or `--uninstall` to remove it. See [scripts/agent.env.example](scripts/agent.env.example) for options.

## Local development

You need Rust ≥ 1.94 with the `wasm32-unknown-unknown` target, `worker-build` 0.8.7, Node 22+ and pnpm 10.

```sh
pnpm install && cp crates/worker/.dev.vars.example crates/worker/.dev.vars
pnpm build:web
pnpm dev                                      # http://127.0.0.1:8787
read -rsp "Agent token: " MONI_TOKEN && export MONI_TOKEN
cargo run -p moni-agent -- --server ws://127.0.0.1:8787/ws/agent
unset MONI_TOKEN
scripts/e2e.sh --quick --ui                   # end-to-end tests + browser smoke test
pnpm --filter moni-web screenshots           # regenerate docs/screenshots from mock data
```

## FAQ

**Can't reach the dashboard from mainland China?** `*.workers.dev` is blocked there. Add a custom domain hosted on Cloudflare to the Worker, and use that domain in the install command's `--server`.

**Want a public dashboard?** Set `PUBLIC_DASHBOARD` to `"true"` in `crates/worker/wrangler.jsonc` and redeploy.

## Docs

[Architecture](docs/architecture.md) · [Design](docs/design.md) · [API](docs/api.md) · [Signed agent updates](docs/agent-updates.md) · [ADRs](docs/adr/)

## License

[MIT](LICENSE) © xingcanlee
