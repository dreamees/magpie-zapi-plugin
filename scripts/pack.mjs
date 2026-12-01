import { mkdir } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { npm } from "./npm.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const checked = spawnSync(process.execPath, ["scripts/check-release.mjs"], { cwd: root, encoding: "utf8", windowsHide: true });
if (checked.status !== 0) { process.stderr.write(checked.stderr); process.exit(1); }
await mkdir(join(root, "release"), { recursive: true });
const [archive] = JSON.parse(npm(["pack", "--ignore-scripts", "--json", "--pack-destination", "release"], root));
console.log(JSON.stringify({ file: `release/${archive.filename}`, files: archive.entryCount, sha512: archive.integrity }, null, 2));
