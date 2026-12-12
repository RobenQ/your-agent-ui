# your-agent-ui

一个基于 Electron 的 chat agent 桌面应用。

配合 `your-agent`、`your-agent-mcp-server` 使用，可快速实现一个支持 tool call、工具调用审批、skill 的 chat agent。

## 启动

要求 Node.js 24 或更高版本。

```bash
npm install
npm start
```

该命令会同时启动：

- Electron 桌面窗口
- Agent UI：`http://127.0.0.1:2617`
- 按会话按需启动的本地 Filesystem MCP（stdio）

如需仅启动原有 Web 版本：

```bash
npm run start:web
```

## 打包

生成当前 Mac 架构的 `.dmg` 与 `.zip`：

```bash
npm run dist:mac
```

生成 Windows x64 NSIS 安装包：

```bash
npm run dist:win
```

产物位于 `dist/`。开发模式下 Filesystem MCP 默认授权项目目录；安装包模式下默认授权当前用户家目录中的 `your-agent` 目录（首次启动时自动创建），也可在启动前通过 `MCP_ROOT` 指定。

当前构建未配置 Apple Developer 签名与公证，适合本机测试。正式分发时需提供 Developer ID Application 证书并完成 notarization。

Filesystem MCP 默认仅允许读取当前项目目录。可通过环境变量调整：

```bash
# 开启写入权限
MCP_READ_ONLY=false npm start

# 修改默认工作空间
MCP_ROOT=/path/to/workspace npm start
```

## 本地服务设置

点击左侧底部的“设置”进入配置页。Electron 桌面端可修改：

- 默认工作空间（底层配置为 `MCP_ROOT`）
- 修改项目空间文件
- Web 端口（底层配置为 `UI_PORT`）
- Agent 服务地址（底层配置为 `AGENT_BASE_URL`）
- 是否允许局域网设备访问（底层配置为 `ALLOW_LAN_ACCESS`，默认关闭）

配置保存后需要重启应用。桌面端提供“保存设置”和“保存并重启”；Web 端仅可查看配置，配置控件禁用且不显示保存按钮。`PUT /local-settings` 对 Web 请求固定返回 `403`，桌面端通过 Electron IPC 保存，不经过 HTTP 写接口。

Electron 桌面端通过系统原生文件夹选择器切换会话工作目录。Web 端使用页面内的目录浏览器查看桌面主机“默认工作空间”下的目录，并将所选目录绑定到当前会话，不会在桌面主机上弹出系统选择器，也不能浏览授权根之外的位置。这两种操作都不修改应用配置。

Web 目录浏览器只接收当前 Node 进程生成的不透明 `directoryId`、目录名称和层级关系，不接收目录绝对路径。Node 在列目录和最终选择时都会重新解析真实路径，并拒绝伪造 ID、`..` 越界以及指向授权根之外的符号链接或 Windows junction。目录采用按需加载，移动端使用全屏选择界面。

配置优先级为：环境变量 > 设置页保存值 > 默认值。开发模式配置保存在 `.electron-data/settings.json`，安装包配置保存在 Electron 用户数据目录。桌面窗口与通过同一本地服务打开的浏览器页面共享这份配置。

### 局域网访问

默认只监听 `127.0.0.1`，其他设备无法访问。需要共享 Web 端时，在桌面端设置页开启“允许局域网设备访问”并重启；服务会监听 `0.0.0.0`，启动日志会输出可访问的 `LAN UI` 地址。

也可以通过环境变量临时开启：

```bash
ALLOW_LAN_ACCESS=true npm run start:web
```

开启后，同一 RFC1918 私有网络或链路本地网络内的 IPv4 设备可以访问页面和 `/local-*` 接口，公网来源仍会返回 `403`。局域网设备将能读取会话并调用当前配置允许的本地工具，因此只应在可信网络中开启。

## 功能

- Node 统一代理 Agent SSE，渲染进程不直连云端 Agent
- 桌面窗口与浏览器页面实时同步会话、流式消息、工具调用和审批状态
- 移动端默认收起会话栏，通过顶部菜单按钮打开会话抽屉
- Web 端可浏览并选择桌面主机授权工作空间内的目录，桌面端继续使用原生目录选择器
- 流式输出（token 逐字渲染 + 光标动画）
- Reasoning 流式展示（生成时展开、正文开始后自动折叠、支持历史重放）
- **Markdown 渲染**（标题、粗体/斜体、代码块、表格、列表、引用、链接等）
- 工具调用展示（`tool_start` / `tool_end`，**可折叠气泡，默认折叠**）
- 工具调用审批（interrupt → 批准/拒绝 → 自动恢复）
- 多会话管理，由本地服务统一持久化到 `sessions.json`（最多 100 个会话 / 每会话 1000 条消息）
- 支持多会话并发执行；切换会话不影响后台流，停止操作仅作用于当前会话
- 本地服务设置页，可配置默认工作空间、文件修改权限及 UI 端口
- 会话执行期间发送按钮切换为停止按钮，点击后调用后端取消接口并关闭当前 SSE 流
- **会话重命名 / 删除**（悬停会话项显示操作按钮）
- 历史消息完整重放（含 node 标签、tool 消息、审批记录）

## 目录结构

```
your-agent-ui/
├── electron/
│   ├── main.mjs        # Electron 主进程与本地服务生命周期
│   └── preload.cjs     # 沙箱兼容的安全预加载层
├── index.html          # 页面结构
├── css/index.css       # 样式
├── js/index.mjs        # 主逻辑
├── js/agent-run-manager.mjs # Agent 流管理、归档与中断处理
├── js/markdown.mjs     # 轻量 Markdown 渲染器（无依赖）
├── js/session-store.mjs # 带 revision 的共享会话存储
└── js/start.mjs        # UI、Filesystem MCP 与 MCP Client 启动服务
```

## 配置后端地址

默认后端为 `http://127.0.0.1:8090`。该地址只由本地 Node 服务访问，浏览器和 Electron 渲染进程不会直连 Agent。可通过以下方式覆盖（优先级从高到低）：

1. 环境变量：`AGENT_BASE_URL=http://your-host:8090`
2. 设置页中的“Agent 服务地址”

旧版本的 `agent_base_url` 与 `agent_chat_sessions` 会在首次打开时迁移到共享文件，迁移成功后清除对应的浏览器存储。

## 实时同步架构

```text
Electron 窗口 ─┐
               ├─ /local-* ─ 本地 Node ─ /chat/* ─ Agent
浏览器页面 ────┘       │
                       ├─ sessions.json
                       ├─ WorkspaceManager / Filesystem MCP
                       └─ /local-events 广播
```

- 打开 Electron 启动日志中的 UI 地址，即可让浏览器页面接入桌面端正在使用的同一个本地服务。
- Node 持有所有运行状态，并通过 `/local-events` 向全部页面广播 token、reasoning、tool、interrupt、完成和取消事件。
- `external_tool` 由 Node 调用当前会话的 Filesystem MCP；浏览器只渲染服务端事件，不伪造工具事件。
- 每次会话写入都会增加 `revision`。旧版本写入返回 `409`，避免两个页面静默覆盖彼此的数据。
- SSE 断线重连后，服务端返回完整会话与活动运行快照，页面据此恢复进行中的回复或审批。

### 同步前提与边界

会话同步采用“单主机、多个访问端”模型。Electron 窗口和其他设备的浏览器必须连接到同一个本地 Node 服务，该 Node 才是会话数据与运行状态的唯一数据源。

启用局域网访问后，其他设备通过启动日志中的地址接入，例如：

```text
http://192.168.1.20:2617
```

每台设备如果分别启动自己的 Electron 或 `npm run start:web`，就会分别创建 Node 服务和 `sessions.json`，这些独立实例之间不会同步。当前没有云端会话存储，也不支持跨主机复制。

### 首次连接与断线恢复

1. 页面为当前标签生成独立 `clientId`，并通过 `EventSource` 订阅 `GET /local-events`。
2. Node 建立连接后立即发送 `sync.ready`，内容包含完整会话列表和所有活动运行快照。
3. 页面用该快照更新本地内存，恢复当前会话、流式回复或待审批状态。
4. SSE 断开后浏览器自动重连；新连接再次接收完整快照，不依赖补发断线期间的逐条事件。

因此，`/local-events` 中的事件序号只用于当前 Node 进程内的事件排序，不作为持久化消息日志。Node 重启后仍以 `sessions.json` 和当前运行快照为准。

### 消息同步流程

1. 任一设备调用 `POST /local-chat/invoke`，Node 先把用户消息写入 `sessions.json`。
2. Node 创建该会话的运行状态并广播 `run.started`、`run.phase_started`。
3. Node 请求 Agent 的 `/chat/invoke_stream`，将收到的 `token`、`reasoning`、`tool_start`、`tool_end` 和 `interrupt` 包装为 `agent.event`，实时广播给所有设备。
4. 若出现工具审批，Node 广播 `run.waiting`；任一设备提交审批后，Node 记录审批结果并广播 `run.resumed`。
5. `external_tool` 由 Node 调用当前会话的 Filesystem MCP，执行结果再通过 Agent 的 `/chat/resume_stream` 恢复。
6. 每个阶段结束时，Node 将工具消息和 Agent 最终内容一次性写入会话，并广播 `session.updated`。
7. 运行完成、失败或取消后，Node 广播 `run.completed`；所有设备据此结束实时气泡并重新使用持久化消息渲染。

主要广播事件：

| 事件 | 用途 |
|---|---|
| `sync.ready` | 新连接的完整会话和活动运行快照 |
| `session.updated` / `session.deleted` | 会话持久化变更 |
| `run.started` / `run.phase_started` | 建立实时运行和阶段 |
| `agent.event` | token、reasoning、工具等 Agent 流事件 |
| `run.waiting` / `run.resumed` | 工具审批等待与恢复 |
| `run.stopping` / `run.completed` | 取消中与最终结束状态 |

### 一致性与冲突控制

- `sessions.json` 只由主机上的 `SessionRepository` 写入，并使用临时文件加重命名的方式原子替换。
- 每次会话写入都会递增 `revision`。页面更新或删除会话时必须携带自己看到的 `expectedRevision`。
- 若另一个设备已经写入新版本，旧设备的操作返回 `409 Session revision conflict`，不会静默覆盖新数据。
- 普通页面写入携带 `sourceClientId`；发起页面使用 HTTP 响应更新自身，忽略同源广播，其他设备使用广播更新。
- Agent 运行产生的会话变更不指定来源，因此包括发起设备在内的所有页面都会收到。
- 同一会话同一时间只允许一个活动运行；不同会话可以并发执行。

### 数据与安全边界

- 持久化会话位于主机的 `sessions.json`，最多保存 100 个会话、每个会话 1000 条消息。
- 活动运行、未结束的流式 phase 和待审批信息保存在 Node 内存中；已完成阶段会写入 `sessions.json`。
- 局域网 Web 端可以读取和操作会话、发送消息及调用当前允许的本地工具，但不能修改应用配置；`PUT /local-settings` 固定返回 `403`。
- Web 目录浏览仅限 `MCP_ROOT`（设置页中的“默认工作空间”）及其真实子目录；目录接口不返回绝对路径，最终选择必须使用服务端签发的 `directoryId`。
- 开启局域网访问应仅用于可信网络。

## 本地接口

| 协议 | 路径 | 说明 |
|---|---|---|
| SSE | `GET /local-events` | 订阅会话与运行实时事件，连接后先返回完整快照 |
| JSON | `POST /local-chat/invoke` | 启动一次 Agent 运行 |
| JSON | `POST /local-chat/resume` | 提交审批结果并恢复运行 |
| JSON | `POST /local-chat/cancel` | 取消指定运行 |
| JSON | `GET /local-runs` | 查询所有活动运行 |
| JSON | `GET /local-settings` | 读取当前配置；HTTP 写入被禁止 |
| JSON | `GET /local-workspace-browser/roots` | 返回 Web 可浏览的授权根目录标识与名称 |
| JSON | `GET /local-workspace-browser/children?directory_id=...` | 按需返回指定目录的面包屑和直属子目录 |
| JSON | `PUT /local-workspace` | 绑定会话工作目录；Web 提交 `directoryId`，Electron 可提交原生 `workspaceRoot` |
| JSON | `GET/PUT/PATCH/POST/DELETE /local-sessions` | 会话读取、写入、增量修改、迁移与删除 |

## Agent 接口约定

以下接口只由本地 Node 调用：

| 协议 | 路径 | 说明 |
|---|---|---|
| SSE | `POST /chat/invoke_stream` | 首次发送，`text/event-stream` |
| SSE | `POST /chat/resume_stream` | 审批后恢复 |
| JSON | `POST /chat/{thread_id}/cancel` | 取消指定会话当前正在执行的任务 |

首次发送与中断恢复都会携带当前会话启动时获取的 function-tool 定义：

```json
{
  "thread_id": "session-...",
  "message": "读取 README",
  "tools": [
    {
      "type": "function",
      "function": {
        "name": "read_text_file",
        "description": "Read a text file",
        "parameters": {
          "type": "object",
          "properties": {
            "path": { "type": "string" }
          },
          "required": ["path"]
        }
      }
    }
  ]
}
```

`/chat/resume_stream` 使用同一 `tools` 字段，并额外携带 `resume` 与可选的 `interrupt_id`。同一轮中断循环始终复用首次发送时的工具快照。

SSE 事件格式：

```json
{ "type": "token", "content": "..." }
{ "type": "reasoning", "content": "..." }
{ "type": "node", "name": "..." }
{ "type": "tool_start", "name": "...", "input": {} }
{ "type": "tool_end", "name": "...", "output": "..." }
{
  "type": "interrupt",
  "role": "system",
  "opType": "interrupt",
  "interrupt": {
    "id": "...",
    "version": 1,
    "kind": "tool_approval",
    "message": "即将调用工具，请确认是否继续。",
    "data": { "tool_names": ["search", "calculate"] },
    "response": {
      "type": "choice",
      "required": true,
      "options": [
        { "value": "y", "label": "允许" },
        { "value": "n", "label": "拒绝" }
      ]
    }
  }
}
{
  "type": "interrupt",
  "role": "system",
  "opType": "interrupt",
  "interrupt": {
    "id": "...",
    "version": 1,
    "kind": "external_tool",
    "message": "请在客户端执行工具并返回执行结果。",
    "data": {
      "tool_call": {
        "id": "call_123",
        "name": "read_text_file",
        "args": { "path": "/path/to/file" }
      }
    },
    "response": {
      "type": "tool_result",
      "required": true
    }
  }
}
{ "type": "error", "message": "..." }
{ "type": "done" }
```

`external_tool` 会由 Node 中当前会话的本地 MCP 执行，并将结果序列化为 JSON 字符串，通过 `/chat/resume_stream` 的 `resume` 字段回传：

```json
{
  "thread_id": "session-...",
  "interrupt_id": "...",
  "resume": "{\"type\":\"tool_result\",\"tool_call_id\":\"call_123\",\"name\":\"read_text_file\",\"is_error\":false,\"result\":{}}"
}
```

## 会话管理

- **重命名**：鼠标悬停在会话项上，点击 ✏️ 按钮，原地变为输入框。
  - `Enter` 确认，`Esc` 取消，失焦自动确认。
  - 标题最长 50 字符，空标题不保存。
- **删除**：点击 🗑️ 按钮，二次确认后删除。
  - 若删除的是当前会话，自动切换到剩余列表第一个；若无剩余会话则自动新建。
- 流式生成中禁止重命名/删除，避免状态错乱。

## 工具调用气泡

- 每次工具调用渲染为一个**可折叠气泡**，**默认折叠**，只显示头部（图标 + 工具名）。
- 点击头部（或键盘 Enter / 空格）展开/收起，查看参数与结果。
- `tool_start` 与 `tool_end` **合并为同一个气泡**：开始时显示「🔧 调用工具」，结束后原地更新为「✅ 工具完成」并补充结果，不会产生两个气泡。
- 历史重放时同样保持折叠状态与完整参数/结果。
- 兼容多种后端字段名：`name`/`tool`/`tool_name`、`input`/`args`/`arguments`、`output`/`result`/`content`。

### 排查：工具气泡不显示

1. 打开浏览器控制台，查看是否有 `[agent-ui] 未处理的事件类型:` 日志——若有，说明后端事件名不是 `tool_start`/`tool_end`。
2. 查看是否有 `事件处理失败:` 错误——已做保护，单个事件异常不会中断整个流。
3. 确认后端确实发送了 `tool_start` / `tool_end` 事件（可在 Network → EventStream 中查看）。

## Markdown 渲染

- 使用自研轻量渲染器 `js/markdown.mjs`，**无第三方依赖、可离线**。
- **安全**：先整体 HTML 转义再生成受控标签，杜绝 XSS。
- **性能**：流式过程中保持纯文本（避免每 token 重解析），流结束后一次性渲染为 Markdown。
- 支持：标题、粗体/斜体/删除线、行内代码、代码块（带语言标识）、链接、图片、有序/无序列表、引用、分割线、表格。
- 仅 `agent` 消息启用 Markdown；`user` / `tool` 消息保持纯文本。
