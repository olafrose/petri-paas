import { z } from "zod";

/** Variables every petri. service reads. */
export const commonSchema = z.object({
	NODE_ENV: z
		.enum(["development", "test", "production"])
		.default("development"),
	LOG_LEVEL: z
		.enum(["fatal", "error", "warn", "info", "debug", "trace"])
		.default("info"),
});

/** Variables for services that connect to PostgreSQL. */
export const databaseSchema = z.object({
	DATABASE_URL: z
		.url({ protocol: /^postgres(ql)?$/ })
		.describe(
			"PostgreSQL connection string, e.g. postgres://user:pass@host:5432/db",
		),
});

/** Variables for services that work with preview addresses. */
export const previewSchema = z.object({
	PREVIEW_BASE_URL: z
		.url({ protocol: /^https?$/ })
		.default("http://app.localhost:8088")
		.describe(
			"Previews are served at <subdomain>.<this host>, e.g. https://app.example.com",
		),
});

/**
 * Variables for services that store or read apps' secrets: a
 * comma-separated list of keys, 32 random bytes each in base64. The first
 * encrypts; the others only decrypt, while secrets are moved to a new
 * key. Unset: apps can't have secrets.
 */
export const secretsSchema = z.object({
	SECRETS_KEY: z
		.string()
		.optional()
		.transform((value, ctx) => {
			const keys: Buffer[] = [];
			for (const [index, part] of (value ?? "").split(",").entries()) {
				const text = part.trim();
				if (!text) continue;
				const key = Buffer.from(text, "base64");
				if (key.length !== 32 || key.toString("base64") !== text) {
					// Never the value: it is a secret.
					ctx.addIssue({
						code: "custom",
						message: `Key ${index + 1} is not 32 bytes in base64 (generate one with: openssl rand -base64 32)`,
					});
					return z.NEVER;
				}
				keys.push(key);
			}
			return keys;
		}),
});

export class ConfigError extends Error {
	readonly issues: readonly string[];

	constructor(issues: readonly string[]) {
		super(
			`Invalid configuration:\n${issues.map((issue) => `  - ${issue}`).join("\n")}`,
		);
		this.name = "ConfigError";
		this.issues = issues;
	}
}

/**
 * Parses environment variables against a schema. Empty values count as
 * unset, so `NAME=` in a .env file or Compose's `${NAME:-}` fall back to
 * the default (or are reported as required).
 *
 * Error messages name the variable and the problem but never include its
 * value, because values may be secrets.
 */
export function loadConfig<Schema extends z.ZodObject>(
	schema: Schema,
	rawEnv: Record<string, string | undefined> = process.env,
): z.infer<Schema> {
	const env = Object.fromEntries(
		Object.entries(rawEnv).filter(([, value]) => value !== ""),
	);
	const result = schema.safeParse(env, { reportInput: false });
	if (result.success) {
		return result.data;
	}
	throw new ConfigError(
		result.error.issues.map((issue) => {
			const name = issue.path.join(".") || "(root)";
			return issue.code === "invalid_type" && env[name] === undefined
				? `${name}: required`
				: `${name}: ${issue.message}`;
		}),
	);
}

/**
 * Like `loadConfig`, but prints the problems and exits the process.
 * Meant for service entry points.
 */
export function loadConfigOrExit<Schema extends z.ZodObject>(
	schema: Schema,
	env: Record<string, string | undefined> = process.env,
): z.infer<Schema> {
	try {
		return loadConfig(schema, env);
	} catch (error) {
		if (error instanceof ConfigError) {
			console.error(error.message);
			process.exit(1);
		}
		throw error;
	}
}
