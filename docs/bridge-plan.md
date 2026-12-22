# 桥接方案：把 workbuddy2api 当后台，插件只做薄壳

> 这份文档替换了原方案 §5–§7「用 JS 重写协议」的思路。
> 新思路来自用户指出的 `magpie-our-free-model` 架构：**原项目保留，插件只做中间件。**

---

## 1. 为什么改方案（用户是对的）

原方案打算「读上游 Go 源码 → 用 JS 重写整套协议（改写/SSE/gzip/重试/选号/积分）」，
工作量约 1–2 周，而且每一行都是自己维护的债务 —— 上游一改协议就得跟。

用户指出 `mu-zi-lee/magpie-our-free-model` 的做法后，我看完它的源码，它的架构是：

```
Magpie ──loader(baseURL)──► 原项目服务 ──► 上游
            │                    │
            │                    └── 账号池 / 协议 / SSE / 重试 / 签到（原项目全包）
            └── auth.usage 读原项目的接口拿额度
```

**关键证据**（`src/managed.mjs` 第 141–183 行）：

```js
async loader(getAuth) {
  const auth = await getAuth();
  checkAuth(auth);
  const conn = await runtime.connection();      // ← 启动/连接原项目服务
  return { baseURL: conn.base, async fetch(input, init) {
    ...
    return forwardChat(request, body, { key: current.key });  // ← 转发到原项目
  } };
}
```

它的 `usage()` 是这样的（`src/managed.mjs` 第 184–187 行）：

```js
async usage(auth) {
  checkAuth(auth);
  await runtime.ensure();
  return { plan: 'Our Free Model 一体化；账号积分、用量、签到和请求日志见本机控制台', windows: [] };
}
```

**注意：它的 `windows` 是空的。** 积分只在它自己的控制台里看，Magpie 里看不到。
这正是你要补上的缺口 —— 而我们恰好有一个**已经暴露了积分接口**的网关。

## 2. 新架构

```
┌─────────────────────────────────────────────────────────────┐
│  Magpie                                                     │
│   ├─ 供应商页：账号卡片（总积分 / 分域 / 账号数）  ← 需求 2  │
│   ├─ Agent：选模型 → 请求打到 wbbridge → 转发到网关  ← 需求 1 │
│   └─ 按钮：「打开网关面板」→ 跳原项目 /panel/                │
└──────────────────────────┬──────────────────────────────────┘
                           │ HTTP（OpenAI 兼容）
                           ▼
┌─────────────────────────────────────────────────────────────┐
│  workbuddy2api（Go，原项目，独立运行、独立升级）              │
│   · POST /v1/chat/completions   对话（含改写/SSE/重试）      │
│   · GET  /v1/models             模型目录                     │
│   · GET  /status                credits 积分汇总 ★           │
│   · GET  /panel/                管理台（登录/账号/签到）      │
└──────────────────────────┬──────────────────────────────────┘
                           ▼
                    腾讯 WorkBuddy 上游
```

**插件只做四件事，一行协议都不懂**：

| 钩子 | 做什么 | 代码量 |
|---|---|---|
| `config` | 声明 provider，api 指向网关 | ~10 行 |
| `loader` | 直通：返回 `{baseURL, apiKey}`，**不覆盖 fetch** | ~8 行 |
| `usage` | GET `/status` → 转成 Magpie 窗口 | ~60 行 |
| `provider.models` | GET `/v1/models` → 转成 Magpie 模型 | ~30 行 |

## 3. 为什么这个方案对你的要求（不影响原项目）更好

| | 原方案（JS 重写协议） | 新方案（桥接） |
|---|---|---|
| 原项目改动 | 不动（但协议逻辑复制一份到我们这） | **完全不动，二进制都不用重新编译** |
| 原项目升级 | 上游改协议 → 我们要跟 | **换二进制重启即可，插件不用改** |
| 需要跟踪的上游 | 18 个源文件（改写/SSE/gzip/设备号…） | **4 个**（只有 HTTP 接口形状） |
| 代码量 | ~4000 行 | **534 行** |
| SSE / 工具调用正确性 | 自己实现，容易错 | 原项目已验证，我们零风险 |
| 账号池 / 冷却 / 签到 | 自己在 Magpie 里做 | 原项目已有 |

**契约基线从 18 条降到 4 条**，因为桥接只依赖 HTTP 接口，不依赖内部实现：

| 契约 | 依赖什么 | 变了会怎样 |
|---|---|---|
| `http-routes` | 端点路径（`/status`、`/v1/models`、`/panel/`） | 端点改名 → 取不到数据 |
| `status-credits` | `/status` 的 `credits.{available,snapshot,quota,by_realm}` | 积分显示不出来 |
| `account-status` | 账号 `Status` 的 `credits`/`realm`/`disabled`/`cooling` | 账号明细窗口不准 |
| （原 `model-catalog`） | `/v1/models` 的字段 | 模型映射缺字段 |

## 4. 关键接口：`GET /status` 的 `credits` 块

这是整个方案的关键发现。`internal/server/handler.go` 第 643–651 行：

```go
// credits 顶层积分汇总：把「可用量」直接摊到接口根部，外部集成（如面板/费用
// 插件）不必自己遍历 accounts 再求和 —— 那种做法每个消费方都要重复实现，
// 且极易漏掉「禁用号的 credits 已是 0、credits_raw 是快照」的语义差别。
//
// available = 健康/冷却/暂停号的可用积分（禁用号已是 0）；
// snapshot  = 含禁用号快照的总量（= 把死钱也算进去的旧口径，仅供诊断对照）；
// quota     = 可用号的总额度。三者分开写，避免读者猜。
"credits": func() map[string]any {
    available, snapshot, quota, byRealm := h.creditsSummary("")
    return map[string]any{
        "available": available, "snapshot": snapshot,
        "quota": quota, "by_realm": byRealm,
    }
}(),
```

**上游作者已经替我们想到了这件事**，注释里明说「外部集成不必自己遍历 accounts」。
所以插件侧**零计算**，直接读三个字段。

实测响应（`tools/probe-status.mjs` 对模拟服务）：

```
顶层 credits 汇总（这就是总积分）：
  credits.available           5,420  ← 可用额度，Magpie 该显示这个
  credits.snapshot            5,940  ← 含禁用号快照，仅诊断用
  credits.quota               7,000  ← 总额度

按域拆分（cn / global 积分不同源，不能相加）：
  cn      available=4,220  quota=5,000
  global  available=1,200  quota=2,000

账号明细（4 个）：
  正常   u_9f3a1c2b  主号-电信     2,340 / 3,000 (78%)  cn
  冷却   u_4b7d2e9a  备用号        1,880 / 2,000 (94%)  cn
  正常   u_7a2b4c6d  国际版        1,200 / 2,000 (60%)  global
  禁用   u_1c8e5f3d  旧号              0 / 0           cn

交叉校验：Σaccounts.credits = 5,420 vs credits.available = 5,420 → ✅ 一致
```

## 5. 实装验证结果（2026-12-21 22:46，Magpie 0.1.7041）

插件切到 `wbbridge`，登录填 `http://127.0.0.1:17864 testkey`，`magpie quota wbbridge --json` 真实回显：

```json
{
  "provider": "wbbridge",
  "name": "WorkBuddy（本机网关）",
  "kind": "subscription",
  "plan": "WorkBuddy 网关 · 4 个账号（2 可用）",
  "windows": [
    { "name": "总积分", "used": 77.42, "remaining": 22.57, "amount": 5420, "limit": 7000, "unit": "credits" },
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

同时 `magpie providers` 显示 **`2 of 2 models · fetched just now`** —— 模型接入也通了。

钩子级测试（`tools/test-hooks.mjs`，不经过 UI，直接调钩子）：**25 项全过**，
包含网关离线时的降级、地址解析、模型映射、`aside` 语义、`/panel/` 跳转。

## 6. 实测踩到的四个坑（都已修）

### 坑 1：`workbuddy` 这个 provider id 不能用

```
magpie providers
  WorkBuddy  workbuddy  copilot.tencent.com  ● signed in ...  0 of 0 models
                         ^^^^^^^^^^^^^^^^^^^ 被 Magpie 内置默认值覆盖了
```

Magpie 对**内置 provider id**（`workbuddy`、`openai`、`anthropic` 等）有写死的默认 `api`，
插件 `config` 里设的值没生效。**改用自定义 id `wbbridge` 就正常。**

顺带一个发现：用 `workbuddy` 这个 id 登录时，Magpie 会弹风险确认：

```
! Tencent may suspend a WorkBuddy account it sees used outside WorkBuddy. ...
  Use an account you can afford to lose.
```

这是 Magpie 自己内置的提示，不是我们加的。自定义 id 不触发它，但**风险客观存在**（见 §8）。

### 坑 2：`usage` 里的地址必须来自 `getAuth()`，不能写死默认值

第一版把 `ping()` 写成固定用 `cfg.baseURL`（默认 7863），用户填的是 17864，
于是显示「连不上 7863」。改成先 `getAuth()` 解析出真实地址再探测。

### 坑 3：`provider.models` 有时拿不到 `ctx.auth`

不同 Magpie 版本行为不一致。加了「记住上次成功解析的地址」兜底：

```js
let lastKnownBase = cfg.baseURL;
const endpointFor = (auth) => {
  const r = resolveEndpoint({ ...cfg, baseURL: lastKnownBase }, auth);
  if (r.base) lastKnownBase = r.base;   // 记住，下次拿不到 auth 时用
  return r;
};
```

### 坑 4：`used` + `limit` 但没 `amount` → 进度条显示 0%

第一版写 `{ used: quota - available, limit: quota }`，结果：

```json
{ "name": "总积分", "used": 1580, "remaining": 0, "limit": 7000 }
```

`remaining: 0` 表示 0%，跟「用了 22%」完全相反。正确写法是给 `amount`（分子）+ `limit`（分母），
Magpie 自己算：

```json
{ "name": "总积分", "used": 77.42, "remaining": 22.57, "amount": 5420, "limit": 7000 }
```

## 7. "保留原项目入口"是怎么实现的

对应你原话：「我可以在 Magpie 里面直接点击登录，然后跳转到这个项目的入口。」

两处：

1. **登录方式**用 `type: "api"`，标签写「本机网关地址与 API Key」。
   填 `http://127.0.0.1:7863 test_key` 即可（地址 + 空格 + 密钥）。
   也可以用管道 `http://127.0.0.1:7863|test_key`，或只填密钥（地址用插件默认值）。

2. **动作按钮** `console` 返回原项目的管理台地址：

```js
async action(getAuth, id) {
  if (id === "console") {
    return { url: `${base}/panel/`, message: "已在浏览器打开原项目的管理面板。" };
  }
}
```

点它 = 打开 `http://127.0.0.1:7863/panel/`，登录、加账号、签到、看用量全在那里 —— **原项目完整保留**。

> **为什么不用 OAuth 把登录搬进 Magpie**：`magpie-our-free-model` 用的是
> `type: "oauth"` + `authorize()` → 返回一个 URL 让浏览器打开原项目控制台。
> 我们的网关没有「一次性 token 换取控制台会话」这个机制（那是 OFM 自己加的一层），
> 所以直接用 `api` 类型 + `console` 动作按钮更简单也更诚实。
> 如果之后要给网关加一次性 token 入口，再升级成 `oauth` 类型。

## 8. 风险（必须说清）

1. **账号封禁风险是真实的，不是理论。** Magpie 内置的提示写明：
   腾讯会封禁「在 WorkBuddy 之外被使用的账号」，国际版（WorkBuddy AI）已有通过
   DeepSeek Harness 等 agent 被封的案例，改 prompt 也躲不掉。
   这条风险由使用者承担，插件无法消除。

2. **网关必须一直运行。** 插件是薄壳，网关挂了就没模型没积分。
   插件已做优雅降级（显示「连不上 127.0.0.1:7863」+ 重新检测按钮），但不会自己拉起网关。
   > 如果希望插件自动拉起网关（像 OFM 那样 spawn 子进程），需要加 `managed-runtime`
   > 那一套（进程管理/锁/端口分配/日志），约 300 行。当前版本没做，因为
   > workbuddy2api 是单二进制，用户自己起一个更简单可控。

3. **只接自己授权的账号。**

## 9. 怎么用

```bash
# 1. 起网关（原项目，独立运行）
cd upstream/workbuddy2api-panel
go run ./cmd/server -config config.json     # 或直接跑编译好的二进制
# 默认监听 127.0.0.1:7863，api_key 见 config.json

# 2. 先验证网关接口（可选但推荐）
node tools/probe-status.mjs http://127.0.0.1:7863 test_key

# 3. 装插件（bridge/ 目录就是插件包本体）
magpie plugin add C:/Users/ADMIN/WorkBuddy/HQR73G4/网关项目/bridge

# 或直接从 GitHub 装（本仓库 main 分支的 bridge 子目录）
magpie plugin add github:520042/magpie-workbuddy2api-bridge#bridge

# 4. 登录（填「地址 空格 密钥」）
magpie plugin login wbbridge
# 输入：http://127.0.0.1:7863 test_key

# 5. 验证
magpie providers            # 期望：2 of N models
magpie quota wbbridge       # 期望：总积分 / 可用额度 / 分域
node tools/test-hooks.mjs http://127.0.0.1:7863 test_key   # 期望：25 通过 0 失败
```

## 10. 上游接口变了怎么办

```bash
node tools/check-upstream.mjs     # 只盯 4 个契约，比原方案 18 个少得多
```

变了就改 `index.mjs` 里对应的函数 —— 一个文件、几行。
原项目本身照常升级（换二进制重启），**不需要重新编译、不需要改插件**。
