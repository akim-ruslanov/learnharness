import { execFile } from "node:child_process";
import { tmpdir } from "node:os";
import { externalCliEnv } from "../../core/auth-env.ts";
import { ANTIGRAVITY_MINIMUM_VERSION, type AntigravityStatus } from "../../core/contracts/antigravity.ts";
import { getAgyBinaryCandidates } from "./binary.ts";

export type ReadAgyVersion = (binary: string) => Promise<string>;

/** No shell, auth-status command, model call, or credential-file inspection. */
export const readAgyVersion: ReadAgyVersion = (binary) => new Promise((resolve, reject) => {
	execFile(binary, ["--version"], {
		cwd: tmpdir(), env: externalCliEnv(), windowsHide: true,
		timeout: 5_000, killSignal: "SIGKILL", maxBuffer: 4_096,
	}, (error, stdout) => error ? reject(error) : resolve(stdout));
});

export type FindAgyBinaries = () => string | Iterable<string> | null;

export interface AntigravityInstallationResolution {
	binary: string | null;
	status: AntigravityStatus;
}

const minimumVersion = ANTIGRAVITY_MINIMUM_VERSION;
const minimumParts = minimumVersion.split(".").map(Number);

function compareVersionParts(left: number[], right: number[]): number {
	const differing = left.findIndex((part, index) => part !== right[index]);
	return differing === -1 ? 0 : left[differing]! - right[differing]!;
}

export async function resolveAntigravityInstallation(
	findBinaries: FindAgyBinaries = getAgyBinaryCandidates,
	readVersion: ReadAgyVersion = readAgyVersion,
	signal?: AbortSignal,
): Promise<AntigravityInstallationResolution> {
	const found = findBinaries();
	const candidates = typeof found === "string" ? [found] : found ?? [];
	const seen = new Set<string>();

	let bestOutdated: { binary: string; status: AntigravityStatus; parts: number[] } | undefined;
	for (const binary of signal?.aborted ? [] : candidates) {
		if (signal?.aborted) break;
		if (!binary || seen.has(binary)) continue;
		seen.add(binary);
		let output: string;
		try {
			output = await readVersion(binary);
		} catch {
			if (signal?.aborted) break;
			continue;
		}
		if (signal?.aborted) break;

		const match = /^(?:agy\s+)?v?(\d+)\.(\d+)\.(\d+)(?:\.\d+)?(?:\s*\([^)]+\))?$/i.exec(output.trim());
		if (!match) continue;
		const parts = match.slice(1).map(Number);
		if (!parts.every(Number.isSafeInteger)) continue;

		const version = parts.join(".");
		if (compareVersionParts(parts, minimumParts) >= 0) {
			return { binary, status: { state: "meets-minimum", version, minimumVersion } };
		}
		if (!bestOutdated || compareVersionParts(parts, bestOutdated.parts) > 0) {
			bestOutdated = { binary, status: { state: "update-required", version, minimumVersion }, parts };
		}
	}

	if (bestOutdated) return { binary: bestOutdated.binary, status: bestOutdated.status };
	const state = seen.size || signal?.aborted ? "version-unchecked" : "not-found";
	return { binary: null, status: { state, version: null, minimumVersion } };
}

export async function inspectAntigravityInstallation(
	findBinary: FindAgyBinaries = getAgyBinaryCandidates,
	readVersion: ReadAgyVersion = readAgyVersion,
): Promise<AntigravityStatus> {
	return (await resolveAntigravityInstallation(findBinary, readVersion)).status;
}
