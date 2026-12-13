// Browser smoke test against a running Worker: exercises every write the UI performs
// through the real cookie + Origin path. Usage:
//   MONI_BASE=http://127.0.0.1:8787 MONI_PASSWORD=dev-admin pnpm test:smoke
// Uses the Playwright-managed Chromium (`pnpm exec playwright-core install chromium`) unless
// CHROME_PATH points at another Chromium build.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chromium } from "playwright-core";

const base = process.env.MONI_BASE ?? "http://127.0.0.1:8787";
const password = process.env.MONI_PASSWORD ?? "dev-admin";
const name = `smoke-${Date.now().toString(36)}`;

const browser = await chromium.launch(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {});
const context = await browser.newContext({ viewport: { width: 1280, height: 860 } });
const page = await context.newPage();
const failures = [];
page.on("pageerror", (e) => failures.push(`page error: ${e.message}`));
page.on("response", (r) => {
  const url = new URL(r.url());
  // /api/auth/me answers 401 before login by design.
  if (url.pathname.startsWith("/api/") && r.status() >= 400 && url.pathname !== "/api/auth/me")
    failures.push(`${r.request().method()} ${url.pathname} → ${r.status()}`);
});
// Confirmations are in-page alert dialogs; a native one would be a regression.
page.on("dialog", (d) => {
  failures.push(`native ${d.type()} dialog: ${d.message()}`);
  void d.dismiss();
});

const dialog = () => page.getByRole("dialog");
/** Answers an in-page confirmation by pressing its action button. */
const confirm = (action) => page.getByRole("alertdialog").getByRole("button", { name: action }).click();

async function checkInstallCommand() {
  const token = await page.locator("[data-token]").textContent();
  assert.match(token ?? "", /^mn_[a-z0-9-]+_[A-Za-z0-9_-]{43}$/);
  const command = await dialog().locator("pre").innerText();
  assert.ok(!command.includes(token) && command.includes("--token-stdin"));
  assert.ok(command.includes("sha256sum -c") && !command.includes("| sudo"));
  if (base.startsWith("http:")) {
    await dialog().getByRole("tab", { name: /OpenWrt/ }).click();
    await dialog().getByText(/请通过 HTTPS/).waitFor();
  }
}

const step = async (label, fn) => {
  await fn();
  console.log(`✓ ${label}`);
};

try {
  await step("public overview, then login", async () => {
    await page.goto(base);
    await page.waitForSelector("text=实时", { timeout: 10_000 });
    assert.equal(await page.getByRole("link", { name: "管理" }).count(), 0, "public view must not link to settings");
    await page.click("text=登录");
    await page.fill('input[type="password"]', password);
    await page.click('button[type="submit"]');
    await page.waitForSelector("main");
    await page.waitForSelector("text=实时", { timeout: 10_000 });
  });

  await step("create server (POST JSON)", async () => {
    await page.goto(`${base}/#/settings/servers`);
    await page.click("text=添加服务器");
    await page.fill('input[placeholder="例如 香港 01"]', name);
    await dialog().locator('button[type="submit"]').click();
    await page.waitForSelector("text=Token 只显示这一次");
    await checkInstallCommand();
    await page.click("text=我已保存");
  });

  const row = () => page.locator("[data-server-row]", { hasText: name });

  await step("rename server (PATCH JSON)", async () => {
    await row().locator("text=重命名").click();
    await dialog().locator("input").fill(`${name}-r`);
    await dialog().locator('button[type="submit"]').click();
    await page.waitForSelector(`text=${name}-r`);
  });

  await step("rotate token (bodyless POST)", async () => {
    await row().locator("text=轮换 Token").click();
    await confirm("轮换");
    await page.waitForSelector("text=Token 只显示这一次");
    await checkInstallCommand();
    await page.click("text=我已保存");
  });

  await step("server detail renders", async () => {
    await row().locator("a").click();
    await page.waitForSelector("text=历史");
    await page.waitForSelector("text=Agent 尚未连接");
    await page.goBack();
    await page.waitForSelector(`text=${name}-r`);
  });

  await step("alert rule create / toggle / delete", async () => {
    await page.goto(`${base}/#/settings/alerts`);
    await page.click("text=添加规则");
    await dialog().locator('input[placeholder="CPU 过高"]').fill(`${name}-rule`);
    await dialog().locator('button[type="submit"]').click();
    const rule = page.locator("[data-rule-row]", { hasText: `${name}-rule` });
    await rule.getByRole("switch").click();
    await rule.locator("text=已停用").waitFor();
    await rule.getByRole("button", { name: "删除" }).click();
    await confirm("删除");
    await rule.waitFor({ state: "detached" });
  });

  await step("notification test (bodyless POST)", async () => {
    await page.goto(`${base}/#/settings/notify`);
    await page.click("text=发送测试通知");
    // Without notification secrets each channel reports "未启用"; with them, "发送成功" or an error.
    const result = page.getByText("未启用").or(page.getByText("发送成功")).first();
    await result.waitFor({ timeout: 10_000 });
  });

  await step("delete server (DELETE)", async () => {
    await page.goto(`${base}/#/settings/servers`);
    await row().locator("text=删除").click();
    await confirm("删除");
    await row().waitFor({ state: "detached" });
  });

  await step("logout failure, retry and cross-tab sign-out", async () => {
    const other = await page.context().newPage();
    await other.goto(base);
    await other.getByRole("button", { name: "退出" }).waitFor();
    await page.route("**/api/auth/logout", (r) => r.abort(), { times: 1 });
    await page.getByRole("button", { name: "退出" }).click();
    await page.getByText(/退出失败/).waitFor();
    assert.equal(await page.locator("[data-server-row], [data-token]").count(), 0);
    await page.getByRole("button", { name: "重试退出" }).click();
    await page.waitForSelector("a:has-text('登录')");
    await other.waitForSelector("a:has-text('登录')");
    await other.close();
    await page.goto(`${base}/#/settings/servers`);
    await page.waitForSelector('input[type="password"]');
  });

  await step("OpenWrt installation on a phone over HTTPS", async () => {
    const mobile = await browser.newPage({ viewport: { width: 375, height: 812 } });
    const token = "mn_router_" + "x".repeat(43);
    const fixtures = {
      "/api/public": { enabled: false, appearance: { theme: "clay", mode: "system", locked: false } },
      "/api/auth/me": { authenticated: true },
      "/api/config": { version: "0.3.0", agent_release_repo: "example/project", agent_release_version: "v0.1.4" },
      "/api/agent-updates": [],
      "/api/servers": { server: { name: "router" }, token },
    };
    await mobile.route("https://panel.test/**", async (route) => {
      const path = new URL(route.request().url()).pathname;
      if (path.startsWith("/api/")) return route.fulfill({ json: fixtures[path] });
      return route.fulfill({ response: await route.fetch({ url: base + path }) });
    });
    await mobile.routeWebSocket("**/ws/dashboard", (ws) =>
      ws.send(JSON.stringify({ type: "snapshot", servers: [], alerts: [] })));
    await mobile.goto("https://panel.test/#/settings/servers");
    await mobile.getByText("添加服务器").click();
    await mobile.locator("#server-name").fill("router");
    await mobile.locator('button[type="submit"]').click();
    await mobile.getByRole("tab", { name: /OpenWrt/ }).click();
    const command = await mobile.locator("pre").filter({ hasText: "wget" }).textContent();
    assert.ok(!command.includes(token) && !/curl|sudo|\|\s*sh\b/.test(command));
    assert.ok(command.includes("--server 'wss://panel.test/ws/agent' --repo 'example/project' --version 'v0.1.4' --token-stdin"));
    const asset = command.match(/\/assets\/install-openwrt-[\w-]+\.sh/)[0];
    const file = await mobile.request.get(base + asset);
    assert.ok(file.ok());
    assert.ok(command.includes("sha=" + createHash("sha256").update(await file.body()).digest("hex")));
    assert.ok(command.indexOf("sha256sum -c -") >= 0 && command.indexOf("sha256sum -c -") < command.indexOf('sh "$f"'));
    await mobile.getByText("我已保存").click();
    await mobile.close();
  });

  await step("published target, manual upgrade, job removal, history refresh and keyboard navigation", async () => {
    const servers = ["a", "b"].map((id) => ({
      id, name: "server-" + id, online: false, agent_version: "0.1.0", country: null,
      host: null, metrics: null, alerts_firing: 0, last_seen_ms: null, created_ms: 0,
      traffic_month: { rx_bytes: 0, tx_bytes: 0, since_ms: 0 },
    }));
    let polls = 0;
    let dashboard;
    const failed = { server_id: "b", version: "v0.1.4", state: "failed", error: "repo_mismatch" };
    await page.clock.install();
    await page.route("**/api/auth/me", (r) => r.fulfill({ json: { authenticated: true } }));
    await page.route("**/api/config", (r) => r.fulfill({ json: {
      version: "0.3.0", agent_release_repo: "test/project", agent_release_version: "v0.2.0",
    } }));
    await page.route("**/api/agent-updates", (r) => r.fulfill({ json:
      ++polls === 1 ? [failed, { server_id: "a", version: "v0.2.0", state: "queued" }] : [failed],
    }));
    await page.route("**/history?range=24h", (r) =>
      r.fulfill({ json: { range: "24h", step_ms: 60_000, points: [] } }));
    await page.routeWebSocket("**/ws/dashboard", (ws) => {
      dashboard = ws;
      ws.send(JSON.stringify({ type: "snapshot", servers, alerts: [] }));
    });
    await page.reload();
    await page.getByText("等待升级到 v0.2.0").waitFor();
    const serverB = page.locator("[data-server-row]", { hasText: "server-b" });
    const mismatch = serverB.getByText(/仓库.*不一致/);
    await mismatch.waitFor();
    for (const agent_version of ["0.1.4", "0.1.10"]) {
      dashboard.send(JSON.stringify({ type: "online", id: "b", agent_version, host: null }));
      await serverB.getByText(`v${agent_version}`, { exact: true }).waitFor();
      assert.equal(await mismatch.count(), 0, "Manual upgrade supersedes the failed job");
    }
    await page.clock.fastForward(6000);
    await page.getByText("全部升级到 v0.2.0").waitFor();
    assert.equal(await mismatch.count(), 0, "Refetching a failed job must not revive its warning");
    await page.clock.fastForward(12_000);
    assert.equal(polls, 2);
    await page.getByRole("link", { name: "server-a" }).click();
    await page.getByText("该时间范围内暂无数据").waitFor();
    const next = page.waitForRequest("**/history?range=24h");
    await page.clock.fastForward(301_000);
    await next;
    await page.getByText("24 小时", { exact: true }).focus();
    await page.keyboard.press("ArrowRight");
    assert.equal(await page.evaluate(() => document.activeElement.textContent), "7 天");
    assert.equal(new URL(page.url()).hash, "#/server/a");
  });

  assert.deepEqual(failures, [], `unexpected errors:\n${failures.join("\n")}`);
  console.log("UI smoke passed");
} finally {
  await browser.close();
}
