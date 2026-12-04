import { sql } from "drizzle-orm";
import {
	type AnyPgColumn,
	bigint,
	check,
	index,
	integer,
	jsonb,
	pgEnum,
	pgTable,
	text,
	timestamp,
	uuid,
} from "drizzle-orm/pg-core";

// Columns are named in camelCase here and stored in snake_case
// (`casing: "snake_case"` in the client and in drizzle.config.ts).

/** A lower-case DNS label: used for project slugs and preview subdomains. */
const DNS_LABEL = "^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$";

const id = () => uuid().primaryKey().default(sql`uuidv7()`);

const createdAt = () =>
	timestamp({ withTimezone: true }).notNull().defaultNow();

const updatedAt = () =>
	timestamp({ withTimezone: true })
		.notNull()
		.defaultNow()
		.$onUpdate(() => new Date());

export const visibility = pgEnum("visibility", ["public", "private"]);

export const deploymentStatus = pgEnum("deployment_status", [
	"queued",
	"cloning",
	"building",
	"deploying",
	"health_check",
	"ready",
	"failed",
	"stopped",
	"expired",
	"deleting",
	/** Resources removed; the row and its history remain. */
	"deleted",
]);

export type DeploymentStatus = (typeof deploymentStatus.enumValues)[number];

export const lifecycleMode = pgEnum("lifecycle_mode", [
	"temporary",
	"permanent",
]);

export const buildStatus = pgEnum("build_status", [
	"queued",
	"running",
	"succeeded",
	"failed",
	"cancelled",
]);

export const buildProvider = pgEnum("build_provider", [
	"dockerfile",
	"buildpack",
	"compose",
]);

/** Where a deployment's source comes from. Stored as JSON. */
export type DeploymentSource =
	| {
			type: "git";
			repository: string;
			/** Branch, tag or commit as requested. */
			ref: string;
			/** Commit SHA the ref resolved to, once fetched. */
			commit?: string;
			/** Subdirectory to build from. */
			directory?: string;
	  }
	| {
			type: "zip";
			/** Reference to the stored upload, kept for redeploys. */
			uploadId: string;
			directory?: string;
	  };

/** How to build a deployment. Stored as JSON. */
export interface BuildOptions {
	/**
	 * "auto" uses the Dockerfile if present, else a Compose file if
	 * present, else buildpacks.
	 */
	strategy: "auto" | "dockerfile" | "buildpacks" | "compose";
	/** The Compose file, relative to the build directory, if not a usual name. */
	compose?: string;
	/**
	 * Build arguments; for buildpacks, their settings. A Dockerfile's are
	 * visible in the image; never use them for secrets.
	 */
	args: Record<string, string>;
}

/**
 * One of an app's settings: an environment variable of its container.
 * A secret's value is stored only encrypted (see deployment-core's
 * SecretBox). Stored as JSON, in the order the owner gave them.
 */
export type StoredEnvEntry = (
	| { name: string; secret: false; value: string }
	| { name: string; secret: true; sealed: string }
) & {
	/** Only for this service of a Compose app; without one, for all. */
	service?: string;
};

/**
 * A service of an app built from a Compose file, as the build read it
 * (see build-engine's ComposeService): what starting it again needs.
 * Stored as JSON.
 */
export interface StoredService {
	name: string;
	/** Gets the route and the HTTP health check. */
	public: boolean;
	/** Pulled; null if built from the source. */
	image: string | null;
	command?: string[];
	entrypoint?: string[];
	environment: Record<string, string>;
	dependsOn: {
		service: string;
		condition:
			| "service_started"
			| "service_healthy"
			| "service_completed_successfully";
	}[];
	healthcheck?: {
		test: string[];
		intervalNs?: number;
		timeoutNs?: number;
		startPeriodNs?: number;
		retries?: number;
	};
	memoryBytes: number;
	/** Scratch space: paths that are volumes of the culture. */
	storage?: { volume: string; path: string; sizeBytes: number }[];
}

/** A project's preview image, stored in the uploads volume. Stored as JSON. */
export interface ProjectImage {
	/** Found from the file's content, never from its name. */
	type: "png" | "jpeg" | "webp";
	width: number;
	height: number;
	/** ISO time of the upload; changes the image's URL, for caches. */
	updatedAt: string;
}

export const projects = pgTable(
	"projects",
	{
		id: id(),
		/**
		 * The experiment number (EXP-007): assigned on creation, never
		 * changed or reused. A creation that rolls back leaves a gap.
		 */
		number: integer().notNull().unique().generatedAlwaysAsIdentity(),
		name: text().notNull(),
		slug: text().notNull().unique(),
		description: text().notNull().default(""),
		notes: text().notNull().default(""),
		visibility: visibility().notNull().default("public"),
		/** Null when the project has no preview image. */
		image: jsonb().$type<ProjectImage>(),
		/**
		 * The deployment the public gallery shows. Must belong to this
		 * project; the API enforces that.
		 */
		featuredDeploymentId: uuid().references((): AnyPgColumn => deployments.id, {
			onDelete: "set null",
		}),
		createdAt: createdAt(),
		updatedAt: updatedAt(),
	},
	(table) => [
		check(
			"projects_slug_format",
			sql`${table.slug} ~ ${sql.raw(`'${DNS_LABEL}'`)}`,
		),
	],
);

export const deployments = pgTable(
	"deployments",
	{
		id: id(),
		projectId: uuid()
			.notNull()
			.references(() => projects.id, { onDelete: "cascade" }),
		name: text().notNull(),
		subdomain: text().notNull().unique(),
		source: jsonb().$type<DeploymentSource>().notNull(),
		buildOptions: jsonb()
			.$type<BuildOptions>()
			.notNull()
			.default({ strategy: "auto", args: {} }),
		status: deploymentStatus().notNull().default("queued"),
		imageId: text(),
		containerId: text(),
		routeId: text(),
		/** The app's settings, applied when its container is created. */
		env: jsonb().$type<StoredEnvEntry[]>().notNull().default([]),
		/** Counts changes of `env`, so the worker knows what an app runs with. */
		envRevision: integer().notNull().default(0),
		/**
		 * The `envRevision` the deployment's container was created with.
		 * Null without a container.
		 */
		runningEnvRevision: integer(),
		/** Application HTTP port. Null means detect it from the image. */
		internalPort: integer(),
		lifecycleMode: lifecycleMode().notNull(),
		expiresAt: timestamp({ withTimezone: true }),
		createdAt: createdAt(),
		updatedAt: updatedAt(),
	},
	(table) => [
		index().on(table.projectId),
		check(
			"deployments_subdomain_format",
			sql`${table.subdomain} ~ ${sql.raw(`'${DNS_LABEL}'`)}`,
		),
		check(
			"deployments_internal_port_range",
			sql`${table.internalPort} between 1 and 65535`,
		),
		// Temporary deployments expire; permanent ones never do.
		check(
			"deployments_expiry_matches_lifecycle",
			sql`(${table.lifecycleMode} = 'temporary') = (${table.expiresAt} is not null)`,
		),
	],
);

export const builds = pgTable(
	"builds",
	{
		id: id(),
		deploymentId: uuid()
			.notNull()
			.references(() => deployments.id, { onDelete: "cascade" }),
		status: buildStatus().notNull().default("queued"),
		/**
		 * What this build is built from. It becomes the deployment's source
		 * once the build is live (a redeploy may bring a new ref or archive).
		 * Null for builds from before redeploys: they built the deployment's.
		 */
		source: jsonb().$type<DeploymentSource>(),
		/** Null until the build strategy has been detected. */
		provider: buildProvider(),
		/** Git commit that was built (Git sources only). */
		commit: text(),
		imageId: text(),
		/**
		 * Port the app answers on: the deployment's port, or the one the
		 * image declares. Routes to the app use it.
		 */
		port: integer(),
		/**
		 * The services of an app from a Compose file, in start order.
		 * Null for an app of one container.
		 */
		services: jsonb().$type<StoredService[]>(),
		/** Path of the stored build log. */
		logPath: text(),
		errorMessage: text(),
		startedAt: timestamp({ withTimezone: true }),
		finishedAt: timestamp({ withTimezone: true }),
		createdAt: createdAt(),
	},
	(table) => [index().on(table.deploymentId)],
);

export const deploymentEvents = pgTable(
	"deployment_events",
	{
		// Sequential, so events of one deployment have a stable order.
		id: bigint({ mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
		deploymentId: uuid()
			.notNull()
			.references(() => deployments.id, { onDelete: "cascade" }),
		type: text().notNull(),
		message: text().notNull(),
		data: jsonb().$type<Record<string, unknown>>(),
		createdAt: createdAt(),
	},
	(table) => [index().on(table.deploymentId, table.id)],
);

/**
 * Where an access request stands. Expiry is not a status: a request
 * past `expiresAt` is expired unless its key was collected.
 */
export const accessRequestStatus = pgEnum("access_request_status", [
	"pending",
	"denied",
	/** Granted; the key is created when the requester collects it. */
	"granted",
	"collected",
]);

/** A coding assistant asking for an API key (see access-requests.ts). */
export const accessRequests = pgTable(
	"access_requests",
	{
		id: id(),
		name: text().notNull(),
		reason: text(),
		/** Requested; narrowed to the granted ones on grant. */
		scopes: text().array().notNull(),
		status: accessRequestStatus().notNull().default("pending"),
		/** Shown to the user and the owner, e.g. WXYZ-BCDF. */
		userCode: text().notNull().unique(),
		/** SHA-256 of the poll token, which only the requester knows. */
		pollTokenHash: text().notNull().unique(),
		address: text().notNull(),
		userAgent: text(),
		/** Lifetime of the granted key, in days; null: no expiry. */
		keyExpiresInDays: integer(),
		lastPolledAt: timestamp({ withTimezone: true }),
		decidedAt: timestamp({ withTimezone: true }),
		expiresAt: timestamp({ withTimezone: true }).notNull(),
		createdAt: createdAt(),
	},
	(table) => [
		check("access_requests_has_scopes", sql`cardinality(${table.scopes}) > 0`),
		index().on(table.address, table.createdAt),
	],
);

export const apiKeys = pgTable(
	"api_keys",
	{
		id: id(),
		name: text().notNull(),
		/** First characters of the key, shown so keys can be told apart. */
		prefix: text().notNull(),
		/** SHA-256 of the full key. The key itself is never stored. */
		keyHash: text().notNull().unique(),
		scopes: text().array().notNull(),
		lastUsedAt: timestamp({ withTimezone: true }),
		expiresAt: timestamp({ withTimezone: true }),
		revokedAt: timestamp({ withTimezone: true }),
		/** Set for keys granted through an access request. */
		accessRequestId: uuid().references(() => accessRequests.id, {
			onDelete: "set null",
		}),
		createdAt: createdAt(),
	},
	(table) => [
		check("api_keys_has_scopes", sql`cardinality(${table.scopes}) > 0`),
	],
);
