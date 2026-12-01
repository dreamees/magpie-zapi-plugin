import { spawnSync } from "node:child_process";

export function npm(args, cwd) {
  const script = process.env.npm_execpath;
  const command = script ? process.execPath : process.platform === "win32" ? "npm.cmd" : "npm";
  const actual = script ? [script, ...args] : args;
  const result = spawnSync(command, actual, {
    cwd, encoding: "utf8", windowsHide: true,
    shell: !script && process.platform === "win32",
    maxBuffer: 4 * 1024 * 1024,
  });
  if (result.error || result.status !== 0) throw new Error("npm 命令失败，请检查 npm 是否可用");
  return result.stdout;
}
