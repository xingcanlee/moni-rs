# Agent 签名更新实现

监控进程保持 `User=moni`、`NoNewPrivileges`、只读系统目录。升级只把明确的稳定版本写入 `/var/lib/moni/update-request`，不执行 shell，也不接受命令提供的下载地址。root 拥有的独立 systemd helper 读取这个不可信请求，下载固定仓库的发布产物，先验证签名、再验证对应架构的 SHA-256，之后原子替换程序。默认无人查看的实时上报周期为 30 秒；1 秒采样与分钟汇总独立。

## 发布设置

使用 RSA 3072 位或以上密钥。私钥放在 GitHub Actions Secret `AGENT_RELEASE_SIGNING_KEY`，公钥提交为 `scripts/release-public.pem`，同时内置于 `scripts/install-agent.sh` 和 `scripts/install-openwrt.sh`。首次安装信任管理员从可信渠道取得的安装脚本，由脚本自动固定公钥到主机。后续安装和更新复用本机固定公钥，不从待验证的 Release 下载新的信任根。发布验签公钥与每台服务器的连接 token 独立，新增节点或轮换 token 无需处理公钥。

以下命令仅为维护者配置示例，私钥不得提交到仓库：

```sh
umask 077
openssl genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:3072 -out release-private.pem
openssl pkey -in release-private.pem -pubout -out release-public.pem
gh secret set AGENT_RELEASE_SIGNING_KEY < release-private.pem
```

每次发布先更新 `workspace.package.version`，再创建完全对应的 `vX.Y.Z` tag。发布工作流使用独立 `agent-release` profile（`opt-level=z`、`panic=abort`、LTO、单 codegen unit，仍只 strip 原生 Agent）。Worker 的 release 配置及 wasm-bindgen 所需段不受影响。工作流生成包含两个架构程序、安装/更新脚本及公钥的 `SHA256SUMS`，比较私钥导出的公钥、仓库公钥和安装器内置公钥，再生成 `SHA256SUMS.sig`；缺少密钥或三者不匹配则不发布。

## OpenWrt 和 ImmortalWrt（procd）

在 HTTPS 面板添加服务器或轮换 Token，选择「OpenWrt / ImmortalWrt」。以 root 身份在路由器上粘贴整段命令，等待提示后输入该设备的 Token。支持 x86_64 和 aarch64，复用 Linux 的静态 musl 程序。无需 sudo、curl 或 systemd。固件需有支持 HTTPS 的 wget、可信 CA、sha256sum 和足够的可写空间。缺少 OpenSSL 时安装器会通过 apk 或 opkg 安装 openssl-util。

部署工作流调用 `scripts/stage-agent-assets.sh`，用仓库公钥验签并核对两个程序的 SHA-256，再将程序、清单和签名放到面板同域的 `/agent/vX.Y.Z/` 静态目录。仅保留本次部署选定的版本。安装命令先校验脚本，路由器再用首次安装时固定的公钥独立验签，核对程序摘要和版本。仅在下载失败时尝试固定 GitHub 仓库。验签或校验失败会终止安装，保留原程序。使用 Cloudflare Access 时需确保路由器可以读取安装脚本和这些公开发布文件。

安装器将程序写入 `/usr/bin/moni-agent`，启用 `/etc/init.d/moni-agent` 开机启动和异常重启。监控进程以 moni 身份读取 `/etc/moni/token` 和 `/etc/moni/server`，地区由面板按连接来源识别。用以下命令检查运行状态和连接日志。

```sh
/etc/init.d/moni-agent status
logread -e moni-agent
```

WRT 只支持本机手动升级，未启用面板远程升级、定时更新或健康检查回滚。升级时将下面的版本号改为目标稳定版，安装器会保留地址和 Token，拒绝降级。附加 `--token-stdin` 可更换 Token。

```sh
sh /etc/moni/install.sh --version v0.1.4
```

如需卸载，执行 `sh /etc/moni/install.sh --uninstall`。这会移除服务、程序、Token 和安装器管理的配置，保留系统账号及依赖包。

## Linux（systemd）

请从可信的 HTTPS 看板复制安装命令。看板构建时将仓库安装脚本作为静态资源打包，同时嵌入脚本的 SHA-256。命令先在普通用户下下载并校验脚本，再使用 sudo 运行。校验值依赖看板本身的可信性。按提示粘贴 Token，交互式输入会关闭终端回显。发布后再次部署看板，升级按钮才会使用新发布的版本。

已有独立核验过的本地安装器时，也可运行下面的命令。替换仓库和地址。

```sh
sudo sh install-agent.sh --repo xingcanlee/moni-rs --server wss://monitor.example/ws/agent --token-stdin
```

重装期间服务器会短暂离线。已有固定仓库和公钥时，用 `sudo sh install-agent.sh` 即可升级。仅有旧版 `agent.env` 的主机可加 `--repo xingcanlee/moni-rs` 完成首次迁移。只轮换凭据可使用 `sudo sh install-agent.sh --token-stdin`。兼容保留的 `--token TOKEN` 可能出现在命令历史和进程列表中。`--interval` 仅用于兼容，周期由 Hub 下发。

安装和升级都必须通过签名校验；缺少 `SHA256SUMS.sig` 或验签失败时不会修改现有安装。默认可由管理 API 下发升级；安装时加 `--auto-update`，systemd timer 会每 6 小时检查一次最新稳定版，并加随机延迟。也可立即执行 `sudo systemctl start moni-agent-update-auto.service` 检查并安装更新，无需再次提供地址、token 或公钥。

仓库改名（如 `cyberspacelee/moni-rs` → `xingcanlee/moni-rs`）后，已安装主机固定的仍是旧仓库，面板下发升级会得到 `repo_mismatch`。公钥未变，在每台主机执行一次下面的命令，用本机已固定的公钥改固定仓库，同时升级到最新版：

```sh
sudo sh install-agent.sh --repo xingcanlee/moni-rs --update-public-key /etc/moni/release.pub
```

更换发布信任根属于管理员操作：先核实新公钥，再用 `--update-public-key /trusted/path/release-public.pem` 显式配置。安装器不会用内置公钥静默覆盖已有固定公钥。fork 发布时需要同步修改仓库公钥和安装器内置公钥。

安装器把仓库与公钥固定在 root 拥有的 `/etc/moni/update.conf` 和 `/etc/moni/release.pub`，把 helper 放在 `/usr/local/libexec/moni-agent-update.sh`。监控进程只得到 `MONI_UPDATE_REPO`，通过 `wss://` 连接时声明升级能力。请求目录属于 moni，mode 0700；root 私有状态、并发锁及上一版本保存在 `/var/lib/moni-update`。升级请求按完整文件原子发布，helper 先原子移入 root 私有目录再检查，避免跟随请求符号链接。

helper 限制 HTTPS、连接/下载超时和产物大小，先把 latest 解析到明确 tag，禁止降级；验签失败或版本不符不替换现有程序。替换前保留旧程序，新进程必须在 45 秒内完成 Hub Welcome 握手，并写入匹配目标版本与 systemd MainPID 的健康标记，再持续保持 active，否则恢复旧程序并重启。健康标记不是远程证明，Hub 另外等待新连接报告目标版本；下载、验签或回退失败会最终显示为任务超时，详细原因由主机 systemd 日志排查。断电或 SIGKILL 发生在替换过程中时，root 私有 pending 标记会使下次 helper 运行先恢复上一版本；未启用自动 timer 时需要手动启动更新服务完成该恢复。

## 管理 API

部署变量 `AGENT_RELEASE_REPO` 必须与主机固定仓库一致。管理页可调用 `POST /api/agent-updates` 指定版本及服务器 ID，再轮询 `GET /api/agent-updates`；类型与终态见 [api.md §7](api.md#7-管理端统一升级)。管理页「服务器」列表显示每台 Agent 的版本；面板版本（与 Agent 同一 tag 发布）高于 Agent 时提供「升级到 vX.Y.Z」和「全部升级」，有任务进行中时每 5 秒轮询，失败原因显示在对应行。离线任务及状态保存在 SQLite，DO 重建不会丢失。

## 安全审查范围

更新不能绕过本机公钥信任：管理端被盗也不能让 helper 安装未签名的任意程序；签名私钥或可信发布代码被控制仍可能导致整批主机执行恶意程序，需保护仓库和 Actions Secret。监控用户不能修改 helper、固定仓库或公钥。管理端的成功状态依据 Agent 自报版本，不是密码学远程证明；Agent token 泄露后，攻击者仍能伪报版本和指标。

同时修复了管理员改密码后旧 Cookie 仍有效、重复 Hello 反复写库、完全相同 Rollup 重试仍写库的问题。公开看板仍会消耗共享免费额度，公开 WebSocket 握手不能依靠历史缓存消除成本；本次没有添加 Cloudflare 入口限流规则。Agent token 泄露也仍可能被用于制造连接或不同的有效数据，应及时轮换；这些剩余风险不能用签名更新替代处理。
