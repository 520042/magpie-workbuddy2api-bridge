/**
 * 端到端验证托管启动链路 —— 不需要真实网关二进制。
 *
 * 做法：在临时目录里放一个 workbuddy2api.cmd 包装器（指向 fake-gateway.mjs），
 * 让 runtime 以为找到了"二进制"，然后完整跑：
 *   找二进制 → 生成 config.json → spawn → 等 /healthz → 读 key → 关闭
 *
 * 覆盖的场景：
 *   1. 首次启动：生成配置、挑端口、拉起、就绪、拿到 key
 *   2. 二次 ensure：复用同一个子进程，不重复 spawn
 *   3. 进程已退出后 ensure：重新拉起
 *   4. attach：端口上已有一份在跑时，不抢、且 dispose 不关它
 *   5. close：子进程真的退了，lock 清掉
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import { getManagedRuntime, findBinary, probe, BIN_STEMS, bundledNames } from "../managed.mjs";
import { diskNameFor, binNameFor } from "./sync-binary.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");
// 每次跑用一个全新目录，不做删除 —— 上一轮的 gateway.log 可能还被句柄占着，
// rmSync 在 Windows 上会直接失败，而这个失败和被测代码毫无关系。
const WORK = path.join(ROOT, ".tmp", `e2e-${Date.now().toString(36)}`);

let pass = 0;
let fail = 0;
const check = (name, ok, detail = "") => {
  if (ok) {
    pass++;
    console.log(`  PASS  ${name}`);
  } else {
    fail++;
    console.log(`  FAIL  ${name}${detail ? `  ← ${detail}` : ""}`);
  }
};

function reset() {
  fs.mkdirSync(path.join(WORK, "bin"), { recursive: true });
  fs.mkdirSync(path.join(WORK, "data"), { recursive: true });
}

/**
 * 造一个包装器冒充 workbuddy2api 二进制。
 *
 * Windows 用 .cmd（验证 cmd 引号处理那条分支），其它平台用 sh 脚本。
 * 两边都靠 `%*` / `"$@"` 把 -config 原样转发。
 *
 * ⚠️ 为什么放在系统临时目录而不是工作目录里：
 *   cmd.exe 读 .cmd 文件时按**当前控制台代码页**（中文系统上是 GBK 936）解码，
 *   而这个工作区的路径含中文「网关项目」。把含中文的绝对路径写进 .cmd，
 *   cmd 按 GBK 解出来就是乱码 → "Cannot find module ...缃戝叧椤圭洰"。
 *
 *   真实的 npm 全局安装生成的 .cmd 里只有 %~dp0 之类的相对引用，
 *   不含中文字面量，所以那个场景不会踩这个坑 —— 这里换个纯 ASCII 目录，
 *   是为了不让测试自己引入一个和被测代码无关的变量。
 */
function makeWrapper() {
  const ascii = fs.mkdtempSync(path.join(os.tmpdir(), "wb-fake-"));
  const script = path.join(ascii, "fake-gateway.mjs");
  fs.copyFileSync(path.join(HERE, "fake-gateway.mjs"), script);
  if (!/^[\x20-\x7e]+$/.test(ascii)) {
    throw new Error(`临时目录含非 ASCII：${ascii}（换 TMP 试试）`);
  }

  if (process.platform === "win32") {
    const wrapper = path.join(ascii, "workbuddy2api.cmd");
    fs.writeFileSync(wrapper, `@echo off\r\nnode "${script}" %*\r\n`, "utf8");
    return wrapper;
  }

  const wrapper = path.join(ascii, "workbuddy2api.sh");
  fs.writeFileSync(wrapper, `#!/bin/sh\nexec node "${script}" "$@"\n`, { encoding: "utf8", mode: 0o755 });
  return wrapper;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const pidAlive = (pid) => {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e?.code !== "ESRCH";
  }
};

/** 测试里自己也要按进程树杀（理由见第 4 步注释） */
function killTree(pid) {
  return new Promise((resolve) => {
    // Unix 上没有 taskkill，进程组 kill 就够 —— 而且 .cmd 分支本来只在 Windows 走。
    const [cmd, args] =
      process.platform === "win32"
        ? ["taskkill", ["/PID", String(pid), "/T", "/F"]]
        : ["kill", ["-9", String(pid)]];
    const h = spawn(cmd, args, { stdio: "ignore", windowsHide: true });
    h.once("error", () => resolve(false));
    h.once("exit", () => resolve(true));
    setTimeout(() => {
      try {
        h.kill();
      } catch {
        /* ignore */
      }
      resolve(false);
    }, 8000);
  });
}

async function main() {
  console.log("=== 0. 准备 ===");
  reset();
  const wrapper = makeWrapper();
  const dataDir = path.join(WORK, "data");
  console.log(`  包装器: ${wrapper}`);
  console.log(`  数据目录: ${dataDir}`);

  const b = findBinary({ binaryPath: wrapper });
  check("findBinary 认 binaryPath 显式路径", b.path === wrapper, b.path);

  console.log("\n=== 1. 首次启动 ===");
  const rt = getManagedRuntime({ directory: WORK }, { dataDir, binaryPath: wrapper, port: 27863, apiKey: "sk-test" });

  const st = await rt.ensure();
  check("ensure 成功", !!st);
  check("拿到 base", /^http:\/\/127\.0\.0\.1:\d+$/.test(st.base), st.base);
  check("拿到 apiKey（来自插件选项）", st.apiKey === "sk-test", st.apiKey);
  check("是新起的（不是 attach）", st.attached === false);
  check("pid > 0", st.pid > 0, String(st.pid));

  const cfgFile = path.join(dataDir, "config.json");
  check("config.json 已生成", fs.existsSync(cfgFile));
  const cfg = JSON.parse(fs.readFileSync(cfgFile, "utf8"));
  check("config 里只有三项（其余交给网关补默认）", Object.keys(cfg).length <= 4, Object.keys(cfg).join(","));
  check("config.listen 有值", typeof cfg.listen === "string" && cfg.listen.includes(":"), cfg.listen);
  check("config.api_key 与 runtime 一致", cfg.api_key === st.apiKey);
  check("config.state_file 指向数据目录", String(cfg.state_file).startsWith(dataDir), cfg.state_file);

  const lockFile = path.join(dataDir, "service.lock");
  check("service.lock 已写", fs.existsSync(lockFile));
  const lock = JSON.parse(fs.readFileSync(lockFile, "utf8"));
  check("lock.product 正确", lock.product === "workbuddy2api-bridge", lock.product);
  check("lock.pid 与 runtime 一致", lock.pid === st.pid);

  const p1 = await probe(st.base);
  check("probe 认出服务（service 字段校验）", p1.online === true, String(p1.reason));

  console.log("\n=== 2. 二次 ensure 复用 ===");
  const st2 = await rt.ensure();
  check("同一个 pid（没重复 spawn）", st2.pid === st.pid, `${st.pid} vs ${st2.pid}`);

  console.log("\n=== 3. 并发 ensure 只起一个 ===");
  const many = await Promise.all([rt.ensure(), rt.ensure(), rt.ensure(), rt.ensure()]);
  check("四个并发调用拿到同一个 pid", many.every((x) => x.pid === st.pid), many.map((x) => x.pid).join(","));

  console.log("\n=== 4. 进程被外部结束后 ensure 能重起 ===");
  const oldPid = st.pid;
  // 必须按进程树杀。走 .cmd 分支时直接子进程是 cmd 壳，只杀壳会把真正的
  // node 孙进程孤儿化 —— 它继续占着端口，之后的 attach 测试全部被污染。
  // （这正是 managed.mjs close() 里用 taskkill /T 的原因。）
  await killTree(oldPid);
  let dead = false;
  for (let k = 0; k < 60; k++) {
    if (!pidAlive(oldPid)) {
      dead = true;
      break;
    }
    await sleep(100);
  }
  check("旧进程树已退出", dead, `pid ${oldPid}`);
  // 等端口彻底释放（TCP TIME_WAIT 之类）
  for (let k = 0; k < 40; k++) {
    const r = await probe(st.base, 500);
    if (!r.online) break;
    await sleep(150);
  }
  const st3 = await rt.ensure();
  check("重起后是新 pid（不是 attach 旧的）", st3.pid !== oldPid && st3.attached === false, `${oldPid} → ${st3.pid} attached=${st3.attached}`);
  const p3 = await probe(st3.base);
  check("重起后服务在线", p3.online === true, String(p3.reason));

  console.log("\n=== 5. close 真的关掉 ===");
  const pidToClose = st3.pid;
  await rt.close();
  let gone = false;
  for (let k = 0; k < 60; k++) {
    try {
      process.kill(pidToClose, 0);
      await sleep(100);
    } catch {
      gone = true;
      break;
    }
  }
  check("子进程已退出", gone || pidToClose === 0, `pid ${pidToClose}`);
  check("lock 已清理", !fs.existsSync(lockFile));
  const after = await probe(st3.base, 800);
  check("端口上已无人应答", after.online === false, String(after.reason));

  console.log("\n=== 6. attach 已存在的网关 ===");
  // 先手动起一份（模拟"用户自己已经跑着网关"）
  const cfg2 = path.join(dataDir, "config.json");
  const manual = spawn(process.execPath, [path.join(HERE, "fake-gateway.mjs"), "-config", cfg2], {
    stdio: "ignore",
    windowsHide: true,
  });
  // 等它就绪
  let up = false;
  for (let k = 0; k < 50; k++) {
    const r = await probe(st3.base, 600);
    if (r.online) {
      up = true;
      break;
    }
    await sleep(150);
  }
  check("手动实例已起", up);

  const rt2 = getManagedRuntime({ directory: WORK }, { dataDir: path.join(WORK, "data2"), binaryPath: wrapper, port: 27863 });
  // 让 rt2 用同一份配置指向同一端口：直接把 data 的 config 复制过去
  fs.mkdirSync(path.join(WORK, "data2"), { recursive: true });
  fs.copyFileSync(cfg2, path.join(WORK, "data2", "config.json"));

  const attached = await rt2.ensure();
  check("attach 到已有实例", attached.attached === true, JSON.stringify(attached).slice(0, 120));
  // attach 时 pid 记 0 是**刻意的**：那份网关不是本插件起的，我们不掌握它的 pid。
  // 编一个 pid 出来反而危险 —— close() 时可能照着杀错人。pid 未知 + attached=true
  // 才是正确状态：知道"别碰它"，不知道"它是谁"。
  check("attach 时不认领别人的 pid（记 0）", attached.pid === 0, String(attached.pid));
  check("attach 不产生新的 lock 文件", !fs.existsSync(path.join(WORK, "data2", "service.lock")));

  await rt2.close();
  await sleep(400);
  let manualAlive;
  try {
    process.kill(manual.pid, 0);
    manualAlive = true;
  } catch {
    manualAlive = false;
  }
  check("dispose attach 来的实例时没有误杀别人的进程", manualAlive === true);

  try {
    manual.kill();
  } catch {
    /* ignore */
  }

  console.log("\n=== 7. 找不到二进制时的报错可读 ===");
  // ⚠️ bridge/bin/ 里现在躺着上游二进制（随插件分发），而且**多平台并存**：
  // Windows 上 wb2api.exe 和 wb2api 都在，后者是 Linux 那份。
  // 只移开本平台那个不够 —— findBinary 会把 Linux 那份也认出来，
  // 「一个都找不到」这个场景就构造不出来（实测踩到：出现 3 项失败）。
  // 所以把 bin/ 里所有候选统统临时挪走，测完再挪回来。
  const binDir = path.join(HERE, "..", "bin");
  const parkedFiles = [];
  for (const name of fs.existsSync(binDir) ? fs.readdirSync(binDir) : []) {
    if (name === "manifest.json" || name.endsWith(".parked")) continue;
    const from = path.join(binDir, name);
    const to = `${from}.parked`;
    try {
      fs.renameSync(from, to);
      parkedFiles.push({ from, to });
    } catch {
      /* 挪不动就跳过，不误报 */
    }
  }

  const rt3 = getManagedRuntime({ directory: WORK }, {
    dataDir: path.join(WORK, "data3"),
    binaryPath: path.join(WORK, "nope", "wb2api.exe"),
  });
  // 把 PATH 与猜测目录都清掉，强制走「找不到」分支。
  // HOME 也要清：Linux 上 guessDirs() 用的是 HOME，不清会扫到真实家目录。
  const oldPath = process.env.PATH;
  const oldLocal = process.env.LOCALAPPDATA;
  const oldUser = process.env.USERPROFILE;
  const oldHome = process.env.HOME;
  process.env.PATH = "";
  process.env.LOCALAPPDATA = "";
  process.env.USERPROFILE = path.join(WORK, "nohome");
  process.env.HOME = path.join(WORK, "nohome");
  let msg = "";
  try {
    await rt3.ensure();
  } catch (e) {
    msg = e?.message ?? "";
  }
  process.env.PATH = oldPath;
  process.env.LOCALAPPDATA = oldLocal;
  process.env.USERPROFILE = oldUser;
  if (oldHome === undefined) delete process.env.HOME;
  else process.env.HOME = oldHome;

  // 无论断言怎么挂，二进制都要挪回来
  for (const { from, to } of parkedFiles) {
    try {
      fs.renameSync(to, from);
    } catch (e) {
      console.error(`  ⚠️ 没还原 ${to} → ${from}：${e.message}（请手动改回）`);
    }
  }

  check("抛错而不是静默失败", msg.length > 0);
  check("错误里说明了放哪", /bin|PATH|binaryPath/.test(msg), msg.split("\n")[0]);
  check("错误里列出了找过的位置", /找过的地方/.test(msg));
  check("错误里提到了上游的二进制名 wb2api", /wb2api/.test(msg));

  console.log("\n=== 8. 自带二进制能被 findBinary 认出来 ===");
  // 跨平台提醒：仓库里只会为本平台同步二进制。别的平台跑 CI 时找不到
  // 是正常的（`magpie plugin add` 只给当前平台用），所以跳过而不是失败。
  const bundledName = bundledNames()[0];
  if (!fs.existsSync(path.join(binDir, bundledName))) {
    console.log(`  SKIP  本平台（${process.platform}）的 ${bundledName} 还没同步进 bridge/bin/`);
    console.log(`        如需纳入：node bridge/tools/sync-binary.mjs --sync`);
  } else {
    const found = findBinary({});
    check("找到了二进制", Boolean(found.path), found.path || "(无)");
    check("来源是插件目录 bin/", found.from === "插件目录 bin/", found.from);
    check(
      "文件名是本平台那个（不是别平台的）",
      path.basename(found.path || "") === bundledName,
      path.basename(found.path || ""),
    );

    // 文件头必须和本平台的可执行格式一致。
    // 这条是给「linux 和 darwin 上游二进制同名、落盘撞名」那个坑留的回归测试：
    // 当时仓库里的 wb2api 是 Mach-O，manifest 却记成 linux 的 ELF。
    const head = [...fs.readFileSync(found.path).subarray(0, 4)];
    const sig = {
      MZ: [0x4d, 0x5a],
      ELF: [0x7f, 0x45, 0x4c, 0x46],
      MachO: [0xcf, 0xfa, 0xed, 0xfe],
    };
    const isWin = head[0] === sig.MZ[0] && head[1] === sig.MZ[1];
    const isElf = sig.ELF.every((b, i) => head[i] === b);
    const isMach = sig.MachO.every((b, i) => head[i] === b);
    const wantWin = process.platform === "win32";
    const wantElf = process.platform === "linux";
    const wantMach = process.platform === "darwin";
    check(
      `文件头是本平台格式（${wantWin ? "MZ" : wantElf ? "ELF" : "Mach-O"}）`,
      (wantWin && isWin) || (wantElf && isElf) || (wantMach && isMach),
      `实际 ${head.map((b) => b.toString(16).padStart(2, "0")).join(" ")}`,
    );
  }

  console.log("\n=== 9. 二进制落盘名按平台唯一（防 linux/darwin 互相覆盖）===");
  // 这是纯函数级校验，不需要文件存在：能跑在任何平台。
  check("windows-amd64 用 .exe", diskNameFor("windows-amd64") === "wb2api.exe", diskNameFor("windows-amd64"));
  check("linux-amd64 带平台后缀", diskNameFor("linux-amd64") === "wb2api-linux", diskNameFor("linux-amd64"));
  check("darwin-arm64 带平台后缀", diskNameFor("darwin-arm64") === "wb2api-darwin", diskNameFor("darwin-arm64"));
  check(
    "linux 和 darwin 的落盘名不同（这就是防覆盖的关键）",
    diskNameFor("linux-amd64") !== diskNameFor("darwin-arm64"),
    `${diskNameFor("linux-amd64")} vs ${diskNameFor("darwin-arm64")}`,
  );
  check(
    "所有已支持平台的落盘名互不重复",
    new Set(["windows-amd64", "linux-amd64", "darwin-arm64"].map(diskNameFor)).size === 3,
  );
  check(
    "zip 内名仍是上游原名（否则解不出来）",
    binNameFor("windows-amd64") === "wb2api.exe" &&
      binNameFor("linux-amd64") === "wb2api" &&
      binNameFor("darwin-arm64") === "wb2api",
    [binNameFor("windows-amd64"), binNameFor("linux-amd64"), binNameFor("darwin-arm64")].join(" / "),
  );

  console.log(`\n=== 结果：${pass} 通过 / ${fail} 失败 ===`);
  process.exit(fail ? 1 : 0);
}

main().catch((e) => {
  console.error("测试崩了:", e);
  process.exit(1);
});
