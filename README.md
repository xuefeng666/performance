# PerfPilot Bridge

**当前唯一目标：** 在任意网页的开发者工具 Console 里粘贴**一行**代码，让该页面与本机服务登记连接。

**设计说明（连接原理、难点与对策）：** 见 [docs/bridge-connection.md](docs/bridge-connection.md)。

## 使用

```bash
npm install
npm run dev
# 或: npm run build && npm start
```

浏览器打开 **http://127.0.0.1:3100/**（端口可用 `PORT` 环境变量修改）。

1. 点击 **「生成一行命令」**  
2. **复制** textarea 中的整行  
3. 在**目标网站**打开 Console，粘贴并回车  
4. 若成功，控制台会打印 `ok: true`，工作台「已连接页面」列表会出现该页  

## API（极简）

| 方法 | 路径 | 说明 |
|------|------|------|
| `POST` | `/api/bridge/desk` | 创建 desk，返回 `oneLiner` |
| `POST` | `/api/bridge/connect` | 注册页面，返回 `clientId` + `clientKey` |
| `GET` | `/api/bridge/agent.js?c=&k=&b=` | 探针脚本（由一行命令在连接成功后 `fetch` + `eval`） |
| `POST` | `/api/bridge/event` | 探针上报：`ty` 为事件类型，`p` 为 JSON 负载 |
| `GET` | `/api/bridge/clients?desk=<id>` | 已连接页面列表 |
| `GET` | `/api/bridge/events?desk=<id>` | 最近事件（环形缓冲） |
| `GET` | `/api/bridge/stream?desk=<id>` | SSE：连接变化 + 实时活动事件 |

## 强 CSP 站点（如知乎）

页面若禁止外链 `script-src` 与 `eval`，控制台一行无法注入探针。请使用 **`extension/`** 目录下的 Chrome 扩展：

1. Chrome 打开 `chrome://extensions` → 开发者模式 → **加载未打包的扩展程序**（或「加载已解压的扩展程序」，同一功能）→ 选本项目 **`extension`** 文件夹（内含 `manifest.json`）。  
   - 卡片上 **Service Worker 显示「无效」** 多为 MV3 休眠，属正常；点一次扩展图标或 **「重新加载」** 扩展后会唤醒。若注入失败，在扩展卡片上点 **⟳ 重新加载** 后再试。  
2. 工作台点「生成一行命令」后，复制页面上的 **Desk ID**、**Secret**。  
3. 打开目标站标签 → 点扩展图标 → 粘贴 **Bridge 地址**（默认 `http://127.0.0.1:3100`）、Desk ID、Secret → **在当前标签页握手并注入探针**。  
4. 回到工作台应能看到带 `via: "extension"` 的 `agent_boot` 及后续事件。

## 限制说明

- 从 **HTTPS** 页面请求 **http://127.0.0.1** 可能被浏览器拦截（扩展内 `fetch` 已声明 `host_permissions`，一般可连本机 Bridge）。
- 控制台方案仍受页面 **CSP** 约束；扩展方案在 **当前标签** 由浏览器注入主世界脚本，可绕过常见 `script-src`。
- 未注入探针的页面不会上报；未实现全局 `fetch` 劫持（可按需再加）。

## 遗留代码

原先的任务 / Playwright 采集等实现已移到 `legacy/` 目录，**默认不参与编译**。当前 `tsconfig.json` 仅编译 `src/server.ts`。
