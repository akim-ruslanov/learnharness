export const ANTIGRAVITY_PROVIDER = "antigravity";

/** Installation/version only. Never an authentication, quota, or billing verdict. */
export interface AntigravityStatus {
	state: "not-found" | "meets-minimum" | "update-required" | "version-unchecked";
	version: string | null;
	minimumVersion: string;
}

// Minimum verified version supporting `agy acp` with HTTP MCP servers,
// `_meta.antigravity.systemPrompt.append`, and `configOptions`.
export const ANTIGRAVITY_MINIMUM_VERSION = "1.5.27";
