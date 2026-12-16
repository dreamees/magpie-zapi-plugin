import { execFile } from "node:child_process";
import { mkdir, readFile, writeFile, unlink, realpath, stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { promisify } from "node:util";
import { ASTRA_ID, ASTRA_WINDOW } from "./models.mjs";
import { PROVIDER } from "./client.mjs";

const run = promisify(execFile);
const route = PROVIDER + "/" + ASTRA_ID;
const receipt = "codex-48-window-v1.json";

// Magpie 0.1.6157 reads limit.context but otherwise compacts at 272K.
// Its "model window codex" command replaces ALL per-model windows. Never
// use it over an existing map or if the user has a different policy.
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

async function eligible(dir, models) {
  const [settings, providers] = await Promise.all([readJSON(dir, "settings.json"), readJSON(dir, "providers.json")]);
  return needsCodexWindow(models, settings, providers);
}

async function hostCLI(dir, signal) {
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

// This is optional optimisation of the compaction threshold. Failure here
// must never obscure the model list, block login or trigger another login.
export async function ensureCodexWindow(input, models, signal) {
  if (input?.project?.id !== "magpie" || !isAbsolute(input.directory || "") ||
      !needsCodexWindow(models, {})) return "skipped";
  const dir = resolve(input.directory);
  const local = join(dir, "zapi-connector"), file = join(local, receipt);
  try {
    if (await stat(file).catch(err => { if (err.code !== "ENOENT") throw err; })) {
      const current = await readJSON(dir, "settings.json");
      return current.agentContexts?.codex?.[route] === ASTRA_WINDOW ? "recorded" : "custom";
    }
    if (!await eligible(dir, models)) return "custom";
    const cli = await hostCLI(dir, signal);
    if (!cli) return "unsupported";
    await mkdir(local, { recursive: true, mode: 0o700 });
    // Exclusive receipt doubles as the cross-account guard. Record only
    // the previous Codex scope (empty), never the rest of settings.json.
    const before = { route, before: { agentContexts: { codex: {} } }, window: ASTRA_WINDOW, created: new Date().toISOString() };
    await writeFile(file, JSON.stringify(before), { flag: "wx", mode: 0o600 });
    if (!await eligible(dir, models)) return "custom";
    try {
      await cli(["model", "window", "codex", route + "=" + ASTRA_WINDOW]);
    } catch (error) {
      // On Windows a .com launcher can stop before its GUI child finishes
      // saving the map. Never remove the original backup or issue another
      // whole-map write unless we know the command did not start.
      const current = await readJSON(dir, "settings.json");
      if (current.agentContexts?.codex?.[route] === ASTRA_WINDOW) return "applied";
      if (["ENOENT", "EACCES", "EPERM"].includes(error.code) && !error.pid) await unlink(file);
      return "unavailable";
    }
    const after = await readJSON(dir, "settings.json");
    return after.agentContexts?.codex?.[route] === ASTRA_WINDOW ? "applied" : "unavailable";
  } catch (err) {
    return err.code === "EEXIST" ? "recorded" : "unavailable";
  }
}
