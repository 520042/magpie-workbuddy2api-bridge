#!/usr/bin/env node
/**
 * test-hooks.mjs —— 直接调插件钩子做验证（不经过 Magpie UI）
 *
 * 为什么需要：Magpie 的 action / checkin 只能在 GUI 里点，命令行没有入口。
 * 这个脚本用假 getAuth 直接调用钩子，验证返回值形状对不对。
 *
 * 两种跑法：
 *   node tools/test-hooks.mjs                    # 自带假网关（tools/fake-gateway.mjs），端到端
 *   node tools/test-hooks.mjs http://127.0.0.1:7863 sk-xxx   # 连真实网关
 *
 * 自带模式会临时起一个假网关（对齐真实接口形状），测完关掉 ——
 * 这样不需要用户先把真网关跑起来、也不需要真的 WorkBuddy 账号。
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");

const [, , baseArg, keyArg] = process.argv;
const EXTERNAL = !!baseArg;

const C = process.stdout.isTTY
  ? { r: "\x1b[0m", b: "\x1b[1m", dim: "\x1b[2m", red: "\x1b[31m", grn: "\x1b[32m", yel: "\x1b[33m" }
  : { r: "", b: "", dim: "", red: "", grn: "", yel: "" };

let pass = 0;
let fail = 0;
function check(name, cond, detail = "") {
  if (cond) {
    pass++;
    console.log(`  ${C.grn}✓${C.r} ${name}`);
  } else {
    fail++;
    console.log(`  ${C.red}✗${C.r} ${name}${detail ? `  ${C.dim}${detail}${C.r}` : ""}`);
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 起一个假网关，返回 { base, key, stop } */
async function startFake() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wb-hooks-"));
  const key = "sk-test-" + Math.random().toString(36).slice(2, 10);
  const port = 17864 + Math.floor(Math.random() * 500);
  const cfg = path.join(dir, "config.json");
  fs.writeFileSync(
    cfg,
    JSON.stringify({ listen: `127.0.0.1:${port}`, api_key: key, state_file: path.join(dir, "state.json") }, null, 2),
  );
  const child = spawn(process.execPath, [path.join(ROOT, "tools", "fake-gateway.mjs"), "-config", cfg], {
    stdio: "ignore",
    windowsHide: true,
  });
  const base = `http://127.0.0.1:${port}`;
  // 等就绪：直接打 /healthz
  let up = false;
  for (let i = 0; i < 60; i++) {
    try {
      const r = await fetch(`${base}/healthz`, { signal: AbortSignal.timeout(500) });
      const j = await r.json();
      if (j?.service === "workbuddy2api") {
        up = true;
        break;
      }
    } catch {
      /* 还没起 */
    }
    await sleep(120);
  }
  if (!up) {
    child.kill();
    throw new Error(`假网关没起来（${base}）`);
  }
  return {
    base,
    key,
    async stop() {
      try {
        child.kill();
      } catch {
        /* ignore */
      }
      await sleep(200);
    },
  };
}

/** 模拟 Magpie 传给钩子的 config 对象 */
function fakeConfig() {
  return { provider: {} };
}

async function main() {
  let base = baseArg ? baseArg.replace(/\/+$/, "") : "";
  let key = keyArg || "";
  let fake = null;

  if (!EXTERNAL) {
    fake = await startFake();
    base = fake.base;
    key = fake.key;
  }

  const pluginPath = new URL("../index.mjs", import.meta.url).href;
  const mod = await import(pluginPath);
  const factory = mod.default ?? mod.Plugin;
  if (typeof factory !== "function") {
    console.error(`${C.red}插件没有默认导出一个函数${C.r}`);
    if (fake) await fake.stop();
    process.exit(1);
  }

  // 模拟「手动指定网关」的登录凭据：地址 + 密钥空格分隔。
  // 这条路径刻意**不触发托管启动** —— 用户可能就是连另一台机器。
  const auth = { type: "api", key: `${base} ${key}` };
  const getAuth = async () => auth;

  // dataDir 指到临时目录：测试不该碰用户真实的插件数据目录
  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), "wb-hooks-data-"));
  const hooks = await factory({ directory: tmpData }, { dataDir: tmpData });

  console.log(`\n${C.b}插件钩子验证${C.r}  ${C.dim}→ ${base}${EXTERNAL ? "（外部）" : "（自带假网关）"}${C.r}`);
  console.log("─".repeat(64));

  try {
    // ── config ──
    {
      const cfg = fakeConfig();
      await hooks.config(cfg);
      const p = cfg.provider?.wbbridge;
      check("config 声明了 wbbridge provider", !!p, p ? "" : "provider 未创建");
      check("api 指向网关 /v1", String(p?.api || "").endsWith("/v1"), p?.api);
      check("带 openai-compatible SDK", p?.npm === "@ai-sdk/openai-compatible", p?.npm);
      check("有 keysUrl（卡片上的快捷入口）", /^http:\/\/|^https:\/\//.test(String(p?.keysUrl || "")), p?.keysUrl);
    }

    // ── loader ──
    {
      const r = await hooks.auth.loader(getAuth);
      check("loader 返回 baseURL", String(r?.baseURL || "").endsWith("/v1"), r?.baseURL);
      check("loader 带 apiKey", typeof r?.apiKey === "string" && r.apiKey.length > 0, r?.apiKey ? "已设置" : "缺失");
      check("loader 不覆盖 fetch（直通）", r?.fetch === undefined, r?.fetch ? "覆盖了 fetch" : "");
      check("loader 用的 apiKey 就是网关的 key", r?.apiKey === key, "手动模式应原样透传用户填的 key");
    }

    // ── usage ──
    {
      const u = await hooks.auth.usage(getAuth);
      const w = u?.windows ?? [];
      check("usage 返回窗口", w.length > 0, `共 ${w.length} 个`);
      check("usage 无 error", !u?.error, u?.error);

      const total = w.find((x) => x.name === "总积分");
      check("有「总积分」窗口", !!total);
      check("总积分带 amount（绝对值）", Number.isFinite(total?.amount), `amount=${total?.amount}`);
      check("总积分带 limit（分母）", Number.isFinite(total?.limit), `limit=${total?.limit}`);
      // Magpie 口径：amount 是已用，剩余 = limit - amount
      check("总积分读数正确（假网关固定可用 5420 / 总量 7000）",
        total?.amount === 7000 - 5420 && total?.limit === 7000 && Math.abs(total.limit - total.amount - 5420) < 1e-6,
        `amount=${total?.amount} limit=${total?.limit}`);

      const aside = w.filter((x) => x.aside);
      check("有 aside 窗口（只展示不路由）", aside.length > 0, `${aside.length} 个`);

      // balance 语义的两个回归：
      //  · 绝对值窗口用 balance 而非 amount —— 否则 CLI 会渲染成「0%」，读起来像"用光了"
      //  · 只有真正有分母的窗口才该给 limit
      const avail = w.find((x) => x.name === "可用额度");
      check("可用额度用 balance（不是 amount）", typeof avail?.balance === "number" && avail.amount === undefined,
        `balance=${avail?.balance} amount=${avail?.amount}`);
      const noLimit = w.filter((x) => x.name === "可用额度" || x.name === "账号" || x.name === "含禁用号快照");
      check("绝对值窗口都不带 limit（避免渲染成百分比）", noLimit.every((x) => x.limit === undefined),
        noLimit.filter((x) => x.limit !== undefined).map((x) => x.name).join(","));

      const realm = w.filter((x) => x.name === "国内域" || x.name === "国际域");
      check("按域拆分窗口存在", realm.length > 0, realm.map((x) => x.name).join(","));

      const acc = w.find((x) => x.name === "账号");
      check("有账号窗口", !!acc, acc?.display);
      check("账号窗口显示正常/冷却/停用", /共 4/.test(String(acc?.display || "")), acc?.display);

      // 关键回归：不能出现「有分母无分子」的窗口
      const bad = w.find((x) => x.limit !== undefined && x.amount === undefined && x.used === undefined);
      check("不存在「有分母无分子」的窗口", !bad, bad ? bad.name : "");

      check("plan 里带账号数", /账号/.test(String(u?.plan || "")), u?.plan);
      check("actions 里有 console", (u?.actions ?? []).some((a) => a.id === "console"));
    }

    // ── action: console（保留原项目入口）──
    {
      const r = await hooks.auth.action(getAuth, "console");
      check("action(console) 返回 url", typeof r?.url === "string", r?.url);
      check("url 指向原项目 /panel/", String(r?.url || "").endsWith("/panel/"), r?.url);
    }

    // ── action: recheck / refresh ──
    {
      const r = await hooks.auth.action(getAuth, "recheck");
      check("action(recheck) 返回 message", typeof r?.message === "string", (r?.message || "").slice(0, 40));
      const r2 = await hooks.auth.action(getAuth, "refresh");
      check("action(refresh) 返回 message", typeof r2?.message === "string", (r2?.message || "").slice(0, 40));
    }

    // ── provider.models ──
    {
      const provider = { models: {} };
      const models = await hooks.provider.models(provider, { auth });
      const keys = Object.keys(models || {});
      check("models 拉到模型", keys.length === 2, `${keys.length} 个`);
      const m = models["deepseek-v4.1-flash"];
      check("模型有 id/name", !!m?.id && !!m?.name, m?.id);
      check("模型有 context/output 限制", m?.limit?.context > 0 && m?.limit?.output > 0,
        `ctx=${m?.limit?.context} out=${m?.limit?.output}`);
      check("模型 api.url 指向网关", String(m?.api?.url || "").includes("/v1"), m?.api?.url);
      check("模型带 capabilities", !!m?.capabilities);
      check("reasoning_efforts 转成 variants", Object.keys(m?.variants ?? {}).length === 3, JSON.stringify(Object.keys(m?.variants ?? {})));
      check("模型 id 不含斜杠（Magpie 会当分隔符）", !Object.keys(models).some((k) => k.includes("/")));
    }

    // ── 离线行为（不可达端口）──
    {
      const deadAuth = async () => ({ type: "api", key: "http://127.0.0.1:1 deadkey" });
      const r = await hooks.auth.usage(deadAuth);
      check("网关离线时返回 error 而非崩溃", typeof r?.error === "string", (r?.error || "").slice(0, 50));
      check("网关离线时 windows 为空", Array.isArray(r?.windows) && r.windows.length === 0);
      check("网关离线时仍给「启动网关」按钮", (r?.actions ?? []).some((a) => a.id === "start"));
      const provider = { models: { keep: { id: "keep" } } };
      const m = await hooks.provider.models(provider, { auth: await deadAuth() });
      check("网关离线时回退到已有模型列表", !!m?.keep, "回退成功");
    }

    // ── 鉴权失败：key 不对时要说清楚 ──
    {
      const wrongAuth = async () => ({ type: "api", key: `${base} wrong-key` });
      const r = await hooks.auth.usage(wrongAuth);
      check("key 错时报鉴权失败（不是静默空窗口）", /401|403|鉴权/.test(String(r?.error || "")), (r?.error || "").slice(0, 60));
    }

    // ── 「managed」标记不能被当成密钥 ──
    {
      const managedAuth = async () => ({ type: "api", key: "managed" });
      const r = await hooks.auth.usage(managedAuth);
      // 托管标记不带地址，应走托管路径；没有二进制时给出可读的失败原因
      check(
        "managed 标记不被当作密钥发出去",
        !/401|403/.test(String(r?.error || "")) ,
        (r?.error || "").slice(0, 60),
      );
    }
  } finally {
    if (fake) await fake.stop();
  }

  console.log("─".repeat(64));
  console.log(`${pass} 通过 · ${fail} 失败`);
  process.exit(fail ? 1 : 0);
}

main().catch((e) => {
  console.error(`\n${C.red}测试崩溃：${e?.stack || e}${C.r}`);
  process.exit(1);
});
