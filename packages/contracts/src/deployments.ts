import { z } from "zod";
import { dnsLabel } from "./common.ts";

export const deploymentStatus = z.enum([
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
	"deleted",
]);

export type DeploymentStatus = z.infer<typeof deploymentStatus>;

export const deploymentAction = z.enum([
	"stop",
	"start",
	"restart",
	"redeploy",
	"delete",
]);

export type DeploymentAction = z.infer<typeof deploymentAction>;

export const lifecycleMode = z.enum(["temporary", "permanent"]);

const directory = z
	.string()
	.max(255)
	.regex(
		/^(?!\/)(?!.*(^|\/)\.\.(\/|$))[A-Za-z0-9._\-/]*$/,
		"Must be a relative path inside the source, without ..",
	)
	.meta({ description: "Subdirectory to build from" });

export const gitSource = z
	.object({
		type: z.literal("git"),
		repository: z
			.url({ protocol: /^https$/ })
			.max(500)
			.meta({ description: "HTTPS URL of a public Git repository" }),
		ref: z
			.string()
			.min(1)
			.max(255)
			.regex(/^[A-Za-z0-9._\-/]+$/, "Invalid branch, tag or commit")
			.meta({ description: "Branch, tag or commit to deploy" }),
		directory: directory.optional(),
	})
	.strict();

export const buildStrategy = z
	.enum(["auto", "dockerfile", "buildpacks", "compose"])
	.meta({
		description:
			"`auto` builds the Dockerfile if the build directory has one, else the services of a Compose file (`compose.yaml`, `compose.yml`, `docker-compose.yaml`, `docker-compose.yml`) if it has one, else with buildpacks (Paketo: Node.js, Python, Go, Java, Ruby, PHP, .NET); `dockerfile`, `buildpacks` or `compose` insists on one",
	});

/**
 * A Compose service's name: lower case, as image and host names need
 * (the build checks the rest).
 */
export const serviceName = z
	.string()
	.max(32)
	.regex(
		/^[a-z0-9]+(?:[-_][a-z0-9]+)*$/,
		"Must be a service of the app's Compose file",
	);

export const buildSettings = z
	.object({
		strategy: buildStrategy.default("auto"),
		compose: z
			.string()
			.max(255)
			.regex(
				/^(?!\/)(?!.*(^|\/)\.\.(\/|$))[A-Za-z0-9._\-/]*\.ya?ml$/,
				"Must be a .yml or .yaml file inside the build directory, without ..",
			)
			.optional()
			.meta({
				description:
					"The Compose file, relative to the build directory, if not one of the usual names",
			}),
		port: z.number().int().min(1).max(65535).optional().meta({
			description:
				"HTTP port the app listens on. Dockerfile builds default to the first `EXPOSE`d port; buildpack builds set `PORT` to it, 8080 by default. For a Compose file: the public service's port, unless `x-petri` names one.",
		}),
		args: z
			.record(
				z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/),
				z.string().max(1000),
			)
			.default({})
			.meta({
				description:
					"Build arguments: for a Dockerfile, stored in the image, so never use them for secrets; for buildpacks, their settings (e.g. `BP_NODE_VERSION`).",
			}),
	})
	.strict();

/** Limits of a deployment's settings (`env`). */
export const ENV_LIMITS = { entries: 100, bytes: 64 * 1024 } as const;

/** Names petri. sets itself, or may in the future. */
const RESERVED_ENV = /^(PORT$|PETRI_)/;

export const envName = z
	.string()
	.max(255)
	.regex(
		/^[A-Za-z_][A-Za-z0-9_]*$/,
		"Must be an environment variable name: letters, digits and _, not starting with a digit",
	)
	.refine((name) => !RESERVED_ENV.test(name), {
		message: "PORT and names starting with PETRI_ are set by petri.",
	});

export const envEntryInput = z
	.object({
		name: envName,
		value: z.string().max(ENV_LIMITS.bytes).optional().meta({
			description:
				"Required, except for a secret that is already set: without a value, it keeps the stored one",
		}),
		secret: z.boolean().default(false).meta({
			description:
				"Stored encrypted and never shown again; masked in the app's output",
		}),
		service: serviceName.optional().meta({
			description:
				"Apps from a Compose file: only for this service. Without one, for all services.",
		}),
	})
	.strict();

export type EnvEntryInput = z.infer<typeof envEntryInput>;

const utf8 = new TextEncoder();

export const envInput = z
	.array(envEntryInput)
	.max(ENV_LIMITS.entries)
	.superRefine((entries, ctx) => {
		const seen = new Set<string>();
		let bytes = 0;
		for (const [index, entry] of entries.entries()) {
			const key = `${entry.service ?? ""}/${entry.name}`;
			if (seen.has(key)) {
				ctx.addIssue({
					code: "custom",
					path: [index, "name"],
					message: `${entry.name} is given twice${entry.service ? ` for ${entry.service}` : ""}`,
				});
			}
			seen.add(key);
			bytes += utf8.encode(entry.name + (entry.value ?? "")).length;
		}
		if (bytes > ENV_LIMITS.bytes) {
			ctx.addIssue({
				code: "custom",
				message: `Settings may have ${ENV_LIMITS.bytes / 1024} KB in all`,
			});
		}
	})
	.meta({
		description:
			"The app's environment variables, set when its container is created. Culture URLs are public: demo data only.",
	});

export const envEntry = z
	.object({
		name: z.string(),
		secret: z.boolean(),
		value: z
			.string()
			.nullable()
			.meta({ description: "Null for secrets: they are never shown" }),
		service: z.string().nullable().meta({
			description: "The service it is for; null: all of them",
		}),
	})
	.meta({ id: "EnvEntry" });

export type EnvEntry = z.infer<typeof envEntry>;

export const updateEnvBody = z
	.object({
		env: envInput.meta({
			description:
				"Replaces all settings. A secret sent without a value keeps the stored one.",
		}),
	})
	.strict()
	.meta({ id: "UpdateEnv" });

export type UpdateEnvBody = z.infer<typeof updateEnvBody>;

/** Lifetime of a temporary deployment, in hours. */
export const TTL_HOURS = { default: 48, max: 720 } as const;

export const lifecycleSettings = z
	.discriminatedUnion("mode", [
		z
			.object({
				mode: z.literal("temporary"),
				ttlHours: z
					.number()
					.int()
					.min(1)
					.max(TTL_HOURS.max)
					.default(TTL_HOURS.default),
			})
			.strict(),
		z.object({ mode: z.literal("permanent") }).strict(),
	])
	.meta({ description: "Temporary deployments expire after ttlHours" });

export const createDeploymentBody = z
	.object({
		project: dnsLabel.meta({
			description: "Project slug. The project is created if it doesn't exist.",
		}),
		name: z
			.string()
			.trim()
			.min(1)
			.max(100)
			.optional()
			.meta({ description: "Display name. Defaults to the Git ref." }),
		subdomain: dnsLabel
			.optional()
			.meta({ description: "Preview subdomain. Generated if omitted." }),
		source: gitSource,
		build: buildSettings.default({ strategy: "auto", args: {} }),
		lifecycle: lifecycleSettings.default({
			mode: "temporary",
			ttlHours: TTL_HOURS.default,
		}),
		env: envInput.default([]),
	})
	.strict()
	.meta({ id: "CreateDeployment" });

export type CreateDeploymentBody = z.infer<typeof createDeploymentBody>;

/**
 * Settings for a ZIP upload, sent as the JSON form field `settings` next
 * to the file field `archive`.
 */
export const uploadDeploymentSettings = z
	.object({
		project: createDeploymentBody.shape.project,
		name: z
			.string()
			.trim()
			.min(1)
			.max(100)
			.optional()
			.meta({ description: 'Display name. Defaults to "upload".' }),
		subdomain: createDeploymentBody.shape.subdomain,
		directory: directory.optional(),
		build: createDeploymentBody.shape.build,
		lifecycle: createDeploymentBody.shape.lifecycle,
		env: createDeploymentBody.shape.env,
	})
	.strict()
	.meta({ id: "UploadDeploymentSettings" });

export type UploadDeploymentSettings = z.infer<typeof uploadDeploymentSettings>;

export const deploymentSource = z.discriminatedUnion("type", [
	z.object({
		type: z.literal("git"),
		repository: z.string(),
		ref: z.string(),
		commit: z.string().optional(),
		directory: z.string().optional(),
	}),
	z.object({
		type: z.literal("zip"),
		uploadId: z.string(),
		directory: z.string().optional(),
	}),
]);

export const buildSummary = z
	.object({
		id: z.uuid(),
		status: z.enum(["queued", "running", "succeeded", "failed", "cancelled"]),
		ref: z
			.string()
			.nullable()
			.meta({ description: "Git branch, tag or commit asked for" }),
		commit: z.string().nullable().meta({ description: "Git commit built" }),
		provider: z.enum(["dockerfile", "buildpack", "compose"]).nullable().meta({
			description:
				"What builds it: the Dockerfile, buildpacks or a Compose file. Null until the build has chosen (see `build.strategy`).",
		}),
		services: z
			.array(
				z.object({
					name: z.string(),
					public: z.boolean().meta({
						description: "Gets the preview address and the health check",
					}),
					image: z.string().nullable().meta({
						description: "The image it runs; null: built from the source",
					}),
					storage: z.array(z.string()).meta({
						description:
							"Its paths that are scratch space, kept until the culture is deleted or expires",
					}),
				}),
			)
			.nullable()
			.meta({
				description:
					"The services of an app from a Compose file, in start order; null for an app of one container",
			}),
		createdAt: z.iso.datetime(),
		startedAt: z.iso.datetime().nullable(),
		finishedAt: z.iso.datetime().nullable(),
		errorMessage: z.string().nullable(),
	})
	.meta({ id: "Build" });

export type BuildSummary = z.infer<typeof buildSummary>;

export const buildList = z
	.object({ items: z.array(buildSummary) })
	.meta({ id: "BuildList" });

export type BuildList = z.infer<typeof buildList>;

export const redeployBody = z
	.object({
		ref: gitSource.shape.ref.optional().meta({
			description:
				"Git only: build this branch, tag or commit from now on. Defaults to the current ref, fetched again.",
		}),
	})
	.strict()
	.meta({ id: "Redeploy" });

export type RedeployBody = z.infer<typeof redeployBody>;

export const updateDeploymentBody = z
	.object({
		name: z
			.string()
			.trim()
			.min(1)
			.max(100)
			.optional()
			.meta({ description: "A new display name" }),
		subdomain: dnsLabel.optional().meta({
			description:
				"A new preview subdomain: the preview moves there, and the old address is free for another deployment",
		}),
		lifecycle: lifecycleSettings.optional().meta({
			description:
				"`temporary` with `ttlHours` (counted from now) extends it or makes a permanent one temporary again; `permanent` keeps it",
		}),
	})
	.strict()
	.refine(
		(body) =>
			body.name !== undefined ||
			body.subdomain !== undefined ||
			body.lifecycle !== undefined,
		"Send name, subdomain or lifecycle",
	)
	.meta({ id: "UpdateDeployment" });

export type UpdateDeploymentBody = z.infer<typeof updateDeploymentBody>;

export const deployment = z
	.object({
		id: z.uuid(),
		projectId: z.uuid(),
		name: z.string(),
		subdomain: z.string(),
		url: z.url().meta({
			description:
				"The preview's address; it answers while the deployment is ready",
		}),
		status: deploymentStatus,
		source: deploymentSource,
		build: z.object({
			strategy: buildStrategy,
			compose: z.string().nullable(),
			port: z.number().int().nullable(),
			args: z.record(z.string(), z.string()),
		}),
		lifecycleMode: lifecycleMode,
		expiresAt: z.iso.datetime().nullable(),
		env: z.array(envEntry),
		envPending: z.boolean().meta({
			description:
				"The settings changed since the app was started: `restart` applies them (`start`, if stopped)",
		}),
		latestBuild: buildSummary.nullable().meta({
			description:
				"The newest build. While a ready deployment is redeployed, this is the new one: `queued` or `running`, next to the version that answers.",
		}),
		actions: z
			.array(deploymentAction)
			.meta({ description: "Actions possible in the current status" }),
		createdAt: z.iso.datetime(),
		updatedAt: z.iso.datetime(),
	})
	.meta({ id: "Deployment" });

export type Deployment = z.infer<typeof deployment>;

export const deploymentList = z
	.object({ items: z.array(deployment) })
	.meta({ id: "DeploymentList" });

export type DeploymentList = z.infer<typeof deploymentList>;

export const listDeploymentsQuery = z
	.object({
		projectId: z.uuid().optional(),
		project: dnsLabel
			.optional()
			.meta({ description: "Project slug: only its deployments" }),
		status: deploymentStatus.optional(),
	})
	.strict();

/** Longest `wait` of `GET /deployments/:id`, in seconds. */
export const MAX_WAIT_SECONDS = 60;

export const getDeploymentQuery = z
	.object({
		wait: z.coerce.number().int().min(0).max(MAX_WAIT_SECONDS).optional().meta({
			description:
				"Seconds to wait for the status or the latest build to change",
		}),
	})
	.strict();

export const deploymentEvent = z
	.object({
		id: z.number().int(),
		type: z.string(),
		message: z.string(),
		data: z.record(z.string(), z.unknown()).nullable(),
		createdAt: z.iso.datetime(),
	})
	.meta({ id: "DeploymentEvent" });

export type DeploymentEvent = z.infer<typeof deploymentEvent>;

export const deploymentEventsQuery = z
	.object({
		after: z.coerce
			.number()
			.int()
			.min(0)
			.optional()
			.meta({ description: "Only events with a larger id" }),
		limit: z.coerce.number().int().min(1).max(500).default(100),
	})
	.strict();

export const deploymentEventList = z
	.object({ items: z.array(deploymentEvent) })
	.meta({ id: "DeploymentEventList" });

export type DeploymentEventList = z.infer<typeof deploymentEventList>;
