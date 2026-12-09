import assert from "node:assert/strict";
import { test } from "node:test";
import { getSupportedThinkingLevels } from "@earendil-works/pi-ai";
import { resolveAgyBinaries, resolveAgyBinary } from "../src/agent/antigravity/binary.ts";
import { resolveAntigravityInstallation } from "../src/agent/antigravity/installation.ts";
import {
	antigravityModel,
	getAntigravityModels,
	parseAgyModelsOutput,
	refreshAntigravityModels,
	resetAntigravityModels,
} from "../src/agent/antigravity/models.ts";
import { ANTIGRAVITY_MINIMUM_VERSION, ANTIGRAVITY_PROVIDER } from "../src/core/contracts/antigravity.ts";

test("binary lookup checks PATH before known directories and deduplicates", () => {
	const found = new Set(["/custom/bin/agy", "/home/u/.local/bin/agy", "/usr/local/bin/agy"]);
	const binaries = resolveAgyBinaries({
		env: { PATH: "/custom/bin:/usr/local/bin:/custom/bin" },
		platform: "linux",
		homeDir: "/home/u",
		cwd: "/work",
		isExecutable: (p) => found.has(p),
	});
	assert.deepEqual(binaries, ["/custom/bin/agy", "/usr/local/bin/agy", "/home/u/.local/bin/agy"]);
	assert.equal(
		resolveAgyBinary({
			env: { PATH: "" },
			platform: "win32",
			homeDir: "C:\\Users\\u",
			cwd: "C:\\work",
			isExecutable: (p) => p === "C:\\Users\\u\\.local\\bin\\agy.exe",
		}),
		"C:\\Users\\u\\.local\\bin\\agy.exe",
	);
});

test("version resolution enforces minimum version and falls back to newer candidate", async () => {
	const notFound = await resolveAntigravityInstallation(() => [], async () => "1.5.27");
	assert.equal(notFound.binary, null);
	assert.deepEqual(notFound.status, { state: "not-found", version: null, minimumVersion: ANTIGRAVITY_MINIMUM_VERSION });

	const outdated = await resolveAntigravityInstallation(() => ["/old/agy"], async () => "1.4.0");
	assert.equal(outdated.binary, "/old/agy");
	assert.deepEqual(outdated.status, { state: "update-required", version: "1.4.0", minimumVersion: ANTIGRAVITY_MINIMUM_VERSION });

	const meets = await resolveAntigravityInstallation(
		() => ["/old/agy", "/good/agy"],
		async (bin) => (bin === "/old/agy" ? "1.5.0" : "1.5.27\n"),
	);
	assert.equal(meets.binary, "/good/agy");
	assert.deepEqual(meets.status, { state: "meets-minimum", version: "1.5.27", minimumVersion: ANTIGRAVITY_MINIMUM_VERSION });

	const prefixed = await resolveAntigravityInstallation(() => ["/new/agy"], async () => "agy v1.6.2 (Antigravity)");
	assert.deepEqual(prefixed.status, { state: "meets-minimum", version: "1.6.2", minimumVersion: ANTIGRAVITY_MINIMUM_VERSION });

	const unchecked = await resolveAntigravityInstallation(() => ["/broken/agy"], async () => { throw new Error("boom"); });
	assert.deepEqual(unchecked.status, { state: "version-unchecked", version: null, minimumVersion: ANTIGRAVITY_MINIMUM_VERSION });
});

test("parseAgyModelsOutput groups effort variants into base models with exact supported thinking levels", () => {
	const sample = [
		"gemini-4-neon-high\tGemini 4 Neon (High)",
		"gemini-4-neon-xhigh\tGemini 4 Neon (XHigh)",
		"gemini-4-neon-medium\tGemini 4 Neon (Medium)",
		"gemini-4-neon-low\tGemini 4 Neon (Low)",
		"gemini-4-carbon-medium\tGemini 4 Carbon (Medium)",
		"gemini-pro-orchestrator-neon\tOrchestrator (Neon)",
		"claude-opus-5-5-low\tClaude Opus 5.5 (Low)",
		"claude-opus-5-5-medium\tClaude Opus 5.5 (Medium)",
		"claude-opus-5-5-high\tClaude Opus 5.5 (High)",
	].join("\n");

	const models = parseAgyModelsOutput(sample);
	assert.equal(models.length, 4);

	const neon = models.find((m) => m.id === "gemini-4-neon");
	assert(neon);
	assert.equal(neon.provider, ANTIGRAVITY_PROVIDER);
	assert.equal(neon.name, "Gemini 4 Neon");
	assert.deepEqual(neon.input, ["text", "image"]);
	assert.deepEqual(getSupportedThinkingLevels(neon), ["low", "medium", "high", "xhigh"]);

	const opus = models.find((m) => m.id === "claude-opus-5-5");
	assert(opus);
	assert.equal(opus.name, "Claude Opus 5.5");
	assert.deepEqual(getSupportedThinkingLevels(opus), ["low", "medium", "high"]);

	const orch = models.find((m) => m.id === "gemini-pro-orchestrator-neon");
	assert(orch);
	assert.equal(orch.name, "Orchestrator (Neon)");
	assert.equal(orch.reasoning, false);
	assert.deepEqual(getSupportedThinkingLevels(orch), ["off"]);
});

test("refreshAntigravityModels caches discovered models and supports cold-start fallback lookup", async (t) => {
	resetAntigravityModels();
	t.after(() => resetAntigravityModels());

	assert.equal(getAntigravityModels().length, 0);
	assert.equal(antigravityModel("gemini-4-neon"), undefined);
	assert.equal(antigravityModel("gemini-4-neon", { allowFallback: true })?.id, "gemini-4-neon");

	let reads = 0;
	const discovered = await refreshAntigravityModels({
		findBinaries: () => ["/fake/agy"],
		readVersion: async () => "1.5.27",
		readModels: async () => {
			reads++;
			return "gemini-4-neon-high\tGemini 4 Neon (High)\ngemini-4-neon-low\tGemini 4 Neon (Low)\n";
		},
	});
	assert.equal(reads, 1);
	assert.equal(discovered.length, 1);
	assert.equal(antigravityModel("gemini-4-neon")?.name, "Gemini 4 Neon");

	// Cached without force
	await refreshAntigravityModels({
		findBinaries: () => ["/fake/agy"],
		readVersion: async () => "1.5.27",
		readModels: async () => { reads++; return ""; },
	});
	assert.equal(reads, 1);

	// Re-queries with force
	await refreshAntigravityModels({
		force: true,
		findBinaries: () => ["/fake/agy"],
		readVersion: async () => "1.5.27",
		readModels: async () => {
			reads++;
			return "claude-sonnet-5-5-medium\tClaude Sonnet 5.5 (Medium)\n";
		},
	});
	assert.equal(reads, 2);
	assert.deepEqual(getAntigravityModels().map((m) => m.id), ["claude-sonnet-5-5"]);
});
