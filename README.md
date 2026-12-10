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
- Agent UI：`http://127.0.0.1:4173`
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

点击左侧底部的“设置”进入配置页，可修改：

- 默认工作空间（底层配置为 `MCP_ROOT`）
- 修改项目空间文件
- `UI_PORT`

配置保存后需要重启应用。Electron 与 Web 模式均支持通过系统文件夹选择器选择目录；Electron 额外支持“保存并重启”。

配置优先级为：环境变量 > 设置页保存值 > 默认值。开发模式配置保存在 `.electron-data/settings.json`，安装包配置保存在 Electron 用户数据目录。

## 功能

- **SSE** 流式通信
- 流式输出（token 逐字渲染 + 光标动画）
- Reasoning 流式展示（生成时展开、正文开始后自动折叠、支持历史重放）
- **Markdown 渲染**（标题、粗体/斜体、代码块、表格、列表、引用、链接等）
- 工具调用展示（`tool_start` / `tool_end`，**可折叠气泡，默认折叠**）
- 工具调用审批（interrupt → 批准/拒绝 → 自动恢复）
- 多会话管理，本地持久化（localStorage，最多 15 个会话 / 每会话 200 条消息）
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
│   └── preload.mjs     # 安全预加载层
├── index.html          # 页面结构
├── css/index.css       # 样式
├── js/index.mjs        # 主逻辑
├── js/markdown.mjs     # 轻量 Markdown 渲染器（无依赖）
└── js/start.mjs        # UI、Filesystem MCP 与 MCP Client 启动服务
```

## 配置后端地址

默认后端为 `http://192.168.124.6:8090`。可通过以下方式覆盖（优先级从高到低）：

1. URL 参数：`index.html?base=http://your-host:8090`
2. localStorage：`localStorage.setItem("agent_base_url", "http://your-host:8090")`
3. 修改 `js/index.mjs` 中的 `DEFAULT_CONFIG.baseUrl`

## 后端接口约定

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

`external_tool` 会由当前会话的本地 MCP 执行，并将结果序列化为 JSON 字符串，通过 `/chat/resume_stream` 的 `resume` 字段回传：

```json
{
  "thread_id": "session-...",
  "interrupt_id": "...",
  "resume": "{\"type\":\"tool_result\",\"tool_call_id\":\"call_123\",\"name\":\"read_text_file\",\"is_error\":false,\"result\":{}}"
}
```

## 本次优化要点

- 修复流式内容回填错位（`syncAgentContent` 启发式 → 显式 `persistTurn`）
- 流式期间不再逐 token 写 localStorage，结束后一次性持久化
- 修复「流式中新建会话导致内容串会话」问题（会话快照校验）
- 历史重放完整保留 node 标签 / tool 消息 / 审批记录
- SSE 解析兼容 `data:` 无空格、多行、`[DONE]`，解析失败不再静默吞错
- 滚动节流（requestAnimationFrame）、错误气泡样式、无障碍属性
- 后端地址可配置化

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
