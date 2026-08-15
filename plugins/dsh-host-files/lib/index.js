import { execFile } from "node:child_process";
import { dirname, extname, join } from "node:path";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, readdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { pathToFileURL } from "node:url";

/** 插件名（loader 条目用）。 */
const name = "dsh-host-files";
/** 依赖服务。 */
const inject = ["webServer"];
/** 单文件读取上限（超出则截断并标记）。 */
const MAX_READ_BYTES = 2 * 1024 * 1024;
/** 单文件写入上限。 */
const MAX_WRITE_BYTES = 10 * 1024 * 1024;
/** 服务端高亮处理上限。 */
const MAX_HIGHLIGHT_BYTES = 1024 * 1024;
/** 搜索递归深度/条目/结果上限。 */
const SEARCH_DEPTH_LIMIT = 8;
const SEARCH_ENTRY_LIMIT = 20000;
const SEARCH_RESULT_LIMIT = 200;
/** 默认折叠的目录名。 */
const COLLAPSED_DIRS = new Set([".git", "node_modules", "__pycache__", ".venv", "venv", "dist", ".next", ".dsh"]);
/** 全局人设文件（~/.dsh/global-persona.md，注入所有会话的 systemPrompt）。 */
const PERSONA_FILE = join(homedir(), ".dsh", "global-persona.md");
const MAX_PERSONA_BYTES = 128 * 1024;
/** 全局人设的 prompt 段名与排序（紧随官方 persona order 0 之后）。 */
const PERSONA_SECTION = "user:global-persona";
const PERSONA_ORDER = 1;
/** MCP server 运行时管理（~/.dsh/mcp-servers.json，动态挂载 dsh-mcp-client）。 */
const MCP_STATE_FILE = join(homedir(), ".dsh", "mcp-servers.json");
/** 项目级 MCP 声明文件（Claude Code 同款 .mcp.json，mcpServers 字段）。 */
const PROJECT_MCP_FILE = ".mcp.json";
/** 项目级 MCP 中被用户忽略（关闭/删除）的 server id（写入用户状态文件，不改项目文件）。 */
const MCP_DISABLED_PROJECT_KEY = "disabledProjectServers";
/** 全局 skill 目录（~/.dsh/skills）。 */
const SKILLS_ROOT = join(homedir(), ".dsh", "skills");

// ── 多来源 Skill 发现（对齐官方 dsh-skill-filesystem 的 rank 语义 + 业界 Agent Skills 目录）──
// rank 数字越小优先级越高；同名 skill 只保留 rank 最小的一份。
const SKILL_ROOT_RANKS = {
	"project-dsh": 100,
	"project-agents": 200,
	"project-claude": 210,
	"custom": 300,
	"user-dsh": 400,
	"user-agents": 500,
	"user-claude": 510
};
const SKILL_ROOT_LEVELS = {
	"project-dsh": "项目",
	"project-agents": "项目",
	"project-claude": "项目",
	"custom": "自定义",
	"user-dsh": "用户",
	"user-agents": "用户",
	"user-claude": "用户"
};
/** 用户级 skill 根（始终扫描）。 */
function userSkillRoots() {
	return [
		{ source: "user-dsh", path: SKILLS_ROOT },
		{ source: "user-agents", path: join(homedir(), ".agents", "skills") },
		{ source: "user-claude", path: join(homedir(), ".claude", "skills") }
	];
}
/** 项目级 skill 根（依赖当前活跃会话的 cwd，找不到则跳过）。 */
function projectSkillRoots(projectRoot) {
	if (projectRoot === null) return [];
	return [
		{ source: "project-dsh", path: join(projectRoot, ".dsh", "skills") },
		{ source: "project-agents", path: join(projectRoot, ".agents", "skills") },
		{ source: "project-claude", path: join(projectRoot, ".claude", "skills") }
	];
}
/** 向上找 .git 确定项目根（与官方 findProjectRoot 一致；找不到返回 cwd 自身）。 */
function findProjectRoot(cwd) {
	let current = cwd;
	while (true) {
		if (existsSync(join(current, ".git"))) return current;
		const parent = dirname(current);
		if (parent === current) return cwd;
		current = parent;
	}
}

function sendJson(res, code, value) {
	const body = JSON.stringify(value);
	res.writeHead(code, {
		"content-type": "application/json; charset=utf-8",
		"cache-control": "no-store"
	});
	res.end(body);
}

function isHiddenName(name) {
	return name.startsWith(".") || COLLAPSED_DIRS.has(name);
}

/** 判断内容是否像二进制（NUL 字节比例过高）。 */
function looksBinary(text) {
	const n = text.length;
	if (n === 0) return false;
	let nul = 0;
	for (let i = 0; i < Math.min(n, 8192); i++) if (text.charCodeAt(i) === 0) nul++;
	return nul / Math.min(n, 8192) > 0.01;
}

/** 读取 JSON 请求体（带大小上限）。 */
function readJsonBody(req, cap) {
	return new Promise((resolve, reject) => {
		const chunks = [];
		let size = 0;
		req.on("data", (chunk) => {
			size += chunk.length;
			if (size > cap) {
				reject(new Error("request body too large"));
				req.destroy();
				return;
			}
			chunks.push(chunk);
		});
		req.on("end", () => {
			try {
				resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
			} catch {
				reject(new Error("invalid JSON body"));
			}
		});
		req.on("error", reject);
	});
}

/** 跑 git status --porcelain，返回 相对路径 → 状态码 映射。 */
function gitStatusOf(root) {
	return new Promise((resolve) => {
		execFile("git", ["-C", root, "status", "--porcelain=v1", "--untracked-files=normal"], {
			timeout: 8000,
			maxBuffer: 8 * 1024 * 1024,
			windowsHide: true
		}, (error, stdout) => {
			if (error) {
				resolve({ ok: false, notRepo: true, error: "not a git repository" });
				return;
			}
			const statuses = {};
			for (const line of stdout.split(/\r?\n/)) {
				if (line.length < 4) continue;
				const code = line.slice(0, 2).trim();
				let path = line.slice(3).trim();
				if (code === "R") {
					const arrow = path.indexOf(" -> ");
					if (arrow !== -1) path = path.slice(arrow + 4).trim();
				}
				if (path.length === 0) continue;
				if (!(path in statuses)) statuses[path] = code === "R" ? "R" : code;
			}
			resolve({ ok: true, statuses });
		});
	});
}

/** 递归搜索文件名（跳过隐藏目录，带深度/条目/结果上限）。 */
async function searchDir(root, q) {
	const needle = q.toLowerCase();
	const out = [];
	const budget = { used: 0 };
	async function walk(dir, depth) {
		if (depth > SEARCH_DEPTH_LIMIT || budget.used >= SEARCH_ENTRY_LIMIT || out.length >= SEARCH_RESULT_LIMIT) return;
		let entries;
		try {
			entries = await readdir(dir, { withFileTypes: true });
		} catch {
			return;
		}
		for (const entry of entries) {
			if (out.length >= SEARCH_RESULT_LIMIT || budget.used >= SEARCH_ENTRY_LIMIT) return;
			if (isHiddenName(entry.name)) continue;
			budget.used += 1;
			const full = join(dir, entry.name);
			if (entry.isDirectory()) await walk(full, depth + 1);
			else if (entry.name.toLowerCase().includes(needle)) {
				out.push({ name: entry.name, path: full, rel: full.slice(root.length + 1).replace(/\\/g, "/") });
			}
		}
	}
	await walk(root, 0);
	return out;
}

/** 送回收站删除（可恢复；目录递归）。 */
function recycleBinDelete(target, isDir) {
	return new Promise((resolve, reject) => {
		const script = isDir
			? 'Add-Type -AssemblyName Microsoft.VisualBasic; [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteDirectory($env:DSH_DELETE_PATH, "OnlyErrorDialogs", "SendToRecycleBin")'
			: 'Add-Type -AssemblyName Microsoft.VisualBasic; [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteFile($env:DSH_DELETE_PATH, "OnlyErrorDialogs", "SendToRecycleBin")';
		execFile("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
			env: { ...process.env, DSH_DELETE_PATH: target },
			timeout: 60000,
			windowsHide: true
		}, (error) => {
			if (error) reject(new Error(`recycle-bin delete failed: ${error.message}`));
			else resolve();
		});
	});
}

/** 名称合法性：单段、非空、不含路径分隔符。 */
function validSegment(s) {
	return typeof s === "string" && s.length > 0 && s.length <= 120 && !/[\\/]/.test(s) && s !== "." && s !== "..";
}

// ── 服务端 shiki 高亮（通用解析：先按插件自身依赖链，退回全局 dsh 安装）──
let shikiPromise = null;
function resolveShikiEntry() {
	try {
		return createRequire(import.meta.url).resolve("shiki");
	} catch {}
	// 退回：全局 npm 安装（Windows 默认 %APPDATA%\npm\node_modules）
	const globalRoot = process.env.APPDATA ? join(process.env.APPDATA, "npm", "node_modules") : null;
	if (globalRoot) {
		const dshBin = join(globalRoot, "@deepseek-ai", "dsh", "lib", "bin.js");
		if (existsSync(dshBin)) {
			try {
				return createRequire(dshBin).resolve("shiki");
			} catch {}
		}
	}
	throw new Error("无法定位 shiki：请确认全局安装了 @deepseek-ai/dsh");
}
function loadShiki() {
	if (shikiPromise === null) {
		shikiPromise = (async () => {
			const entry = resolveShikiEntry();
			return import(pathToFileURL(entry).href);
		})();
	}
	return shikiPromise;
}
/** 从全局 dsh 安装解析任意包入口（同 shiki 的通用回退，兼容 ESM）。 */
function resolveDshModule(name) {
	try {
		return createRequire(import.meta.url).resolve(name);
	} catch {}
	const globalRoot = process.env.APPDATA ? join(process.env.APPDATA, "npm", "node_modules") : null;
	if (globalRoot) {
		const dshBin = join(globalRoot, "@deepseek-ai", "dsh", "lib", "bin.js");
		if (existsSync(dshBin)) {
			try {
				return createRequire(dshBin).resolve(name);
			} catch {}
		}
	}
	throw new Error(`无法定位 ${name}：请确认全局安装了 @deepseek-ai/dsh`);
}

// ── MCP server 运行时管理（动态挂载/卸载 dsh-mcp-client 实例，即时生效）──
let rootCtx = null;
let mcpClientModulePromise = null;
let mcpServers = [];
let mcpDisposers = new Map(); // id → disposer
let activeProjectRoot = null; // 当前活跃会话的项目根（每次请求前刷新）
async function sessionsProjectRoot() {
	// 1) 活跃会话（浏览器正开着的）
	try {
		const sessions = rootCtx?.get("sessions");
		const list = typeof sessions?.list === "function" ? sessions.list() : [];
		for (let i = list.length - 1; i >= 0; i--) {
			const cwd = list[i]?.header?.cwd;
			if (typeof cwd === "string" && cwd.length > 0 && existsSync(cwd)) return findProjectRoot(cwd);
		}
	} catch {}
	// 2) 持久化会话（冷启动/无活跃会话时的最近工作目录；目录已删除则跳过）
	try {
		const persistence = rootCtx?.get("sessionPersistence");
		if (typeof persistence?.list === "function") {
			const metaList = await persistence.list();
			for (let i = metaList.length - 1; i >= 0; i--) {
				const cwd = metaList[i]?.cwd;
				if (typeof cwd === "string" && cwd.length > 0 && existsSync(cwd)) return findProjectRoot(cwd);
			}
		}
	} catch {}
	// 3) 退回 dsh web 启动目录
	try {
		if (typeof process.cwd() === "string" && process.cwd().length > 0 && existsSync(process.cwd())) return findProjectRoot(process.cwd());
	} catch {}
	return null;
}
/** 读取项目级 .mcp.json（Claude Code 同款格式：mcpServers 字段，key = serverName）。 */
async function loadProjectMCPServers() {
	if (activeProjectRoot === null) return [];
	const file = join(activeProjectRoot, PROJECT_MCP_FILE);
	let raw;
	try {
		raw = JSON.parse(await readFile(file, "utf8"));
	} catch {
		return [];
	}
	const declared = raw?.mcpServers;
	if (typeof declared !== "object" || declared === null) return [];
	return Object.entries(declared).map(([serverName, cfg]) => {
		const name = String(serverName);
		const command = Array.isArray(cfg?.command) ? cfg.command.map(String) : typeof cfg?.command === "string" ? [cfg.command] : [];
		const transport = cfg?.url ? "streamable-http" : "stdio";
		return {
			id: name,
			serverName: name,
			transport,
			command: command[0] ?? "",
			args: command.slice(1),
			env: cfg?.env && typeof cfg.env === "object" ? Object.fromEntries(Object.entries(cfg.env).map(([k, v]) => [k, String(v)])) : {},
			url: typeof cfg?.url === "string" ? cfg.url : "",
			headers: cfg?.headers && typeof cfg.headers === "object" ? Object.fromEntries(Object.entries(cfg.headers).map(([k, v]) => [k, String(v)])) : {},
			enabled: true,
			source: "project"
		};
	});
}
function loadMCPClientModule() {
	if (mcpClientModulePromise === null) {
		mcpClientModulePromise = (async () => {
			const entry = resolveDshModule("@deepseek-ai/dsh-mcp-client");
			return import(pathToFileURL(entry).href);
		})();
	}
	return mcpClientModulePromise;
}
async function loadMCPState() {
	// 状态文件缺失 = 空清单（继续合并项目级 .mcp.json）；解析失败才整体放弃
	let raw = null;
	try {
		raw = JSON.parse(await readFile(MCP_STATE_FILE, "utf8"));
	} catch (error) {
		if (error?.code !== "ENOENT") {
			console.error(`[dsh-host-files] mcp state 解析失败: ${error instanceof Error ? error.message : String(error)}`);
			return;
		}
	}
	mcpServers = Array.isArray(raw?.servers) ? raw.servers : [];
	for (const server of mcpServers) if (server.source === void 0) server.source = "user";
	// 合并项目级 .mcp.json：同名时项目级优先（声明式来源，权限由用户机器自治）
	activeProjectRoot = await sessionsProjectRoot();
	const projectServers = await loadProjectMCPServers();
	const disabled = new Set(Array.isArray(raw?.[MCP_DISABLED_PROJECT_KEY]) ? raw[MCP_DISABLED_PROJECT_KEY] : []);
	const byId = new Map(mcpServers.map((s) => [s.id, s]));
	for (const server of projectServers) {
		if (disabled.has(server.id)) continue;
		server.enabled = true;
		byId.set(server.id, server);
	}
	mcpServers = [...byId.values()];
}
async function saveMCPState() {
	await mkdir(dirname(MCP_STATE_FILE), { recursive: true });
	const disabledProjectServers = mcpServers.filter((s) => s.source === "project" && !s.enabled).map((s) => s.id);
	await writeFile(MCP_STATE_FILE, JSON.stringify({
		version: 1,
		servers: mcpServers.filter((s) => s.source !== "project"),
		...disabledProjectServers.length > 0 ? { [MCP_DISABLED_PROJECT_KEY]: disabledProjectServers } : {}
	}, null, 2), "utf8");
}
function mcpConfigOf(server) {
	const base = {
		serverName: server.serverName,
		toolCallTimeoutMs: server.toolCallTimeoutMs ?? 30000,
		failOnStartupError: false,
		reconnect: { enabled: false }
	};
	if (server.transport === "streamable-http") {
		return { ...base, transport: "streamable-http", url: server.url, headers: server.headers ?? {} };
	}
	return { ...base, transport: "stdio", command: server.command, args: server.args ?? [], env: server.env ?? {}, cwd: server.cwd ?? "" };
}
async function mountMCPServer(server) {
	try {
		const mod = await loadMCPClientModule();
		if (rootCtx === null) throw new Error("host plugin 尚未初始化");
		const dispose = await rootCtx.plugin(mod, mcpConfigOf(server));
		mcpDisposers.set(server.id, dispose);
	} catch (error) {
		console.error(`[dsh-host-files] MCP 挂载失败 ${server.serverName}:`, error instanceof Error ? error.message : String(error));
	}
}
async function unmountMCP(id) {
	const dispose = mcpDisposers.get(id);
	if (dispose !== void 0) {
		mcpDisposers.delete(id);
		try {
			await dispose();
		} catch {}
	}
}
function mcpPublicView(server) {
	return {
		id: server.id,
		serverName: server.serverName,
		transport: server.transport,
		command: server.command,
		args: server.args,
		url: server.url,
		enabled: server.enabled !== false,
		source: server.source ?? "user",
		hasEnv: !!(server.env && Object.keys(server.env).length > 0)
	};
}

// ── Skill 管理（多来源：项目 .dsh/.agents/.claude + 用户 ~/.dsh/~/.agents/~/.claude；
//    开关 = SKILL.md ↔ SKILL.md.disabled 改名，删除走回收站）──
async function scanSkillRoot(root) {
	const out = [];
	let entries = [];
	try {
		entries = await readdir(root.path, { withFileTypes: true });
	} catch {
		return out;
	}
	for (const entry of entries) {
		const full = join(root.path, entry.name);
		if (entry.isDirectory()) {
			if (existsSync(join(full, "SKILL.md"))) out.push({ name: entry.name, path: full, enabled: true, kind: "dir", source: root.source });
			else if (existsSync(join(full, "SKILL.md.disabled"))) out.push({ name: entry.name, path: full, enabled: false, kind: "dir", source: root.source });
		} else if (entry.isFile()) {
			if (entry.name.endsWith(".md")) out.push({ name: entry.name, path: full, enabled: true, kind: "file", source: root.source });
			else if (entry.name.endsWith(".md.disabled")) out.push({ name: entry.name.slice(0, -".disabled".length), path: full, enabled: false, kind: "file", source: root.source });
		}
	}
	return out;
}
async function listSkills() {
	activeProjectRoot = await sessionsProjectRoot();
	const roots = [...projectSkillRoots(activeProjectRoot), ...userSkillRoots()];
	const best = new Map(); // name → skill（rank 小者胜）
	for (const root of roots) {
		for (const skill of await scanSkillRoot(root)) {
			const prev = best.get(skill.name);
			if (prev === void 0 || SKILL_ROOT_RANKS[root.source] < SKILL_ROOT_RANKS[prev.source]) best.set(skill.name, skill);
		}
	}
	const out = [...best.values()].map((s) => ({ ...s, level: SKILL_ROOT_LEVELS[s.source] }));
	out.sort((a, b) => a.name.localeCompare(b.name));
	return out;
}
async function toggleSkill(target) {
	const info = await stat(target);
	if (info.isDirectory()) {
		const on = join(target, "SKILL.md");
		const off = join(target, "SKILL.md.disabled");
		if (existsSync(on)) await rename(on, off);
		else if (existsSync(off)) await rename(off, on);
	} else {
		if (target.endsWith(".disabled")) await rename(target, target.slice(0, -".disabled".length));
		else await rename(target, target + ".disabled");
	}
}
const LANG_BY_EXT = {
	js: "javascript", jsx: "jsx", ts: "typescript", tsx: "tsx", mjs: "javascript", cjs: "javascript",
	html: "html", htm: "html", xml: "xml", svg: "xml", vue: "vue",
	css: "css", scss: "scss", less: "less", json: "json", jsonc: "jsonc",
	yml: "yaml", yaml: "yaml", md: "markdown", py: "python",
	sh: "shellscript", bash: "shellscript", zsh: "shellscript", go: "go", rs: "rust",
	java: "java", c: "c", h: "c", cpp: "cpp", hpp: "cpp", sql: "sql", toml: "toml", ini: "ini"
};
function shikiLangOf(path) {
	return LANG_BY_EXT[extname(path).slice(1).toLowerCase()] ?? "text";
}

/**
 * 浏览器端文件树/查看器的宿主接口。
 * GET  /vscode-files/list?path=<绝对路径> → { ok, path, dirs, files }
 * GET  /vscode-files/read?path=<绝对路径> → { ok, kind, content, size }
 * GET  /vscode-files/git?path=<仓库根>  → { ok, statuses } 或 { ok:false, notRepo:true }
 * GET  /vscode-files/search?path=<根>&q=<关键词> → { ok, results: [{name, path, rel}] }
 * GET  /vscode-files/highlight?path=<绝对路径>&theme=<dark|light> → { ok, html }（服务端 shiki，默认 github-dark）
 * POST /vscode-files/write?path=<绝对路径> body { path, content } → { ok, size }
 * POST /vscode-files/mkdir  body { path: 父目录, name } → { ok, path }
 * POST /vscode-files/mkfile body { path: 父目录, name } → { ok, path }
 * POST /vscode-files/rename body { path, newName } → { ok, path }
 * POST /vscode-files/delete body { path } → { ok }（送回收站，可恢复）
 * GET  /vscode-files/persona → { ok, content }（全局人设，~/.dsh/global-persona.md）
 * POST /vscode-files/persona body { content } → { ok }（保存全局人设）
 */
function apply(ctx) {
	// 全局人设：注入所有会话的 systemPrompt（text 为函数，每次组装时读文件，改后即时生效）
	ctx.inject(["systemPrompt"], (promptCtx) => {
		promptCtx.systemPrompt.section({
			name: PERSONA_SECTION,
			order: PERSONA_ORDER,
			text: () => {
				try {
					return readFileSync(PERSONA_FILE, "utf8").slice(0, MAX_PERSONA_BYTES);
				} catch {
					return "";
				}
			}
		});
	});
	rootCtx = ctx;
	// MCP 运行时管理：启动时挂载 enabled 的 server，卸载时全部释放
	ctx.effect(() => {
		(async () => {
			await loadMCPState();
			for (const server of mcpServers) {
				if (server.enabled !== false) await mountMCPServer(server);
			}
		})();
		return () => {
			for (const id of [...mcpDisposers.keys()]) {
				const dispose = mcpDisposers.get(id);
				mcpDisposers.delete(id);
				try {
					dispose?.();
				} catch {}
			}
		};
	}, "dsh-host-files: mcp runtime");
	ctx.effect(() => ctx.webServer.register({
		kind: "prefix",
		path: "/vscode-files",
		handler: async (req, res) => {
			const url = new URL(req.url ?? "/", "http://x");
			// 全局人设（无 path 参数，需在 path 校验之前处理）
			if (url.pathname === "/vscode-files/persona") {
				if (req.method === "POST") {
					try {
						const body = await readJsonBody(req, MAX_PERSONA_BYTES + 4096);
						const content = body?.content;
						if (typeof content !== "string") return sendJson(res, 400, { ok: false, error: "body needs { content: string }" });
						if (Buffer.byteLength(content, "utf8") > MAX_PERSONA_BYTES) return sendJson(res, 400, { ok: false, error: "persona too large" });
						await writeFile(PERSONA_FILE, content, "utf8");
						return sendJson(res, 200, { ok: true });
					} catch (error) {
						return sendJson(res, 400, { ok: false, error: error instanceof Error ? error.message : String(error) });
					}
				}
				let content = "";
				try {
					content = await readFile(PERSONA_FILE, "utf8");
				} catch {}
				return sendJson(res, 200, { ok: true, content });
			}
			// Skill / MCP 管理（无 path 参数）
			if (url.pathname === "/vscode-files/skills" && req.method === "GET") {
				return sendJson(res, 200, { ok: true, skills: await listSkills() });
			}
			if (url.pathname === "/vscode-files/mcp" && req.method === "GET") {
				activeProjectRoot = await sessionsProjectRoot();
				return sendJson(res, 200, { ok: true, projectRoot: activeProjectRoot, servers: mcpServers.map(mcpPublicView) });
			}
			if (url.pathname === "/vscode-files/skills/toggle" || url.pathname === "/vscode-files/skills/delete"
				|| url.pathname === "/vscode-files/mcp/toggle" || url.pathname === "/vscode-files/mcp/delete"
				|| url.pathname === "/vscode-files/mcp/add") {
				if (req.method !== "POST") return sendJson(res, 405, { ok: false, error: "method not allowed" });
				try {
					const body = await readJsonBody(req, 64 * 1024);
					if (url.pathname === "/vscode-files/skills/toggle") {
						const target = body?.path;
						if (typeof target !== "string" || target.length === 0) return sendJson(res, 400, { ok: false, error: "body needs { path }" });
						await toggleSkill(target);
						return sendJson(res, 200, { ok: true });
					}
					if (url.pathname === "/vscode-files/skills/delete") {
						const target = body?.path;
						if (typeof target !== "string" || target.length === 0) return sendJson(res, 400, { ok: false, error: "body needs { path }" });
						const info = await stat(target);
						await recycleBinDelete(target, info.isDirectory());
						return sendJson(res, 200, { ok: true });
					}
					if (url.pathname === "/vscode-files/mcp/toggle") {
						const server = mcpServers.find((s) => s.id === body?.id);
						if (server === void 0) return sendJson(res, 404, { ok: false, error: "server not found" });
						server.enabled = !(server.enabled !== false);
						if (server.enabled) await mountMCPServer(server);
						else await unmountMCP(server.id);
						await saveMCPState();
						return sendJson(res, 200, { ok: true, enabled: server.enabled });
					}
					if (url.pathname === "/vscode-files/mcp/delete") {
						const server = mcpServers.find((s) => s.id === body?.id);
						if (server === void 0) return sendJson(res, 404, { ok: false, error: "server not found" });
						await unmountMCP(server.id);
						if (server.source === "project") {
							// 项目级 server 是声明式来源（.mcp.json 与仓库同行）：删除 = 永久忽略，不改项目文件
							server.enabled = false;
						} else {
							mcpServers = mcpServers.filter((s) => s.id !== body?.id);
						}
						await saveMCPState();
						return sendJson(res, 200, { ok: true });
					}
					if (url.pathname === "/vscode-files/mcp/add") {
						const serverName = body?.serverName;
						const transport = body?.transport === "streamable-http" ? "streamable-http" : "stdio";
						if (typeof serverName !== "string" || !/^[A-Za-z0-9_-]{1,32}$/.test(serverName)) {
							return sendJson(res, 400, { ok: false, error: "serverName 需为 1-32 位字母/数字/_-" });
						}
						if (mcpServers.some((s) => s.id === serverName)) return sendJson(res, 400, { ok: false, error: "serverName 已存在" });
						if (transport === "stdio") {
							if (typeof body?.command !== "string" || body.command.length === 0) return sendJson(res, 400, { ok: false, error: "stdio 类型需要 command" });
						} else if (typeof body?.url !== "string" || body.url.length === 0) {
							return sendJson(res, 400, { ok: false, error: "streamable-http 类型需要 url" });
						}
						const server = {
							id: serverName,
							serverName,
							transport,
							command: body?.command ?? "",
							args: Array.isArray(body?.args) ? body.args.map(String) : [],
							env: body?.env && typeof body.env === "object" ? Object.fromEntries(Object.entries(body.env).map(([k, v]) => [k, String(v)])) : {},
							url: body?.url ?? "",
							headers: body?.headers && typeof body.headers === "object" ? Object.fromEntries(Object.entries(body.headers).map(([k, v]) => [k, String(v)])) : {},
							enabled: true
						};
						mcpServers.push(server);
						await mountMCPServer(server);
						await saveMCPState();
						return sendJson(res, 200, { ok: true, id: serverName });
					}
				} catch (error) {
					return sendJson(res, 400, { ok: false, error: error instanceof Error ? error.message : String(error) });
				}
			}
			const target = url.searchParams.get("path");
			if (typeof target !== "string" || target.length === 0) {
				return sendJson(res, 400, { ok: false, error: "missing path" });
			}
			try {
				if (url.pathname === "/vscode-files/list") {
					const entries = await readdir(target, { withFileTypes: true });
					const dirs = [];
					const files = [];
					for (const entry of entries) {
						const full = join(target, entry.name);
						const hidden = isHiddenName(entry.name);
						if (entry.isDirectory()) dirs.push({ name: entry.name, path: full, hidden });
						else if (entry.isFile()) {
							let size = 0;
							let mtimeMs = 0;
							try {
								const info = await stat(full);
								size = info.size;
								mtimeMs = info.mtimeMs;
							} catch {}
							files.push({ name: entry.name, path: full, size, mtimeMs, hidden });
						}
					}
					dirs.sort((a, b) => a.name.localeCompare(b.name));
					files.sort((a, b) => a.name.localeCompare(b.name));
					return sendJson(res, 200, { ok: true, path: target, dirs, files });
				}
				if (url.pathname === "/vscode-files/read") {
					const info = await stat(target);
					if (info.isDirectory()) return sendJson(res, 400, { ok: false, error: "path is a directory" });
					if (info.size > MAX_READ_BYTES) {
						const text = await readFile(target, "utf8");
						return sendJson(res, 200, { ok: true, kind: "too-large", content: text.slice(0, MAX_READ_BYTES), size: info.size });
					}
					const text = await readFile(target, "utf8");
					if (looksBinary(text)) return sendJson(res, 200, { ok: true, kind: "binary", content: "", size: info.size });
					return sendJson(res, 200, { ok: true, kind: "text", content: text, size: info.size });
				}
				if (url.pathname === "/vscode-files/git") {
					return sendJson(res, 200, await gitStatusOf(target));
				}
				if (url.pathname === "/vscode-files/search") {
					const q = url.searchParams.get("q");
					if (typeof q !== "string" || q.trim().length === 0) return sendJson(res, 400, { ok: false, error: "missing q" });
					return sendJson(res, 200, { ok: true, results: await searchDir(target, q.trim()) });
				}
				if (url.pathname === "/vscode-files/highlight") {
					const info = await stat(target);
					if (info.isDirectory()) return sendJson(res, 400, { ok: false, error: "path is a directory" });
					if (info.size > MAX_HIGHLIGHT_BYTES) return sendJson(res, 200, { ok: false, error: "too large to highlight" });
					const text = await readFile(target, "utf8");
					if (looksBinary(text)) return sendJson(res, 200, { ok: false, error: "binary" });
					try {
						const shiki = await loadShiki();
						const theme = url.searchParams.get("theme") === "light" ? "github-light" : "github-dark";
						const html = await shiki.codeToHtml(text, { lang: shikiLangOf(target), theme });
						return sendJson(res, 200, { ok: true, html });
					} catch (error) {
						return sendJson(res, 200, { ok: false, error: error instanceof Error ? error.message : String(error) });
					}
				}
				if (req.method === "POST") {
					let body;
					try {
						body = await readJsonBody(req, 12 * 1024 * 1024);
					} catch (error) {
						return sendJson(res, 400, { ok: false, error: error.message });
					}
					if (url.pathname === "/vscode-files/write") {
						const writePath = body?.path;
						const content = body?.content;
						if (typeof writePath !== "string" || writePath.length === 0 || typeof content !== "string") {
							return sendJson(res, 400, { ok: false, error: "body needs { path: string, content: string }" });
						}
						if (Buffer.byteLength(content, "utf8") > MAX_WRITE_BYTES) {
							return sendJson(res, 400, { ok: false, error: "content too large" });
						}
						const info = await stat(writePath).catch(() => void 0);
						if (info !== void 0 && info.isDirectory()) return sendJson(res, 400, { ok: false, error: "path is a directory" });
						await writeFile(writePath, content, "utf8");
						return sendJson(res, 200, { ok: true, size: Buffer.byteLength(content, "utf8") });
					}
					if (url.pathname === "/vscode-files/mkdir") {
						const parent = body?.path;
						if (typeof parent !== "string" || !validSegment(body?.name)) return sendJson(res, 400, { ok: false, error: "body needs { path: string, name: string }" });
						const full = join(parent, body.name);
						try {
							await mkdir(full);
						} catch (error) {
							return sendJson(res, 409, { ok: false, error: "已存在或无法创建：" + (error?.code ?? "unknown") });
						}
						return sendJson(res, 200, { ok: true, path: full });
					}
					if (url.pathname === "/vscode-files/mkfile") {
						const parent = body?.path;
						if (typeof parent !== "string" || !validSegment(body?.name)) return sendJson(res, 400, { ok: false, error: "body needs { path: string, name: string }" });
						const full = join(parent, body.name);
						try {
							await writeFile(full, "", { flag: "wx" });
						} catch (error) {
							return sendJson(res, 409, { ok: false, error: "已存在或无法创建：" + (error?.code ?? "unknown") });
						}
						return sendJson(res, 200, { ok: true, path: full });
					}
					if (url.pathname === "/vscode-files/rename") {
						const oldPath = body?.path;
						if (typeof oldPath !== "string" || !validSegment(body?.newName)) return sendJson(res, 400, { ok: false, error: "body needs { path: string, newName: string }" });
						const newPath = join(dirname(oldPath), body.newName);
						await rename(oldPath, newPath);
						return sendJson(res, 200, { ok: true, path: newPath });
					}
					if (url.pathname === "/vscode-files/delete") {
						const delPath = body?.path;
						if (typeof delPath !== "string" || delPath.length === 0) return sendJson(res, 400, { ok: false, error: "body needs { path: string }" });
						const info = await stat(delPath).catch(() => void 0);
						if (info === void 0) return sendJson(res, 404, { ok: false, error: "not found" });
						await recycleBinDelete(delPath, info.isDirectory());
						return sendJson(res, 200, { ok: true });
					}
				}
				return sendJson(res, 404, { ok: false, error: "unknown vscode-files endpoint" });
			} catch (error) {
				return sendJson(res, 500, { ok: false, error: error instanceof Error ? error.message : String(error) });
			}
		}
	}), "dsh-host-files: /vscode-files routes");
}

export { name, inject, apply };
