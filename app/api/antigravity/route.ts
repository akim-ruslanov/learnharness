import { antigravityInstallationResponse } from "@/src/server";

/** Installation/version check + model discovery refresh; same-origin guarded. */
export async function GET(request: Request) {
	return antigravityInstallationResponse(request);
}
