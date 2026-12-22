# 插件与上游的隔离约定

你的要求原文：**"同时尽量不要影响原项目，这样原项目升级的时候，我这边能够同步更新插件。"**

这份文档说明这个要求是怎么被落到工程上的，以及上游升级时你到底要做什么
（答案是：跑一条命令看报告，大多数时候什么都不用做）。

---

## 1. 两种"不影响原项目"，桥接版做到的是更彻底的那种

| 做法 | 是否采用 | 后果 |
|---|---|---|
| Fork 上游仓库再改 | ❌ | 一 fork 就分叉，上游升级要手动 merge，冲突不断 |
| Git submodule / vendor 源码进来 | ❌ | 上游代码进我们的构建产物，改一行就变成"我们维护的版本" |
| 给上游打 patch（运行时改写源码） | ❌ | 上游一升级 patch 就失效，需要持续重放 |
| 只读上游源码，用 JS 重写一份 | ⭕ 本仓库根目录 `index.mjs` 走的是这条 | 上游升级零影响，但**协议一变就得自己重写实现** |
| **上游照常跑，插件只按 HTTP 接口消费它** | ✅ **仓库根目录走的是这条** | 上游代码不在我们仓库里、不在我们构建产物里，**升级时连插件代码都不用改** |

桥接版把 workbuddy2api-panel 当作**黑盒后台服务**：

- 插件不 import 它、不 patch 它、不 vendor 它，甚至不需要它在本仓库里
- 插件只认五个东西：`GET /status`、`GET /v1/models`、`POST /v1/chat/completions`、
  `GET /healthz`、`GET /panel/`
- 它换内部实现（Go 版本升级、重构目录、换框架）对插件**完全透明**，只要这五个端点不变

所以"影响原项目"在物理上不成立：**上游仓库的 `git status` 任何时候都是干净的**，
我们连 clone 出来的工作区都不会去 checkout（用 `--no-checkout`，只拿索引）。

## 2. 真正的风险不在"改坏上游"，而在"上游悄悄改了接口"

不 fork 就没有 merge 冲突，但换来另一个风险：

> 上游把 `/status` 里的 `credits.available` 改名成 `credits.usable`，
> 或者把 `/v1/models` 的字段从 `context_window` 改成 `contextWindow` ——
> 我们的插件会**静默失效**：积分显示 0、模型列表空。
> 而你不会想到是上游改了，只会觉得"插件坏了"。

这才是"能否同步更新"的真问题。解决办法：**把依赖固化成可校验的契约清单。**

## 3. 契约基线：`upstream.lock.json`

里记的不是"我们依赖哪个项目"，而是"我们依赖它的**哪个文件的哪个内容版本**"：

```json
{
  "id": "status-credits",
  "what": "GET /status 的顶层 credits 块：available / snapshot / quota / by_realm（总积分的数据源，插件侧零计算）",
  "source": "workbuddy2api",
  "path": "internal/server/handler.go",
  "blob": "da72bf5e1d55c8f29b85c3338f06ef448868fdc1",
  "adapter": "index.mjs",
  "impact": "高 —— 字段改名或语义变化，总积分窗口显示不出来或显示成错的值"
}
```

四个关键字段：

- `path` + `blob`：上游哪个文件的哪个内容版本（blob SHA 是内容哈希，改一个字节就变）
- `adapter`：**我们插件的哪个文件**对应这段逻辑 —— 这就是"要改哪里"的答案
- `impact`：改错的后果严重程度，用来排优先级
- `what`：用中文写清依赖了什么，不点开上游也能看懂

桥接版只锁 **4 条契约**（重写协议版需要 18 条，这是桥接最大的收益）：

| id | 上游 | 文件 | 盯的是什么 |
|---|---|---|---|
| `status-credits` | workbuddy2api | `internal/server/handler.go` | `/status` 的 `credits` 块（总积分数据源） |
| `account-status` | workbuddy2api | `internal/pool/entry.go` | 账号结构（账号明细窗口） |
| `http-routes` | workbuddy2api | `internal/server/handler.go` | 五个端点的路径与方法 |
| `credit-realm-split` | MiraiHub | `admin/platform/workbuddy/routers/proxy.py` | 按域拆分口径（cn/global 不能相加） |

## 4. 升级流程：一条命令，看报告，改指定文件

### 4.1 日常检查

```bash
node tools/check-upstream.mjs
```

无漂移时（真实回显）：

```
  ✓ workbuddy2api  misakano7545/workbuddy2api-panel
    HEAD 未变  远端 33505d9b1661 / 基线 33505d9b1661
  ✓ miraihub       xiaofan6ya/MiraiHub
    HEAD 未变  远端 8f81e819a115 / 基线 8f81e819a115
──────────────────────────────────────────────────────────────────
全部 4 个契约与基线一致，插件不需要改。
```

有漂移时（这是**故意注入假漂移**的真实回显，用来证明检测有效）：

```
需要跟进的契约  (变了 1 · 消失 0 · 读不到 0)

  ◆ status-credits  已变更
     GET /status 的顶层 credits 块：available / snapshot / quota / by_realm（…）
     上游 workbuddy2api/internal/server/handler.go
     改这里 index.mjs
     影响：高 —— 字段改名或语义变化，总积分窗口显示不出来或显示成错的值
     blob 000000000000 → da72bf5e1d55

──────────────────────────────────────────────────────────────────
受影响的适配器（去重）
  · index.mjs

复核完成后：node tools/check-upstream.mjs --bump
```

**它直接告诉你"改哪个文件"，不需要你去翻上游 900 多个文件。**

### 4.2 退出码

| 码 | 含义 |
|---|---|
| 0 | 无漂移；或 `--bump` 已成功推进基线 |
| 1 | 有漂移需要跟进；或 `--bump` 被拒绝（文件消失 / 读不到） |
| 2 | 网络 / 仓库不可达（不是代码问题） |

> **踩过的坑**：最初 `--bump` 成功后仍按"有漂移"返回 1，导致 workflow 里
> `if node tools/check-upstream.mjs --bump; then` 永远走 else —— bump 明明成功了却被当成失败，
> **PR 一次都没开出来过**，只有 Issue 在响。现在 `--bump` 的语义是"推进基线"，
> 推进成功就返回 0。这个 bug 是靠注入假漂移实测才发现的，光看"无漂移时能过"永远看不出来。

### 4.3 复核完成后再 bump

```bash
node tools/check-upstream.mjs --bump
```

把新 SHA 写回 lock。

**另一个坑**：最初版本允许"文件消失"也 bump，结果把 `null` 固化进基线，
该契约从此**永远检测不出变化**（静默失效）。现在 `--bump` 遇到 `missing` / `error`
直接拒绝：

```
拒绝 bump：1 个契约读不到或已消失
  · status-credits  →  workbuddy2api/internal/server/NOT_EXIST.go
这通常意味着上游把文件改名/移动了。先人工确认真实新路径，改 upstream.lock.json 的 path 字段，再 bump。
```

理由：**漂移检测工具最危险的失败模式不是误报，而是静默失灵。**
宁可让你手工确认一次路径，也不能让它假装一切正常。

## 5. CI 里的两个 workflow（已实测跑通）

| workflow | 什么时候跑 | 做什么 |
|---|---|---|
| `verify.yml` | 每次 push / PR 碰到 `**` 或 `tools/**` | 语法检查 → 25 项钩子断言 → 积分窗口形状回归 |
| `upstream-sync.yml` | 每天 UTC 03:17，或手动触发，或 lock 文件变更 | 跑漂移检测 → 有漂移则 bump 并开 PR + Issue |

`upstream-sync.yml` 为什么开 PR 而不是直接推 main：
**blob 变了不代表我们的代码一定坏，但一定需要人看一眼。**
PR 让你在合并前确认，Issue 保证你不会漏看。

PR 正文长这样（实测输出）：

```
### ◆ 已变更 `status-credits`
- **依赖什么**：GET /status 的顶层 credits 块：available / snapshot / quota / by_realm（…）
- **上游位置**：`workbuddy2api/internal/server/handler.go`
- **改哪个文件**：`index.mjs`
- **影响**：高 —— 字段改名或语义变化，总积分窗口显示不出来或显示成错的值
- **blob**：`000000000000` → `da72bf5e1d55`
```

### 一个仓库设置前提

GitHub 默认**不允许 Actions 创建 PR**，会报：

```
GraphQL: GitHub Actions is not permitted to create or approve pull requests (createPullRequest)
```

打开方式（API）：

```bash
curl -X PUT -H "Authorization: Bearer $TOKEN" \
  https://api.github.com/repos/<owner>/<repo>/actions/permissions/workflow \
  -d '{"default_workflow_permissions":"write","can_approve_pull_request_reviews":true}'
```

或在网页：Settings → Actions → General → Workflow permissions →
勾上 "Allow GitHub Actions to create and approve pull requests"。

## 6. 为什么不直接把上游 vendor 进来（省得检测）

代价是：

- 上游修了 bug，你得自己发现并手动同步
- 上游加了新接口 / 新模型，你得比对两份代码才知道
- 一个 900 多文件的 Go 项目 + 一个 Python 项目，全部变成"你需要理解并维护"的代码

契约基线方案的代价只是**一条命令**。上游改动量再大，我们只看 4 个文件的 blob 变没变。

## 7. 上游基本情况（2026-12-21 实测）

**两个上游当天都在几小时内更新过**，这正好说明这套机制不是纸上谈兵。

| 项目 | HEAD（锁定时） | 最后提交时间 | 许可证 |
|---|---|---|---|
| `misakano7545/workbuddy2api-panel` | `33505d9b` | 2026-12-21 **22:45** | MIT |
| `xiaofan6ya/MiraiHub` | `8f81e819` | 2026-12-21 **21:31**（v1.5.0） | MIT |

两个都是 **MIT 许可**，明确允许修改、商用、再发布，只需保留版权声明。
所以"借鉴它们的协议实现"在法律上没有任何障碍。

> MIT 的原文要求：`The above copyright notice and this permission notice shall be included in all
> copies or substantial portions of the Software.`
> 落到实践：插件 `README.md` 里写明"协议实现参考自 workbuddy2api-panel (MIT, © misakano7545)
> 与 MiraiHub (MIT, © HanHan666666 / Chris)"即可。**这是唯一需要做的事，不影响代码结构。**

## 8. 目录布局与"谁不该进版本库"

推送到 `520042/magpie-workbuddy-panel` 后的布局（桥接相关部分）：

```
magpie-workbuddy2api-bridge/
├── index.mjs                 # 重写协议版插件（原有 52 个文件之一，未改动）
├── lib/  page/  test/        # 同上，原样保留
├── bridge/                   # ← 桥接版插件包本体
│   ├── index.mjs             #   534 行，零依赖
│   ├── package.json          #   magpie.options 默认值在这里
│   └── README.md
├── tools/
│   ├── check-upstream.mjs    # 漂移检测
│   ├── probe-status.mjs      # 连真实网关前验接口形状
│   └── test-hooks.mjs        # 25 项钩子断言
├── docs/                     # 本文件 + 桥接方案
├── upstream.lock.json        # 契约基线（4 条）
└── .github/workflows/        # 上面那两个 workflow
```

`upstream/*/` 的 clone **只用于人工查代码，不进版本库、不进构建产物、不进运行路径**。
真正需要提交的只有 `upstream.lock.json`。检测用的 `.cache/` 已在 `.gitignore` 里。

## 9. 回到你的两个需求

| 需求 | 受上游升级影响的方式 | 应对 |
|---|---|---|
| 1. 模型接入 | `/v1/models` 字段改名，或端点路径变化 | 跑 `check-upstream`，改 `index.mjs` 的 `toMagpieModel` |
| 2a. 分账号积分 | 账号结构里的 `credits` / `realm` / `disabled` 改名 | 改 `accountWindow` 与 `windowsFromStatus` |
| 2b. 总积分 | `/status` 的 `credits` 块改名或语义变化 | 改 `windowsFromStatus`（总积分窗口那段） |

**升级你的插件时，流程永远是这一条：**

```bash
node tools/check-upstream.mjs          # 看报告：哪些契约变了、该改哪个文件
# 按报告改 index.mjs 里对应的函数（一个文件、几行）
node tools/check-upstream.mjs --bump   # 确认无误后推进基线
```

不需要 merge、不需要 rebase、不需要看懂 Go 和 Python。
大多数时候报告会说"全部 4 个契约与基线一致，插件不需要改" —— 那就是什么都不用做。
