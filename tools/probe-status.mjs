#!/usr/bin/env node
/**
 * probe-status.mjs —— 验证 workbuddy2api /status 是否能作为 Magpie 的积分数据源
 *
 * 用途：在写插件之前，先用真实响应确认字段路径。
 * 用法：
 *   node tools/probe-status.mjs http://127.0.0.1:7863 <api_key>
 *   node tools/probe-status.mjs http://127.0.0.1:7863 <api_key> --raw   # 打完整响应
 *
 * 输出直接是 Magpie auth.usage 需要的 windows[]，方便对照。
 */

const [, , baseArg, keyArg, ...flags] = process.argv;
const RAW = flags.includes("--raw");

if (!baseArg || !keyArg) {
  console.error("用法: node tools/probe-status.mjs <base_url> <api_key> [--raw]");
  process.exit(64);
}

const base = baseArg.replace(/\/+$/, "");

async function get(path) {
  const res = await fetch(`${base}${path}`, {
    headers: { authorization: `Bearer ${keyArg}` },
    signal: AbortSignal.timeout(15_000),
  });
  const text = await res.text();
  let json;
  try { json = JSON.parse(text); } catch { json = null; }
  return { status: res.status, json, text };
}

function fmt(n) {
  if (!Number.isFinite(n)) return "—";
  return n.toLocaleString("zh-CN");
}

const out = { probes: [] };
let ok = true;

// ---- 1. /healthz 不需要鉴权，先确认服务活着 ----
try {
  const h = await get("/healthz");
  out.probes.push({ path: "/healthz", status: h.status, body: h.json ?? h.text.slice(0, 200) });
  if (h.status !== 200) ok = false;
} catch (e) {
  console.error(`\x1b[31m服务连不上：${base}\x1b[0m`);
  console.error(`  ${e.message}`);
  console.error(`\n先启动 workbuddy2api：`);
  console.error(`  cd upstream/workbuddy2api-panel && go run ./cmd/server -config config.json`);
  process.exit(1);
}

// ---- 2. /status 拿积分汇总（核心）----
const st = await get("/status");
out.probes.push({ path: "/status", status: st.status, body: st.json ?? st.text.slice(0, 400) });

if (st.status === 401 || st.status === 403) {
  console.error(`\x1b[31m/status 鉴权失败（${st.status}）—— api_key 不对\x1b[0m`);
  process.exit(1);
}

const credits = st.json?.credits ?? {};
const accounts = Array.isArray(st.json?.accounts) ? st.json.accounts : [];

console.log("\n" + "─".repeat(64));
console.log("workbuddy2api /status 探测结果");
console.log("─".repeat(64));

console.log(`\n顶层 credits 汇总（这就是总积分）：`);
for (const k of ["available", "snapshot", "quota"]) {
  const v = credits[k];
  const note = k === "available" ? "  ← 可用额度，Magpie 该显示这个"
    : k === "snapshot" ? "  ← 含禁用号快照，仅诊断用" : "  ← 总额度";
  console.log(`  credits.${k.padEnd(10)} ${String(fmt(v)).padStart(14)}${note}`);
}

const byRealm = credits.by_realm ?? {};
if (Object.keys(byRealm).length) {
  console.log(`\n按域拆分（cn / global 积分不同源，不能相加）：`);
  for (const [realm, agg] of Object.entries(byRealm)) {
    console.log(`  ${realm.padEnd(7)} available=${fmt(agg.available)}  quota=${fmt(agg.quota)}  snapshot=${fmt(agg.snapshot)}`);
  }
}

if (accounts.length) {
  console.log(`\n账号明细（${accounts.length} 个）—— Magpie 可以一账号一个窗口：`);
  const rows = accounts
    .map((a) => ({
      uid: String(a.uid ?? "").slice(0, 10),
      nick: String(a.nickname ?? "").slice(0, 14),
      credits: a.credits,
      total: a.credits_total,
      realm: a.realm ?? "cn",
      state: a.disabled ? "禁用" : a.cooling ? "冷却" : a.reserve_blocked ? "保留" : "正常",
    }))
    .sort((x, y) => (y.credits ?? 0) - (x.credits ?? 0));
  for (const r of rows) {
    const pct = r.total > 0 ? ` (${((r.credits / r.total) * 100).toFixed(0)}%)` : "";
    console.log(`  ${r.state.padEnd(4)} ${r.uid.padEnd(11)} ${r.nick.padEnd(15)} ${String(fmt(r.credits)).padStart(10)} / ${String(fmt(r.total)).padStart(10)}${pct}  ${r.realm}`);
  }

  // 交叉校验：accounts 求和是否等于顶层 available
  const sum = accounts.reduce((s, a) => s + (Number(a.credits) || 0), 0);
  const avail = Number(credits.available) || 0;
  const diff = sum - avail;
  console.log(`\n交叉校验：Σaccounts.credits = ${fmt(sum)}  vs  credits.available = ${fmt(avail)}  →  ${diff === 0 ? "✅ 一致" : `⚠️ 差 ${fmt(diff)}`}`);
  if (diff !== 0) {
    console.log("  （不一致通常是 credits_total=0 的旧账号，或 realm 过滤，不影响用顶层值）");
  }
} else {
  console.log(`\n\x1b[33m没有账号在池中。\x1b[0m先往 auths/ 放账号，或：`);
  console.log(`  cd upstream/workbuddy2api-panel && go run ./cmd/login`);
}

// ---- 3. /v1/models 确认模型可接入 ----
const md = await get("/v1/models");
const models = Array.isArray(md.json?.data) ? md.json.data : [];
out.probes.push({ path: "/v1/models", status: md.status, count: models.length });
console.log(`\n模型目录：${md.status === 200 ? `${models.length} 个` : `\x1b[31mHTTP ${md.status}\x1b[0m`}`);
if (models.length) {
  console.log(`  ${models.slice(0, 8).map((m) => m.id).join(", ")}${models.length > 8 ? ` … 共 ${models.length} 个` : ""}`);
  const first = models[0];
  console.log(`\n首个模型的字段（Magpie 映射用）：`);
  for (const [k, v] of Object.entries(first)) {
    const s = typeof v === "object" ? JSON.stringify(v) : String(v);
    console.log(`  ${k.padEnd(22)} ${s.slice(0, 70)}`);
  }
}

// ---- 4. 生成 Magpie auth.usage 的窗口草稿 ----
console.log("\n" + "─".repeat(64));
console.log("对应的 Magpie auth.usage windows[] 草稿");
console.log("─".repeat(64));
const draft = [
  {
    name: "总积分",
    used: Math.max(0, (Number(credits.quota) || 0) - (Number(credits.available) || 0)),
    limit: Number(credits.quota) || 0,
    unit: "credits",
    group: true,
  },
  {
    name: "全部账号可用",
    amount: Number(credits.available) || 0,
    ...(Number(credits.quota) ? { limit: Number(credits.quota) } : {}),
    unit: "credits",
    aside: true,
  },
];
console.log(JSON.stringify(draft, null, 2).replace(/\n/g, "\n  "));
console.log(`\n注意（实测过的坑）：`);
console.log(`  · used+limit 同时给 → Magpie 自动算百分比，remaining 是百分比不是绝对值`);
console.log(`  · 只想显示绝对值就只给 amount/balance，不要给 limit`);
console.log(`  · aside:true 的窗口只展示、不参与路由`);

if (RAW) {
  console.log("\n" + "─".repeat(64));
  console.log("完整原始响应");
  console.log("─".repeat(64));
  console.log(JSON.stringify(out, null, 2));
}

process.exit(ok && st.status === 200 ? 0 : 1);
