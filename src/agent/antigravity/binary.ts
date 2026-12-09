import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

export type BinaryLookup = {
	env: Record<string, string | undefined>;
	platform: NodeJS.Platform;
	homeDir: string;
	cwd?: string;
	isExecutable: (path: string) => boolean;
};

type SearchSpec = {
	paths: path.PlatformPath;
	names: string[];
	knownDirs: string[];
};

function windowsInstallRoot(root: string | undefined, fallback: string): string {
	return root && path.win32.isAbsolute(root) && path.win32.parse(root).root.length > 1 ? root : fallback;
}

function getWindowsSearchSpec(env: BinaryLookup["env"], homeDir: string): SearchSpec {
	const paths = path.win32;
	const localAppData = windowsInstallRoot(env.LOCALAPPDATA, paths.join(homeDir, "AppData", "Local"));
	const scoop = windowsInstallRoot(env.SCOOP, paths.join(homeDir, "scoop"));
	const appData = env.APPDATA ?? paths.join(homeDir, "AppData", "Roaming");
	const npmPrefix = env.npm_config_prefix ?? paths.join(appData, "npm");

	return {
		paths,
		names: ["agy.exe"],
		knownDirs: [
			paths.join(homeDir, ".local", "bin"),
			paths.join(localAppData, "Microsoft", "WinGet", "Links"),
			paths.join(localAppData, "Programs", "Antigravity", "bin"),
			paths.join(scoop, "shims"),
			npmPrefix,
		],
	};
}

function getPosixSearchSpec(env: BinaryLookup["env"], homeDir: string): SearchSpec {
	const paths = path.posix;
	const npmBin = env.npm_config_prefix
		? paths.join(env.npm_config_prefix, "bin")
		: paths.join(homeDir, ".npm-global", "bin");

	return {
		paths,
		names: ["agy"],
		knownDirs: [
			paths.join(homeDir, ".local", "bin"),
			paths.join(homeDir, ".antigravity", "bin"),
			npmBin,
			"/opt/homebrew/bin",
			"/usr/local/bin",
			...(env.USER ? [paths.join("/etc/profiles/per-user", env.USER, "bin")] : []),
			paths.join(homeDir, ".nix-profile", "bin"),
			"/run/current-system/sw/bin",
		],
	};
}

function* iterateAgyBinaries({ env, platform, homeDir, cwd = process.cwd(), isExecutable }: BinaryLookup): IterableIterator<string> {
	const { paths, names, knownDirs } = platform === "win32"
		? getWindowsSearchSpec(env, homeDir)
		: getPosixSearchSpec(env, homeDir);

	const searchPath = env.PATH ?? (platform === "win32" ? env.Path : undefined) ?? "";
	const pathDirs = searchPath.split(paths.delimiter).filter(Boolean);
	const seen = new Set<string>();

	for (const name of names) {
		for (const dir of [...pathDirs, ...knownDirs]) {
			const candidate = paths.resolve(cwd, dir, name);
			const key = platform === "win32" ? candidate.toLowerCase() : candidate;
			if (seen.has(key) || !isExecutable(candidate)) continue;
			seen.add(key);
			yield candidate;
		}
	}
}

export function resolveAgyBinaries(lookup: BinaryLookup): string[] {
	return [...iterateAgyBinaries(lookup)];
}

export function resolveAgyBinary(lookup: BinaryLookup): string | null {
	for (const candidate of iterateAgyBinaries(lookup)) return candidate;
	return null;
}

function isExecutableFile(filePath: string): boolean {
	try {
		fs.accessSync(filePath, fs.constants.X_OK);
		return fs.statSync(filePath).isFile();
	} catch {
		return false;
	}
}

function getAgyLookup(): BinaryLookup {
	return {
		env: process.env,
		platform: process.platform,
		homeDir: os.homedir(),
		isExecutable: isExecutableFile,
	};
}

export function getAgyBinaryCandidates(): IterableIterator<string> {
	return iterateAgyBinaries(getAgyLookup());
}

export function getAgyBinary(): string | null {
	return resolveAgyBinary(getAgyLookup());
}
