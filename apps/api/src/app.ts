import swagger from "@fastify/swagger";
import swaggerUi from "@fastify/swagger-ui";
import type { Database, EventListener } from "@petri/database";
import { SecretBox } from "@petri/deployment-core";
import type { JobQueue } from "@petri/jobs";
import Fastify, { type FastifyServerOptions } from "fastify";
import {
	jsonSchemaTransform,
	jsonSchemaTransformObject,
	serializerCompiler,
	validatorCompiler,
	type ZodTypeProvider,
} from "fastify-type-provider-zod";
import { registerAccessControl } from "./access.ts";
import type { Auth } from "./auth/auth.ts";
import { registerErrorHandling } from "./errors.ts";
import type { RateLimits } from "./rate-limit.ts";
import { accessRequestRoutes } from "./routes/access-requests.ts";
import { apiKeyRoutes } from "./routes/api-keys.ts";
import { authRoutes } from "./routes/auth.ts";
import { deploymentLiveRoutes } from "./routes/deployment-live.ts";
import { deploymentRoutes } from "./routes/deployments.ts";
import { galleryRoutes } from "./routes/gallery.ts";
import { guideRoutes } from "./routes/guide.ts";
import { healthRoutes } from "./routes/health.ts";
import { projectImageRoutes } from "./routes/project-images.ts";
import { projectRoutes } from "./routes/projects.ts";
import { settingsRoutes } from "./routes/settings.ts";
import { type UploadOptions, uploadRoutes } from "./routes/uploads.ts";

export interface AppOptions {
	db: Database;
	auth: Auth;
	/** Background jobs; the API only sends them. */
	jobs: JobQueue;
	/** Live events from the worker (one listener per process). */
	events: EventListener;
	/** Where the worker writes build logs. */
	logsDir: string;
	/** How long to wait for the worker's answer with an app's output. */
	runtimeLogsTimeoutMs?: number;
	/** ZIP upload storage and limits. */
	uploads: Pick<UploadOptions, "uploadsDir" | "maxUploadBytes" | "zipLimits">;
	/** Public URL of the admin panel, e.g. https://petri.example.com. */
	publicUrl: string;
	/** Previews are served at <subdomain>.<this URL's host>. */
	previewBaseUrl: string;
	/** Seals apps' secrets. Default: no key, so secrets are refused. */
	secrets?: SecretBox;
	/** The commit this build is from, shown in the settings. */
	commit?: string | undefined;
	/** Minimum seconds between polls of an access request (default 5). */
	accessPollIntervalSeconds?: number;
	/** Reverse proxies whose X-Forwarded-For is trusted. */
	trustProxy?: string[];
	/** Requests per API key (default DEFAULT_RATE_LIMITS). */
	rateLimits?: RateLimits;
	logger?: FastifyServerOptions["logger"];
}

/** Builds the API without starting it, so tests can use `app.inject`. */
export async function buildApp({
	db,
	auth,
	jobs,
	events,
	logsDir,
	runtimeLogsTimeoutMs,
	uploads,
	publicUrl,
	previewBaseUrl,
	secrets = new SecretBox([]),
	commit,
	accessPollIntervalSeconds,
	trustProxy = [],
	rateLimits,
	logger = false,
}: AppOptions) {
	const app = Fastify({
		logger,
		trustProxy: trustProxy.length > 0 ? trustProxy : false,
	}).withTypeProvider<ZodTypeProvider>();

	// Requests are validated and responses serialized with the Zod schemas
	// from @petri/contracts, which also produce the OpenAPI document.
	app.setValidatorCompiler(validatorCompiler);
	app.setSerializerCompiler(serializerCompiler);
	registerErrorHandling(app);
	registerAccessControl(app, { db, auth, publicUrl, rateLimits });

	await app.register(swagger, {
		openapi: {
			info: {
				title: "petri. API",
				version: "0.1.0",
				license: { name: "AGPL-3.0-or-later" },
			},
			components: {
				securitySchemes: {
					apiKey: {
						type: "http",
						scheme: "bearer",
						description: "API key created in the admin panel (petri_…)",
					},
				},
			},
			security: [{ apiKey: [] }],
		},
		transform: jsonSchemaTransform,
		transformObject: jsonSchemaTransformObject,
	});
	// UI at /api/v1/docs, document at /api/v1/docs/json.
	await app.register(swaggerUi, { routePrefix: "/api/v1/docs" });

	const prefix = "/api/v1";
	await app.register(healthRoutes, { prefix, db });
	await app.register(guideRoutes, { prefix, publicUrl, previewBaseUrl });
	await app.register(authRoutes, { prefix, auth, publicUrl });
	await app.register(galleryRoutes, { prefix, db, previewBaseUrl });
	await app.register(projectRoutes, {
		prefix,
		db,
		uploadsDir: uploads.uploadsDir,
	});
	await app.register(projectImageRoutes, {
		prefix,
		db,
		uploadsDir: uploads.uploadsDir,
	});
	await app.register(deploymentRoutes, {
		prefix,
		db,
		jobs,
		previewBaseUrl,
		secrets,
		events,
	});
	await app.register(deploymentLiveRoutes, {
		prefix,
		db,
		events,
		logsDir,
		jobs,
		...(runtimeLogsTimeoutMs && { runtimeLogsTimeoutMs }),
	});
	await app.register(uploadRoutes, {
		prefix,
		db,
		jobs,
		previewBaseUrl,
		secrets,
		...uploads,
	});
	await app.register(apiKeyRoutes, { prefix, db });
	await app.register(accessRequestRoutes, {
		prefix,
		db,
		publicUrl,
		...(accessPollIntervalSeconds !== undefined && {
			pollIntervalSeconds: accessPollIntervalSeconds,
		}),
	});
	await app.register(settingsRoutes, {
		prefix,
		publicUrl,
		previewBaseUrl,
		commit,
		maxUploadBytes: uploads.maxUploadBytes,
		zipLimits: uploads.zipLimits,
	});

	return app;
}
