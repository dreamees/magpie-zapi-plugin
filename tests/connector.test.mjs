import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Connector } from "../lib/connector.mjs";
import { MemoryVault, Vault } from "../lib/vault.mjs";
import { ZapiClient, SiteError, SITE } from "../lib/client.mjs";
import { buildModels, keyUsable, category } from "../lib/models.mjs";
import { createPlugin, dataDirectory } from "../lib/plugin.mjs";
import { parseMonitors, monitorWindow, monitorSummary } from "../lib/health.mjs";
import { keyOption } from "../lib/keys.mjs";

const group = { id: 34, name: "测试 GPT", platform: "openai", rate_multiplier: 0.1, status: "active" };
const key = { id: 1, group_id: 34, group, key: "sk-test-only-DO-NOT-USE", status: "active", quota: 0 };
const seed = () => ({
  user: { id: 123, email: "test@example.invalid", balance: 12.3 }, access: "fake-access", refresh: "fake-refresh",
  expires: Date.now() + 3600000, keys: [structuredClone(key)],
  catalog: [{ group, models: [{ id: "gpt-test", display_name: "测试模型" }] }], catalogVersion: 2, syncAt: Date.now(),
});
test("picker uses the unique eligible API label and falls back for shared or sensitive labels", async () => {
  const { connector, vault, ref, auth } = await fixture();
  const data = seed();
  data.keys[0].name = "Claude 高智商0.8× · ZAPI";
  data.keys.push({ ...key, id: 2, name: "example@example.invalid" });
  data.catalog[0] = { group: { ...group, effective_rate: 0.55 }, models: [
    { id: "claude-only", display_name: "Claude Opus 5.5", keyIds: [1] },
    { id: "claude-shared", keyIds: [1, 2] }, { id: "claude-second", keyIds: [2] },
  ] };
  await vault.put(ref, data);
  const models = await connector.models(auth);
  assert.equal(models["claude-only--g34"].name, "Claude Opus 5.5 · Claude 高智商0.55x");
  assert.equal(models["claude-shared--g34"].name, "claude-shared · 测试 GPT0.55x");
  assert.equal(models["claude-second--g34"].name, "claude-second · 测试 GPT0.55x");
});

test("native quota separates absent balance from zero and tolerates invalid reset dates", async () => {
  const { connector, vault, ref, auth } = await fixture();
  for (const value of [null, " ", false, "n/a", "0"]) {
    const data = seed();
    data.user.balance = value;
    Object.assign(data.keys[0], { rate_limit_5h: 5, window_5h_start: "invalid" });
    await vault.put(ref, data);
    const usage = await connector.usage(auth);
    assert.equal(usage.balance, value === "0" ? "$0.0000" : undefined);
    assert.equal(usage.windows.some(row => row.name === "账户余额"), value === "0");
    assert.equal(usage.windows.find(row => row.span === 18000).resetsAt, undefined);
  }
});

test("denied catalog remains in website sample coverage", async () => {
  const { connector, vault, ref, auth } = await fixture();
  const data = seed();
  data.catalog = [];
  data.keyCatalogs = [{ keyId: key.id, groupId: group.id, status: 403, error: "denied" }];
  await vault.put(ref, data);
  const { windows } = await connector.usage(auth);
  assert.match(windows.find(row => row.name === "本机目录").display, /成功 0 · 拒绝 1/);
  assert.match(windows.find(row => row.name === "官网连通性").display, /未知\/过期 1/);
});

test("named API switches are account scoped and preserve shared models and actual routing", async () => {
  const first = { ...key, name: "工作 API" }, second = { ...key, id: 2, key: "synthetic-second-key", name: "工作 API" };
  const options = {};
  const sent = [];
  const { connector, auth, vault, ref } = await fixture({ options, client: {
    keys: async () => [first, second],
    models: async k => [{ id: "gpt-shared" }, { id: k.id === 1 ? "gpt-only-a" : "gpt-only-b" }],
    fetch: async (_url, init) => { sent.push(init.headers.get("authorization")); return Response.json({ ok: true }); },
  } });
  await connector.models(auth, {}, { force: true });
  options[keyOption(ref, 1)] = true;
  assert.deepEqual(Object.keys(await connector.models(auth)).sort(), ["gpt-only-b--g34", "gpt-shared--g34"]);
  assert.equal((await connector.forward(auth, `${SITE}/v1/responses`, { body: '{"model":"gpt-only-a--g34"}' })).status, 403);
  assert.equal((await connector.forward(auth, `${SITE}/v1/responses`, { body: '{"model":"gpt-shared--g34"}' })).status, 200);
  assert.deepEqual(sent, ["Bearer synthetic-second-key"]);
  const otherRef = vault.ref(456);
  await vault.put(otherRef, { ...seed(), user: { id: 456, email: "other@example.invalid", balance: 9 } });
  assert.ok((await connector.models({ zapiVault: otherRef }))["gpt-test--g34"]);
  assert.notEqual(keyOption(ref, 1), keyOption(otherRef, 1));
  const usage = await connector.usage(auth);
  assert.ok(usage.windows.some(w => w.name === "API · 工作 API (#1)" && /本机已停用/.test(w.display)));
  assert.ok(usage.windows.some(w => w.name === "API · 工作 API (#2)" && /已启用/.test(w.display)));
  assert.ok(usage.windows.find(w => w.name === "API 管理").display.includes("test@example.invalid"));
  first.name = "网站上的新名称";
  await connector.models(auth, {}, { force: true });
  assert.ok(!(await connector.models(auth))["gpt-only-a--g34"]);
  assert.ok((await connector.usage(auth)).windows.some(w => w.name.includes("网站上的新名称") && /本机已停用/.test(w.display)));
  options[keyOption(ref, 2)] = true;
  assert.deepEqual(await connector.models(auth), {});
  options[keyOption(ref, 1)] = false;
  assert.ok((await connector.models(auth))["gpt-only-a--g34"]);
});
test("disabling the creating API prevents video polling through another enabled API", async () => {
  let sent = false;
  const options = {};
  const { connector, vault, ref, auth } = await fixture({ options, client: {
    fetch: async () => { sent = true; return Response.json({}); },
  } });
  const data = await vault.get(ref);
  data.keys.push({ ...key, id: 2, key: "second-video-key" });
  data.catalog = [{ group, models: [{ id: "grok-imagine-video", keyIds: [1, 2] }] }];
  data.mediaJobs = { fixture: { at: Date.now(), groupId: group.id, model: "grok-imagine-video", keyId: 1 } };
  await vault.put(ref, data);
  options[keyOption(ref, 1)] = true;
  assert.equal((await connector.forward(auth, `${SITE}/v1/videos/fixture`, { method: "GET" })).status, 403);
  assert.equal(sent, false);
});
test("API controls rehydrate before forwarding from a fresh host and skip disabled directory reads", async () => {
  const options = {};
  let calls = 0, sent = 0;
  const { connector, vault, ref, auth } = await fixture({ options, client: {
    models: async () => { calls++; return [{ id: "gpt-test" }]; },
    fetch: async () => { sent++; return Response.json({ ok: true }); },
  } });
  const hooks = await createPlugin({ magpie: { option: (_provider, name) => options[name] } }, {}, {
    vault, client: connector.client,
  });
  // The live source may discover its switches during this first request.
  options[keyOption(ref, 1)] = true;
  const loader = await hooks.auth.loader(async () => auth);
  assert.equal((await loader.fetch(`${SITE}/v1/responses`, { body: '{"model":"gpt-test--g34"}' })).status, 403);
  assert.equal(sent, 0);
  await hooks.provider.models({ models: {} }, { auth });
  assert.equal(calls, 0);
  assert.ok(hooks.auth.options.some(o => o.key === keyOption(ref, 1)));
  options[keyOption(ref, 1)] = false;
  assert.ok((await hooks.provider.models({ models: {} }, { auth }))["gpt-test--g34"]);
  assert.equal(calls, 1);
});
test("API names and account labels never replace stable model ids or leak raw Keys", async () => {
  const { connector, ref, auth } = await fixture({ client: { keys: async () => [{ ...key, name: "原始 API" }] } });
  await connector.models(auth, {}, { force: true });
  const hooks = await createPlugin({}, {}, { connector });
  const control = hooks.auth.options.find(o => o.key === keyOption(ref, 1));
  assert.match(control.label, /原始 API/);
  assert.doesNotMatch(control.description, /test@example.invalid/);
  assert.equal(control.filtersModels, true);
  assert.ok(control.key.length <= 40);
  assert.ok(control.label.length <= 60);
  assert.ok(!JSON.stringify(hooks.auth.options).includes(key.key));
});
test("local API disable and restore publish changed scopes even when the website is offline", async () => {
  let offline = false;
  const options = {};
  const { connector, ref, auth } = await fixture({ options, client: {
    keys: async () => { if (offline) throw new Error("offline"); return [key]; },
  } });
  await connector.models(auth, {}, { force: true });
  offline = true;
  options[keyOption(ref, 1)] = true;
  const disabled = await connector.models(auth, {}, { force: true });
  assert.deepEqual(Object.keys(disabled), []);
  assert.equal(disabled[Symbol.for("magpie.fellBack")], undefined);
  options[keyOption(ref, 1)] = false;
  const restored = await connector.models(auth, {}, { force: true });
  assert.ok(restored["gpt-test--g34"]);
  assert.equal(restored[Symbol.for("magpie.fellBack")], undefined);
  assert.equal((await connector.models(auth, {}, { force: true }))[Symbol.for("magpie.fellBack")], true);
});
test("overflow APIs have an unlimited native management form and persist through rename and relogin", async () => {
  const many = Array.from({ length: 12 }, (_, i) => ({ ...key, id: i + 1, name: `API ${i + 1}` }));
  const { connector, vault, ref, auth } = await fixture({ client: { keys: async () => many } });
  const hooks = await createPlugin({}, {}, { vault, client: connector.client });
  await hooks.provider.models({ models: {} }, { auth });
  assert.equal(hooks.auth.options.length, 16);
  const manage = hooks.auth.methods.find(method => method.label.startsWith("更多 API"));
  const selected = manage.prompts[0].options;
  assert.equal(selected.length, 4);
  const result = await manage.authorize({ api: selected[0].value, action: "disable" });
  assert.equal(result.type, "success");
  const id = many.find(k => keyOption(ref, k.id) === selected[0].value).id;
  assert.equal((await vault.get(ref)).keyPreferences[id].disabled, true);
  many[id - 1].name = "网站改名后仍停用";
  await hooks.provider.models({ models: {} }, { auth });
  assert.equal((await vault.get(ref)).keyPreferences[id].disabled, true);
  const reloaded = await createPlugin({}, {}, { vault, client: connector.client });
  await reloaded.provider.models({ models: {} }, { auth });
  const reopened = reloaded.auth.methods.find(method => method.label === manage.label);
  assert.match(reopened.prompts[0].options.find(o => o.value === selected[0].value).hint, /已停用/);
  await reopened.authorize({ api: selected[0].value, action: "enable" });
  assert.equal((await vault.get(ref)).keyPreferences[id].disabled, false);
  assert.equal((await manage.authorize({ api: keyOption("unrelated", id), action: "disable" })).type, "failed");
});
test("both accounts check in independently even with all model APIs disabled and one failed account", async () => {
  const seen = [], claimed = new Set();
  const { connector, vault, ref, auth } = await fixture({ client: {
    checkinStatus: async token => {
      seen.push(token);
      if (token === "fake-access") throw new SiteError("临时服务故障", 503);
      return { enabled: true, eligible: true, claimed_today: claimed.has(token), today_reward: 0.1 };
    },
    claim: async token => { claimed.add(token); return { reward: 0.1 }; },
  } });
  const otherRef = vault.ref(456);
  await vault.put(otherRef, { ...seed(), access: "other-access", user: { id: 456, email: "other@example.invalid", balance: 9 } });
  await connector.setKeyDisabled(ref, 1, true);
  await connector.setKeyDisabled(otherRef, 1, true);
  const outcomes = await Promise.allSettled([connector.checkin(auth), connector.checkin({ zapiVault: otherRef })]);
  assert.equal(outcomes[0].status, "rejected");
  assert.equal(outcomes[1].value.outcome, "claimed");
  assert.ok(seen.includes("fake-access") && seen.includes("other-access"));
  assert.equal((await vault.get(otherRef)).checkin.outcome, "claimed");
  assert.equal((await vault.get(ref)).checkin, undefined);
  assert.equal((await connector.checkin({ zapiVault: otherRef })).outcome, "done");
});
test("new accounts cannot displace disabled API shortcuts and lose their preferences on restart", async () => {
  const options = {};
  const firstKeys = Array.from({ length: 8 }, (_, i) => ({ ...key, id: i + 1, name: `原有 API ${i + 1}` }));
  const { connector, vault, ref, auth } = await fixture({ options, client: {
    me: async token => token === "fake-access" ? seed().user : { id: 456, email: "other@example.invalid", balance: 9 },
    keys: async token => token === "fake-access" ? firstKeys : [{ ...key, name: "新增账号同号 API" }],
  } });
  await connector.models(auth, {}, { force: true });
  options[keyOption(ref, 1)] = true;
  await connector.models(auth);
  assert.equal((await vault.get(ref)).keyPreferences[1].disabled, true);
  const oldSlots = connector.nativeKeys().map(item => item.key);
  const otherRef = vault.ref(456);
  await vault.put(otherRef, { ...seed(), access: "other-access", user: { id: 456, email: "other@example.invalid", balance: 9 } });
  await connector.models({ zapiVault: otherRef }, {}, { force: true });
  assert.deepEqual(connector.nativeKeys().map(item => item.key), oldSlots);
  const hooks = await createPlugin({}, {}, { vault, client: connector.client });
  // Load the newly added account first to simulate a different startup order.
  await hooks.provider.models({ models: {} }, { auth: { zapiVault: otherRef } });
  await hooks.provider.models({ models: {} }, { auth });
  const control = hooks.auth.options.find(o => o.key === keyOption(ref, 1));
  assert.equal(control.default, true);
  assert.equal(hooks.auth.methods.find(method => method.label.startsWith("更多 API")).prompts[0].options.length, 1);
});
test("registration opens the configured website and model selections apply only to the chosen account", async () => {
  const { connector, auth, ref, vault } = await fixture();
  const hooks = await createPlugin({}, {}, { connector });
  const registration = hooks.auth.methods.find(method => method.label === "立即注册");
  assert.equal((await registration.authorize()).url, "https://api.zicc.cc/register?aff=S6HWZVHQ8SGP");
  await connector.models(auth, {}, { force: true });
  const second = vault.ref(456);
  await vault.put(second, { ...await vault.get(ref), user: { id: 456 } });
  const inventory = await connector.modelSelection(ref);
  assert.deepEqual(inventory.models.map(model => model.id), ["gpt-test--g34"]);
  await assert.rejects(connector.saveSelection(ref, ["unknown--g34"], null));
  await connector.saveSelection(ref, [], null);
  assert.deepEqual(Object.keys(await connector.models(auth)), []);
  assert.equal((await connector.forward(auth, SITE + "/v1/responses", { body: JSON.stringify({ model: "gpt-test--g34" }) })).status, 403);
  assert.ok((await connector.models({ zapiVault: second }))["gpt-test--g34"]);
  await assert.rejects(connector.saveSelection(ref, null, null));
  await connector.saveSelection(ref, null, []);
  assert.ok((await connector.models(auth))["gpt-test--g34"]);
});

test("browser login and account model picker expose only the required local pages", async () => {
  const { connector, auth, ref } = await fixture();
  await connector.models(auth, {}, { force: true });
  const hooks = await createPlugin({}, {}, { connector });
  assert.deepEqual(hooks.auth.methods.slice(0, 4).map(method => method.label), [
    "账号密码登录", "打开浏览器登录", "立即注册", "按账号快选模型",
  ]);
  const pickerMethod = hooks.auth.methods.find(method => method.label === "按账号快选模型");
  const picker = await pickerMethod.authorize({ account: ref });
  assert.match(picker.instructions, /其他账号不受影响/);
  const inventory = await (await fetch(`${picker.url}inventory`)).json();
  assert.match(inventory.account, /#123/);
  assert.deepEqual(inventory.models.map(model => model.id), ["gpt-test--g34"]);
  assert.equal(inventory.selected, null);
  const selection = await fetch(`${picker.url}selection`, {
    method: "POST", headers: { "content-type": "application/json", origin: new URL(picker.url).origin },
    body: JSON.stringify({ selection: [] }),
  });
  assert.equal(selection.status, 200);
  const applied = (await picker.callback());
  assert.equal(applied.type, "success");
  assert.deepEqual(Object.keys(await connector.models(applied)), []);
  const second = await pickerMethod.authorize({ account: ref });
  const reopened = await (await fetch(`${second.url}inventory`)).json();
  assert.deepEqual(reopened.selected, []);
  second.close();
});
async function fixture({ client = {}, options = {} } = {}) {
  const vault = new MemoryVault(), ref = vault.ref(123);
  await vault.put(ref, seed());
  const connector = new Connector({
    vault, options,
    client: { origin: SITE, me: async () => seed().user, keys: async () => [structuredClone(key)],
      groups: async () => [group], rates: async () => ({}), settings: async () => ({ site_name: "Z-API" }),
      models: async () => [{ id: "gpt-test" }], ...client },
  });
  return { connector, vault, ref, auth: { type: "oauth", zapiVault: ref } };
}

test("group identity, native APIs and per-model overrides survive duplicate ids", () => {
  const catalog = [seed().catalog[0], { group: { ...group, id: 35, platform: "gemini" }, models: [{ id: "gpt-test" }] }];
  const models = buildModels(catalog, { modelOverrides: { "gpt-test--g34": { protocol: "chat", context: 64000, output: 1024 } } });
  assert.equal(Object.keys(models).length, 2);
  assert.equal(models["gpt-test--g34"].api.npm, "@ai-sdk/openai-compatible");
  assert.equal(models["gpt-test--g35"].api.url, `${SITE}/v1`);
  assert.equal(models["gpt-test--g34"].limit.output, 1024);
  assert.equal(models["gpt-test--g34"].rate, 0.1);
  assert.equal(models["gpt-test--g34"].free, undefined);
});
test("Codex desktop can append the provider once without appending a routing id to equal labels", () => {
  const catalog = [28, 46].map(id => ({
    group: { ...group, id, rate_multiplier: 0.25 },
    models: [{ id: "gpt-demo", display_name: "GPT Demo", routeName: "小" }],
  }));
  const models = buildModels(catalog);
  assert.deepEqual(Object.values(models).map(model => model.name + " · Z-API").sort(), [
    "GPT Demo · 小0.25x（A） · Z-API", "GPT Demo · 小0.25x（B） · Z-API",
  ]);
  catalog[0].group.name = "标准";
  catalog[1].group.name = "优选";
  assert.equal(buildModels(catalog)["gpt-demo--g28"].name, "GPT Demo · 小0.25x（标准）");
  const one = buildModels(catalog, { disabledModels: ["g28--gpt-demo"], modelOverrides: { "g46--gpt-demo": { name: "自选" } } });
  assert.deepEqual(Object.keys(one), ["gpt-demo--g46"]);
  assert.equal(one["gpt-demo--g46"].name, "自选 · 小0.25x");
});
test("picker opens an old account selection without showing retired or duplicate IDs", async () => {
  const { connector, vault, ref, auth } = await fixture();
  await connector.models(auth, {}, { force: true });
  const data = await vault.get(ref);
  data.selectedModels = ["g34--gpt-test", "gpt-test--g34", "g34--retired"];
  await vault.put(ref, data);
  const hooks = await createPlugin({}, {}, { connector });
  const method = hooks.auth.methods.find(item => item.label === "按账号快选模型");
  const picker = await method.authorize({ account: ref });
  try {
    const view = await (await fetch(picker.url + "inventory")).json();
    assert.deepEqual(view.selected, ["gpt-test--g34"]);
    assert.deepEqual(view.models.map(model => model.id), view.selected);
    const response = await fetch(picker.url + "selection", { method: "POST", headers: {
      origin: new URL(picker.url).origin, "content-type": "application/json",
    }, body: JSON.stringify({ selection: view.selected }) });
    assert.ok((await response.json()).success);
    assert.deepEqual((await vault.get(ref)).selectedModels, view.selected);
  } finally { picker.close(); }
});
test("media outputs are classified separately and respect model and group filters", () => {
  const catalog = [{ group, models: [{ id: "gpt-test" }, { id: "grok-imagine-video" }] }];
  const models = buildModels(catalog);
  assert.deepEqual(Object.keys(models), ["gpt-test--g34", "grok-imagine-video--g34"]);
  assert.deepEqual(models["grok-imagine-video--g34"].capabilities.output, { text: false, video: true });
  assert.deepEqual(buildModels(catalog, { disabledGroups: ["34"] }), {});
  assert.deepEqual(buildModels(catalog, { hide_group_34: true }), {});
  assert.deepEqual(buildModels(catalog, { disabledModels: ["gpt-test--g34"], hide_videos: true }), {});
});
test("mixed upstream groups use each model family's native API and filter", () => {
  const catalog = [{ group: { ...group, platform: "gemini" }, models: [{ id: "claude-sonnet-4-5" }, { id: "gemini-2.5-pro" }, { id: "gpt-4.1" }] }];
  const models = buildModels(catalog);
  assert.equal(models["claude-sonnet-4-5--g34"].api.npm, "@ai-sdk/anthropic");
  assert.equal(models["gemini-2.5-pro--g34"].api.npm, "@ai-sdk/google");
  assert.equal(models["gpt-4.1--g34"].capabilities.reasoning, false);
  assert.equal(Object.keys(buildModels(catalog, { hide_claude: true })).length, 2);
});
test("model names start with the exact model id or user alias and keep the line at the end", () => {
  const catalog = [{ group, models: [
    { id: "gpt-test" }, { id: "claude-test" }, { id: "gpt-image-test" },
    { id: "grok-imagine-video" }, { id: "text-embedding-3-large" },
  ] }];
  const models = buildModels(catalog, { modelOverrides: { "gpt-test--g34": { name: "自定义名称" } } });
  assert.equal(Object.keys(models).length, 4);
  assert.equal(models["gpt-test--g34"].name, "自定义名称 · 测试 GPT0.1x");
  assert.equal(models["claude-test--g34"].name, "claude-test · 测试 GPT0.1x");
  assert.equal(models["gpt-image-test--g34"].name, "gpt-image-test · 测试 GPT0.1x");
  assert.equal(models["grok-imagine-video--g34"].name, "grok-imagine-video · 测试 GPT0.1x");
  assert.equal(models["gpt-image-test--g34"].capabilities.output.text, false);
  assert.equal(category("text-embedding-3-large"), "向量");
  assert.equal(category({ id: "unknown-generator", type: "image" }), "图像");
  assert.equal(category({ id: "unknown-generator", output_modalities: ["video"] }), "视频");
  assert.equal(category("gpt-4o-audio-preview"), "对话");
});
test("families stay together and effort variants stay beside their base model", () => {
  const catalog = [
    { group: { ...group, platform: "gemini" }, models: [{ id: "gemini-2.5-pro-high" }, { id: "gemini-2.5-pro" }, { id: "gemini-2.5-flash" }] },
    { group: { ...group, id: 35 }, models: [{ id: "gpt-5" }, { id: "gpt-6.1" }, { id: "gpt-6.1-high" }] },
    { group: { ...group, id: 36, platform: "anthropic" }, models: [{ id: "claude-sonnet-4-5" }] },
    { group: { ...group, id: 37, platform: "grok" }, models: [{ id: "grok-4" }] },
  ];
  assert.deepEqual(Object.keys(buildModels(catalog)), [
    "gpt-6.1--g35", "gpt-6.1-high--g35", "gpt-5--g35", "claude-sonnet-4-5--g36",
    "gemini-2.5-pro--g34", "gemini-2.5-pro-high--g34", "gemini-2.5-flash--g34", "grok-4--g37",
  ]);
});
test("category focus supports multiple families, stable ids and direct-request filtering", async () => {
  const catalog = [{ group, models: [{ id: "gpt-test" }, { id: "claude-test" }, { id: "gemini-test" }] }];
  assert.deepEqual(Object.keys(buildModels(catalog, { only_claude: true })), ["claude-test--g34"]);
  assert.deepEqual(Object.keys(buildModels(catalog, { only_claude: true, only_gemini: true })), ["claude-test--g34", "gemini-test--g34"]);
  assert.equal(Object.keys(buildModels(catalog, { only_claude: false })).length, 3);
  const { connector, auth } = await fixture({ options: { only_claude: true } });
  assert.equal((await connector.forward(auth, `${SITE}/v1/responses`, { body: '{"model":"gpt-test--g34"}' })).status, 403);
  const hooks = await createPlugin({}, {}, {
    connector: { groups: () => Array.from({ length: 8 }, (_, id) => ({ id: id + 1, name: `Synthetic ${id + 1}` })) },
  });
  // This Magpie host accepts 16 native options: every current site group must
  // fit after the category controls, with no duplicated hide-family switches.
  assert.equal(hooks.auth.options.length, 16);
  assert.ok(hooks.auth.options.some(option => option.key === "hide_group_8"));
});
test("site health uses only the observed public GET endpoint and sends no credentials", async () => {
  let seen;
  const client = new ZapiClient({ fetchImpl: async (url, init) => {
    seen = { url, init };
    return Response.json({ code: 0, data: { items: [] } });
  } });
  await client.monitors();
  assert.equal(seen.url, `${SITE}/api/v1/public/channel-monitors`);
  assert.equal(seen.init.method, "GET");
  assert.equal(seen.init.headers.get("authorization"), null);
  assert.equal(seen.init.body, undefined);
});
const monitorFixture = (now = Date.now()) => ({ items: [{
  group_name: group.name, primary_model: "gpt-test", primary_status: "operational",
  primary_latency_ms: 1234, last_checked_at: new Date(now).toISOString(), availability_7d: 97.25,
  extra_models: [{ model: "gpt-second", status: "error", latency_ms: 30000 }],
}] });
test("site monitor reports sample failures, missing groups, timestamps and stale data honestly", () => {
  const now = Date.now();
  const snapshot = { items: parseMonitors(monitorFixture(now)), fetchedAt: now };
  const w = monitorWindow(group, snapshot, "Asia/Shanghai", now);
  assert.match(w.display, /🔴 异常.*gpt-test 可用 1234ms.*gpt-second 异常 30000ms.*7天 97.25%/);
  assert.equal(w.used, undefined);
  assert.equal(w.aside, true);
  assert.match(monitorWindow({ ...group, name: "另一个测试 GPT" }, snapshot).display, /未提供/);
  assert.match(monitorWindow(group, snapshot, "Asia/Shanghai", now + 6 * 60000).display, /⚪ 已过期.*历史/);
  assert.match(monitorWindow(group, { ...snapshot, error: true }, "Asia/Shanghai", now).display, /⚪ 已过期.*读取失败/);
  assert.throws(() => parseMonitors({ data: [] }), /格式改变/);
  assert.equal(monitorSummary([group, { ...group, name: "无监测分组" }], snapshot, now).display, "🔴异常 1 · ⚪未知/过期 1");
  // Small server/client clock differences do not make a fresh sample stale.
  const ahead = { items: parseMonitors(monitorFixture(now + 120000)), fetchedAt: now };
  assert.match(monitorWindow(group, ahead, "Asia/Shanghai", now).display, /🔴 异常/);
});
test("site monitor does not match a different explicit group id or invent latency and availability", () => {
  const now = Date.now();
  const item = { ...monitorFixture(now).items[0], group_id: 99, availability_7d: "99", primary_latency_ms: null, extra_models: [] };
  const snapshot = { items: parseMonitors({ items: [item] }), fetchedAt: now };
  assert.match(monitorWindow(group, snapshot).display, /未提供/);
  const matched = monitorWindow({ ...group, id: 99 }, snapshot).display;
  assert.match(matched, /🟢 可用/);
  assert.doesNotMatch(matched, /ms|7天/);
});
test("free monitor polling is deduplicated and its outage does not expire the account", async () => {
  let calls = 0;
  const { connector, auth } = await fixture({ client: { monitors: async () => { calls++; return monitorFixture(); } } });
  const usages = await Promise.all([connector.usage(auth), connector.usage(auth)]);
  assert.equal(calls, 1);
  assert.match(usages[0].windows.find(w => w.name.startsWith("官网监测")).display, /🔴 异常/);
  assert.equal(usages[0].signIn, "kept");
  connector.health.attemptedAt = 0;
  connector.client.monitors = async () => { calls++; throw new SiteError("unavailable", 503); };
  const failed = await connector.usage(auth);
  assert.equal(failed.signIn, "kept");
  assert.equal(failed.error, undefined);
  assert.match(failed.windows.find(w => w.name.startsWith("官网监测")).display, /已过期.*读取失败/);
  assert.equal(calls, 2);
});
test("website health can be disabled without a request or fake model-load reports", async () => {
  let calls = 0;
  const { connector, auth } = await fixture({ options: { show_site_health: false }, client: { monitors: async () => { calls++; return monitorFixture(); } } });
  const usage = await connector.usage(auth);
  assert.equal(calls, 0);
  assert.equal(usage.windows.some(w => w.name.startsWith("官网监测")), false);
});
test("inactive, exhausted and expired keys are excluded", () => {
  assert.equal(keyUsable({ ...key, expires_at: "2000-01-01" }), false);
  assert.equal(keyUsable({ ...key, quota: 1, quota_used: 1 }), false);
  assert.equal(keyUsable({ ...key, group: { ...group, status: "inactive" } }), false);
  assert.equal(keyUsable(key), true);
});
test("all key pages are retrieved and no partial list is returned", async () => {
  const requests = [];
  const client = new ZapiClient({ fetchImpl: async url => {
    requests.push(url);
    const page = Number(new URL(url).searchParams.get("page"));
    return Response.json({ code: 0, data: { items: [{ id: page }], total: 3, pages: 3 } });
  } });
  assert.equal((await client.keys("fake-token")).length, 3);
  assert.equal(requests.length, 3);
});
test("socket failures retry only directory reads, never sign-in or check-in submissions", async () => {
  let calls = 0;
  const modes = [];
  const client = new ZapiClient({ fetchImpl: async (_url, init) => {
    modes.push(init.keepalive);
    calls++;
    if (calls === 1) throw new TypeError("synthetic socket reset");
    return Response.json({ code: 0, data: { site_name: "Synthetic site" } });
  } });
  assert.equal((await client.settings()).site_name, "Synthetic site");
  assert.equal(calls, 2);
  calls = 0;
  await assert.rejects(client.login({ email: "test@example.invalid", password: "synthetic" }));
  assert.equal(calls, 1);
  calls = 0;
  await assert.rejects(client.claim("synthetic"));
  assert.equal(calls, 1);
  assert.deepEqual(modes, [true, false, false, false]);
});
test("Responses reuses connections without replaying a failed inference or forwarding hop headers", async () => {
  const seen = [];
  const { connector, auth } = await fixture({ client: { fetch: async (url, init) => {
    seen.push([new URL(url).pathname, init.keepalive, init.headers.has("connection")]);
    throw new TypeError("synthetic socket reset");
  } } });
  for (const route of ["responses", "messages"]) {
    await assert.rejects(connector.forward(auth, `${SITE}/v1/${route}`, {
      method: "POST", body: JSON.stringify({ model: "gpt-test--g34", stream: true }),
      headers: { connection: "close" },
    }), /synthetic socket reset/);
  }
  assert.deepEqual(seen, [["/v1/responses", true, false], ["/v1/messages", false, false]]);
});
test("concurrent refresh and sync calls perform one refresh each", async () => {
  let refreshes = 0;
  const { connector, vault, ref } = await fixture({ client: { refresh: async () => {
    refreshes++; await new Promise(resolve => setTimeout(resolve, 10));
    return { access_token: "rotated", refresh_token: "rotated-refresh", expires_in: 3600 };
  } } });
  const data = await vault.get(ref); data.expires = 0; await vault.put(ref, data);
  await Promise.all([connector.session(ref), connector.session(ref), connector.session(ref)]);
  assert.equal(refreshes, 1);
  assert.equal((await vault.get(ref)).refresh, "rotated-refresh");
});
test("expired website sessions are reported to Magpie and cannot send cached model requests", async () => {
  let calls = 0;
  const { connector, vault, ref, auth } = await fixture({ client: {
    refresh: async () => { throw new SiteError("refresh rejected", 401); },
    fetch: async () => { calls++; return new Response("unexpected"); },
  } });
  const data = await vault.get(ref); data.expires = 0; data.syncAt = 0; await vault.put(ref, data);
  await assert.rejects(connector.models(auth), error => error.signIn === "expired");
  assert.equal((await connector.usage(auth)).signIn, "expired");
  const response = await connector.forward(auth, `${SITE}/v1/responses`, { body: '{"model":"gpt-test--g34"}' });
  assert.equal(response.status, 401);
  assert.equal(response.headers.get("x-magpie-sign-in"), "expired");
  assert.equal(calls, 0);
});
test("complete inventory removes revoked groups and preserves unavailable catalogs", async () => {
  const { connector, vault, ref } = await fixture({
    client: { models: async () => { throw new SiteError("temporary", 503); } },
  });
  let data = await connector.sync(ref, { force: true });
  assert.equal(data.catalog[0].stale, true);
  assert.equal(data.syncErrors.length, 1);
  connector.client.keys = async () => [];
  data = await connector.sync(ref, { force: true });
  assert.equal(data.catalog.length, 0);
  assert.equal((await vault.get(ref)).keys.length, 0);
});
test("an alternative key is used for a directory refused by its first key", async () => {
  let requested = [];
  const { connector, ref } = await fixture({ client: {
    keys: async () => [structuredClone(key), { ...structuredClone(key), id: 2, key: "synthetic-second-key" }],
    models: async candidate => {
      requested.push(candidate.id);
      if (candidate.id === 1) throw new SiteError("revoked", 401);
      return [{ id: "gpt-test" }];
    },
  } });
  const result = await connector.sync(ref, { force: true });
  assert.deepEqual(requested, [1, 2]);
  assert.equal(result.catalog.length, 1);
  assert.equal(result.syncErrors.length, 0);
});
test("every key is listed and each model routes only through a key that listed it", async () => {
  const reads = [], sent = [];
  const second = { ...structuredClone(key), id: 2, key: "synthetic-second-key" };
  const { connector, ref, auth } = await fixture({ client: {
    keys: async () => [structuredClone(key), second],
    models: async candidate => {
      reads.push(candidate.id);
      return [{ id: candidate.id === 1 ? "gpt-first-only" : "gpt-second-only" }, { id: "gpt-shared" }];
    },
    fetch: async (_url, init) => {
      sent.push(init.headers.get("authorization"));
      return new Response("ok");
    },
  } });
  const data = await connector.sync(ref, { force: true });
  assert.deepEqual(reads.sort(), [1, 2]);
  assert.equal(data.catalog[0].models.length, 3);
  assert.deepEqual(data.catalog[0].models.find(model => model.id === "gpt-second-only").keyIds, [2]);
  assert.deepEqual(data.catalog[0].models.find(model => model.id === "gpt-shared").keyIds, [1, 2]);
  assert.equal((await connector.forward(auth, `${SITE}/v1/responses`, { body: '{"model":"gpt-second-only--g34"}' })).status, 200);
  assert.deepEqual(sent, ["Bearer synthetic-second-key"]);
  const hooks = await createPlugin({}, {}, { connector });
  assert.ok(hooks.auth.options.some(option => option.key === "hide_group_34" && option.filtersModels));
});
test("a failed key preserves only its own previous directory while another key updates", async () => {
  let fail = false;
  const second = { ...structuredClone(key), id: 2, key: "synthetic-second-key" };
  const { connector, ref } = await fixture({ client: {
    keys: async () => [structuredClone(key), second],
    models: async candidate => {
      if (fail && candidate.id === 1) throw new SiteError("temporary", 503);
      return [{ id: candidate.id === 1 ? "gpt-first" : fail ? "gpt-new-second" : "gpt-old-second" }];
    },
  } });
  await connector.sync(ref, { force: true });
  fail = true;
  const next = await connector.sync(ref, { force: true });
  assert.deepEqual(next.catalog[0].models.map(model => model.id).sort(), ["gpt-first", "gpt-new-second"]);
  assert.equal(next.keyCatalogs.find(item => item.keyId === 1).stale, true);
  assert.equal(next.catalog[0].stale, true);
});
test("revoking one key removes its exclusive models without revoking the other key", async () => {
  let revoked = false;
  const second = { ...structuredClone(key), id: 2, key: "synthetic-second-key" };
  const { connector, ref } = await fixture({ client: {
    keys: async () => [structuredClone(key), second],
    models: async candidate => {
      if (revoked && candidate.id === 1) throw new SiteError("revoked", 403);
      return [{ id: candidate.id === 1 ? "gpt-revoked" : "gpt-kept" }];
    },
  } });
  await connector.sync(ref, { force: true });
  revoked = true;
  const next = await connector.sync(ref, { force: true });
  assert.deepEqual(next.catalog[0].models.map(model => model.id), ["gpt-kept"]);
});
test("two accounts keep separate models, keys, balances and concurrent sync state", async () => {
  const sent = [], a = seed(), b = seed();
  b.user = { id: 456, email: "second@example.invalid", balance: 7 };
  b.access = "second-access"; b.refresh = "second-refresh";
  b.keys = [{ ...structuredClone(key), key: "synthetic-account-b-key" }];
  const { connector, vault, ref, auth } = await fixture({ client: {
    me: async token => token === b.access ? b.user : a.user,
    keys: async token => token === b.access ? b.keys : a.keys,
    models: async candidate => [{ id: candidate.key === b.keys[0].key ? "gpt-second-account" : "gpt-first-account" }, { id: "gpt-shared" }],
    fetch: async (_url, init) => { sent.push(init.headers.get("authorization")); return new Response("ok"); },
  } });
  const secondRef = vault.ref(456), secondAuth = { type: "oauth", zapiVault: secondRef };
  await vault.put(secondRef, b);
  const [firstModels, secondModels] = await Promise.all([
    connector.models(auth, {}, { force: true }), connector.models(secondAuth, {}, { force: true }),
  ]);
  assert.ok(firstModels["gpt-first-account--g34"]);
  assert.equal(firstModels["gpt-second-account--g34"], undefined);
  assert.ok(secondModels["gpt-second-account--g34"]);
  assert.equal(secondModels["gpt-first-account--g34"], undefined);
  assert.equal((await connector.usage(auth)).balance, "$12.3000");
  assert.equal((await connector.usage(secondAuth)).balance, "$7.0000");
  assert.equal((await connector.forward(auth, `${SITE}/v1/responses`, { body: '{"model":"gpt-second-account--g34"}' })).status, 403);
  assert.equal(sent.length, 0);
  for (const account of [auth, secondAuth])
    assert.equal((await connector.forward(account, `${SITE}/v1/responses`, { body: '{"model":"gpt-shared--g34"}' })).status, 200);
  assert.deepEqual(sent, [`Bearer ${key.key}`, "Bearer synthetic-account-b-key"]);
  assert.equal((await vault.get(ref)).user.id, 123);
  assert.equal((await vault.get(secondRef)).user.id, 456);
});
test("an expired first account cannot prevent a second account's directory from loading", async () => {
  const { connector, vault, ref, auth } = await fixture({ client: {
    refresh: async () => { throw new SiteError("expired first account", 401); },
  } });
  const first = await vault.get(ref); first.expires = 0; first.syncAt = 0; await vault.put(ref, first);
  const secondRef = vault.ref(456), second = seed();
  second.user = { ...second.user, id: 456, email: "second@example.invalid" };
  await vault.put(secondRef, second);
  await assert.rejects(connector.models(auth, {}, { force: true }), error => error.signIn === "expired");
  assert.ok((await connector.models({ zapiVault: secondRef }))["gpt-test--g34"]);
  assert.ok((await vault.get(secondRef)).expires > Date.now());
});
test("cancelled sync never commits a partially retrieved credential inventory", async () => {
  const abort = new AbortController();
  const { connector, ref, vault } = await fixture({ client: {
    models: async () => { abort.abort(); throw new Error("cancelled"); },
  } });
  const before = await vault.get(ref);
  await assert.rejects(connector.sync(ref, { force: true, signal: abort.signal }));
  assert.deepEqual(await vault.get(ref), before);
});
test("sync and refresh preserve each other's fields across connector instances", async () => {
  const { connector, ref, vault } = await fixture({ client: {
    models: async () => {
      const other = await vault.get(ref);
      other.access = "renewed-elsewhere"; other.generation = "other-generation";
      await vault.put(ref, other);
      return [{ id: "gpt-test" }];
    },
  } });
  await connector.sync(ref, { force: true });
  assert.equal((await vault.get(ref)).access, "renewed-elsewhere");
});
test("native model catalog never contains account credentials or wallet", async () => {
  const { connector, auth } = await fixture();
  const models = await connector.models(auth, {}, { force: true });
  const text = JSON.stringify(models);
  for (const privateValue of [key.key, "test@example.invalid", "fake-access", "fake-refresh", '"balance"', '"user"', '"keys"']) assert.ok(!text.includes(privateValue));
  assert.ok(models["gpt-test--g34"]);
});
test("streaming forwards original bytes, rewrites group model and removes foreign credentials", async () => {
  let forwarded;
  const bytes = 'data: {"type":"response.completed"}\n\ndata: [DONE]\n\n';
  const { connector, auth } = await fixture({ client: { fetch: async (url, init) => {
    forwarded = { url, init };
    return new Response(bytes, { headers: { "content-type": "text/event-stream" } });
  } } });
  const abort = new AbortController();
  const response = await connector.forward(auth, `${SITE}/v1/responses`, {
    method: "POST", headers: { authorization: "Bearer magpie-client-key", cookie: "private-cookie", "x-goog-api-key": "wrong-key" },
    body: JSON.stringify({ model: "gpt-test--g34", input: "synthetic", stream: true }), signal: abort.signal,
  });
  assert.equal(await response.text(), bytes);
  assert.equal(forwarded.init.headers.get("authorization"), `Bearer ${key.key}`);
  assert.equal(forwarded.init.headers.get("cookie"), null);
  assert.equal(forwarded.init.headers.get("x-goog-api-key"), null);
  assert.equal(JSON.parse(forwarded.init.body).model, "gpt-test");
  assert.equal(forwarded.init.signal, abort.signal);
  assert.equal(forwarded.init.redirect, "error");
});
test("foreign origins and administrative paths never receive a key", async () => {
  let calls = 0;
  const { connector, auth } = await fixture({ client: { fetch: async () => { calls++; return new Response("unexpected"); } } });
  const init = { method: "POST", body: JSON.stringify({ model: "gpt-test--g34" }) };
  assert.equal((await connector.forward(auth, "https://unrelated.invalid/v1/responses", init)).status, 403);
  assert.equal((await connector.forward(auth, `${SITE}/api/v1/auth/me`, init)).status, 403);
  assert.equal(calls, 0);
});
test("native protocol overrides select the matching authentication headers", async () => {
  let headers;
  const { connector, auth } = await fixture({ client: { fetch: async (_url, init) => {
    headers = init.headers; return new Response("ok");
  } } });
  assert.equal((await connector.forward(auth, `${SITE}/v1/messages`, { body: '{"model":"gpt-test--g34"}' })).status, 200);
  assert.equal(headers.get("x-api-key"), key.key);
  assert.equal(headers.get("anthropic-version"), "2023-06-01");
  const conflict = await connector.forward(auth, `${SITE}/v1beta/models/gpt-test--g34:generateContent`, { body: '{"model":"other--g35"}' });
  assert.equal(conflict.status, 400);
});
test("image JSON and multipart edits retain their payload and use the correct grouped key", async () => {
  const sent = [];
  const { connector, vault, ref, auth } = await fixture({ client: {
    fetch: async (url, init) => { sent.push({ url, body: init.body, headers: init.headers }); return Response.json({ data: [] }); },
  } });
  const data = await vault.get(ref);
  data.catalog[0].models = [{ id: "gpt-image-test" }];
  await vault.put(ref, data);
  assert.equal((await connector.forward(auth, `${SITE}/v1/images/generations`, {
    body: '{"model":"gpt-image-test--g34","prompt":"synthetic","n":1}',
  })).status, 200);
  assert.equal(JSON.parse(sent[0].body).model, "gpt-image-test");
  const form = new FormData();
  form.set("model", "gpt-image-test--g34");
  form.set("prompt", "synthetic edit");
  form.set("image", new Blob(["synthetic-pixels"], { type: "image/png" }), "example.png");
  assert.equal((await connector.forward(auth, `${SITE}/v1/images/edits`, {
    body: form, headers: { "content-type": "multipart/form-data; boundary=invalid", authorization: "Bearer foreign" },
  })).status, 200);
  assert.equal(sent[1].body.get("model"), "gpt-image-test");
  assert.equal(await sent[1].body.get("image").text(), "synthetic-pixels");
  assert.equal(sent[1].headers.get("content-type"), null);
  assert.equal(sent[1].headers.get("authorization"), `Bearer ${key.key}`);
  assert.equal(form.get("model"), "gpt-image-test--g34");
  assert.equal((await connector.forward(auth, `${SITE}/v1/responses`, { body: '{"model":"gpt-image-test--g34"}' })).status, 400);
});
test("video jobs stay bound to their creating account and key when polled or downloaded", async () => {
  const sent = [];
  const { connector, vault, ref, auth } = await fixture({ client: {
    fetch: async (url, init) => {
      sent.push({ url, auth: init.headers.get("authorization"), method: init.method });
      return init.method === "POST" ? Response.json({ id: "video_synthetic", status: "queued" }) : Response.json({ id: "video_synthetic", status: "completed" });
    },
  } });
  const data = await vault.get(ref); data.catalog[0].models = [{ id: "grok-imagine-video" }]; await vault.put(ref, data);
  const create = await connector.forward(auth, `${SITE}/v1/videos`, { body: '{"model":"grok-imagine-video--g34","prompt":"synthetic"}' });
  assert.equal(create.status, 200);
  const saved = await vault.get(ref);
  assert.equal(saved.mediaJobs.video_synthetic.keyId, key.id);
  assert.equal((await connector.forward(auth, `${SITE}/v1/videos/video_synthetic`, { method: "GET" })).status, 200);
  assert.equal((await connector.forward(auth, `${SITE}/v1/videos/video_synthetic/content`, { method: "GET" })).status, 200);
  const secondRef = vault.ref(456);
  await vault.put(secondRef, { ...data, user: { id: 456, email: "second@example.invalid", balance: 7 } });
  assert.equal((await connector.forward({ zapiVault: secondRef }, `${SITE}/v1/videos/video_synthetic`, { method: "GET" })).status, 404);
  assert.equal(sent.length, 3);
  assert.ok(sent.every(call => call.auth === `Bearer ${key.key}`));
  assert.equal((await connector.forward(auth, `${SITE}/v1/videos/not_owned/content`, { method: "GET" })).status, 404);
  const expired = await vault.get(ref);
  expired.mediaJobs.video_synthetic.at = Date.now() - 8 * 86400000;
  await vault.put(ref, expired);
  assert.equal((await connector.forward(auth, `${SITE}/v1/videos/video_synthetic`, { method: "GET" })).status, 404);
  assert.equal(sent.length, 3);
});
test("a video job accepted upstream is not turned into a retryable failure by local storage", async () => {
  let calls = 0;
  const { connector, vault, ref, auth } = await fixture({ client: {
    fetch: async () => { calls++; return Response.json({ id: "video_synthetic", status: "queued" }); },
  } });
  const data = await vault.get(ref); data.catalog[0].models = [{ id: "grok-imagine-video" }]; await vault.put(ref, data);
  vault.put = async () => { throw new Error("synthetic disk failure"); };
  const response = await connector.forward(auth, `${SITE}/v1/videos`, { body: '{"model":"grok-imagine-video--g34","prompt":"synthetic"}' });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).id, "video_synthetic");
  assert.equal(response.headers.get("x-zapi-job-record"), "unavailable");
  assert.equal(calls, 1);
});
test("disabled model cannot be requested by guessing its id", async () => {
  const { connector, auth } = await fixture({ options: { disabledModels: ["gpt-test--g34"] } });
  const response = await connector.forward(auth, `${SITE}/v1/responses`, { body: '{"model":"gpt-test--g34"}' });
  assert.equal(response.status, 403);
});
test("Gemini URL and body use original id and no query-string API key", async () => {
  let forwarded;
  const { connector, auth, vault, ref } = await fixture({ client: { fetch: async (url, init) => {
    forwarded = { url, init }; return new Response("ok");
  } } });
  const data = await vault.get(ref);
  data.catalog[0].group = { ...group, platform: "gemini" };
  data.catalog[0].models = [{ id: "gemini-test" }];
  await vault.put(ref, data);
  await connector.forward(auth, `${SITE}/v1beta/models/gemini-test--g34:streamGenerateContent?alt=sse&key=wrong`, { body: '{"contents":[]}' });
  assert.equal(new URL(forwarded.url).pathname, "/v1beta/models/gemini-test:streamGenerateContent");
  assert.equal(new URL(forwarded.url).searchParams.has("key"), false);
  assert.equal(forwarded.init.headers.get("x-goog-api-key"), key.key);
});
test("401 on one model key is a group error; 5xx is not retried", async () => {
  let calls = 0;
  const { connector, auth } = await fixture({ client: { fetch: async () => { calls++; return new Response("", { status: 401 }); } } });
  const init = { body: '{"model":"gpt-test--g34"}' };
  assert.equal((await connector.forward(auth, `${SITE}/v1/responses`, init)).status, 403);
  connector.client.fetch = async () => { calls++; return new Response("upstream", { status: 503 }); };
  assert.equal((await connector.forward(auth, `${SITE}/v1/responses`, init)).status, 503);
  assert.equal(calls, 2);
});
test("check-in requires authoritative confirmation, is idempotent and honours captcha", async () => {
  let claimed = false, claims = 0;
  const { connector, auth } = await fixture({ client: {
    checkinStatus: async () => ({ enabled: true, eligible: true, claimed_today: claimed, today_reward: claimed ? 0.2 : 0, current_balance: 12.5, business_date: "2026-11-15" }),
    claim: async () => { claims++; claimed = true; return { reward: 0.2 }; },
  } });
  const results = await Promise.all([connector.checkin(auth), connector.checkin(auth)]);
  assert.equal(results[0].outcome, "claimed"); assert.equal(claims, 1);
  assert.equal((await connector.checkin(auth)).outcome, "done");
  connector.client.checkinStatus = async () => ({ enabled: true, eligible: true, captcha_required: true });
  assert.equal((await connector.checkin(auth)).outcome, "captcha");
  assert.equal(claims, 1);
  connector.client.checkinStatus = async () => ({ enabled: true, eligible: true, claimed_today: false });
  connector.client.claim = async () => ({ code: 0 });
  assert.equal((await connector.checkin(auth)).outcome, "failed");
});
test("verified check-in is cached only for the site's current business day", async () => {
  let reads = 0;
  const { connector, auth, vault, ref } = await fixture({ client: {
    checkinStatus: async () => {
      reads++;
      return { enabled: true, claimed_today: true, business_date: new Date().toISOString().slice(0, 10), today_reward: 0.1 };
    },
  } });
  const data = await vault.get(ref); data.site = { server_timezone: "UTC" }; await vault.put(ref, data);
  assert.equal((await connector.checkin(auth)).outcome, "done");
  connector.client.checkinStatus = async () => { reads++; throw new Error("offline"); };
  assert.equal((await connector.checkin(auth)).outcome, "done");
  assert.equal(reads, 1);
  const old = await vault.get(ref); old.checkin.date = "2000-01-01"; await vault.put(ref, old);
  await assert.rejects(connector.checkin(auth));
  assert.equal(reads, 2);
});
test("wallet has no invented percentage; key budgets are informational", async () => {
  const { connector, auth, vault, ref } = await fixture();
  const data = await vault.get(ref); data.keys[0].quota = 100; data.keys[0].quota_used = 10; await vault.put(ref, data);
  const usage = await connector.usage(auth);
  assert.equal(usage.balance, "$12.3000");
  assert.equal(usage.windows[0].used, undefined);
  assert.equal(usage.windows[1].aside, true);
});
test("manual sync request bypasses cache exactly once", async () => {
  let fetches = 0;
  const { connector, ref } = await fixture({ options: { syncRequest: Date.now() }, client: {
    keys: async () => { fetches++; return [key]; },
  } });
  await connector.sync(ref); await connector.sync(ref);
  assert.equal(fetches, 1);
});
test("native password sign-in returns OAuth references and never stores the password", async () => {
  let loginInputs;
  const { connector, vault } = await fixture({ client: {
    login: async value => {
      loginInputs = value;
      return { access_token: "realish-access", refresh_token: "realish-refresh", expires_in: 3600 };
    },
  } });
  const hooks = await createPlugin({}, {}, { connector });
  const method = hooks.auth.methods[0];
  assert.equal(method.keyless, true);
  assert.equal(method.label, "账号密码登录");
  assert.deepEqual(method.prompts.map(prompt => prompt.type), ["text", "password", "text"]);
  const inputs = { email: "test@example.invalid", password: "synthetic-password-never-save", code: "" };
  const auth = await method.authorize(inputs);
  assert.equal(auth.type, "success");
  assert.ok(auth.refresh.startsWith("local-vault:"));
  assert.equal(auth.key, undefined);
  assert.ok(auth.expires > Date.now());
  assert.equal(inputs.password, "");
  assert.equal(loginInputs.password, "synthetic-password-never-save");
  const stored = JSON.stringify([...vault.values.values()]);
  assert.ok(!stored.includes("synthetic-password-never-save"));
  assert.ok(!JSON.stringify(auth).includes("realish-refresh"));
});
test("native login clears secrets after failure", async () => {
  const { connector } = await fixture({ client: { login: async () => { throw new SiteError("拒绝登录", 401); } } });
  const hooks = await createPlugin({}, {}, { connector });
  const inputs = { email: "test@example.invalid", password: "synthetic-password", code: "123456" };
  assert.equal((await hooks.auth.methods[0].authorize(inputs)).type, "failed");
  assert.equal(inputs.password, "");
  assert.equal(inputs.code, "");
});
test("two-factor sign-in exchanges the visible authenticator code without retaining it", async () => {
  const calls = [];
  const { connector, vault } = await fixture({ client: {
    login: async value => {
      calls.push({ ...value });
      return value.temporary_token
        ? { access_token: "two-factor-access", refresh_token: "two-factor-refresh", expires_in: 3600 }
        : { requires_2fa: true, temp_token: "synthetic-challenge" };
    },
  } });
  const hooks = await createPlugin({}, {}, { connector });
  const method = hooks.auth.methods[0];
  const prompt = method.prompts.find(prompt => prompt.key === "code");
  assert.equal(prompt.type, "text");
  assert.match(prompt.message, /两步验证动态码/);
  assert.equal(prompt.validate(""), undefined);
  assert.ok(prompt.validate("not-a-code"));
  assert.equal(prompt.validate("012345"), undefined);
  const inputs = { email: "test@example.invalid", password: "synthetic-password-never-save", code: " 012345 " };
  const result = await method.authorize(inputs);
  assert.equal(result.type, "success");
  assert.deepEqual(calls, [
    { email: "test@example.invalid", password: "synthetic-password-never-save" },
    { temporary_token: "synthetic-challenge", code: "012345" },
  ]);
  assert.equal(inputs.password, "");
  assert.equal(inputs.code, "");
  const stored = JSON.stringify([...vault.values.values()]);
  for (const secret of ["synthetic-password-never-save", "012345", "synthetic-challenge"])
    assert.ok(!stored.includes(secret));
});
test("normal sign-in directs a protected account to the two-factor method without saving a login", async () => {
  let calls = 0;
  const { connector, vault } = await fixture({ client: {
    login: async () => { calls++; return { requires_2fa: true, temp_token: "synthetic-challenge" }; },
  } });
  const hooks = await createPlugin({}, {}, { connector });
  const before = JSON.stringify([...vault.values.values()]);
  const inputs = { email: "test@example.invalid", password: "synthetic-password" };
  const result = await hooks.auth.methods[0].authorize(inputs);
  assert.equal(result.type, "failed");
  assert.match(result.error, /账号密码登录/);
  assert.equal(calls, 1);
  assert.equal(JSON.stringify([...vault.values.values()]), before);
  assert.equal(inputs.password, "");
});
test("two-factor sign-in clears password and code after an invalid challenge response", async () => {
  const { connector } = await fixture({ client: {
    login: async value => {
      if (!value.temporary_token) return { requires_2fa: true, temp_token: "synthetic-challenge" };
      throw new SiteError("动态码无效", 400);
    },
  } });
  const hooks = await createPlugin({}, {}, { connector });
  const inputs = { email: "test@example.invalid", password: "synthetic-password", code: "012345" };
  assert.equal((await hooks.auth.methods[0].authorize(inputs)).type, "failed");
  assert.equal(inputs.password, "");
  assert.equal(inputs.code, "");
});
test("sign-in reads only existing keys and never creates one for an empty account", async () => {
  for (const existing of [[structuredClone(key)], []]) {
    const requests = [];
    const client = new ZapiClient({ fetchImpl: async (url, init) => {
      const route = new URL(url).pathname;
      requests.push({ route, method: init.method });
      const responses = {
        "/api/v1/auth/login": { access_token: "synthetic-access", refresh_token: "synthetic-refresh", expires_in: 3600 },
        "/api/v1/auth/me": seed().user,
        "/api/v1/keys": { items: existing, total: existing.length },
        "/api/v1/groups/available": [group],
        "/api/v1/groups/rates": {},
        "/api/v1/settings/public": {},
        "/v1/models": { data: [{ id: "gpt-test" }] },
      };
      assert.ok(route in responses, "unexpected site operation");
      return Response.json({ code: 0, data: responses[route] });
    } });
    const vault = new MemoryVault();
    const connector = new Connector({ vault, client });
    const hooks = await createPlugin({}, {}, { connector });
    const result = await hooks.auth.methods[0].authorize({ email: "test@example.invalid", password: "synthetic-password" });
    assert.equal(result.type, "success");
    assert.deepEqual((await vault.get(result.zapiVault)).keys, existing);
    assert.deepEqual(requests.filter(request => request.route === "/api/v1/keys"), [
      { route: "/api/v1/keys", method: "GET" },
    ]);
    assert.deepEqual(requests.filter(request => request.method !== "GET"), [
      { route: "/api/v1/auth/login", method: "POST" },
    ]);
    assert.equal(Object.keys(await connector.models(result)).length, existing.length ? 1 : 0);
  }
});
test("native refresh renews once and rotates only opaque references", async () => {
  let refreshes = 0;
  const { connector, vault, ref, auth } = await fixture({ client: {
    refresh: async () => { refreshes++; return { access_token: "next-access", refresh_token: "next-refresh", expires_in: 3600 }; },
  } });
  const data = await vault.get(ref); data.expires = Date.now() + 1000; await vault.put(ref, data);
  const before = connector.authOf(ref, data);
  const [first, second] = await Promise.all([connector.refresh(auth), connector.refresh(auth)]);
  assert.equal(refreshes, 1);
  assert.equal(first.refresh, second.refresh);
  assert.notEqual(first.refresh, before.refresh);
  assert.ok(!JSON.stringify(first).includes("next-access"));
  assert.equal((await connector.refresh(auth)).refresh, first.refresh);
});
test("native family switches and lowest-rate choice also protect direct model requests", async () => {
  const options = { include_openai: true };
  const { connector, auth } = await fixture({ options: () => options });
  assert.equal(Object.keys(await connector.models(auth)).length, 1);
  options.include_openai = false;
  assert.equal(Object.keys(await connector.models(auth)).length, 0);
  assert.equal((await connector.forward(auth, `${SITE}/v1/responses`, { body: '{"model":"gpt-test--g34"}' })).status, 403);
  const catalog = [seed().catalog[0], { group: { ...group, id: 35, rate_multiplier: 0.05 }, models: [{ id: "gpt-test" }] }];
  assert.deepEqual(Object.keys(buildModels(catalog, { cheapest_only: true })), ["gpt-test--g35"]);
  assert.equal(Object.keys(buildModels(catalog, { hide_openai: true })).length, 0);
});
test("one denied group cannot hide a healthy wallet on the native account card", async () => {
  const { connector, auth, vault, ref } = await fixture();
  const data = await vault.get(ref);
  data.syncErrors = [{ groupId: 35, message: "group unavailable" }];
  await vault.put(ref, data);
  const usage = await connector.usage(auth);
  assert.equal(usage.error, undefined);
  assert.equal(usage.balance, "$12.3000");
  assert.ok(usage.windows.some(window => window.name === "目录提示" && window.aside));
});
test("source and agent checkout directories are not used for account storage", () => {
  const config = path.join(os.tmpdir(), "synthetic-magpie-config");
  assert.equal(dataDirectory({ project: { id: "magpie" }, directory: config }), config);
  const outside = dataDirectory({ directory: "/synthetic/agent-checkout", worktree: "/synthetic/agent-checkout" }, { XDG_CONFIG_HOME: config });
  assert.equal(outside, path.join(config, "magpie"));
  assert.ok(!outside.includes("agent-checkout"));
});
test("two-factor exchange uses the website's exact payload", async () => {
  let body;
  const client = new ZapiClient({ fetchImpl: async (_url, init) => { body = JSON.parse(init.body); return Response.json({ code: 0, data: { access_token: "test-only" } }); } });
  await client.login({ temporary_token: "temporary-test", code: "123456" });
  assert.deepEqual(body, { temp_token: "temporary-test", totp_code: "123456" });
});
test("credential roundtrip uses actual Windows DPAPI and contains no plaintext", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "zapi-vault-test-"));
  try {
    const vault = new Vault(directory), ref = vault.ref("synthetic-user");
    await vault.put(ref, { token: "synthetic-NEVER-REAL-token", nested: { key: "synthetic-secret" } });
    const raw = await readFile(vault.file(ref), "utf8");
    assert.ok(!raw.includes("synthetic-secret"));
    if (process.platform === "win32") assert.equal(JSON.parse(raw).format, "dpapi-current-user");
    assert.equal((await new Vault(directory).get(ref)).nested.key, "synthetic-secret");
  } finally {
    const relative = path.relative(path.resolve(os.tmpdir()), path.resolve(directory));
    assert.ok(!relative.startsWith("..") && !path.isAbsolute(relative) && path.basename(directory).startsWith("zapi-vault-test-"));
    await rm(directory, { recursive: true, force: true });
  }
});

// Codex integration uses real model ids but never customer credentials.
const astraId = "gpt-6.3-astra--g48";
function astraModels(source = {}, policy = {}, options = {}) {
  return buildModels([{ group: { ...group, id: 48, rate_multiplier: 0.08, ...policy },
    models: [{ id: "gpt-6.3-astra", ...source }] }], options);
}
test("Codex portable profile publishes Responses, 872K and Ultra on the verified Astra route", () => {
  const m = astraModels()[astraId];
  assert.equal(m.api.npm, "@ai-sdk/openai");
  assert.equal(m.limit.context, 872000);
  assert.equal(m.rate, 0.08);
  assert.deepEqual(Object.keys(m.variants), ["low","medium","high","xhigh","max","ultra"]);
  assert.match(m.tag, /872K/);
  assert.equal(astraModels({}, {}, { disabledGroups: [48] })[astraId], undefined);
  for (const [id, raw] of [[28,"gpt-6.3-astra"],[46,"gpt-6.3-astra"],[48,"gpt-6.3-astra-mini"],[48,"gpt-6.2-sol"]]) {
    const m = Object.values(buildModels([{ group: { ...group, id }, models: [raw] }]))[0];
    assert.equal(m.limit.context, 128000);
    assert.ok(!m.variants.ultra);
  }
});
test("Codex profile honours smaller windows, server effort caps, explicit overrides and no reasoning", () => {
  const lower = astraModels({ context_window: 64000, max_output_tokens: 4096 }, { max_reasoning_effort: "high" })[astraId];
  assert.deepEqual(lower.limit, { context: 64000, output: 4096 });
  assert.deepEqual(Object.keys(lower.variants), ["low","medium","high"]);
  const native = astraModels({ max_context_window: 600000, supported_reasoning_levels: [{effort:"low"},{effort:"xhigh"}] })[astraId];
  assert.equal(native.limit.context, 600000);
  assert.deepEqual(Object.keys(native.variants), ["low","xhigh"]);
  const m = astraModels({}, {}, { modelOverrides: { [astraId]: { context: 210000, efforts: ["high","max"] } } })[astraId];
  assert.equal(m.limit.context, 210000);
  assert.deepEqual(Object.keys(m.variants), ["high","max"]);
  assert.equal(astraModels({ reasoning: false })[astraId].variants, undefined);
  assert.ok(!astraModels({}, { reasoning_effort_mappings: [{ from:"max", to:"high" }] })[astraId].variants.ultra);
  assert.equal(astraModels({}, { platform: "anthropic" })[astraId].limit.context, 128000);
});
async function astraFixture(fetch) {
  const f = await fixture({client: { fetch }});
  const data = seed(), gp = { ...group, id: 48, allow_messages_dispatch: false };
  data.keys[0] = { ...key, group: gp, group_id: 48 };
  data.catalog = [{ group: gp, models: [{ id:"gpt-6.3-astra" }] }];
  await f.vault.put(f.ref, data);
  return f;
}
test("Codex Responses preserves tools, previous response, cache and streams while translating Ultra once", async () => {
  const calls = [];
  const f = await astraFixture(async (url, init) => {
    calls.push([url, JSON.parse(init.body)]);
    return new Response("data: [DONE]\n\n");
  });
  const input = { model: astraId, input: [{ type: "function_call_output", call_id: "c", output: "ok" }],
    stream: true, store: false, reasoning: { effort: "ultra", summary: "auto" },
    previous_response_id: "prev", prompt_cache_key: "key1", parallel_tool_calls: true, tools: [{type:"function",name:"t"}] };
  const response = await f.connector.forward(f.auth, SITE+"/v1/responses", {body: JSON.stringify(input)});
  assert.equal(response.status, 200);
  assert.equal(await response.text(), "data: [DONE]\n\n");
  assert.deepEqual(calls, [[SITE+"/v1/responses", { ...input, model: "gpt-6.3-astra", reasoning: { ...input.reasoning, effort: "max" } }]]);
});
test("blocked Messages dispatch tells a Codex user which endpoint to use without billing", async () => {
  let n = 0;
  const f = await astraFixture(async () => { n++; return new Response("", {status:403}); });
  const r = await f.connector.forward(f.auth, SITE+"/v1/messages", {body:JSON.stringify({model:astraId})});
  assert.equal(r.status, 403);
  assert.equal(n, 0);
  assert.match((await r.json()).error.message, /responses/i);
});
test("a cancelled inference cannot fall back to a cached key and submit a paid request", async () => {
  let calls = 0;
  const f = await astraFixture(async () => { calls++; return new Response("unexpected"); });
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(f.connector.forward(f.auth,SITE+"/v1/responses", {signal:controller.signal,body:JSON.stringify({model:astraId})}), {name:"AbortError"});
  assert.equal(calls,0);
});
test("Codex quick path avoids an inventory lock on every Responses step but sees local API changes", async () => {
  const f = await astraFixture(async () => new Response("ok"));
  const locked = f.vault.withLock.bind(f.vault);
  let n=0;
  f.vault.withLock=(...args)=>{n++;return locked(...args)};
  const run=()=>f.connector.forward(f.auth,SITE+"/v1/responses",{body:JSON.stringify({model:astraId})});
  assert.equal((await run()).status,200);
  const initial=n;
  assert.equal((await run()).status,200);
  assert.equal(n,initial);
  await f.connector.setKeyDisabled(f.ref,1,true);
  assert.equal((await run()).status,403);
});
test("sensitive API labels and raw keys do not appear in native switch names",async()=>{
  const f=await fixture();
  const d=seed();d.keys[0].name=d.keys[0].key;await f.vault.put(f.ref,d);
  await f.connector.models(f.auth);
  assert.ok(!JSON.stringify(f.connector.keyControls()).includes(key.key));
});

// The host's window command replaces a map, so it must yield to existing user choices.
test("Codex auto setup is scoped to a new eligible window and never replaces user policy", async () => {
  const { needsCodexWindow } = await import("../lib/codex.mjs");
  const eligible = astraModels();
  assert.equal(needsCodexWindow(eligible, {}), true);
  for (const settings of [
    { agentContexts:{codex:{"other/model":500000}} },
    { agentCompacts:{codex:{at:200000}} }, { compactAt:150000 }, { fullContext:true },
    { modelEffortOverrides: { ["zapi-connect/"+astraId]:["high"] } },
    { modelAPIs: { ["zapi-connect/"+astraId]:"chat" } },
    { contextCap:500000 },
  ]) assert.equal(needsCodexWindow(eligible,settings),false);
  assert.equal(needsCodexWindow(eligible,{agentContexts:{claude:{"*":512000}}}),true);
  assert.equal(needsCodexWindow(astraModels({context_window:200000}),{}),false);
  assert.equal(needsCodexWindow(astraModels({}, {max_reasoning_effort:"high"}),{}),false);
  assert.equal(needsCodexWindow({},{}),false);
  assert.equal(needsCodexWindow({...eligible,[Symbol.for("magpie.fellBack")]:true},{}),false);
});
test("normal discovery outside a Magpie host never invokes a configurator",async()=>{
  const { ensureCodexWindow }=await import("../lib/codex.mjs");
  assert.equal(await ensureCodexWindow({project:{id:"test"}},astraModels()),"skipped");
});

test("Codex limits never exceed a smaller relay limit, including with a local override", () => {
  const model = astraModels({ context_window: 64000, limit: { context: 32000, output: 4096 },
    supported_reasoning_levels: ["low", "high"] }, {},
    { modelOverrides: { [astraId]: { context: 872000, output: 20000, efforts: ["high", "max", "ultra"] } } })[astraId];
  assert.deepEqual(model.limit, { context: 32000, output: 4096 });
  assert.deepEqual(Object.keys(model.variants), ["high"]);
  assert.equal(astraModels({ max_context_window: 4096 })[astraId].limit.context, 4096);
  assert.equal(astraModels({ supports_reasoning_effort: false })[astraId].variants, undefined);
});
test("Codex setup defers to an existing provider window, including a wildcard", async () => {
  const { needsCodexWindow } = await import("../lib/codex.mjs");
  for (const scope of [astraId, "*"]) {
    const providers = { providers: [{ id: "zapi-connect", contexts: { [scope]: 128000 } }] };
    assert.equal(needsCodexWindow(astraModels(), {}, providers), false);
  }
});
test("Codex rejects account permission and identity failures even with a cached key", async () => {
  for (const scenario of ["forbidden", "mismatch"]) {
    let calls = 0;
    const f = await fixture({ client: {
      me: async () => {
        if (scenario === "forbidden") throw new SiteError("forbidden", 403);
        return { id: 999 };
      },
      fetch: async () => { calls++; return new Response("unexpected"); },
    } });
    await f.vault.put(f.ref, { ...seed(), syncAt: 0 });
    const r = await f.connector.forward(f.auth, SITE + "/v1/responses", { body: JSON.stringify({ model: "gpt-test--g34" }) });
    assert.equal(r.status, 403);
    assert.equal(calls, 0);
    await assert.rejects(f.connector.models(f.auth), e => e.status === 403);
  }
});
test("directory outage never transfers a revoked key's model list to a replacement key", async () => {
  const f = await fixture({ client: {
    keys: async () => [{ ...key, id: 987, key: "replacement" }],
    models: async () => { throw new SiteError("outage", 503); },
  } });
  const data = seed();
  data.keyCatalogs = [{ keyId: 1, groupId: 34, models: data.catalog[0].models }];
  await f.vault.put(f.ref, data);
  assert.deepEqual(await f.connector.models(f.auth, {}, { force: true }), {});
});
test("sensitive API comments cannot expose a custom key through a model name", async () => {
  const f = await fixture();
  const d = seed();
  Object.assign(d.keys[0], { key: "custom-secret-09", name: "comment custom-secret-09" });
  await f.vault.put(f.ref, d);
  assert.ok(!JSON.stringify(await f.connector.models(f.auth)).includes("custom-secret-09"));
});
test("Codex large tool result and SSE output pass through without truncation or replay", async () => {
  const output = "长内容\n".repeat(250000) + "END";
  let calls = 0;
  const sse = "event: response.completed\ndata: {\"ok\":true}\n\n";
  const f = await astraFixture(async (_, init) => {
    calls++;
    assert.equal(JSON.parse(init.body).input[0].output, output);
    return new Response(sse, { headers: { "content-type": "text/event-stream" } });
  });
  const body = JSON.stringify({ model: astraId, input: [{ type: "function_call_output", output }], stream: true });
  const response = await f.connector.forward(f.auth, SITE + "/v1/responses", { body });
  assert.equal(await response.text(), sse);
  assert.equal(calls, 1);
});

test("Responses strips unrelated account headers and preserves protocol options", async () => {
  const f = await astraFixture(async (_, { headers }) => {
    for (const name of ["chatgpt-account-id", "openai-organization", "openai-project", "x-forwarded-for"])
      assert.ok(!headers.has(name));
    assert.equal(headers.get("openai-beta"), "responses=fixture");
    return new Response("ok");
  });
  await f.connector.forward(f.auth, SITE + "/v1/responses", {
    headers: { "ChatGPT-Account-ID": "test", "OpenAI-Organization": "test", "OpenAI-Project": "test",
      "X-Forwarded-For": "test", "OpenAI-Beta": "responses=fixture" },
    body: JSON.stringify({ model: astraId }),
  });
});
test("repeated Codex tool turns build capabilities only for the requested model and its competing routes", async () => {
  const f = await fixture({ client: { fetch: async () => new Response("ok") } });
  const data = seed();
  let reads = 0;
  data.catalog[0].models.push({ id: "unrelated", get display_name() { reads++; return "unrelated"; } });
  f.connector.sync = async () => data;
  const response = await f.connector.forward(f.auth, SITE + "/v1/responses", { body: '{"model":"gpt-test--g34"}' });
  assert.equal(response.status, 200);
  assert.equal(reads, 0);
});
test("a stale Astra inventory cannot trigger a persistent window change", async () => {
  const { needsCodexWindow } = await import("../lib/codex.mjs");
  const f = await astraFixture(async () => new Response("ok"));
  const data = await f.vault.get(f.ref);
  data.catalog[0].stale = true;
  await f.vault.put(f.ref, data);
  const models = await f.connector.models(f.auth);
  assert.ok(models[astraId]);
  assert.equal(needsCodexWindow(models, {}), false);
});

const claudeGroup = { ...group, id: 38, platform: "anthropic", allow_messages_dispatch: false };
const claudeRaw = "claude-fable-5-2";
const claudeID = claudeRaw + "--g38";
const claudeModel = (fields = {}, overrides = {}) => buildModels([
  { group: claudeGroup, models: [{ id: claudeRaw, ...fields }] },
], { modelOverrides: { [claudeID]: overrides } })[claudeID];
async function messagesFixture(fetch) {
  const f = await fixture({ client: { fetch } });
  const data = seed();
  data.keys = [{ ...key, group: claudeGroup, group_id: 38 }];
  data.catalog = [{ group: claudeGroup, models: [{ id: claudeRaw }] }];
  await f.vault.put(f.ref, data);
  return f;
}
test("Claude Messages keeps a connection, tools, cache breakpoints, beta flags and SSE without replay", async () => {
  const events = "event: message_stop\ndata: {\"type\":\"message_stop\"}\n\n";
  const body = { model: claudeID, max_tokens: 2000, stream: true, output_config: { effort: "high" },
    system: [{ type: "text", text: "fixture", cache_control: { type: "ephemeral" } }],
    tools: [{ name: "inspect", input_schema: { type: "object" } }],
    messages: [{ role: "assistant", content: [{ type: "tool_use", id: "toolu_f", name: "inspect", input: {} }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_f", content: "ok" }] }] };
  let calls = 0;
  const f = await messagesFixture(async (url, init) => {
    calls++;
    assert.equal(url, SITE + "/v1/messages");
    assert.equal(init.keepalive, true);
    assert.equal(init.headers.get("anthropic-beta"), "fixture");
    assert.equal(init.headers.get("anthropic-version"), "2023-06-01");
    assert.equal(init.headers.get("x-api-key"), key.key);
    assert.equal(init.headers.get("connection"), null);
    assert.deepEqual(JSON.parse(init.body), { ...body, model: claudeRaw });
    return new Response(events, { headers: { "content-type": "text/event-stream" } });
  });
  const result = await f.connector.forward(f.auth, SITE + "/v1/messages", {
    headers: { "anthropic-beta": "fixture", connection: "close" }, body: JSON.stringify(body) });
  assert.equal(await result.text(), events);
  assert.equal(calls, 1);
});
test("Claude does not replay after a connection reset, 429, 502 or a mid-stream failure", async () => {
  let calls = 0;
  const f = await messagesFixture(async () => {
    calls++;
    if (calls === 1) throw new TypeError("ECONNRESET");
    if (calls <= 3) return new Response("", { status: calls === 2 ? 429 : 502 });
    return new Response(new ReadableStream({ start(c) { c.error(new Error("stream reset")); } }));
  });
  const run = () => f.connector.forward(f.auth, SITE + "/v1/messages", { body: JSON.stringify({ model: claudeID }) });
  await assert.rejects(run(), /ECONNRESET/);
  assert.equal((await run()).status, 429);
  assert.equal((await run()).status, 502);
  await assert.rejects((await run()).text(), /stream reset/);
  assert.equal(calls, 4);
});
test("Claude reads native input, output, effort and image capabilities and never assumes a relay grants 1M", () => {
  const eff = { supported: true, low: { supported: true }, medium: { supported: true },
    high: { supported: true }, xhigh: { supported: true }, max: { supported: false } };
  const m = claudeModel({ max_input_tokens: 1000000, max_tokens: 128000,
    capabilities: { effort: eff, image_input: { supported: false } } });
  assert.deepEqual(m.limit, { context: 1000000, output: 128000 });
  assert.deepEqual(Object.keys(m.variants), ["low", "medium", "high", "xhigh"]);
  assert.equal(m.capabilities.input.image, false);
  assert.equal(claudeModel({ capabilities: { effort: { supported: false } } }).variants, undefined);
  assert.deepEqual(claudeModel({ max_input_tokens: 64000, max_tokens: 4096 },
    { context: 1000000, output: 100000 }).limit, { context: 64000, output: 4096 });
  assert.deepEqual(claudeModel().limit, { context: 128000, output: 16384 });
  assert.equal(claudeModel().api.npm, "@ai-sdk/anthropic");
  assert.ok(!claudeModel().variants.ultra);
  assert.equal(astraModels({ max_tokens: 1500 })[astraId].limit.output, 16384);
});

function relayClaude(id, raw = "claude-fable-5-2", fields = {}, opts = {}, g = {}) {
  return buildModels([{group: { ...claudeGroup, id, long_context_pricing_enabled: true, ...g },
    models: [{ id: raw, ...fields }] }], opts)[raw + "--g" + id];
}
test("Claude long context is opt-in, limited to eligible routes and smaller published caps win", () => {
  for (const id of [6, 38]) for (const raw of [
    "claude-opus-5-5", "claude-opus-5", "claude-opus-4-8", "claude-opus-4-7", "claude-opus-4-6",
    "claude-sonnet-5-5", "claude-sonnet-5", "claude-sonnet-4-6", "claude-fable-5-2",
    "claude-fable-5-1", "claude-fable-5", "claude-haiku-5-5",
  ]) {
    const on = { claude_1m: true };
    assert.equal(relayClaude(id, raw).limit.context, 128000);
    const full = relayClaude(id, raw, {}, on);
    assert.equal(full.limit.context, 1000000);
    assert.ok(full.variants.low && full.variants.medium && full.variants.high);
    assert.ok(!full.variants.ultra);
    assert.equal(relayClaude(id, raw, { max_input_tokens: 200000 }, on).limit.context, 200000);
    assert.equal(relayClaude(id, raw, { max_context_window: 32000 }, on).limit.context, 32000);
    assert.equal(relayClaude(id, raw, {}, on, {long_context_pricing_enabled: false}).limit.context, 128000);
    assert.equal(relayClaude(id, raw, {}, on, {platform:"openai"}).limit.context, 128000);
    assert.equal(relayClaude(id, raw, {}, { ...on, modelOverrides: { [raw + "--g" + id]: {context: 64000} } }).limit.context, 64000);
  }
  for (const [id,raw] of [
    [6,"claude-haiku-4-5"], [38,"claude-fable-5-2-preview"], [41,"claude-fable-5-2"],
    [38,"claude-sonnet-5-5-5"], [6,"claude-opus-4-5-20251101"], [38,"claude-sonnet-4-5"],
    [38,"claude-opus-5-5-preview"], [17,"claude-opus-5-5"],
  ])
    assert.equal(relayClaude(id, raw, {}, { claude_1m: true }).limit.context, 128000);
});
test("Opus 5.5 upgrades the rc.11 window map and preserves manual settings", async () => {
  const { planWindows } = await import("../lib/codex.mjs");
  const on = { claude_1m: true }, old = {}, fresh = {}, models = {};
  for (const group of [6, 38]) {
    for (const raw of ["claude-fable-5-2", "claude-haiku-5-5"])
      old["zapi-connect/" + raw + "--g" + group] = 1000000;
    for (const raw of ["claude-opus-5-5","claude-sonnet-5-5"]) {
      const id = raw + "--g" + group;
      models[id] = relayClaude(group,raw,{},on);
      fresh["zapi-connect/" + id] = 1000000;
    }
  }
  const conf = codex => ({agentContexts:{codex}});
  const expected = {...old,...fresh};
  assert.deepEqual(planWindows(models,true,conf(old),{},old),expected);
  assert.equal(planWindows(models,true,conf(expected),{},expected),null);
  assert.deepEqual(planWindows(models,false,conf(expected),{},expected),{});
  assert.equal(planWindows(models,true,conf({...old,"other/model":64000}),{},old),null);
  assert.equal(planWindows(models,true,conf(old),{},null),null);
  const capped = relayClaude(38,"claude-opus-5-5",{max_input_tokens:200000},on);
  const id = "claude-opus-5-5--g38";
  assert.equal(capped.limit.context,200000);
  const reduced = {...expected};
  delete reduced["zapi-connect/"+id];
  assert.deepEqual(planWindows({[id]:capped},true,conf(expected),{},expected),reduced);
});
test("Messages token count uses the chosen Claude key and never falls through to generation", async () => {
  const calls = [];
  const f = await messagesFixture(async (url, init) => {
    calls.push([url, JSON.parse(init.body).model, init.headers.get("x-api-key") === key.key]);
    return Response.json({input_tokens: 17});
  });
  const r = await f.connector.forward(f.auth, SITE+"/v1/messages/count_tokens", {
    body: JSON.stringify({model:claudeID,messages:[{role:"user",content:"ok"}]}) });
  assert.equal((await r.json()).input_tokens, 17);
  assert.deepEqual(calls, [[SITE+"/v1/messages/count_tokens", claudeRaw, true]]);
  const denied = await fixture({client:{fetch:async()=>assert.fail("wrong route")}});
  const bad = await denied.connector.forward(denied.auth, SITE+"/v1/messages/count_tokens", {
    body: JSON.stringify({model:"gpt-test--g34"}) });
  assert.equal(bad.status, 403);
});
test("DeepSeek V4 routes via Chat with its actual efforts and preserves tool history", async () => {
  const native = { ...group, platform:"deepseek" };
  const raw = "deepseek-v4-pro";
  const m = buildModels([{group:native,models:[{id:raw}]}])[raw+"--g34"];
  assert.deepEqual(Object.keys(m.variants), ["none","low","high","max"]);
  assert.equal(m.api.npm, "@ai-sdk/openai-compatible");
  const input = { model: raw+"--g34", stream:true, reasoning_effort:"high", messages:[
    {role:"assistant",content:null,reasoning_content:"synthetic",tool_calls:[{id:"x",type:"function",function:{name:"test",arguments:"{}"}}]},
    {role:"tool",tool_call_id:"x",content:"ok"}] };
  const f = await fixture({client:{fetch:async (url,init)=>{
    assert.equal(url,SITE+"/v1/chat/completions");
    assert.equal(init.keepalive,true);
    assert.deepEqual(JSON.parse(init.body),{...input,model:raw});
    return new Response("ok");
  }}});
  await f.vault.put(f.ref,{...seed(),catalog:[{group:native,models:[{id:raw}]}]});
  assert.equal((await f.connector.forward(f.auth,SITE+"/v1/chat/completions",{body:JSON.stringify(input)})).status,200);
});
test("image edits support raw multipart bytes, repeated images and mask without corrupting the boundary", async () => {
  const f = await fixture({client:{fetch:async (url,init)=>{
    assert.equal(url,SITE+"/v1/images/edits");
    assert.equal(init.headers.has("content-type"),false);
    assert.equal(init.headers.has("content-length"),false);
    assert.equal(init.headers.has("transfer-encoding"),false);
    assert.equal(init.body.get("model"),"gpt-image-2");
    assert.deepEqual(init.body.getAll("image[]").map(x=>x.name),["a.png","b.png"]);
    assert.deepEqual([...new Uint8Array(await init.body.get("mask").arrayBuffer())],[0,255,128,10]);
    assert.equal(init.body.get("size"),"1024x1024");
    return Response.json({data:[]});
  }}});
  await f.vault.put(f.ref,{...seed(),catalog:[{group,models:[{id:"gpt-image-2"}]}]});
  const form = new FormData();
  form.append("model","gpt-image-2--g34");
  for(const n of ["a.png","b.png"])form.append("image[]",new Blob([n],{type:"image/png"}),n);
  form.append("mask",new Blob([Uint8Array.of(0,255,128,10)],{type:"image/png"}),"mask.png");
  form.append("size","1024x1024");
  const send = async () => {
    const req = new Request(SITE+"/v1/images/edits",{method:"POST",body:form});
    const headers = new Headers(req.headers);
    headers.set("transfer-encoding","chunked");
    return f.connector.forward(f.auth,req.url,{method:"POST",headers,body:await req.arrayBuffer()});
  };
  assert.equal((await send()).status,200);
  form.append("model","different--g38");
  assert.equal((await send()).status,400);
});

test("Codex plan touches only unchanged plugin-owned windows and can undo Claude separately", async () => {
  const { planWindows } = await import("../lib/codex.mjs");
  const on = { claude_1m: true };
  const one = "claude-fable-5-2--g38", two = "claude-haiku-5-5--g6";
  const route = id => "zapi-connect/" + id;
  const astr = { [route(astraId)]: 872000 };
  const models = { ...astraModels(), [one]: relayClaude(38, claudeRaw, {}, on),
    [two]: relayClaude(6, "claude-haiku-5-5", {}, on) };
  const desired = { ...astr, [route(one)]: 1000000, [route(two)]: 1000000 };
  const active = codex => ({agentContexts:{codex}});
  assert.deepEqual(planWindows(models, true, {}, {}, null), desired);
  assert.deepEqual(planWindows(models, false, active(desired), {}, desired), astr);
  assert.equal(planWindows(models, true, active(astr), {}, null), null, "manual window");
  assert.equal(planWindows(models, true, active({...astr, "*":500000}), {}, astr), null);
  assert.equal(planWindows(models, true, active({...astr, [route(one)]: 256000}), {}, desired), null);
  assert.equal(planWindows(models, true, active({}), {}, astr), null, "user already cleared map");
  assert.deepEqual(planWindows(models, true, active(astr), {}, astr), desired);
  assert.equal(planWindows(models, true, {contextCap:500000}, {}, null), null);
  assert.equal(planWindows(models, true, {agentCompacts:{codex:{at:70000}}}, {}, null), null);
  const custom={providers:[{id:"zapi-connect", contexts:{[two]:32000}}]};
  assert.deepEqual(planWindows(models,true,{},custom,null),{...astr,[route(one)]:1000000});
  assert.deepEqual(planWindows(models,true,active(desired),custom,desired),{...astr,[route(one)]:1000000},
    "a newly entered provider limit must take precedence over a previous preset");
  assert.equal(planWindows({...models,[Symbol.for("magpie.fellBack")]:true},true,{}, {}, null),null);
  assert.equal(planWindows(models,true,active({"private/id":1000000}),{},{"private/id":1000000}),null);
  assert.deepEqual(planWindows({[one]:relayClaude(38,claudeRaw,{max_input_tokens:64000},on)},true,
    active(desired),{},desired),{...astr,[route(two)]:1000000});
});
test("expired tool turns fetch the active group only without extending a peer's TTL", async () => {
  const other = { ...group, id: 35 };
  const keys = [key, { ...key, id: 2, group: other, group_id: 35, key: "synthetic-other" }];
  const reads = [];
  const f = await fixture({ client: {
    keys: async () => structuredClone(keys), groups: async () => [group, other],
    models: async k => { reads.push(k.id); return [{ id:"gpt-test" }]; },
    fetch: async () => new Response("ok"),
  } });
  const data = await f.connector.sync(f.ref, {force:true});
  data.syncAt = 1;
  await f.vault.put(f.ref, data);
  reads.length = 0;
  const ask = id => f.connector.forward(f.auth, SITE+"/v1/responses", {body:JSON.stringify({model:"gpt-test--g"+id})});
  assert.equal((await ask(34)).status,200);
  assert.deepEqual(reads,[1]);
  assert.equal((await ask(34)).status,200);
  assert.deepEqual(reads,[1]);
  assert.equal((await ask(35)).status,200);
  assert.deepEqual(reads,[1,2]);
  assert.equal((await f.vault.get(f.ref)).catalog.length,2);
  reads.length=0;
  await f.connector.sync(f.ref,{force:true});
  assert.deepEqual(reads.sort(),[1,2]);
});

test("DeepSeek Flash translates none to the Chat thinking switch without dropping tool fields", async () => {
  const raw = "deepseek-v4.1-flash";
  const f = await fixture({client:{fetch:async (_,init)=>{
    const b=JSON.parse(init.body);
    assert.deepEqual(b.thinking, {type:"disabled"});
    assert.equal(b.reasoning_effort, undefined);
    assert.equal(b.tools[0].function.name, "inspect");
    return new Response("ok");
  }}});
  await f.vault.put(f.ref,{...seed(),catalog:[{group,models:[{id:raw}]}]});
  const response = await f.connector.forward(f.auth,SITE+"/v1/chat/completions",{
    body:JSON.stringify({model:raw+"--g34",reasoning_effort:"none",tools:[{type:"function",function:{name:"inspect"}}]})});
  assert.equal(response.status,200);
});
test("parallel expired requests on separate groups do not borrow one another's inventory", async () => {
  const other = { ...group, id:35 }, reads=[], sent=[];
  let revoked = false;
  const f = await fixture({client:{
    keys:async()=>[structuredClone(key),{...key,id:2,group_id:35,group:other,key:"other-fixture"}],
    groups:async()=>[group,other],
    models:async k=>{reads.push(k.id); if(k.id===2 && revoked) throw new SiteError("denied",403);return [{id:"gpt-test"}]},
    fetch:async (_,init)=>{ sent.push(init.headers.get("authorization")===("Bearer "+key.key));return new Response("ok"); },
  }});
  const d=await f.connector.sync(f.ref,{force:true});
  d.syncAt=1; await f.vault.put(f.ref,d);
  revoked=true; reads.length=0;
  const ask=n=>f.connector.forward(f.auth,SITE+"/v1/responses",{body:JSON.stringify({model:"gpt-test--g"+n})});
  const res=await Promise.all([ask(34),ask(35)]);
  assert.deepEqual(res.map(x=>x.status),[200,403]);
  assert.deepEqual(reads,[1,2]);
  assert.deepEqual(sent,[true]);
});

test("a cancelled directory read cannot make a waiting tool call reuse stale permissions", async () => {
  let started, calls = 0;
  const ready = new Promise(resolve => { started = resolve; });
  const first = new AbortController();
  const f = await fixture({ client: {
    keys: async (_token, signal) => {
      calls++;
      if (calls > 1) return [];
      started();
      return new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), {once:true}));
    },
  }});
  const old = seed();
  old.syncAt = 1;
  await f.vault.put(f.ref, old);
  const abandoned = f.connector.sync(f.ref, {targetGroup:35, signal:first.signal});
  await ready;
  const second = f.connector.sync(f.ref, {targetGroup:34});
  first.abort();
  await assert.rejects(abandoned, {name:"AbortError"});
  assert.deepEqual((await second).catalog, []);
  assert.equal(calls, 2);
});

test("image account card shows current Key quote and spend without repeated polling",async()=>{
  let reads=0;
  const {connector,ref,auth,vault}=await fixture({client:{
    request:async(path,init)=>{
      reads++;
      assert.equal(init.method,"GET");
      if(path.startsWith("/v1/images/pricing")){
        assert.equal(init.apiKey,key.key);
        return {tiers:{"1K":{unit_price:0.02}}};
      }
      assert.equal(init.token,seed().access);
      return {items:[{api_key_id:key.id,group_id:34,model:"gpt-image-2.6",image_count:1,
        created_at:new Date().toISOString(),actual_cost:0.02}]};
    },
  }});
  const data=seed();
  data.catalog[0].models=[{id:"gpt-image-2.6",keyIds:[key.id]}];
  await vault.put(ref,data);
  for(let i=0;i<2;i++){
    const {windows}=await connector.usage(auth);
    assert.ok(windows.some(w=>w.name.includes("gpt-image-2.6")&&w.display.includes("1K $0.02")&&w.display.includes("1 张")));
  }
  assert.equal(reads,2);
});
test("GPT 1M applies only to known Responses routes, preserving Astra 872K, explicit caps and opt-outs", async () => {
  const {planWindows}=await import("../lib/codex.mjs");
  const on={gpt_1m:true};
  const make=(groupId,raw,opts=on,source={},g={})=>buildModels([{
    group:{...group,id:groupId,long_context_pricing_enabled:true,...g},models:[{id:raw,...source}],
  }],opts)[raw+"--g"+groupId];
  const models={};
  for (const n of [28,34,46]) {
    const names=["gpt-6.3-astra","gpt-6.2-astra","gpt-6.2-sol","gpt-6.1-terra","gpt-6.1-sol",
      "gpt-6-sol","gpt-6-astra","gpt-6-luna","gpt-5.6-sol","gpt-5.6-terra","gpt-5.6-luna"];
    if(n===28)names.push("gpt-4.1","gpt-4.1-mini","gpt-5.4","gpt-5.5");
    for(const raw of names) {
      const id=raw+"--g"+n;
      const model=make(n,raw);
      assert.equal(model.limit.context,1000000,id);
      assert.equal(make(n,raw,{}).limit.context,128000);
      assert.equal(make(n,raw,on,{max_context_window:256000}).limit.context,256000);
      assert.equal(make(n,raw,on,{limit:{input:96000}}).limit.context,96000);
      assert.equal(make(n,raw,on,{}, {long_context_pricing_enabled:false}).limit.context,128000);
      assert.equal(make(n,raw,{...on,modelOverrides:{[id]:{protocol:"chat"}}}).limit.context,128000);
      assert.equal(model.variants?.ultra,undefined);
      models[id]=model;
    }
  }
  for(const raw of ["gpt-4o","gpt-5","gpt-5.2","gpt-5.4-mini","gpt-5.4-nano","gpt-6.3-astra-test","gpt-6.1-astra"])
    assert.equal(make(28,raw).limit.context,128000);
  assert.equal(make(41,"gpt-6.3-astra").limit.context,128000);
  assert.equal(make(48,"gpt-6.3-astra").limit.context,872000);
  const previous={"zapi-connect/claude-opus-5-5--g38":1000000};
  const settings=codex=>({agentContexts:{codex}});
  const after=planWindows(models,true,settings(previous),{},previous,true);
  assert.equal(Object.keys(after).length,38);
  assert.deepEqual(planWindows(models,true,settings(after),{},after,false),previous);
  assert.equal(planWindows(models,false,{...settings(after),pluginOptions:{"zapi-connect":{gpt_1m:true,claude_1m:true}}},{},after,false),null);
  assert.equal(planWindows(models,true,settings({...after,"any":91000}),{},after,false),null);
});
test("the two long presets keep all eight native API controls within the host limit", async () => {
  const items = Array.from({length:8}, (_,i) => ({
    id:i+1,key:"off_api_"+i,name:"local "+i,group:"example",user:{id:1},disabled:i===2,
  }));
  const account = {hasClaudeLong:true,hasGptLong:true};
  const connector = { accounts:new Map([["example",account]]), keyControls:() => items };
  const hooks = await createPlugin({}, {}, {connector});
  const options = hooks.auth.options;
  const keys = options.map(o => o.key);
  assert.equal(new Set(keys).size,16);
  assert.equal(keys.length,16);
  for (const item of items) assert.equal(options.find(o => o.key===item.key)?.default,item.disabled);
  for (const key of ["claude_1m","gpt_1m"]) assert.equal(options.find(o => o.key===key)?.default,false);
  account.hasGptLong=false;
  assert.ok(hooks.auth.options.some(o => o.key==="only_grok"));
  assert.ok(!hooks.auth.options.some(o => o.key==="gpt_1m"));
});
