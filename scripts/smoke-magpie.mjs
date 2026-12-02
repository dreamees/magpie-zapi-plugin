import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve, relative, isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";
import { existsSync } from "node:fs";
import { spawnSync } from "node:child_process";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const pluginPath = process.argv[2] ? resolve(process.argv[2]) : root;
const defaultWindows = join(process.env.LOCALAPPDATA || "", "Programs", "magpie", "magpie.com");
const executable = process.env.MAGPIE_BIN || (process.platform === "win32" && existsSync(defaultWindows) ? defaultWindows : "magpie");
const sandbox = await mkdtemp(join(tmpdir(), "zapi-magpie-smoke-"));
const env = { ...process.env, XDG_CONFIG_HOME: sandbox, HOME: sandbox, USERPROFILE: sandbox,
  CODEX_HOME: join(sandbox, ".codex"), CLAUDE_CONFIG_DIR: join(sandbox, ".claude"),
  MAGPIE_NO_ACCOUNTS: "1", MAGPIE_ADDR: "127.0.0.1:3499" };
function run(args) {
  const result = spawnSync(executable, args, { cwd: root, env, encoding: "utf8", windowsHide: true, timeout: 90000, maxBuffer: 8 * 1024 * 1024 });
  if (result.error || result.status !== 0) throw new Error(`Magpie ${args[0]} 未完成；请确认已安装 Magpie`);
  return result.stdout;
}
try {
  const location = run(["data"]).replaceAll("\\", "/").toLowerCase();
  if (!location.includes(sandbox.replaceAll("\\", "/").toLowerCase())) throw new Error("Magpie 没有使用隔离配置，停止测试");
  run(["plugin", "add", pluginPath]);
  const loaded = JSON.parse(run(["plugin", "--json"]));
  if (!JSON.stringify(loaded).includes("zapi-connect")) throw new Error("Z-API 供应商未被 Magpie 加载");
  console.log(JSON.stringify({ magpieVersion: run(["version"]).trim(), isolated: true, nativeProviderLoaded: true }, null, 2));
} finally {
  const child = relative(resolve(tmpdir()), resolve(sandbox));
  if (child && !child.startsWith("..") && !isAbsolute(child) && child.startsWith("zapi-magpie-smoke-")) await rm(sandbox, { recursive: true, force: true });
}
