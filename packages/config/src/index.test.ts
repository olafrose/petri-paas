import { describe, expect, test } from "vitest";
import { z } from "zod";
import {
	ConfigError,
	commonSchema,
	databaseSchema,
	loadConfig,
	secretsSchema,
} from "./index.ts";

const schema = commonSchema.extend(databaseSchema.shape);

describe("loadConfig", () => {
	test("applies defaults", () => {
		const config = loadConfig(schema, {
			DATABASE_URL: "postgres://u:p@localhost:5432/petri",
		});
		expect(config).toEqual({
			NODE_ENV: "development",
			LOG_LEVEL: "info",
			DATABASE_URL: "postgres://u:p@localhost:5432/petri",
		});
	});

	test("accepts the postgresql:// scheme", () => {
		expect(
			loadConfig(databaseSchema, {
				DATABASE_URL: "postgresql://localhost/petri",
			}),
		).toEqual({
			DATABASE_URL: "postgresql://localhost/petri",
		});
	});

	test("reports missing variables as required", () => {
		expect(() => loadConfig(schema, {})).toThrow(ConfigError);
		try {
			loadConfig(schema, {});
		} catch (error) {
			expect((error as ConfigError).issues).toEqual(["DATABASE_URL: required"]);
		}
	});

	test("treats empty values as unset", () => {
		expect(
			loadConfig(schema, {
				DATABASE_URL: "postgres://localhost/petri",
				LOG_LEVEL: "",
			}).LOG_LEVEL,
		).toBe("info");
		expect(() => loadConfig(schema, { DATABASE_URL: "" })).toThrow(
			/DATABASE_URL: required/,
		);
	});

	test("rejects non-PostgreSQL URLs", () => {
		expect(() =>
			loadConfig(databaseSchema, { DATABASE_URL: "mysql://localhost/petri" }),
		).toThrow(/DATABASE_URL/);
	});

	test("rejects unknown enum values", () => {
		expect(() => loadConfig(commonSchema, { NODE_ENV: "staging" })).toThrow(
			/NODE_ENV/,
		);
	});

	test("never includes the value in the error", () => {
		const secret = "not-a-url-but-a-s3cret";
		try {
			loadConfig(
				z.object({ DATABASE_URL: databaseSchema.shape.DATABASE_URL }),
				{
					DATABASE_URL: secret,
				},
			);
			expect.unreachable();
		} catch (error) {
			expect((error as Error).message).toContain("DATABASE_URL");
			expect((error as Error).message).not.toContain(secret);
		}
	});
});

describe("SECRETS_KEY", () => {
	const first = Buffer.alloc(32, 1).toString("base64");
	const second = Buffer.alloc(32, 2).toString("base64");

	test("unset: no keys", () => {
		expect(loadConfig(secretsSchema, {}).SECRETS_KEY).toEqual([]);
	});

	test("a list of keys, in order", () => {
		const { SECRETS_KEY } = loadConfig(secretsSchema, {
			SECRETS_KEY: `${first}, ${second}`,
		});
		expect(SECRETS_KEY.map((key) => key[0])).toEqual([1, 2]);
	});

	test.each([
		Buffer.alloc(16).toString("base64"),
		"not base64 at all, but long enough to be 32 bytes!!",
	])(
		"refuses a key that isn't 32 bytes in base64, without showing it",
		(bad) => {
			try {
				loadConfig(secretsSchema, { SECRETS_KEY: `${first},${bad}` });
				expect.unreachable();
			} catch (error) {
				expect((error as ConfigError).issues).toEqual([
					"SECRETS_KEY: Key 2 is not 32 bytes in base64 (generate one with: openssl rand -base64 32)",
				]);
				expect((error as Error).message).not.toContain(bad);
			}
		},
	);
});
