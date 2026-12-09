import { spawn } from "node:child_process";
import { getAgyBinaryCandidates } from "./binary.ts";
import { readAgyVersion, resolveAntigravityInstallation, type FindAgyBinaries, type ReadAgyVersion } from "./installation.ts";
import type { RunAntigravity } from "./stream.ts";

export class AntigravityLaunchError extends Error {}

/** Injectable seams keep all verification offline; production uses the installed CLI. */
export function createAntigravityLauncher({
	findBinary = getAgyBinaryCandidates,
	readVersion = readAgyVersion,
	spawnProcess = spawn,
}: {
	findBinary?: FindAgyBinaries;
	readVersion?: ReadAgyVersion;
	spawnProcess?: typeof spawn;
} = {}): RunAntigravity {
	return async (args, options) => {
		if (options.signal?.aborted) throw new AntigravityLaunchError("Request was aborted");
		const { binary, status } = await resolveAntigravityInstallation(findBinary, readVersion, options.signal);
		if (options.signal?.aborted) throw new AntigravityLaunchError("Request was aborted");
		if (status.state === "not-found") return null;
		if (status.state === "update-required") {
			throw new AntigravityLaunchError(`Antigravity CLI ${status.version} requires an update. LearnHarness requires at least ${status.minimumVersion}; update agy outside LearnHarness.`);
		}
		if (status.state !== "meets-minimum" || !binary) {
			throw new AntigravityLaunchError("Antigravity CLI's version could not be checked. Check your installation outside LearnHarness and try again.");
		}
		return spawnProcess(binary, args, { cwd: options.cwd, env: options.env, stdio: "pipe" });
	};
}
