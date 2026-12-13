import { ArrowUpCircleIcon, KeyRoundIcon, PencilIcon, PlusIcon, ServerIcon, Trash2Icon, TriangleAlertIcon } from "lucide-react";
import { type FormEvent, useEffect, useState } from "react";
import type { AgentUpdateStatus, AppConfig, ServerStatus, UpdateError } from "@/api/generated";
import { ConfirmAction, CopyButton, EmptyState, PageSpinner, ResponsiveDialog, StatusDot, toastError } from "@/components/common";
import { Flag } from "@/components/Flag";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Field, FieldDescription, FieldError, FieldGroup, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Spinner } from "@/components/ui/spinner";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { api, errorText } from "@/lib/api";
import { ago } from "@/lib/format";
import { useLive } from "@/lib/live";
import { href } from "@/lib/router";
import { useNow } from "@/lib/useNow";
import { cn } from "@/lib/utils";
import { FormActions, Toolbar } from "./SettingsForms";
import installerUrl from "../../../scripts/install-agent.sh?url";
import openWrtInstallerUrl from "../../../scripts/install-openwrt.sh?url";

/* ---------------------------------------------------------------- servers */

function installCommand(config: AppConfig | null): string {
  const proto = location.protocol === "https:" ? "wss" : "ws";
  const server = `${proto}://${location.host}/ws/agent`;
  const repo = config?.agent_release_repo ?? "OWNER/moni-rs";
  return [
    "(set -eu",
    'f=$(mktemp)',
    'trap \'rm -f "$f"\' EXIT',
    `curl -fsSL --max-time 30 --max-filesize 131072 '${location.origin}${installerUrl}' -o "$f"`,
    `echo "${import.meta.env.INSTALLER_SHA256}  $f" | sha256sum -c -`,
    `sudo sh "$f" --repo '${repo}' --server '${server}' --token-stdin)`,
  ].join("\n");
}

function openWrtCommand(repo: string, version: string): string {
  return [
    "(set -eu",
    "umask 077",
    "f=$(mktemp)",
    'trap \'rm -f "$f"\' EXIT',
    `base='${location.origin}'`,
    `(ulimit -f 256; wget -T 30 -O - "$base${openWrtInstallerUrl}" > "$f")`,
    `sha=${import.meta.env.OPENWRT_INSTALLER_SHA256}`,
    'echo "$sha  $f" | sha256sum -c -',
    `sh "$f" --server 'wss://${location.host}/ws/agent' --repo '${repo}' --version '${version}' --token-stdin)`,
  ].join("\n");
}

function InstallCommand({ command }: { command: string }) {
  return (
    <div className="space-y-1.5">
      <div className="flex items-center justify-between">
        <span className="text-sm font-medium">安装命令（运行后按提示粘贴 Token）</span>
        <CopyButton text={command} />
      </div>
      <pre className="rounded-xl bg-[#1b1a19] p-3 font-mono text-xs leading-relaxed break-all whitespace-pre-wrap text-[#f4f3ee] sm:p-4">{command}</pre>
    </div>
  );
}

function TokenReveal({ config, token }: { config: AppConfig | null; token: string }) {
  return (
    <div className="space-y-4">
      <p className="flex items-center gap-2 rounded-lg bg-[color-mix(in_oklab,var(--status-warning)_14%,transparent)] px-3 py-2 text-sm">
        <TriangleAlertIcon className="size-4 shrink-0 text-warn" />
        Token 只显示这一次，请立即保存。
      </p>
      <div className="space-y-1.5">
        <div className="flex items-center justify-between">
          <span className="text-sm font-medium">Token</span>
          <CopyButton text={token} />
        </div>
        <code data-token className="block rounded-md bg-muted px-2.5 py-2 font-mono text-xs leading-5 break-all">
          {token}
        </code>
      </div>
      <Tabs defaultValue="linux">
        <TabsList aria-label="安装平台" className="w-full bg-muted">
          <TabsTrigger value="linux" className="text-xs">Linux (systemd)</TabsTrigger>
          <TabsTrigger value="openwrt" className="text-xs">OpenWrt / ImmortalWrt</TabsTrigger>
        </TabsList>
        <TabsContent value="linux" className="space-y-2">
          <InstallCommand command={installCommand(config)} />
          {!config?.agent_release_repo && (
            <p className="text-xs text-muted-foreground">未配置 AGENT_RELEASE_REPO，请把命令中的 OWNER 替换为你的 GitHub 仓库。</p>
          )}
        </TabsContent>
        <TabsContent value="openwrt" className="space-y-2">
          {location.protocol !== "https:" ? (
            <p>请通过 HTTPS 打开面板，获取路由器安装命令。</p>
          ) : !config?.agent_release_repo || !config.agent_release_version ? (
            <p>请先配置发布仓库并部署已签名的 Agent 稳定版。</p>
          ) : (
            <>
              <p className="text-xs text-muted-foreground">
                在 x86_64 或 ARM64 路由器上以 root 执行。缺少 OpenSSL 时会安装 openssl-util。由 procd 管理，后续需手动升级。
              </p>
              <InstallCommand command={openWrtCommand(config.agent_release_repo, config.agent_release_version)} />
            </>
          )}
        </TabsContent>
      </Tabs>
    </div>
  );
}

function AddServerForm({ onCreated, onCancel }: { onCreated: (server: string, token: string) => void; onCancel: () => void }) {
  const [name, setName] = useState("");
  const [customId, setCustomId] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError("");
    try {
      const res = await api.createServer(name.trim(), customId.trim() || undefined);
      onCreated(res.server.name, res.token);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <form onSubmit={submit}>
      <FieldGroup>
        <Field>
          <FieldLabel htmlFor="server-name">名称</FieldLabel>
          <Input id="server-name" autoFocus value={name} onChange={(e) => setName(e.target.value)} placeholder="例如 香港 01" />
        </Field>
        <Field>
          <FieldLabel htmlFor="server-id">ID（可选）</FieldLabel>
          <Input id="server-id" value={customId} onChange={(e) => setCustomId(e.target.value)} placeholder="hk-01" />
          <FieldDescription>小写字母、数字和 -，最长 32 位；留空则根据名称生成</FieldDescription>
        </Field>
        {error && <FieldError>{error}</FieldError>}
        <FormActions busy={busy} disabled={!name.trim()} label="创建" onCancel={onCancel} />
      </FieldGroup>
    </form>
  );
}

function RenameForm({ server, onDone }: { server: ServerStatus; onDone: () => void }) {
  const [name, setName] = useState(server.name);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError("");
    try {
      await api.renameServer(server.id, name.trim());
      onDone();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <form onSubmit={submit}>
      <FieldGroup>
        <Field>
          <FieldLabel htmlFor="rename">名称</FieldLabel>
          <Input id="rename" autoFocus value={name} onChange={(e) => setName(e.target.value)} />
        </Field>
        {error && <FieldError>{error}</FieldError>}
        <FormActions busy={busy} disabled={!name.trim()} label="保存" onCancel={onDone} />
      </FieldGroup>
    </form>
  );
}

/* ---------------------------------------------------------------- updates */

/** Zero-padded parts compare as strings; release versions have at most 9 digits per part. */
function versionKey(v: string | null): string | null {
  const m = v && /^v?(\d{1,9})\.(\d{1,9})\.(\d{1,9})$/.exec(v);
  return m ? m.slice(1).map((p) => p.padStart(9, "0")).join(".") : null;
}

function olderThan(current: string | null, target: string): boolean {
  const a = versionKey(current);
  const b = versionKey(target);
  return a != null && b != null && a < b;
}

const UPDATE_ERRORS: Record<UpdateError, string> = {
  disabled: "主机未启用升级",
  repo_mismatch: "上次升级时发布仓库不一致，迁移仓库需同时指定 --repo 和 --update-public-key（见 docs/agent-updates.md）",
  insecure_transport: "仅 wss:// 连接支持升级",
  invalid_version: "版本号无效",
  downgrade: "不支持降级",
  busy: "主机正在执行另一项升级",
  request_failed: "升级失败，主机已回退到原版本",
  timeout: "超时未完成，请查看主机 journalctl -u moni-agent-update",
  unsupported: "主机未启用远程升级。OpenWrt 请在路由器上用 /etc/moni/install.sh 手动升级。",
};

function updateNote(job: AgentUpdateStatus, agentVersion: string | null): { text: string; tone: "busy" | "error" } | null {
  if (job.state === "queued") return { text: `等待升级到 ${job.version}`, tone: "busy" };
  if (job.state === "accepted") return { text: `正在升级到 ${job.version}`, tone: "busy" };
  if (job.state === "failed" || job.state === "unsupported") {
    // A manual upgrade leaves the last panel job unchanged.
    const current = versionKey(agentVersion);
    const target = versionKey(job.version);
    if (current && target && current >= target) return null;
    return { text: UPDATE_ERRORS[job.error ?? "unsupported"], tone: "error" };
  }
  return null;
}

function useAgentUpdates(enabled: boolean) {
  const [jobs, setJobs] = useState(new Map<string, AgentUpdateStatus>());
  const [revision, setRevision] = useState(0);
  const merge = (list: AgentUpdateStatus[]) => {
    setJobs((old) => {
      const next = new Map(old);
      for (const j of list) next.set(j.server_id, j);
      return next;
    });
    setRevision((n) => n + 1);
  };

  useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();
    const { signal } = controller;
    let timer: number | undefined;
    let delay = 5000;
    let running = false;

    async function refresh() {
      window.clearTimeout(timer);
      if (document.hidden || running) return;
      running = true;
      try {
        const list = await api.agentUpdates(signal);
        if (signal.aborted) return;
        // GET is authoritative, including removals. POST returns only the requested jobs.
        setJobs(new Map(list.map((j) => [j.server_id, j])));
        if (!list.some((j) => j.state === "queued" || j.state === "accepted")) return;
        delay = 5000;
      } catch (error) {
        if (signal.aborted) return;
        if (delay === 5000) toastError(error);
        delay = Math.min(60_000, delay * 2);
      } finally {
        running = false;
      }
      timer = window.setTimeout(refresh, delay);
    }
    void refresh();
    document.addEventListener("visibilitychange", refresh);
    return () => {
      controller.abort();
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [enabled, revision]);
  return { jobs, merge };
}

export function ServersTab({ config }: { config: AppConfig | null }) {
  const servers = useLive((s) => s.directory);
  const ready = useLive((s) => s.ready);
  const now = useNow();
  const [adding, setAdding] = useState(false);
  const [token, setToken] = useState<{ server: string; token: string } | null>(null);
  const [editing, setEditing] = useState<ServerStatus | null>(null);
  const target = config?.agent_release_repo ? config.agent_release_version : null;
  const { jobs, merge } = useAgentUpdates(Boolean(config?.agent_release_repo));

  const list = [...servers.values()].sort((a, b) => a.name.localeCompare(b.name));
  const pending = (id: string) => {
    const state = jobs.get(id)?.state;
    return state === "queued" || state === "accepted";
  };
  const outdated = target ? list.filter((s) => olderThan(s.agent_version, target) && !pending(s.id)) : [];

  const upgrade = async (ids: string[]) => {
    if (!target) return;
    try {
      merge(await api.updateAgents(target, ids));
    } catch (err) {
      toastError(err);
    }
  };

  return (
    <div className="space-y-4">
      <Toolbar text="每台服务器使用独立 token；轮换或删除会立即断开对应 Agent。">
        <div className="flex flex-col gap-2 sm:flex-row">
          {target && outdated.length > 1 && (
            <ConfirmAction
              title={`把 ${outdated.length} 台服务器的 Agent 升级到 ${target}？`}
              description="主机下载并验证签名后替换程序，期间会短暂离线；新版本启动失败会自动回退。"
              action="全部升级"
              destructive={false}
              onConfirm={() => upgrade(outdated.map((s) => s.id))}
              trigger={
                <Button size="lg" variant="outline">
                  <ArrowUpCircleIcon data-icon="inline-start" />
                  全部升级到 {target}
                </Button>
              }
            />
          )}
          <Button size="lg" onClick={() => setAdding(true)}>
            <PlusIcon data-icon="inline-start" />
            添加服务器
          </Button>
        </div>
      </Toolbar>

      {!ready ? (
        <PageSpinner />
      ) : list.length === 0 ? (
        <EmptyState title="还没有服务器" icon={<ServerIcon />} />
      ) : (
        <Card className="gap-0 divide-y py-0">
          {list.map((s) => (
            <div key={s.id} data-server-row className="flex flex-col gap-3 px-4 py-3.5 sm:flex-row sm:items-center sm:px-5">
              <div className="flex min-w-0 flex-1 items-center gap-3">
                <Flag code={s.country} className="text-base" />
                <div className="min-w-0 flex-1">
                  <a href={href({ page: "server", id: s.id })} className="block truncate leading-5 font-medium underline-offset-2 hover:underline">
                    {s.name}
                  </a>
                  <div className="mt-0.5 flex min-h-4 flex-wrap items-center gap-x-1.5 gap-y-1 text-xs leading-4 text-muted-foreground">
                    <span className="truncate font-mono">{s.id}</span>
                    {s.agent_version && (
                      <Badge variant="outline" className="h-4 px-1.5 font-mono text-[11px]">
                        v{s.agent_version}
                      </Badge>
                    )}
                    <UpdateHint job={jobs.get(s.id)} agentVersion={s.agent_version} />
                  </div>
                </div>
                <div className="flex shrink-0 items-center gap-1.5 text-xs text-muted-foreground">
                  <StatusDot online={s.online} />
                  {!s.online && <span className="hidden sm:inline">· {s.last_seen_ms ? ago(s.last_seen_ms, now) : "从未连接"}</span>}
                </div>
              </div>
              <div className="-mx-2 flex gap-1 sm:mx-0">
                {target && olderThan(s.agent_version, target) && !pending(s.id) && (
                  <Button size="sm" variant="ghost" className="text-primary hover:text-primary" onClick={() => void upgrade([s.id])}>
                    <ArrowUpCircleIcon data-icon="inline-start" />
                    {/* Short labels keep all four actions on one line at phone width. */}
                    <span className="sm:hidden">升级</span>
                    <span className="hidden sm:inline">升级到 {target}</span>
                  </Button>
                )}
                <Button size="sm" variant="ghost" onClick={() => setEditing(s)}>
                  <PencilIcon data-icon="inline-start" />
                  重命名
                </Button>
                <ConfirmAction
                  title={`轮换「${s.name}」的 Token？`}
                  description="当前 Agent 将被断开，需要用新 token 重新安装。"
                  action="轮换"
                  destructive={false}
                  onConfirm={async () => {
                    const res = await api.rotateToken(s.id);
                    setToken({ server: s.name, token: res.token });
                  }}
                  trigger={
                    <Button size="sm" variant="ghost">
                      <KeyRoundIcon data-icon="inline-start" />
                      <span className="hidden sm:inline">轮换</span> Token
                    </Button>
                  }
                />
                <ConfirmAction
                  title={`删除「${s.name}」？`}
                  description="服务器及其全部历史数据都会被删除，此操作不可撤销。"
                  action="删除"
                  onConfirm={() => api.deleteServer(s.id)}
                  trigger={
                    <Button size="sm" variant="ghost" className="ml-auto text-destructive hover:bg-destructive/10 hover:text-destructive sm:ml-0">
                      <Trash2Icon data-icon="inline-start" />
                      删除
                    </Button>
                  }
                />
              </div>
            </div>
          ))}
        </Card>
      )}

      <ResponsiveDialog open={adding} onOpenChange={setAdding} title="添加服务器">
        <AddServerForm
          onCancel={() => setAdding(false)}
          onCreated={(server, t) => {
            setAdding(false);
            setToken({ server, token: t });
          }}
        />
      </ResponsiveDialog>

      <ResponsiveDialog open={token != null} onOpenChange={(o) => !o && setToken(null)} title={`${token?.server ?? ""} 的安装信息`}>
        {token && <TokenReveal config={config} token={token.token} />}
        <div className="flex justify-end pt-4 sm:pt-1">
          <Button size="lg" className="w-full sm:w-auto" onClick={() => setToken(null)}>
            我已保存
          </Button>
        </div>
      </ResponsiveDialog>

      <ResponsiveDialog open={editing != null} onOpenChange={(o) => !o && setEditing(null)} title="重命名">
        {editing && <RenameForm server={editing} onDone={() => setEditing(null)} />}
      </ResponsiveDialog>
    </div>
  );
}

function UpdateHint({ job, agentVersion }: { job: AgentUpdateStatus | undefined; agentVersion: string | null }) {
  const note = job && updateNote(job, agentVersion);
  if (!note) return null;
  return (
    <span className={cn("inline-flex min-w-0 items-center gap-1", note.tone === "error" ? "text-destructive" : "text-foreground")}>
      {note.tone === "busy" && <Spinner className="size-3" />}
      <span className="truncate" title={note.text}>
        {note.text}
      </span>
    </span>
  );
}
