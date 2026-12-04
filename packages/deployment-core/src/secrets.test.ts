import { randomBytes } from "node:crypto";
import { describe, expect, test } from "vitest";
import {
	describeEnvChange,
	EnvInputError,
	envKeyIds,
	openEnv,
	sealEnv,
	visibleEnv,
} from "./env.ts";
import {
	maskSecrets,
	SecretBox,
	sealedKeyId,
	secretKeyId,
	UnknownSecretKeyError,
} from "./secrets.ts";

const key = () => randomBytes(32);

describe("SecretBox", () => {
	test("decrypts what it encrypted, without the value in the sealed form", () => {
		const box = new SecretBox([key()]);
		const sealed = box.encrypt("API_KEY", "s3cret-value");
		expect(sealed).not.toContain("s3cret");
		expect(box.decrypt("API_KEY", sealed)).toBe("s3cret-value");
	});

	test("encrypts the same value differently each time", () => {
		const box = new SecretBox([key()]);
		expect(box.encrypt("A", "same")).not.toBe(box.encrypt("A", "same"));
	});

	test("refuses a value moved to another name", () => {
		const box = new SecretBox([key()]);
		const sealed = box.encrypt("API_KEY", "value");
		expect(() => box.decrypt("OTHER", sealed)).toThrow();
	});

	test("refuses an altered value", () => {
		const box = new SecretBox([key()]);
		const sealed = box.encrypt("A", "value");
		const last = sealed.at(-2) === "A" ? "B" : "A";
		const altered = `${sealed.slice(0, -2)}${last}${sealed.at(-1)}`;
		expect(() => box.decrypt("A", altered)).toThrow();
	});

	test("the first key encrypts; the others still decrypt", () => {
		const [newKey, oldKey] = [key(), key()];
		const sealedBefore = new SecretBox([oldKey]).encrypt("A", "old");
		const box = new SecretBox([newKey, oldKey]);
		expect(box.decrypt("A", sealedBefore)).toBe("old");
		expect(sealedKeyId(box.encrypt("A", "new"))).toBe(secretKeyId(newKey));
		expect(box.currentKeyId).toBe(secretKeyId(newKey));
	});

	test("names a key it doesn't have", () => {
		const sealed = new SecretBox([key()]).encrypt("A", "value");
		const other = new SecretBox([key()]);
		expect(() => other.decrypt("A", sealed)).toThrow(UnknownSecretKeyError);
		expect(other.knows(sealedKeyId(sealed) ?? "")).toBe(false);
	});

	test("without keys, it can't encrypt", () => {
		const box = new SecretBox([]);
		expect(box.canEncrypt).toBe(false);
		expect(() => box.encrypt("A", "value")).toThrow();
	});

	test("refuses keys of the wrong size", () => {
		expect(() => new SecretBox([randomBytes(16)])).toThrow(/32 bytes/);
	});
});

describe("maskSecrets", () => {
	test("replaces each secret, the longest first", () => {
		expect(
			maskSecrets("key=abcdef and abcdefgh!", ["abcdef", "abcdefgh"]),
		).toBe("key=*** and ***!");
	});

	test("leaves short values alone", () => {
		expect(maskSecrets("on 1234 off", ["1234"])).toBe("on 1234 off");
	});
});

describe("settings", () => {
	const box = new SecretBox([key()]);

	test("seals secrets and keeps plain values", () => {
		const stored = sealEnv(
			[
				{ name: "GREETING", value: "hello", secret: false },
				{ name: "API_KEY", value: "s3cret-value", secret: true },
			],
			[],
			box,
		);
		expect(stored[0]).toEqual({
			name: "GREETING",
			secret: false,
			value: "hello",
		});
		expect(JSON.stringify(stored)).not.toContain("s3cret");
		expect(openEnv(stored, box)).toEqual({
			env: { GREETING: "hello", API_KEY: "s3cret-value" },
			secrets: ["s3cret-value"],
		});
		expect(visibleEnv(stored)).toEqual([
			{ name: "GREETING", secret: false, value: "hello", service: null },
			{ name: "API_KEY", secret: true, value: null, service: null },
		]);
		expect(envKeyIds(stored)).toEqual([box.currentKeyId]);
	});

	test("a secret without a value keeps the stored one", () => {
		const before = sealEnv(
			[{ name: "API_KEY", value: "s3cret-value", secret: true }],
			[],
			box,
		);
		const after = sealEnv(
			[
				{ name: "API_KEY", secret: true },
				{ name: "MODE", value: "demo", secret: false },
			],
			before,
			box,
		);
		expect(after[0]).toBe(before[0]);
		expect(describeEnvChange(before, after)).toBe("Settings added MODE");
	});

	test.each([
		[{ name: "A", secret: false }, "A: a value is required"],
		[{ name: "A", secret: true }, "only a secret that is already set"],
	])("refuses %j", (entry, message) => {
		expect(() => sealEnv([entry], [], box)).toThrow(message);
	});

	test("a plain value that was a secret doesn't keep it", () => {
		const before = sealEnv([{ name: "A", value: "x", secret: false }], [], box);
		expect(() => sealEnv([{ name: "A", secret: true }], before, box)).toThrow(
			EnvInputError,
		);
	});

	test("without a key, secrets are refused with a reason", () => {
		expect(() =>
			sealEnv([{ name: "A", value: "x", secret: true }], [], new SecretBox([])),
		).toThrow(/SECRETS_KEY/);
	});

	test("the history names what changed, never values", () => {
		const before = sealEnv(
			[
				{ name: "KEEP", value: "same", secret: false },
				{ name: "EDIT", value: "old", secret: false },
				{ name: "DROP", value: "gone", secret: false },
			],
			[],
			box,
		);
		const after = sealEnv(
			[
				{ name: "KEEP", value: "same", secret: false },
				{ name: "EDIT", value: "new", secret: false },
				{ name: "NEW", value: "s3cret-value", secret: true },
			],
			before,
			box,
		);
		expect(describeEnvChange(before, after)).toBe(
			"Settings added NEW; changed EDIT; removed DROP",
		);
	});

	test("a service's own settings win over those for all", () => {
		const stored = sealEnv(
			[
				{ name: "MODE", value: "demo", secret: false },
				{ name: "MODE", value: "api-demo", secret: false, service: "api" },
				{
					name: "DB_PASSWORD",
					value: "s3cret-value",
					secret: true,
					service: "db",
				},
			],
			[],
			box,
		);
		expect(openEnv(stored, box, "api")).toEqual({
			env: { MODE: "api-demo" },
			secrets: [],
		});
		expect(openEnv(stored, box, "db")).toEqual({
			env: { MODE: "demo", DB_PASSWORD: "s3cret-value" },
			secrets: ["s3cret-value"],
		});
		expect(openEnv(stored, box)).toEqual({
			env: { MODE: "demo" },
			secrets: [],
		});
		expect(visibleEnv(stored)[2]).toEqual({
			name: "DB_PASSWORD",
			secret: true,
			value: null,
			service: "db",
		});
	});

	test("a secret is kept per service, and named with it", () => {
		const before = sealEnv(
			[{ name: "TOKEN", value: "s3cret-value", secret: true, service: "api" }],
			[],
			box,
		);
		expect(() =>
			sealEnv([{ name: "TOKEN", secret: true, service: "web" }], before, box),
		).toThrow("TOKEN (web): a value is required");
		const after = sealEnv(
			[
				{ name: "TOKEN", secret: true, service: "api" },
				{ name: "TOKEN", value: "other-value", secret: true, service: "web" },
			],
			before,
			box,
		);
		expect(after[0]).toBe(before[0]);
		expect(describeEnvChange(before, after)).toBe("Settings added TOKEN (web)");
	});
});
