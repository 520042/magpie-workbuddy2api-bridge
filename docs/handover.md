# 交接说明（给接手的人 / 下一个 AI）

> 这份文档是**自包含**的。读完它你不需要翻聊天记录、不需要问原作者，
> 就能知道：这个仓库现在有什么、为什么这么做、哪些坑已经踩过、下一步该干什么。
>
> 最后更新：2026-12-21 · 对应提交见本文末尾「变更记录」

---

## 0. 三十秒版本

这个仓库里其实是**两个并列的 Magpie 插件实现**，互不干扰，装哪个由用户决定：

| | 根目录 `index.mjs` | `index.mjs` |
|---|---|---|
| 名字 | 重写版（rewrite） | 桥接版（bridge） |
| 做法 | 用 JS 把 WorkBuddy 上游协议整套重写进插件 | 让 Go 网关 `workbuddy2api` 照常跑，插件只做薄壳转发 |
| 代码量 | 553 行 + `lib/` 约 40 个模块 | 742 行 + `managed.mjs` 749 行 |
| 模型从哪来 | 插件自己实现上游调用 | 直通网关 `/v1` |
| 积分从哪来 | 插件自己算三个接口 | 读网关 `GET /status` 的 `credits` 块 |
| 原项目面板 | 无 | `auth.action("console")` → 打开网关 `/panel/` |
| 状态 | 可用，59 项测试全过 | **近期工作重点**，40 + 31 项测试全过 |

**如果你只想改一个东西**：先确认改的是哪一套。90% 的近期改动都在仓库根目录。

---

## 1. 这个项目到底在干什么

### 1.1 背景

用户有一台 Windows 机器，跑着两个开源项目：

- **`misakano7545/workbuddy2api-panel`** —— Go 写的独立网关 + Web 面板。
  它维护一个 WorkBuddy 账号池，对外暴露 OpenAI 兼容的 `/v1/chat/completions`，
  自带账号轮换、SSE 转发、重试、冷却、签到、积分统计。有 `/panel/` 管理界面。
- **`xiaofan6ya/MiraiHub`** —— Python 聚合网关，思路类似。

用户想要的是：**在 Magpie 里直接用上这个网关**（Magpie 是个 AI 客户端，插件机制基于钩子）。

### 1.2 用户提的两条硬需求

1. **模型能接入** —— Magpie 的 Models 列表里要出现网关提供的模型，选中后能真的聊天。
2. **首页能读到总积分** —— Magpie 的 provider 卡片上要显示 WorkBuddy 账号池的剩余积分。

### 1.3 用户提的第二条约束（很关键）

> 「尽量不要影响原项目，这样原项目升级的时候，我这边能够同步更新插件。」

这句话决定了整个架构。它排除了"把 Go 代码改一改"和"把逻辑抄进插件"两条路，
只剩下**桥接**：原项目当后台跑，插件只认它那几条 HTTP 接口。

### 1.4 用户提的第三条要求（最近的）

> 「`magpie-our-free-model` 你看一下人家这个项目是怎么做的？
> 为什么点击登录之后就可以直接跳转，而不需要我重新启动这个网关项目？」

这条催生了 `managed.mjs` —— **托管启动**。答案在第 4 节。

---

## 2. 参考项目 `mu-zi-lee/magpie-our-free-model` 教会了什么

这是用户点名要参考的项目。它做了三件本仓库都照做了的事：

### 2.1 薄壳 + 保留原项目入口

插件不重写业务，只做三件事：声明 provider、转发请求、读一个状态接口。
原项目的管理界面**原样保留**，通过 `auth.action` / `keysUrl` 暴露给用户点。

### 2.2 「点登录」就是「启动服务」

参考项目 `src/managed.mjs` 里的登录项长这样：

```js
methods: [{
  type: 'oauth',
  label: '启用模型 / 打开账号管理控制台',
  authorize: () => authorizeConsole(),
}]
```

而 `authorizeConsole()` 第一句就是 `runtime.command('console')` —— 也就是 `ensure()`。

**结论：「点登录」和「启动服务」是同一个动作。** 用户不需要先自己去把网关跑起来。

### 2.3 `type: "oauth"` 和 `type: "api"` 的行为差异（重要）

这是本仓库踩过的最贵的坑之一。从插件宿主源码实测：

| 登录项类型 | 宿主行为 |
|---|---|
| `type: "api"` | 只弹一个输入框存 key。`authorize()` **仅当**该项带 `prompts`（含 `type:"password"`）时才会被调用（`keyAsked()` 判定） |
| `type: "oauth"` | 宿主**一定**调 `authorize()`，把返回的 `{url}` 交给系统浏览器打开，然后等 `callback()` |

所以想让"点一下就跳转"，**必须用 `type: "oauth"`**，用 `api` 类型怎么配都不会跳。

### 2.4 `authorize()` / `callback()` 的返回契约

```js
// authorize() 返回
{ url, method, instructions, callback }
// 宿主处理后得到 { ok, session, parallel, url, instructions, method, opened }
// 若返回 { type:"failed", error } → 走失败分支

// callback() 必须返回含 key 或 refresh 的 success，
// 否则宿主报错：`${provider}'s sign-in gave nothing to keep`
```

`index.mjs` 里 `authorizeConsole()` 的 `callback` 返回的是
`{ type:"success", key:"managed" }` —— `"managed"` 只是个**标记**，不是网关密钥，
表示"这个账号是通过托管方式启用的"。真正的 `api_key` 每次现从 `config.json` 读。

---

## 3. 架构

```
┌─────────────┐   ① config/auth/usage/models 钩子    ┌──────────────────┐
│   Magpie    │ ────────────────────────────────────► │ index.mjs │
│  (Bun 宿主) │                                        │   （薄壳 742 行）│
└─────────────┘                                        └────────┬─────────┘
       │                                                        │
       │ ② loader() 返回 { baseURL, apiKey }                     │ ③ 需要时
       │    之后所有请求由 Magpie 直接发出                        │    spawn / attach
       ▼                                                        ▼
┌──────────────────────────────────────┐            ┌────────────────────┐
│  workbuddy2api（Go 二进制，本机）      │ ◄───────── │ managed.mjs │
│  /v1/chat/completions  /v1/models     │   探活      │  （托管启动 749 行）│
│  /status  /panel/  /healthz           │            └────────────────────┘
└───────────────┬──────────────────────┘
                │ 账号池 / SSE / 重试 / 冷却 / 签到
                ▼
        WorkBuddy 上游（腾讯）
```

**为什么插件能这么薄**：`loader()` 只要返回 `{ baseURL, apiKey }` 就够了，
Magpie 自己会往那个地址发请求。插件**不覆盖 `fetch`** —— 所以 SSE、工具调用、
图片、多模态全部原样工作，零风险。

---

## 4. 托管启动（`managed.mjs`）—— 近期工作的核心

### 4.0 二进制从哪来（2026-12-21 新增）

**插件自带二进制了，用户不用自己去下载。**

```
bin/
├── wb2api.exe          16.8MB  上游 v2026.12.19.1002 (windows-amd64, PE/MZ)
├── wb2api-linux        16.3MB  上游 v2026.12.19.1002 (linux-amd64, ELF)
├── wb2api-darwin       15.4MB  上游 v2026.12.19.1002 (darwin-arm64, Mach-O)
└── manifest.json               来源 release、sha256、落盘文件名、同步时间
```

三个平台都已入库。

#### ⚠️ 为什么三个平台的二进制名字不一样

**这是本目录最重要的一个约定，改动前务必读完。**

上游 zip 里 Linux 和 macOS 的二进制**都叫 `wb2api`**（只有 Windows 带 `.exe`）。
如果都落成 `bin/wb2api`，那么谁后写谁赢 —— 2026-12-21 真的踩到了：

- `sync-binary.yml` 按 `windows-amd64 → linux-amd64 → darwin-arm64` 顺序跑
- linux 先写入 `wb2api`（ELF），darwin 后写入同名文件（Mach-O），**覆盖**
- 但 `manifest.json` 里 `linux-amd64.sha256` 记的是 ELF 的哈希
- 于是：CI 的完整性校验必挂；Linux 用户 clone 下来执行 → `Exec format error`

修法是按平台分名，`sync-binary.mjs` 的 `diskNameFor()` 是**唯一来源**：

| 平台 | 落盘名 | 上游 zip 内名 |
|---|---|---|
| `windows-amd64` | `wb2api.exe` | `wb2api.exe` |
| `linux-amd64` | `wb2api-linux` | `wb2api` |
| `darwin-arm64` | `wb2api-darwin` | `wb2api` |

三处必须保持一致，改一处就要改三处：
1. `sync-binary.mjs` 的 `diskNameFor()` / `binNameFor()`（写入方）
2. `managed.mjs` 的 `bundledNames()`（查找方，顺序 = 优先级）
3. `verify.yml` 的「自带二进制完整性」步骤（校验方，还查文件头魔数）

旧的裸名 `wb2api` / `wb2api.exe` 仍作为兜底候选留在 `bundledNames()` 里，
让早期同步过的工作副本还能直接用；但 `sync-binary.mjs` 不再生成它们。

**CI 会校验魔数**（`MZ` / `ELF` / `Mach-O`），平台串了直接报错，
不会再出现「sha256 对得上但格式不对」这种静默错误。

**跨平台注意**：某个平台没入库时，CI 在它上面跑测试会 `SKIP`
「自带二进制」相关断言而不是 FAIL —— 因为 `magpie plugin add`
只会给当前平台用，缺别的平台不算 bug。

`tools/sync-binary.mjs` 是同步器，零依赖（自己解 ZIP）：

```sh
node tools/sync-binary.mjs              # 只查，有新版退出码 20
node tools/sync-binary.mjs --sync       # 下载 + 校验 + 替换
node tools/sync-binary.mjs --sync --platform linux-amd64
node tools/sync-binary.mjs --json       # 给 CI 用
```

**为什么不是简单 curl 一下就完事**，三个坑：

1. **资产名带版本号**（`wb2api-panel-2026.12.19.1002-windows-amd64.zip`），
   按名字比对永远「有差异」。唯一可靠判据是**解压后二进制的 sha256**，
   记在 `manifest.json` 里。
2. **Node 22 的 fetch 不读代理环境变量**。本机有 `HTTPS_PROXY` 时，
   `api.github.com` 能通但 `release-assets.githubusercontent.com` 直接
   `fetch failed / ECONNRESET`；同一台机器 `curl` 却是 200 + 6.5MB。
   → 脚本检测到代理就**优先用 curl**，否则先 fetch，失败自动换另一条。
3. **Windows 自带 `tar` 解不了 zip**（实测 `This does not look like a tar archive`），
   `unzip` 又常常不在。→ 用 Node 内置 `zlib` 自己解 stored/deflate，
   已验证与系统 `unzip` 结果**逐字节一致**（sha256 `3d53acdb…` 两边相同）。

**自动化**：`.github/workflows/sync-binary.yml` 每天 UTC 19:41（北京 03:41）
跑一次，有新版就下载、校验、提交进 `bin/`。也可手动触发并指定平台。
和 `upstream-sync.yml` 的分工：那个盯**源码契约**（字段名/路由变了要人看代码），
这个盯**发布产物**（exe 变了直接换文件）。

### 4.0.1 ⚠️ `.gitattributes` 必须保护二进制

这是个会造成「静默损坏」的坑：

```gitattributes
**      text eol=lf     # ← 这条会把 .exe 当文本做换行转换
bin/**  binary          # ← 所以必须有这条，且在它之后
*.exe          binary
```

git 取**最后一条匹配**的属性，所以 `bin/**  binary` 必须写在
`**  text eol=lf` 之后。否则 exe 提交/检出一次就坏一次，
表现为「插件说找不到二进制」或「一启动就退出」。

`verify.yml` 里有一条专门的step 校验这一点（重新算 sha256 与 manifest 比对）。

### 4.1 要解决的问题

用户点「启用模型」时，如果网关没在跑，怎么办？

- 让他自己去开一个终端敲命令？体验差，而且他不知道二进制在哪。
- 插件替他 spawn 一个？那就得管：找二进制、选端口、写配置、等就绪、
  判断"是不是已经有一个在跑了"、退出时收掉、多实例互斥……

`managed.mjs` 就是干这些的。对外只暴露一个方法：

```js
const runtime = getManagedRuntime(input, { dataDir, binaryPath, port });
await runtime.ensure();     // → { base, apiKey, attached, pid, configPath }
await runtime.peekConfig(); // → { base, apiKey, configPath }（只读文件，不 spawn）
await runtime.restart();    // → 同 ensure
await runtime.dispose();    // 收掉自己起的进程，attach 来的不动
```

### 4.2 `ensure()` 的三态

```js
// ① 本进程已经起过 → 直接复用
// ② 正在起（pending）→ 复用同一个 Promise，避免并发 spawn 出两个
// ③ 磁盘上有 service.lock 且 pid 还活着 → attach（不抢锁、不 spawn）
// ④ 都没有 → 真的 spawn
```

第 ③ 态是重点：**attach 时 `pid` 记为 `0`**（不知道是谁的进程），
所以 `close()` 时不会照着这个 pid 去杀 —— 避免把用户自己手动跑的网关杀掉。

### 4.3 就绪判据：看 `/healthz` 的 `service` 字段，不看状态码

网关的 `internal/server/handler.go` 里有一行：

```go
const ServiceName = "workbuddy2api"
```

作者的原注释：

> 「宿主（如 workbuddy-switch 托管网关子进程）探测同端口的旧服务/其他服务时，
> 对方即使返回 2xx 也不带本标识，宿主据此可识别"假成功"。」

这个字段同时从响应体 `service` 和响应头 `X-Service` 透出。

**为什么不能只看状态码**：`/healthz` 在**没有可用账号**时返回 **503**。
如果按"2xx = 就绪"判断，账号全冷却时会误判成"起不来"，然后无限重启。

所以 `probe()` 的判据是：

```js
const service = json?.service ?? res.headers.get("x-service") ?? "";
if (service === SERVICE_NAME) return { online: true, status: res.status, body: json };
return { online: false, reason: `${base} 上的服务不是 ${SERVICE_NAME}...` };
```

**在线 = 是 workbuddy2api**，跟 HTTP 状态码无关。

### 4.4 配置文件写哪些键（以及为什么不写 `auth_dir`）

首次启动时 `ensureConfig()` 只写三项：

```js
const config = {
  listen,                                          // "127.0.0.1:7863"
  api_key,                                         // "sk-" + 18 字节 base64url
  state_file: path.join(dataDir, "state.json"),
};
```

**刻意不写 `auth_dir`。** 因为网关的 `defaultAuthDir()` 在 Windows 上会返回
`%APPDATA%\workbuddy2api` —— 用户可能在那里已经有账号了。写了 `auth_dir`
等于把数据目录指到插件这边，**用户的账号就"丢了"**（其实还在，但网关看不见）。

这是"不影响原项目"原则的具体体现：插件复用原项目的数据，不复制、不搬迁。

### 4.5 数据目录布局

```
<magpie 设置目录>/workbuddy-bridge/
├── config.json       # listen / api_key / state_file（网关读它）
├── state.json        # 网关的运行时状态（账号池、积分快照等）
├── service.lock      # { pid, base, at } —— 谁起的、在哪个端口
└── gateway.log       # stdout/stderr（超过 4MB 轮转为 gateway.log.1）
```

`<magpie 设置目录>` 在 Windows 上是 `%LOCALAPPDATA%\magpie` 或 `~/.config/magpie`，
由 `magpieConfigRoot(input)` 从宿主传入的 `input` 里解析，解析不出来才退化到
`os.homedir()`。

### 4.6 找二进制的顺序

`findBinary(options)` 依次尝试：

1. `options.binaryPath`（用户在插件选项里显式指定）
2. `bin/workbuddy2api.exe`（用户自己丢进来的地方，已在 `.gitignore`）
3. `PATH`（自己扫 `process.env.PATH.split(path.delimiter)`，不起 `where`/`which`
   —— 子进程调用在 Windows 上又慢又容易挂）
4. 几个猜测目录：`%LOCALAPPDATA%\Programs\workbuddy2api`、`%LOCALAPPDATA%\workbuddy2api`、
   `~/workbuddy2api`、`~/Downloads/workbuddy2api`

找不到时抛的错误里**列出所有找过的位置** —— 用户看一眼就知道该放哪。
这一条有测试断言覆盖（`test-managed.mjs` 场景 7）。

---

## 5. 积分窗口怎么映射（这里有个反直觉的坑）

网关 `GET /status` 返回的 `credits` 块语义（作者注释原文）：

| 字段 | 含义 |
|---|---|
| `available` | 健康/冷却/暂停号可用积分（禁用号已是 0） |
| `snapshot` | 含禁用号的快照 |
| `quota` | 可用号总额度 |
| `by_realm` | 按 `cn` / `global` 分桶 |
| （作者原话） | 「外部集成不必自己遍历 accounts 再求和」 |

### 5.1 坑：`aside: true` **不会**让窗口不画百分比

最初的错误假设：`aside: true` 的窗口只显示数字。**错。**

实测（插件宿主 CLI）：CLI 对**每一个**窗口都算"用了百分之几"，
**没有 `limit` 就是 0%**。所以「可用额度 0% (5,420 可用)」读起来
像"额度用光了"，语义正好反了。

### 5.2 正确写法

| 想展示什么 | 用什么字段 |
|---|---|
| 有分母、要进度条 | `amount` + `limit`（Magpie 自算百分比） |
| **纯绝对值、不要百分比** | `balance` + `balanceText`（余额语义，不参与百分比渲染） |

`index.mjs` 的 `windowsFromStatus()` 现在的做法：

| 窗口 | 字段 | 效果 |
|---|---|---|
| 总积分（主卡 `group:true`） | `amount` + `limit` | `77% (5,420 / 7,000 credits)` |
| 可用额度 | `balance` + `balanceText` | `5,420 可用` |
| 国内域 / 国际域 | `amount` (+ `limit` 如有) | `5,420 可用 / 7,000` |
| 含禁用号快照 | `balance` + `balanceText` | `6,120 总量 · 700 已不可用` |
| 账号 | `balance` + `balanceText` | `共 4 · 正常 2 · 冷却 1 · 停用 1` |

### 5.3 真实输出（`magpie quota wbbridge`）

```
总积分        77% (5,420 / 7,000 credits)
可用额度      5,420 可用
国内域        77% (5,420 / 7,000 credits)
国际域        0 可用
含禁用号快照  6,120 总量 · 700 已不可用
账号          共 4 · 正常 2 · 冷却 1 · 停用 1
  ▸ 打开网关面板 · 刷新积分 · 重启网关
```

---

## 6. 已验证和未验证（别把未验证的当已完成）

### 6.1 已实测通过（有真实输出）

- `tools/test-managed.mjs` —— **31 项通过 / 0 失败**。7 组场景：
  首次启动、二次 ensure 复用、四并发只起一个、进程树被杀后重起、
  close 真关 + lock 清理 + 端口释放、attach 已有实例（不误杀）、找不到二进制时报错可读。
- `tools/test-hooks.mjs` —— **40 项通过 / 0 失败**。自带假网关，不依赖外部服务。
- `node --test test/*.test.mjs` —— **59 项通过 / 0 失败**（根目录重写版）。
- 真实 Magpie 端到端（对着**假网关**）：
  - `magpie plugin login wbbridge` → 列出两项登录方式
  - 选「启用模型 / 打开账号管理面板」→ 输出 `网关已在 http://127.0.0.1:7863 就绪` + 真实 `sk-` 密钥 + `✓ signed in`
  - `magpie providers` → `● signed in as API key  2 of 2 models · fetched just now`
  - `magpie quota wbbridge` → 见 §5.3
- 白名单复刻校验：`keysUrl` 是 `http://127.0.0.1:7863/panel/`（通过 `keysUrlOf()` 校验）；
  `icon` 是 710 字节的 `data:image/svg+xml`（通过 `iconOf()` 校验，本地路径会被丢弃）。

### 6.2 **已实测通过真实二进制**（2026-12-21 晚补测）

之前所有托管测试都用假网关，现在补上了真二进制验证。

**二进制来源**：用 `tools/sync-binary.mjs` 从上游 release 下载
（`wb2api-panel-2026.12.19.1002-windows-amd64.zip`，资产 sha256 与官方一致
`f818e904…9801`），解压后 `wb2api.exe` 入库到 `bin/`。

**端到端实测结果**（`managed.mjs` 直接拉起真 exe）：

| 检查项 | 结果 |
|---|---|
| `findBinary()` 能否找到 | ✅ `bin/wb2api.exe`，来源「插件目录 bin/」 |
| 端口冲突时顺延 | ✅ 7863 被占 → 自动用 **7864** |
| `ensure()` 首次 spawn | ✅ pid 18912，`attached: false` |
| `ensure()` 二次调用 | ✅ 同一 pid，没重复起 |
| `/healthz` 判据 | ✅ **HTTP 503 但 `service: workbuddy2api`** → 正确识别 |
| `/status` | ✅ 200，`credits: {available:0, by_realm:{}, quota:0, snapshot:0}` |
| `/v1/models` | ✅ 200，但 `data: []` ← **这就是 `0 models` 的根因** |
| 错 key | ✅ 401 |
| `dispose()` | ✅ 进程退出、端口释放、lock 清理 |

**`0 models` 之谜解开了**：网关没有账号时 `/v1/models` 返回
`{"data":[],"object":"list"}`。不是插件 bug，是空账号池的正常表现。
在面板里加账号即可。

**`/healthz` 503 也被证实**：无账号时该接口返回 503 + `service` 字段，
所以「看状态码判就绪」一定会误判，必须看 `service`。

### 6.3 仍未验证

1. **真实账号下的模型列表**：需要你在面板里登录一个 WorkBuddy 账号，
   然后 `magpie providers` 应显示 `N of N models`、`magpie quota` 显示真实积分。
   代码路径已全部验证，只差真实凭据。
2. **macOS / Linux 平台**：`managed.mjs` 写了 Unix 分支（`kill` 而不是 `taskkill`），
   `sync-binary.mjs` 也能下这两个平台的包，但**只在 Windows 上跑过**。

---

## 7. 踩过的坑（按痛苦程度排序，别再踩）

### 7.1 `cmd /d /s /c` 的引号要包两层

用 `spawn` 起 `.cmd` 时，路径含空格会报「文件名、目录名或卷标语法不正确」。
实测四种写法，只有这一种能过：

```js
const spawnArgs = ["/d", "/s", "/c", `""${binary.path}" -config "${cfg.configPath}""`];
spawn(spawnCmd, spawnArgs, { windowsVerbatimArguments: true, /* ... */ });
```

原因：`/s` 让 cmd 剥掉最外层一对引号，所以必须自己多包一层。
而且 `/s` **只在该串以引号开头时生效**。

### 7.2 `.cmd` 文件里不能出现中文路径

`cmd.exe` 按**当前控制台代码页**解码 `.cmd` 文件（中文系统是 GBK 936）。
这个工作区路径含中文「网关项目」，把含中文的绝对路径写进 `.cmd`，
cmd 按 GBK 解出来就是乱码 → `Cannot find module '...\缃戝叧椤圭洰\...'`。

**修法**：测试改在 `os.tmpdir()` 造纯 ASCII 目录，并断言 `/^[\x20-\x7e]+$/`。
真实 npm 生成的 `.cmd` 只用 `%~dp0`，不会踩这个坑。

### 7.3 Windows 上必须按**进程树**收进程

走 `.cmd` 分支时，`child.pid` 是 `cmd.exe`，**真正监听端口的是它 fork 出来的孙进程**。
`kill(cmd.pid)` 只杀掉壳，孙进程被孤儿化后继续占着端口。

表现：「插件说已关闭，但端口上还有人应答」，下次启动直接 bind 失败。

**修法**：`taskkill /PID <pid> /T /F`，8 秒兜底，结束后再校验一次 `pidAlive(pid)`。
测试脚本自己的清理也必须按进程树，否则会污染后续的 attach 测试。

### 7.4 Node 对 `spawn` `.cmd` / `.bat` 会 `EINVAL`

CVE-2024-27980 之后 Node 加了这个限制。必须显式经 `cmd.exe` 起（见 7.1）。

### 7.5 `fs.rmSync` 在本机沙箱会被拦

`[safe-delete] 操作失败`。所以测试**每次用全新目录**
（`e2e-${Date.now().toString(36)}`），**不删旧目录**。旧目录已在 `.gitignore` 里。

### 7.6 `ensureConfig()` 必须 async

`pickListen()` 需要 `await portFree()` 试探端口。最初写成同步的，导致
`socket` 检测没结果。调用点全部加了 `await`，`peekConfig()` 也是 async。

### 7.7 手动模式绝不能去 spawn

最初的 `ensureGateway()` 把托管分支写在前面，导致用户填了
`http://另一台机器:7863  sk-xxx` 时，插件仍在本机 spawn 二进制，
报「没找到 workbuddy2api.exe」—— 明明地址是通的。

**修法**：先判 `ep.manual || !cfg.autoStart`，走纯探活。
用户可能连的是另一台机器 / 反代 / 容器，在本机 spawn 毫无意义。

连带 bug：`endpointFor()` 一开始没把 `manual` 字段传出来，修了 `ensureGateway()`
也不生效。三处 return 都得补。

### 7.8 端口顺延只在**新建配置**时做

`pickListen()` 从 `options.port || 7863` 起顺延最多 20 个端口。
**已有配置不悄悄改** —— 用户可能已经把网关地址写进了别的工具。

---

## 8. 一个必须如实说明的限制：面板是 bearer-only

网关的面板鉴权在 `ServeHTTP` 里统一拦截：

- 非 `publicPanelPaths`（`/panel/`、`/panel/theme.js`、`/panel/app.js`）一律 `httpauth.VerifyBearer(r, apiKey)`
- **没有 cookie 会话**。前端把 key 存 `localStorage['wb2api.key']`，请求时带 `Authorization: Bearer`

所以浏览器**第一次进面板一定会弹密钥门**。

参考项目 `magpie-our-free-model` 是怎么过的？它有个 `createConsoleHandoff()`：
生成一次性票据（10 分钟、`crypto.randomBytes(32).toString('base64url')`），
收到 GET 后 `POST /api/management/session` 用 `forwardKey` 换 `set-cookie`，再 303 跳控制台。

**本仓库不走这条路**，因为那需要改原项目加一个接口 —— 违反「不影响原项目」。
现在的做法是把 key 明确写在 `instructions` 里让用户复制粘贴。

如果以后允许动原项目，这是最值得补的一块。

---

## 9. 测试怎么跑

```sh
# 根目录重写版（59 项）
node --test test/*.test.mjs

# 桥接版钩子（40 项，自带假网关，不需要真网关）
node tools/test-hooks.mjs

# 桥接版托管启动（31 项，会真的 spawn 假网关进程）
node tools/test-managed.mjs

# 语法检查
node --check index.mjs
node --check managed.mjs

# 对着真网关测钩子（可选）
node tools/test-hooks.mjs http://127.0.0.1:7863 sk-xxxxxx
```

CI 配置在 `.github/workflows/verify.yml`，**双平台**（`ubuntu-latest` + `windows-latest`），
`timeout-minutes: 15`，`fail-fast: false`。步骤：语法检查 → 钩子测试 → 托管测试
→ 积分窗口形状回归（手写固定 mock，**不复用 fake-gateway**，避免数字变动让回归失效）
→ 上游漂移检测（`continue-on-error: true`）。

### 测试残留清理（否则会互相污染）

```sh
# Windows：找占着 7863 的进程并杀进程树
netstat -ano | grep ":7863"
taskkill /PID <pid> /T /F
```

之前的真实故障：第一次 login 起的网关进程还在 7863 上，配置已换成新 key，
于是 `magpie quota` 报 401 `invalid_api_key`。

---

## 10. 待办（接手后按序）

| # | 事项 | 怎么算完成 |
|---|---|---|
| ~~1~~ | ~~真实二进制端到端~~ | ✅ **2026-12-21 已完成**，见 §6.2 |
| ~~2~~ | ~~查清 `0 models`~~ | ✅ **已查清**：网关无账号时 `/v1/models` 返回空 `data`，属正常 |
| 1 | 真实账号下的模型与积分 | 在面板登录一个 WorkBuddy 账号 → `magpie providers` 显示 `N of N models`、`magpie quota` 显示真实积分 |
| 2 | 补一个"网关已经在别处跑着"的文档段 | `README.md` 里说清楚 attach 的行为和 `pid: 0` 的含义 |
| 3 | 非 Windows 平台实测 | 在 macOS / Linux 上跑 `test-managed.mjs` 全过 |
| 4 | 多平台二进制 | 需要的话跑 `sync-binary.mjs --sync --platform linux-amd64`（及 darwin）把包也纳入仓库 |
| 5 | （需用户同意改原项目）面板免密跳转 | 照 `magpie-our-free-model` 的 console-handoff 做一次性票据 |

---

## 11. 文件地图（桥接这套）

```
index.mjs                742 行  插件主体：config / auth / loader / usage / models / action / lifecycle
managed.mjs              790 行  托管启动：找二进制、写配置、spawn/attach、等就绪、收进程树
package.json              35 行  magpie 插件元数据 + 7 个选项 + test/sync 脚本
README.md                365 行  桥接版完整说明（装、配、排障、8 个坑）
bin/wb2api.exe           16.8 MB 上游网关二进制 windows-amd64（随插件分发，git 里按 binary 存）
bin/wb2api-linux         16.3 MB 上游网关二进制 linux-amd64（名字带后缀，防与 darwin 撞名）
bin/wb2api-darwin        15.4 MB 上游网关二进制 darwin-arm64（同上）
bin/manifest.json         —      版本 / sha256 / 落盘文件名 / 来源 release / 同步时间
tools/sync-binary.mjs    430 行  二进制同步器（自写 ZIP 解压、curl/fetch 双通道、按平台分名）
tools/fake-gateway.mjs   104 行  假网关（/healthz /panel/ /status /v1/models）
tools/test-managed.mjs   360 行  托管启动端到端测试（42 项）
tools/test-hooks.mjs            266 行  钩子测试（40 项，自带假网关）
tools/probe-status.mjs           —      连真实网关验接口形状
tools/check-upstream.mjs         —      上游源码契约漂移检测
.github/workflows/verify.yml     —      双平台 CI（含二进制完整性校验）
.github/workflows/upstream-sync.yml —   每日检测上游**源码契约**变化并开 PR
.github/workflows/sync-binary.yml  —    每日检测上游**发布产物**并自动同步二进制
upstream.lock.json               —      4 条上游契约的 blob SHA 基线
```

根目录还有重写版：`index.mjs` + `lib/`（40 个模块）+ `page/`（沙箱面板）+ `test/`（12 个测试文件）。
两套代码**互不 import**，可以同时存在于仓库里，用户装哪个都行。

---

## 12. 变更记录

### v0.2.0（2026-12-21）—— 托管启动

**新增**
- `managed.mjs`（749 行）：托管启动完整实现
  - `getManagedRuntime()` / `ensure()` 三态 / `peekConfig()` / `restart()` / `dispose()`
  - `service.lock` + `process.kill(pid,0)` 判活
  - attach 已有实例时不抢锁、不记录 pid（记 0）
  - `/healthz` 的 `service` 字段作为就绪判据（不只看状态码，因为无账号时返回 503）
  - `taskkill /T /F` 按进程树收尾
- `tools/fake-gateway.mjs`（104 行）：假网关，供测试用
- `tools/test-managed.mjs`（279 行）：31 项端到端断言，7 组场景
- `index.mjs` 新增：`authorizeConsole()`、`start` / `restart` action、`lifecycle.dispose`

**变更**
- `index.mjs`：登录项从 `type:"api"` 改为 `type:"oauth"` —— 这是"点一下就能跳转"的关键
- `index.mjs`：`ensureGateway()` 改为先判 `manual`，手动模式绝不 spawn
- `index.mjs`：积分窗口从 `amount` 改用 `balance` + `balanceText`（修 "0%" 误读）
- `index.mjs`：`endpointFor()` 补 `manual` 字段
- `managed.mjs`：`ensureConfig()` 改 async（`pickListen()` 需要 await）
- `managed.mjs`：首次配置**不写 `auth_dir`**，复用 `%APPDATA%\workbuddy2api`
- `tools/test-hooks.mjs`：完全重写，自带假网关，40 项断言（原 25 项）
- `.github/workflows/verify.yml`：改双平台矩阵，加托管测试步骤，积分回归改用固定 mock
- `package.json`：版本 `0.1.0` → `0.2.0`，新增 `scripts.test` / `scripts.test:hooks`
- `README.md`：339 行，新增 §2.1 托管原理、§2.2 数据目录、§4.1/4.2 两种模式、§6.5–6.8 四个新坑

**修复**
- `.cmd` 引号拼装（见 §7.1）
- `.cmd` 中文路径乱码（见 §7.2）
- 只杀 `cmd.exe` 导致孙进程占端口（见 §7.3）
- 手动模式误 spawn（见 §7.7）
- `aside` 窗口显示 0%（见 §5.1）

**验证**
- 59 + 40 + 31 = 130 项测试全过
- 真实 Magpie 端到端跑通（对着假网关）
- 白名单复刻校验通过

### v0.1.0 —— 桥接版初版

- `index.mjs`（约 530 行）：config / auth / loader / usage / models
- `README.md`：基础说明
- `docs/桥接方案.md`：设计取舍
- 25 项钩子断言

### 更早 —— 重写版

- 根目录 `index.mjs` + `lib/`（40 模块）+ `page/`（7 视图沙箱面板）
- 59 项测试

---

## 13. 变更记录：v0.3.0（2026-12-21 晚）—— 二进制打包 + 自动同步

**用户要求**：「没有的话，你不能下载吗？不是给你项目地址了吗？直接把这个文件放到我们的
插件项目里来，同时同步项目的生成文件，当它更新了这个文件之后，直接同步到我们的插件项目里。」

**新增**
- `bin/wb2api.exe`（16MB）+ `bin/manifest.json`
  —— 上游 v2026.12.19.1002 windows-amd64，sha256 `3d53acdb…18cc`
- `tools/sync-binary.mjs`（330 行）—— 零依赖同步器
  - 自写 ZIP 解压（stored/deflate，用 Node 内置 zlib），与系统 unzip 逐字节一致
  - 双通道下载：有代理优先 curl（Node fetch 不读 `HTTPS_PROXY`），失败自动换另一条
  - sha256 硬校验（zip 和 exe 都校验），不符直接丢弃
  - `--check` / `--sync` / `--force` / `--json` / `--platform` / `--proxy`
  - 退出码 20 = 有新版但没同步，方便 CI 判断
- `.github/workflows/sync-binary.yml` —— 每天 UTC 19:41 自动检查并同步，可手动指定平台

**修复**
- **`managed.mjs` 找不到二进制**：代码写死 `workbuddy2api.exe`，
  而上游 release 里的二进制叫 **`wb2api.exe`**。
  → 改为 `binNames()` 同时认 `wb2api` / `workbuddy2api`（两个都给 .exe/.cmd/.bat），
  `guessDirs()` 也补了 `wb2api` 相关目录。
- **`.gitattributes` 会损坏 exe**：`**  text eol=lf` 把 `.exe` 当文本做换行转换。
  → 追加 `bin/**  binary` 和 `*.exe binary`（必须在 `**` 之后，git 取最后匹配）。
  已验证入库后 sha256 不变。

**变更**
- `.gitignore`：`bin/` 从「忽略」改为「入库」，只忽略 `*.part` / `*.new` / `*.tmp`
- `package.json`：新增 `sync` / `sync:check` / `sync:all` 脚本
- `README.md`：新增 §4.0「二进制已打包」，改写 §4.1 的放法说明，
  补「首次装完可能 0 个模型」的解释
- `verify.yml`：新增「自带二进制完整性」步骤（重算 sha256 比对 manifest）

**验证（真实二进制，非假网关）**
- `findBinary()` 找到 `bin/wb2api.exe` ✓
- 端口冲突自动顺延 7863 → 7864 ✓
- `ensure()` 首次 spawn（pid 18912）/ 二次复用同一 pid ✓
- `/healthz` HTTP **503** 但 `service: workbuddy2api` → 判据正确 ✓
- `/status` 200，`credits` 结构符合预期 ✓
- `/v1/models` 200 但 `data: []` → **确认这就是 `0 models` 的原因**（无账号）✓
- 错 key → 401 ✓
- `dispose()` → 进程退出、端口释放、lock 清理 ✓
- 二进制 sha256 入库前后一致（`git show :bin/wb2api.exe` 比对）✓

---

## 14. 变更记录：v0.3.1（2026-12-21 深夜）—— 修「三个平台二进制撞名」

**怎么发现的**：`git push` 被拒（远端 workflow 自己提交过），rebase 时
`bin/wb2api` 报 `CONFLICT (add/add)`。继续查下去发现不是普通冲突 ——
**两份文件根本不是同一个平台的东西**：

```
git show ee49d91:bin/wb2api | head -c 4 | od -An -tx1
→ cf fa ed fe          # Mach-O！这是 macOS 的
# 但 manifest.json 里 linux-amd64.sha256 = 347d79ce…（ELF 的哈希）
```

**根因**：`sync-binary.yml` 按 `windows-amd64 → linux-amd64 → darwin-arm64` 顺序跑，
而 linux 和 darwin 的二进制在上游 zip 里**都叫 `wb2api`**，落盘路径相同：

1. linux 写入 `bin/wb2api`（ELF，`347d79ce…`），manifest 记下 linux 的哈希
2. darwin 写入**同一个路径**（Mach-O，`1e6d1eef…`），覆盖掉 linux 那份
3. manifest 里 linux 的哈希还是 ELF 的，但文件已经是 Mach-O 了

**后果**（都是真的会发生，不是理论风险）：
- CI 的「自带二进制完整性」在 ubuntu-latest 上必挂（sha256 对不上）
- **Linux 用户 clone 下来执行 `bin/wb2api` → `Exec format error`**
- macOS 用户反而能跑（因为文件恰好是 darwin 的），所以这个 bug 在 Windows
  开发机上完全看不出来 —— 这正是它活了好几个小时的原因

**修复**：
- `sync-binary.mjs` 新增 `diskNameFor(platform)`，**落盘名按平台唯一**：

  | 平台 | 落盘名 | zip 内名 |
  |---|---|---|
  | `windows-amd64` | `wb2api.exe` | `wb2api.exe` |
  | `linux-amd64` | `wb2api-linux` | `wb2api` |
  | `darwin-arm64` | `wb2api-darwin` | `wb2api` |

  `binNameFor()` 保持返回 zip 内原名（解压要用），两个函数职责分开。
- `manifest.json` 每个平台新增 `file` 字段，记录实际落盘名 ——
  校验方不用再靠平台名猜文件名。
- `managed.mjs` 新增 `bundledNames()`，与 `diskNameFor()` 规则对齐；
  旧的裸名 `wb2api` / `wb2api.exe` 留在候选列表末尾做兜底。
- `verify.yml` 新增**文件头魔数校验**（`MZ` / `ELF` / `Mach-O`），
  平台串了直接 exit 1，不再只看 sha256。
- `test-managed.mjs` 从 35 项扩到 **42 项**：
  - 场景 8 补「文件头是本平台格式」断言（Windows 上是 MZ）
  - **新增场景 9**：纯函数级校验 `diskNameFor` 三平台互不重复、
    `binNameFor` 仍返回 zip 原名
- `.gitattributes` 逐一点名三个二进制文件（`bin/** binary` 之外的
  双保险），并删掉已不存在的裸名规则。
- 仓库里三个平台的真实文件已按新命名落位，魔数逐个核对：
  `4d 5a`(MZ) / `7f 45 4c 46`(ELF) / `cf fa ed fe`(Mach-O)。
