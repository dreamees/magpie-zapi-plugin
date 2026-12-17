import { execFile } from "node:child_process";
import { mkdir, readFile, writeFile, unlink, realpath, rename } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { promisify } from "node:util";
import { ASTRA_ID, ASTRA_WINDOW } from "./models.mjs";
import { PROVIDER } from "./client.mjs";

const run = promisify(execFile);
const route = PROVIDER + "/" + ASTRA_ID;
const receipt = "codex-48-window-v1.json";

// Magpie 0.1.6157 reads limit.context but otherwise compacts at 272K.
// Its "model window codex" command replaces ALL per-model windows. Never
// overwrite a manual map or a different user policy.
export function needsCodexWindow(models, settings, providers = {}) {
  const m = models[ASTRA_ID];
  if (!m?.variants?.ultra || m.limit?.context !== ASTRA_WINDOW ||
      models[Symbol.for("magpie.fellBack")] || models[Symbol.for("zapi.astraStale")] || m.api?.npm !== "@ai-sdk/openai") return false;
  const local = providers?.providers ?? [];
  if (!Array.isArray(local) || local.some(p => p?.id === PROVIDER &&
      (p.contexts?.[ASTRA_ID] || p.contexts?.["*"]))) return false;
  const s = settings;
  return !!s && typeof s === "object" && !Array.isArray(s) &&
    !Object.keys(s.agentContexts?.codex ?? {}).length &&
    !Object.keys(s.agentCompacts?.codex ?? {}).length &&
    !s.agentFullContexts?.codex && !s.agentCompactPcts?.codex && !s.fullContext && !s.compactAt && !s.contextCap &&
    !s.modelCompacts?.[route] && !s.modelEffortOverrides?.[route] &&
    (!s.modelAPIs?.[route] || s.modelAPIs[route] === "responses");
}

async function readJSON(dir, name) {
  try { return JSON.parse(await readFile(join(dir, name), "utf8")); }
  catch (err) { if (err.code === "ENOENT") return {}; throw err; }
}

export async function hostCLI(dir, signal) {
  // Only the host-provided absolute binary. Never search the working tree,
  // run a shell, or derive command arguments from an account or API reply.
  const host = process.env.MAGPIE_EXE;
  if (!host || !isAbsolute(host) || !/^magpie(?:\.exe|\.com)?$/i.test(basename(host))) return;
  const exe = process.platform === "win32" ? host.replace(/\.exe$/i, ".com") : host;
  const cli = args => run(exe, args, {
    cwd: dirname(exe), windowsHide: true, timeout: 5000, maxBuffer: 131072, signal,
  });
  const { stdout } = await cli(["data"]);
  const files = /^files:\s*(.+)$/m.exec(stdout)?.[1]?.trim();
  if (!files || !isAbsolute(files) || await realpath(files) !== await realpath(dir)) return;
  return cli;
}

// Only these literal routes can appear in a CLI argument, even if a
// settings file or a recovery record contains arbitrary text.
const claudeIDs = [6, 38].flatMap(n => ["claude-fable-5-2", "claude-haiku-5-5"].map(id => id + "--g" + n));
const permitted = { [route]: ASTRA_WINDOW, ...Object.fromEntries(claudeIDs.map(id => [PROVIDER + "/" + id, 1000000])) };
const equal = (a,b) => Object.keys(a).length === Object.keys(b).length && Object.entries(a).every(([k,v]) => b[k] === v);
const valid = x => x && typeof x === "object" && !Array.isArray(x) &&
  Object.entries(x).every(([k,v]) => Object.hasOwn(permitted,k) && permitted[k] === v);

export function planWindows(models, enabled, s, providers, owned) {
  if (!s || models[Symbol.for("magpie.fellBack")] || models[Symbol.for("zapi.inventoryStale")] ||
      s.contextCap || s.fullContext || s.compactAt || s.agentFullContexts?.codex || s.agentCompactPcts?.codex ||
      Object.keys(s.agentCompacts?.codex ?? {}).length) return null;
  const map = s.agentContexts?.codex ?? {};
  if (!valid(map) || !valid(owned ?? {}) || !equal(map, owned ?? {})) return null;
  const next = { ...map };
  if (!map[route] && needsCodexWindow(models, { ...s, agentContexts: {} }, providers)) next[route] = ASTRA_WINDOW;
  const local = providers?.providers ?? [];
  if (!Array.isArray(local)) return null;
  for (const id of claudeIDs) {
    const key = PROVIDER + "/" + id, m = models[id];
    if (enabled === false) { delete next[key]; continue; }
    if (!enabled || !m) continue; // A different account may own the other group.
    if (local.some(p => p?.id === PROVIDER && (p.contexts?.[id] || p.contexts?.["*"])) ||
        s.modelCompacts?.[key] || (s.modelAPIs?.[key] && s.modelAPIs[key] !== "anthropic")) continue;
    if (m.api?.npm === "@ai-sdk/anthropic" && m.limit?.context === 1000000 && m.tag === "1M · 客户端预设")
      next[key] = 1000000;
    else delete next[key];
  }
  return equal(map,next) ? null : next;
}

const record = "codex-windows-v2.json", pending = record + ".pending";
async function changeWindows(dir, models, enabled, signal) {
  const local = join(dir, "zapi-connector");
  const file = join(local, record), lock = join(local, pending);
  const settings = () => readJSON(dir, "settings.json");
  const current = async () => (await settings()).agentContexts?.codex ?? {};
  try {
    const unfinished = await readJSON(local, pending);
    if (unfinished.after) {
      // A timed-out launcher can leave a child finishing the write. Only
      // finalize it if the exact new map is visible. Never repeat it blindly.
      if (!valid(unfinished.after) || !equal(await current(), unfinished.after)) return "unavailable";
      await rename(lock,file);
    }
    const saved = await readJSON(local, record);
    const old = await readJSON(local, receipt);
    const previous = saved.after ?? (old.route === route && old.window === ASTRA_WINDOW ? { [route]: ASTRA_WINDOW } : null);
    const plan = async () => planWindows(models, enabled, await settings(), await readJSON(dir, "providers.json"), previous);
    const next = await plan();
    if (!next) return "custom";
    const cli = await hostCLI(dir, signal);
    if (!cli) return "unsupported";
    await mkdir(local,{recursive:true,mode:0o700});
    const backup = { before: previous ?? {}, after: next, created: new Date().toISOString() };
    await writeFile(lock, JSON.stringify(backup), {flag:"wx",mode:0o600});
    const confirmed = await plan();
    if (!confirmed || !equal(confirmed,next) || signal?.aborted) { await unlink(lock); return "custom"; }
    const args = Object.entries(next).map(([k,v]) => k + "=" + v);
    try { await cli(["model","window","codex",...(args.length ? args : ["off"])]); }
    catch (e) {
      if (["ENOENT","EACCES","EPERM"].includes(e.code) && !e.pid) { await unlink(lock); return "unavailable"; }
    }
    if (!equal(await current(),next)) return "unavailable";
    await rename(lock,file);
    return "applied";
  } catch (e) { return e.code === "EEXIST" ? "busy" : "unavailable"; }
}

let updating = Promise.resolve();
export async function ensureCodexWindow(input, models, signal, enabled) {
  if (input?.project?.id !== "magpie" || !isAbsolute(input.directory || "") ||
      models[Symbol.for("magpie.fellBack")] || signal?.aborted) return "skipped";
  const next = updating.then(() => signal?.aborted ? "skipped" :
    changeWindows(resolve(input.directory), models, enabled, signal));
  updating = next.catch(() => {});
  return next;
}
