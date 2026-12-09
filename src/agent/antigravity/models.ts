import { execFile } from "node:child_process";
import { tmpdir } from "node:os";
import type { Api, Model } from "@earendil-works/pi-ai";
import { externalCliEnv } from "../../core/auth-env.ts";
import { ANTIGRAVITY_API, ANTIGRAVITY_PROVIDER } from "./constants.ts";
import { resolveAntigravityInstallation, type FindAgyBinaries, type ReadAgyVersion } from "./installation.ts";

export type ReadAgyModelsOutput = (binary: string) => Promise<string>;

/** Query `agy models` directly (no shell) using the user's native CLI auth. */
export const readAgyModelsOutput: ReadAgyModelsOutput = (binary) => new Promise((resolve, reject) => {
	execFile(binary, ["models"], {
		cwd: tmpdir(), env: externalCliEnv(), windowsHide: true,
		timeout: 15_000, killSignal: "SIGKILL", maxBuffer: 256 * 1024,
	}, (error, stdout) => error ? reject(error) : resolve(stdout));
});

const EFFORT_SUFFIX = /-(low|medium|high|xhigh|max)$/i;
const DISPLAY_EFFORT_SUFFIX = /\s*\((?:low|medium|high|xhigh|extra|max)\)\s*$/i;

type EffortKey = "low" | "medium" | "high" | "xhigh" | "max";

const SHARED_MODEL_FIELDS = {
	api: ANTIGRAVITY_API,
	provider: ANTIGRAVITY_PROVIDER,
	baseUrl: "",
	input: ["text", "image"],
	// Pi-required placeholders, not prices: the CLI's own auth/routing
	// determines charges. Server pricing and the client catalog report unpriced.
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 1_000_000,
	maxTokens: 128_000,
} satisfies Omit<Model<Api>, "id" | "name" | "reasoning" | "thinkingLevelMap">;

function buildThinkingLevelMap(efforts: ReadonlySet<EffortKey>): Model<Api>["thinkingLevelMap"] {
	return {
		off: null,
		minimal: null,
		low: efforts.has("low") ? "low" : null,
		medium: efforts.has("medium") ? "medium" : null,
		high: efforts.has("high") ? "high" : null,
		xhigh: efforts.has("xhigh") ? "xhigh" : null,
		max: efforts.has("max") ? "max" : null,
	};
}

/**
 * Parse `agy models` stdout (`<id>\t<Display Name>` per line) and group effort
 * variants (`gemini-4-neon-low/medium/high/xhigh`) into base models with their
 * exact supported `thinkingLevelMap`.
 */
export function parseAgyModelsOutput(output: string): Model<Api>[] {
	const groups = new Map<string, { name: string; efforts: Set<EffortKey> }>();

	for (const rawLine of output.split(/\r?\n/)) {
		const line = rawLine.trim();
		if (!line) continue;
		const tabIndex = line.indexOf("\t");
		const rawId = (tabIndex >= 0 ? line.slice(0, tabIndex) : line.split(/\s+/)[0] ?? "").trim();
		const rawName = (tabIndex >= 0 ? line.slice(tabIndex + 1) : rawId).trim() || rawId;
		if (!rawId) continue;

		const suffix = EFFORT_SUFFIX.exec(rawId);
		if (suffix) {
			const effort = suffix[1]!.toLowerCase() as EffortKey;
			const baseId = rawId.slice(0, suffix.index);
			if (!baseId) continue;
			const cleanName = rawName.replace(DISPLAY_EFFORT_SUFFIX, "").trim() || baseId;
			const existing = groups.get(baseId);
			if (existing) {
				existing.efforts.add(effort);
			} else {
				groups.set(baseId, { name: cleanName, efforts: new Set([effort]) });
			}
		} else {
			if (!groups.has(rawId)) {
				groups.set(rawId, { name: rawName, efforts: new Set() });
			}
		}
	}

	const models: Model<Api>[] = [];
	for (const [id, entry] of groups) {
		const hasEfforts = entry.efforts.size > 0;
		models.push({
			...SHARED_MODEL_FIELDS,
			id,
			name: entry.name,
			reasoning: hasEfforts,
			...(hasEfforts ? { thinkingLevelMap: buildThinkingLevelMap(entry.efforts) } : {}),
		});
	}
	return models;
}

/** Cold-start placeholder for an already-saved model spec before `agy models`
 *  has been polled in this process. Never surfaced in the picker catalog. */
export function createAntigravityFallbackModel(id: string): Model<Api> {
	return {
		...SHARED_MODEL_FIELDS,
		id,
		name: id,
		reasoning: true,
		thinkingLevelMap: { off: null, minimal: null, low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: "max" },
	};
}

const MODELS_STORE_KEY = Symbol.for("lh.antigravity-models");

interface AntigravityModelsStore {
	models: Model<Api>[];
	loaded: boolean;
	inflight?: Promise<Model<Api>[]>;
}

function getStore(): AntigravityModelsStore {
	const g = globalThis as typeof globalThis & { [MODELS_STORE_KEY]?: AntigravityModelsStore };
	return (g[MODELS_STORE_KEY] ??= { models: [], loaded: false });
}

export function getAntigravityModels(): readonly Model<Api>[] {
	return getStore().models;
}

export function isAntigravityCatalogLoaded(): boolean {
	return getStore().loaded;
}

export function setAntigravityModels(models: readonly Model<Api>[], loaded = true): void {
	const store = getStore();
	store.models = [...models];
	store.loaded = loaded;
}

export function resetAntigravityModels(): void {
	const store = getStore();
	store.models = [];
	store.loaded = false;
	store.inflight = undefined;
}

export function antigravityModel(id: string, { allowFallback = false } = {}): Model<Api> | undefined {
	const found = getStore().models.find((m) => m.id === id);
	if (found) return found;
	return allowFallback ? createAntigravityFallbackModel(id) : undefined;
}

/**
 * Refresh the discovered `agy` model catalog. Coalesces concurrent refreshes;
 * `force: false` skips re-querying if models have already been discovered in
 * this server process.
 */
export async function refreshAntigravityModels(opts: {
	force?: boolean;
	findBinaries?: FindAgyBinaries;
	readVersion?: ReadAgyVersion;
	readModels?: ReadAgyModelsOutput;
} = {}): Promise<readonly Model<Api>[]> {
	const store = getStore();
	if (!opts.force && store.loaded && store.models.length > 0) return store.models;
	if (store.inflight) return store.inflight;

	let run: Promise<Model<Api>[]> | undefined;
	run = (async () => {
		try {
			const { binary, status } = await resolveAntigravityInstallation(opts.findBinaries, opts.readVersion);
			if (status.state !== "meets-minimum" || !binary) {
				store.models = [];
				store.loaded = false;
				return store.models;
			}
			const output = await (opts.readModels ?? readAgyModelsOutput)(binary);
			const parsed = parseAgyModelsOutput(output);
			if (parsed.length > 0) {
				store.models = parsed;
				store.loaded = true;
			}
			return store.models;
		} catch (error) {
			console.error("antigravity model discovery failed:", error);
			return store.models;
		} finally {
			if (store.inflight === run) store.inflight = undefined;
		}
	})();

	store.inflight = run;
	return run;
}
