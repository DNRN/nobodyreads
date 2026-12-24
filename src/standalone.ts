import "dotenv/config";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Duplex } from "node:stream";
import { readFile as readFileAsync, stat as statAsync } from "node:fs/promises";
import { watch } from "node:fs";
import { join, extname } from "node:path";
import { connect } from "node:net";
import { pathToFileURL } from "node:url";
import { EventEmitter } from "node:events";
import { Hono } from "hono";
import { serve } from "@hono/node-server";
import { RESPONSE_ALREADY_SENT } from "@hono/node-server/utils/response";
import { streamSSE } from "hono/streaming";
import { initDb } from "./shared/db.js";
import { createMediaStorage, type LocalMediaStorage } from "./media/storage.js";
import { passthroughVideoPipeline } from "./media/video-passthrough.js";
import { createBlogApiRoutes } from "./content/routes.js";
import { createAiApiRoutes } from "./api/ai/ai.routes.js";
import { resolveAiProviderConfig, resolveImportAiConfig, resolveModerationAiConfig } from "./api/ai/config.js";
import { resolvePlatformComfyConfig } from "./api/ai/comfy/config.js";
import { createFeedRoutes } from "./content/feed.js";
import { createPodcastFeedRoutes } from "./content/podcast.js";
import { createRobotsRoutes, createSitemapRoutes } from "./content/robots.js";
import { createAdminRoutes } from "./admin/server/routes.js";
import {
	createSubscriptionApiRoutes,
	createSubscriptionAdminRoutes,
} from "./subscription/index.js";
import {
	createCommunityRoutes,
	createMemberAuthRoutes,
} from "./community/routes.js";
import { createCommentRoutes } from "./comments/routes.js";
import { combineResolvers, resolveLocalMember } from "./community/auth.js";
import { isFederationEnabled } from "./federation/config.js";
import { resolveFederatedMember } from "./federation/auth.js";
import { createFederatedAuthRoutes } from "./federation/routes.js";
import {
	editorRequiresAuth,
	isAuthenticatedRequest,
} from "./admin/server/auth.js";

const PORT = parseInt(process.env.PORT || "3000", 10);
const IS_DEV = process.env.NODE_ENV !== "production";
const PUBLIC_DIR = join(import.meta.dirname, "..", "public");
const ASTRO_DEV_URL = process.env.ASTRO_DEV_URL || "http://localhost:4321";
const ASTRO_DEV_PROXY = process.env.ASTRO_DEV_PROXY !== "0";
const ASTRO_ENTRY_PATH = join(
	import.meta.dirname,
	"..",
	"dist",
	"astro",
	"server",
	"entry.mjs",
);
// Astro's client build output (hashed JS/CSS for islands, view transitions,
// etc.) served at the paths the SSR HTML references (e.g. /_astro/*). In dev
// these come from the Astro dev proxy instead.
const ASTRO_CLIENT_DIR = join(
	import.meta.dirname,
	"..",
	"dist",
	"astro",
	"client",
);

/**
 * Handlers that write the raw Node response themselves (media storage, Astro
 * SSR) return this sentinel so @hono/node-server does not write a second
 * response over it.
 *
 * It must be the upstream constant, not a locally constructed
 * `new Response(null, { headers: { "x-hono-already-sent": "1" } })`: v2 of the
 * adapter overrides global.Response when serve() starts, giving any Response
 * built after that an internal cache that takes a fast path which skips the
 * already-sent check entirely — writing headers twice (ERR_HTTP_HEADERS_SENT)
 * on every media file and SSR render. The upstream constant is built at module
 * load, before the override, so it is a plain Response and is honoured.
 */

// --- MIME types for static file serving ---

const MIME: Record<string, string> = {
	".html": "text/html; charset=utf-8",
	".css": "text/css; charset=utf-8",
	".js": "application/javascript; charset=utf-8",
	".mjs": "application/javascript; charset=utf-8",
	".json": "application/json; charset=utf-8",
	".wasm": "application/wasm",
	".png": "image/png",
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
	".gif": "image/gif",
	".webp": "image/webp",
	".svg": "image/svg+xml",
	".ico": "image/x-icon",
	".webmanifest": "application/manifest+json",
	".mp4": "video/mp4",
	".webm": "video/webm",
	".mp3": "audio/mpeg",
	".wav": "audio/wav",
	".ogg": "audio/ogg",
	".pdf": "application/pdf",
	".woff": "font/woff",
	".woff2": "font/woff2",
};

// --- Astro SSR handler (production) ---

let astroHandler:
	| ((req: IncomingMessage, res: ServerResponse) => Promise<void>)
	| null = null;

async function getAstroHandler(): Promise<
	((req: IncomingMessage, res: ServerResponse) => Promise<void>) | null
> {
	if (astroHandler) return astroHandler;
	try {
		const moduleUrl = pathToFileURL(ASTRO_ENTRY_PATH).href;
		const mod = await import(moduleUrl);
		if (typeof mod.handler === "function") {
			astroHandler = mod.handler;
			return astroHandler;
		}
	} catch (err) {
		console.warn("astro SSR handler unavailable:", err);
	}
	return null;
}

// --- Live-reload (dev only) ---

const reloadEmitter = new EventEmitter();
let reloadDebounce: ReturnType<typeof setTimeout> | null = null;

function initLiveReload(): void {
	if (!IS_DEV) return;
	const dirs = [PUBLIC_DIR, import.meta.dirname];
	for (const dir of dirs) {
		watch(dir, { recursive: true }, () => {
			if (reloadDebounce) clearTimeout(reloadDebounce);
			reloadDebounce = setTimeout(() => {
				reloadDebounce = null;
				reloadEmitter.emit("reload");
			}, 300);
		});
	}
	console.log("live-reload watching public/ and src/");
}

// --- Start ---

async function start() {
	const db = await initDb();
	initLiveReload();

	const storage = createMediaStorage();
	if (
		"init" in storage &&
		typeof (storage as LocalMediaStorage).init === "function"
	) {
		await (storage as LocalMediaStorage).init();
	}

	const app = new Hono();

	// ---- Global error handler ----
	app.onError((err, c) => {
		console.error("request error:", err);
		return c.html("<h1>500 Internal Server Error</h1>", 500);
	});

	// ---- Dev-only: SSE live-reload ----
	if (IS_DEV) {
		app.get("/__reload", (c) => {
			return streamSSE(c, async (stream) => {
				await stream.writeSSE({ data: "connected" });

				const onReload = async () => {
					try {
						await stream.writeSSE({ data: "reload" });
					} catch {
						/* stream closed */
					}
				};

				reloadEmitter.on("reload", onReload);

				await new Promise<void>((resolve) => {
					stream.onAbort(() => {
						reloadEmitter.off("reload", onReload);
						resolve();
					});
				});
			});
		});
	}

	// ---- Health check ----
	app.get("/_health", (c) => c.text("ok"));

	// ---- robots.txt + sitemap.xml ----
	// Generated from the owner's discoverability settings rather than read from
	// the shipped static file, so the admin toggles actually do something.
	app.route(
		"/",
		createRobotsRoutes({ db, urlPrefix: process.env.URL_PREFIX || "" }),
	);
	app.route(
		"/",
		createSitemapRoutes({ db, urlPrefix: process.env.URL_PREFIX || "" }),
	);

	// ---- Static files from public/ ----
	app.use("*", async (c, next) => {
		if (c.req.method !== "GET" && c.req.method !== "HEAD") return next();

		const pathname = new URL(c.req.url).pathname;
		const filePath = join(PUBLIC_DIR, pathname);
		if (!filePath.startsWith(PUBLIC_DIR)) return next();

		try {
			const fileStat = await statAsync(filePath);
			if (!fileStat.isFile()) return next();

			const content = await readFileAsync(filePath);
			const ext = extname(filePath);
			const contentType = MIME[ext] || "application/octet-stream";
			return c.body(content, 200, { "Content-Type": contentType });
		} catch {
			return next();
		}
	});

	// ---- Astro client build assets (production): /_astro/* and friends ----
	// In dev these are served by the Astro dev proxy, so this only matters when
	// running the built output.
	app.use("*", async (c, next) => {
		if (c.req.method !== "GET" && c.req.method !== "HEAD") return next();

		const pathname = new URL(c.req.url).pathname;
		const filePath = join(ASTRO_CLIENT_DIR, pathname);
		if (!filePath.startsWith(ASTRO_CLIENT_DIR)) return next();

		try {
			const fileStat = await statAsync(filePath);
			if (!fileStat.isFile()) return next();

			const content = await readFileAsync(filePath);
			const ext = extname(filePath);
			const contentType = MIME[ext] || "application/octet-stream";
			// Hashed assets are immutable; everything else stays uncached to be safe.
			const cacheControl = pathname.startsWith("/_astro/")
				? "public, max-age=31536000, immutable"
				: "no-cache";
			return c.body(content, 200, {
				"Content-Type": contentType,
				"Cache-Control": cacheControl,
			});
		} catch {
			return next();
		}
	});

	// ---- Media files ----
	app.get("/media/:key{.+}", async (c) => {
		const key = decodeURIComponent(c.req.param("key"));
		const nodeRes = (c.env as Record<string, unknown>)
			.outgoing as ServerResponse;
		const served = await storage.serve(key, nodeRes, {
			range: c.req.header("range"),
			method: c.req.method,
		});
		if (served) return RESPONSE_ALREADY_SENT;
		return c.text("Not found", 404);
	});

	// ---- RSS feed ----
	app.route(
		"/",
		createFeedRoutes({
			db,
			urlPrefix: process.env.URL_PREFIX || "",
			siteName: process.env.SITE_NAME,
			siteTagline: process.env.SITE_TAGLINE,
		}),
	);

	// ---- Podcast feed (public episodes; 404 until there is one) ----
	app.route(
		"/",
		createPodcastFeedRoutes({
			db,
			urlPrefix: process.env.URL_PREFIX || "",
			siteName: process.env.SITE_NAME,
			siteTagline: process.env.SITE_TAGLINE,
		}),
	);

	// ---- Public API: blog + subscriptions + community ----
	app.route("/api", createBlogApiRoutes({ db }));
	app.route("/api", createSubscriptionApiRoutes({ db }));
	app.route("/api", createMemberAuthRoutes({ db }));
	app.route(
		"/api",
		createAiApiRoutes({
			db,
			ai: resolveAiProviderConfig(),
		}),
	);

	// Federated sign-in (delegates to a community hub) when configured. Members
	// can come from local accounts or the hub; the first resolver to match wins.
	const memberResolver = isFederationEnabled()
		? combineResolvers(resolveLocalMember(db), resolveFederatedMember())
		: resolveLocalMember(db);
	if (isFederationEnabled()) {
		app.route("/api", createFederatedAuthRoutes());
	}

	app.route(
		"/api",
		createCommunityRoutes({ db, resolveMember: memberResolver }),
	);
	app.route(
		"/api",
		createCommunityRoutes({ db, resolveMember: memberResolver }),
	);

	// Comments. Moderation (delete any) is granted to the authenticated editor;
	// the AI pre-publish check runs when a moderation model is configured.
	app.route(
		"/api",
		createCommentRoutes({
			db,
			resolveMember: memberResolver,
			canModerate: (c) => isAuthenticatedRequest(c.req.raw),
			moderation: { ai: resolveModerationAiConfig() },
		}),
	);

	// ---- Admin auth middleware ----
	app.use("/admin/*", async (c, next) => {
		const pathname = new URL(c.req.url).pathname;
		if (pathname === "/admin/login" || pathname === "/admin/logout") {
			return next();
		}
		if (!editorRequiresAuth()) return next();
		if (!isAuthenticatedRequest(c.req.raw)) {
			return c.redirect("/admin/login");
		}
		return next();
	});

	// ---- Admin routes ----
	app.route(
		"/admin",
		createAdminRoutes({
			db,
			storage,
			ai: resolveAiProviderConfig(),
			importAi: resolveImportAiConfig(),
			comfy: resolvePlatformComfyConfig(),
			// No transcoder is assumed here, so videos have to play as uploaded.
			videoPipeline: passthroughVideoPipeline({ db, storage }),
		}),
	);
	app.route("/admin", createSubscriptionAdminRoutes({ db }));

	// ---- Catchall: Astro SSR or dev proxy ----
	app.all("*", async (c) => {
		if (IS_DEV && ASTRO_DEV_PROXY) {
			try {
				const url = new URL(c.req.url);
				const targetUrl = new URL(
					url.pathname + url.search,
					ASTRO_DEV_URL,
				);

				const proxyHeaders = new Headers(c.req.raw.headers);
				proxyHeaders.delete("host");
				proxyHeaders.delete("connection");

				const proxyRes = await fetch(targetUrl, {
					method: c.req.method,
					headers: proxyHeaders,
					body:
						c.req.method !== "GET" && c.req.method !== "HEAD"
							? c.req.raw.body
							: undefined,
					redirect: "manual",
					duplex: "half",
				} as RequestInit);

				const headers = new Headers();
				proxyRes.headers.forEach((value, key) => {
					headers.append(key, value);
				});

				// Preserve multiple Set-Cookie headers
				const setCookies = (
					proxyRes.headers as unknown as {
						getSetCookie?: () => string[];
					}
				).getSetCookie?.();
				if (setCookies && setCookies.length > 0) {
					headers.delete("set-cookie");
					for (const cookie of setCookies) {
						headers.append("set-cookie", cookie);
					}
				}

				return new Response(proxyRes.body, {
					status: proxyRes.status,
					headers,
				});
			} catch (err) {
				const cause =
					err instanceof Error
						? (err.cause as Record<string, unknown>)
						: null;
				const reason =
					cause && typeof cause.code === "string"
						? cause.code
						: err instanceof Error
							? err.message
							: String(err);
				console.warn(`astro dev proxy failed: ${reason}`);
				return c.html(
					`<html><body style="font-family:system-ui;max-width:480px;margin:80px auto;text-align:center">` +
						`<h2>Astro dev server not reachable</h2>` +
						`<p style="color:#888">Run <code>npm run dev:astro</code> in a separate terminal.</p>` +
						`<p style="color:#aaa;font-size:0.85rem">${reason}</p></body></html>`,
					502,
				);
			}
		}

		// Production: Astro SSR
		const handler = await getAstroHandler();
		if (handler) {
			const nodeReq = (c.env as Record<string, unknown>)
				.incoming as IncomingMessage;
			const nodeRes = (c.env as Record<string, unknown>)
				.outgoing as ServerResponse;
			await handler(nodeReq, nodeRes);
			if (!nodeRes.writableEnded) {
				await new Promise<void>((resolve) =>
					nodeRes.on("finish", resolve),
				);
			}
			return RESPONSE_ALREADY_SENT;
		}

		return c.text("Not found", 404);
	});

	// ---- Start server ----
	const server = serve(
		{ fetch: app.fetch, port: PORT, hostname: "0.0.0.0" },
		() => {
			console.log(`nobodyreads server running at http://0.0.0.0:${PORT}`);
			if (IS_DEV) console.log("dev mode \u2014 live-reload enabled");
		},
	);

	// WebSocket upgrade proxy for Astro dev HMR
	if (IS_DEV && ASTRO_DEV_PROXY) {
		server.on(
			"upgrade",
			(req: IncomingMessage, socket: Duplex, head: Buffer) => {
				// Guard the client socket: browsers reset HMR connections abruptly
				// (e.g. on tab close), and an unhandled 'error' here would crash
				// the whole dev server with ECONNRESET.
				socket.on("error", () => socket.destroy());
				try {
					const target = new URL(ASTRO_DEV_URL);
					const port = target.port
						? parseInt(target.port, 10)
						: target.protocol === "https:"
							? 443
							: 80;

					const proxySocket = connect(port, target.hostname, () => {
						const headers = Object.entries(req.headers)
							.map(([key, value]) => {
								if (!value) return "";
								const headerValue = Array.isArray(value)
									? value.join(",")
									: value;
								return `${key}: ${headerValue}`;
							})
							.filter(Boolean)
							.join("\r\n");

						proxySocket.write(
							`${req.method} ${req.url} HTTP/${req.httpVersion}\r\n${headers}\r\n\r\n`,
						);
						if (head.length > 0) {
							proxySocket.write(head);
						}
						socket.pipe(proxySocket).pipe(socket);
					});

					proxySocket.on("error", () => socket.destroy());
				} catch {
					socket.destroy();
				}
			},
		);
	}
}

start().catch((err) => {
	console.error("Failed to start:", err);
	process.exit(1);
});
