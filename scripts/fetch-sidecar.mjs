// 从 GitHub Actions 取回原生截图 sidecar：最新成功的 native-capture 工作流产物
// → native/bin/secagent-capture.exe（打包脚本自动纳入）。
//
// 用法：
//   GITHUB_TOKEN=<token> npm run fetch:sidecar [-- --with-smoke] [--branch <分支>] [--sha <完整commit sha>] [--run <id>]
// 也可 --token-file <路径> 提供令牌。--with-smoke 把冒烟截图存到 release/sidecar-smoke/ 供人工核验。
// 分支缺省=当前 git 分支（特性分支上取回自己的产物），取不到时回退 main。
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..");

const OWNER_REPO = { owner: "haliChina", repo: "SecAgent-ComputerUse" };
const WORKFLOW = "native-capture.yml";
const ARTIFACT = "secagent-capture-windows-x64";
const API = "https://api.github.com";

/** 当前 git 分支（不在仓库里时返回 undefined）。 */
function currentBranch() {
  try {
    return execFileSync("git", ["-C", root, "rev-parse", "--abbrev-ref", "HEAD"], { encoding: "utf8" }).trim();
  } catch {
    return undefined;
  }
}

const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const opt = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};

const token = (() => {
  const f = opt("--token-file");
  if (f) return fs.readFileSync(f, "utf8").trim();
  return process.env.GITHUB_TOKEN || process.env.GH_TOKEN || "";
})();
if (!token) {
  console.error("缺少令牌：设置 GITHUB_TOKEN 环境变量或传 --token-file <路径>");
  process.exit(2);
}

const api = async (urlPath) => {
  const res = await fetch(`${API}/repos/${OWNER_REPO.owner}/${OWNER_REPO.repo}${urlPath}`, {
    headers: { Authorization: `token ${token}`, Accept: "application/vnd.github+json" }
  });
  if (!res.ok) throw new Error(`GitHub API ${res.status}：${(await res.text()).slice(0, 200)}`);
  return res.json();
};

const sha = opt("--sha");
const runId = opt("--run");
const branch = opt("--branch") || currentBranch() || "main";
console.log(`取回分支：${branch}`);
let run;
if (runId) {
  run = await api(`/actions/runs/${runId}`);
} else {
  const runs = await api(`/actions/workflows/${WORKFLOW}/runs?branch=${encodeURIComponent(branch)}&status=success&per_page=${sha ? 30 : 1}`);
  const list = runs.workflow_runs || [];
  run = sha ? list.find((r) => r.head_sha === sha) : list[0];
  if (!run) {
    console.error(sha ? `没有 head_sha=${sha} 的成功运行（最近 ${list.length} 个成功运行里未找到）` : "没有成功的 native-capture 运行");
    process.exit(3);
  }
}
console.log(`运行 #${run.run_number}（id ${run.id}）：${run.head_sha.slice(0, 12)} · ${run.created_at} · ${run.html_url}`);

const artifacts = await api(`/actions/runs/${run.id}/artifacts`);
const art = (artifacts.artifacts || []).find((a) => a.name === ARTIFACT);
if (!art) {
  console.error(`产物 ${ARTIFACT} 不存在（共 ${(artifacts.artifacts || []).length} 个产物，可能已过保留期）`);
  process.exit(3);
}
console.log(`产物 ${art.name}：${(art.size_in_bytes / 1024).toFixed(0)} KiB · ${art.archive_download_url}`);

const zip = Buffer.from(await (await fetch(art.archive_download_url, { headers: { Authorization: `token ${token}` } })).arrayBuffer());
if (zip.length < 1000 || zip.readUInt32LE(0) !== 0x04034b50) throw new Error("下载内容不是 zip");

const tmpZip = path.join(root, "release", `sidecar-${run.id}.zip`);
fs.mkdirSync(path.dirname(tmpZip), { recursive: true });
fs.writeFileSync(tmpZip, zip);

const binDir = path.join(root, "native", "bin");
fs.mkdirSync(binDir, { recursive: true });
const smokeDir = path.join(root, "release", "sidecar-smoke");
if (flag("--with-smoke")) fs.mkdirSync(smokeDir, { recursive: true });

/** 从产物 zip 里按文件名挑选：glob 给 unzip（通配符语法，不是正则），test 给 Windows 分支。 */
const pick = (glob, test, dest) => {
  if (process.platform === "win32") {
    // Expand-Archive 不支持按模式挑选：整包解到临时目录再挑文件
    const tmp = path.join(root, "release", `_unzip-${process.pid}`);
    fs.rmSync(tmp, { recursive: true, force: true });
    fs.mkdirSync(tmp, { recursive: true });
    execFileSync("powershell", ["-NoProfile", "-Command", `Expand-Archive -Path '${tmpZip}' -DestinationPath '${tmp}' -Force`], { stdio: "inherit" });
    const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]));
    for (const f of walk(tmp)) {
      if (test.test(path.basename(f))) fs.copyFileSync(f, path.join(dest, path.basename(f)));
    }
    fs.rmSync(tmp, { recursive: true, force: true });
  } else {
    execFileSync("unzip", ["-o", "-j", tmpZip, glob, "-d", dest], { stdio: "inherit" });
  }
};
pick("*secagent-capture.exe", /secagent-capture\.exe$/, binDir);
if (flag("--with-smoke")) pick("*smoke-*.png", /^smoke-.*\.png$/, smokeDir);

const exe = path.join(binDir, "secagent-capture.exe");
const bytes = fs.statSync(exe).size;
const head = fs.readFileSync(exe).subarray(0, 2).toString("latin1");
if (head !== "MZ" || bytes < 100_000) throw new Error(`exe 可疑：${bytes} B，头 ${JSON.stringify(head)}`);
console.log(`已取回：native/bin/secagent-capture.exe（${(bytes / 1024).toFixed(0)} KiB，MZ 头正常）`);
if (flag("--with-smoke")) console.log(`冒烟截图：release/sidecar-smoke/`);
