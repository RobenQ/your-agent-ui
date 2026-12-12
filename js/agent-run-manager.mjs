import { randomUUID } from "node:crypto";

function createPhase(turnId) {
  return {
    turnId,
    node: null,
    content: "",
    reasoning: "",
    tools: [],
    toolIndexes: new Map()
  };
}

function toolKey(event) {
  const callId = event.tool_call_id || event.id;
  const name = event.name || event.tool || event.tool_name || "tool";
  return callId ? `id:${callId}` : `name:${name}`;
}

function applyAgentEvent(phase, event) {
  if (event.type === "reasoning") {
    phase.reasoning += String(event.content || "");
    return;
  }
  if (event.type === "token") {
    phase.content += String(event.content || "");
    return;
  }
  if (event.type === "node") {
    phase.node = event.name || phase.node;
    return;
  }
  if (event.type === "tool_start") {
    const name = event.name || event.tool || event.tool_name || "tool";
    const tool = {
      role: "tool",
      phase: "start",
      toolName: name,
      toolInput: event.input ?? event.args ?? event.arguments,
      toolCallId: event.tool_call_id || event.id || null,
      turnId: phase.turnId
    };
    phase.toolIndexes.set(toolKey(event), phase.tools.length);
    phase.tools.push(tool);
    return;
  }
  if (event.type === "tool_end") {
    const name = event.name || event.tool || event.tool_name || "tool";
    let output = event.output ?? event.result ?? event.content;
    if (output === undefined || output === null || output === "") {
      output = "（工具执行完成，但无返回内容）";
    }
    const index = phase.toolIndexes.get(toolKey(event));
    if (index !== undefined) {
      phase.tools[index] = {
        ...phase.tools[index],
        phase: "end",
        toolOutput: output
      };
    } else {
      phase.tools.push({
        role: "tool",
        phase: "end",
        toolName: name,
        toolOutput: output,
        toolCallId: event.tool_call_id || event.id || null,
        turnId: phase.turnId
      });
    }
  }
}

function phaseMessages(phase, stopped = false) {
  const messages = phase.tools.map((tool) => {
    if (tool.phase === "end") return tool;
    return {
      ...tool,
      phase: "end",
      toolOutput: tool.toolOutput ?? "（未收到结果）"
    };
  });
  if (phase.content || phase.reasoning) {
    messages.push({
      role: "agent",
      content: phase.content,
      reasoning: phase.reasoning,
      node: stopped ? "已停止" : phase.node || "agent"
    });
  }
  return messages;
}

async function consumeSse(response, onEvent) {
  if (!response.ok) {
    const body = await response.text();
    throw new Error(`Agent request failed (${response.status}): ${body.slice(0, 500)}`);
  }
  if (!response.body) throw new Error("Agent response has no stream body");

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let interrupt = null;

  const processLine = (line) => {
    if (!line.startsWith("data:")) return;
    const raw = line.slice(5).trim();
    if (!raw || raw === "[DONE]") return;
    const event = JSON.parse(raw);
    onEvent(event);
    if (event.type === "interrupt" && !interrupt) interrupt = event;
  };

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split("\n");
    buffer = lines.pop() || "";
    for (const line of lines) processLine(line);
  }
  if (buffer) processLine(buffer);
  return interrupt;
}

export class AgentRunManager {
  constructor({
    agentBaseUrl,
    sessionRepository,
    workspaceManager,
    publishSession,
    broadcast
  }) {
    this.agentBaseUrl = agentBaseUrl;
    this.sessionRepository = sessionRepository;
    this.workspaceManager = workspaceManager;
    this.publishSession = publishSession;
    this.broadcast = broadcast;
    this.runs = new Map();
  }

  list() {
    return [...this.runs.values()].map((run) => this.#publicRun(run));
  }

  has(sessionId) {
    return this.runs.has(sessionId);
  }

  async start({ sessionId, message, tools, clientId }) {
    if (this.runs.has(sessionId)) throw new Error("Session already has an active run");
    if (!this.sessionRepository.get(sessionId)) throw new Error("Session not found");
    const text = String(message || "").trim();
    if (!text) throw new Error("Message is required");

    const session = this.sessionRepository.update(sessionId, (current) => {
      current.messages.push({ role: "user", content: text, node: null });
      if (current.title === "新会话") current.title = text.slice(0, 20);
      return current;
    });
    this.publishSession(session);

    const run = {
      id: randomUUID(),
      sessionId,
      clientId: clientId || null,
      tools: Array.isArray(tools) ? tools : [],
      status: "running",
      phase: null,
      interrupt: null,
      abortController: null,
      stopped: false
    };
    this.runs.set(sessionId, run);
    this.broadcast("run.started", this.#publicRun(run));
    void this.#execute(run, "invoke", { message: text });
    return this.#publicRun(run);
  }

  async resume({ sessionId, runId, interruptId, answer, clientId }) {
    const run = this.#requireRun(sessionId, runId);
    if (run.status !== "waiting" || !run.interrupt) {
      throw new Error("Run is not waiting for input");
    }
    const activeInterruptId = run.interrupt.interrupt?.id || null;
    if (activeInterruptId && interruptId !== activeInterruptId) {
      throw new Error("Interrupt id does not match");
    }

    const label = this.#answerLabel(run.interrupt, answer);
    const session = this.sessionRepository.update(sessionId, (current) => {
      current.messages.push({
        role: "interrupt",
        content: run.interrupt.interrupt?.message || "需要审批",
        result: label
      });
      return current;
    });
    this.publishSession(session);

    const previousInterrupt = run.interrupt;
    run.interrupt = null;
    run.status = "running";
    this.broadcast("run.resumed", {
      ...this.#publicRun(run),
      interruptId: activeInterruptId,
      result: label
    });
    void this.#execute(run, "resume", {
      answer,
      interruptId: previousInterrupt.interrupt?.id || null
    });
    return this.#publicRun(run);
  }

  async cancel({ sessionId, runId }) {
    const run = this.#requireRun(sessionId, runId);
    const wasWaiting = run.status === "waiting";
    run.stopped = true;
    run.status = "stopping";
    this.broadcast("run.stopping", this.#publicRun(run));
    run.abortController?.abort();
    try {
      await fetch(
        `${this.agentBaseUrl}/chat/${encodeURIComponent(sessionId)}/cancel`,
        { method: "POST" }
      );
    } catch (error) {
      console.warn(`[agent] Cancel request failed: ${error.message}`);
    }
    if (wasWaiting) await this.#finish(run, "stopped");
    return this.#publicRun(run);
  }

  async close() {
    for (const run of this.runs.values()) {
      run.stopped = true;
      run.abortController?.abort();
    }
    this.runs.clear();
  }

  #requireRun(sessionId, runId) {
    const run = this.runs.get(sessionId);
    if (!run || (runId && run.id !== runId)) throw new Error("Active run not found");
    return run;
  }

  #publicRun(run) {
    return {
      runId: run.id,
      sessionId: run.sessionId,
      status: run.status,
      turnId: run.phase?.turnId || null,
      phase: run.phase
        ? {
            turnId: run.phase.turnId,
            node: run.phase.node,
            content: run.phase.content,
            reasoning: run.phase.reasoning
          }
        : null,
      interrupt: run.interrupt
    };
  }

  #answerLabel(interruptInfo, answer) {
    const options = interruptInfo.interrupt?.response?.options;
    const option = Array.isArray(options)
      ? options.find((item) => item?.value === answer)
      : null;
    return `已选择：${option?.label || answer}`;
  }

  async #execute(run, mode, input) {
    const turnId = `turn-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    run.phase = createPhase(turnId);
    run.abortController = new AbortController();
    this.broadcast("run.phase_started", this.#publicRun(run));

    const body = {
      thread_id: run.sessionId,
      tools: run.tools
    };
    let path;
    if (mode === "invoke") {
      path = "/chat/invoke_stream";
      body.message = input.message;
    } else {
      path = "/chat/resume_stream";
      body.resume = input.answer;
      if (input.interruptId) body.interrupt_id = input.interruptId;
    }

    try {
      const response = await fetch(`${this.agentBaseUrl}${path}`, {
        method: "POST",
        headers: {
          Accept: "text/event-stream",
          "Content-Type": "application/json"
        },
        body: JSON.stringify(body),
        signal: run.abortController.signal
      });
      const interrupt = await consumeSse(response, (event) => {
        if (event.type !== "interrupt") applyAgentEvent(run.phase, event);
        this.broadcast("agent.event", {
          runId: run.id,
          sessionId: run.sessionId,
          turnId,
          event
        });
      });

      await this.#persistPhase(run);
      if (!interrupt) {
        await this.#finish(run, "completed");
        return;
      }

      const kind = interrupt.interrupt?.kind;
      if (kind === "external_tool") {
        const answer = await this.#executeExternalTool(run, interrupt);
        await this.#execute(run, "resume", {
          answer,
          interruptId: interrupt.interrupt?.id || null
        });
        return;
      }
      if (kind === "tool_approval") {
        run.interrupt = interrupt;
        run.status = "waiting";
        this.broadcast("run.waiting", this.#publicRun(run));
        return;
      }
      await this.#finish(run, "completed");
    } catch (error) {
      if (run.stopped && error.name === "AbortError") {
        await this.#persistPhase(run, true);
        await this.#finish(run, "stopped");
        return;
      }
      this.broadcast("agent.event", {
        runId: run.id,
        sessionId: run.sessionId,
        turnId,
        event: { type: "error", message: error.message }
      });
      run.phase.content += `\n[错误] ${error.message}`;
      await this.#persistPhase(run);
      await this.#finish(run, "error");
    }
  }

  async #executeExternalTool(run, interruptInfo) {
    const toolCall = interruptInfo.interrupt?.data?.tool_call;
    const result = {
      type: "tool_result",
      tool_call_id: toolCall?.id || null,
      name: toolCall?.name || null,
      is_error: false,
      result: null
    };
    if (!result.tool_call_id || !result.name) {
      result.is_error = true;
      result.error = {
        message: "external_tool 中断缺少有效的 tool_call.id 或 tool_call.name"
      };
      return JSON.stringify(result);
    }
    try {
      result.result = await this.workspaceManager.callTool(
        run.sessionId,
        result.name,
        toolCall?.args || {}
      );
      result.is_error = result.result?.isError === true;
    } catch (error) {
      result.is_error = true;
      result.error = { message: error.message };
    }
    return JSON.stringify(result);
  }

  async #persistPhase(run, stopped = false) {
    if (!run.phase) return;
    const phase = run.phase;
    const messages = phaseMessages(phase, stopped);
    run.phase = null;
    if (messages.length === 0) return;
    const session = this.sessionRepository.update(run.sessionId, (current) => {
      current.messages.push(...messages);
      return current;
    });
    this.publishSession(session);
  }

  async #finish(run, status) {
    run.status = status;
    run.abortController = null;
    this.broadcast("run.completed", this.#publicRun(run));
    this.runs.delete(run.sessionId);
  }
}
