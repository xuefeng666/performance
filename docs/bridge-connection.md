# PerfPilot Bridge：页面与本机服务如何建立连接

本文说明 **Bridge** 如何把「任意网页」与运行在 `127.0.0.1` 上的 Node 服务连起来、如何持续上报交互事件，以及实现过程中遇到的主要 **难点、痛点** 与 **对策**。

---

## 1. 目标与整体架构

### 1.1 要解决的问题

- 在 **不部署到目标站点**、**不修改对方服务器** 的前提下，让用户能在 **本机** 接收指定浏览器标签页上的行为数据（点击、输入、滚动、路由变化、DOM 变更、错误等）。
- 交互入口要足够简单：理想情况是 **一行命令**（或等价操作）完成「登记 + 注入」。

### 1.2 三层结构

| 层级 | 职责 |
|------|------|
| **Bridge 服务**（Fastify，`src/server.ts`） | 创建 desk、校验握手、下发探针脚本、接收 `/api/bridge/event`、通过 SSE 向工作台推送、内存中保留最近事件。 |
| **目标页中的探针**（`agent`） | 在页面 **主世界（MAIN world）** 里挂监听，把事件 `POST` 回 Bridge。 |
| **工作台页面**（`GET /`） | 生成 desk、展示 Desk ID/Secret、复制「一行命令」、实时事件列表（过滤 + 分页 + SSE）。 |
| **Chrome 扩展**（`extension/`） | 在 **强 CSP** 站点上，用浏览器 API 把探针注入主世界，绕过 `script-src` 对白名单外脚本的拦截。 |

连接 **不是** WebSocket 长连接双向隧道，而是：**HTTPS 握手注册客户端** + **探针内多次 `fetch` 上报**（无状态、实现简单）。

---

## 2. 连接是怎么实现的

### 2.1 Desk：一次「会话工作台」

1. 用户打开 `http://127.0.0.1:3100/`，点击 **「生成一行命令」**。
2. 前端 `POST /api/bridge/desk`，服务端生成：
   - `deskId`（UUID）
   - `secret`（随机 hex，与 desk 绑定）
3. 内存中登记 `desks`、`clientsByDesk`、`eventLogByDesk`（均为进程内 Map，**重启即清空**）。

同一 desk 下可以有多条 **client**（多个标签、多次连接），每条 client 有独立的 `clientId` 与 `clientKey`（用于校验事件上报）。

### 2.2 第一次握手：`POST /api/bridge/connect`

无论用 **控制台一行** 还是 **扩展**，最终都要向 Bridge 发一个 JSON：

- `d`：deskId  
- `s`：secret  
- `m`：**marker**，一般为 `pp-` + `crypto.randomUUID()`，并写入 **`window.name`**（便于将来若与 CDP/多标签对齐时做唯一性标记；当前纯 HTTP 方案主要依赖 `clientId`）。  
- `u` / `n`：当前页 `location.href`、`document.title`

服务端校验 `deskId` + `secret` 后：

- 若同一 `marker` 已存在对应 client，则 **更新** `lastSeen`、标题与 URL；  
- 否则 **新建** `clientId`、`clientKey`，并加入该 desk 的 client 集合。

响应里返回 `clientId`、`clientKey`，供探针在后续 **`POST /api/bridge/event`** 时带上（字段 `c`、`k`）。

### 2.3 探针（Agent）如何进入页面

探针必须在页面的 **JavaScript 主世界** 里执行，才能：

- `document.addEventListener(...)` 监听到真实用户事件；  
- 改写 `history.pushState` / `replaceState` 等。

实现上有 **两条路径**：

#### 路径 A：控制台「一行命令」（弱 CSP / 本地调试）

一行里顺序通常是：

1. `fetch(.../api/bridge/connect)` → 得到 `j.clientId`、`j.clientKey`。  
2. **优先** 动态插入 `<script src=".../api/bridge/agent.js?c=...&k=...&b=...">`。  
3. **若脚本加载失败**（`onerror）或加载后未执行（约 50ms 内未出现 `window.__ppBridgeAgent`），再 **`fetch` 拉取 `agent.js` 文本并 `(0,eval)(code)`** 兜底。

`agent.js` 由服务端 **`buildAgentScript`** 按参数拼出，内容与扩展里的 `inject-main.js` 逻辑对齐（监听类型一致）。

#### 路径 B：Chrome 扩展（强 CSP，如知乎）

知乎等站的 CSP 通常包含：

```http
script-src 'self' blob: *.zhihu.com ...
```

因此：

- **`http://127.0.0.1:3100/.../agent.js`** 不在白名单 → **`<script src>` 被拦截**；  
- 页面若禁止 **`unsafe-eval`** → **`eval` 同样不可用**。

此时 **路径 A 在页面上无法注入探针**，但 **`fetch` 到本机** 往往仍受 **`connect-src`（或 default-src）** 约束——许多场景下本机调试端口仍允许连接，所以 **握手 `connect` 可能成功**，但 **探针永远起不来**。

**扩展方案**利用 Manifest V3 的：

```txt
chrome.scripting.executeScript({ target: { tabId }, world: "MAIN", ... })
```

由 **扩展** 将代码注入 **MAIN world**，**不经过** 页面 HTML 里的 `script-src` 对外链脚本的限制（这是浏览器对「可信扩展注入」与「页面自己加载的脚本」的区分）。

具体实现拆成两步，避免 **把超大函数序列化进 `executeScript` 的 `func` 参数** 导致失败或不稳定：

1. `executeScript` 只执行一小段：把 `{ base, clientId, clientKey }` 写到 `window.__ppBridgeInjectConfig`。  
2. 再 `executeScript({ files: ["inject-main.js"], world: "MAIN" })`，由 **`inject-main.js`** 读取配置并注册全部监听。

扩展后台里 **`fetch /api/bridge/connect`** 无页面 CSP 限制；`host_permissions` 声明 `http://127.0.0.1/*` 等以保证对本机 Bridge 的访问。

### 2.4 事件上报：`POST /api/bridge/event`

探针内统一调用 `send(ty, p)`：

- `POST /api/bridge/event`  
- Body：`{ c, k, ty, p, ts }`（`c`/`k` 即 clientId/clientKey）

服务端校验通过后写入环形缓冲（按 desk 维度），并通过 **`EventEmitter`** 向订阅了该 desk 的 **SSE** 连接推送，工作台实时追加行（并受过滤与分页约束）。

---

## 3. 实现过程中的难点与痛点

### 3.1 强 CSP：脚本与 `eval` 双杀

**现象**：控制台看到 `connect` 返回 `ok: true`，但随后 **拒绝加载** `agent.js`，或 `eval` 无效；工作台没有 `agent_boot` 之后的事件。

**原因**：`script-src` 不允许本机来源；`unsafe-eval` 被禁止。

**对策**：

- 产品层：工作台文案明确 **知乎等站需用扩展**；  
- 技术层：提供 **`extension/`**，用 **`scripting` + `inject-main.js`** 注入 MAIN world。

### 3.2 HTTPS 页面访问 `http://127.0.0.1`

**现象**：部分环境下 `fetch` 本机也会被混合内容或私有网络策略影响。

**对策**：

- Bridge 对 `connect` / `event` / `agent.js` 响应加上 **`Access-Control-Allow-Origin: *`** 与 **`Access-Control-Allow-Private-Network: true`**（配合 OPTIONS），降低从公网 HTTPS 页访问本机的失败率；  
- 仍失败时只能 **本机 HTTPS** 或 **仅 HTTP 页调试**（文档中已说明）。

### 3.3 进程重启导致 `401` 与「假连接」

**现象**：控制台仍打印着上一次成功的 `connect` 日志，但 **`POST /api/bridge/event` 返回 401**。

**原因**：`clientId` / `clientKey` 与 desk 全在 **内存**；**重启 Node** 后旧 client 不存在，页面里若还有旧探针（或误以为仍有效），就会 **UNKNOWN_CLIENT** 或 **KEY_MISMATCH**。

**对策**：

- API 返回更明确的 `error` 与中文 `message`，提示 **重新生成 desk 并重新连接/注入**；  
- 服务端对 401 打 **warn 日志**，便于对照终端排查。

### 3.4 扩展：Service Worker 显示「无效」

**现象**：`chrome://extensions` 里 **PerfPilot** 的 Service Worker 显示 **无效/未激活**。

**原因**：MV3 下后台 Service Worker **按需休眠** 是常态，不等于扩展损坏。

**对策**：文档说明 **点击扩展图标或重新加载扩展** 即可唤醒；注入逻辑不依赖 SW 常驻。

### 3.5 扩展：`executeScript(func: 巨型函数)` 不稳定

**痛点**：把整段探针作为 `func` 传给 `executeScript`，依赖 Chrome **序列化** 函数字节码，体积大时可能失败或难调试。

**对策**：改为 **`inject-main.js` 文件注入** + 仅用极小 `func` 写入 `window.__ppBridgeInjectConfig`。

### 3.6 历史包袱：Playwright 附着 + 多标签

早期方案曾用 **CDP 附着**、按 `BrowserContext` / `window.name` 配对标签，存在 **只监听一个 Page**、**多 Context** 找不到标签等问题。当前 Bridge **刻意收敛** 为：**页面自证握手 + 探针上报**，不再依赖本机 Chrome 调试端口，降低心智负担；强 CSP 则交给扩展。

---

## 4. 工作台：过滤与分页

- **过滤**：按事件类型（`click`、`dom_mutation` 等）勾选；未知新类型默认展示，避免探针升级后「消失」。  
- **分页**：对 **过滤后的列表** 分页，避免 DOM 一次渲染过多行；缓冲仍 capped（如 500 条），与服务端环形缓冲概念独立但数量级一致。  
- **SSE**：`GET /api/bridge/stream?desk=...`，连接建立后推送 `connect` 与 `activity` 两类事件，工作台 `ingestActivityEvent` 更新缓冲并重绘当前页。

---

## 5. 文件与入口一览

| 路径 | 作用 |
|------|------|
| `src/server.ts` | Bridge API + 工作台 HTML/内联脚本 + `buildAgentScript` |
| `extension/manifest.json` | MV3 权限：`scripting`、`activeTab`、`tabs`、`host_permissions` |
| `extension/background.js` | 握手 `fetch` + 两次 `executeScript`（配置 + `inject-main.js`） |
| `extension/inject-main.js` | 与 `buildAgentScript` 对齐的探针逻辑 |
| `extension/popup.html` / `popup.js` | 填写 Bridge 地址、Desk ID、Secret 并触发注入 |

---

## 6. 局限与可扩展方向

- **整页导航 / 刷新** 后探针丢失，需 **重新执行一行或扩展注入**（未做持久化 content script 自动重注）。  
- **未劫持 `fetch`/XHR**，网络层细粒度审计需另加 monkey-patch（仍可能受 CSP 限制）。  
- **会话仅存内存**，生产环境若要多实例或持久化，需引入 Redis/DB 与鉴权。  
- **安全**：Desk `secret` 与 `clientKey` 等同调试口令，**勿提交到公开仓库或发给不可信方**。

---

## 7. 小结

| 步骤 | 作用 |
|------|------|
| `POST /api/bridge/desk` | 创建 desk，得到 `deskId` + `secret` |
| `POST /api/bridge/connect` | 校验 desk，分配 `clientId` + `clientKey` |
| 探针进入页面 | 弱 CSP：脚本 URL 或 `eval`；强 CSP：**扩展** 注入 `inject-main.js` |
| `POST /api/bridge/event` | 持续上报；依赖内存会话，**服务重启需全流程重来** |

**核心矛盾**是：页面安全策略（CSP）与本机调试需求之间的冲突；**核心解法**是：**握手仍用页面内 `fetch`（在允许时）+ 探针用扩展注入主世界（在不允许外链脚本时）**。

---

*文档版本与仓库实现一致；若你改动 API 或扩展流程，请同步更新本节。*
