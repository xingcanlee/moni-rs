import { useSyncExternalStore } from "react";
import type { ActiveAlert, DashboardEvent, ServerStatus } from "@/api/generated";
import { api, ApiError, UNAUTHORIZED_EVENT } from "@/lib/api";

export type ConnState = "connecting" | "open" | "closed";

export type LiveState = {
  conn: ConnState;
  /** True once the first snapshot has arrived. */
  ready: boolean;
  servers: ReadonlyMap<string, ServerStatus>;
  /** Stable across samples for navigation and server administration. */
  directory: ReadonlyMap<string, ServerStatus>;
  alerts: readonly ActiveAlert[];
  /** Recent live frames per server (client memory only) for card sparklines. */
  recent: ReadonlyMap<string, readonly RecentPoint[]>;
};

export type RecentPoint = { ts: number; cpu: number; rx: number; tx: number };
const RECENT_MAX = 90;

const EMPTY: LiveState = { conn: "closed", ready: false, servers: new Map(), directory: new Map(), alerts: [], recent: new Map() };
let state: LiveState = EMPTY;
const listeners = new Set<() => void>();

let pendingFrame = 0;
function notify() {
  pendingFrame = 0;
  listeners.forEach((l) => l());
}

function set(next: Partial<LiveState>, sample = false) {
  if (next.servers && !sample) next.directory = next.servers;
  state = { ...state, ...next };
  if (sample) {
    if (!pendingFrame) pendingFrame = requestAnimationFrame(notify);
  } else {
    cancelAnimationFrame(pendingFrame);
    notify();
  }
}

const alertKey = (a: ActiveAlert) => `${a.rule_id}\u0000${a.server_id}`;

function countFiring(servers: Map<string, ServerStatus>, alerts: readonly ActiveAlert[]) {
  for (const [id, s] of servers) {
    const n = alerts.filter((a) => a.server_id === id).length;
    if (s.alerts_firing !== n) servers.set(id, { ...s, alerts_firing: n });
  }
}

function apply(ev: DashboardEvent) {
  switch (ev.type) {
    case "snapshot": {
      // Keep sparkline history across reconnects for servers that still exist.
      const servers = new Map(ev.servers.map((s) => [s.id, s]));
      const recent = new Map([...state.recent].filter(([id]) => servers.has(id)));
      set({ ready: true, servers, alerts: ev.alerts, recent });
      return;
    }
    case "server_upsert": {
      const servers = new Map(state.servers);
      servers.set(ev.server.id, ev.server);
      set({ servers });
      return;
    }
    case "server_removed": {
      const servers = new Map(state.servers);
      servers.delete(ev.id);
      const recent = new Map(state.recent);
      recent.delete(ev.id);
      set({ servers, alerts: state.alerts.filter((a) => a.server_id !== ev.id), recent });
      return;
    }
    case "online":
    case "offline":
    case "metrics": {
      const prev = state.servers.get(ev.id);
      if (!prev) return;
      const servers = new Map(state.servers);
      if (ev.type === "online") {
        servers.set(ev.id, { ...prev, online: true, agent_version: ev.agent_version, host: ev.host ?? prev.host });
      } else if (ev.type === "offline") {
        servers.set(ev.id, { ...prev, online: false, metrics: null, last_seen_ms: ev.last_seen_ms });
      } else {
        servers.set(ev.id, { ...prev, online: true, metrics: ev.frame, last_seen_ms: ev.frame.ts_ms });
        const f = ev.frame;
        const points = [...(state.recent.get(ev.id) ?? []), { ts: f.ts_ms, cpu: f.cpu_pct, rx: f.net_rx_bps, tx: f.net_tx_bps }];
        const recent = new Map(state.recent);
        recent.set(ev.id, points.slice(-RECENT_MAX));
        set({ servers, recent }, true);
        return;
      }
      set({ servers });
      return;
    }
    case "traffic": {
      const prev = state.servers.get(ev.id);
      if (!prev) return;
      const servers = new Map(state.servers);
      servers.set(ev.id, { ...prev, traffic_month: ev.traffic });
      set({ servers }, true);
      return;
    }
    case "alert": {
      const key = alertKey(ev.alert);
      const rest = state.alerts.filter((a) => alertKey(a) !== key);
      const alerts = ev.kind === "firing" ? [...rest, ev.alert] : rest;
      const servers = new Map(state.servers);
      countFiring(servers, alerts);
      set({ alerts, servers });
      return;
    }
    default: {
      const unhandled: never = ev;
      console.warn("unknown dashboard event", unhandled);
    }
  }
}

let ws: WebSocket | null = null;
let retryMs = 1000;
let retryTimer: number | undefined;
let wanted: "admin" | "public" | null = null;

function open() {
  if (!wanted) return;
  const proto = location.protocol === "https:" ? "wss" : "ws";
  const sock = new WebSocket(`${proto}://${location.host}/ws/dashboard`);
  ws = sock;
  let opened = false;
  set({ conn: "connecting" });
  sock.onopen = () => {
    if (ws !== sock) return;
    // A receive-only hibernatable socket can delay the server's close frame until the first send.
    sock.send('{"type":"ready"}');
    opened = true;
    retryMs = 1000;
    set({ conn: "open" });
  };
  sock.onmessage = (e) => {
    if (ws !== sock) return;
    try {
      apply(JSON.parse(e.data as string) as DashboardEvent);
    } catch (err) {
      console.warn("bad dashboard event", err);
    }
  };
  sock.onclose = (e) => {
    if (ws !== sock) return;
    ws = null;
    set({ conn: "closed" });
    if (!wanted) return;
    if (e.code === 4003) {
      window.dispatchEvent(new Event(UNAUTHORIZED_EVENT));
      return;
    }
    if (!opened && wanted === "admin") void api.me().catch((err) => {
      if (wanted === "admin" && !ws && err instanceof ApiError && err.status === 401)
        window.dispatchEvent(new Event(UNAUTHORIZED_EVENT));
    });
    retryTimer = window.setTimeout(open, retryMs + Math.random() * 500);
    retryMs = Math.min(retryMs * 2, 30_000);
  };
}

export function connectLive(role: "admin" | "public") {
  if (wanted) return;
  wanted = role;
  open();
}

export function disconnectLive() {
  wanted = null;
  window.clearTimeout(retryTimer);
  ws?.close();
  ws = null;
  state = EMPTY;
  cancelAnimationFrame(pendingFrame);
  notify();
}

/** Reconnect immediately (e.g. tab became visible again) instead of waiting out the backoff. */
export function nudgeLive() {
  if (wanted && !ws) {
    window.clearTimeout(retryTimer);
    retryMs = 1000;
    open();
  }
}

function subscribe(cb: () => void) {
  listeners.add(cb);
  return () => { listeners.delete(cb); };
}

export function useLive<T>(select: (snapshot: LiveState) => T): T {
  return useSyncExternalStore(subscribe, () => select(state));
}
