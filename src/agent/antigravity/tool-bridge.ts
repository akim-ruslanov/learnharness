import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import { isDeepStrictEqual } from "node:util";

import type { ImageContent, JsonObject, TextContent, Tool, ToolResultMessage } from "@earendil-works/pi-ai";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import {
	CallToolRequestSchema,
	ErrorCode,
	ListToolsRequestSchema,
	McpError,
	type CallToolResult,
	type Tool as McpTool,
} from "@modelcontextprotocol/sdk/types.js";

export const BRIDGE_SERVER_NAME = "learnharness";

const LOOPBACK_HOST = "127.0.0.1";
const TOKEN_BYTES = 32;

export type PendingToolCall = { id: string; name: string; arguments: JsonObject };

export type AcpHttpMcpServer = {
	type: "http";
	name: string;
	url: string;
	headers: { name: string; value: string }[];
};

type BridgeCallbacks = {
	onCall(): void;
	onError(error: Error): void;
	onCancel?(call: PendingToolCall): void;
};

export type AntigravityToolBridge = {
	mcpServer: AcpHttpMcpServer;
	authorizeCall(call: PendingToolCall): void;
	cancelAuthorized(id: string): void;
	resolveToolCall(call: PendingToolCall, result: ToolResultMessage): void;
	getPendingToolCalls(): PendingToolCall[];
	close(): Promise<void>;
};

function toMcpContent(block: TextContent | ImageContent): CallToolResult["content"][number] {
	switch (block.type) {
		case "text":
			return { type: "text", text: block.text };
		case "image":
			return { type: "image", data: block.data, mimeType: block.mimeType };
	}
}

function toCallToolResult(result: ToolResultMessage): CallToolResult {
	return { content: result.content.map(toMcpContent), isError: result.isError };
}

function toMcpTool(tool: Tool): McpTool {
	return { name: tool.name, description: tool.description, inputSchema: tool.parameters as McpTool["inputSchema"] };
}

class ToolCallQueue {
	private readonly results = new Map<PendingToolCall, (result: CallToolResult) => void>();

	add(call: PendingToolCall, signal: AbortSignal, onCancel?: (call: PendingToolCall) => void): Promise<CallToolResult> {
		return new Promise<CallToolResult>((resolve) => {
			const cancel = () => {
				const settle = this.results.get(call);
				if (!settle) return;
				settle({ content: [{ type: "text", text: "MCP request cancelled" }], isError: true });
				onCancel?.(call);
			};
			this.results.set(call, (result) => {
				this.results.delete(call);
				signal.removeEventListener("abort", cancel);
				resolve(result);
			});
			signal.addEventListener("abort", cancel, { once: true });
			if (signal.aborted) cancel();
		});
	}

	resolve(call: PendingToolCall, result: ToolResultMessage): void {
		this.results.get(call)?.(toCallToolResult(result));
	}

	list(): PendingToolCall[] {
		return [...this.results.keys()];
	}

	clear(): void {
		for (const settle of this.results.values()) {
			settle({ content: [{ type: "text", text: "MCP bridge closed" }], isError: true });
		}
	}
}

function createMcpServer(
	tools: Tool[],
	authorized: PendingToolCall[],
	queue: ToolCallQueue,
	callbacks?: BridgeCallbacks,
): Server {
	const server = new Server({ name: BRIDGE_SERVER_NAME, version: "1.0.0" }, { capabilities: { tools: {} } });

	server.setRequestHandler(ListToolsRequestSchema, () => ({ tools: tools.map(toMcpTool) }));

	const seenIds = new Set<string>();
	server.setRequestHandler(CallToolRequestSchema, (request, extra) => {
		const name = request.params.name;
		const args = (request.params.arguments ?? {}) as JsonObject;
		if (!tools.some((tool) => tool.name === name)) {
			const error = new McpError(ErrorCode.InvalidParams, "antigravity CLI requested an undeclared harness tool");
			callbacks?.onError(error);
			throw error;
		}
		const matchIndex = authorized.findIndex((entry) => entry.name === name && isDeepStrictEqual(entry.arguments, args));
		if (matchIndex === -1) {
			const error = new McpError(ErrorCode.InvalidParams, "antigravity CLI compatibility error: MCP call does not match an approved ACP tool call");
			callbacks?.onError(error);
			throw error;
		}
		const [matched] = authorized.splice(matchIndex, 1);
		if (!matched || seenIds.has(matched.id)) {
			const error = new McpError(ErrorCode.InvalidParams, "antigravity CLI compatibility error: duplicate ACP toolCallId");
			callbacks?.onError(error);
			throw error;
		}
		seenIds.add(matched.id);
		const result = queue.add(matched, extra.signal, callbacks?.onCancel);
		callbacks?.onCall();
		return result;
	});

	return server;
}

function isAuthorized(header: string | undefined, expected: Buffer): boolean {
	if (header === undefined) return false;
	const actual = Buffer.from(header);
	return actual.length === expected.length && timingSafeEqual(actual, expected);
}

async function readJsonBody(req: http.IncomingMessage): Promise<unknown> {
	const chunks: Buffer[] = [];
	for await (const chunk of req) chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
	if (chunks.length === 0) return undefined;
	const text = Buffer.concat(chunks).toString("utf8");
	try {
		return JSON.parse(text);
	} catch {
		return undefined;
	}
}

function createHttpServer(transport: StreamableHTTPServerTransport, authorization: string): http.Server {
	const expected = Buffer.from(authorization);

	return http.createServer((req, res) => {
		if (!isAuthorized(req.headers.authorization, expected)) {
			res.writeHead(401).end();
			return;
		}

		void (async () => {
			try {
				if (req.method === "POST") {
					const parsed = await readJsonBody(req);
					// agy's MCP client probes `server/discover` before `initialize` without a session ID.
					// Answering JSON-RPC Method Not Found cleanly lets it proceed straight to `initialize`.
					if (parsed && typeof parsed === "object" && !Array.isArray(parsed) && (parsed as { method?: unknown }).method === "server/discover") {
						const id = (parsed as { id?: unknown }).id ?? null;
						res.writeHead(200, { "content-type": "application/json" });
						res.end(JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found: server/discover" } }));
						return;
					}
					await transport.handleRequest(req, res, parsed);
					return;
				}
				await transport.handleRequest(req, res);
			} catch (error: unknown) {
				console.error("antigravity tool bridge request failed", error);
				if (!res.headersSent) res.writeHead(500);
				res.end();
			}
		})();
	});
}

function listen(server: http.Server): Promise<AddressInfo> {
	return new Promise((resolve, reject) => {
		server.once("error", reject);
		server.listen(0, LOOPBACK_HOST, () => resolve(server.address() as AddressInfo));
	});
}

function closeHttpServer(server: http.Server): Promise<void> {
	server.closeAllConnections();
	return new Promise((resolve, reject) => {
		server.close((error) => {
			if (error) reject(error);
			else resolve();
		});
	});
}

export async function createAntigravityToolBridge(tools: Tool[], callbacks?: BridgeCallbacks): Promise<AntigravityToolBridge> {
	const authorization = `Bearer ${randomBytes(TOKEN_BYTES).toString("hex")}`;
	const authorized: PendingToolCall[] = [];
	const queue = new ToolCallQueue();
	const mcpServer = createMcpServer(tools, authorized, queue, callbacks);
	const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: () => randomUUID() });
	await mcpServer.connect(transport);

	const httpServer = createHttpServer(transport, authorization);
	let port: number;
	try {
		({ port } = await listen(httpServer));
	} catch (error) {
		await mcpServer.close();
		throw error;
	}

	return {
		mcpServer: {
			type: "http",
			name: BRIDGE_SERVER_NAME,
			url: `http://${LOOPBACK_HOST}:${port}/mcp`,
			headers: [{ name: "Authorization", value: authorization }],
		},
		authorizeCall: (call) => { authorized.push(call); },
		cancelAuthorized: (id) => {
			const idx = authorized.findIndex((entry) => entry.id === id);
			if (idx >= 0) authorized.splice(idx, 1);
		},
		resolveToolCall: (call, result) => queue.resolve(call, result),
		getPendingToolCalls: () => queue.list(),
		close: async () => {
			authorized.length = 0;
			queue.clear();
			await mcpServer.close();
			await closeHttpServer(httpServer);
		},
	};
}
