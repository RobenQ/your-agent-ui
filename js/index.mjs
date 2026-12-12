/**
 * your-agent-ui 前端主逻辑（优化版）
 * 修复：工具调用气泡标题状态不实时更新（需刷新页面才变「已完成」）
 * ------------------------------------------------------------
 * 结构：
 *   1. CONFIG        配置（本地服务统一管理）
 *   2. SessionStore  会话持久化（Node sessions.json）
 *   3. state         运行时状态
 *   4. UI            渲染层（消息 / 会话列表 / 状态栏）
 *   5. Transport     SSE 传输层
 *   6. Controller    发送入口 + 中断审批循环
 * ------------------------------------------------------------
 */
import { render as renderMarkdown } from "./markdown.mjs";

(function () {
	"use strict";

	// ==================== 1. 配置 ====================
	const DEFAULT_CONFIG = {
		baseUrl: "http://127.0.0.1:8090",
	};
	const CLIENT_ID =
		typeof crypto.randomUUID === "function"
			? crypto.randomUUID()
			: "client-" + Date.now() + "-" + Math.random().toString(36).slice(2, 10);

	// ==================== 2. 会话持久化 ====================
	const STORAGE_KEY = "agent_chat_sessions";
	const MAX_SESSIONS = 100;
	const MAX_MESSAGES = 1000;
	const MAX_INPUT_LINES = 8;

	const SessionStore = {
		sessions: [],
		writeQueue: Promise.resolve(),

		async initialize() {
			const response = await fetch("/local-sessions", {
				headers: { Accept: "application/json" },
			});
			const payload = await parseLocalResponse(response);
			this.sessions = Array.isArray(payload.sessions) ? payload.sessions : [];

			const legacy = this.readLegacySessions();
			if (legacy.length > 0) {
				const importResponse = await fetch("/local-sessions", {
					method: "POST",
					headers: {
						Accept: "application/json",
						"Content-Type": "application/json",
					},
					body: JSON.stringify({ sessions: legacy }),
				});
				const imported = await parseLocalResponse(importResponse);
				this.sessions = Array.isArray(imported.sessions) ? imported.sessions : [];
			}
			localStorage.removeItem(STORAGE_KEY);
			this.sortAndTrim();
		},

		readLegacySessions() {
			try {
				const raw = localStorage.getItem(STORAGE_KEY);
				const list = raw ? JSON.parse(raw) : [];
				return Array.isArray(list) ? list : [];
			} catch (error) {
				console.warn("忽略无法迁移的旧会话", error);
				return [];
			}
		},

		sortAndTrim() {
			this.sessions.sort((a, b) => b.updatedAt - a.updatedAt);
			if (this.sessions.length > MAX_SESSIONS) {
				this.sessions = this.sessions.slice(0, MAX_SESSIONS);
			}
		},

		loadAll() {
			this.sortAndTrim();
			return this.sessions;
		},

		enqueue(operation, propagateError = false) {
			const task = this.writeQueue.then(operation);
			this.writeQueue = task.catch((error) => {
				console.error("会话持久化失败", error);
			});
			return propagateError ? task : this.writeQueue;
		},

		persist(session, propagateError = false) {
			const snapshot = JSON.parse(JSON.stringify(session));
			return this.enqueue(async () => {
				const response = await fetch("/local-sessions", {
					method: "PUT",
					headers: {
						Accept: "application/json",
						"Content-Type": "application/json",
					},
					body: JSON.stringify({
						session: snapshot,
						expectedRevision: snapshot.revision || 0,
						clientId: CLIENT_ID,
					}),
				});
				const payload = await parseLocalResponse(response);
				this.applyRemote(payload.session);
			}, propagateError);
		},

		async create() {
			const session = {
				id: "session-" + Date.now() + "-" + Math.random().toString(36).slice(2, 8),
				title: "新会话",
				messages: [],
				workspaceRoot: null,
				updatedAt: Date.now(),
				revision: 0,
			};
			this.sessions.unshift(session);
			this.sortAndTrim();
			await this.persist(session, true);
			return session;
		},

		update(session) {
			if (!session) return;
			if (session.messages.length > MAX_MESSAGES) {
				session.messages = session.messages.slice(-MAX_MESSAGES);
			}
			const idx = this.sessions.findIndex((s) => s.id === session.id);
			session.updatedAt = Date.now();
			if (idx >= 0) this.sessions[idx] = session;
			else this.sessions.unshift(session);
			this.sortAndTrim();
			return this.persist(session);
		},

		get(sessionId) {
			return this.loadAll().find((s) => s.id === sessionId) || null;
		},

		/** 删除指定会话，返回删除后的列表 */
		async remove(sessionId) {
			const target = this.get(sessionId);
			this.sessions = this.sessions.filter((s) => s.id !== sessionId);
			await this.enqueue(async () => {
				const query = new URLSearchParams({
					session_id: sessionId,
					client_id: CLIENT_ID,
				});
				if (target) query.set("expected_revision", String(target.revision || 0));
				const response = await fetch(
					`/local-sessions?${query}`,
					{ method: "DELETE", headers: { Accept: "application/json" } }
				);
				await parseLocalResponse(response);
			}, true);
			return this.loadAll();
		},

		patch(sessionId, changes) {
			return this.enqueue(async () => {
				const target = this.get(sessionId);
				if (!target) throw new Error("会话不存在");
				const response = await fetch("/local-sessions", {
					method: "PATCH",
					headers: {
						Accept: "application/json",
						"Content-Type": "application/json",
					},
					body: JSON.stringify({
						sessionId,
						changes,
						expectedRevision: target.revision || 0,
						clientId: CLIENT_ID,
					}),
				});
				const payload = await parseLocalResponse(response);
				this.applyRemote(payload.session);
			});
		},

		applyRemote(session) {
			if (!session?.id) return null;
			const existing = this.sessions.find((item) => item.id === session.id);
			if (existing) Object.assign(existing, session);
			else this.sessions.push(session);
			this.sortAndTrim();
			return existing || session;
		},

		reset(sessions) {
			const currentById = new Map(this.sessions.map((session) => [session.id, session]));
			this.sessions = (Array.isArray(sessions) ? sessions : []).map((session) => {
				const existing = currentById.get(session.id);
				if (existing) {
					Object.assign(existing, session);
					return existing;
				}
				return session;
			});
			this.sortAndTrim();
		},

		/** 重命名会话，返回是否成功 */
		rename(sessionId, title) {
			const name = String(title || "").trim();
			if (!name) return false;
			const target = this.sessions.find((s) => s.id === sessionId);
			if (!target) return false;
			target.title = name.slice(0, 50);
			// 重命名不改变排序时间，保持列表位置稳定
			void this.patch(sessionId, { title: target.title });
			return true;
		},

		async setWorkspace(sessionId, workspaceRoot) {
			const target = this.sessions.find((s) => s.id === sessionId);
			if (!target) return false;
			const resolvedRoot = workspaceRoot || null;
			await this.enqueue(async () => {
				const response = await fetch("/local-sessions", {
					method: "PATCH",
					headers: {
						Accept: "application/json",
						"Content-Type": "application/json",
					},
					body: JSON.stringify({
						sessionId,
						changes: { workspaceRoot: resolvedRoot },
						expectedRevision: target.revision || 0,
						clientId: CLIENT_ID,
					}),
				});
				const payload = await parseLocalResponse(response);
				this.applyRemote(payload.session);
			}, true);
			return true;
		},
	};

	// ==================== 3. 运行时状态 ====================
	const state = {
		currentSession: null,
		runs: new Map(),
		view: "chat",
		eventSource: null,
		settingsWritable: false,
		mobileSidebarOpen: false,
	};

	// ==================== 4. UI 层 ====================
	const dom = {
		chatContainer: document.getElementById("chatContainer"),
		userInput: document.getElementById("userInput"),
		sendBtn: document.getElementById("sendBtn"),
		sessionListEl: document.getElementById("sessionList"),
		chatPage: document.getElementById("chatPage"),
		selectWorkspaceBtn: document.getElementById("selectWorkspaceBtn"),
		workspaceButtonLabel: document.getElementById("workspaceButtonLabel"),
		sidebar: document.querySelector(".sidebar"),
		sidebarBackdrop: document.getElementById("sidebarBackdrop"),
		mobileMenuBtn: document.getElementById("mobileMenuBtn"),
		mobileSidebarCloseBtn: document.getElementById("mobileSidebarCloseBtn"),
		settingsPage: document.getElementById("settingsPage"),
		settingsBtn: document.getElementById("settingsBtn"),
		settingsForm: document.getElementById("settingsForm"),
		settingsFeedback: document.getElementById("settingsFeedback"),
		agentBaseUrlInput: document.getElementById("agentBaseUrlInput"),
		mcpRootInput: document.getElementById("mcpRootInput"),
		uiPortInput: document.getElementById("uiPortInput"),
		modifyWorkspaceFilesInput: document.getElementById("modifyWorkspaceFilesInput"),
		allowLanAccessInput: document.getElementById("allowLanAccessInput"),
		selectMcpRootBtn: document.getElementById("selectMcpRootBtn"),
		reloadSettingsBtn: document.getElementById("reloadSettingsBtn"),
		saveRestartBtn: document.getElementById("saveRestartBtn"),
		saveSettingsBtn: document.getElementById("saveSettingsBtn"),
		directoryDialog: document.getElementById("directoryDialog"),
		directoryDialogCloseBtn: document.getElementById("directoryDialogCloseBtn"),
		directoryBreadcrumbs: document.getElementById("directoryBreadcrumbs"),
		directoryBrowserStatus: document.getElementById("directoryBrowserStatus"),
		directoryList: document.getElementById("directoryList"),
		directorySelection: document.getElementById("directorySelection"),
		directoryCancelBtn: document.getElementById("directoryCancelBtn"),
		directorySelectBtn: document.getElementById("directorySelectBtn"),
	};
	const desktopBridge = window.desktopApp;
	const mobileLayout = window.matchMedia("(max-width: 760px)");
	state.settingsWritable =
		typeof desktopBridge?.saveSettings === "function";

	function setMobileSidebarOpen(open, { restoreFocus = false } = {}) {
		const isOpen = mobileLayout.matches && Boolean(open);
		state.mobileSidebarOpen = isOpen;
		dom.sidebar.classList.toggle("mobile-open", isOpen);
		dom.sidebarBackdrop.hidden = !isOpen;
		dom.mobileMenuBtn.setAttribute("aria-expanded", String(isOpen));
		dom.mobileMenuBtn.setAttribute(
			"aria-label",
			isOpen ? "收起会话列表" : "打开会话列表"
		);
		document.body.classList.toggle("sidebar-open", isOpen);
		dom.sidebar.inert = mobileLayout.matches && !isOpen;
		dom.sidebar.setAttribute(
			"aria-hidden",
			String(mobileLayout.matches && !isOpen)
		);
		if (isOpen) {
			document.getElementById("newSessionBtn")?.focus();
		} else if (restoreFocus && mobileLayout.matches) {
			dom.mobileMenuBtn.focus();
		}
	}

	function setView(view, { renderList = true } = {}) {
		setMobileSidebarOpen(false);
		state.view = view;
		dom.chatPage.hidden = view !== "chat";
		dom.settingsPage.hidden = view !== "settings";
		dom.settingsBtn.classList.toggle("active", view === "settings");
		dom.settingsBtn.setAttribute(
			"aria-current",
			view === "settings" ? "page" : "false"
		);
		if (renderList) renderSessionList();
	}

	function showChatView(options) {
		setView("chat", options);
	}

	function setSettingsFeedback(message = "", type = "") {
		dom.settingsFeedback.textContent = message;
		dom.settingsFeedback.className = "settings-feedback";
		if (type) dom.settingsFeedback.classList.add(type);
	}

	function setSettingsBusy(busy) {
		[
			dom.agentBaseUrlInput,
			dom.mcpRootInput,
			dom.uiPortInput,
			dom.modifyWorkspaceFilesInput,
			dom.allowLanAccessInput,
			dom.selectMcpRootBtn,
		].forEach((element) => {
			if (element) element.disabled = busy || !state.settingsWritable;
		});
		[
			dom.reloadSettingsBtn,
			dom.saveRestartBtn,
			dom.saveSettingsBtn,
		].forEach((element) => {
			if (element) element.disabled = busy;
		});
		dom.settingsForm.setAttribute("aria-busy", String(busy));
	}

	function applySettingsAccess() {
		dom.saveRestartBtn.hidden = !state.settingsWritable;
		dom.saveSettingsBtn.hidden = !state.settingsWritable;
		setSettingsBusy(false);
	}

	async function parseSettingsResponse(response) {
		let payload = {};
		try {
			payload = await response.json();
		} catch {
			// Preserve the HTTP status as the fallback error.
		}
		if (!response.ok) {
			throw new Error(payload.error || `请求失败（HTTP ${response.status}）`);
		}
		return payload;
	}

	async function parseLocalResponse(response) {
		let payload = {};
		try {
			payload = await response.json();
		} catch {
			// Keep the HTTP status as the fallback error.
		}
		if (!response.ok) {
			throw new Error(payload.error || `请求失败（HTTP ${response.status}）`);
		}
		return payload;
	}

	function setWorkspaceStatus(workspaceRoot, error = false) {
		const fullText = workspaceRoot || "未设置工作目录";
		const pathParts = String(workspaceRoot || "")
			.split(/[\\/]/)
			.filter(Boolean);
		const isPath = pathParts.length > 1;
		dom.workspaceButtonLabel.textContent =
			isPath ? pathParts.at(-1) : "工作目录";
		dom.selectWorkspaceBtn.title = fullText;
		dom.selectWorkspaceBtn.setAttribute(
			"aria-label",
			error ? fullText : `工作目录：${fullText}`
		);
		dom.selectWorkspaceBtn.classList.toggle("error", error);
	}

	async function ensureSessionWorkspace(
		session,
		{ workspaceRoot, directoryId } = {}
	) {
		if (!session) throw new Error("会话不存在");
		const body = { sessionId: session.id };
		if (workspaceRoot) body.workspaceRoot = workspaceRoot;
		if (directoryId) body.directoryId = directoryId;

		const response = await fetch("/local-workspace", {
			method: "PUT",
			headers: {
				Accept: "application/json",
				"Content-Type": "application/json",
			},
			body: JSON.stringify(body),
		});
		const payload = await parseLocalResponse(response);
		const resolvedRoot = payload.workspace?.workspaceRoot || null;
		const workspaceChanged = session.workspaceRoot !== resolvedRoot;
		if (workspaceChanged) {
			await SessionStore.setWorkspace(session.id, resolvedRoot);
		}
		session.workspaceRoot = resolvedRoot;
		if (state.currentSession?.id === session.id) {
			state.currentSession.workspaceRoot = resolvedRoot;
			setWorkspaceStatus(resolvedRoot);
		}
		return payload.workspace;
	}

	async function refreshSessionWorkspace(session) {
		if (!session) return;
		dom.selectWorkspaceBtn.disabled = true;
		if (state.currentSession?.id === session.id) {
			setWorkspaceStatus("正在准备工作目录…");
		}
		try {
			await ensureSessionWorkspace(session);
		} catch (error) {
			if (state.currentSession?.id === session.id) {
				setWorkspaceStatus(`工作目录不可用：${error.message}`, true);
			}
		} finally {
			if (state.currentSession?.id === session.id) {
				dom.selectWorkspaceBtn.disabled = false;
			}
		}
	}

	async function selectSessionWorkspace() {
		const session = state.currentSession;
		if (!session) return;

		if (typeof desktopBridge?.selectDirectory !== "function") {
			await openDirectoryBrowser(session);
			return;
		}

		try {
			const selected = await desktopBridge.selectDirectory();
			if (!selected) return;

			dom.selectWorkspaceBtn.disabled = true;
			setWorkspaceStatus("正在切换工作目录…");
			await ensureSessionWorkspace(session, { workspaceRoot: selected });
		} catch (error) {
			if (state.currentSession?.id === session.id) {
				setWorkspaceStatus(`切换失败：${error.message}`, true);
			}
		} finally {
			if (state.currentSession?.id === session.id) {
				dom.selectWorkspaceBtn.disabled = false;
			}
		}
	}

	const directoryBrowserState = {
		sessionId: null,
		current: null,
		busy: false,
	};

	function setDirectoryBrowserBusy(busy, message = "") {
		directoryBrowserState.busy = busy;
		dom.directoryBrowserStatus.textContent = message;
		dom.directorySelectBtn.disabled = busy || !directoryBrowserState.current;
		dom.directoryDialogCloseBtn.disabled = busy;
		dom.directoryCancelBtn.disabled = busy;
	}

	function closeDirectoryBrowser() {
		if (directoryBrowserState.busy || !dom.directoryDialog.open) return;
		dom.directoryDialog.close();
		directoryBrowserState.sessionId = null;
		directoryBrowserState.current = null;
		dom.selectWorkspaceBtn.focus();
	}

	function renderDirectoryBreadcrumbs(breadcrumbs) {
		dom.directoryBreadcrumbs.replaceChildren();
		breadcrumbs.forEach((directory, index) => {
			if (index > 0) {
				const separator = document.createElement("span");
				separator.className = "directory-breadcrumb-separator";
				separator.textContent = "›";
				separator.setAttribute("aria-hidden", "true");
				dom.directoryBreadcrumbs.append(separator);
			}
			const button = document.createElement("button");
			button.type = "button";
			button.textContent = directory.name;
			button.title = directory.name;
			button.disabled = index === breadcrumbs.length - 1;
			button.addEventListener("click", () => {
				void loadDirectory(directory.id);
			});
			dom.directoryBreadcrumbs.append(button);
		});
	}

	function renderDirectoryChildren(children) {
		dom.directoryList.replaceChildren();
		if (children.length === 0) {
			const empty = document.createElement("div");
			empty.className = "directory-list-empty";
			empty.textContent = "此目录中没有子目录";
			dom.directoryList.append(empty);
			return;
		}

		for (const directory of children) {
			const button = document.createElement("button");
			button.className = "directory-list-item";
			button.type = "button";
			button.setAttribute("role", "listitem");
			button.title = directory.name;

			const icon = document.createElement("span");
			icon.className = "directory-list-icon";
			icon.textContent = "📁";
			icon.setAttribute("aria-hidden", "true");
			const name = document.createElement("span");
			name.className = "directory-list-name";
			name.textContent = directory.name;
			const arrow = document.createElement("span");
			arrow.className = "directory-list-arrow";
			arrow.textContent = "›";
			arrow.setAttribute("aria-hidden", "true");
			button.append(icon, name, arrow);
			button.addEventListener("click", () => {
				void loadDirectory(directory.id);
			});
			dom.directoryList.append(button);
		}
	}

	async function loadDirectory(directoryId) {
		setDirectoryBrowserBusy(true, "正在读取目录…");
		dom.directoryList.setAttribute("aria-busy", "true");
		try {
			const query = new URLSearchParams({ directory_id: directoryId });
			const response = await fetch(
				`/local-workspace-browser/children?${query}`,
				{ headers: { Accept: "application/json" } }
			);
			const payload = await parseLocalResponse(response);
			directoryBrowserState.current = payload.directory;
			renderDirectoryBreadcrumbs(payload.breadcrumbs || []);
			renderDirectoryChildren(payload.children || []);
			dom.directorySelection.textContent =
				`当前目录：${payload.directory.name}`;
			setDirectoryBrowserBusy(false);
		} catch (error) {
			directoryBrowserState.current = null;
			dom.directoryList.replaceChildren();
			setDirectoryBrowserBusy(false, `无法读取目录：${error.message}`);
		} finally {
			dom.directoryList.removeAttribute("aria-busy");
		}
	}

	async function openDirectoryBrowser(session) {
		if (dom.directoryDialog.open) return;
		directoryBrowserState.sessionId = session.id;
		directoryBrowserState.current = null;
		dom.directoryBreadcrumbs.replaceChildren();
		dom.directoryList.replaceChildren();
		dom.directorySelection.textContent = "";
		dom.directoryDialog.showModal();
		setDirectoryBrowserBusy(true, "正在读取授权目录…");
		try {
			const response = await fetch("/local-workspace-browser/roots", {
				headers: { Accept: "application/json" },
			});
			const payload = await parseLocalResponse(response);
			const root = payload.roots?.[0];
			if (!root) throw new Error("没有可浏览的授权目录");
			await loadDirectory(root.id);
		} catch (error) {
			directoryBrowserState.current = null;
			setDirectoryBrowserBusy(false, `无法打开目录浏览器：${error.message}`);
		}
	}

	async function selectBrowserDirectory() {
		const directory = directoryBrowserState.current;
		const session = SessionStore.get(directoryBrowserState.sessionId);
		if (!directory || !session || directoryBrowserState.busy) return;

		setDirectoryBrowserBusy(true, "正在切换工作目录…");
		try {
			await ensureSessionWorkspace(session, { directoryId: directory.id });
			directoryBrowserState.busy = false;
			dom.directoryDialog.close();
			directoryBrowserState.sessionId = null;
			directoryBrowserState.current = null;
			dom.selectWorkspaceBtn.focus();
		} catch (error) {
			setDirectoryBrowserBusy(false, `切换失败：${error.message}`);
		}
	}

	function applySettingsToForm(settings) {
		dom.agentBaseUrlInput.value = settings.agentBaseUrl || "";
		dom.mcpRootInput.value = settings.mcpRoot || "";
		dom.uiPortInput.value = settings.uiPort || "";
		dom.modifyWorkspaceFilesInput.checked = settings.mcpReadOnly === false;
		dom.allowLanAccessInput.checked = settings.allowLanAccess === true;
	}

	async function loadSettingsForm() {
		setSettingsBusy(true);
		setSettingsFeedback("正在读取配置…");
		try {
			const response = await fetch("/local-settings", {
				headers: { Accept: "application/json" },
			});
			const payload = await parseSettingsResponse(response);
			applySettingsToForm(payload.settings);

			if (!state.settingsWritable) {
				setSettingsFeedback("Web 端仅支持查看配置，请在桌面端修改。");
			} else {
				const hasPendingChanges =
					JSON.stringify(payload.settings) !== JSON.stringify(payload.active);
				setSettingsFeedback(
					hasPendingChanges ? "已保存的配置将在重启后生效。" : "当前配置已生效。",
					hasPendingChanges ? "" : "success"
				);
			}
		} catch (error) {
			setSettingsFeedback(error.message, "error");
		} finally {
			setSettingsBusy(false);
		}
	}

	async function showSettingsView() {
		setView("settings");
		await loadSettingsForm();
	}

	function readSettingsForm() {
		if (!dom.settingsForm.reportValidity()) return null;
		const settings = {
			agentBaseUrl: dom.agentBaseUrlInput.value.trim(),
			mcpRoot: dom.mcpRootInput.value.trim(),
			uiPort: Number(dom.uiPortInput.value),
			mcpReadOnly: !dom.modifyWorkspaceFilesInput.checked,
			allowLanAccess: dom.allowLanAccessInput.checked,
		};
		return settings;
	}

	async function saveSettings({ restart = false } = {}) {
		if (!state.settingsWritable) {
			setSettingsFeedback("Web 端不允许修改配置。", "error");
			return;
		}
		const settings = readSettingsForm();
		if (!settings) return;

		setSettingsBusy(true);
		setSettingsFeedback("正在保存配置…");
		try {
			await desktopBridge.saveSettings(settings);
			setSettingsFeedback(
				restart ? "配置已保存，正在重启…" : "配置已保存，重启应用后生效。",
				"success"
			);
			if (restart && typeof desktopBridge?.restart === "function") {
				await desktopBridge.restart();
			}
		} catch (error) {
			setSettingsFeedback(error.message, "error");
		} finally {
			setSettingsBusy(false);
		}
	}

	function escapeHtml(str) {
		return String(str).replace(
			/[&<>"']/g,
			(c) =>
				({
					"&": "&amp;",
					"<": "&lt;",
					">": "&gt;",
					'"': "&quot;",
					"'": "&#39;",
				})[c]
		);
	}

	function formatTime(ts) {
		const d = new Date(ts);
		const pad = (n) => String(n).padStart(2, "0");
		return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
	}

	/**
	 * 安全序列化：兼容字符串、循环引用、undefined、函数等。
	 * 避免 JSON.stringify 抛错导致整个流中断。
	 */
	function safeStringify(value) {
		if (value === undefined) return "";
		if (typeof value === "string") return value;
		try {
			return JSON.stringify(value, null, 2);
		} catch (e) {
			try {
				// 处理循环引用
				const seen = new WeakSet();
				return JSON.stringify(
					value,
					(k, v) => {
						if (typeof v === "object" && v !== null) {
							if (seen.has(v)) return "[Circular]";
							seen.add(v);
						}
						return v;
					},
					2
				);
			} catch (e2) {
				return String(value);
			}
		}
	}

	// 滚动节流：避免每个 token 都触发 layout
	let scrollScheduled = false;
	function scrollToBottom() {
		if (scrollScheduled) return;
		scrollScheduled = true;
		requestAnimationFrame(() => {
			dom.chatContainer.scrollTop = dom.chatContainer.scrollHeight;
			scrollScheduled = false;
		});
	}

	function resizeUserInput() {
		const input = dom.userInput;
		const style = getComputedStyle(input);
		const lineHeight =
			parseFloat(style.lineHeight) || parseFloat(style.fontSize) * 1.5;
		const borderHeight =
			parseFloat(style.borderTopWidth) + parseFloat(style.borderBottomWidth);
		const paddingHeight =
			parseFloat(style.paddingTop) + parseFloat(style.paddingBottom);
		const maxHeight =
			lineHeight * MAX_INPUT_LINES + paddingHeight + borderHeight;

		input.style.height = "auto";
		const contentHeight = input.scrollHeight + borderHeight;
		const hasOverflow = contentHeight > maxHeight;
		input.style.height = Math.min(contentHeight, maxHeight) + "px";
		input.style.overflowY = hasOverflow ? "auto" : "hidden";
	}

	/** 创建节点标签旁的 loading 转圈元素 */
	function createNodeSpinner() {
		const spinner = document.createElement("span");
		spinner.className = "node-spinner";
		spinner.setAttribute("role", "status");
		spinner.setAttribute("aria-label", "正在处理");
		return spinner;
	}

	/**
	 * 切换 agent 气泡的「进行中」状态：
	 * loading=true 时在节点标签旁插入转圈，false 时移除并标记 done。
	 */
	function setNodeLoading(agentDiv, loading) {
		if (!agentDiv) return;
		const tag = agentDiv.querySelector(".node-tag");
		if (!tag) return;
		const existing = tag.querySelector(".node-spinner");
		if (loading) {
			if (!existing) tag.appendChild(createNodeSpinner());
			agentDiv.classList.add("streaming");
			agentDiv.classList.remove("done");
		} else {
			if (existing) existing.remove();
			agentDiv.classList.remove("streaming");
			agentDiv.classList.add("done");
		}
	}

	/** 创建 reasoning 折叠区；流式生成时展开，完成后自动收起。 */
	function createReasoningBlock(reasoning = "", streaming = false) {
		const details = document.createElement("details");
		details.className = "reasoning";
		details.open = streaming;

		const summary = document.createElement("summary");
		summary.innerHTML = `
			<span class="reasoning-title">思考过程</span>
			<span class="reasoning-status">${streaming ? "生成中" : "已完成"}</span>
		`;

		const content = document.createElement("div");
		content.className = "reasoning-content";
		content.textContent = reasoning;

		details.appendChild(summary);
		details.appendChild(content);
		return details;
	}

	function ensureReasoningBlock(agentDiv) {
		let details = agentDiv.querySelector(".reasoning");
		if (details) return details;

		details = createReasoningBlock("", true);
		const content = agentDiv.querySelector(":scope > .content");
		agentDiv.insertBefore(details, content || null);
		return details;
	}

	function appendReasoning(agentDiv, delta) {
		if (delta == null) return;
		const details = ensureReasoningBlock(agentDiv);
		const content = details.querySelector(".reasoning-content");
		if (content) {
			content.textContent += String(delta);
			// reasoning 超出最大高度后，始终跟随最新的流式内容。
			content.scrollTop = content.scrollHeight;
		}
		details.open = true;
		scrollToBottom();
	}

	function finalizeReasoning(agentDiv) {
		const details = agentDiv && agentDiv.querySelector(".reasoning");
		if (!details) return;
		const status = details.querySelector(".reasoning-status");
		if (status) status.textContent = "已完成";
		details.classList.add("done");
		details.open = false;
	}

	/**
	 * 渲染一条消息气泡。
	 * - agent：Markdown 渲染
	 * - tool：可折叠气泡（默认折叠）
	 * - user：纯文本
	 * @param {object} msg  { role, content, node?, toolName?, toolInput?, toolOutput?, phase? }
	 * @param {object} opts { markdown?: boolean }
	 * @returns {HTMLElement}
	 */
	function renderMessage(msg, opts = {}) {
		if (msg.role === "tool") return renderToolMessage(msg);

		const div = document.createElement("div");
		div.className = `message ${msg.role}`;

		if (msg.role === "agent") {
			const tag = document.createElement("div");
			tag.className = "node-tag";
			const nameEl = document.createElement("span");
			nameEl.className = "node-name";
			nameEl.textContent = msg.node || "agent";
			tag.appendChild(nameEl);
			// 会话进行中：节点名旁显示 loading 转圈（流式结束时由 setNodeLoading 移除）
			if (opts.loading) {
				tag.appendChild(createNodeSpinner());
				div.classList.add("streaming");
			}
			div.appendChild(tag);
			if (msg.reasoning) {
				div.appendChild(createReasoningBlock(msg.reasoning, false));
			}
		}

		const text = document.createElement("span");
		text.className = "content";

		const useMarkdown =
			opts.markdown !== undefined ? opts.markdown : msg.role === "agent";
		if (useMarkdown) {
			text.classList.add("markdown");
			text.innerHTML = renderMarkdown(msg.content || "");
		} else {
			text.textContent = msg.content || "";
		}
		div.appendChild(text);

		(opts.container || dom.chatContainer).appendChild(div);
		scrollToBottom();
		return div;
	}

	/**
	 * 构建单个工具调用的内容体（参数 / 结果）。
	 * 供工具组内的工具项复用。
	 */
	function buildToolBody(msg) {
		const body = document.createElement("div");
		body.className = "tool-body";

		if (msg.toolInput !== undefined) {
			const sec = document.createElement("div");
			sec.className = "tool-section";
			sec.innerHTML = `<div class="tool-label">参数</div><pre class="tool-pre">${escapeHtml(
				safeStringify(msg.toolInput)
			)}</pre>`;
			body.appendChild(sec);
		}
		if (msg.toolOutput !== undefined) {
			const sec = document.createElement("div");
			sec.className = "tool-section";
			sec.innerHTML = `<div class="tool-label">结果</div><pre class="tool-pre">${escapeHtml(
				safeStringify(msg.toolOutput)
			)}</pre>`;
			body.appendChild(sec);
		}
		// 兼容旧数据：只有 content 字段
		if (msg.toolInput === undefined && msg.toolOutput === undefined && msg.content) {
			const sec = document.createElement("div");
			sec.className = "tool-section";
			sec.innerHTML = `<pre class="tool-pre">${escapeHtml(msg.content)}</pre>`;
			body.appendChild(sec);
		}
		// 完全无内容时给出占位，避免展开后空白
		if (!body.childNodes.length) {
			const sec = document.createElement("div");
			sec.className = "tool-section";
			sec.innerHTML = `<pre class="tool-pre">（无参数/结果）</pre>`;
			body.appendChild(sec);
		}
		return body;
	}

	/**
	 * 创建工具组容器（一轮 = 一次 invoke_stream / resume_stream）。
	 * 结构：
	 *   <div class="message tool-group collapsible collapsed">
	 *     <div class="tool-group-header">🔧 工具调用 (N) · 进行中 <span class="chevron">▸</span></div>
	 *     <div class="tool-group-body">
	 *       <div class="tool-item collapsible collapsed">…</div>
	 *     </div>
	 *   </div>
	 */
	function createToolGroup(container = dom.chatContainer, beforeNode = null) {
		const group = document.createElement("div");
		group.className = "message tool-group collapsible collapsed";

		const header = document.createElement("div");
		header.className = "tool-group-header";
		header.setAttribute("role", "button");
		header.setAttribute("tabindex", "0");
		header.setAttribute("aria-expanded", "false");
		header.innerHTML = `
      <span class="tool-group-title">🔧 工具调用 (0) · 进行中</span>
      <span class="chevron">▸</span>
    `;

		const body = document.createElement("div");
		body.className = "tool-group-body";

		group.appendChild(header);
		group.appendChild(body);

		const toggle = () => {
			const collapsed = group.classList.toggle("collapsed");
			header.setAttribute("aria-expanded", String(!collapsed));
		};
		header.addEventListener("click", toggle);
		header.addEventListener("keydown", (e) => {
			if (e.key === "Enter" || e.key === " ") {
				e.preventDefault();
				toggle();
			}
		});

		group._body = body;
		group._header = header;
		group._items = [];

		if (beforeNode?.parentNode === container) {
			container.insertBefore(group, beforeNode);
		} else {
			container.appendChild(group);
		}
		scrollToBottom();
		return group;
	}

	/** 刷新工具组头部摘要（数量 + 状态 + 工具名） */
	function refreshToolGroupHeader(group) {
		const title = group._header.querySelector(".tool-group-title");
		if (!title) return;
		const total = group._items.length;
		const pending = group._items.filter((it) => it.msg && it.msg.phase !== "end").length;
		// total 为 0 时不应判定为已完成
		const status = total > 0 && pending === 0 ? "已完成" : "进行中";
		group.classList.toggle("done", total > 0 && pending === 0);
		// 工具名摘要：去重后拼接，超过 3 个用 … 省略
		const names = [];
		group._items.forEach((it) => {
			const n = it.msg && it.msg.toolName;
			if (n && names.indexOf(n) === -1) names.push(n);
		});
		let nameStr = "";
		if (names.length) {
			nameStr =
				" · " +
				(names.length > 3
					? names.slice(0, 3).join(", ") + " …"
					: names.join(", "));
		}
		title.textContent = `🔧 工具调用 (${total}) · ${status}${nameStr}`;
	}

	/**
	 * 向工具组追加一个工具项（默认折叠，可单独展开）。
	 * @returns {{item: HTMLElement, msg: object}}
	 */
	function appendToolItem(group, msg, opts = {}) {
		const item = document.createElement("div");
		item.className = "tool-item collapsible collapsed";

		const phase = msg.phase || "start";
		const icon = phase === "end" ? "✅" : "🔧";
		const label = phase === "end" ? "工具完成" : "调用工具";
		const name = msg.toolName || "tool";

		if (phase === "end") item.classList.add("done");

		const header = document.createElement("div");
		header.className = "tool-header";
		header.setAttribute("role", "button");
		header.setAttribute("tabindex", "0");
		header.setAttribute("aria-expanded", "false");
		header.innerHTML = `
      <span class="tool-title">${icon} ${label}: <strong>${escapeHtml(name)}</strong></span>
      <span class="chevron">▸</span>
    `;

		const body = buildToolBody(msg);
		item.appendChild(header);
		item.appendChild(body);

		const toggle = () => {
			const collapsed = item.classList.toggle("collapsed");
			header.setAttribute("aria-expanded", String(!collapsed));
		};
		header.addEventListener("click", toggle);
		header.addEventListener("keydown", (e) => {
			if (e.key === "Enter" || e.key === " ") {
				e.preventDefault();
				toggle();
			}
		});

		// 关键：只创建一次 entry，同时放进 _items 和返回
		const entry = { item, msg };
		group._body.appendChild(item);
		group._items.push(entry);          // _items 里存的是 entry
		refreshToolGroupHeader(group);
		scrollToBottom();
		if (
			opts.autoExpand &&
			group._items.length === 1 &&
			group.classList.contains("collapsed")
		) {
			group.classList.remove("collapsed");
			group._header.setAttribute("aria-expanded", "true");
		}

		scrollToBottom();
		return entry;                      // 返回同一个 entry
	}

	/**
	 * 原地更新工具项（tool_start → tool_end 合并）。
	 * 保留当前展开/折叠状态，只更新头部与内容体。
	 */
	function updateToolItem(group, entry, msg) {
		const phase = msg.phase || "start";
		const icon = phase === "end" ? "✅" : "🔧";
		const label = phase === "end" ? "工具完成" : "调用工具";
		const name = msg.toolName || "tool";

		const title = entry.item.querySelector(".tool-title");
		if (title) {
			title.innerHTML = `${icon} ${label}: <strong>${escapeHtml(name)}</strong>`;
		}

		const oldBody = entry.item.querySelector(".tool-body");
		if (oldBody) oldBody.replaceWith(buildToolBody(msg));

		entry.item.classList.toggle("done", phase === "end");
		entry.msg = msg;
		refreshToolGroupHeader(group);   // 刷新组头状态
		scrollToBottom();
	}

	/**
	 * 本轮结束兜底：把所有仍处于 start 的工具项标记为完成。
	 * 用于 tool_end 事件丢失 / 后端未回传工具名等异常场景，
	 * 避免气泡标题永久停留在「进行中」。
	 */
	function finalizeToolGroup(ctx) {
		const group = ctx && ctx.toolGroup;
		if (!group) return;
		group._items.forEach((entry) => {
			if (entry.msg && entry.msg.phase !== "end") {
				entry.msg.phase = "end";
				// 只有确实没有输出且没有 content 时才写兜底
				if (
					(entry.msg.toolOutput === undefined || entry.msg.toolOutput === null) &&
					!entry.msg.content
				) {
					entry.msg.toolOutput = "（未收到结果）";
				}
				updateToolItem(group, entry, entry.msg);
			}
		});
		refreshToolGroupHeader(group);
		group.classList.add("collapsed");
		group._header.setAttribute("aria-expanded", "false");
	}

	/**
	 * 渲染一条工具消息（用于会话重放）。
	 * 重放时由 switchSession 按 turnId 聚合，这里仅作为兜底：
	 * 单条工具消息渲染为一个只含一项的工具组。
	 */
	function renderToolMessage(msg) {
		const group = createToolGroup();
		appendToolItem(group, msg);
		return group;
	}

	/**
	 * 将 agent 气泡内容重新按 Markdown 渲染（流式结束后调用）。
	 * 流式过程中保持纯文本以保证性能，结束后一次性渲染。
	 */
	function renderAgentMarkdown(agentDiv) {
		const content = agentDiv.querySelector(".content");
		if (!content) return;
		const raw = content.textContent || "";
		content.classList.add("markdown");
		content.innerHTML = renderMarkdown(raw);
		scrollToBottom();
	}

	/**
	 * 追加消息到 DOM 并（可选）写入当前会话。
	 * 注意：流式过程中不写盘，由调用方在结束时统一持久化。
	 * @param {string} role
	 * @param {string} content
	 * @param {object} opts { record?, node?, msg? }  msg 为完整消息对象（优先）
	 */
	function addMessage(role, content = "", opts = {}) {
		const {
			record = true,
			node = null,
			msg: fullMsg = null,
			loading = false,
			container = dom.chatContainer,
		} = opts;
		const msg = fullMsg || { role, content, node };
		const div = renderMessage(msg, { loading, container });

		if (record && state.currentSession) {
			state.currentSession.messages.push(msg);
			if (role === "user" && state.currentSession.title === "新会话") {
				state.currentSession.title = content.slice(0, 20);
			}
			SessionStore.update(state.currentSession);
			renderSessionList();
		}
		return div;
	}

	function appendToMessage(div, delta) {
		const content = div.querySelector(".content");
		if (content) content.textContent += delta;
		scrollToBottom();
	}

	function renderSessionList() {
		if (!dom.sessionListEl) return;
		const list = SessionStore.loadAll();
		dom.sessionListEl.innerHTML = "";

		if (list.length === 0) {
			const empty = document.createElement("div");
			empty.className = "session-empty";
			empty.textContent = "暂无会话";
			dom.sessionListEl.appendChild(empty);
			return;
		}

		const frag = document.createDocumentFragment();
		list.forEach((s) => {
			frag.appendChild(createSessionItem(s));
		});
		dom.sessionListEl.appendChild(frag);
	}

	/** 创建单个会话列表项（含重命名 / 删除操作） */
	function createSessionItem(s) {
		const item = document.createElement("div");
		item.className =
			"session-item" +
			(state.view === "chat" && state.currentSession?.id === s.id ? " active" : "");
		item.dataset.id = s.id;

		// 主体（标题 + 时间）
		const main = document.createElement("div");
		main.className = "session-main";

		const titleEl = document.createElement("div");
		titleEl.className = "session-title";
		titleEl.textContent = s.title || "新会话";
		titleEl.title = s.title || "新会话";

		const timeEl = document.createElement("span");
		timeEl.className = "time";
		timeEl.textContent = formatTime(s.updatedAt);

		main.appendChild(titleEl);
		main.appendChild(timeEl);

		// 操作按钮（悬停显示）
		const actions = document.createElement("div");
		actions.className = "session-actions";

		const renameBtn = document.createElement("button");
		renameBtn.className = "session-action rename";
		renameBtn.title = "重命名";
		renameBtn.setAttribute("aria-label", "重命名会话");
		renameBtn.textContent = "✏️";
		renameBtn.addEventListener("click", (e) => {
			e.stopPropagation();
			startRename(item, s);
		});

		const delBtn = document.createElement("button");
		delBtn.className = "session-action delete";
		delBtn.title = "删除";
		delBtn.setAttribute("aria-label", "删除会话");
		delBtn.textContent = "🗑️";
		delBtn.addEventListener("click", (e) => {
			e.stopPropagation();
			void deleteSession(s.id);
		});

		actions.appendChild(renameBtn);
		actions.appendChild(delBtn);

		item.appendChild(main);
		item.appendChild(actions);

		item.addEventListener("click", () => switchSession(s.id));
		return item;
	}

	/** 进入重命名编辑态 */
	function startRename(item, session) {
		if (state.runs.has(session.id)) return;
		if (item.querySelector(".session-rename-input")) return; // 已在编辑中

		const main = item.querySelector(".session-main");
		const titleEl = item.querySelector(".session-title");
		const actions = item.querySelector(".session-actions");
		if (!main || !titleEl) return;

		const input = document.createElement("input");
		input.className = "session-rename-input";
		input.type = "text";
		input.value = session.title || "";
		input.maxLength = 50;

		// 隐藏原标题与操作按钮，插入输入框
		titleEl.style.display = "none";
		if (actions) actions.style.display = "none";
		main.insertBefore(input, titleEl);
		input.focus();
		input.select();

		let done = false;
		const finish = (commit) => {
			if (done) return;
			done = true;
			const value = input.value.trim();
			input.remove();
			titleEl.style.display = "";
			if (actions) actions.style.display = "";

			if (commit && value && value !== session.title) {
				if (SessionStore.rename(session.id, value)) {
					// 同步内存中的当前会话标题
					if (state.currentSession?.id === session.id) {
						state.currentSession.title = value.slice(0, 50);
					}
					titleEl.textContent = value.slice(0, 50);
					titleEl.title = value.slice(0, 50);
				}
			}
		};

		input.addEventListener("keydown", (e) => {
			e.stopPropagation();
			if (e.key === "Enter") {
				e.preventDefault();
				finish(true);
			} else if (e.key === "Escape") {
				e.preventDefault();
				finish(false);
			}
		});
		input.addEventListener("blur", () => finish(true));
		input.addEventListener("click", (e) => e.stopPropagation());
	}

	/** 删除会话（带二次确认） */
	async function deleteSession(sessionId) {
		if (state.runs.has(sessionId)) {
			alert("该会话正在生成回复，请先停止后再删除");
			return;
		}
		const session = SessionStore.get(sessionId);
		if (!session) return;

		const name = session.title || "新会话";
		if (!confirm(`确定删除会话「${name}」吗？此操作不可恢复。`)) return;

		try {
			const response = await fetch(
				`/local-workspace?session_id=${encodeURIComponent(sessionId)}`,
				{ method: "DELETE", headers: { Accept: "application/json" } }
			);
			await parseLocalResponse(response);
		} catch (error) {
			alert(`无法释放会话工作目录：${error.message}`);
			return;
		}

		const wasCurrent = state.currentSession?.id === sessionId;
		const list = await SessionStore.remove(sessionId);

		if (wasCurrent) {
			if (list.length > 0) {
				// 切换到剩余列表中的第一个
				switchSession(list[0].id);
			} else {
				// 没有会话了，新建一个
				const s = await SessionStore.create();
				state.currentSession = s;
				dom.chatContainer.innerHTML = "";
				renderSessionList();
				void refreshSessionWorkspace(s);
			}
		} else {
			renderSessionList();
		}
	}

	/**
	 * 完整重放历史消息（含 node 标签、tool、interrupt 记录）。
	 * 工具消息按 turnId 聚合：同一轮（一次 invoke_stream / resume_stream）
	 * 的所有工具调用渲染到同一个工具组。
	 */
	function switchSession(sessionId) {
		const session = SessionStore.get(sessionId);
		if (!session) return;

		showChatView({ renderList: false });
		state.currentSession = session;
		setWorkspaceStatus(session.workspaceRoot || "正在准备工作目录…");
		void refreshSessionWorkspace(session);

		dom.chatContainer.innerHTML = "";

		// 按 turnId 聚合工具消息；无 turnId 的旧数据按“连续段”聚合
		let currentGroup = null;
		let currentTurnKey = null;
		let legacySeq = 0;

		session.messages.forEach((m) => {
			if (m.role === "interrupt") {
				renderInterruptRecord(m);
				currentGroup = null;
				currentTurnKey = null;
				return;
			}
			if (m.role === "tool") {
				const key = m.turnId != null ? "turn:" + m.turnId : "legacy:" + legacySeq;
				if (!currentGroup || key !== currentTurnKey) {
					currentGroup = createToolGroup();
					currentTurnKey = key;
					if (m.turnId == null) legacySeq++;
				}
				appendToolItem(currentGroup, m);
				return;
			}
			// 非工具消息：结束当前工具组
			currentGroup = null;
			currentTurnKey = null;
			renderMessage(m);
		});
		// 执行中的轮次保留独立 DOM；切回原会话时恢复实时渲染。
		const activeRun = state.runs.get(session.id);
		if (activeRun) {
			dom.chatContainer.appendChild(activeRun.container);
		}
		scrollToBottom();
		renderSessionList();
		refreshComposerState();
	}

	function renderInterruptRecord(m) {
		const div = document.createElement("div");
		div.className = "message interrupt";
		div.innerHTML = `
      <div>⚠️ <strong>需要审批</strong></div>
      <div style="margin-top:6px;font-size:13px;">${escapeHtml(m.content || "")}</div>
      <div style="margin-top:6px;font-size:13px;font-weight:600;">${escapeHtml(m.result || "")}</div>
    `;
		dom.chatContainer.appendChild(div);
	}

	function refreshComposerState() {
		const currentRun = state.currentSession
			? state.runs.get(state.currentSession.id)
			: null;
		dom.sendBtn.textContent = currentRun
			? currentRun.stopRequested
				? "停止中"
				: "停止"
			: "发送";
		dom.sendBtn.classList.toggle("stop", Boolean(currentRun));
		dom.sendBtn.disabled = Boolean(currentRun?.stopRequested);
		dom.sendBtn.setAttribute(
			"aria-label",
			currentRun ? "停止当前会话" : "发送消息"
		);
	}

	// ==================== 5. SSE 传输层 ====================
	/**
	 * 统一事件处理（不含 interrupt）。
	 * @param {object} data 服务端事件
	 * @param {HTMLElement} agentDiv 当前 agent 气泡
	 * @param {object} ctx  { node, extraMsgs, toolBubbles } 用于回填会话与气泡合并
	 */
	function handleEvent(data, agentDiv, ctx) {
		switch (data.type) {
			case "reasoning": {
				appendReasoning(agentDiv, data.content);
				break;
			}
			case "token": {
				// 正文开始输出意味着思考阶段结束，收起思考区避免抢占阅读空间。
				finalizeReasoning(agentDiv);
				const content = agentDiv.querySelector(".content");
				if (content) content.textContent += data.content;
				scrollToBottom();
				break;
			}
			case "node": {
				// 只更新节点名，保留标签内的 loading 转圈
				const nameEl = agentDiv.querySelector(".node-tag .node-name");
				if (nameEl) nameEl.textContent = data.name;
				else {
					const tag = agentDiv.querySelector(".node-tag");
					if (tag) tag.textContent = data.name;
				}
				ctx.node = data.name;
				break;
			}
			case "tool_start": {
				const name = data.name || data.tool || data.tool_name || "tool";
				const input = data.input ?? data.args ?? data.arguments;
				const callId = data.tool_call_id || data.id || null;

				const msg = {
					role: "tool",
					phase: "start",
					toolName: name,
					toolInput: input,
					toolCallId: callId,
					turnId: ctx.turnId,
				};

				if (!ctx.toolGroup) {
					ctx.toolGroup = createToolGroup(ctx.container, ctx.agentDiv);
				}
				const entry = appendToolItem(ctx.toolGroup, msg, { autoExpand: true });   // 拿到 entry

				ctx.toolBubbles = ctx.toolBubbles || {};
				const key = callId ? "id:" + String(callId) : "name:" + name;
				(ctx.toolBubbles[key] = ctx.toolBubbles[key] || []).push(entry);  // 存同一个 entry

				ctx.extraMsgs.push(msg);
				break;
			}
			case "tool_end": {
				const name = data.name || data.tool || data.tool_name || "tool";
				let output = data.output ?? data.result ?? data.content;

				// output 为空时给明确占位，避免 undefined 触发兜底
				if (output === undefined || output === null || output === "") {
					output = "（工具执行完成，但无返回内容）";
				}

				const callId = data.tool_call_id || data.id || null;
				ctx.toolBubbles = ctx.toolBubbles || {};
				let existing = null;

				// ① 按 id 精确匹配
				if (callId) {
					const q = ctx.toolBubbles["id:" + String(callId)];
					if (q && q.length) existing = q.shift();
				}

				// ② 按名字匹配最近一个未完成
				if (!existing) {
					const q = ctx.toolBubbles["name:" + name];
					if (q) {
						while (q.length) {
							const cand = q.shift();
							if (cand && cand.msg && cand.msg.phase !== "end") {
								existing = cand;
								break;
							}
						}
					}
				}

				// ③ 回退：本轮最早一个未完成
				if (!existing && ctx.toolGroup) {
					existing = ctx.toolGroup._items.find(
						(it) => it.msg && it.msg.phase !== "end"
					) || null;
					if (existing) {
						Object.keys(ctx.toolBubbles).forEach((k) => {
							const q = ctx.toolBubbles[k];
							const i = q.indexOf(existing);
							if (i >= 0) q.splice(i, 1);
						});
					}
				}

				if (existing) {
					const merged = Object.assign({}, existing.msg, {
						phase: "end",
						toolOutput: output,
					});
					// 找到 extraMsgs 里的旧对象，替换成新对象
					const idx = ctx.extraMsgs.indexOf(existing.msg);
					if (idx >= 0) ctx.extraMsgs[idx] = merged;
					updateToolItem(ctx.toolGroup, existing, merged);
				} else {
					const msg = {
						role: "tool",
						phase: "end",
						toolName: name,
						toolOutput: output,
						toolCallId: callId,
						turnId: ctx.turnId,
					};
					if (!ctx.toolGroup) {
						ctx.toolGroup = createToolGroup(ctx.container, ctx.agentDiv);
					}
					appendToolItem(ctx.toolGroup, msg, { autoExpand: true });
					ctx.extraMsgs.push(msg);
				}
				break;
			}
			case "error":
				appendToMessage(agentDiv, `\n[服务端错误] ${data.message}`);
				break;
			case "done":
				break;
			default:
				// 未知事件：打印到控制台，便于排查后端事件格式
				console.debug("[agent-ui] 未处理的事件类型:", data.type, data);
				break;
		}
	}

	/** 创建带光标 + 节点 loading 转圈的 agent 气泡 */
	function createAgentBubble(container = dom.chatContainer) {
		const div = addMessage("agent", "", {
			record: false,
			loading: true,
			container,
		});
		const cursor = document.createElement("span");
		cursor.className = "cursor";
		div.appendChild(cursor);
		return { div, cursor };
	}

	/** 开启新一轮（一次 invoke_stream / resume_stream）：重置工具组与 turnId */
	function finalizeLivePhase(run) {
		const ctx = run?.ctx;
		if (!ctx) return;
		ctx.cursor?.remove();
		setNodeLoading(ctx.agentDiv, false);
		finalizeReasoning(ctx.agentDiv);
		finalizeToolGroup(ctx);
		renderAgentMarkdown(ctx.agentDiv);
		run.ctx = null;
	}

	function ensureLiveRun(info) {
		if (!info?.sessionId || !info.runId) return null;
		let run = state.runs.get(info.sessionId);
		if (run && run.runId !== info.runId) {
			finalizeLivePhase(run);
			state.runs.delete(info.sessionId);
			run = null;
		}
		if (!run) {
			const container = document.createElement("div");
			container.className = "stream-turn";
			run = {
				runId: info.runId,
				sessionId: info.sessionId,
				container,
				ctx: null,
				status: info.status || "running",
				stopRequested: false,
				approvalDiv: null,
			};
			state.runs.set(info.sessionId, run);
		}
		run.status = info.status || run.status;
		if (
			state.currentSession?.id === info.sessionId &&
			run.container.parentNode !== dom.chatContainer
		) {
			dom.chatContainer.appendChild(run.container);
			scrollToBottom();
		}
		refreshComposerState();
		return run;
	}

	function ensureLivePhase(info) {
		const run = ensureLiveRun(info);
		if (!run) return null;
		const turnId = info.turnId || info.phase?.turnId;
		if (run.ctx?.turnId === turnId) return run.ctx;
		finalizeLivePhase(run);
		const { div, cursor } = createAgentBubble(run.container);
		run.ctx = {
			node: null,
			extraMsgs: [],
			toolBubbles: {},
			toolGroup: null,
			container: run.container,
			session: SessionStore.get(run.sessionId),
			run,
			agentDiv: div,
			cursor,
			turnId,
		};
		return run.ctx;
	}

	function restoreLivePhase(runInfo) {
		if (!runInfo?.phase?.turnId) return;
		const ctx = ensureLivePhase(runInfo);
		if (runInfo.phase.node) {
			handleEvent({ type: "node", name: runInfo.phase.node }, ctx.agentDiv, ctx);
		}
		if (runInfo.phase.reasoning) {
			handleEvent(
				{ type: "reasoning", content: runInfo.phase.reasoning },
				ctx.agentDiv,
				ctx
			);
		}
		if (runInfo.phase.content) {
			handleEvent(
				{ type: "token", content: runInfo.phase.content },
				ctx.agentDiv,
				ctx
			);
		}
	}

	// ==================== 6. 中断审批 + 主流程 ====================
	function renderInterruptApproval(interruptInfo, run) {
		const interrupt = interruptInfo?.interrupt;
		if (interrupt?.kind !== "tool_approval" || run.approvalDiv) return;

		const display = interrupt.message || "即将调用工具，请确认是否继续。";
		const toolNames = Array.isArray(interrupt.data?.tool_names)
			? interrupt.data.tool_names.filter((name) => typeof name === "string")
			: [];
		const configuredOptions =
			interrupt.response?.type === "choice" &&
			Array.isArray(interrupt.response.options)
				? interrupt.response.options.filter(
						(option) => option && typeof option.value === "string"
					)
				: [];
		const options = configuredOptions.length > 0
			? configuredOptions
			: [
					{ value: "y", label: "允许" },
					{ value: "n", label: "拒绝" },
				];

		const div = document.createElement("div");
		div.className = "message interrupt";
		div.innerHTML = `
        <div><strong>需要审批</strong></div>
        <div class="interrupt-message"></div>
        <div class="interrupt-tools" hidden></div>
        <div class="actions"></div>
      `;
		div.querySelector(".interrupt-message").textContent = display;
		const toolsElement = div.querySelector(".interrupt-tools");
		if (toolNames.length > 0) {
			toolsElement.hidden = false;
			toolsElement.textContent = `工具：${toolNames.join("、")}`;
		}
		const actions = div.querySelector(".actions");
		options.forEach((option) => {
			const button = document.createElement("button");
			button.className =
				option.value === "y"
					? "approve"
					: option.value === "n"
						? "reject"
						: "";
			button.textContent = option.label || option.value;
			button.onclick = async () => {
				actions.querySelectorAll("button").forEach((item) => {
					item.disabled = true;
				});
				try {
					const response = await fetch("/local-chat/resume", {
						method: "POST",
						headers: {
							Accept: "application/json",
							"Content-Type": "application/json",
						},
						body: JSON.stringify({
							sessionId: run.sessionId,
							runId: run.runId,
							interruptId: interrupt.id || null,
							answer: option.value,
							clientId: CLIENT_ID,
						}),
					});
					await parseLocalResponse(response);
				} catch (error) {
					actions.querySelectorAll("button").forEach((item) => {
						item.disabled = false;
					});
					alert(`恢复会话失败：${error.message}`);
				}
			};
			actions.appendChild(button);
		});
		run.container.appendChild(div);
		run.approvalDiv = div;
		scrollToBottom();
	}

	function resolveInterruptApproval(run, label) {
		const div = run?.approvalDiv;
		if (!div) return;
		div.querySelector(".actions")?.remove();
		const result = document.createElement("div");
		result.style.cssText = "margin-top:6px;font-size:13px;font-weight:600;";
		result.textContent = label;
		div.appendChild(result);
		run.approvalDiv = null;
	}

	async function stopRun(run) {
		if (!run || run.stopRequested) return;
		run.stopRequested = true;
		refreshComposerState();

		try {
			const response = await fetch("/local-chat/cancel", {
				method: "POST",
				headers: {
					Accept: "application/json",
					"Content-Type": "application/json",
				},
				body: JSON.stringify({
					sessionId: run.sessionId,
					runId: run.runId,
				}),
			});
			await parseLocalResponse(response);
		} catch (err) {
			run.stopRequested = false;
			refreshComposerState();
			console.warn("停止会话失败", err);
		}
	}

	function markRunStopped(agentDiv, ctx) {
		ctx.node = "已停止";
		const nameEl = agentDiv.querySelector(".node-tag .node-name");
		if (nameEl) nameEl.textContent = "已停止";
	}

	function toAgentTool(tool) {
		if (!tool || typeof tool.name !== "string" || !tool.name) return null;
		return {
			type: "function",
			function: {
				name: tool.name,
				description: typeof tool.description === "string" ? tool.description : "",
				parameters:
					tool.inputSchema &&
					typeof tool.inputSchema === "object" &&
					!Array.isArray(tool.inputSchema)
						? tool.inputSchema
						: { type: "object", properties: {} },
			},
		};
	}

	async function loadAgentTools(session) {
		const query = new URLSearchParams({ session_id: session.id });
		const response = await fetch(`/local-mcp/tools?${query}`, {
			headers: { Accept: "application/json" },
		});
		const payload = await parseLocalResponse(response);
		const tools = Array.isArray(payload.tools)
			? payload.tools.map(toAgentTool).filter(Boolean)
			: [];
		console.log(
			`[agent-ui] Agent tools (${tools.length}) for ${session.id} at ${payload.workspace?.workspaceRoot}:`,
			tools
		);
		return tools;
	}

	async function callLocalMcpTool(sessionId, name, args = {}) {
		const response = await fetch("/local-mcp/call", {
			method: "POST",
			headers: {
				Accept: "application/json",
				"Content-Type": "application/json",
			},
			body: JSON.stringify({ sessionId, name, arguments: args }),
		});
		return (await parseLocalResponse(response)).result;
	}

	function applySessionEvent(session) {
		const applied = SessionStore.applyRemote(session);
		if (!applied) return;
		renderSessionList();
		if (
			state.currentSession?.id === applied.id &&
			!state.runs.has(applied.id)
		) {
			switchSession(applied.id);
		}
	}

	async function applySessionDeleted(sessionId) {
		const wasCurrent = state.currentSession?.id === sessionId;
		SessionStore.sessions = SessionStore.sessions.filter(
			(session) => session.id !== sessionId
		);
		if (!wasCurrent) {
			renderSessionList();
			return;
		}
		const next = SessionStore.loadAll()[0];
		if (next) {
			switchSession(next.id);
			return;
		}
		const created = await SessionStore.create();
		state.currentSession = created;
		dom.chatContainer.innerHTML = "";
		renderSessionList();
		void refreshSessionWorkspace(created);
	}

	function handleRealtimeEvent(envelope) {
		const type = envelope?.type;
		const data = envelope?.data;
		if (!type) return;

		switch (type) {
			case "sync.ready": {
				for (const run of state.runs.values()) {
					finalizeLivePhase(run);
					run.container.remove();
				}
				state.runs.clear();
				SessionStore.reset(data?.sessions);
				(data?.runs || []).forEach((runInfo) => {
					ensureLiveRun(runInfo);
					restoreLivePhase(runInfo);
					if (runInfo.status === "waiting" && runInfo.interrupt) {
						const run = state.runs.get(runInfo.sessionId);
						finalizeLivePhase(run);
						renderInterruptApproval(runInfo.interrupt, run);
					}
				});
				const currentId = state.currentSession?.id;
				const current = currentId ? SessionStore.get(currentId) : null;
				if (current) switchSession(current.id);
				else if (SessionStore.loadAll()[0]) switchSession(SessionStore.loadAll()[0].id);
				renderSessionList();
				refreshComposerState();
				break;
			}
			case "sessions.reset":
				if (data?.sourceClientId === CLIENT_ID) break;
				SessionStore.reset(data?.sessions);
				renderSessionList();
				break;
			case "session.updated":
				if (data?.sourceClientId === CLIENT_ID) break;
				applySessionEvent(data?.session);
				break;
			case "session.deleted":
				if (data?.sourceClientId === CLIENT_ID) break;
				void applySessionDeleted(data?.sessionId);
				break;
			case "run.started":
				ensureLiveRun(data);
				break;
			case "run.phase_started":
				ensureLivePhase(data);
				break;
			case "agent.event": {
				if (data?.event?.type === "interrupt") break;
				const ctx = ensureLivePhase(data);
				if (ctx) handleEvent(data.event, ctx.agentDiv, ctx);
				break;
			}
			case "run.waiting": {
				const run = ensureLiveRun(data);
				finalizeLivePhase(run);
				renderInterruptApproval(data.interrupt, run);
				break;
			}
			case "run.resumed": {
				const run = ensureLiveRun(data);
				resolveInterruptApproval(run, data.result || "已处理");
				break;
			}
			case "run.stopping": {
				const run = ensureLiveRun(data);
				run.stopRequested = true;
				refreshComposerState();
				break;
			}
			case "run.completed": {
				const run = ensureLiveRun(data);
				if (data.status === "stopped" && run.ctx) {
					markRunStopped(run.ctx.agentDiv, run.ctx);
				}
				finalizeLivePhase(run);
				if (run.approvalDiv) resolveInterruptApproval(run, "已停止");
				state.runs.delete(data.sessionId);
				if (state.currentSession?.id === data.sessionId) {
					switchSession(data.sessionId);
				} else {
					renderSessionList();
				}
				refreshComposerState();
				break;
			}
			default:
				console.debug("[agent-ui] 未处理的本地事件:", type, data);
		}
	}

	function startRealtimeSync() {
		state.eventSource?.close();
		const source = new EventSource(
			`/local-events?client_id=${encodeURIComponent(CLIENT_ID)}`
		);
		state.eventSource = source;
		source.onmessage = (message) => {
			try {
				handleRealtimeEvent(JSON.parse(message.data));
			} catch (error) {
				console.error("本地实时事件处理失败", error);
			}
		};
		source.onerror = () => {
			console.warn("本地实时连接已断开，正在自动重连");
		};
	}

	async function sendMessage() {
		const sessionSnapshot = state.currentSession;
		if (!sessionSnapshot) return;

		const existingRun = state.runs.get(sessionSnapshot.id);
		if (existingRun) {
			await stopRun(existingRun);
			return;
		}

		const message = dom.userInput.value.trim();
		if (!message) return;

		try {
			await ensureSessionWorkspace(sessionSnapshot);
		} catch (error) {
			setWorkspaceStatus(`工作目录不可用：${error.message}`, true);
			alert(`当前会话无法使用本地工作目录：${error.message}`);
			return;
		}
		if (state.currentSession?.id !== sessionSnapshot.id) return;
		let tools;
		try {
			tools = await loadAgentTools(sessionSnapshot);
		} catch (error) {
			alert(`当前会话无法加载本地工具：${error.message}`);
			return;
		}
		if (state.currentSession?.id !== sessionSnapshot.id) return;

		try {
			const response = await fetch("/local-chat/invoke", {
				method: "POST",
				headers: {
					Accept: "application/json",
					"Content-Type": "application/json",
				},
				body: JSON.stringify({
					sessionId: sessionSnapshot.id,
					message,
					tools,
					clientId: CLIENT_ID,
				}),
			});
			await parseLocalResponse(response);
			dom.userInput.value = "";
			resizeUserInput();
		} catch (error) {
			alert(`发送失败：${error.message}`);
		}
	}

	async function clearChat() {
		showChatView({ renderList: false });
		const s = await SessionStore.create();
		state.currentSession = s;
		dom.chatContainer.innerHTML = "";
		renderSessionList();
		refreshComposerState();
		void refreshSessionWorkspace(s);
	}

	// ==================== 事件绑定 ====================
	dom.userInput.addEventListener("keydown", (e) => {
		if (e.key === "Enter" && !e.shiftKey) {
			e.preventDefault();
			sendMessage();
		}
	});

	dom.userInput.addEventListener("input", resizeUserInput);

	dom.sendBtn.addEventListener("click", sendMessage);
	dom.selectWorkspaceBtn.addEventListener("click", () => {
		void selectSessionWorkspace();
	});
	dom.directoryDialogCloseBtn.addEventListener("click", closeDirectoryBrowser);
	dom.directoryCancelBtn.addEventListener("click", closeDirectoryBrowser);
	dom.directorySelectBtn.addEventListener("click", () => {
		void selectBrowserDirectory();
	});
	dom.directoryDialog.addEventListener("cancel", (event) => {
		if (directoryBrowserState.busy) event.preventDefault();
		else {
			directoryBrowserState.sessionId = null;
			directoryBrowserState.current = null;
		}
	});

	// 新建会话
	const newSessionBtn = document.getElementById("newSessionBtn");
	if (newSessionBtn) {
		newSessionBtn.addEventListener("click", () => {
			setMobileSidebarOpen(false);
			void clearChat();
		});
	}

	dom.settingsBtn.addEventListener("click", () => void showSettingsView());
	dom.mobileMenuBtn.addEventListener("click", () => {
		setMobileSidebarOpen(!state.mobileSidebarOpen);
	});
	dom.mobileSidebarCloseBtn.addEventListener("click", () => {
		setMobileSidebarOpen(false, { restoreFocus: true });
	});
	dom.sidebarBackdrop.addEventListener("click", () => {
		setMobileSidebarOpen(false, { restoreFocus: true });
	});
	mobileLayout.addEventListener("change", () => setMobileSidebarOpen(false));
	document.addEventListener("keydown", (event) => {
		if (event.key === "Escape" && state.mobileSidebarOpen) {
			setMobileSidebarOpen(false, { restoreFocus: true });
		}
	});
	dom.settingsForm.addEventListener("submit", (event) => {
		event.preventDefault();
		void saveSettings();
	});
	dom.reloadSettingsBtn.addEventListener("click", () => void loadSettingsForm());
	dom.saveRestartBtn.addEventListener("click", () => {
		const confirmed = confirm(
			"确定保存当前设置并重启应用吗？正在进行的会话将被停止。"
		);
		if (!confirmed) return;
		void saveSettings({ restart: true });
	});

	if (typeof desktopBridge?.selectDirectory === "function") {
		dom.selectMcpRootBtn.hidden = false;
		dom.selectMcpRootBtn.addEventListener("click", async () => {
			try {
				const selected = await desktopBridge.selectDirectory();
				if (selected) dom.mcpRootInput.value = selected;
			} catch (error) {
				setSettingsFeedback(`无法选择目录：${error.message}`, "error");
			}
		});
	}
	applySettingsAccess();
	// 暴露给控制台调试使用
	window.clearChat = () => void clearChat();
	window.sendMessage = sendMessage;
	window.callLocalMcpTool = callLocalMcpTool;

	// ==================== 初始化 ====================
	async function initializeRuntimeSettings() {
		const response = await fetch("/local-settings", {
			headers: { Accept: "application/json" },
		});
		const payload = await parseSettingsResponse(response);
		const legacyBaseUrl = localStorage.getItem("agent_base_url");
		if (
			legacyBaseUrl &&
			state.settingsWritable &&
			payload.settings.agentBaseUrl === DEFAULT_CONFIG.baseUrl
		) {
			await desktopBridge.saveSettings({
				...payload.settings,
				agentBaseUrl: legacyBaseUrl,
			});
			localStorage.removeItem("agent_base_url");
		}
	}

	(async function init() {
		resizeUserInput();
		setMobileSidebarOpen(false);
		try {
			await initializeRuntimeSettings();
			await SessionStore.initialize();
		} catch (error) {
			alert(`无法加载本地数据：${error.message}`);
			return;
		}
		const list = SessionStore.loadAll();
		if (list.length > 0) {
			switchSession(list[0].id);
		} else {
			const s = await SessionStore.create();
			state.currentSession = s;
			renderSessionList();
			void refreshSessionWorkspace(s);
		}
		startRealtimeSync();
	})();
})();
