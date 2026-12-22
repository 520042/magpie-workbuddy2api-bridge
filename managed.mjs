/**
 * managed.mjs —— 把本机 workbuddy2api 网关当「托管子进程」来用
 *
 * 为什么不照抄 magpie-our-free-model 的 managed-runtime.mjs：
 *
 *   那个项目的服务是 **JS**（vendor/ofm/packages/standalone/service.mjs），
 *   父进程 fork 一个 node runner，靠 stdout 上的 {type:'ready'} 行握手。
 *
 *   workbuddy2api 是 **Go 编译出来的单一可执行文件**，没有 JS 入口，
 *   没法 import 到 Bun/Node 进程里跑 —— 只能 spawn 二进制。
 *
 *   所以这里换了一套就绪判据：**轮询 GET /healthz，校验 service 字段**。
 *   那个字段（internal/server/handler.go: ServiceName = "workbuddy2api"）是上游
 *   专门给「workbuddy-switch 之类托管网关子进程的宿主」留的识别位，
 *   注释原文：「对方即使返回 2xx 也不带本标识，宿主据此可识别"假成功"」。
 *   正好就是我们要的东西。
 *
 * 复用的仍然照抄参考项目：
 *   · service.lock 存 pid，process.kill(pid, 0) 判活 → 别的进程已占用就不再抢
 *   · 管道即所有权（stdin 留 pipe，父进程死则 EOF）
 *   · ensure() 三态：已就绪复用 / 正在启动中复用 promise / 另起一个
 */

import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));

/** lock 文件里的 product 标识。防止误认别人家的 service.lock。 */
const LOCK_PRODUCT = "workbuddy2api-bridge";

/** /healthz 响应体里的 service 字段。对不上就说明端口上是别的服务。 */
const SERVICE_NAME = "workbuddy2api";

/**
 * 可执行文件可能叫的名字。
 *
 * 上游 release 里的资产名是 `wb2api-panel-<ver>-<os>-<arch>.zip`，
 * 解开后二进制叫 **`wb2api.exe`** —— 不是 `workbuddy2api.exe`。
 * （2026-12-21 实测 v2026.12.19.1002：zip 内只有 README.md / wb2api.exe / config.example.json）
 *
 * 三个名字都认：早期自己 `go build` 出来的人可能重命名成 workbuddy2api，
 * 而上游发版产物固定是 wb2api。顺序上把上游名字放前面。
 */
export const BIN_STEMS =
  process.platform === "win32" ? ["wb2api", "workbuddy2api"] : ["wb2api", "workbuddy2api"];

/**
 * 插件 bin/ 目录里**本平台**二进制的文件名，按优先级排列。
 *
 * ⚠️ 为什么不是简单地 `wb2api`：
 *   linux 和 darwin 的二进制在上游 zip 里同名（都叫 `wb2api`），
 *   如果都落成 `bridge/bin/wb2api`，谁后写谁覆盖 —— darwin 的 Mach-O
 *   会把 linux 的 ELF 顶掉，Linux 用户 clone 下来执行就 `Exec format error`。
 *   （2026-12-21 实测踩到，见 sync-binary.mjs 的 diskNameFor 注释）
 *
 * 所以现在每个平台一个唯一文件名：
 *   windows-amd64 → wb2api.exe
 *   linux-amd64   → wb2api-linux
 *   darwin-arm64  → wb2api-darwin
 *
 * 旧名字（裸 `wb2api` / `wb2api.exe`）作为兜底放在最后：
 * 已经同步过早期版本的工作副本还能直接用，不用强制重下。
 */
export function bundledNames() {
  const out = [];
  const ext = process.platform === "win32" ? ".exe" : "";
  const os = process.platform === "win32" ? "windows" : process.platform === "darwin" ? "darwin" : "linux";
  const arch = process.arch === "arm64" ? "arm64" : "amd64";

  // ① 本平台的唯一名（sync-binary.mjs 的落盘名，和它必须完全一致）
  if (os === "windows" && arch === "amd64") out.push("wb2api.exe");
  else out.push(`wb2api-${os}${os === "windows" ? ext : ""}`);

  // ② 上游原名（老版本同步方式留下的，或用户手动解压放进来）
  for (const stem of BIN_STEMS) out.push(`${stem}${ext}`);

  return [...new Set(out)];
}

/** 当前平台的候选文件名（Windows 上还要考虑 .cmd / .bat 包装器） */
function binNames() {
  const out = [...bundledNames()];
  if (process.platform === "win32") {
    // PATH / 常见安装目录里可能只有 npm 风格的 .cmd 包装器
    for (const stem of BIN_STEMS) out.push(`${stem}.cmd`, `${stem}.bat`);
  }
  return [...new Set(out)];
}

/** 报错文案里用的名字（只说第一个，避免把用户绕晕） */
const BIN_NAME = bundledNames()[0];

/** 启动超时。Go 二进制冷启动通常 1~3 秒，30 秒是给杀毒软件扫描留的余量。 */
const START_TIMEOUT_MS = 30_000;

/** 探活超时。本机回环，2.5 秒足够；不设更长是为了不卡 Magpie 的 UI。 */
const PROBE_TIMEOUT_MS = 2_500;

const str = (v, d = "") => (typeof v === "string" && v.trim() ? v.trim() : d);
const isFile = (p) => {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
};

/* ────────────────────────── 路径 ────────────────────────── */

/** Magpie 的配置根目录。宿主在 input.directory 里给，拿不到就按惯例推。 */
export function magpieConfigRoot(input) {
  const given = str(input?.directory) || str(input?.worktree);
  if (given) return path.resolve(given);
  return path.join(process.env.USERPROFILE || process.env.HOME || ".", ".config", "magpie");
}

/** 本插件的数据目录：<magpie配置>/workbuddy-bridge/ */
export function defaultDataDir(input) {
  return path.join(magpieConfigRoot(input), "workbuddy-bridge");
}

/* ────────────────────────── 探活 ────────────────────────── */

/**
 * 探测一个地址上是不是活着的 workbuddy2api。
 *
 * 判据是 **service 字段**，不是 HTTP 状态码：
 * `/healthz` 在「一个可用账号都没有」时返回 503，但进程明明是活着的。
 * 我们要判的是「进程在不在」，不是「能不能聊天」——后者归 usage 显示。
 *
 * 反过来，端口被别的程序占了也常回 2xx（很多 dev server 对 / 回 200），
 * 所以必须校验 service，否则会误认为网关已就绪、然后所有请求打到别人身上。
 */
export async function probe(base, ms = PROBE_TIMEOUT_MS) {
  const url = `${base}/healthz`;
  try {
    const res = await fetch(url, {
      method: "GET",
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(ms),
    });
    const text = await res.text().catch(() => "");
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      /* 非 JSON：端口上不是网关 */
    }
    const service = json?.service ?? res.headers.get("x-service") ?? "";
    if (service === SERVICE_NAME) {
      return { online: true, status: res.status, body: json };
    }
    return {
      online: false,
      reason: `${base} 上的服务不是 ${SERVICE_NAME}${service ? `（是 ${service}）` : ""}`,
    };
  } catch (e) {
    return {
      online: false,
      reason:
        e?.name === "TimeoutError"
          ? `连不上 ${base}（超时）`
          : `连不上 ${base}（${e?.code ?? e?.message ?? "未知错误"}）`,
    };
  }
}

/* ────────────────────────── 找二进制 ────────────────────────── */

/** 从 PATH 里找可执行文件（自己扫，不起 where/which 子进程） */
function whichBin(names) {
  const dirs = (process.env.PATH ?? "").split(path.delimiter).filter(Boolean);
  for (const dir of dirs) {
    for (const name of names) {
      const p = path.join(dir, name);
      if (isFile(p)) return p;
    }
  }
  return "";
}

/** Windows 上用户手动解压后最可能放的位置，不作为主路径，只作兜底 */
function guessDirs() {
  const out = [];
  const home = process.env.USERPROFILE || process.env.HOME || "";
  const localApp = process.env.LOCALAPPDATA || "";
  if (localApp) {
    out.push(
      path.join(localApp, "Programs", "wb2api"),
      path.join(localApp, "wb2api"),
      path.join(localApp, "Programs", "workbuddy2api"),
      path.join(localApp, "workbuddy2api"),
    );
  }
  if (home) {
    out.push(
      path.join(home, "wb2api"),
      path.join(home, "workbuddy2api"),
      path.join(home, "Downloads", "wb2api"),
      path.join(home, "Downloads", "workbuddy2api"),
    );
  }
  return out;
}

/**
 * 按优先级找网关可执行文件。
 *
 * 顺序（用户选的是「检测并用已有二进制」，所以**从不下载、从不安装**）：
 *   1. 插件设置里显式给的 binaryPath
 *   2. 插件自己的 bin/ 目录（跨平台最推荐：放进去就跟着插件走）
 *   3. PATH
 *   4. Windows 几个常识位置
 *
 * 返回 { path, from, tried }。tried 用于出错时告诉用户「我找过这些地方」。
 */
export function findBinary(options = {}) {
  const tried = [];
  const names = binNames();

  const explicit = str(options.binaryPath);
  if (explicit) {
    const p = path.resolve(explicit);
    if (isFile(p)) return { path: p, from: "插件设置 binaryPath", tried };
    tried.push(p);
  }

  for (const name of names) {
    const p = path.join(HERE, "bin", name);
    if (isFile(p)) return { path: p, from: "插件目录 bin/", tried };
    tried.push(p);
  }

  const hit = whichBin(names);
  if (hit) return { path: hit, from: "PATH", tried };
  tried.push(...names.map((n) => `PATH/${n}`));

  for (const dir of guessDirs()) {
    for (const name of names) {
      const p = path.join(dir, name);
      if (isFile(p)) return { path: p, from: dir, tried };
      tried.push(p);
    }
  }

  return { path: "", from: "", tried };
}

/* ────────────────────────── 端口 ────────────────────────── */

/** 端口能不能绑（用来判断「默认端口被别的程序占了，要不要顺延」） */
function portFree(host, port) {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.once("error", () => resolve(false));
    srv.once("listening", () => srv.close(() => resolve(true)));
    srv.listen(port, host);
  });
}

/**
 * 挑一个能绑的 listen。默认 127.0.0.1:7863（原项目惯例），被占就 +1 顺延，
 * 最多试 20 个 —— 顺延的原因是「用户可能已经起了别的服务占着 7863」，
 * 直接撞上去只会得到一个 exit 1 和一句 bind: address already in use。
 *
 * 注意只在**新建配置**时顺延。已有配置里用户写了什么端口就用什么，
 * 那是他的显式选择，不能悄悄改。
 */
async function pickListen(preferredPort) {
  const host = "127.0.0.1";
  const start = Number(preferredPort) > 0 ? Number(preferredPort) : 7863;
  for (let i = 0; i < 20; i++) {
    const port = start + i;
    if (port > 65535) break;
    if (await portFree(host, port)) return `${host}:${port}`;
  }
  return `${host}:${start}`; // 全被占：还是交给网关自己报 bind 错误
}

/**
 * config.json 的 listen 字段 → 探活用的 base URL。
 *
 * 网关允许写 "0.0.0.0:7863" / ":7863" / "[::]:7863"，这些都监听全部网卡，
 * 本机探活要走 127.0.0.1 而不是那个字面地址（0.0.0.0 连不上）。
 */
export function listenToBase(listen) {
  const raw = str(listen, "127.0.0.1:7863");
  let host = "";
  let port = "";
  const v6 = raw.match(/^\[([^\]]+)\]:(\d+)$/);
  if (v6) {
    host = v6[1];
    port = v6[2];
  } else {
    const i = raw.lastIndexOf(":");
    if (i >= 0) {
      host = raw.slice(0, i);
      port = raw.slice(i + 1);
    } else {
      port = raw;
    }
  }
  if (!host || host === "0.0.0.0" || host === "::" || host === "*") host = "127.0.0.1";
  if (!/^\d+$/.test(port)) port = "7863";
  return `http://${host.includes(":") ? `[${host}]` : host}:${port}`;
}

/* ────────────────────────── 配置 ────────────────────────── */

/** 生成一个和网关自己 WriteDefault 同形状的 key（sk- + base64url） */
function newApiKey() {
  return "sk-" + crypto.randomBytes(18).toString("base64url");
}

/**
 * 确保数据目录里有一份可用的 config.json，返回 { configPath, listen, apiKey, base, created }。
 *
 * 刻意 **只写三项**（listen / api_key / state_file），其余交给网关自己补默认值：
 *   · Load() 是「先 Default() 再 json.Unmarshal 覆盖」，缺的键保留默认，不会变成零值
 *   · 启动时 FillMissingConfigKeys 会把缺的键补写进文件，用户在面板里改也看得见
 *
 * **不写 auth_dir** 是有意为之：Windows 下它的默认值是 %APPDATA%\workbuddy2api，
 * 用户如果已经在用原项目，账号文件就在那儿。不写 = 直接复用你已有的登录，
 * 而不是给插件另建一个空号池。
 */
export async function ensureConfig(dataDir, options = {}) {
  const configPath = path.join(dataDir, "config.json");
  fs.mkdirSync(dataDir, { recursive: true });

  if (isFile(configPath)) {
    let json = null;
    try {
      json = JSON.parse(fs.readFileSync(configPath, "utf8"));
    } catch (e) {
      throw new Error(
        `已有的配置文件读不动：${configPath}\n${e?.message ?? ""}\n请修正或删掉它，插件会重新生成。`,
      );
    }
    const listen = str(json?.listen);
    // api_key 为空 = 不鉴权（网关与面板同一口径）。**不再自动补 key**：
    // 面板的密钥门是浏览器 localStorage 的，插件填不了；想免输入就只能让网关不鉴权。
    // 插件自己出站仍可用 options.apiKey（网关不校验），不写回配置文件。
    const apiKey = str(json?.api_key);
    const clientKey = apiKey || str(options.apiKey);
    const effectiveListen = listen || "127.0.0.1:7863";
    return {
      configPath,
      listen: effectiveListen,
      apiKey: clientKey,
      authDisabled: !apiKey,
      base: listenToBase(effectiveListen),
      created: false,
    };
  }

  // 首次：挑一个能绑的端口。默认 7863（原项目惯例），被占就顺延，
  // 否则网关会 exit 1 报 bind: address already in use，用户完全看不懂。
  const listen = await pickListen(options.port);
  // 首次生成：api_key 默认为空（不鉴权，面板/网关都不要求密钥）。
  // 需要鉴权时在插件选项里给 apiKey，这里才会写进 config.json。
  const config = {
    listen,
    api_key: str(options.apiKey),
    state_file: path.join(dataDir, "state.json"),
  };
  fs.writeFileSync(configPath, JSON.stringify(config, null, 2), { encoding: "utf8", mode: 0o600 });
  return {
    configPath,
    listen: config.listen,
    apiKey: config.api_key,
    base: listenToBase(config.listen),
    created: true,
  };
}

/* ────────────────────────── lock ────────────────────────── */

function lockPath(dataDir) {
  return path.join(dataDir, "service.lock");
}

function readLock(dataDir) {
  try {
    const lock = JSON.parse(fs.readFileSync(lockPath(dataDir), "utf8"));
    return lock && typeof lock === "object" ? lock : null;
  } catch {
    return null;
  }
}

function writeLock(dataDir, lock) {
  try {
    fs.writeFileSync(lockPath(dataDir), JSON.stringify(lock, null, 2), { encoding: "utf8", mode: 0o600 });
  } catch {
    /* lock 写不进不影响运行，只是下次无法复用 */
  }
}

function clearLock(dataDir) {
  try {
    fs.unlinkSync(lockPath(dataDir));
  } catch {
    /* 已经没了 */
  }
}

/**
 * lock 里记的 pid 还活着吗？
 *
 * process.kill(pid, 0) 只做权限/存在性检查，不发信号：
 *   成功      → 进程在
 *   ESRCH     → 进程没了（lock 是陈的）
 *   其它(EPERM) → 进程在，只是不是本用户的
 */
function livePid(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e?.code !== "ESRCH";
  }
}

/* ────────────────────────── 日志尾巴 ────────────────────────── */

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 进程还在不在 */
function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e?.code !== "ESRCH";
  }
}

/**
 * Windows 上按进程树结束。
 *
 * 为什么不能只用 child.kill()：走 .cmd 分支时，直接子进程是 cmd.exe 壳，
 * 真正干活的是它 fork 的孙进程。杀掉壳，孙进程被孤儿化，端口继续被占。
 * taskkill /T /F 会递归子进程，这是唯一可靠的办法。
 *
 * 用 spawn 而不是 exec：避免再套一层 cmd 去执行，也避免阻塞事件循环。
 * 返回 Promise<boolean>，false 表示 taskkill 本身没跑成（调用方回退到 kill）。
 */
function killTreeWindows(pid) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (v) => {
      if (!done) {
        done = true;
        resolve(v);
      }
    };
    try {
      const h = spawn("taskkill", ["/PID", String(pid), "/T", "/F"], {
        stdio: "ignore",
        windowsHide: true,
      });
      h.once("error", () => finish(false));
      h.once("exit", (code) => finish(code === 0 || code === 128 || code === 1));
      setTimeout(() => {
        try {
          h.kill();
        } catch {
          /* ignore */
        }
        finish(false);
      }, 8000);
    } catch {
      finish(false);
    }
  });
}

function tailFile(file, lines = 14) {
  try {
    const text = fs.readFileSync(file, "utf8");
    return text
      .split(/\r?\n/)
      .filter((l) => l.trim())
      .slice(-lines)
      .join("\n");
  } catch {
    return "";
  }
}

/* ────────────────────────── runtime ────────────────────────── */

const instances = new Map();

/**
 * 拿（或创建）某个数据目录对应的 runtime。
 * 同一 dataDir 只允许一个实例：Magpie 可能同时调 config / auth / usage 三个钩子，
 * 各拿一个 runtime 就会 spawn 两个网关抢同一份 state.json。
 */
export function getManagedRuntime(input = {}, options = {}) {
  const dataDir = path.resolve(str(options.dataDir) || defaultDataDir(input));
  const existing = instances.get(dataDir);
  if (existing) return existing;
  const runtime = createRuntime(dataDir, options);
  instances.set(dataDir, runtime);
  return runtime;
}

function createRuntime(dataDir, options) {
  let child = null;
  let pending = null;
  let state = null; // { base, apiKey, attached, pid, configPath }
  let disposed = false;
  let closing = null;

  const logPath = path.join(dataDir, "gateway.log");

  /** 把 spawn 出来的子进程输出写进日志文件（简易轮转：超过 4MB 覆盖重开） */
  function openLog() {
    try {
      fs.mkdirSync(dataDir, { recursive: true });
      if (fs.existsSync(logPath) && fs.statSync(logPath).size > 4 << 20) {
        fs.renameSync(logPath, `${logPath}.1`);
      }
      return fs.openSync(logPath, "a");
    } catch {
      return "ignore";
    }
  }

  /** 真正去 spawn 并等它就绪 */
  async function launch() {
    const binary = findBinary(options);
    if (!binary.path) {
      throw Object.assign(
        new Error(
          `没找到 ${BIN_NAME}。\n` +
            `插件只检测已有二进制，不会自动下载安装。任选一种放法：\n` +
            `  · 丢进插件目录 ${path.join(HERE, "bin")}${path.sep}\n` +
            `  · 放进 PATH\n` +
            `  · 在插件设置里填 binaryPath 绝对路径\n` +
            `找过的地方：\n  ${binary.tried.join("\n  ")}`,
        ),
        { code: "no_binary" },
      );
    }

    const cfg = await ensureConfig(dataDir, options);

    // 端口上已经有活着的东西：先看是不是网关。
    // 是 → 直接复用（用户自己起的那份，本插件不接管、退出时也不关）
    // 不是 → 报错，让用户改端口（乱杀别的服务是最糟糕的"自动"）
    const existingProbe = await probe(cfg.base, 1200);
    if (existingProbe.online) {
      state = { base: cfg.base, apiKey: cfg.apiKey, authDisabled: cfg.authDisabled, attached: true, pid: 0, configPath: cfg.configPath, binary: binary.path };
      return state;
    }

    const log = openLog();
    // .cmd / .bat 不是可执行文件，是脚本：Windows 上新版 Node 对 spawn 这类
    // 文件会直接 EINVAL（CVE-2024-27980 之后的加固）。只能显式经 shell 起。
    //
    // 引号拼法实测过的坑（四种写法只有一种能过）：
    //   cmd /d /s /c ""C:\p ath\a.cmd" -config "..." "   ← 对
    //   cmd /d /s /c  "C:\p ath\a.cmd" -config "..."     ← 对
    //   其余（少 /d、少外层引号）→ "文件名、目录名或卷标语法不正确"
    // 原因：/s 让 cmd 剥掉最外层的一对引号，所以必须自己多包一层；
    // 而 /s 只有在该串**以引号开头**时才生效，故整串从 " 开始、以 " 结束。
    const isBatch = /\.(cmd|bat)$/i.test(binary.path);
    const shellExe = process.env.ComSpec || "cmd.exe";
    const spawnCmd = isBatch ? shellExe : binary.path;
    const spawnArgs = isBatch
      ? ["/d", "/s", "/c", `""${binary.path}" -config "${cfg.configPath}""`]
      : ["-config", cfg.configPath];

    let handle;
    try {
      handle = spawn(spawnCmd, spawnArgs, {
        cwd: dataDir, // state_file 之类相对路径落在数据目录，不污染二进制所在目录
        // stdin 留 pipe：父进程死了管道 EOF，是参考项目「管道即所有权」的同一招。
        // 注意 Go 网关不读 stdin，所以这招对它无效，真正的收尾靠 dispose()。
        stdio: ["pipe", "ignore", log],
        windowsHide: true, // 不弹黑框
        windowsVerbatimArguments: isBatch, // /c 后面的整串不能被再转义一次
        env: { ...process.env, WB2A_CONFIG_DIR: dataDir },
      });
    } finally {
      if (typeof log === "number") {
        // 子进程已继承该句柄，父进程这边可以关了
        try {
          fs.closeSync(log);
        } catch {
          /* ignore */
        }
      }
    }
    child = handle;
    handle.stdin?.on("error", () => {});
    handle.once("error", (e) => {
      // spawn 本身失败（权限/文件损坏），把原因带到下面
      handle.__spawnError = e;
    });
    handle.once("exit", () => {
      if (child === handle) {
        child = null;
        if (state && !state.attached) state = null;
      }
      clearLock(dataDir);
    });

    // 轮询就绪
    const deadline = Date.now() + START_TIMEOUT_MS;
    let lastReason = "";
    while (Date.now() < deadline) {
      if (handle.__spawnError) break;
      if (handle.exitCode !== null) break;
      const p = await probe(cfg.base, 1200);
      if (p.online) {
        state = {
          base: cfg.base,
          apiKey: cfg.apiKey,
          authDisabled: cfg.authDisabled,
          attached: false,
          pid: handle.pid ?? 0,
          configPath: cfg.configPath,
          binary: binary.path,
          from: binary.from,
        };
        writeLock(dataDir, {
          product: LOCK_PRODUCT,
          pid: state.pid,
          base: state.base,
          binary: binary.path,
          startedAt: new Date().toISOString(),
        });
        return state;
      }
      lastReason = p.reason ?? "";
      await new Promise((r) => setTimeout(r, 400));
    }

    // 起来又退 / 起不来：把日志尾巴给用户，别只说"超时"
    const why = handle.__spawnError
      ? `启动失败：${handle.__spawnError.message}`
      : handle.exitCode !== null
        ? `网关启动后立刻退出（exit ${handle.exitCode}）`
        : `等待 ${START_TIMEOUT_MS / 1000}s 仍未就绪`;
    const tail = tailFile(logPath);
    throw Object.assign(
      new Error(
        `${why}\n最后探测：${lastReason || "无"}\n配置：${cfg.configPath}\n日志：${logPath}` +
          (tail ? `\n\n--- 日志末尾 ---\n${tail}` : ""),
      ),
      { code: "start_failed" },
    );
  }

  const runtime = {
    dataDir,

    /** 当前已知状态（不启动任何东西） */
    get state() {
      return state;
    },

    /** 读一下配置里的 base / key，不做任何探活与启动 */
    async peekConfig() {
      try {
        const cfg = await ensureConfig(dataDir, options);
        return { base: cfg.base, apiKey: cfg.apiKey, configPath: cfg.configPath, created: cfg.created };
      } catch (e) {
        return { base: "", apiKey: "", error: e?.message ?? String(e) };
      }
    },

    /**
     * 确保网关在跑，返回 { base, apiKey, attached, pid }。
     *
     * 三态（照抄参考项目 ensure() 的结构，因为这三个坑是真实存在的）：
     *   ① 已经就绪        → 直接返回，不重复 spawn
     *   ② 正在启动中      → 复用同一个 promise，不并发 spawn 第二个
     *   ③ 别的进程占着    → attach，不抢；退出时也不关别人的进程
     */
    async ensure() {
      if (disposed) throw new Error("插件正在卸载，无法启动网关");
      if (closing) {
        await closing;
        closing = null;
        if (disposed) throw new Error("插件正在卸载，无法启动网关");
      }
      if (state && (state.attached || (child && child.exitCode === null))) return state;
      if (pending) return pending;

      pending = (async () => {
        // 别的 Magpie 进程（比如另一个窗口）已经在管这个目录：先认它的 lock
        const lock = readLock(dataDir);
        if (lock?.product === LOCK_PRODUCT && livePid(lock.pid)) {
          const p = await probe(lock.base || "http://127.0.0.1:7863", 1500);
          if (p.online) {
            const cfg = await runtime.peekConfig();
            state = {
              base: lock.base || cfg.base,
              apiKey: cfg.apiKey,
              authDisabled: cfg.authDisabled,
              attached: true,
              pid: lock.pid,
              configPath: cfg.configPath,
            };
            return state;
          }
        }
        if (lock && lock.product === LOCK_PRODUCT) clearLock(dataDir);
        return launch();
      })().finally(() => {
        pending = null;
      });

      return pending;
    },

    /** 关掉自己起的那个。attach 来的不动。 */
    async close() {
      if (closing) return closing;
      closing = (async () => {
        if (pending) {
          try {
            await pending;
          } catch {
            /* 启不起来就没有可关的 */
          }
        }
        if (!child || child.exitCode !== null || state?.attached) return;
        const cur = child;
        const pid = cur.pid;
        // 顺序不能反，先记下再动手：Windows 上 kill 之后 child.pid 会被清。
        try {
          cur.stdin?.end();
        } catch {
          /* ignore */
        }

        // ⚠️ Windows 上必须按**进程树**收，不能只 kill 直接子进程。
        //
        // 实测踩到的坑：走 .cmd 分支时，直接子进程是 cmd.exe，
        // 真正监听端口的是它 fork 出来的 node 孙进程。kill(cmd.pid) 只杀掉
        // 壳，孙进程被孤儿化后继续占着端口 —— 表现是「插件说已关闭，
        // 但端口上还有人应答」，下次启动直接 bind 失败。
        //
        // taskkill /T 就是干这个的（/F 强杀，因为 cmd 壳会忽略正常退出请求）。
        // 直接 spawn 真正的 Go 二进制时没有这层壳，但用 /T 也无害，
        // 所以不做分支，统一走这一条。
        let treeKilled = false;
        if (process.platform === "win32" && pid > 0) {
          treeKilled = await killTreeWindows(pid);
        }
        if (!treeKilled) {
          try {
            cur.kill();
          } catch {
            /* ignore */
          }
        }

        // 等它真的退，5 秒不退就硬杀（避免 state.json 写到一半被截断）
        await new Promise((resolve) => {
          if (cur.exitCode !== null) return resolve();
          const timer = setTimeout(() => {
            try {
              if (pid > 0 && process.platform === "win32") killTreeWindows(pid);
              else cur.kill("SIGKILL");
            } catch {
              /* ignore */
            }
            resolve();
          }, 5000);
          cur.once("exit", () => {
            clearTimeout(timer);
            resolve();
          });
        });

        // 收尾校验：进程树 kill 有时对已经脱离父子关系的孙进程失效，
        // 这里把还活着的 pid 再补一刀，避免端口吊着。
        if (pid > 0 && process.platform === "win32") {
          await sleep(250);
          if (pidAlive(pid)) await killTreeWindows(pid);
        }

        child = null;
        state = null;
        clearLock(dataDir);
      })();
      return closing;
    },

    async dispose() {
      disposed = true;
      await runtime.close();
    },

    /** 给 action 用的：重启（面板里改了配置想生效时） */
    async restart() {
      await runtime.close();
      return runtime.ensure();
    },

    logPath,
    tail: (n) => tailFile(logPath, n),
  };

  return runtime;
}
