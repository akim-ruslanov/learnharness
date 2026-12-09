import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface } from "node:readline";
import type { JsonObject } from "@earendil-works/pi-ai";
import { BRIDGE_SERVER_NAME, type AcpHttpMcpServer } from "./tool-bridge.ts";
import type { AcpPromptBlock } from "./transcript.ts";

export interface AcpConfigOption {
	id: string;
	currentValue?: string;
	options?: { value: string; name?: string }[];
}

export interface AcpSessionNewResult {
	sessionId: string;
	configOptions?: AcpConfigOption[];
	models?: { currentModelId?: string };
}

export interface AcpPromptUsage {
	inputTokens?: number;
	outputTokens?: number;
	cachedReadTokens?: number;
	cachedWriteTokens?: number;
	thoughtTokens?: number;
	totalTokens?: number;
}

export interface AcpPromptResult {
	stopReason?: string;
	usage?: AcpPromptUsage;
}

export interface AcpPermissionToolCall {
	toolCallId: string;
	name: string;
	args?: Record<string, unknown>;
}

export interface AcpPermissionOption {
	optionId: string;
	kind?: string;
	name?: string;
}

export interface AcpPermissionRequest {
	sessionId?: string;
	toolCall?: AcpPermissionToolCall;
	options?: AcpPermissionOption[];
}

export type AcpUpdateEvent =
	| { type: "thoughtChunk"; text: string }
	| { type: "messageChunk"; text: string }
	| { type: "usageUpdate"; used?: number; size?: number };

export interface AcpClientHandlers {
	onUpdate(event: AcpUpdateEvent): void;
	onPermission(request: AcpPermissionRequest): "allow" | "deny";
	onProtocolError?(message: string): void;
}

export interface ParsedHarnessToolPermission {
	toolCallId: string;
	toolName: string;
	arguments: JsonObject;
}

const DIRECT_MCP_PREFIX = `mcp__${BRIDGE_SERVER_NAME}__`;

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Extract a LearnHarness MCP tool call from an ACP `session/request_permission`
 * payload. Returns null for built-in tools or foreign MCP servers so the caller
 * denies them fail-closed.
 */
export function parseHarnessToolPermission(toolCall: AcpPermissionToolCall | undefined): ParsedHarnessToolPermission | null {
	if (!toolCall || typeof toolCall.toolCallId !== "string" || !toolCall.toolCallId.trim()) return null;

	// Standard agy 1.5.27 wrapper: call_mcp_tool({ ServerName, ToolName, Arguments })
	if (toolCall.name === "call_mcp_tool" && isRecord(toolCall.args)) {
		if (toolCall.args.ServerName !== BRIDGE_SERVER_NAME) return null;
		const toolName = toolCall.args.ToolName;
		if (typeof toolName !== "string" || !toolName.trim()) return null;
		const rawArgs = toolCall.args.Arguments;
		const args: JsonObject = isRecord(rawArgs) ? (rawArgs as JsonObject) : {};
		return { toolCallId: toolCall.toolCallId, toolName, arguments: args };
	}

	// Defensive support for direct prefixed MCP tool names if a newer CLI emits them.
	if (typeof toolCall.name === "string" && toolCall.name.startsWith(DIRECT_MCP_PREFIX)) {
		const toolName = toolCall.name.slice(DIRECT_MCP_PREFIX.length);
		if (!toolName.trim()) return null;
		const args: JsonObject = isRecord(toolCall.args) ? (toolCall.args as JsonObject) : {};
		return { toolCallId: toolCall.toolCallId, toolName, arguments: args };
	}

	return null;
}

interface PendingRpc {
	resolve: (value: unknown) => void;
	reject: (error: Error) => void;
	timer?: NodeJS.Timeout;
}

export class AcpClient {
	private nextId = 1;
	private readonly pending = new Map<number, PendingRpc>();
	private closed = false;

	constructor(
		private readonly child: ChildProcessWithoutNullStreams,
		private readonly handlers: AcpClientHandlers,
	) {
		createInterface({ input: child.stdout }).on("line", (line) => {
			if (!line.trim()) return;
			try {
				this.handleLine(line);
			} catch {
				this.handlers.onProtocolError?.("antigravity CLI emitted malformed JSON-RPC output");
			}
		});
	}

	private send(message: Record<string, unknown>): void {
		if (this.closed || !this.child.stdin.writable) return;
		this.child.stdin.write(`${JSON.stringify(message)}\n`);
	}

	rpc<T = unknown>(method: string, params: Record<string, unknown>, timeoutMs?: number): Promise<T> {
		if (this.closed) return Promise.reject(new Error(`ACP client closed before ${method}`));
		const id = this.nextId++;
		return new Promise<T>((resolve, reject) => {
			let timer: NodeJS.Timeout | undefined;
			if (timeoutMs && timeoutMs > 0) {
				timer = setTimeout(() => {
					this.pending.delete(id);
					reject(new Error(`antigravity CLI timed out waiting for ${method}`));
				}, timeoutMs);
				timer.unref();
			}
			this.pending.set(id, {
				resolve: (value) => { if (timer) clearTimeout(timer); resolve(value as T); },
				reject: (error) => { if (timer) clearTimeout(timer); reject(error); },
				timer,
			});
			this.send({ jsonrpc: "2.0", id, method, params });
		});
	}

	notify(method: string, params: Record<string, unknown>): void {
		this.send({ jsonrpc: "2.0", method, params });
	}

	initialize(timeoutMs = 30_000): Promise<unknown> {
		return this.rpc("initialize", {
			protocolVersion: 1,
			clientCapabilities: {},
			clientInfo: { name: "learnharness", version: "1.0.0" },
		}, timeoutMs);
	}

	newSession(params: {
		cwd: string;
		mcpServers: AcpHttpMcpServer[];
		systemPrompt?: string;
	}, timeoutMs = 30_000): Promise<AcpSessionNewResult> {
		return this.rpc<AcpSessionNewResult>("session/new", {
			cwd: params.cwd,
			mcpServers: params.mcpServers,
			...(params.systemPrompt
				? { _meta: { antigravity: { systemPrompt: { append: params.systemPrompt } } } }
				: {}),
		}, timeoutMs);
	}

	setConfigOption(sessionId: string, configId: string, value: string, timeoutMs = 15_000): Promise<unknown> {
		return this.rpc("session/set_config_option", { sessionId, configId, value }, timeoutMs);
	}

	prompt(sessionId: string, prompt: AcpPromptBlock[]): Promise<AcpPromptResult> {
		// No fixed RPC timeout on session/prompt: held MCP question tools can wait for the learner.
		return this.rpc<AcpPromptResult>("session/prompt", { sessionId, prompt });
	}

	cancel(sessionId: string): void {
		this.notify("session/cancel", { sessionId });
	}

	close(reason = "antigravity CLI closed"): void {
		if (this.closed) return;
		this.closed = true;
		for (const entry of this.pending.values()) {
			if (entry.timer) clearTimeout(entry.timer);
			entry.reject(new Error(reason));
		}
		this.pending.clear();
	}

	private handleLine(line: string): void {
		const parsed: unknown = JSON.parse(line);
		if (!isRecord(parsed)) return;

		// Response to one of our outgoing requests
		if (parsed.id !== undefined && parsed.method === undefined) {
			const id = typeof parsed.id === "number" ? parsed.id : Number(parsed.id);
			const waiter = this.pending.get(id);
			if (!waiter) return;
			this.pending.delete(id);
			if (isRecord(parsed.error)) {
				const message = typeof parsed.error.message === "string" ? parsed.error.message : "unknown ACP error";
				waiter.reject(new Error(message));
			} else {
				waiter.resolve(parsed.result);
			}
			return;
		}

		// Server-to-client request (e.g., session/request_permission)
		if (parsed.id !== undefined && typeof parsed.method === "string") {
			if (parsed.method === "session/request_permission") {
				const params = isRecord(parsed.params) ? (parsed.params as AcpPermissionRequest) : {};
				const decision = this.handlers.onPermission(params);
				const options = Array.isArray(params.options) ? params.options : [];
				const chosen = decision === "allow"
					? options.find((o) => o.kind === "allow_once" || o.kind === "allow_always") ?? options[0]
					: options.find((o) => o.kind === "reject_once" || o.kind === "reject_always");
				this.send({
					jsonrpc: "2.0",
					id: parsed.id,
					result: {
						outcome: chosen ? { outcome: "selected", optionId: chosen.optionId } : { outcome: "cancelled" },
					},
				});
			} else {
				this.send({
					jsonrpc: "2.0",
					id: parsed.id,
					error: { code: -32601, message: `Unsupported client method: ${parsed.method}` },
				});
			}
			return;
		}

		// Server notification (`session/update`)
		if (parsed.method === "session/update" && isRecord(parsed.params) && isRecord(parsed.params.update)) {
			const update = parsed.params.update;
			const kind = update.sessionUpdate;
			if (kind === "agent_thought_chunk" && isRecord(update.content) && typeof update.content.text === "string") {
				this.handlers.onUpdate({ type: "thoughtChunk", text: update.content.text });
			} else if (kind === "agent_message_chunk" && isRecord(update.content) && typeof update.content.text === "string") {
				this.handlers.onUpdate({ type: "messageChunk", text: update.content.text });
			} else if (kind === "usage_update") {
				const used = typeof update.used === "number" ? update.used : undefined;
				const size = typeof update.size === "number" ? update.size : undefined;
				this.handlers.onUpdate({ type: "usageUpdate", used, size });
			}
		}
	}
}
