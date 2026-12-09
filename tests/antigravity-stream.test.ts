import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { test } from "node:test";
import { Type } from "typebox";
import { normalizeContext, type AssistantMessage, type AssistantMessageEvent, type Message, type Tool, type ToolResultMessage } from "@earendil-works/pi-ai";
import { createAntigravityStreamFunction, type RunAntigravity } from "../src/agent/antigravity/stream.ts";
import { createAntigravityFallbackModel } from "../src/agent/antigravity/models.ts";
import type { LhMessage } from "../src/core/native-messages.ts";

/**
 * Spawn a synthetic ACP server script in a child Node process so we exercise
 * real stdio JSON-RPC framing AND real loopback Streamable HTTP MCP requests.
 */
function createFakeAcpRunner(scenario: string, log: { args: string[]; cwd: string }[]): RunAntigravity {
	const script = `
import { createInterface } from "node:readline";

const scenario = process.env.FAKE_ACP_SCENARIO;
let mcpServer = null;
let mcpSessionId = null;
let nextReqId = 1;
const pendingClientReqs = new Map();
let currentSessionId = "acp-session-1";
let currentModel = "gemini-4-neon";
let currentThought = "high";
let appendedSystemPrompt = null;

function send(msg) { process.stdout.write(JSON.stringify(msg) + "\\n"); }

function requestClient(method, params) {
	const id = String(nextReqId++);
	return new Promise((resolve, reject) => {
		pendingClientReqs.set(id, { resolve, reject });
		send({ jsonrpc: "2.0", id, method, params });
	});
}

async function mcpPost(body) {
	const headers = { "content-type": "application/json", accept: "application/json, text/event-stream" };
	for (const h of mcpServer.headers ?? []) headers[h.name] = h.value;
	if (mcpSessionId) headers["mcp-session-id"] = mcpSessionId;
	const res = await fetch(mcpServer.url, { method: "POST", headers, body: JSON.stringify(body) });
	const sid = res.headers.get("mcp-session-id");
	if (sid) mcpSessionId = sid;
	const text = await res.text();
	if (!text) return { status: res.status, json: null };
	const line = text.split("\\n").find((l) => l.startsWith("data: "));
	return { status: res.status, json: JSON.parse(line ? line.slice(6) : text) };
}

async function initMcp() {
	if (!mcpServer) return;
	// Replicate agy 1.5.27's exact pre-initialize server/discover probe
	const disc = await mcpPost({ jsonrpc: "2.0", id: 1, method: "server/discover", params: {} });
	if (disc.status !== 200 || disc.json?.error?.code !== -32601) throw new Error("server/discover failed: " + JSON.stringify(disc));
	const init = await mcpPost({ jsonrpc: "2.0", id: 2, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "fake-agy", version: "1.0.0" } } });
	if (init.status !== 200) throw new Error("mcp init failed: " + JSON.stringify(init));
	await mcpPost({ jsonrpc: "2.0", method: "notifications/initialized", params: {} });
	await mcpPost({ jsonrpc: "2.0", id: 3, method: "tools/list", params: {} });
}

async function handlePrompt(params) {
	send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: currentSessionId, update: { sessionUpdate: "usage_update", used: 100, size: 1048576 } } });

	if (scenario === "simple-stream") {
		send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: currentSessionId, update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Thinking..." } } } });
		send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: currentSessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Model=" + currentModel + " Effort=" + currentThought + " Sys=" + (appendedSystemPrompt ?? "") } } } });
		return { stopReason: "end_turn", usage: { inputTokens: 120, outputTokens: 30, cachedReadTokens: 10, cachedWriteTokens: 0, totalTokens: 160 } };
	}

	if (scenario === "sequential-tools") {
		// First try an unauthorized built-in tool -> must be denied
		const denied = await requestClient("session/request_permission", {
			sessionId: currentSessionId,
			toolCall: { toolCallId: "call_denied", name: "run_command", args: { CommandLine: "rm -rf /" } },
			options: [{ optionId: "allow", kind: "allow_once" }, { optionId: "deny", kind: "reject_once" }],
		});
		if (denied?.outcome?.optionId !== "deny") throw new Error("built-in tool was not denied");

		// Now call alpha_tool via MCP
		const p1 = await requestClient("session/request_permission", {
			sessionId: currentSessionId,
			toolCall: { toolCallId: "call_alpha", name: "call_mcp_tool", args: { ServerName: "learnharness", ToolName: "alpha_tool", Arguments: { x: "one" } } },
			options: [{ optionId: "allow", kind: "allow_once" }, { optionId: "deny", kind: "reject_once" }],
		});
		if (p1?.outcome?.optionId !== "allow") throw new Error("alpha_tool was not allowed");
		const r1 = await mcpPost({ jsonrpc: "2.0", id: 10, method: "tools/call", params: { name: "alpha_tool", arguments: { x: "one" } } });

		// Now sequentially call beta_tool via MCP
		const p2 = await requestClient("session/request_permission", {
			sessionId: currentSessionId,
			toolCall: { toolCallId: "call_beta", name: "call_mcp_tool", args: { ServerName: "learnharness", ToolName: "beta_tool", Arguments: { y: "two" } } },
			options: [{ optionId: "allow", kind: "allow_once" }, { optionId: "deny", kind: "reject_once" }],
		});
		if (p2?.outcome?.optionId !== "allow") throw new Error("beta_tool was not allowed");
		const r2 = await mcpPost({ jsonrpc: "2.0", id: 11, method: "tools/call", params: { name: "beta_tool", arguments: { y: "two" } } });

		const alphaText = r1.json?.result?.content?.[0]?.text ?? "";
		const betaImg = r2.json?.result?.content?.find((c) => c.type === "image");
		send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: currentSessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Done:" + alphaText + ":img=" + (betaImg?.mimeType ?? "none") } } } });
		return { stopReason: "end_turn", usage: { inputTokens: 200, outputTokens: 50, cachedReadTokens: 20, cachedWriteTokens: 0, totalTokens: 270 } };
	}

	if (scenario === "unapproved-mcp") {
		// Bypass session/request_permission and hit MCP directly -> bridge must fail closed
		await mcpPost({ jsonrpc: "2.0", id: 20, method: "tools/call", params: { name: "alpha_tool", arguments: { x: "sneaky" } } });
		return { stopReason: "end_turn" };
	}

	if (scenario === "hang-for-abort") {
		await new Promise(() => {});
	}

	return { stopReason: "end_turn" };
}

createInterface({ input: process.stdin }).on("line", async (line) => {
	if (!line.trim()) return;
	const msg = JSON.parse(line);
	if (msg.id !== undefined && !msg.method) {
		const p = pendingClientReqs.get(String(msg.id));
		if (p) { pendingClientReqs.delete(String(msg.id)); p.resolve(msg.result); }
		return;
	}
	try {
		if (msg.method === "initialize") {
			send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true }, promptCapabilities: { image: true } } } });
		} else if (msg.method === "session/new") {
			mcpServer = msg.params?.mcpServers?.[0] ?? null;
			appendedSystemPrompt = msg.params?._meta?.antigravity?.systemPrompt?.append ?? null;
			await initMcp();
			send({
				jsonrpc: "2.0",
				id: msg.id,
				result: {
					sessionId: currentSessionId,
					configOptions: [
						{ id: "model", currentValue: "gemini-4-neon", options: [{ value: "gemini-4-neon" }, { value: "gemini-4-hydrogen" }] },
						{ id: "thought_level", currentValue: "high", options: [{ value: "low" }, { value: "medium" }, { value: "high" }] },
					],
				},
			});
		} else if (msg.method === "session/set_config_option") {
			if (msg.params?.configId === "model") currentModel = msg.params.value;
			if (msg.params?.configId === "thought_level") currentThought = msg.params.value;
			send({ jsonrpc: "2.0", id: msg.id, result: { configOptions: [{ id: "model", currentValue: currentModel }, { id: "thought_level", currentValue: currentThought, options: [{ value: "low" }, { value: "medium" }, { value: "high" }] }] } });
		} else if (msg.method === "session/prompt") {
			const res = await handlePrompt(msg.params);
			send({ jsonrpc: "2.0", id: msg.id, result: res });
		} else if (msg.method === "session/cancel") {
			// Ignored; process will be terminated
		}
	} catch (err) {
		send({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: String(err) } });
	}
});
`;
	return (args, options) => {
		log.push({ args, cwd: options.cwd });
		return spawn(process.execPath, ["--input-type=module", "-e", script], {
			cwd: options.cwd,
			env: { ...options.env, FAKE_ACP_SCENARIO: scenario },
			stdio: "pipe",
		});
	};
}

async function collectEvents(stream: AsyncIterable<AssistantMessageEvent>): Promise<AssistantMessageEvent[]> {
	const events: AssistantMessageEvent[] = [];
	for await (const event of stream) events.push(event);
	return events;
}

const tools: Tool[] = [
	{ name: "alpha_tool", description: "Alpha", parameters: Type.Object({ x: Type.String() }) },
	{ name: "beta_tool", description: "Beta", parameters: Type.Object({ y: Type.String() }) },
];

test("streams thinking, text, usage, cliContextWindow, model/effort switching, and system prompt append", async () => {
	const spawns: { args: string[]; cwd: string }[] = [];
	const streamFn = createAntigravityStreamFunction(createFakeAcpRunner("simple-stream", spawns));
	const model = createAntigravityFallbackModel("gemini-4-hydrogen");

	const context = normalizeContext({
		systemPrompt: "TutorPromptV1",
		messages: [{ role: "user", content: "Explain recursion.", timestamp: Date.now() }],
		tools: [],
	});
	const events = await collectEvents(streamFn(model, context, { reasoning: "low", sessionId: "chat-1" }));
	const done = events.find((e) => e.type === "done");
	assert(done && done.type === "done");
	assert.equal(done.reason, "stop");

	const msg = done.message as AssistantMessage & Pick<LhMessage, "cliContextWindow">;
	assert.equal(msg.cliContextWindow, 1_048_576);
	assert.equal(msg.usage.input, 120);
	assert.equal(msg.usage.output, 30);
	assert.equal(msg.usage.cacheRead, 10);
	assert.deepEqual(msg.content, [
		{ type: "thinking", thinking: "Thinking..." },
		{ type: "text", text: "Model=gemini-4-hydrogen Effort=low Sys=TutorPromptV1" },
	]);
	assert.equal(spawns.length, 1);
	assert.deepEqual(spawns[0]!.args, ["acp", "--stdio", "--include-default-customizations=false", "--agent", "lh-agent"]);
});

test("denies built-in tools, reuses held ACP process across sequential MCP calls, and forwards image tool results", async () => {
	const spawns: { args: string[]; cwd: string }[] = [];
	const streamFn = createAntigravityStreamFunction(createFakeAcpRunner("sequential-tools", spawns));
	const model = createAntigravityFallbackModel("gemini-4-neon");
	const sessionId = "chat-seq-tools";

	const history: Message[] = [{ role: "user", content: "Run both tools.", timestamp: Date.now() }];

	// Step 1: alpha_tool admitted on held ACP child
	const step1Events = await collectEvents(streamFn(model, normalizeContext({ systemPrompt: "S", messages: history, tools }), { reasoning: "high", sessionId }));
	const step1Done = step1Events.find((e) => e.type === "done");
	assert(step1Done && step1Done.type === "done" && step1Done.reason === "toolUse");
	const call1 = step1Done.message.content.find((b) => b.type === "toolCall");
	assert(call1 && call1.type === "toolCall");
	assert.equal(call1.id, "call_alpha");
	assert.equal(call1.name, "alpha_tool");
	assert.deepEqual(call1.arguments, { x: "one" });
	assert.equal(spawns.length, 1);

	// Step 2: return alpha_tool result -> SAME child continues and emits beta_tool
	const alphaResult: ToolResultMessage = {
		role: "toolResult",
		toolCallId: call1.id,
		toolName: call1.name,
		content: [{ type: "text", text: "ALPHA_OK" }],
		isError: false,
		timestamp: Date.now(),
	};
	history.push(step1Done.message, alphaResult);

	const step2Events = await collectEvents(streamFn(model, normalizeContext({ systemPrompt: "S", messages: history, tools }), { reasoning: "high", sessionId }));
	const step2Done = step2Events.find((e) => e.type === "done");
	assert(step2Done && step2Done.type === "done" && step2Done.reason === "toolUse");
	const call2 = step2Done.message.content.find((b) => b.type === "toolCall");
	assert(call2 && call2.type === "toolCall");
	assert.equal(call2.id, "call_beta");
	assert.equal(call2.name, "beta_tool");
	assert.equal(spawns.length, 1, "must reuse held ACP process instead of spawning a second one");

	// Step 3: return image-bearing beta_tool result -> SAME child completes turn
	const betaResult: ToolResultMessage = {
		role: "toolResult",
		toolCallId: call2.id,
		toolName: call2.name,
		content: [{ type: "image", data: "AAAA", mimeType: "image/png" }],
		isError: false,
		timestamp: Date.now(),
	};
	history.push(step2Done.message, betaResult);

	const step3Events = await collectEvents(streamFn(model, normalizeContext({ systemPrompt: "S", messages: history, tools }), { reasoning: "high", sessionId }));
	const step3Done = step3Events.find((e) => e.type === "done");
	assert(step3Done && step3Done.type === "done" && step3Done.reason === "stop");
	assert.equal(spawns.length, 1);
	assert.deepEqual(step3Done.message.content, [{ type: "text", text: "Done:ALPHA_OK:img=image/png" }]);
	assert.equal(step3Done.message.usage.totalTokens, 270);
});

test("fails closed when an MCP tool call arrives without an approved ACP permission", async () => {
	const spawns: { args: string[]; cwd: string }[] = [];
	const streamFn = createAntigravityStreamFunction(createFakeAcpRunner("unapproved-mcp", spawns));
	const model = createAntigravityFallbackModel("gemini-4-neon");

	const events = await collectEvents(
		streamFn(model, normalizeContext({ systemPrompt: "S", messages: [{ role: "user", content: "Hi", timestamp: Date.now() }], tools }), { sessionId: "chat-unapproved" }),
	);
	const err = events.find((e) => e.type === "error");
	assert(err && err.type === "error");
	assert.match(err.error.errorMessage ?? "", /does not match an approved ACP tool call/);
});

test("aborting a running ACP turn terminates cleanly with stopReason aborted", async () => {
	const spawns: { args: string[]; cwd: string }[] = [];
	const streamFn = createAntigravityStreamFunction(createFakeAcpRunner("hang-for-abort", spawns));
	const model = createAntigravityFallbackModel("gemini-4-neon");
	const controller = new AbortController();

	const stream = streamFn(
		model,
		normalizeContext({ systemPrompt: "S", messages: [{ role: "user", content: "Hang", timestamp: Date.now() }], tools: [] }),
		{ signal: controller.signal, sessionId: "chat-abort" },
	);
	setTimeout(() => controller.abort(), 150);
	const events = await collectEvents(stream);
	const err = events.find((e) => e.type === "error");
	assert(err && err.type === "error");
	assert.equal(err.reason, "aborted");
});
