import { lazy, Suspense, useCallback, useEffect, useRef, useState } from "react";
import type { AppConfig } from "@/api/generated";
import { PageSpinner } from "@/components/common";
import { Button } from "@/components/ui/button";
import { Layout } from "@/components/Layout";
import { api, ApiError, UNAUTHORIZED_EVENT } from "@/lib/api";
import { connectLive, disconnectLive, nudgeLive } from "@/lib/live";
import { navigate, useRoute } from "@/lib/router";
import { Overview } from "@/pages/Overview";

// The public overview is the landing page; charts (uPlot), forms and admin screens load on demand.
const Login = lazy(() => import("@/pages/Login").then((m) => ({ default: m.Login })));
const ServerDetail = lazy(() => import("@/pages/ServerDetail").then((m) => ({ default: m.ServerDetail })));
const Settings = lazy(() => import("@/pages/Settings").then((m) => ({ default: m.Settings })));

function RedirectHome() {
  useEffect(() => navigate({ page: "overview" }), []);
  return null;
}

/** admin: signed in. public: anonymous read-only view. locked: the deployment requires login. */
type Role = "checking" | "admin" | "public" | "locked" | "logoutFailed";

export function App() {
  const [role, setRole] = useState<Role>("checking");
  const [config, setConfig] = useState<AppConfig | null>(null);
  const route = useRoute();

  const session = useRef(0);
  const channel = useRef<BroadcastChannel | null>(null);

  const signedIn = useCallback(() => {
    const current = ++session.current;
    setRole("admin");
    api.config().then((c) => {
      if (current === session.current) setConfig(c);
    }, () => {});
  }, []);

  const signedOut = useCallback(() => {
    const current = ++session.current;
    disconnectLive();
    setConfig(null);
    setRole("checking");
    api.publicInfo().then((p) => p.enabled, () => false).then((enabled) => {
      if (current === session.current) setRole(enabled ? "public" : "locked");
    });
  }, []);

  useEffect(() => {
    const current = ++session.current;
    api.me().then(
      () => { if (current === session.current) signedIn(); },
      () => { if (current === session.current) signedOut(); },
    );
    if ("BroadcastChannel" in window) {
      channel.current = new BroadcastChannel("moni-session");
      channel.current.onmessage = signedOut;
    }
    window.addEventListener(UNAUTHORIZED_EVENT, signedOut);
    return () => {
      channel.current?.close();
      window.removeEventListener(UNAUTHORIZED_EVENT, signedOut);
    };
  }, [signedIn, signedOut]);

  const logout = async () => {
    const current = ++session.current;
    disconnectLive();
    setConfig(null);
    setRole("checking");
    try {
      await api.logout();
    } catch (error) {
      if (!(error instanceof ApiError && error.status === 401)) {
        if (session.current === current) setRole("logoutFailed");
        return;
      }
    }
    channel.current?.postMessage("logout");
    navigate({ page: "overview" });
    signedOut();
  };

  // The server picks the dashboard audience at handshake, so a role change needs a new socket.
  const live = role === "admin" || role === "public";
  useEffect(() => {
    if (!live) return;
    connectLive(role);
    const onVisible = () => {
      if (document.hidden) return;
      nudgeLive();
      if (role !== "admin") return;
      const current = session.current;
      void api.me().catch((err) => {
        if (current === session.current && err instanceof ApiError && err.status === 401) signedOut();
      });
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      document.removeEventListener("visibilitychange", onVisible);
      disconnectLive();
    };
  }, [live, role, signedOut]);

  if (role === "checking") return <PageSpinner />;

  if (role === "logoutFailed") return (
    <main className="grid min-h-dvh place-content-center justify-items-center gap-4 p-6">
      <p role="alert">退出失败，会话可能仍然有效。请检查网络后重试。</p>
      <Button onClick={logout}>重试退出</Button>
    </main>
  );

  const admin = role === "admin";
  const needsLogin = role === "locked" || (!admin && (route.page === "login" || route.page === "settings"));
  if (needsLogin)
    return (
      <Suspense fallback={<PageSpinner />}>
        <Login
          canGoBack={role === "public"}
          onSuccess={() => {
            signedIn();
            if (route.page === "login") navigate({ page: "settings", tab: "servers" });
          }}
        />
      </Suspense>
    );
  if (route.page === "login") return <RedirectHome />;

  return (
    <Layout route={route} admin={admin} onLogout={logout}>
      <Suspense fallback={<PageSpinner />}>
        {route.page === "overview" && <Overview admin={admin} />}
        {route.page === "server" && <ServerDetail id={route.id} admin={admin} />}
        {route.page === "settings" && <Settings tab={route.tab} config={config} />}
      </Suspense>
    </Layout>
  );
}
