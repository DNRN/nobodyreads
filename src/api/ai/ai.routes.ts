import { Hono } from "hono";
import type { Database } from "../../db/index.js";
import type { AiProviderConfig } from "../../admin/server/modules/types.js";
import { DEFAULT_TENANT_ID } from "../../shared/types.js";
import { apiError } from "./api-error.js";
import { isAiConfigured } from "./config.js";
import { createThemeProvider } from "./provider.js";

export interface AiApiOptions {
	db: Database;
	tenantId?: string;
	/**
	 * Resolved AI provider config — from the environment via
	 * {@link resolveAiProviderConfig}, or per-tenant via `getTenantAiConfig`.
	 * When absent or unusable, every AI route answers 503: AI is optional.
	 */
	ai?: AiProviderConfig;
}

/**
 * AI API group — per-tenant AI endpoints. Mount at /api.
 *
 * Routes:
 *   GET  /ai       — availability probe
 *   POST /ai/theme — generate a ThemeDiff from a natural-language prompt
 */
export function createAiApiRoutes(options: AiApiOptions): Hono {
	const { ai } = options;
	const tenantId = options.tenantId ?? DEFAULT_TENANT_ID;

	const app = new Hono();

	// Guard: reject all AI routes when no usable provider is configured.
	app.use("/ai/*", async (c, next) => {
		if (!isAiConfigured(ai)) {
			return c.json({ error: "AI features not configured" }, 503);
		}
		return next();
	});

	app.get("/ai", async (c) => {
		return c.json("AI Gen configured", 200);
	});

	app.post("/ai/theme", async (c) => {
		const body = await c.req.json<{ input: string }>();
		const { input } = body;

		try {
			// The /ai/* guard has seen to it that there is a usable config.
			const response = await createThemeProvider(ai!).generateThemeDiff(input);
			return c.json(response);
		} catch (err) {
			const refusal = await apiError(err);
			if (refusal) return c.json({ error: refusal.message }, refusal.status ?? 502);
			console.error("AI theme generation failed:", err);
			return c.json({ error: "Failed to generate theme" }, 500);
		}
	});

	return app;
}
