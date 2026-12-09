import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";

import {
	createAssistantMessageEventStream,
	type Api,
	type AssistantMessage,
	type AssistantMessageEventStream,
	type Message,
	type Model,
	type SimpleStreamOptions,
	type StopReason,
	type StreamFunction,
	type ThinkingLevel,
	type ToolCall,
	type ToolResultMessage,
	type TranscriptContext,
} from "@earendil-works/pi-ai";
import { getCurrentTools } from "@earendil-works/pi-ai/utils/transcript";

import { externalCliEnv } from "../../core/auth-env.ts";
import type { LhMessage } from "../../core/native-messages.ts";
import { offerWorkerContinuation } from "../worker-request-admission.ts";
import {
	AcpClient,
	parseHarnessToolPermission,
	type AcpConfigOption,
	type AcpPermissionRequest,
	type AcpPromptResult,
	type AcpPromptUsage,
	type AcpUpdateEvent,
} from "./acp-client.ts";
import { AntigravityError } from "./constants.ts";
import { AntigravityLaunchError, createAntigravityLauncher } from "./launch.ts";
import { addLiveProcess, getLiveProcess, removeLiveProcess, type LiveProcess } from "./live-processes.ts";
import { configurationForReuse, conversationForReuse } from "./reuse-context.ts";
import { createAntigravityToolBridge, type AntigravityToolBridge, type PendingToolCall } from "./tool-bridge.ts";
import { toAntigravityInput, type AcpPromptBlock } from "./transcript.ts";

export type RunAntigravityOptions = { cwd: string; env: NodeJS.ProcessEnv; signal?: AbortSignal };
type AntigravityChild = ChildProcessWithoutNullStreams | null;
export type RunAntigravity = (args: string[], options: RunAntigravityOptions) => AntigravityChild | Promise<AntigravityChild>;

const AGENT_NAME = "lh-agent";
const PRIVATE_FILE_MODE = 0o600;

const EFFORTS: Record<ThinkingLevel, string> = {
	minimal: "low",
	low: "low",
	medium: "medium",
	high: "high",
	xhigh: "xhigh",
	max: "max",
};

const STOP_REASONS: Record<string, StopReason> = {
	end_turn: "stop",
	stop_sequence: "stop",
	max_tokens: "length",
	max_turn_requests: "length",
	cancelled: "aborted",
	refusal: "error",
};

const ABORT_MESSAGE = "Request was aborted";
const CLI_NOT_FOUND_MESSAGE = "Antigravity CLI (`agy`) was not found. Install it and check Settings → Providers.";
const START_FAILED_MESSAGE = "antigravity CLI failed to start";
const REFUSAL_MESSAGE = "The model refused to complete the request";

export function toAntigravityEffort(level: ThinkingLevel | undefined): string | undefined {
	return level ? EFFORTS[level] : undefined;
}

export function toAntigravityArgs(): string[] {
	return [
		"acp",
		"--stdio",
		"--include-default-customizations=false",
		"--agent",
		AGENT_NAME,
	];
}

function createOutput(model: Model<Api>): AssistantMessage & Pick<LhMessage, "cliContextWindow"> {
	return {
		role: "assistant",
		content: [],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "pending",
		timestamp: Date.now(),
	};
}

class AntigravityTurn {
	private readonly output: AssistantMessage & Pick<LhMessage, "cliContextWindow">;
	private openBlock: { type: "thinking" | "text"; index: number } | null = null;
	started = false;
	finished = false;

	constructor(
		private readonly stream: AssistantMessageEventStream,
		model: Model<Api>,
	) {
		this.output = createOutput(model);
	}

	private start(): void {
		if (this.started) return;
		this.started = true;
		this.stream.push({ type: "start", partial: this.output });
	}

	private closeOpenBlock(): void {
		if (!this.openBlock) return;
		const { type, index } = this.openBlock;
		this.openBlock = null;
		const block = this.output.content[index];
		if (!block) return;
		if (type === "text" && block.type === "text") {
			this.stream.push({ type: "text_end", contentIndex: index, content: block.text, partial: this.output });
		} else if (type === "thinking" && block.type === "thinking") {
			this.stream.push({ type: "thinking_end", contentIndex: index, content: block.thinking, partial: this.output });
		}
	}

	handleUpdate(event: AcpUpdateEvent): void {
		if (this.finished) return;
		if (event.type === "usageUpdate") {
			if (typeof event.size === "number" && Number.isSafeInteger(event.size) && event.size > 0) {
				this.output.cliContextWindow = event.size;
			}
			return;
		}
		if (event.type === "thoughtChunk") {
			if (!event.text) return;
			this.start();
			if (this.openBlock?.type !== "thinking") {
				this.closeOpenBlock();
				const contentIndex = this.output.content.length;
				this.output.content.push({ type: "thinking", thinking: "" });
				this.openBlock = { type: "thinking", index: contentIndex };
				this.stream.push({ type: "thinking_start", contentIndex, partial: this.output });
			}
			const block = this.output.content[this.openBlock.index];
			if (block?.type === "thinking") {
				block.thinking += event.text;
				this.stream.push({ type: "thinking_delta", contentIndex: this.openBlock.index, delta: event.text, partial: this.output });
			}
			return;
		}
		if (event.type === "messageChunk") {
			if (!event.text) return;
			this.start();
			if (this.openBlock?.type !== "text") {
				this.closeOpenBlock();
				const contentIndex = this.output.content.length;
				this.output.content.push({ type: "text", text: "" });
				this.openBlock = { type: "text", index: contentIndex };
				this.stream.push({ type: "text_start", contentIndex, partial: this.output });
			}
			const block = this.output.content[this.openBlock.index];
			if (block?.type === "text") {
				block.text += event.text;
				this.stream.push({ type: "text_delta", contentIndex: this.openBlock.index, delta: event.text, partial: this.output });
			}
		}
	}

	setContextWindow(tokens: number | undefined): void {
		if (!this.finished && tokens !== undefined) this.output.cliContextWindow = tokens;
	}

	getMessage(): AssistantMessage {
		return this.output;
	}

	admit(calls: ToolCall[]): void {
		if (this.finished) return;
		this.start();
		this.closeOpenBlock();
		for (const call of calls) {
			const contentIndex = this.output.content.length;
			this.output.content.push(call);
			this.stream.push({ type: "toolcall_start", contentIndex, partial: this.output });
			this.stream.push({ type: "toolcall_end", contentIndex, toolCall: call, partial: this.output });
		}
		this.output.stopReason = "toolUse";
		this.finished = true;
		this.stream.push({ type: "done", reason: "toolUse", message: this.output });
		this.stream.end();
	}

	complete(result: AcpPromptResult): void {
		if (this.finished) return;
		this.start();
		this.closeOpenBlock();
		this.applyUsage(result.usage);
		const rawStop = result.stopReason ?? "end_turn";
		const mapped = STOP_REASONS[rawStop];
		if (!mapped) {
			this.fail(`Unhandled antigravity stop reason: ${rawStop}`, "error");
			return;
		}
		if (mapped === "aborted") {
			this.fail(ABORT_MESSAGE, "aborted");
			return;
		}
		if (mapped === "error" || mapped === "pending") {
			this.fail(REFUSAL_MESSAGE, "error");
			return;
		}
		this.output.stopReason = mapped;
		this.finished = true;
		this.stream.push({ type: "done", reason: mapped, message: this.output });
		this.stream.end();
	}

	fail(message: string, reason: "aborted" | "error"): void {
		if (this.finished) return;
		this.closeOpenBlock();
		this.finished = true;
		this.output.stopReason = reason;
		this.output.errorMessage = message;
		this.stream.push({ type: "error", reason, error: this.output });
		this.stream.end();
	}

	private applyUsage(usage: AcpPromptUsage | undefined): void {
		if (!usage) return;
		if (typeof usage.inputTokens === "number") this.output.usage.input = usage.inputTokens;
		if (typeof usage.outputTokens === "number") this.output.usage.output = usage.outputTokens;
		if (typeof usage.cachedReadTokens === "number") this.output.usage.cacheRead = usage.cachedReadTokens;
		if (typeof usage.cachedWriteTokens === "number") this.output.usage.cacheWrite = usage.cachedWriteTokens;
		const { input, output, cacheRead, cacheWrite } = this.output.usage;
		this.output.usage.totalTokens = input + output + cacheRead + cacheWrite;
	}
}

type TurnWorkspace = { cwd: string };

async function createTurnWorkspace(): Promise<TurnWorkspace> {
	const cwd = await mkdtemp(join(tmpdir(), "antigravity-cwd-"));
	try {
		const agentsDir = join(cwd, ".agents", "agents");
		await mkdir(agentsDir, { recursive: true });
		const agentFile = join(agentsDir, `${AGENT_NAME}.md`);
		await writeFile(
			agentFile,
			`---
name: ${AGENT_NAME}
description: LearnHarness isolated session agent
tools: []
skills: []
mainAgent: true
---
Follow the appended system instructions strictly. Use only the declared LearnHarness MCP tools.
`,
			{ mode: PRIVATE_FILE_MODE },
		);
		return { cwd };
	} catch (error) {
		await rm(cwd, { recursive: true, force: true });
		throw error;
	}
}

async function removeTurnResources(bridge: AntigravityToolBridge | undefined, workspace: TurnWorkspace): Promise<void> {
	await Promise.all([
		bridge ? bridge.close() : Promise.resolve(),
		rm(workspace.cwd, { recursive: true, force: true }),
	]);
}

function classifyRpcError(error: unknown): string {
	const message = error instanceof Error ? error.message : String(error);
	if (/unauthenticated|not signed in|login required|authentication/i.test(message)) {
		return AntigravityError.NotSignedIn;
	}
	return message;
}

function extractConfigOptions(result: unknown): AcpConfigOption[] | undefined {
	if (typeof result !== "object" || result === null) return undefined;
	const list = (result as { configOptions?: unknown }).configOptions;
	return Array.isArray(list) ? (list as AcpConfigOption[]) : undefined;
}

class AntigravityProcess implements LiveProcess {
	toolCallIds: string[] = [];
	private readonly client: AcpClient;
	private acpSessionId: string | undefined;
	private stderr = "";
	private closed = false;
	private stopping = false;
	private killTimer: NodeJS.Timeout | undefined;
	private signal: AbortSignal | undefined;
	private workerOwner: AbortSignal | undefined;
	private admitted: PendingToolCall[] = [];
	private pendingError: string | undefined;
	private contextWindow: number | undefined;

	constructor(
		private readonly child: ChildProcessWithoutNullStreams,
		private readonly bridge: AntigravityToolBridge | undefined,
		private readonly workspace: TurnWorkspace,
		private turn: AntigravityTurn,
		private readonly declaredTools: ReadonlySet<string>,
		readonly owner: symbol,
		readonly sessionId: string | undefined,
		private readonly configuration: unknown,
		private conversation: unknown[],
	) {
		this.client = new AcpClient(child, {
			onUpdate: (event) => this.handleUpdate(event),
			onPermission: (request) => this.handlePermission(request),
			onProtocolError: (message) => this.fail(message),
		});
	}

	start(opts: {
		modelId: string;
		effort: string | undefined;
		systemPrompt: string;
		promptBlocks: AcpPromptBlock[];
		signal: AbortSignal | undefined;
	}): void {
		this.child.once("close", (code: number | null) => this.handleClose(`antigravity CLI exited with code ${code}`));
		this.child.once("error", (error) => {
			console.error("antigravity CLI process failed:", error);
			this.turn.fail(START_FAILED_MESSAGE, "error");
			this.handleClose(START_FAILED_MESSAGE);
		});
		this.child.stderr.setEncoding("utf8");
		this.child.stderr.on("data", (chunk: string) => { this.stderr = (this.stderr + chunk).slice(-65_536); });
		this.child.stdin.on("error", (error) => console.error("antigravity CLI stdin closed early:", error));
		this.setSignal(opts.signal);
		if (this.stopping) return;

		void this.runSession(opts);
	}

	private async runSession(opts: {
		modelId: string;
		effort: string | undefined;
		systemPrompt: string;
		promptBlocks: AcpPromptBlock[];
	}): Promise<void> {
		try {
			await this.client.initialize();
			if (this.stopping) return;

			const session = await this.client.newSession({
				cwd: this.workspace.cwd,
				mcpServers: this.bridge ? [this.bridge.mcpServer] : [],
				systemPrompt: opts.systemPrompt || undefined,
			});
			if (this.stopping) return;
			this.acpSessionId = session.sessionId;

			let configOptions = session.configOptions;
			const modelOption = configOptions?.find((c) => c.id === "model");
			if (modelOption && modelOption.currentValue !== opts.modelId) {
				const updated = await this.client.setConfigOption(session.sessionId, "model", opts.modelId);
				if (this.stopping) return;
				configOptions = extractConfigOptions(updated) ?? configOptions;
			}

			if (opts.effort) {
				const thoughtOption = configOptions?.find((c) => c.id === "thought_level");
				const supported = !thoughtOption?.options || thoughtOption.options.some((o) => o.value === opts.effort);
				if (thoughtOption && supported && thoughtOption.currentValue !== opts.effort) {
					await this.client.setConfigOption(session.sessionId, "thought_level", opts.effort);
					if (this.stopping) return;
				}
			}

			const promptResult = await this.client.prompt(session.sessionId, opts.promptBlocks);
			if (this.stopping) return;

			// If the turn was already parked awaiting learner/tool results and ACP moved on
			// (e.g., an internal MCP timeout), retire quietly so the next turn replays cleanly.
			if (this.turn.finished) {
				this.kill();
				return;
			}
			this.turn.complete(promptResult);
			this.kill();
		} catch (error: unknown) {
			if (this.stopping) return;
			if (this.turn.finished) {
				this.kill();
				return;
			}
			this.fail(classifyRpcError(error));
		}
	}

	private handleUpdate(event: AcpUpdateEvent): void {
		if (this.stopping) return;
		if (event.type === "usageUpdate" && typeof event.size === "number" && Number.isSafeInteger(event.size) && event.size > 0) {
			this.contextWindow = event.size;
		}
		if (this.turn.finished) return;
		this.turn.handleUpdate(event);
	}

	private handlePermission(request: AcpPermissionRequest): "allow" | "deny" {
		if (this.stopping || !this.bridge || this.turn.finished) return "deny";
		const parsed = parseHarnessToolPermission(request.toolCall);
		if (!parsed || !this.declaredTools.has(parsed.toolName)) return "deny";
		this.bridge.authorizeCall({
			id: parsed.toolCallId,
			name: parsed.toolName,
			arguments: parsed.arguments,
		});
		return "allow";
	}

	flushAdmissions(): void {
		if (this.stopping || this.turn.finished || !this.bridge) return;
		const pending = this.bridge.getPendingToolCalls();
		if (pending.length === 0) return;

		const calls: ToolCall[] = pending.map((call) => ({
			type: "toolCall",
			id: call.id,
			name: call.name,
			arguments: call.arguments,
		}));
		this.admitted = pending;
		this.toolCallIds = pending.map((call) => call.id);
		this.turn.setContextWindow(this.contextWindow);
		this.turn.admit(calls);
		this.conversation.push(...structuredClone(conversationForReuse([this.turn.getMessage()])));

		if (this.sessionId) {
			addLiveProcess(this);
			const parkedTurn = this.turn;
			const request = this.signal;
			offerWorkerContinuation(request, {
				message: parkedTurn.getMessage(),
				handoff: (owner) => {
					if (this.turn !== parkedTurn || this.signal !== request || (!this.pendingError && (this.stopping || this.closed))) return;
					this.workerOwner = owner;
					this.setSignal(owner);
					return () => { if (this.turn === parkedTurn && this.workerOwner === owner) this.kill(); };
				},
			});
		} else {
			this.kill();
		}
	}

	canContinue(owner: symbol, sessionId: string | undefined, configuration: unknown, messages: Message[], results: ToolResultMessage[]): boolean {
		const conversation = conversationForReuse(messages);
		return !this.stopping && owner === this.owner && !!sessionId && sessionId === this.sessionId
			&& isDeepStrictEqual(configuration, this.configuration)
			&& isDeepStrictEqual(conversation.slice(0, this.conversation.length), this.conversation)
			&& conversation.length === this.conversation.length + this.admitted.length
			&& results.length === this.admitted.length
			&& new Set(results.map((result) => result.toolCallId)).size === results.length
			&& this.admitted.every((call) => results.some((result) => result.toolCallId === call.id && result.toolName === call.name));
	}

	continueTurn(turn: AntigravityTurn, messages: Message[], results: ToolResultMessage[], signal: AbortSignal | undefined): void {
		removeLiveProcess(this);
		const admitted = this.admitted;
		this.admitted = [];
		this.conversation = structuredClone(conversationForReuse(messages));
		this.turn = turn;
		this.turn.setContextWindow(this.contextWindow);
		this.workerOwner = undefined;
		this.setSignal(signal);
		if (this.stopping || !this.bridge) return;
		for (const call of admitted) {
			const result = results.find((candidate) => candidate.toolCallId === call.id)!;
			this.bridge.resolveToolCall(call, result);
		}
		this.flushAdmissions();
	}

	consumeFailure(owner: symbol, turn: AntigravityTurn): boolean {
		if (owner !== this.owner || !this.pendingError) return false;
		const message = this.pendingError;
		this.pendingError = undefined;
		this.kill();
		turn.fail(message, "error");
		return true;
	}

	cancelCall(call: PendingToolCall): void {
		this.bridge?.cancelAuthorized(call.id);
	}

	fail(message: string): void {
		if (this.stopping || this.closed) return;
		if (this.sessionId && this.turn.finished && this.toolCallIds.length > 0) this.pendingError = message;
		this.turn.fail(message, "error");
		if (this.pendingError) {
			this.stopChild();
			addLiveProcess(this);
		} else {
			this.kill();
		}
	}

	kill(): void {
		this.pendingError = undefined;
		this.workerOwner = undefined;
		this.setSignal(undefined);
		this.stopChild();
	}

	private stopChild(): void {
		removeLiveProcess(this);
		if (this.stopping || this.closed) return;
		this.stopping = true;
		if (this.acpSessionId) {
			this.client.cancel(this.acpSessionId);
		}
		this.client.close("antigravity CLI stopped");
		this.child.kill();
		this.killTimer = setTimeout(() => this.child.kill("SIGKILL"), 1_000);
		this.killTimer.unref();
	}

	private readonly abort = () => {
		this.turn.fail(ABORT_MESSAGE, "aborted");
		this.kill();
	};

	private setSignal(signal: AbortSignal | undefined): void {
		this.signal?.removeEventListener("abort", this.abort);
		this.signal = signal;
		signal?.addEventListener("abort", this.abort, { once: true });
		if (signal?.aborted) this.abort();
	}

	private handleClose(message: string): void {
		if (this.closed) return;
		this.closed = true;
		clearTimeout(this.killTimer);
		this.client.close(message);
		removeLiveProcess(this);
		if (this.pendingError) addLiveProcess(this);
		if (!this.pendingError || !this.workerOwner) this.setSignal(undefined);
		if (this.stderr.trim()) console.error("antigravity CLI stderr:", this.stderr.trim());
		if (!this.turn.finished) this.turn.fail(message, "error");
		removeTurnResources(this.bridge, this.workspace).catch((error: unknown) => {
			console.error("antigravity CLI cleanup failed:", error);
		});
	}
}

function continueLiveProcess(
	turn: AntigravityTurn,
	owner: symbol,
	sessionId: string | undefined,
	configuration: unknown,
	messages: Message[],
	signal: AbortSignal | undefined,
): boolean {
	const assistantIndex = messages.findLastIndex((message) => message.role === "assistant");
	const assistant = messages[assistantIndex];
	if (assistant?.role !== "assistant") return false;
	const ids = assistant.content.flatMap((block) => block.type === "toolCall" ? [block.id] : []);
	const process = getLiveProcess(ids, owner, sessionId);
	if (!(process instanceof AntigravityProcess)) return false;
	if (process.consumeFailure(owner, turn)) return true;
	const trailing = messages.slice(assistantIndex + 1);
	const results = trailing.filter((message) => message.role === "toolResult");
	if (trailing.length !== results.length || !process.canContinue(owner, sessionId, configuration, messages, results)) {
		process.kill();
		return false;
	}
	process.continueTurn(turn, messages, results, signal);
	return true;
}

async function startProcess(
	runAntigravity: RunAntigravity,
	turn: AntigravityTurn,
	model: Model<Api>,
	context: TranscriptContext,
	options: SimpleStreamOptions | undefined,
	owner: symbol,
	configuration: unknown,
	env: NodeJS.ProcessEnv,
): Promise<void> {
	if (options?.signal?.aborted) { turn.fail(ABORT_MESSAGE, "aborted"); return; }
	const input = toAntigravityInput(context.messages);
	const declaredTools = new Set(input.tools.map((tool) => tool.name));
	let cliProcess: AntigravityProcess | undefined;

	const bridge = input.tools.length > 0
		? await createAntigravityToolBridge(input.tools, {
			onCall: () => cliProcess?.flushAdmissions(),
			onError: (error) => cliProcess?.fail(error.message),
			onCancel: (call) => cliProcess?.cancelCall(call),
		})
		: undefined;

	let workspace: TurnWorkspace;
	try {
		workspace = await createTurnWorkspace();
	} catch (error) {
		await bridge?.close();
		throw error;
	}

	if (options?.signal?.aborted) {
		turn.fail(ABORT_MESSAGE, "aborted");
		await removeTurnResources(bridge, workspace);
		return;
	}

	let child: ChildProcessWithoutNullStreams | null;
	try {
		child = await runAntigravity(toAntigravityArgs(), { cwd: workspace.cwd, env, signal: options?.signal });
	} catch (error) {
		await removeTurnResources(bridge, workspace);
		throw error;
	}

	if (!child) {
		turn.fail(CLI_NOT_FOUND_MESSAGE, "error");
		await removeTurnResources(bridge, workspace);
		return;
	}

	cliProcess = new AntigravityProcess(
		child,
		bridge,
		workspace,
		turn,
		declaredTools,
		owner,
		options?.sessionId,
		configuration,
		structuredClone(conversationForReuse(context.messages)),
	);
	cliProcess.start({
		modelId: model.id,
		effort: toAntigravityEffort(options?.reasoning),
		systemPrompt: input.systemPrompt,
		promptBlocks: input.promptBlocks,
		signal: options?.signal,
	});
}

export function createAntigravityStreamFunction(runAntigravity: RunAntigravity): StreamFunction<Api, SimpleStreamOptions> {
	const owner = Symbol("antigravity stream owner");
	return (model, context, options) => {
		const stream = createAssistantMessageEventStream();
		const turn = new AntigravityTurn(stream, model);

		const env = externalCliEnv();
		const effort = toAntigravityEffort(options?.reasoning);
		const configuration = { request: configurationForReuse(model, context, effort), env };
		if (continueLiveProcess(turn, owner, options?.sessionId, configuration, context.messages, options?.signal)) return stream;

		startProcess(runAntigravity, turn, model, context, options, owner, configuration, env).catch((error: unknown) => {
			console.error("antigravity CLI turn failed:", error);
			turn.fail(
				options?.signal?.aborted ? ABORT_MESSAGE : error instanceof AntigravityLaunchError ? error.message : START_FAILED_MESSAGE,
				options?.signal?.aborted ? "aborted" : "error",
			);
		});

		return stream;
	};
}

export const streamAntigravity = createAntigravityStreamFunction(createAntigravityLauncher());
