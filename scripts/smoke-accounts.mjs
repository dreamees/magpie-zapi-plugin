import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve, relative, isAbsolute } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { spawn, spawnSync } from "node:child_process";
import { createServer } from "node:net";
import { MemoryVault } from "../lib/vault.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const defaultWindows = join(process.env.LOCALAPPDATA || "", "Programs", "magpie", "magpie.com");
const executable = process.env.MAGPIE_BIN || (process.platform === "win32" && existsSync(defaultWindows) ? defaultWindows : "magpie");
const sandbox = await mkdtemp(join(tmpdir(), "zapi-accounts-smoke-"));
const config = join(sandbox, "magpie"), fixture = join(sandbox, "fixture");
const env = { ...process.env, XDG_CONFIG_HOME: sandbox, HOME: sandbox, USERPROFILE: sandbox,
  CODEX_HOME: join(sandbox, ".codex"), CLAUDE_CONFIG_DIR: join(sandbox, ".claude") };
delete env.MAGPIE_NO_ACCOUNTS;
let child, control;
const freePort = () => new Promise((done, fail) => {
  const server = createServer();
  server.on("error", fail);
  server.listen(0, "127.0.0.1", () => {
    const port = server.address().port;
    server.close(error => error ? fail(error) : done(port));
  });
});
function run(args) {
  const result = spawnSync(executable, args, { cwd: root, env, encoding: "utf8", windowsHide: true, timeout: 60000 });
  if (result.error || result.status !== 0) throw new Error("隔离 Magpie 命令未完成");
  return result.stdout;
}
try {
  env.MAGPIE_ADDR = `127.0.0.1:${await freePort()}`;
  assert.ok(run(["data"]).replaceAll("\\", "/").toLowerCase().includes(sandbox.replaceAll("\\", "/").toLowerCase()));
  await mkdir(fixture);
  await writeFile(join(fixture, "package.json"), JSON.stringify({ name: "synthetic-zapi-accounts", version: "0.0.0", type: "module", main: "index.mjs" }));
  await writeFile(join(fixture, "index.mjs"), `
import { createPlugin } from ${JSON.stringify(pathToFileURL(join(root, "lib/plugin.mjs")).href)};
import { MemoryVault } from ${JSON.stringify(pathToFileURL(join(root, "lib/vault.mjs")).href)};
const group = { id: 901, name: "Synthetic group", platform: "openai", status: "active", rate_multiplier: 0.55 };
export default { id: "synthetic-zapi-accounts", server: async (input, options) => {
  const vault = new MemoryVault(), users = [1001, 1002].map((id, index) => ({
    user: { id, email: index ? "second@example.invalid" : "first@example.invalid", balance: index ? 7 : 12 },
    access: "synthetic-access-" + id, refresh: "synthetic-refresh-" + id, expires: Date.now() + 3600000,
    keys: [{ id, name: "同名 API", group_id: 901, group, key: "synthetic-model-key-" + id, status: "active", quota: 0 }],
  }));
  for (const data of users) await vault.put(vault.ref(data.user.id), data);
  const client = {
    origin: "https://api.zicc.cc",
    me: async token => users.find(data => data.access === token).user,
    keys: async token => users.find(data => data.access === token).keys,
    groups: async () => [group], rates: async () => ({}), settings: async () => ({}),
    monitors: async () => ({ items: [{ group_name: group.name, primary_model: "gpt-shared",
      primary_status: "operational", primary_latency_ms: 1234, availability_7d: 99.5,
      last_checked_at: new Date().toISOString() }] }),
    models: async key => [{ id: key.id === 1001 ? "gpt-only-a" : "gpt-only-b" }, { id: "gpt-shared" }, { id: "claude-fixture" },
      ...(key.id === 1001 ? [{ id: "gpt-image-fixture" }, { id: "grok-imagine-video-fixture" }] : [])],
    checkinStatus: async token => ({ enabled: true, eligible: true,
      claimed_today: checked.has(token), today_reward: 0.1 }),
    claim: async token => { checked.add(token); return { reward: 0.1 }; },
    fetch: async () => { throw new Error("This inventory fixture never performs generation"); },
  };
  const checked = new Set();
  return createPlugin(input, options, { vault, client });
} };
`);
  run(["plugin", "add", fixture]);
  await mkdir(config, { recursive: true });
  const refs = new MemoryVault();
  await writeFile(join(config, "plugin-auth.json"), JSON.stringify(Object.fromEntries([1001, 1002].map((id, index) => [
    index ? "zapi-connect#synthetic" : "zapi-connect",
    { type: "oauth", access: `local-vault:${refs.ref(id)}:synthetic`, refresh: `local-vault:${refs.ref(id)}:synthetic`,
      expires: Date.now() + 3600000, zapiVault: refs.ref(id),
      accountId: index ? "second@example.invalid" : "first@example.invalid", uid: String(id) },
  ]))));
  const webPort = await freePort();
  const base = `http://127.0.0.1:${webPort}`;
  child = spawn(executable, ["web", "--gateway", "--no-open", "--addr", `127.0.0.1:${webPort}`], {
    cwd: root, env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
  });
  const url = await new Promise((done, fail) => {
    let output = "", ready = false;
    const timeout = setTimeout(() => fail(new Error("隔离 Magpie 网页启动超时")), 30000);
    const read = chunk => {
      output += chunk;
      const match = output.match(/https?:\/\/127\.0\.0\.1:\d+\/\?k=[^\s\x1b]+/);
      if (match && !ready) { ready = true; clearTimeout(timeout); done(match[0]); }
    };
    child.stdout.on("data", read); child.stderr.on("data", read);
    child.once("error", () => { clearTimeout(timeout); fail(new Error("无法启动隔离 Magpie")); });
    child.once("exit", () => { clearTimeout(timeout); if (!ready) fail(new Error("隔离 Magpie 提前退出")); });
  });
  const signIn = await fetch(url, { redirect: "manual" });
  const cookie = signIn.headers.getSetCookie().map(value => value.split(";")[0]).join("; ");
  await signIn.body?.cancel();
  const headers = { cookie, origin: base, "content-type": "application/json" };
  control = { base, headers };
  const refresh = await fetch(base + "/api/provider/models", { method: "POST", headers, body: JSON.stringify({ id: "zapi-connect" }) });
  assert.ok(refresh.ok, "隔离供应商刷新失败");
  await refresh.body?.cancel();
  const providers = await (await fetch(base + "/api/providers", { headers })).json();
  const provider = providers.providers.find(item => item.id === "zapi-connect");
  assert.equal(provider.account.logins.length, 2);
  for (const id of ["gpt-only-a--g901", "gpt-only-b--g901", "gpt-shared--g901"])
    assert.ok(provider.models.some(model => model.id === id), "第二账号独有模型未进入并集");
  assert.ok(provider.models.every(model => model.name === model.id.replace(/--g901$/g, "") + " · 同名 API0.55x"));
  assert.deepEqual(provider.drawIds.sort(), ["gpt-image-fixture--g901"]);
  assert.deepEqual(provider.filmIds.sort(), ["grok-imagine-video-fixture--g901"]);
  const quotaRefresh = await fetch(base + "/api/usage/quotas/refresh?provider=zapi-connect", { method: "POST", headers, body: "{}" });
  assert.ok(quotaRefresh.ok, "隔离账号监测卡片刷新失败");
  await quotaRefresh.body?.cancel();
  const quotas = await (await fetch(base + "/api/usage/quotas", { headers })).json();
  const own = quotas.filter(item => item.provider === "zapi-connect" || item.provider === "plugin:zapi-connect");
  assert.equal(own.length, 2);
  assert.deepEqual(own.map(item => item.balance).sort(), ["$12.0000", "$7.0000"]);
  assert.ok(own.every(item => item.windows?.some(window => window.name === "官网连通性" && window.display.includes("🟢可用 1"))));
  assert.ok(own.every(item => item.windows?.some(window => window.name.startsWith("API · 同名 API"))));
  const { keyOption } = await import("../lib/keys.mjs");
  const firstKey = keyOption(refs.ref(1001), 1001), secondKey = keyOption(refs.ref(1002), 1002);
  const setOption = async (key, on) => {
    const response = await fetch(base + "/api/settings/plugin-option", {
      method: "POST", headers, body: JSON.stringify({ provider: "zapi-connect", key, on }),
    });
    assert.ok(response.ok);
    await response.body?.cancel();
    const refreshed = await fetch(base + "/api/provider/models", { method: "POST", headers, body: JSON.stringify({ id: "zapi-connect" }) });
    assert.ok(refreshed.ok); await refreshed.body?.cancel();
    return (await (await fetch(base + "/api/providers", { headers })).json()).providers.find(item => item.id === "zapi-connect");
  };
  const disabled = await setOption(firstKey, true);
  assert.equal(disabled.account.logins.length, 2);
  assert.ok(!disabled.models.some(model => model.id === "gpt-only-a--g901"));
  assert.ok(disabled.models.some(model => model.id === "gpt-only-b--g901"));
  assert.ok(disabled.models.some(model => model.id === "gpt-shared--g901"));
  const noApis = await setOption(secondKey, true);
  assert.equal(noApis.models.length, 0, "两个账号的 API 全关后不能留下虚假可用模型");
  const checkin = await fetch(base + "/api/usage/plugin-checkin", {
    method: "POST", headers, body: JSON.stringify({ provider: "zapi-connect" }),
  });
  assert.ok(checkin.ok);
  const checkins = await checkin.json();
  assert.equal(checkins.length, 2);
  assert.ok(checkins.every(row => ["claimed", "done"].includes(row.outcome)));
  await setOption(firstKey, false);
  const restored = await setOption(secondKey, false);
  assert.equal(restored.models.length, provider.models.length);
  const focus = await fetch(base + "/api/settings/plugin-option", {
    method: "POST", headers, body: JSON.stringify({ provider: "zapi-connect", key: "only_claude", on: true }),
  });
  assert.ok(focus.ok, "原生模型分类选项保存失败");
  await focus.body?.cancel();
  const filtered = await fetch(base + "/api/provider/models", { method: "POST", headers, body: JSON.stringify({ id: "zapi-connect" }) });
  assert.ok(filtered.ok, "原生分类目录刷新失败");
  await filtered.body?.cancel();
  const focused = (await (await fetch(base + "/api/providers", { headers })).json()).providers.find(item => item.id === "zapi-connect");
  assert.deepEqual(focused.models.map(model => model.id), ["claude-fixture--g901"]);
  console.log(JSON.stringify({
    isolated: true, syntheticAccounts: 2, nativeAccountCards: 2, accountModelUnionVerified: true,
    modelFirstNamesVerified: true, nativeCategoryFilterVerified: true, nativeHealthCardsVerified: true,
    namedApiOwnershipVerified: true, nativeApiSwitchesVerified: true, allApisOffVerified: true,
    twoAccountCheckinWithApisOffVerified: true,
    nativeImageModels: 1, nativeVideoModels: 1, paidGenerationRequests: 0,
  }, null, 2));
} finally {
  if (control) await fetch(control.base + "/api/window/quit?now=1", { method: "POST", headers: control.headers, body: "{}" }).catch(() => {});
  if (child && child.exitCode === null) await new Promise(done => {
    const timer = setTimeout(() => { child.kill(); done(); }, 5000);
    child.once("exit", () => { clearTimeout(timer); done(); });
  });
  const owned = relative(resolve(tmpdir()), resolve(sandbox));
  if (owned && !owned.startsWith("..") && !isAbsolute(owned) && owned.startsWith("zapi-accounts-smoke-"))
    await rm(sandbox, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
}
