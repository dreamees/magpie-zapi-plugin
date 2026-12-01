import { readFile, readdir } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { npm } from "./npm.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const safeRoots = new Set(["lib", "page", "tests", "scripts", ".github", "docs"]);
const safeFiles = new Set(["index.mjs", "package.json", "package-lock.json", "README.md", "LICENSE", "SECURITY.md", "CHANGELOG.md", ".gitignore", ".gitattributes"]);
const forbidden = /(?:^|\/)(?:\.runtime|\.sandbox|node_modules|artifacts|release|sources|backup)(?:\/|$)|(?:\.vault(?:\.|$)|\.tgz$|catalog\.generated|plugin-auth\.json)/i;
const patterns = [
  ["personal absolute path", /\b[A-Za-z]:[\\/](?:Users|_LG|Documents|Projects)[\\/]/i],
  ["personal home path", /\/(?:Users|home)\/(?!example(?:\/|\b)|runner(?:\/|\b))[^/\s"'`]+\/[^\s"'`]+/],
  ["API key", /\b(?:sk|sess)-[A-Za-z0-9_-]{24,}\b/],
  ["JWT", /\beyJ[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{10,}\b/],
  ["personal email", /\b(?![\w.+-]+@(?:example\.(?:com|invalid)|users\.noreply\.github\.com)\b)[\w.+-]+@[\w.-]+\.[a-z]{2,}\b/i],
];
const files = [];
async function walk(directory) {
  for (const item of await readdir(directory, { withFileTypes: true })) {
    const file = join(directory, item.name);
    const name = relative(root, file).replaceAll("\\", "/");
    if (item.isSymbolicLink()) throw new Error(`发布源不允许符号链接: ${name}`);
    if (forbidden.test(name)) throw new Error(`发布源含运行数据: ${name}`);
    if (item.isDirectory()) await walk(file);
    else files.push(name);
  }
}
for (const entry of await readdir(root, { withFileTypes: true })) {
  if (entry.isDirectory() && safeRoots.has(entry.name)) await walk(join(root, entry.name));
  else if (entry.isFile() && safeFiles.has(entry.name)) files.push(entry.name);
}
for (const name of files) {
  const text = await readFile(join(root, name), "utf8");
  for (const [label, pattern] of patterns) if (pattern.test(text)) throw new Error(`${name}: possible ${label}; value suppressed`);
}
const tracked = spawnSync("git", ["ls-files", "-z"], { cwd: root, encoding: "utf8", windowsHide: true });
if (tracked.status === 0) {
  for (const name of tracked.stdout.split("\0").filter(Boolean)) {
    if (forbidden.test(name) || !files.includes(name)) throw new Error(`Git 跟踪了白名单之外的文件: ${name}`);
  }
}
const dirty = spawnSync("git", ["diff", "--name-only", "-z"], { cwd: root, encoding: "utf8", windowsHide: true });
if (dirty.status === 0 && dirty.stdout.split("\0").some(name => name && files.includes(name))) {
  // A staged source zip and a package from the working tree must describe the
  // same state. Stage the intended edits before preparing release artifacts.
  throw new Error("公开源文件还有未暂存修改；请暂存本次发布后重新检查");
}
const [archive] = JSON.parse(npm(["pack", "--dry-run", "--ignore-scripts", "--json"], root));
for (const { path } of archive.files) {
  if (!files.includes(path) || forbidden.test(path)) throw new Error(`安装包含白名单之外的文件: ${path}`);
}
console.log(JSON.stringify({ sourceFiles: files.length, packageFiles: archive.files.length, privateDataExcluded: true, scanPassed: true }, null, 2));
