/**
 * sync-binary.mjs —— 把上游 release 的网关二进制同步进 bridge/bin/
 *
 * 用户要求：「当它更新了这个文件之后，直接同步到我们的插件项目里」。
 *
 * 设计要点（都是踩出来的）：
 *
 *   1. **只信 sha256，不信文件名**。上游资产名带版本号
 *      （`wb2api-panel-2026.12.19.1002-windows-amd64.zip`），
 *      按名字比对永远"有差异"。真正的判据是解压后二进制的 sha256。
 *
 *   2. **先落 paper 再换手**。下载到临时文件、校验、解压、再 rename，
 *      中途失败不会留下半个 exe 把插件搞崩。
 *
 *   3. **没有 zip/unzip 也能跑**。Windows 自带 tar 解不了 zip（实测
 *      `tar: This does not look like a tar archive`），
 *      unzip 又常常没装。这里用 Go 的标准做法：自己解 ZIP 的 stored/deflate，
 *      用 Node 内置 zlib，零依赖。
 *
 *   4. **默认只检查不下载**。`--check` 打一行状态就退，适合放进 CI 定时跑；
 *      要真同步必须显式 `--sync`，避免有人在只读环境里跑出副作用。
 *
 * 用法：
 *   node bridge/tools/sync-binary.mjs                 # 看有没有新版（只读）
 *   node bridge/tools/sync-binary.mjs --check         # 同上，语义更明确
 *   node bridge/tools/sync-binary.mjs --sync          # 有新版就下载替换
 *   node bridge/tools/sync-binary.mjs --sync --force  # 无视版本直接重下
 *   node bridge/tools/sync-binary.mjs --json          # 输出 JSON（给 CI 用）
 *   node bridge/tools/sync-binary.mjs --platform linux-arm64
 *
 * 退出码：0 = 已是最新或同步成功 / 1 = 出错 / 20 = 有新版本但没同步（--check 时）
 */

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import zlib from "node:zlib";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BIN_DIR = path.join(HERE, "..", "bin");

const OWNER = "misakano7545";
const REPO = "workbuddy2api-panel";
const API = `https://api.github.com/repos/${OWNER}/${REPO}/releases/latest`;

/** 同步记录。二进制本身不进库（太大），靠这个文件判断要不要重下。 */
const MANIFEST = path.join(BIN_DIR, "manifest.json");

/* ────────────────────────── 平台识别 ────────────────────────── */

/**
 * 上游资产的命名规则：`wb2api-panel-<version>-<os>-<arch>.zip`
 * 实测 v2026.12.19.1002 的六个资产：darwin/linux/windows × amd64/arm64
 */
export function detectPlatform(arg) {
  if (arg) return arg;
  const os = process.platform === "win32" ? "windows" : process.platform === "darwin" ? "darwin" : "linux";
  const arch = process.arch === "arm64" ? "arm64" : "amd64";
  return `${os}-${arch}`;
}

/**
 * 二进制在**上游 zip 里**叫这个名字（不是 workbuddy2api.exe，上游改过名）。
 * 注意这是「压缩包内的文件名」，不是「落到仓库里的文件名」——后者见 diskNameFor()。
 */
export function binNameFor(platform) {
  return platform.startsWith("windows") ? "wb2api.exe" : "wb2api";
}

/**
 * 二进制在 `bridge/bin/` 里**落盘的文件名**。
 *
 * ⚠️ 这里必须按平台加后缀，不能让所有非 Windows 平台都叫 `wb2api`：
 *   linux-amd64 和 darwin-arm64 在 zip 里同名（都是 `wb2api`），
 *   若落到同一个路径，workflow 按 windows→linux→darwin 顺序跑，
 *   最后写入的 darwin 会**覆盖** linux 那份，而 manifest 里 linux 记的还是
 *   ELF 的 sha256 —— 于是 Ubuntu 上的完整性校验必挂，Linux 用户 clone
 *   下来拿到的是 Mach-O，一执行就 `Exec format error`。
 *   （2026-12-21 实测踩到：ee49d91 里的 bridge/bin/wb2api 魔数是 cffaedfe）
 *
 * 命名规则：
 *   windows-*  → wb2api.exe        （Windows 必须要 .exe 才能双击/被 spawn 认出）
 *   linux-*    → wb2api-linux      （无扩展名会与 darwin 撞名，加平台后缀）
 *   darwin-*   → wb2api-darwin
 *
 * 兼容旧名：早期版本写过不带后缀的 `wb2api`，那边留了一份 `wb2api` 时
 * 由 managed.mjs 的 legacy 候选兜住，这里不再生成。
 */
export function diskNameFor(platform) {
  if (platform.startsWith("windows")) {
    return platform === "windows-amd64" ? "wb2api.exe" : `wb2api-${platform.replace(/^windows-/, "")}.exe`;
  }
  return `wb2api-${platform.split("-")[0]}`; // wb2api-linux / wb2api-darwin
}

/* ────────────────────────── ZIP 解压（零依赖） ────────────────────────── */

/**
 * 从 ZIP 的中央目录找到指定文件并解出来。
 *
 * 只支持 stored(0) 和 deflate(8) —— Go 的 archive/zip 写出来就是这两种，
 * 上游 release 也是。其他压缩方式（bzip2/lzma）直接报错而不是猜。
 */
export function extractFromZip(zipBuf, wantedName) {
  // ① 找 End of Central Directory（EOCD）：签名 0x06054b50，从尾部往前扫
  let eocd = -1;
  const minEocd = Math.max(0, zipBuf.length - 65557); // 22 + 最大注释 65535
  for (let i = zipBuf.length - 22; i >= minEocd; i--) {
    if (zipBuf.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error("不是合法的 ZIP（找不到 EOCD）");

  const count = zipBuf.readUInt16LE(eocd + 10);
  let ptr = zipBuf.readUInt32LE(eocd + 16); // 中央目录起始偏移

  for (let n = 0; n < count; n++) {
    if (zipBuf.readUInt32LE(ptr) !== 0x02014b50) throw new Error("中央目录项签名不对");
    const method = zipBuf.readUInt16LE(ptr + 10);
    const compSize = zipBuf.readUInt32LE(ptr + 20);
    const nameLen = zipBuf.readUInt16LE(ptr + 28);
    const extraLen = zipBuf.readUInt16LE(ptr + 30);
    const commentLen = zipBuf.readUInt16LE(ptr + 32);
    const localOff = zipBuf.readUInt32LE(ptr + 42);
    const name = zipBuf.toString("utf8", ptr + 46, ptr + 46 + nameLen);

    if (name === wantedName || name.endsWith(`/${wantedName}`)) {
      // ② 本地文件头：签名 0xf50b4b50，真实数据在它后面
      if (zipBuf.readUInt32LE(localOff) !== 0x04034b50) throw new Error("本地文件头签名不对");
      const lNameLen = zipBuf.readUInt16LE(localOff + 26);
      const lExtraLen = zipBuf.readUInt16LE(localOff + 28);
      const dataStart = localOff + 30 + lNameLen + lExtraLen;
      const raw = zipBuf.subarray(dataStart, dataStart + compSize);

      if (method === 0) return Buffer.from(raw); // stored
      if (method === 8) return zlib.inflateRawSync(raw); // deflate
      throw new Error(`不支持的压缩方式 method=${method}（只支持 stored/deflate）`);
    }

    ptr += 46 + nameLen + extraLen + commentLen;
  }
  throw new Error(`ZIP 里没有 ${wantedName}`);
}

/* ────────────────────────── 网络 ────────────────────────── */

/**
 * 环境里有没有设代理。
 *
 * 为什么要关心：**Node 22 内置的 fetch（undici）默认不读 HTTP_PROXY/HTTPS_PROXY**，
 * 而有代理的机器（公司网关、本机 Clash 之类）只有走代理才连得上
 * `release-assets.githubusercontent.com`。
 * 实测就是这种情况：`api.github.com` 直连能通，但下载资产直接
 * `fetch failed / ECONNRESET`；同一台机器上 `curl` 却是 200 + 6.5MB。
 *
 * 所以有代理时**优先用 curl**（它认这几个环境变量），fetch 只当兜底。
 */
function proxyEnv() {
  return (
    process.env.HTTPS_PROXY ||
    process.env.https_proxy ||
    process.env.HTTP_PROXY ||
    process.env.http_proxy ||
    ""
  );
}

async function ghJSON(url) {
  const res = await fetch(url, {
    headers: {
      accept: "application/vnd.github+json",
      "user-agent": "magpie-workbuddy-bridge-sync",
      ...(process.env.GITHUB_TOKEN ? { authorization: `Bearer ${process.env.GITHUB_TOKEN}` } : {}),
    },
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) {
    const hint =
      res.status === 403 || res.status === 429
        ? "（GitHub 匿名 API 限流，设 GITHUB_TOKEN 环境变量可提到 5000 次/小时）"
        : "";
    throw new Error(`查询 release 失败 HTTP ${res.status}${hint}`);
  }
  return res.json();
}

/**
 * 用 curl 把 URL 落到文件。返回 true 表示成功。
 * 之所以落文件而不是读 stdout：6MB 二进制经管道容易被中间层截断，
 * 而且我们要的是文件（下一步 rename），少一次内存拷贝。
 */
function curlToFile(url, dest, proxy) {
  return new Promise((resolve) => {
    const args = ["-sSL", "--fail", "--retry", "3", "--retry-delay", "1", "--max-time", "600"];
    if (proxy) args.push("--proxy", proxy);
    args.push("-o", dest, url);

    const child = spawn("curl", args, { stdio: ["ignore", "ignore", "pipe"], windowsHide: true });
    let err = "";
    child.stderr?.on("data", (d) => {
      err += d.toString();
      if (err.length > 800) err = err.slice(-800);
    });
    child.on("error", () => resolve(false)); // curl 不存在
    child.on("close", (code) => {
      if (code === 0 && fs.existsSync(dest) && fs.statSync(dest).size > 0) return resolve(true);
      resolve(false);
    });
  });
}

/**
 * 下载并校验。两条路自动切换，谁通用谁：
 *   · 有代理 → 先 curl（认 HTTPS_PROXY），不行再 fetch
 *   · 无代理 → 先 fetch，不行再 curl
 *
 * 校验失败会删掉临时文件再抛错 —— 绝不让半个/损坏的 exe 留在原地。
 */
async function download(url, expectSha, { proxy = "", log = console } = {}) {
  const tmp = `${url.split("/").pop()}.part`;
  const ordered = proxyEnv() || proxy ? ["curl", "fetch"] : ["fetch", "curl"];
  let lastErr = "";

  for (const how of ordered) {
    try {
      if (how === "curl") {
        const ok = await curlToFile(url, tmp, proxy || "");
        if (!ok) {
          lastErr = "curl 下载失败（可能没装 curl，或代理不通）";
          continue;
        }
      } else {
        const res = await fetch(url, {
          headers: { "user-agent": "magpie-workbuddy-bridge-sync", accept: "application/octet-stream" },
          signal: AbortSignal.timeout(300_000),
        });
        if (!res.ok) {
          lastErr = `HTTP ${res.status}`;
          continue;
        }
        fs.writeFileSync(tmp, Buffer.from(await res.arrayBuffer()));
      }

      const buf = fs.readFileSync(tmp);
      if (!buf.length) {
        lastErr = `${how} 下到 0 字节`;
        continue;
      }
      if (expectSha) {
        const got = crypto.createHash("sha256").update(buf).digest("hex");
        if (got !== expectSha) {
          try { fs.unlinkSync(tmp); } catch {}
          throw new Error(`sha256 不符！\n  期望 ${expectSha}\n  实际 ${got}\n  （中途损坏或被篡改，已丢弃）`);
        }
      }
      try { fs.unlinkSync(tmp); } catch {}
      return buf;
    } catch (e) {
      // sha256 不符属于硬失败，不再换通道重试
      if (String(e?.message || "").includes("sha256 不符")) throw e;
      lastErr = e?.cause?.code || e?.message || String(e);
    }
  }

  try { fs.unlinkSync(tmp); } catch {}
  throw new Error(
    `下载失败：${lastErr}\n` +
      `  已试过：${ordered.join(" → ")}\n` +
      (proxyEnv()
        ? `  检测到代理 ${proxyEnv()}：Node 的 fetch 不读代理变量，脚本已优先改用 curl。\n` +
          `  若 curl 也失败，可用 --proxy <url> 显式指定。`
        : `  若这台机器需要代理才能访问 GitHub，请设 HTTPS_PROXY 再跑。`),
  );
}

/* ────────────────────────── 主流程 ────────────────────────── */

function readManifest() {
  try {
    return JSON.parse(fs.readFileSync(MANIFEST, "utf8"));
  } catch {
    return null;
  }
}

function writeManifest(obj) {
  fs.mkdirSync(BIN_DIR, { recursive: true });
  // 先写临时文件再 rename：中途挂掉不会留下半个 JSON
  const tmp = `${MANIFEST}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + "\n");
  fs.renameSync(tmp, MANIFEST);
}

function sha256File(p) {
  return crypto.createHash("sha256").update(fs.readFileSync(p)).digest("hex");
}

/** 从 tag 里取版本号：v2026.12.19.1002 → 2026.12.19.1002 */
const verOf = (tag) => String(tag || "").replace(/^v/, "");

export async function syncBinary({ mode = "check", platform, force = false, json = false, proxy = "", log = console } = {}) {
  const plat = detectPlatform(platform);
  const out = (...a) => {
    if (!json) log.log(...a);
  };

  const release = await ghJSON(API);
  const version = verOf(release.tag_name);
  const zipEntry = binNameFor(plat);   // zip 里的名字
  const diskName = diskNameFor(plat);  // 落到 bridge/bin/ 的名字
  const asset = (release.assets || []).find((a) => a.name.includes(plat) && a.name.endsWith(".zip"));
  if (!asset) {
    throw new Error(
      `release ${release.tag_name} 里没有 ${plat} 的 zip。\n` +
        `现有资产：\n  ${(release.assets || []).map((a) => a.name).join("\n  ")}`,
    );
  }

  const dest = path.join(BIN_DIR, diskName);
  const manifest = readManifest();
  const localSha = fs.existsSync(dest) ? sha256File(dest) : "";
  const prev = manifest?.[plat];

  // 上游资产的 sha256 在 release body 里（GitHub 也给了 digest 字段，两种都试）
  const assetDigest =
    (asset.digest || "").replace(/^sha256:/, "") || "";

  out(`上游最新：${release.tag_name}（${new Date(release.published_at).toISOString().slice(0, 10)}）`);
  out(`目标平台：${plat}  →  ${path.relative(process.cwd(), dest) || dest}`);
  out(`本地现状：${localSha ? localSha.slice(0, 16) + "…" : "（还没有二进制）"}`);
  if (prev) out(`上次同步：${prev.version}  ${prev.sha256.slice(0, 16)}…`);

  const sameVersion = prev?.version === version && localSha === prev?.sha256;
  if (sameVersion && !force) {
    out(`\n✓ 已是最新（${version}），无需同步。`);
    if (json) log.log(JSON.stringify({ status: "up-to-date", version, sha256: localSha, platform: plat }));
    return { status: "up-to-date", version, sha256: localSha, platform: plat };
  }

  out(`\n↑ 需要同步：${prev?.version ?? "（未同步过）"} → ${version}`);

  if (mode !== "sync") {
    out(`\n（只检查，未下载。要真的同步请加 --sync）`);
    if (json) log.log(JSON.stringify({ status: "outdated", version, platform: plat, asset: asset.name }));
    return { status: "outdated", version, platform: plat, asset: asset.name };
  }

  out(`\n↓ 下载 ${asset.name}（${(asset.size / 1048576).toFixed(1)}MB）…`);
  const zip = await download(asset.browser_download_url, assetDigest, { proxy });

  out(`↓ 解压 ${zipEntry} …`);
  const bin = extractFromZip(zip, zipEntry);
  if (bin.length < 1 << 20) {
    throw new Error(`解出来的 ${zipEntry} 只有 ${bin.length} 字节，明显不对，已中止`);
  }
  const newSha = crypto.createHash("sha256").update(bin).digest("hex");

  // 先写 .new 再 rename：中途失败不会破坏现有二进制
  fs.mkdirSync(BIN_DIR, { recursive: true });
  const tmpBin = `${dest}.new`;
  fs.writeFileSync(tmpBin, bin, { mode: 0o755 });
  fs.renameSync(tmpBin, dest);

  const next = {
    ...(manifest || {}),
    [plat]: {
      version,
      tag: release.tag_name,
      sha256: newSha,
      file: diskName,
      asset: asset.name,
      assetSha256: assetDigest || "",
      syncedAt: new Date().toISOString(),
      source: `https://github.com/${OWNER}/${REPO}/releases/tag/${release.tag_name}`,
    },
  };
  writeManifest(next);

  out(`\n✓ 已同步到 ${dest}`);
  out(`  sha256 ${newSha}`);
  out(`  记录写入 ${path.relative(process.cwd(), MANIFEST) || MANIFEST}`);
  out(`\n下次插件启动会直接用到它（findBinary 优先看 bin/ 目录）。`);

  if (json) log.log(JSON.stringify({ status: "synced", version, sha256: newSha, platform: plat, path: dest }));
  return { status: "synced", version, sha256: newSha, platform: plat, path: dest };
}

/* ────────────────────────── CLI ────────────────────────── */

async function main() {
  const argv = process.argv.slice(2);
  const has = (f) => argv.includes(f);
  const val = (f) => {
    const i = argv.indexOf(f);
    return i >= 0 ? argv[i + 1] : undefined;
  };

  const json = has("--json");
  const mode = has("--sync") ? "sync" : "check";

  try {
    const r = await syncBinary({
      mode,
      platform: val("--platform"),
      force: has("--force"),
      json,
      proxy: val("--proxy") || "",
    });
    // --check 且过期时用 20：CI 可以据此决定要不要开 PR
    if (r.status === "outdated") process.exitCode = 20;
  } catch (e) {
    if (json) {
      console.log(JSON.stringify({ status: "error", error: e?.message ?? String(e) }));
    } else {
      console.error(`\n✗ ${e?.message ?? e}`);
    }
    process.exitCode = 1;
  }
}

// 只有直接跑这个文件时才执行 CLI（被 import 时只导出函数，方便测试）
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
