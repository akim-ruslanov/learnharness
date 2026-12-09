import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import test, { after, type TestContext } from "node:test";

const testData = mkdtempSync(join(tmpdir(), "lh-agy-opt-in-data-"));
process.env.LH_DATA_DIR = testData;
after(() => rmSync(testData, { recursive: true, force: true }));

const { SETTINGS_FILE } = await import("../config.ts");
const { PUT } = await import("../app/api/settings/[section]/route.ts");
const { sanitizeUserSettings, providerKeyMissing, isProviderKeyRefusal } = await import("../src/core/settings.ts");
const { cliContextWindowOf } = await import("../src/core/native-messages.ts");
const { parseAntigravitySettingsBody } = await import("../src/server/settings-body.ts");
const { antigravityAvailable, antigravityEnabled } = await import("../src/server/antigravity-config.ts");
const { antigravityInstallationResponse } = await import("../src/server/antigravity.ts");
const { catalogContextLimits, modelCatalog, validateModelsSettings } = await import("../src/server/model-catalog.ts");
const { providerKeyPresent } = await import("../src/server/keys.ts");
const { callCost } = await import("../src/server/pricing.ts");
const { sideContextWindow } = await import("../src/server/side-context-budget.ts");
const { readSettings, writeSettings } = await import("../src/store/settings.ts");
const { chatStore } = await import("../src/store/chats.ts");
const { jobStore } = await import("../src/store/jobs.ts");
const { createJobRunner } = await import("../src/agent/subagents/runner.ts");
const { parseAgyModelsOutput, resetAntigravityModels, setAntigravityModels } = await import("../src/agent/antigravity/models.ts");
const { needsSendToUser } = await import("../src/agent/tools/send-to-user.ts");
const { ANTIGRAVITY_API, ANTIGRAVITY_MINIMUM_VERSION, ANTIGRAVITY_PROVIDER } = await import("../src/agent/antigravity/constants.ts");

function setup(t: TestContext) {
	const previous = readSettings();
	const prevPath = process.env.PATH;
	const dir = mkdtempSync(join(tmpdir(), "agy-opt-in-"));
	writeFileSync(join(dir, process.platform === "win32" ? "agy.exe" : "agy"), "", { mode: 0o755 });
	process.env.PATH = `${dir}${delimiter}${prevPath ?? ""}`;
	setAntigravityModels(parseAgyModelsOutput(
		"gemini-4-neon-high\tGemini 4 Neon (High)\ngemini-4-neon-low\tGemini 4 Neon (Low)\nclaude-opus-5-5-high\tClaude Opus 5.5 (High)\n",
	));
	t.after(() => {
		resetAntigravityModels();
		if (previous) writeSettings(previous); else rmSync(SETTINGS_FILE, { force: true });
		if (prevPath === undefined) delete process.env.PATH; else process.env.PATH = prevPath;
		rmSync(dir, { recursive: true, force: true });
	});
	writeSettings({ version: 1 });
}

async function save(body: unknown) {
	return PUT(
		new Request("http://test/api/settings/antigravity", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
		{ params: Promise.resolve({ section: "antigravity" }) },
	);
}

test("opt-in parses strictly and malformed stored values never enable antigravity", () => {
	assert.deepEqual(parseAntigravitySettingsBody({}), { ok: true, settings: {} });
	assert.deepEqual(parseAntigravitySettingsBody({ enabled: true }), { ok: true, settings: { enabled: true } });
	assert.deepEqual(parseAntigravitySettingsBody({ enabled: false }), { ok: true, settings: { enabled: false } });
	for (const raw of [true, null, [], "on", { enabled: "true" }, { enabled: 1 }]) {
		assert.equal(parseAntigravitySettingsBody(raw).ok, false);
		assert.notEqual(sanitizeUserSettings({ version: 1, antigravity: raw })?.antigravity?.enabled, true);
	}
	assert.equal(sanitizeUserSettings({ version: 1 })?.antigravity, undefined);
});

test("default off even with installed binary; toggle federates catalog models as CLI-billed & unpriced", async (t) => {
	setup(t);
	const models = {
		strong: { model: { provider: ANTIGRAVITY_PROVIDER, id: "gemini-4-neon" } },
		cheap: { model: { provider: ANTIGRAVITY_PROVIDER, id: "claude-opus-5-5" } },
	};
	writeSettings({ version: 1, models });
	assert.equal(antigravityEnabled(), false);
	assert.equal(antigravityAvailable(), false);
	assert.equal(providerKeyPresent(ANTIGRAVITY_PROVIDER), false);
	assert(!modelCatalog().models.some((m) => m.provider === ANTIGRAVITY_PROVIDER));

	assert.equal((await save({ enabled: true })).status, 200);
	assert.equal(antigravityEnabled(), true);
	assert.equal(antigravityAvailable(), true);
	assert.equal(providerKeyPresent(ANTIGRAVITY_PROVIDER), true);

	const agyModels = modelCatalog().models.filter((m) => m.provider === ANTIGRAVITY_PROVIDER);
	assert.equal(agyModels.length, 2);
	for (const m of agyModels) {
		assert.equal(m.cost, null);
		assert.equal(m.contextWindow, null);
		assert.equal(m.maxTokens, null);
	}
	assert.equal(catalogContextLimits().has(`${ANTIGRAVITY_PROVIDER}:gemini-4-neon`), false);
	assert.equal(callCost({ inputTokens: 1000, outputTokens: 500 }, `${ANTIGRAVITY_PROVIDER}:gemini-4-neon`), null);

	// Disabling preserves saved model pins
	assert.equal((await save({ enabled: false })).status, 200);
	assert.equal(antigravityAvailable(), false);
	assert.deepEqual(readSettings()?.models, models);
	assert.equal(validateModelsSettings(models, models).ok, true);
});

test("status HTTP endpoint enforces same-origin, intent header, and opt-in", async () => {
	const status = { state: "meets-minimum" as const, version: "1.5.27", minimumVersion: ANTIGRAVITY_MINIMUM_VERSION };
	const req = (headers: Record<string, string> = {}) =>
		new Request("http://localhost:3000/api/antigravity", { headers: { "x-learnharness-antigravity": "1", ...headers } });

	let probes = 0;
	const disabledRes = await antigravityInstallationResponse(req(), async () => { probes++; return status; }, () => false);
	assert.equal(disabledRes.status, 403);
	assert.equal(probes, 0);

	const crossSiteRes = await antigravityInstallationResponse(req({ origin: "https://attacker.invalid" }), async () => { probes++; return status; }, () => true);
	assert.equal(crossSiteRes.status, 403);
	assert.equal(probes, 0);

	const noHeaderRes = await antigravityInstallationResponse(new Request("http://localhost:3000/api/antigravity"), async () => { probes++; return status; }, () => true);
	assert.equal(noHeaderRes.status, 403);
	assert.equal(probes, 0);

	const okRes = await antigravityInstallationResponse(req({ origin: "http://localhost:3000", "sec-fetch-site": "same-origin" }), async () => { probes++; return status; }, () => true);
	assert.equal(okRes.status, 200);
	assert.equal(probes, 1);
	assert.deepEqual(await okRes.json(), status);
});

test("cliContextWindowOf, sideContextWindow, needsSendToUser, and disabled job refusal work for antigravity", async (t) => {
	setup(t);

	// Claude models via antigravity still get send_to_user; Gemini models do not
	assert.equal(needsSendToUser({ provider: ANTIGRAVITY_PROVIDER, id: "claude-opus-5-5" }), true);
	assert.equal(needsSendToUser({ provider: ANTIGRAVITY_PROVIDER, id: "gemini-4-neon" }), false);

	const messages = [{
		id: "m1",
		role: "assistant" as const,
		content: [{ type: "text" as const, text: "hello" }],
		api: ANTIGRAVITY_API,
		provider: ANTIGRAVITY_PROVIDER,
		model: "gemini-4-neon",
		usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
		stopReason: "stop" as const,
		timestamp: Date.now(),
		cliContextWindow: 1_048_576,
	}];
	assert.deepEqual(cliContextWindowOf(messages), { model: `${ANTIGRAVITY_PROVIDER}:gemini-4-neon`, tokens: 1_048_576 });
	assert.equal(sideContextWindow(messages, { provider: ANTIGRAVITY_PROVIDER, id: "gemini-4-neon" }, undefined, false), 1_048_576);

	// Provider refusal message matches isProviderKeyRefusal
	const refusal = providerKeyMissing(ANTIGRAVITY_PROVIDER, ["strong"]);
	assert.equal(isProviderKeyRefusal(refusal.error), true);
	assert.match(refusal.error, /Antigravity CLI is unavailable/);

	// Background job refused while opt-in is off
	const chat = chatStore.createChat("Antigravity opt-in job fixture");
	t.after(() => { jobStore.deleteJobsForChat(chat.id); chatStore.deleteChat(chat.id); });
	const job = jobStore.createJob({ kind: "research", chatId: chat.id, toolCallId: "agy-off-job" });
	let calls = 0;
	const runner = createJobRunner({
		chatStore,
		jobStore,
		deliver: async () => {},
		engineFor: () => ({
			model: parseAgyModelsOutput("gemini-4-neon-high\tGemini 4 Neon (High)")[0]!,
			streamFn: () => { calls++; assert.fail("must not run a disabled antigravity CLI model"); },
		}),
		providerKeyMissing: (provider, tier) => providerKeyPresent(provider) ? null : providerKeyMissing(provider, [tier]),
	});
	await runner.runJob(job.id, { question: "Synthetic fixture only" });
	assert.equal(calls, 0);
	const refused = jobStore.getJob(job.id)!;
	assert.equal(refused.status, "error");
	assert.match(JSON.stringify(refused.result), /Antigravity CLI is unavailable/);
});
