import { createProvider, type Api, type Provider, type SimpleStreamOptions, type StreamFunction } from "@earendil-works/pi-ai";
import { ANTIGRAVITY_PROVIDER } from "./constants.ts";
import { getAntigravityModels } from "./models.ts";

export function createAntigravityProvider(streamSimple: StreamFunction<Api, SimpleStreamOptions>): Provider {
	const base = createProvider({
		id: ANTIGRAVITY_PROVIDER,
		name: "Antigravity CLI",
		auth: { apiKey: { name: "Antigravity CLI", resolve: async () => ({ auth: {}, source: "antigravity CLI" }) } },
		models: [],
		api: { stream: streamSimple, streamSimple },
	});
	// Read dynamically discovered models fresh from the process-wide store.
	return {
		...base,
		getModels: () => [...getAntigravityModels()],
		getAllModels: () => [...getAntigravityModels()],
	};
}
