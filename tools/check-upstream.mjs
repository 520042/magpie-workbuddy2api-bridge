#!/usr/bin/env node
/**
 * check-upstream.mjs —— 上游契约漂移检测
 *
 * 你的要求："不影响原项目，原项目升级时能同步更新插件。"
 * 这个脚本就是那句话的可执行版本：
 *   - 插件代码一行都不碰上游仓库（不 fork / 不 vendor / 不打 patch）
 *   - 只在 upstream.lock.json 里记下"我依赖了上游的哪些事实"（文件 + blob SHA）
 *   - 上游一变，这个脚本立刻告诉你：哪个契约变了 → 该改插件的哪个文件
 *
 * 用法：
 *   node tools/check-upstream.mjs            # 检查并报告（默认）
 *   node tools/check-upstream.mjs --json     # 机器可读
 *   node tools/check-upstream.mjs --bump     # 复核通过后把新 SHA 写回 lock
 *   node tools/check-upstream.mjs --quiet    # 只在有漂移时输出（给 CI / 定时任务）
 *
 * 退出码：0 = 无漂移（或 --bump 已成功推进基线）；1 = 有漂移 / --bump 被拒绝；2 = 网络/仓库不可达
 *   --bump 模式下语义不同：它的职责是"把基线推进到远端"，推进成功就该返回 0，
 *   否则调用方用 `if node check-upstream.mjs --bump; then` 会永远走 else 分支 ——
 *   明明 bump 成功了却当成失败，PR 永远开不出来。（这是注入假漂移实测踩到的坑。）
 *
 * 原理：用 git ls-remote 取远端 HEAD（不 clone、不落盘），
 * 对比 lock 里记的 head；head 没变则跳过逐文件校验。
 * head 变了再对每个契约文件取远端 blob SHA 比对。
 */

import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "..");
const LOCK_PATH = resolve(ROOT, "upstream.lock.json");
const CACHE_DIR = resolve(ROOT, ".cache", "upstream");

const args = new Set(process.argv.slice(2));
const AS_JSON = args.has("--json");
const BUMP = args.has("--bump");
const QUIET = args.has("--quiet");

const C = process.stdout.isTTY && !AS_JSON
  ? { r: "\x1b[0m", b: "\x1b[1m", dim: "\x1b[2m", red: "\x1b[31m", grn: "\x1b[32m", yel: "\x1b[33m", cyn: "\x1b[36m" }
  : { r: "", b: "", dim: "", red: "", grn: "", yel: "", cyn: "" };

function git(argv, opts = {}) {
  return execFileSync("git", argv, {
    encoding: "utf8",
    timeout: opts.timeout ?? 45_000,
    stdio: ["ignore", "pipe", "pipe"],
    // 只读操作，禁止 git 碰用户全局配置做出意外行为
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_ASKPASS: "echo" },
  }).trim();
}

/** 远端 HEAD。不 clone，一次 HTTP。 */
function remoteHead(url) {
  const out = git(["ls-remote", url, "HEAD"]);
  const first = out.split("\n")[0] ?? "";
  return first.split(/\s+/)[0] || null;
}

/**
 * 远端某路径的 blob SHA。
 * 用 `git ls-remote` 拿不到树，必须有一个本地对象库。
 * 这里用 --filter=blob:none 的裸浅克隆：只取树和提交，不取文件内容，几十 KB。
 * 缓存到 .cache/ 下，同一次运行只克隆一次。
 */
function makeRepoProbe(url, cacheDir) {
  let commit = null; // 本次探测锚定的提交（裸 SHA，不依赖任何 ref 名）

  function ensure() {
    if (commit) return commit;

    // 复用已有缓存：只 fetch 最新一个提交的对象树（--filter=blob:none 不取文件内容）
    try {
      git(["-C", cacheDir, "fetch", "--depth", "1", "--filter=blob:none", "--quiet", "origin", "HEAD"],
        { timeout: 180_000 });
      commit = git(["-C", cacheDir, "rev-parse", "FETCH_HEAD"]);
      return commit;
    } catch { /* 缓存不存在或损坏，新建 */ }

    try {
      git(["clone", "--depth", "1", "--filter=blob:none", "--no-checkout", "--quiet", url, cacheDir],
        { timeout: 240_000 });
      commit = git(["-C", cacheDir, "rev-parse", "HEAD"]);
      return commit;
    } catch (e) {
      throw new Error(`无法获取 ${url}：${String(e.message).split("\n")[0]}`);
    }
  }

  return {
    head() {
      return ensure();
    },
    /** @returns {{blob:string|null, mode:string|null}} */
    file(path) {
      const sha = ensure();
      const out = git(["-C", cacheDir, "ls-tree", sha, "--", path]);
      if (!out) return { blob: null, mode: null };
      const [meta] = out.split("\t");
      const parts = meta.trim().split(/\s+/);
      const [mode, type, blob] = parts;
      if (type !== "blob") return { blob: null, mode };
      return { blob, mode };
    },
  };
}

function main() {
  let lock;
  try {
    lock = JSON.parse(readFileSync(LOCK_PATH, "utf8"));
  } catch (e) {
    console.error(`${C.red}读不到 ${LOCK_PATH}: ${e.message}${C.r}`);
    process.exit(2);
  }

  const probes = {};
  for (const [key, src] of Object.entries(lock.sources)) {
    probes[key] = makeRepoProbe(src.url, resolve(CACHE_DIR, key));
  }

  const result = { checkedAt: new Date().toISOString(), sources: {}, contracts: [], drift: [] };
  let networkError = null;

  // 1) 每个 source 的 HEAD
  for (const [key, src] of Object.entries(lock.sources)) {
    let head = null;
    try {
      head = probes[key].head();
    } catch (e) {
      networkError = `${key}: ${String(e.message).split("\n")[0]}`;
      result.sources[key] = { repo: src.repo, head: null, locked: src.head, error: networkError };
      continue;
    }
    result.sources[key] = {
      repo: src.repo,
      head,
      locked: src.head,
      moved: head !== src.head,
      behind: head === src.head ? 0 : "unknown",
    };
  }

  // 2) 逐契约比对 blob
  for (const c of lock.contracts) {
    const p = probes[c.source];
    let actual = null;
    let err = null;
    if (p && !result.sources[c.source].error) {
      try {
        actual = p.file(c.path).blob;
      } catch (e) {
        err = String(e.message).split("\n")[0];
      }
    }
    const state =
      err ? "error"
        : actual === null ? "missing"
        : actual === c.blob ? "same"
        : "changed";

    const row = {
      id: c.id,
      source: c.source,
      path: c.path,
      locked: c.blob,
      actual,
      state,
      adapter: c.adapter,
      impact: c.impact,
      what: c.what,
    };
    result.contracts.push(row);
    if (state === "changed" || state === "missing" || state === "error") {
      result.drift.push(row);
    }
  }

  // 3) 输出
  if (AS_JSON) {
    console.log(JSON.stringify(result, null, 2));
  } else if (!QUIET || result.drift.length) {
    printReport(result, lock);
  }

  // 4) bump
  if (BUMP) {
    if (networkError) {
      console.error(`${C.red}网络不可达，拒绝 bump（否则会把 null 写进 lock）${C.r}`);
      process.exit(2);
    }
    if (result.drift.some((d) => d.state === "error" || d.state === "missing")) {
      // 关键：文件消失/读取失败时绝不能 bump。
      // 否则会把 null（或旧路径）固化进基线，漂移从此再也检测不出来 —— 静默失效，比报错危险得多。
      const bad = result.drift.filter((d) => d.state === "error" || d.state === "missing");
      console.error(`${C.red}拒绝 bump：${bad.length} 个契约读不到或已消失${C.r}`);
      for (const d of bad) {
        console.error(`  · ${d.id}  →  ${d.source}/${d.path}`);
      }
      console.error(`${C.yel}这通常意味着上游把文件改名/移动了。先人工确认真实新路径，改 upstream.lock.json 的 path 字段，再 bump。${C.r}`);
      console.error(`${C.dim}（若确认该契约已被上游废弃，手工从 contracts 里删掉这条，而不是留一个 null。）${C.r}`);
      process.exit(1);
    }
    const changed = result.drift.filter((d) => d.state === "changed");
    if (!changed.length) {
      console.log(`${C.grn}无需 bump：所有契约与远端一致。${C.r}`);
      process.exit(0);
    }
    for (const d of changed) {
      const c = lock.contracts.find((x) => x.id === d.id);
      c.blob = d.actual;
    }
    for (const [key, s] of Object.entries(result.sources)) {
      if (s.head && s.head !== lock.sources[key].head) {
        lock.sources[key].head = s.head;
        lock.sources[key].headAt = result.checkedAt;
      }
    }
    lock.lockedAt = result.checkedAt;
    writeFileSync(LOCK_PATH, JSON.stringify(lock, null, 2) + "\n");
    console.log(`${C.grn}已把 ${changed.length} 个契约的新 SHA 写回 upstream.lock.json${C.r}`);
    console.log(`${C.yel}别忘了复核这些适配器：${C.r}`);
    for (const d of changed) console.log(`  · ${d.adapter}  ← ${d.source}/${d.path}`);
  }

  // 退出码语义：
  //   --bump 成功推进基线（或无漂移）→ 0。此时"漂移"已被消化，不是错误。
  //   --bump 被拒绝（文件消失/读不到）/ 有漂移但没 bump → 1
  //   网络不可达 → 2
  if (BUMP && !networkError) {
    const bad = result.drift.filter((d) => d.state === "error" || d.state === "missing");
    process.exit(bad.length ? 1 : 0);
  }
  process.exit(networkError && !result.drift.length ? 2 : result.drift.length ? 1 : 0);
}

function printReport(result, lock) {
  const line = "─".repeat(66);
  console.log(`\n${C.b}上游契约漂移检测${C.r}  ${C.dim}${result.checkedAt}${C.r}`);
  console.log(line);

  for (const [key, s] of Object.entries(result.sources)) {
    if (s.error) {
      console.log(`  ${C.red}✗${C.r} ${key.padEnd(14)} ${s.repo}`);
      console.log(`    ${C.red}读取失败：${s.error}${C.r}`);
      continue;
    }
    const tag = s.moved ? `${C.yel}HEAD 已移动${C.r}` : `${C.grn}HEAD 未变${C.r}`;
    console.log(`  ${s.moved ? C.yel + "●" + C.r : C.grn + "✓" + C.r} ${key.padEnd(14)} ${s.repo}`);
    console.log(`    ${tag}  ${C.dim}远端 ${s.head.slice(0, 12)} / 基线 ${(s.locked || "").slice(0, 12)}${C.r}`);
  }

  console.log(line);

  const byState = { changed: [], missing: [], error: [], same: [] };
  for (const c of result.contracts) byState[c.state].push(c);

  const impacted = new Set();
  if (byState.changed.length || byState.missing.length || byState.error.length) {
    console.log(`${C.b}需要跟进的契约${C.r}  ${C.dim}(变了 ${byState.changed.length} · 消失 ${byState.missing.length} · 读不到 ${byState.error.length})${C.r}\n`);
    for (const c of [...byState.changed, ...byState.missing, ...byState.error]) {
      const icon = c.state === "changed" ? `${C.yel}◆${C.r}`
        : c.state === "missing" ? `${C.red}✗${C.r}` : `${C.red}?${C.r}`;
      const label = c.state === "changed" ? "已变更"
        : c.state === "missing" ? "文件已消失" : "读取失败";
      console.log(`  ${icon} ${C.b}${c.id}${C.r}  ${C.dim}${label}${C.r}`);
      console.log(`     ${c.what}`);
      console.log(`     ${C.dim}上游${C.r} ${c.source}/${c.path}`);
      console.log(`     ${C.cyan ? "" : ""}${C.cyn}改这里${C.r} ${c.adapter}`);
      console.log(`     ${C.dim}影响：${c.impact}${C.r}`);
      if (c.locked && c.actual) {
        console.log(`     ${C.dim}blob ${c.locked.slice(0, 12)} → ${c.actual.slice(0, 12)}${C.r}`);
      }
      impacted.add(c.adapter);
      console.log("");
    }
  }

  if (impacted.size) {
    console.log(line);
    console.log(`${C.b}受影响的适配器（去重）${C.r}`);
    for (const a of impacted) console.log(`  · ${a}`);
    console.log("");
    console.log(`${C.dim}复核完成后：node tools/check-upstream.mjs --bump${C.r}`);
  } else {
    console.log(`${C.grn}全部 ${result.contracts.length} 个契约与基线一致，插件不需要改。${C.r}`);
  }

  console.log(line);
  console.log(`${C.dim}契约清单来源：upstream.lock.json · 本脚本不修改任何上游仓库${C.r}\n`);
}

main();
