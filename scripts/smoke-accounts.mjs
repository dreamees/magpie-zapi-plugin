import { createInterface } from "node:readline";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm, readFile, readdir } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve, relative, isAbsolute } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { spawn, spawnSync } from "node:child_process";
import { createServer } from "node:net";
import { MemoryVault } from "../lib/vault.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const pluginRoot = process.argv[2] && !process.argv[2].startsWith("--") ? resolve(process.argv[2]) : root;
const defaultWindows = join(process.env.LOCALAPPDATA || "", "Programs", "magpie", "magpie.com");
const executable = process.env.MAGPIE_BIN || (process.platform === "win32" && existsSync(defaultWindows) ? defaultWindows : "magpie");
const sandbox = await mkdtemp(join(tmpdir(), "zapi-accounts-smoke-"));
const config = join(sandbox, "magpie"), fixture = join(sandbox, "fixture");
const env = { ...process.env, XDG_CONFIG_HOME: sandbox, HOME: sandbox, USERPROFILE: sandbox,
  CODEX_HOME: join(sandbox, ".codex"), CLAUDE_CONFIG_DIR: join(sandbox, ".claude") };
// Keep an optional app-server and the test gateway independent of any running desktop.
for (const name of Object.keys(env)) {
  if (/^CODEX_/i.test(name) && name !== "CODEX_HOME") delete env[name];
}
delete env.MAGPIE_NO_ACCOUNTS;
const existing = process.argv.includes("--existing");
let child, control;
const freePort = () => new Promise((done, fail) => {
  const server = createServer();
  server.on("error", fail);
  server.listen(0, "127.0.0.1", () => {
    const port = server.address().port;
    server.close(error => error ? fail(error) : done(port));
  });
});
// Optional real Codex read-only check. Do not create a turn or send a prompt.
async function verifyCodex(env, slug) {
  if (!process.env.CODEX_BIN) return false;
  const codex = spawn(process.env.CODEX_BIN, ["app-server"], {
    cwd: sandbox, env, windowsHide: true, stdio: ["pipe", "pipe", "ignore"],
  });
  const finished = new Promise(resolve => codex.once("close", resolve));
  const lines = createInterface({ input: codex.stdout });
  const timer = setTimeout(() => codex.kill(), 25000);
  try {
    const send = (id, method, params) => codex.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    send(1, "initialize", { clientInfo: { name: "zapi-test", title: "Z-API test", version: "1.0.0" },
      capabilities: { experimentalApi: true } });
    for await (const line of lines) {
      const packet = JSON.parse(line);
      if (packet.id === 1) {
        assert.ok(packet.result, "Codex 初始化失败");
        send(undefined, "initialized");
        send(2, "model/list", { limit: 100, includeHidden: false });
      } else if (packet.id === 2) {
        const item = packet.result?.data?.find(x => x.id === slug || x.model === slug);
        assert.ok(item?.supportedReasoningEfforts?.some(x => x.reasoningEffort === "ultra"), "Codex 未列出 Ultra");
        return true;
      }
    }
    throw new Error("Codex 未返回目录");
  } finally {
    lines.close();
    codex.stdin.end();
    const stop = setTimeout(() => codex.kill(), 4000);
    await finished;
    clearTimeout(timer);
    clearTimeout(stop);
  }
}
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
import { createPlugin } from ${JSON.stringify(pathToFileURL(join(pluginRoot, "lib/plugin.mjs")).href)};
import { MemoryVault } from ${JSON.stringify(pathToFileURL(join(pluginRoot, "lib/vault.mjs")).href)};
const group = { id: 48, name: "Synthetic group", platform: "openai", status: "active", rate_multiplier: 0.55 };
const claudeGroup = { ...group, id: 38, name: "Synthetic Claude group", long_context_pricing_enabled: true, platform: "anthropic", allow_messages_dispatch: false };
export default { id: "synthetic-zapi-accounts", server: async (input, options) => {
  const vault = new MemoryVault(), users = [1001, 1002].map((id, index) => ({
    user: { id, email: index ? "second@example.invalid" : "first@example.invalid", balance: index ? 7 : 12 },
    access: "synthetic-access-" + id, refresh: "synthetic-refresh-" + id, expires: Date.now() + 3600000,
    keys: [{ id, name: "同名 API", group_id: 48, group, key: "synthetic-model-key-" + id, status: "active", quota: 0 }],
  }));
  users[0].keys.push({ id: 1038, name: "同名 API", group_id: 38, group: claudeGroup,
    key: "synthetic-model-key-1038", status: "active", quota: 0 });
  for (const data of users) await vault.put(vault.ref(data.user.id), data);
  const client = {
    origin: "https://api.zicc.cc",
    me: async token => users.find(data => data.access === token).user,
    keys: async token => users.find(data => data.access === token).keys,
    groups: async () => [group, claudeGroup], rates: async () => ({}), settings: async () => ({}),
    monitors: async () => ({ items: [{ group_name: group.name, primary_model: "gpt-shared",
      primary_status: "operational", primary_latency_ms: 1234, availability_7d: 99.5,
      last_checked_at: new Date().toISOString() }] }),
    models: async key => key.id === 1038 ? [{ id: "claude-fable-5-2" }, { id: "claude-opus-5-5" }, { id: "claude-sonnet-5-5" }] : [{ id: key.id === 1001 ? "gpt-only-a" : "gpt-only-b" }, { id: "gpt-shared" }, { id: "claude-fixture" },
      ...(key.id === 1001 ? [{ id: "gpt-6.3-astra" }, { id: "gpt-image-2.6" }, { id: "grok-imagine-video-fixture" }] : [])],
    checkinStatus: async token => ({ enabled: true, eligible: true,
      claimed_today: checked.has(token), today_reward: 0.1 }),
    claim: async token => { checked.add(token); return { reward: 0.1 }; },
    fetch: async (url, init) => {
      const b = JSON.parse(init.body);
      if (new URL(url).pathname === "/v1/messages") {
        const ok = b.model === "claude-fable-5-2" && init.keepalive === true
          && init.headers.get("x-api-key") === "synthetic-model-key-1038"
          && b.tools?.some(t => t.name === "inspect" && t.input_schema?.type === "object")
          && b.messages?.some(m => m.role === "user" && JSON.stringify(m.content).includes("inspect_test"));
        const used = b.messages?.some(m => Array.isArray(m.content) && m.content.some(p =>
          p.type === "tool_result" && JSON.stringify(p.content).includes("tool_marker")));
        // Magpie asks the Messages upstream for SSE even for a non-streaming client.
        const valid = ok && b.stream && b.output_config?.effort === "high";
        const block = used ? { type: "text", text: "" }
          : { type: "tool_use", id: "toolu_fixture", name: valid ? "inspect" : "FAIL", input: {} };
        const delta = used ? { type: "text_delta", text: valid ? "CLAUDE_ROUNDTRIP_OK" : "FAIL" }
          : { type: "input_json_delta", partial_json: JSON.stringify({ id: 7 }) };
        const events = [
          { type: "message_start", message: { id: used ? "msg_second" : "msg_first", type: "message", role: "assistant",
            model: b.model, content: [], stop_reason: null, usage: { input_tokens: 8, output_tokens: 0 } } },
          { type: "content_block_start", index: 0, content_block: block },
          { type: "content_block_delta", index: 0, delta },
          { type: "content_block_stop", index: 0 },
          { type: "message_delta", delta: { stop_reason: used ? "end_turn" : "tool_use" }, usage: { output_tokens: 9 } },
          { type: "message_stop" },
        ];
        const sse = events.map(e => "event: " + e.type + "\\ndata: " + JSON.stringify(e) + "\\n\\n").join("");
        return new Response(sse, { headers: { "content-type": "text/event-stream" } });
      }
      const ok = new URL(url).pathname === "/v1/responses" && b.model === "gpt-6.3-astra"
        && b.reasoning?.effort === "max" && init.headers.get("authorization") === "Bearer synthetic-model-key-1001";
      return Response.json({ id: "resp_test", object: "response", status: "completed", model: b.model,
        output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: ok ? "ZAPI_FIXTURE_OK" : "FAIL" }] }] });
    },
  };
  const checked = new Set();
  return createPlugin(input, options, { vault, client });
} };
`);
  run(["plugin", "add", fixture]);
  await mkdir(config, { recursive: true });
  if (existing) {
    const settings = join(config, "settings.json");
    const base = existsSync(settings) ? JSON.parse(await readFile(settings, "utf8")) : {};
    await writeFile(settings, JSON.stringify({ ...base, codexAgentsV1: true,
      agentContexts: { codex: { "zapi-connect/gpt-shared--g48": 96000 } } }));
  }
  const refs = new MemoryVault();
  await writeFile(join(config, "plugin-auth.json"), JSON.stringify(Object.fromEntries([1001, 1002].map((id, index) => [
    index ? "zapi-connect#synthetic" : "zapi-connect",
    { type: "oauth", access: `local-vault:${refs.ref(id)}:synthetic`, refresh: `local-vault:${refs.ref(id)}:synthetic`,
      expires: Date.now() + 3600000, zapiVault: refs.ref(id),
      accountId: index ? "second@example.invalid" : "first@example.invalid", uid: String(id) },
  ]))));
  await mkdir(env.CODEX_HOME, { recursive: true });
  const originalToml = 'model = "gpt-6.3-astra"\n' + (existing ?
    '[mcp_servers.zapi-images]\ncommand = "custom-owned"\nenabled = false\n' : '');
  await writeFile(join(env.CODEX_HOME, "config.toml"), originalToml);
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
  // The local web listener can be ready before the plugin host has
  // published its accounts. Wait on read-only inventory, not a POST retry.
  const deadline = Date.now() + 20000;
  for (;;) {
    const inventory = await fetch(base + "/api/providers", { headers, signal: AbortSignal.timeout(10000) });
    assert.ok(inventory.ok, `隔离供应商读取失败 HTTP ${inventory.status}`);
    const { providers } = await inventory.json();
    if (providers.some(p => p.id === "zapi-connect" && p.account?.logins?.length === 2)) break;
    assert.ok(Date.now() < deadline, "隔离供应商两个测试账号未就绪");
    await new Promise(resolve => setTimeout(resolve, 300));
  }
  const refresh = await fetch(base + "/api/provider/models", { method: "POST", headers, body: JSON.stringify({ id: "zapi-connect" }) });
  assert.ok(refresh.ok, "隔离供应商刷新失败");
  await refresh.body?.cancel();
  const providers = await (await fetch(base + "/api/providers", { headers })).json();
  const provider = providers.providers.find(item => item.id === "zapi-connect");
  assert.equal(provider.account.logins.length, 2);
  for (const id of ["gpt-only-a--g48", "gpt-only-b--g48", "gpt-shared--g48"])
    assert.ok(provider.models.some(model => model.id === id), "第二账号独有模型未进入并集");
  assert.ok(provider.models.every(model => model.name === model.id.replace(/--g(?:48|38)$/g, "") + " · 同名 API0.55x"));
  assert.deepEqual(provider.drawIds.sort(), ["gpt-image-2.6--g48"]);
  assert.deepEqual(provider.filmIds.sort(), ["grok-imagine-video-fixture--g48"]);
  // Fresh profile: only the normal model selection. No manual group or window setting.
  const mcpConfig = await readFile(join(env.CODEX_HOME,"config.toml"),"utf8");
  assert.match(mcpConfig, /model = "gpt-6.3-astra"/);
  if (existing) {
    assert.ok(mcpConfig.includes("custom-owned") && !mcpConfig.includes("image-mcp.mjs"));
  } else {
    assert.match(mcpConfig,/image-mcp\.mjs/);
    const imageService = JSON.parse(run(["library","mcp","show","zapi-images"]));
    assert.equal(imageService.local,true);
    assert.equal(imageService.hub,"direct");
    assert.deepEqual(imageService.agents,["codex"]);
    const rpc = spawnSync(imageService.command,imageService.args,{
      env, cwd:sandbox, windowsHide:true, timeout:15000, encoding:"utf8",
      input:JSON.stringify({jsonrpc:"2.0",id:1,method:"tools/list"})+"\n",
    });
    assert.equal(rpc.status,0);
    assert.deepEqual(JSON.parse(rpc.stdout).result.tools.map(t=>t.name),
      ["zapi_image_quote","zapi_generate_image","zapi_image_result","zapi_image_jobs","zapi_image_usage"]);
  }
  const slug = "zapi-connect/gpt-6.3-astra--g48";
  const claudeSlug = "zapi-connect/claude-fable-5-2--g38";
  const opusSlug = "zapi-connect/claude-opus-5-5--g38";
  const sonnetSlug = "zapi-connect/claude-sonnet-5-5--g38";
  const selectLong = async on => {
    const toggle = await fetch(base + "/api/settings/plugin-option", {
      method: "POST", headers, body: JSON.stringify({ provider: "zapi-connect", key: "claude_1m", on }),
    });
    assert.ok(toggle.ok, "未能设置 Claude 长上下文选项");
    await toggle.body?.cancel();
    // On Windows the CLI launcher can exit before its writer. Wait for
    // the actual policy, keeping the exact table assertions below.
    for (let attempt = 0; attempt < 3; attempt++) {
      const updated = await fetch(base + "/api/provider/models", { method: "POST", headers, body: JSON.stringify({ id: "zapi-connect" }) });
      assert.ok(updated.ok);
      await updated.body?.cancel();
      if (existing) return;
      for (let n = 0; n < 10; n++) {
        const state = JSON.parse(await readFile(join(config, "settings.json"), "utf8"));
        if ([claudeSlug, opusSlug, sonnetSlug].every(key =>
          state.agentContexts?.codex?.[key] === (on ? 1000000 : undefined))) return;
        await new Promise(resolve => setTimeout(resolve, 250));
      }
    }
    assert.fail("Claude policy did not reach the expected state");
  };
  await selectLong(true);
  run(["codex", slug]);
  const codexFile = (await readdir(env.CODEX_HOME)).find(x => /^magpie-(?:desktop-)?models\.json$/.test(x));
  assert.ok(codexFile, "缺少 Codex 模型目录");
  const catalog = JSON.parse(await readFile(join(env.CODEX_HOME, codexFile), "utf8")).models;
  const route = catalog.find(m => m.slug === slug);
  assert.ok(route && route.visibility !== "hide");
  assert.equal(route.context_window, 872000);
  assert.equal(route.multi_agent_version, "v2");
  assert.ok(route.supported_reasoning_levels.some(x => x.effort === "ultra"));
  assert.ok(route.supported_reasoning_levels.some(x => x.effort === "max"));
  if (!existing) assert.ok(!route.auto_compact_token_limit || route.auto_compact_token_limit >= 784800,
    "宿主仍在 272K 提前压缩，检查 Codex 模型窗口初始化");
  assert.equal(catalog.find(m => m.slug.endsWith("gpt-shared--g48")).context_window, existing ? 96000 : 128000);
  const conf = JSON.parse(await readFile(join(config, "settings.json"), "utf8"));
  assert.deepEqual(conf.agentContexts?.codex, existing ? { "zapi-connect/gpt-shared--g48": 96000 } : { [slug]: 872000, [claudeSlug]: 1000000, [opusSlug]: 1000000, [sonnetSlug]: 1000000 });
  assert.equal(Boolean(conf.codexAgentsV1), existing);
  assert.equal(existsSync(join(config, "zapi-connector", "codex-windows-v2.json")), !existing);
  // Upgrade from an older manual Max override. Only exercise the local CLI
  // in this temporary profile. The plugin itself must never clear overrides.
  if (existing) {
    run(["model", "spec", slug, "--reasoning-override", "low,medium,high,xhigh,max"]);
    const manual = JSON.parse(await readFile(join(config, "settings.json"), "utf8"));
    assert.equal(manual.modelEffortOverrides?.[slug]?.at(-1), "max");
    run(["model", "spec", slug, "--reasoning-override", "auto"]);
    const restored = JSON.parse(await readFile(join(config, "settings.json"), "utf8"));
    assert.ok(!restored.modelEffortOverrides?.[slug]);
    assert.deepEqual(restored.agentContexts, conf.agentContexts);
    run(["codex", slug]);
  }
  const codexRead = await verifyCodex(env, slug);
  const generated = await readFile(join(env.CODEX_HOME, "config.toml"), "utf8");
  const gateway = /^base_url\s*=\s*"([^"]+)"/m.exec(generated)?.[1];
  const token = /^experimental_bearer_token\s*=\s*"([^"]+)"/m.exec(generated)?.[1];
  assert.ok(gateway && new URL(gateway).origin === "http://" + env.MAGPIE_ADDR, "非测试网关");
  const result = await fetch(gateway.replace(/\/$/, "") + "/responses", {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(15000),
    headers: { "content-type": "application/json", ...(token ? { authorization: "Bearer " + token } : {}) },
    body: JSON.stringify({ model: slug, input: "synthetic", store: false, reasoning: { effort: "max" } }),
  });
  assert.equal(result.status, 200, "模拟网关请求失败");
  assert.match(await result.text(), /ZAPI_FIXTURE_OK/);
  const claudeEntry = catalog.find(m => m.slug === claudeSlug);
  for (const id of [opusSlug, sonnetSlug]) {
    const model = catalog.find(m => m.slug === id);
    assert.equal(model?.context_window, 1000000);
    if (!existing) assert.ok(!model.auto_compact_token_limit || model.auto_compact_token_limit >= 900000);
  }
  assert.equal(claudeEntry?.context_window, 1000000);
  if (!existing) assert.ok(!claudeEntry.auto_compact_token_limit || claudeEntry.auto_compact_token_limit >= 900000);
  // Round trip both directions through Magpie's real Responses ↔ Messages bridge.
  const askClaude = async input => {
    const res = await fetch(gateway.replace(/\/$/, "") + "/responses", {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(15000),
      headers: { "content-type": "application/json", ...(token ? { authorization: "Bearer " + token } : {}) },
      body: JSON.stringify({ model: claudeSlug, input, store: false, stream: false, reasoning: { effort: "high" },
        tools: [{ type: "function", name: "inspect", description: "Synthetic", parameters: {
          type: "object", properties: { id: { type: "integer" } }, required: ["id"] } }] }),
    });
    assert.equal(res.status, 200, "Messages 网关请求失败");
    return res.json();
  };
  const start = { type: "message", role: "user", content: "inspect_test" };
  const call = (await askClaude([start])).output?.find(x => x.type === "function_call");
  assert.equal(call?.name, "inspect");
  assert.equal(JSON.parse(call.arguments).id, 7);
  const answer = await askClaude([start, call, { type: "function_call_output", call_id: call.call_id, output: "tool_marker" }]);
  assert.match(JSON.stringify(answer.output), /CLAUDE_ROUNDTRIP_OK/);
  await selectLong(false);
  const off = JSON.parse(await readFile(join(config, "settings.json"), "utf8"));
  assert.deepEqual(off.agentContexts?.codex, existing ? { "zapi-connect/gpt-shared--g48": 96000 } : { [slug]: 872000 });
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
  assert.ok(!disabled.models.some(model => model.id === "gpt-only-a--g48"));
  assert.ok(disabled.models.some(model => model.id === "gpt-only-b--g48"));
  assert.ok(disabled.models.some(model => model.id === "gpt-shared--g48"));
  const claudeKey = keyOption(refs.ref(1001), 1038);
  await setOption(claudeKey, true);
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
  await setOption(claudeKey, false);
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
  assert.deepEqual(focused.models.map(model => model.id).sort(), ["claude-fable-5-2--g38", "claude-fixture--g48", "claude-opus-5-5--g38", "claude-sonnet-5-5--g38"]);
  if (!existing) {
    // Exercise opt-out through the same host command and verify that a
    // removed library entry cannot authorize image calls.
    const service = JSON.parse(run(["library","mcp","show","zapi-images"]));
    const moduleURL = pathToFileURL(join(pluginRoot,"lib","image-install.mjs")).href;
    const disable = join(sandbox,"disable.mjs");
    await writeFile(disable, [
      "import {setupImages} from " + JSON.stringify(moduleURL) + ";",
      "const state = await setupImages({project:{id:'magpie'},directory:process.argv[2]}, {}, false);",
      "console.log(state);",
    ].join("\n"));
    const removal = spawnSync(service.command,[disable,config],{
      env:{...env,MAGPIE_EXE:isAbsolute(executable)?executable:
        spawnSync(process.platform==="win32"?"where.exe":"which",[executable],{env,encoding:"utf8",windowsHide:true}).stdout.trim().split(/\r?\n/)[0]},cwd:sandbox,windowsHide:true,timeout:20000,encoding:"utf8",
    });
    assert.equal(removal.stdout.trim(),"removed");
    const after = await readFile(join(env.CODEX_HOME,"config.toml"),"utf8");
    assert.ok(!after.includes("image-mcp.mjs") && after.includes("model = "));
  }
  console.log(JSON.stringify({
    imageOptOut:existing?"custom-preserved":"removed",
    existingCustomWindow: existing, codexAppServer: codexRead, syntheticGatewayVerified: true,
    opus55Window: catalog.find(m => m.slug === opusSlug).context_window,
    sonnet55Window: catalog.find(m => m.slug === sonnetSlug).context_window,
    claudeLongOffRestored: true, claudeMessagesToolRoundTrip: true, claudeWindow: claudeEntry.context_window,
    claudeCompact: claudeEntry.auto_compact_token_limit ?? null, codexUltra: true, codexV2: true, codexWindow: route.context_window, compactLimit: route.auto_compact_token_limit ?? null,
    isolated: true, syntheticAccounts: 2, nativeAccountCards: 2, accountModelUnionVerified: true,
    modelFirstNamesVerified: true, nativeCategoryFilterVerified: true, nativeHealthCardsVerified: true,
    namedApiOwnershipVerified: true, nativeApiSwitchesVerified: true, allApisOffVerified: true,
    twoAccountCheckinWithApisOffVerified: true,
    imageMcp:existing?"custom-preserved":"registered-and-listed", nativeImageModels: 1, nativeVideoModels: 1, paidGenerationRequests: 0,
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
