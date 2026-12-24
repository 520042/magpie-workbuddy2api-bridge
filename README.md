# magpie-workbuddy2api-bridge

> 把本机 `workbuddy2api`（Go 网关：账号池 / 请求改写 / SSE / 重试 / 冷却 / 签到 / 面板）
> 桥接成 Magpie 供应商：**托管启动、模型清单、积分总览、面板入口**。
>
> 插件不懂 WorkBuddy 协议，一行都不懂 —— 只按上游的 HTTP 接口消费；
> 上游升级只需换 `bin/` 里的二进制，插件代码不用改。

```sh
magpie plugin add github:520042/magpie-workbuddy2api-bridge
```

仓库定位：

| 项 | 值 |
|---|---|
| 包名 | `magpie-workbuddy2api-bridge` |
| provider id | `wbbridge` |
| 依赖的上游 | `misakano7545/workbuddy2api-panel` 的 release 二进制（随插件分发） |
| 旧的重写协议版 | 已归档在 `520042/magpie-workbuddy-panel`，不再维护 |

---

## 鉴权默认关闭（2026-12-22 起）

- 首次托管启动生成的 `config.json` 里 **`api_key` 为空 = 不鉴权**：面板不再弹「需要访问密钥」，`/v1/*` 也不校验。
- 想启用鉴权：在插件选项里给 `apiKey`，重建配置（删掉 `config.json`）或直接改文件后重启网关。
- 需要固定一个出站 key（网关仍不校验）时，同样用插件选项 `apiKey`，不会写回 `config.json`。
- 前提：网关只监听 `127.0.0.1`（默认）。若改成 `0.0.0.0`，请务必开启 `api_key`。


## 积分到期与模型元数据（0.4.1）

- `auth.usage` 按账号返回：主窗口 `amount` = **已用**、`limit` = 总量（Magpie 的口径，剩余 = limit − amount），并带 `runsOutAt` / `runsOut`。
  `runsOut` 取 `credits_earliest_remaining`（最早那一批的余量），不是 `credits_expiring`（一段时间内的合计，会把远期到期也算成马上作废）。
- 另给一张 aside「7 天内到期」窗口（按 `credits_expiry_buckets` 汇总）。
- 模型元数据优先读 `context_length` / `limit.context` / `max_output_tokens`；`context_window` 是对象时取 `default`，不再回落 32768。

## 侧栏页与云端后台入口（0.4.5）

- `package.json` 的 `magpie.page` 声明了侧栏页「WorkBuddy2API 面板」，`service: {port: 7863, option: "port"}`。
- 通过 `magpie web` 远程访问（公网入口）时，页面里的 `window.magpie.service` 是 magpie 代理出的本地服务地址，
  `page/boot.js` 直接跳到 `<service>/panel/` —— 手机上从 magpie 侧栏页就能进 wb2api 面板，不用另开公网端口。
- 桌面窗口里 `service` 为空，自动回落 `http://127.0.0.1:<port>/panel/`。
- 想在 Provider 页的「重新打开」也走公网：插件选项 `consoleUrl` 填完整的公网面板地址
  （如 `https://gw.example.com/panel/`）；空则保持本机地址。

## 2. 架构

```
Magpie ──loader(baseURL)──► workbuddy2api ──► 腾讯上游
   │                           │
   │                           └── 账号池 / 改写 / SSE / 重试 / 冷却 / 签到
   └── auth.usage 只读 GET /status 拿积分
```

插件只做五件事：

| 钩子 | 做什么 |
|---|---|
| `config` | 声明 provider，api 指向网关 |
| `auth.methods[0]` | **点一下 → 拉起网关 → 打开面板**（托管登录） |
| `loader` | 直通 `{baseURL, apiKey}`，**不覆盖 fetch** |
| `usage` | `GET /status` → 转成 Magpie 窗口 |
| `provider.models` | `GET /v1/models` → 转成 Magpie 模型 |

**插件不懂 WorkBuddy 协议，一行都不懂。**

## 2.1 托管启动：为什么点「登录」就能跳转

参考项目 `magpie-our-free-model` 的做法是：登录项的 `authorize()` 第一句就把服务拉起来，
所以「点登录」和「启动服务」是**同一个动作**。本插件照这个思路做，但换了一套就绪判据 ——
因为它是 **Go 二进制**，没有 JS 入口，不能像参考项目那样 `import` 进宿主进程，只能 `spawn`。

| | 参考项目 | 本项目 |
|---|---|---|
| 服务形态 | JS（`standalone/service.mjs`） | Go 编译的单一可执行文件 |
| 启动方式 | `spawn(node, [runner])` 后靠 stdout 的 `{type:'ready'}` 握手 | `spawn(bin, ['-config', path])` 后**轮询 `GET /healthz`** |
| 就绪判据 | 管道上收到 ready 行 | 响应体 `service === "workbuddy2api"` |
| 所有权 | stdin 管道 EOF 让子进程自杀 | `taskkill /T /F` 按进程树收 |

**为什么用 `service` 字段判活**：上游 `internal/server/handler.go` 里那个常量是专门给托管宿主留的，
注释原文是「对方即使返回 2xx 也不带本标识，宿主据此可识别"假成功"」。
只看 HTTP 状态码会踩两个坑：① 端口被别的 dev server 占着也回 200；② 网关一个账号都没有时
`/healthz` 返回 503，但进程明明是活的。

**为什么不用「管道 EOF」这一招**：Go 网关不读 stdin，管道断了它不会退出。
所以清理必须显式做，而且要按**进程树**做 —— 走 `.cmd` 包装器时直接子进程是 `cmd.exe` 壳，
只杀壳会把真正的 node/Go 孙进程孤儿化，端口继续被占（这个坑实测踩到过，测试里专门有一条断言盯它）。

### 点「启用模型 / 打开账号管理面板」之后发生什么

```
Magpie 点登录
   │
   ├─ ensure()  ① 已就绪？→ 直接复用
   │            ② 正在启动？→ 复用同一个 promise（并发调 4 次也只起一个）
   │            ③ 别的进程占着？→ attach，不抢、退出时也不关它
   │
   ├─ 找二进制：binaryPath → 插件 bin/ → PATH → 几个常识目录
   ├─ 生成 config.json（只有 listen / api_key / state_file 三项，其余交给网关补默认）
   ├─ spawn + 轮询 /healthz（30 秒超时，失败会把日志末尾贴出来）
   └─ 打开 http://127.0.0.1:<port>/panel/
```

面板是 **bearer-only** 鉴权（`VerifyBearer`，没有 cookie 会话），所以浏览器第一次进会弹密钥门。
这是原项目的安全设计，插件不去绕它（绕 = 改原项目）—— 而是把 key 明确写进 `instructions` 给用户复制。

## 2.2 数据目录与配置

默认落在 `<magpie 配置>/workbuddy-bridge/`：

```
workbuddy-bridge/
├─ config.json      插件生成的网关配置（可手改，也可在面板「配置」页改）
├─ state.json       网关自己的状态（账号冷却/熔断等）
├─ service.lock     记录 pid，用来判断「另一份 Magpie 是否已经在管这个目录」
└─ gateway.log      子进程 stdout/stderr（启动失败时会把末尾贴到错误里）
```

**刻意不写 `auth_dir`**：Windows 下它的默认值是 `%APPDATA%\workbuddy2api`。
你如果已经在用原项目，账号文件就在那儿 —— 不写这一项 = 直接复用你已有的登录，
而不是给插件另建一个空号池。

## 3. 关键接口：`GET /status` 的 `credits` 块

`workbuddy2api` 的 `internal/server/handler.go` 里，作者已经替外部集成准备好了：

```go
// credits 顶层积分汇总：把「可用量」直接摊到接口根部，外部集成（如面板/费用
// 插件）不必自己遍历 accounts 再求和 —— 那种做法每个消费方都要重复实现，
// 且极易漏掉「禁用号的 credits 已是 0、credits_raw 是快照」的语义差别。
//
// available = 健康/冷却/暂停号的可用积分（禁用号已是 0）；
// snapshot  = 含禁用号快照的总量（= 把死钱也算进去的旧口径，仅供诊断对照）；
// quota     = 可用号的总额度。
```

所以插件侧**零计算**，直接读 `credits.{available, snapshot, quota, by_realm}`。

## 4. 安装与使用

### 4.0 二进制已经打包在插件里了

**你不需要自己去下载。** 仓库的 `bin/` 里放着上游 release 的网关二进制，
跟着插件一起分发 —— `magpie plugin add` 完就能直接用。

```bash
ls bin/
# wb2api.exe        16MB   上游 v2026.12.19.1002（windows-amd64，PE/MZ）
# wb2api-linux      16MB   上游 v2026.12.19.1002（linux-amd64，ELF）
# wb2api-darwin     15MB   上游 v2026.12.19.1002（darwin-arm64，Mach-O）
# manifest.json           版本 / sha256 / 文件名 / 来源 release / 同步时间
```

> **⚠️ 为什么三个平台的二进制名字不一样**（而不是都叫 `wb2api`）
>
> 上游 zip 里 Linux 和 macOS 的二进制**都叫 `wb2api`**。如果都落成
> `bin/wb2api`，谁后写谁覆盖 —— 这是真踩过的坑：定时任务按
> windows → linux → darwin 的顺序跑，最后 darwin 的 Mach-O 顶掉了
> linux 的 ELF，而 `manifest.json` 里 linux 记的还是 ELF 的 sha256。
> 结果就是 Linux 用户 clone 下来执行直接 `Exec format error`。
>
> 所以现在按平台分名，`sync-binary.mjs` 的 `diskNameFor()` 是唯一来源，
> `managed.mjs` 按同样的规则去 `bin/` 里挑，`verify.yml` 还会校验
> **文件头魔数**是否与平台匹配（MZ / ELF / Mach-O），串了直接 CI 报错。

三个平台都已入库。如果上游只发了部分平台、或你想补别的架构：

```bash
node tools/sync-binary.mjs --sync --platform darwin-amd64   # 举例
```

同步与更新：

```bash
node tools/sync-binary.mjs            # 看看上游有没有新版（只读）
node tools/sync-binary.mjs --sync     # 有新版就下载替换
```

或者干脆不管它 —— `.github/workflows/sync-binary.yml` 每天自动检查，
上游发新 release 就自动拉下来提交进 `bin/`。你 `magpie plugin update`
之后拿到的就是新的。

> **注意**：如果某个平台没入库，CI 在它上面跑测试时会
> `SKIP` 掉「自带二进制」相关断言（不算失败），因为 `magpie plugin add`
> 只会给当前平台用。

> 二进制名是 **`wb2api.exe`**（上游资产 `wb2api-panel-<ver>-<os>-<arch>.zip`
> 解压后的名字），不是 `workbuddy2api.exe`。插件两个名字都认。

### 4.1 托管模式（推荐，点一下就自动起网关）

二进制已随插件分发，通常什么都不用做。如果你想用自己的那份：

```bash
# 任选一种放法（优先级从高到低）
#   a) 插件设置里填 binaryPath 绝对路径
#   b) <插件目录>/bin/wb2api.exe（默认就是这里）
#   c) 放进 PATH
```

然后：

```bash
magpie plugin add github:520042/magpie-workbuddy2api-bridge
```

在 Magpie 界面里点 **「启用模型 / 打开账号管理面板」**：

1. 插件找到二进制 → 在 `<magpie配置>/workbuddy-bridge/` 生成 `config.json`（含随机 api_key）
2. 起进程 → 轮询 `/healthz` 直到 `service === "workbuddy2api"`
3. 用系统浏览器打开 `http://127.0.0.1:<port>/panel/`，并提示你粘贴 key
4. 在面板里点「登录」加 WorkBuddy 账号 → 回 Magpie 刷新，模型和积分就有了

退出 Magpie 时插件会 `taskkill /T` 把自己的那份收掉；如果是**你自己先起的**网关，
插件只 attach、不接管，退出时也不动它。

> **首次装完模型列表可能是 0 个**，这是正常的：网关没有任何 WorkBuddy 账号时
> `/v1/models` 返回 `{"data":[],"object":"list"}`（已实测确认）。
> 在面板里加一个账号，回 Magpie 点「刷新积分」，模型就出来了。

### 4.2 手动模式（网关在别处，或你不想让插件管进程）

登录时选第二项「手动指定网关地址与 API Key」，填法三种：

| 填法 | 效果 |
|---|---|
| `http://127.0.0.1:7863 sk-xxx` | 地址 + 密钥（空白分隔） |
| `http://127.0.0.1:7863\|sk-xxx` | 同上，管道分隔 |
| `sk-xxx` | 只用密钥，地址取插件默认值（7863） |

手动模式下插件**只探活、绝不 spawn** —— 你连的可能是另一台机器 / 反代 / 容器，
在这台机器上起一个本地网关毫无意义。

```bash
# 先验证接口（推荐）
node tools/probe-status.mjs http://127.0.0.1:7863 sk-xxx

# 验证
magpie providers             # 期望：N of N models
magpie quota wbbridge        # 期望：总积分 / 可用额度 / 分域 / 账号数
```

## 5. 在 Magpie 里看到的积分

`magpie quota wbbridge --json` 实测回显：

```json
{
  "plan": "WorkBuddy 网关 · 4 个账号（2 可用）",
  "windows": [
    { "name": "总积分", "used": 77.42, "remaining": 22.57, "amount": 5420, "limit": 7000 },
    { "name": "可用额度", "amount": 5420, "display": "5,420 可用", "aside": true },
    { "name": "国内域", "amount": 4220, "limit": 5000, "display": "4,220 可用", "aside": true },
    { "name": "国际域", "amount": 1200, "limit": 2000, "display": "1,200 可用", "aside": true },
    { "name": "含禁用号快照", "amount": 5940, "display": "520 已不可用", "aside": true },
    { "name": "账号", "amount": 4, "display": "共 4 · 正常 2 · 冷却 1 · 停用 1", "aside": true }
  ],
  "actions": [
    { "id": "refresh", "label": "刷新积分" },
    { "id": "console", "label": "打开网关面板" }
  ]
}
```

`console` 动作打开原项目的 `/panel/` —— **原项目入口完整保留**。

## 6. 实测踩到的坑（改代码时别再踩）

### 6.1 `workbuddy` 这个 provider id 不能用

```
WorkBuddy  workbuddy  copilot.tencent.com   ← 被 Magpie 内置默认值覆盖
```

Magpie 对内置 provider id（`workbuddy` / `openai` / `anthropic` 等）有写死的默认 `api`，
插件 `config` 里设的值不生效。**用自定义 id `wbbridge`。**

顺带：用 `workbuddy` 这个 id 登录会触发 Magpie **内置**的封号风险确认弹窗。

### 6.2 `usage` 里的地址必须来自 `getAuth()`

不能固定用 `cfg.baseURL`（默认 7863），否则用户填了别的地址就显示「连不上」。

### 6.3 `provider.models` 有时拿不到 `ctx.auth`

不同 Magpie 版本行为不一致。解法是记住上次成功解析的地址做兜底：

```js
let lastKnownBase = cfg.baseURL;
const endpointFor = (auth) => {
  const r = resolveEndpoint({ ...cfg, baseURL: lastKnownBase }, auth);
  if (r.base) lastKnownBase = r.base;
  return r;
};
```

### 6.4 `used` + `limit` 但缺 `amount` → 进度条显示 0%

```json
{ "used": 1580, "limit": 7000, "remaining": 0 }    // ← 错，显示 0%
{ "amount": 5420, "limit": 7000, "remaining": 22.57 } // ← 对
```

必须给 `amount`（分子）+ `limit`（分母），Magpie 自己算百分比。
`.github/workflows/verify.yml` 里有一条专门的形状回归断言盯这个。

### 6.5 `type: "api"` 的登录项**不会**拉起任何东西

宿主对 `authorize()` 的调用路径完全不同：

| method 类型 | 宿主行为 |
|---|---|
| `type: "api"` | 只弹一个输入框存 key。`authorize` 仅在**带 `prompts`** 时才被调用 |
| `type: "oauth"` | 一定调 `authorize()`，把返回的 `{url}` 交给系统浏览器打开，再等 `callback()` |

所以「点一下就跳转」必须用 `type: "oauth"`。用 `api` 类型 + `keysUrl` 只能得到一个
「Get a key」小链接（`openKeysPage`），它只打开页面、不启动任何进程。

`callback()` 必须返回带 `key` 或 `refresh` 的 `{type:'success', ...}`，否则宿主报
`sign-in gave nothing to keep`。本项目返回 `{type:'success', key:'managed'}` ——
`"managed"` 只是个标记，不是网关的 api_key（后者每次现从 `config.json` 读）。
解析端点时必须把 `"managed"` 排除掉，否则会把它当密钥发出去拿 401。

### 6.6 `cmd /d /s /c` 的引号必须包两层

Windows 上新版 Node 对 `spawn` 直接跑 `.cmd` / `.bat` 会 `EINVAL`（CVE-2024-27980 之后的加固），
只能显式经 `ComSpec` 起。而引号拼法只有一种对：

```js
spawn(process.env.ComSpec, ["/d", "/s", "/c", `""${bin}" -config "${cfg}""`], {
  windowsVerbatimArguments: true,
});
```

四种写法实测结果：

| 写法 | 结果 |
|---|---|
| `/d /s /c ""bin" -config "cfg""` | ✅ |
| `/d /s /c "bin" -config "cfg"` | ❌ 文件名、目录名或卷标语法不正确 |
| `/c "bin" -config "cfg"` | ❌ 同上 |
| `/d /c "bin" -config "cfg"` | ❌ 同上 |

原因：`/s` 让 cmd 剥掉最外层一对引号，所以必须自己多包一层；而 `/s` 只在该串
**以引号开头**时生效，故整串从 `"` 开始、以 `"` 结束。

### 6.7 `.cmd` 里不能写中文路径（控制台代码页陷阱）

`cmd.exe` 读 `.cmd` 文件时按**当前控制台代码页**解码（中文系统上是 GBK 936）。
把含中文的绝对路径写进 `.cmd`，cmd 按 GBK 解出来就是乱码：

```
Error: Cannot find module '...\缃戝叧椤圭洰\bridge\...'
```

真实的 npm 全局安装生成的 `.cmd` 里只有 `%~dp0` 相对引用，不含中文字面量，所以那个场景没问题。
但**测试**如果用工作区路径造包装器就会踩 —— 本项目测试改用系统临时目录（纯 ASCII）。

### 6.8 只杀 `cmd.exe` 壳 → 孙进程变孤儿，端口不释放

走 `.cmd` 分支时，`child.pid` 是 `cmd.exe`，真正监听端口的是它 fork 出来的孙进程。
`child.kill()` 只杀壳，孙进程被孤儿化后继续占着端口 —— 表现是
「插件说已关闭，但端口上还有人应答」，下次启动直接 `bind: address already in use`。

必须 `taskkill /PID <pid> /T /F`（`/T` = 递归子进程）。杀完还要再校验一次：
进程树 kill 对已经脱离父子关系的孙进程偶尔失效，`managed.mjs` 里在
`close()` 末尾补了一刀。

这个坑在 `tools/test-managed.mjs` 第 4/5 步有专门断言，
且测试自己也必须按进程树杀 —— 否则会把后面的 attach 测试全部污染。

## 7. 自动追上游变化

`.github/workflows/upstream-sync.yml` 每天 UTC 03:17 跑 `tools/check-upstream.mjs`：

1. 比对 `upstream.lock.json` 里锁定的上游文件 blob SHA
2. 有变化 → 自动 bump 基线、开 PR（分支 `upstream/sync-<日期>`）
3. 同时开 Issue 提醒，正文列出「哪些契约变了、该改哪个插件文件」

`upstream.lock.json` 只锁 4 条契约（桥接只依赖 HTTP 接口形状）：

| 契约 | 依赖什么 |
|---|---|
| `http-routes` | 端点路径（`/status`、`/v1/models`、`/panel/`） |
| `status-credits` | `/status` 的 `credits` 字段 |
| `account-status` | 账号 `Status` 的 `credits`/`realm`/`disabled`/`cooling` |
| `model-catalog` | `/v1/models` 的字段 |

本地手动跑：

```bash
node tools/check-upstream.mjs          # 看报告
node tools/check-upstream.mjs --bump   # 复核后推进基线
node tools/check-upstream.mjs --json   # 机器可读
```

## 8. 风险

1. **账号封禁风险真实存在。** Magpie 内置提示写明腾讯会封禁「在 WorkBuddy 之外被使用的账号」，
   国际版已有通过其他 agent 被封的案例。风险由使用者承担。
2. **网关必须一直运行。** 插件是薄壳，网关挂了就没模型没积分。
   托管模式下会自动拉起并在退出时收掉；手动模式下只探活、不代管
   （已做优雅降级：显示「连不上 …」+「启动网关」/「重新检测」按钮，不会静默变空）。
3. **只接自己授权的账号。**

## 9. 许可

MIT。协议知识参考自：

- [workbuddy2api-panel](https://github.com/misakano7545/workbuddy2api-panel)（MIT, © misakano7545 / linguo2625469 / Sliverkiss）
- [MiraiHub](https://github.com/xiaofan6ya/MiraiHub)（MIT, © HanHan666666 / Chris）
- 架构思路参考 [magpie-our-free-model](https://github.com/mu-zi-lee/magpie-our-free-model)（MIT, © mu-zi-lee）
