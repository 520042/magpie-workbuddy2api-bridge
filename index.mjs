/**
 * magpie-workbuddy-bridge —— 把本机 workbuddy2api 网关桥接成 Magpie 供应商
 *
 * 设计原则：**这个插件不懂 WorkBuddy 协议，一行都不懂。**
 *
 *   Magpie ──loader(baseURL)──► workbuddy2api ──► 腾讯上游
 *                │                    │
 *                │                    └── 账号池 / 改写 / SSE / 重试 / 冷却 / 签到
 *                └── auth.usage 只读 /status 拿积分
 *
 * 它只做五件事：
 *   1. config      声明一个 provider，api 指向本机网关
 *   2. loader      直通：baseURL 指向网关，请求原样转发（不改写、不重建 SSE）
 *   3. usage       读 GET /status 的 credits 字段 → 转成 Magpie 窗口
 *   4. models      读 GET /v1/models → 转成 Magpie 模型表
 *   5. 托管启动    点「启用」时按需 spawn 网关二进制（managed.mjs），退出时收掉
 *
 * 原项目（Go 程序）完全独立：它有新版本，你换二进制/重启即可，本插件不用改。
 * 只有当 workbuddy2api 的 HTTP 接口形状变了，才需要动 PROBE 段。
 */

import { getManagedRuntime, probe as probeGateway } from "./managed.mjs";

const PROVIDER = "wbbridge"; // 不能用 workbuddy/id：Magpie 对内置 provider id 有写死的默认 api，会覆盖 config

/** 「登录」成功后 Magpie 存下来的 key。它只是个凭据标记，不是网关的 api_key。 */
const MANAGED_KEY = "managed";

/**
 * 卡片图标。
 *
 * iconOf() 的白名单只收 https:// 或 data:image/，**不收本地文件路径** ——
 * 所以不能写 ./icon.svg，必须内联成 data URI。
 * 图形：一条从网关出到云的折线（桥接的意象），配品牌色。
 */
const ICON =
  "data:image/svg+xml;charset=utf-8," +
  encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" width="64" height="64">' +
      '<rect width="64" height="64" rx="14" fill="#0f172a"/>' +
      '<path d="M14 44h10m-5-8v16" stroke="#38bdf8" stroke-width="4" stroke-linecap="round" fill="none"/>' +
      '<path d="M30 36c8-2 10-8 18-12" stroke="#38bdf8" stroke-width="4" stroke-linecap="round" fill="none"/>' +
      '<circle cx="46" cy="22" r="7" fill="none" stroke="#7dd3fc" stroke-width="4"/>' +
      "</svg>",
  );


/* ────────────────────────── 配置与工具 ────────────────────────── */

const str = (v, d = "") => (typeof v === "string" && v.trim() ? v.trim() : d);
const num = (v, d = 0) => (Number.isFinite(Number(v)) ? Number(v) : d);

/** 取第一个正数，忽略对象/空值；用于模型清单里形状不一的字段。 */
function pickNum(values, fallback) {
  for (const v of values) {
    const n = Number(v);
    if (Number.isFinite(n) && n > 0) return n;
  }
  return fallback;
}

/** 去掉末尾斜杠，避免拼出 //status */
const trimBase = (u) => str(u).replace(/\/+$/, "");

function opts(options) {
  const o = options ?? {};
  return {
    // baseURL / apiKey 只作为**手动模式**的兜底：托管模式一律用 runtime 从
    // config.json 里读出来的真实值（用户可能改过 listen 或 api_key）。
    baseURL: trimBase(o.baseURL) || "http://127.0.0.1:7863",
    apiKey: str(o.apiKey) || "",
    refreshSec: Math.max(30, num(o.creditRefreshSec, 300)),
    // 托管相关
    dataDir: str(o.dataDir),
    binaryPath: str(o.binaryPath),
    autoStart: o.autoStart !== false, // 默认开：点「启用」就拉起
    port: num(o.port, 0),
    // 面板公网地址（完整 URL，走反代时填，如 https://gw.example.com/panel/）；
    // 空 = 用网关本机地址。填了之后「重新打开 / keysUrl / 控制台」都改用它。
    consoleUrl: str(o.consoleUrl).replace(/\/+$/, ""),
  };
}

/**
 * 带超时的 JSON 请求。
 * 网关在本机，但服务可能没启动 —— 不能挂死 Magpie 的 UI 线程。
 */
async function apiGET(base, key, path, ms = 8000) {
  const headers = { accept: "application/json" };
  // 网关 api_key 为空 = 不鉴权；不要发 "Bearer "（空 token）这种半截头。
  if (key) headers.authorization = `Bearer ${key}`;
  const res = await fetch(`${base}${path}`, {
    method: "GET",
    headers,
    signal: AbortSignal.timeout(ms),
  });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    /* 非 JSON（例如 502 的 HTML 错误页）—— 交给上层当错误处理 */
  }
  return { ok: res.ok, status: res.status, json, text };
}

/** 数字格式化：积分是整数，但留个口子给小数 */
function fmt(n) {
  const v = Number(n);
  if (!Number.isFinite(v)) return "—";
  return v.toLocaleString("zh-CN", { maximumFractionDigits: 2 });
}

/** 把秒数转成人话，用于「多久后刷新」 */
function humanSecs(s) {
  if (s < 90) return `${Math.round(s)} 秒`;
  if (s < 5400) return `${Math.round(s / 60)} 分钟`;
  if (s < 172800) return `${(s / 3600).toFixed(1)} 小时`;
  return `${(s / 86400).toFixed(1)} 天`;
}

/* ────────────────────────── 端点解析 ────────────────────────── */

/**
 * 从 auth.key 解析出 { base, key, manual }。
 *
 * Magpie 的 auth 只有一个 key 字段，但网关需要「地址 + 密钥」两个值。
 * 手动模式支持三种填法：
 *   "http://127.0.0.1:7863  sk-xxx"   → 地址 + 密钥（空白分隔）
 *   "http://127.0.0.1:7863|sk-xxx"    → 地址 + 密钥（管道分隔）
 *   "sk-xxx"                          → 只有密钥，地址用插件默认值
 *
 * manual 标记这一条 key 是不是「用户显式指定了网关位置」。
 * 托管登录写进去的 key 是字面量 "managed"，它不带地址 —— 解析时
 * 要能识别出来，否则会把它当成密钥去请求，得到 401。
 */
function resolveEndpoint(cfg, auth) {
  let base = cfg.baseURL;
  let key = cfg.apiKey;
  let manual = false;

  const raw = typeof auth?.key === "string" ? auth.key.trim() : "";
  if (raw && raw !== MANAGED_KEY) {
    const m = raw.match(/^(https?:\/\/[^\s|]+)[\s|]+(\S+)$/);
    if (m) {
      base = trimBase(m[1]);
      key = m[2].trim();
      manual = true;
    } else if (/^https?:\/\//.test(raw)) {
      base = trimBase(raw);
      manual = true; // 只有地址没密钥：仍是手动指定的位置
    } else {
      key = raw;
      manual = true; // 只有密钥：地址用默认，但密钥是用户给的
    }
  }
  // auth.baseURL 显式给了就优先（某些 Magpie 版本会带这个字段）
  if (typeof auth?.baseURL === "string" && auth.baseURL.trim()) {
    base = trimBase(auth.baseURL);
    manual = true;
  }
  return { base, key, manual };
}

/* ────────────────────────── 积分 → 窗口 ────────────────────────── */

/**
 * 把 /status 的响应转成 Magpie 的 windows[]。
 *
 * 关键口径（实测过的坑，见 README §6.4）：
 *   · **给了 limit 就会算百分比**，跟 aside 无关 —— aside 只表示「不参与路由」，
 *     不表示「不画进度」。所以任何窗口只要带了 limit，就必须同时给 amount，
 *     否则 remaining 归 0，界面上显示「0%」。
 *   · 反过来，只想展示绝对值的窗口就**不要给 limit**，那时 Magpie 只显示数字。
 *   · group:true 的那张是主卡（占路由权重），其余一律 aside。
 *
 * 所以：
 *   · 「总积分」主卡 → amount + limit（画进度条，一眼看出用了多少）
 *   · 「可用额度」→ 只给 amount，纯数字
 *   · 「分域」→ amount + limit（分域也有分母，进度条更有意义）
 *   · 「快照 / 账号数」→ 只给 amount，纯展示
 */
/**
 * 一张「已用 / 总量」的积分卡。
 *
 * Magpie 的口径（provider-plugins.md「A window that leaves out used…」）：
 *   amount = **已用**，limit = 总量，used = 百分比；剩余由 Magpie 按 limit × (1-used) 算。
 * 传成可用量会让卡片把「可用」当「已用」，显示成只剩几个百分点。
 */
function creditCard(name, avail, total, extra = {}) {
  const a = Math.max(0, num(avail));
  const t = Math.max(0, num(total));
  if (t > 0) {
    const used = Math.max(0, Math.min(t, t - a));
    return {
      name,
      used: (100 * used) / t,
      amount: used,
      limit: t,
      display: `已用 ${fmt(used)} / ${fmt(t)}`,
      unit: "credits",
      ...extra,
    };
  }
  // 没有总量（或额度为 0）时只能按钱包余额报，不让 Magpie 编造百分比。
  return { name, balance: a, display: `${fmt(a)} 可用`, balanceText: `${fmt(a)} 可用`, unit: "credits", ...extra };
}

/** 按 uid（其次昵称）在 /status.accounts 里找当前账号。 */
export function findAccount(accounts, auth) {
  if (!Array.isArray(accounts) || !accounts.length) return null;
  const uid = str(auth?.uid);
  if (uid) {
    const hit = accounts.find((a) => str(a.uid) === uid);
    if (hit) return hit;
  }
  const name = str(auth?.accountId) || str(auth?.nickname) || str(auth?.name);
  if (name) {
    const hit = accounts.find((a) => str(a.nickname) === name);
    if (hit) return hit;
  }
  return null;
}

function sumBucketsWithin(buckets, days) {
  const end = Date.now() + days * 86400000;
  let sum = 0;
  for (const b of buckets || []) {
    const t = Date.parse(b?.expires_at || b?.date || "");
    if (Number.isFinite(t) && t <= end) sum += num(b?.remain);
  }
  return sum;
}

/** 单账号窗口：主卡带 runsOutAt/runsOut，让 Magpie 的「到期优先」路由能读到。 */
function accountWindows(a) {
  const avail = num(a?.credits);
  const total = num(a?.credits_total);
  const windows = [creditCard("可用积分", avail, total, { group: true })];
  const main = windows[0];

  // 到期：runsOutAt = 最早作废时刻，runsOut = **那一刻**会损失的量。
  // 用 credits_earliest_remaining（最早那一批的余量）；credits_expiring 是一段时间内的合计，
  // 拿它当 runsOut 会把「很多天后才到期」的量也算成马上作废，路由会过度偏向这个号。
  const exp = Date.parse(String(a?.credits_earliest_expiry || ""));
  const er = a?.credits_earliest_remaining;
  const lapsing = Number.isFinite(Number(er)) ? Number(er) : num(a?.credits_expiring);
  if (Number.isFinite(exp) && lapsing > 0) {
    main.runsOutAt = new Date(exp).toISOString();
    main.runsOut = Math.min(lapsing, avail > 0 ? avail : lapsing);
  }

  const soon7 = sumBucketsWithin(a?.credits_expiry_buckets, 7);
  if (soon7 > 0) {
    windows.push({
      name: "7 天内到期",
      balance: soon7,
      unit: "credits",
      aside: true,
      display: `${fmt(soon7)} 将在 7 天内到期`,
      balanceText: `${fmt(soon7)} 将在 7 天内到期`,
    });
  }

  return windows;
}

/**
 * /status → Magpie 窗口。
 *
 * 有 auth（Magpie 按账号调用 usage）时返回该账号的窗口：
 *   · 主卡带 runsOutAt/runsOut —— 路由的「到期优先」读这两个字段；
 * 没有 auth / 找不到账号时退回全局汇总，并把全局最早到期挂到主卡。
 */
export function windowsFromStatus(status, auth) {
  const c = status?.credits ?? {};
  const accounts = Array.isArray(status?.accounts) ? status.accounts : [];

  const acc = findAccount(accounts, auth);
  if (acc) return accountWindows(acc);

  const available = num(c.available);
  const quota = num(c.quota);
  const snapshot = num(c.snapshot);

  const windows = [];

  windows.push(creditCard(quota > 0 ? "总积分" : "可用积分", available, quota, { group: true }));

  // 全局最早到期（无法区分账号时的兜底）
  let earliest = Infinity;
  let lapsing = 0;
  for (const a of accounts) {
    const t = Date.parse(String(a?.credits_earliest_expiry || ""));
    if (!Number.isFinite(t)) continue;
    const er = a?.credits_earliest_remaining;
    const l = Number.isFinite(Number(er)) ? Number(er) : num(a?.credits_expiring);
    if (t < earliest) { earliest = t; lapsing = l; }
    else if (t === earliest) lapsing += l;
  }
  if (Number.isFinite(earliest) && lapsing > 0) {
    windows[0].runsOutAt = new Date(earliest).toISOString();
    windows[0].runsOut = Math.min(lapsing, available > 0 ? available : lapsing);
  }

  windows.push({
    name: "可用额度",
    balance: available,
    unit: "credits",
    aside: true,
    display: `${fmt(available)} 可用`,
    balanceText: `${fmt(available)} 可用`,
  });

  // 全局「7 天内到期」：把各账号的 expiry buckets 汇总，卡片上直接可见。
  let soon7 = 0;
  for (const a of accounts) soon7 += sumBucketsWithin(a?.credits_expiry_buckets, 7);
  if (soon7 > 0) {
    windows.push({
      name: "7 天内到期",
      balance: soon7,
      unit: "credits",
      aside: true,
      display: `${fmt(soon7)} 将在 7 天内到期`,
      balanceText: `${fmt(soon7)} 将在 7 天内到期`,
    });
  }

  const byRealm = c.by_realm ?? {};
  for (const [realm, agg] of Object.entries(byRealm)) {
    if (!agg) continue;
    const label = realm === "cn" ? "国内域" : realm === "global" ? "国际域" : realm;
    const avail = num(agg.available);
    const q = num(agg.quota);
    // 分域只是说明，不带 amount/limit：否则 UI 会再画一条百分比条，
    // 与主卡的「已用/总量」重复且容易被读成第二个余额。
    windows.push({
      name: label,
      unit: "credits",
      aside: true,
      display: `${fmt(avail)} 可用${q > 0 ? ` / ${fmt(q)}` : ""}`,
    });
  }

  if (snapshot > available) {
    windows.push({
      name: "含禁用号快照",
      balance: snapshot,
      unit: "credits",
      aside: true,
      display: `${fmt(snapshot)} 总量 · ${fmt(snapshot - available)} 已不可用`,
      balanceText: `${fmt(snapshot)} 总量 · ${fmt(snapshot - available)} 已不可用`,
    });
  }

  return windows;
}

/** 用账号明细做一张「账号数」窗口，用于判断号池健康度 */
function accountWindow(status) {
  const accounts = Array.isArray(status?.accounts) ? status.accounts : [];
  if (!accounts.length) return null;
  const normal = accounts.filter((a) => !a.disabled && !a.cooling && !a.reserve_blocked).length;
  const cooling = accounts.filter((a) => a.cooling && !a.disabled).length;
  const disabled = accounts.filter((a) => a.disabled).length;
  const parts = [`共 ${accounts.length}`];
  if (normal) parts.push(`正常 ${normal}`);
  if (cooling) parts.push(`冷却 ${cooling}`);
  if (disabled) parts.push(`停用 ${disabled}`);
  return {
    name: "账号",
    // balance 而非 amount：账号数是"库存"，不是"用了多少份额度"
    balance: accounts.length,
    unit: "个",
    aside: true,
    display: parts.join(" · "),
    balanceText: parts.join(" · "),
  };
}

/* ────────────────────────── 模型映射 ────────────────────────── */

/**
 * /v1/models 的一条 → Magpie 的 Model。
 *
 * workbuddy2api 返回的是 OpenAI 形状（id / object / owned_by …），
 * 但它可能带 workbuddy 特有的扩展字段（context_window / max_tokens / reasoning / tool_call）。
 * 缺字段时给保守默认值，绝不猜大。
 */
export function toMagpieModel(row, base) {
  if (!row || typeof row.id !== "string" || !row.id.trim()) return null;
  const id = row.id.trim();

  // 前缀 + 冒号（cn:xxx）在 Magpie 里会被当成 model id 的一部分，安全；
  // 但斜杠会被当成分隔符，替换掉。
  const safeId = id.replace(/\//g, "-");

  // context_window 可能是对象（{default,supported}），不能直接 Number()
  const cw = row.context_window;
  const ctx = pickNum([
    row.context_length,
    row.limit?.context,
    typeof cw === "number" ? cw : cw?.default,
    row.context,
  ], 32768);
  const out = pickNum([
    row.max_output_tokens,
    row.limit?.output,
    row.max_tokens,
    row.output,
  ], 4096);

  const efforts = Array.isArray(row.reasoning_supported_efforts)
    ? row.reasoning_supported_efforts
    : Array.isArray(row.reasoning_efforts)
      ? row.reasoning_efforts
      : Array.isArray(row.reasoning?.efforts)
        ? row.reasoning.efforts
        : [];
  const variants = {};
  for (const e of efforts) {
    const key = typeof e === "string" ? e : e?.id;
    if (typeof key === "string" && key.trim()) variants[key] = { reasoningEffort: key };
  }

  const reasoning = typeof row.reasoning === "boolean" ? row.reasoning : efforts.length > 0;
  const toolcall = typeof row.tool_call === "boolean" ? row.tool_call
    : typeof row.toolcall === "boolean" ? row.toolcall : true;

  return {
    id: safeId,
    providerID: PROVIDER,
    name: typeof row.name === "string" && row.name.trim() ? row.name : id,
    api: { id: safeId, url: base, npm: "@ai-sdk/openai-compatible" },
    limit: { context: Math.max(1024, ctx), output: Math.max(256, out) },
    capabilities: {
      temperature: true,
      reasoning,
      toolcall,
      attachment: false,
      input: { text: true, image: row.supports_images === true || row.vision === true || (Array.isArray(row.modalities?.input) && row.modalities.input.includes("image")), audio: false, video: false, pdf: false },
      output: { text: true, image: false, audio: false, video: false, pdf: false },
    },
    options: {},
    headers: {},
    variants,
    status: "active",
    release_date: "",
  };
}

/* ────────────────────────── 插件主体 ────────────────────────── */

export default async function workbuddyBridge(input, options = {}) {
  const cfg = opts(options);

  /**
   * 托管 runtime。它负责三件事：找二进制、起进程、等 /healthz 就绪。
   * 手动模式（用户明确关掉 autoStart）下这个对象完全不会被用到。
   */
  const runtime = getManagedRuntime(input, {
    dataDir: cfg.dataDir,
    binaryPath: cfg.binaryPath,
    port: cfg.port,
  });

  // 侧栏页（magpie.page）可能在任何钩子之前被点开：插件加载时先异步拉起网关，
  // 否则页面跳到 /panel/ 时端口还没监听，会看到“连接失败”。不 await，起不来由后续钩子报原因。
  if (cfg.autoStart) runtime.ensure().catch(() => {});

  // 登录时填过的地址记下来，作为「钩子拿不到 auth 时」的兜底。
  // 场景：provider.models 的某些 Magpie 版本不给 ctx.auth，
  // 而用户显然已经在登录时填过真实地址了 —— 没必要让他再配一遍。
  let lastKnownBase = cfg.baseURL;
  let lastKnownKey = cfg.apiKey;
  const rememberEndpoint = (base, key) => {
    if (base) lastKnownBase = base;
    if (key) lastKnownKey = key;
  };

  /**
   * 决定这次请求打到哪、用什么 key。
   *
   * 三档优先级：
   *   ① 用户在「手动模式」里填了 "http://x  key"   → 用手填的（他能连远程网关）
   *   ② 有托管 runtime                                → 用 config.json 里的真实值
   *   ③ 都没有                                        → 插件设置的兜底 baseURL
   *
   * ② 优先于 ③ 的原因：用户可能在面板里把 listen 改成 127.0.0.1:9000，
   * 插件设置里的 7863 就成了错的；config.json 永远是真的。
   */
  async function endpointFor(auth) {
    const manual = resolveEndpoint({ baseURL: lastKnownBase, apiKey: lastKnownKey }, auth);
    // auth.key 是 "managed"（托管登录）或空 → 没有手填地址，走托管
    if (!manual.manual) {
      const peek = await runtime.peekConfig();
      if (peek.base) {
        rememberEndpoint(peek.base, peek.apiKey);
        return { base: peek.base, key: peek.apiKey, manual: false };
      }
    }
    rememberEndpoint(manual.base, manual.key);
    return { base: manual.base, key: manual.key, manual: manual.manual };
  }

  /**
   * 确保网关可达。失败不抛给 UI，返回 { ok, base, key, reason }。
   *
   * 分两条路，**不能混**：
   *
   *   ① 手动模式（用户在「手动指定网关」里填了地址）
   *      → 只探活，绝不 spawn。用户可能连的是另一台机器 / 反代 / 容器，
   *        在这台机器上 spawn 一个本地网关毫无意义，还会白占一个端口。
   *
   *   ② 托管模式（走 oauth 登录，或什么都没填）
   *      → runtime.ensure()：找二进制、起进程、等 /healthz。
   *
   * 之前的版本把 ② 写在前面，导致手动模式也会去 spawn —— 手动测试里
   * 直接报「没找到 workbuddy2api.exe」，明明地址是通的。
   */
  async function ensureGateway(auth) {
    const ep = await endpointFor(auth);

    if (ep.manual || !cfg.autoStart) {
      const alive = await probeGateway(ep.base);
      return alive.online
        ? { ok: true, base: ep.base, key: ep.key, attached: true }
        : { ok: false, base: ep.base, key: ep.key, reason: alive.reason };
    }

    try {
      const st = await runtime.ensure();
      return { ok: true, base: st.base, key: st.apiKey, attached: st.attached, pid: st.pid };
    } catch (e) {
      return { ok: false, base: ep.base, key: ep.key, reason: e?.message ?? String(e) };
    }
  }

  // 模型目录缓存：别每次 UI 刷新都打网关
  let modelCache = null; // { at, base, models }
  const MODEL_TTL = 120_000;

  async function fetchModels(base, key) {
    if (modelCache && modelCache.base === base && Date.now() - modelCache.at < MODEL_TTL) {
      return modelCache.models;
    }
    const r = await apiGET(base, key, "/v1/models");
    if (!r.ok || !Array.isArray(r.json?.data)) {
      throw new Error(
        r.status === 401 || r.status === 403
          ? `网关鉴权失败（HTTP ${r.status}）—— 插件读到的 api_key 和 config.json 里的不一致`
          : `拿不到模型目录（HTTP ${r.status}）`,
      );
    }
    const models = {};
    for (const row of r.json.data) {
      const m = toMagpieModel(row, `${base}/v1`);
      if (m) models[m.id] = m;
    }
    modelCache = { at: Date.now(), base, models };
    return models;
  }

  /** 面板地址：插件选项 consoleUrl（公网反代 URL）优先，否则用网关本机 base。 */
  function consoleUrlOf(base) {
    if (cfg.consoleUrl) return cfg.consoleUrl.endsWith("/") ? cfg.consoleUrl : `${cfg.consoleUrl}/`;
    return `${base}/panel/`;
  }

  /**
   * 托管登录：点一下 → 拉起网关 → 打开面板。
   *
   * 这是和参考项目对齐的那一招：**「点登录」和「启动服务」是同一个动作**，
   * 所以用户不需要先自己去把网关跑起来。
   *
   * 返回的 url 由宿主调系统浏览器打开（authorize 的返回里 url 字段）。
   * 面板是 bearer-only 鉴权（没有 cookie 会话），所以浏览器第一次进会弹
   * 密钥门 —— 这是原项目的安全设计，不能绕过；把 key 明确写给用户。
   */
  async function authorizeConsole() {
    try {
      const st = await runtime.ensure();
      return {
        url: consoleUrlOf(st.base),
        method: "auto",
        instructions:
          `网关已在 ${st.base} 就绪${st.attached ? "（复用了已在运行的那份）" : ""}。\n` +
          (st.authDisabled || !st.apiKey
            ? `面板已免密钥（config.json 的 api_key 为空），直接进。\n`
            : `面板需要 API Key，把它贴进密钥门：\n\n${st.apiKey}\n\n（这个 key 也写在 ${st.configPath ?? runtime.dataDir + "/config.json"} 里。）\n`) +
          `进去后点「登录」加 WorkBuddy 账号，加完回 Magpie 刷新即可看到模型和积分。`,
        async callback() {
          // 没有任何东西要存：真正的凭据（api_key）在 config.json 里，
          // 插件每次都是现读的。这里只存一个标记，表示"用户已经启用过"。
          return { type: "success", key: MANAGED_KEY, metadata: { dataDir: runtime.dataDir } };
        },
      };
    } catch (e) {
      // 起不来要如实返回失败，而不是抛出去让 UI 显示一个空白的登录框
      return { type: "failed", error: e?.message ?? String(e) };
    }
  }

  return {
    /** 插件卸载 / Magpie 退出时收掉自己起的进程。attach 来的不动。 */
    lifecycle: {
      dispose: () => runtime.dispose(),
    },

    /**
     * 声明 provider。api 指向本机网关 —— Magpie 的所有请求都打到那里，
     * 由 workbuddy2api 负责改写/SSE/重试/选号。
     */
    async config(c) {
      c.provider ??= {};
      c.provider[PROVIDER] ??= {
        name: "WorkBuddy（本机网关）",
        npm: "@ai-sdk/openai-compatible",
        api: `${cfg.baseURL}/v1`,
        models: {},
      };
      // 用户手动改过 api 地址时不覆盖（尊重用户设置）
      if (!str(c.provider[PROVIDER].api)) {
        c.provider[PROVIDER].api = `${cfg.baseURL}/v1`;
      }
      // 让 keysUrl 尽量指向真实端口。config 钩子是同步的（宿主 await 它，
      // 但里面不能做长时间 IO），peekConfig 只读文件、不探活，够快。
      const peek = await runtime.peekConfig();
      const base = peek.base || cfg.baseURL;
      // 未登录时 auth 钩子还没跑（拿不到 keysUrl），这里给一份兜底，
      // 让「打开网关面板」在登录前就出现在卡片上。
      // 宿主取值顺序：auth.keysUrl || config.keysUrl。
      c.provider[PROVIDER].keysUrl = consoleUrlOf(base);
    },

    auth: {
      provider: PROVIDER,
      maxConcurrency: 3,

      /**
       * 卡片图标。必须是 https:// 或 data:image/，本地路径会被 iconOf() 丢弃。
       */
      icon: ICON,

      /**
       * 登录方式：**托管**。
       *
       * 用 oauth 类型而不是 api 类型，是因为只有这样宿主才会调 authorize()
       * 并把返回的 url 交给浏览器打开 —— 也就是参考项目那种「点一下就跳转」。
       * api 类型只会弹一个让你粘密钥的输入框，什么都不会启动。
       *
       * 第二项是手动模式：给那些把网关跑在别处（另一台机器 / 反向代理）的人。
       * 它带一个 password prompt，填 "http://host:port  key" 就行。
       */
      methods: [
        {
          type: "oauth",
          label: "启用模型 / 打开账号管理面板",
          labels: { en: "Enable models / open account panel" },
          authorize: () => authorizeConsole(),
        },
        {
          type: "api",
          label: "手动指定网关地址与 API Key",
          labels: { en: "Point at a gateway manually" },
          placeholder: "http://127.0.0.1:7863  sk-xxxx",
          prompts: [
            {
              type: "password",
              key: "endpoint",
              message: "网关地址与 API Key（空格或 | 分隔；只填 key 则用默认地址）",
            },
          ],
          authorize: async (inputs) => {
            const raw = str(inputs?.endpoint);
            if (!raw) return { type: "failed", error: "没填地址或密钥" };
            const ep = resolveEndpoint({ baseURL: cfg.baseURL, apiKey: cfg.apiKey }, { key: raw });
            const alive = await probeGateway(ep.base);
            if (!alive.online) {
              return {
                type: "failed",
                error: `连不上 ${ep.base}：${alive.reason}\n请确认网关已启动，或地址/端口写对了。`,
              };
            }
            return { type: "success", key: raw };
          },
        },
      ],

      /**
       * keysUrl：Magpie 的「快捷启动链接」。
       *
       * 渲染位置：登录区的密钥输入框旁边，一个「Get a key」按钮（openKeysPage）。
       * 对别的供应商这是「去哪申请 key」，对我们就是「去哪打开网关面板」——
       * 账号增删、签到、冷却、模型规则都在那儿，本地没有线上申请页。
       *
       * 注意 keysUrlOf 的白名单（插件宿主 host-*.js）：
       *   · 只收 http: / https: 绝对地址，必须带 host
       *   · 不允许带 username / password（防 https://vendor.com@elsewhere.net 冒充）
       *   · 长度上限 2048
       * 所以 127.0.0.1 是能过的 —— 可以指向本机面板。
       *
       * 局限（如实说明）：这个链接只是打开页面，**不会顺手拉起网关**。
       * 要「点一下就把网关跑起来」得点上面的 oauth 登录项。
       */
      keysUrl: consoleUrlOf(cfg.baseURL),

      /**
       * loader：直通。
       * 返回 baseURL 指向网关即可 —— 不覆盖 fetch，让 Magpie 自己发请求。
       * 这样 SSE、工具调用、图片全部原样工作，我们零风险。
       */
      async loader(getAuth) {
        const auth = await getAuth();
        if (!auth) return {};
        // 请求阶段如果网关没起，先把它拉起来 —— 否则用户看到的是
        // 一个"已登录但所有模型都 502"的状态，很难查。
        const gw = await ensureGateway(auth);
        if (!gw.ok) throw new Error(gw.reason);
        return {
          baseURL: `${gw.base}/v1`,
          apiKey: gw.key,
          headers: {},
        };
      },

      /**
       * usage：需求 2 的落点。只读 GET /status，把 credits 转成窗口。
       */
      async usage(getAuth) {
        const auth = await getAuth();
        const gw = await ensureGateway(auth);

        // 起不来 / 连不上：明确告诉用户原因，而不是静默返回空数组。
        if (!gw.ok) {
          return {
            plan: "WorkBuddy 本机网关",
            error: gw.reason,
            windows: [],
            actions: [
              { id: "start", label: "启动网关", labels: { en: "Start gateway" } },
              { id: "recheck", label: "重新检测" },
            ],
          };
        }

        let r;
        try {
          r = await apiGET(gw.base, gw.key, "/status");
        } catch (e) {
          return {
            plan: "WorkBuddy 本机网关",
            error: e?.name === "TimeoutError" ? "读取积分超时" : `读取积分失败：${e?.message ?? ""}`,
            windows: [],
          };
        }

        if (r.status === 401 || r.status === 403) {
          return {
            plan: "WorkBuddy 本机网关",
            error: `网关鉴权失败（HTTP ${r.status}）—— config.json 里的 api_key 与插件读到的不一致，重装插件或手动改配置`,
            windows: [],
          };
        }
        if (!r.ok || !r.json) {
          return {
            plan: "WorkBuddy 本机网关",
            error: `网关返回 HTTP ${r.status}`,
            windows: [],
          };
        }

        const status = r.json;
        const windows = windowsFromStatus(status, auth);
        const acc = accountWindow(status);
        if (acc) windows.push(acc);

        const accounts = Array.isArray(status.accounts) ? status.accounts : [];
        const healthy = accounts.filter((a) => !a.disabled && !a.cooling).length;
        const mode = gw.attached ? "复用已运行的网关" : "插件托管";

        return {
          plan: `WorkBuddy 网关 · ${accounts.length} 个账号（${healthy} 可用）· ${mode}`,
          windows,
          actions: [
            { id: "console", label: "打开网关面板", labels: { en: "Open gateway panel" } },
            { id: "refresh", label: "刷新积分" },
            { id: "restart", label: "重启网关" },
          ],
        };
      },

      /**
       * action：卡片上的按钮。
       *
       * 宿主对 `{ url }` 的处理就是 openExternal —— 也就是"点一下跳浏览器"，
       * 和 oauth 的 url 同一条路。所以「打开面板」在这里就能做到。
       */
      async action(getAuth, id) {
        const auth = await getAuth();

        if (id === "refresh") {
          modelCache = null;
          const gw = await ensureGateway(auth);
          return {
            message: gw.ok ? "已刷新。积分与模型列表稍等几秒会自动更新。" : `网关没起来：${gw.reason}`,
          };
        }

        if (id === "recheck") {
          const gw = await ensureGateway(auth);
          return { message: gw.ok ? `网关在线：${gw.base}` : `还是连不上：${gw.reason}` };
        }

        if (id === "start") {
          try {
            const st = await runtime.ensure();
            modelCache = null;
            return { message: `网关已在 ${st.base} 就绪。再点一次「刷新积分」。` };
          } catch (e) {
            return { message: `启动失败：${e?.message ?? String(e)}` };
          }
        }

        if (id === "restart") {
          try {
            const st = await runtime.restart();
            modelCache = null;
            return { message: `已重启，现在在 ${st.base}。` };
          } catch (e) {
            return { message: `重启失败：${e?.message ?? String(e)}` };
          }
        }

        if (id === "console") {
          // 原项目的管理台在 /panel/ —— 这就是"保留原项目入口"。
          // 点它之前先把网关拉起来，否则打开的是一个连不上的页面。
          const gw = await ensureGateway(auth);
          if (!gw.ok) {
            return {
              message:`网关没在跑，先把二进制放好再试：\n${gw.reason}`,
            };
          }
          // 把 key 一并告知：面板是 bearer-only，浏览器首次进必须手填。
          return {
            url: consoleUrlOf(gw.base),
            message: `已在浏览器打开面板。若弹密钥门，粘贴：${gw.key}`,
          };
        }

        return {};
      },
    },

    provider: {
      id: PROVIDER,

      /**
       * models：动态从网关拿。
       * 失败时原样返回 provider.models（回退），不让 provider 变空。
       */
      async models(provider, ctx) {
        try {
          const auth = ctx?.auth ?? {};
          const gw = await ensureGateway(auth);
          if (!gw.ok) return provider.models ?? {};
          const models = await fetchModels(gw.base, gw.key);
          if (!Object.keys(models).length) return provider.models ?? {};
          return models;
        } catch {
          // 网关没起 / 拿不到目录：保留 Magpie 已有的模型列表，不清空
          return provider.models ?? {};
        }
      },
    },
  };
}
