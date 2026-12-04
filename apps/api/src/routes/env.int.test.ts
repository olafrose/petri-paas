import type {
	Deployment,
	DeploymentEventList,
	ErrorResponse,
} from "@petri/contracts";
import { builds, type DeploymentStatus, deployments } from "@petri/database";
import { SecretBox } from "@petri/deployment-core";
import { eq } from "drizzle-orm";
import { describe, expect, test } from "vitest";
import { secretKey, useTestApp } from "../../test/app.ts";

const ctx = useTestApp();
const UNKNOWN_ID = "0190a0e0-0000-7000-8000-000000000000";
const SECRET = "s3cret-weather-key";

async function create(env?: unknown) {
	return ctx.inject({
		method: "POST",
		url: "/api/v1/deployments",
		payload: {
			project: "demo",
			source: {
				type: "git",
				repository: "https://github.com/example/demo",
				ref: "main",
			},
			...(env !== undefined && { env }),
		},
	});
}

async function deploymentIn(status: DeploymentStatus, env?: unknown) {
	const created = (await create(env)).json<Deployment>();
	await ctx.db
		.update(deployments)
		.set({ status })
		.where(eq(deployments.id, created.id));
	await ctx.db
		.update(builds)
		.set({ status: "succeeded" })
		.where(eq(builds.deploymentId, created.id));
	return created.id;
}

const put = (id: string, env: unknown) => ({
	method: "PUT" as const,
	url: `/api/v1/deployments/${id}/env`,
	payload: { env },
});

async function stored(id: string) {
	const [row] = await ctx.db
		.select({ env: deployments.env, revision: deployments.envRevision })
		.from(deployments)
		.where(eq(deployments.id, id));
	if (!row) throw new Error("no deployment");
	return row;
}

async function lastEvent(id: string) {
	const response = await ctx.inject({
		url: `/api/v1/deployments/${id}/events`,
	});
	return response.json<DeploymentEventList>().items.at(-1);
}

describe("settings on creation", () => {
	test("none by default", async () => {
		const body = (await create()).json<Deployment>();
		expect(body.env).toEqual([]);
		expect(body.envPending).toBe(false);
	});

	test("secrets are stored encrypted and never returned", async () => {
		const response = await create([
			{ name: "GREETING", value: "hello" },
			{ name: "WEATHER_KEY", value: SECRET, secret: true },
		]);
		expect(response.statusCode).toBe(201);
		const body = response.json<Deployment>();
		expect(body.env).toEqual([
			{ name: "GREETING", secret: false, value: "hello", service: null },
			{ name: "WEATHER_KEY", secret: true, value: null, service: null },
		]);
		expect(response.body).not.toContain(SECRET);

		const { env } = await stored(body.id);
		expect(JSON.stringify(env)).not.toContain(SECRET);
		const [, secret] = env;
		if (!secret?.secret) throw new Error("not stored as a secret");
		expect(
			new SecretBox([secretKey]).decrypt("WEATHER_KEY", secret.sealed),
		).toBe(SECRET);

		const listed = await ctx.inject({ url: "/api/v1/deployments" });
		expect(listed.body).not.toContain(SECRET);
		const events = await ctx.inject({
			url: `/api/v1/deployments/${body.id}/events`,
		});
		expect(events.body).not.toContain(SECRET);
	});

	test.each([
		[[{ name: "PORT", value: "3000" }], "set by petri."],
		[[{ name: "PETRI_X", value: "1" }], "set by petri."],
		[[{ name: "1ABC", value: "1" }], "environment variable name"],
		[
			[
				{ name: "A", value: "1" },
				{ name: "A", value: "2" },
			],
			"A is given twice",
		],
		[[{ name: "A" }], "A: a value is required"],
		[[{ name: "A", secret: true }], "already set"],
		[[{ name: "A", value: "x".repeat(65 * 1024) }], ""],
		[
			Array.from({ length: 101 }, (_, i) => ({ name: `A${i}`, value: "1" })),
			"",
		],
	])("refuses %#", async (env, message) => {
		const response = await create(env);
		expect(response.statusCode).toBe(400);
		expect(JSON.stringify(response.json<ErrorResponse>())).toContain(message);
	});
});

describe("PUT /deployments/:id/env", () => {
	test("replaces the settings, and a restart is pending", async () => {
		const id = await deploymentIn("ready", [{ name: "OLD", value: "1" }]);
		const response = await ctx.inject(
			put(id, [{ name: "NEW", value: "2", secret: false }]),
		);
		expect(response.statusCode).toBe(200);
		const body = response.json<Deployment>();
		expect(body.env).toEqual([
			{ name: "NEW", secret: false, value: "2", service: null },
		]);
		expect(body.envPending).toBe(true);
		expect(body.actions).toContain("restart");
		expect((await stored(id)).revision).toBe(1);
		expect(await lastEvent(id)).toMatchObject({
			type: "settings",
			message: "Settings added NEW; removed OLD",
			data: { names: ["NEW"], requestedBy: { type: "owner" } },
		});
	});

	test("the tag changes, so a follower sees it", async () => {
		const id = await deploymentIn("ready");
		const before = await ctx.inject({ url: `/api/v1/deployments/${id}` });
		const after = await ctx.inject(put(id, [{ name: "A", value: "1" }]));
		expect(after.headers.etag).not.toBe(before.headers.etag);
	});

	test("a secret without a value keeps its stored one", async () => {
		const id = await deploymentIn("ready", [
			{ name: "WEATHER_KEY", value: SECRET, secret: true },
		]);
		const [before] = (await stored(id)).env;
		const response = await ctx.inject(
			put(id, [
				{ name: "WEATHER_KEY", secret: true },
				{ name: "MODE", value: "demo" },
			]),
		);
		expect(response.statusCode).toBe(200);
		const [after] = (await stored(id)).env;
		expect(after).toEqual(before);
		expect(await lastEvent(id)).toMatchObject({
			message: "Settings added MODE",
		});
	});

	test("deploy:update may change them, deploy:read may not", async () => {
		const id = await deploymentIn("ready");
		const reader = await ctx.createKey(["deploy:read"]);
		const updater = await ctx.createKey(["deploy:update"]);
		const env = [{ name: "A", value: "1" }];
		expect((await ctx.withKey(reader.key, put(id, env))).statusCode).toBe(403);
		expect((await ctx.withKey(updater.key, put(id, env))).statusCode).toBe(200);
		expect((await ctx.anonymous(put(id, env))).statusCode).toBe(401);
	});

	test.each(["deleting", "deleted"] as const)("not when %s", async (status) => {
		const id = await deploymentIn(status);
		const response = await ctx.inject(put(id, []));
		expect(response.statusCode).toBe(409);
	});

	test("an unknown deployment is 404", async () => {
		const response = await ctx.inject(put(UNKNOWN_ID, []));
		expect(response.statusCode).toBe(404);
	});
});

describe("restart", () => {
	test("not while a build is queued or running", async () => {
		const id = await deploymentIn("ready");
		await ctx.db
			.update(builds)
			.set({ status: "running" })
			.where(eq(builds.deploymentId, id));
		const shown = await ctx.inject({ url: `/api/v1/deployments/${id}` });
		expect(shown.json<Deployment>().actions).not.toContain("restart");
		const response = await ctx.inject({
			method: "POST",
			url: `/api/v1/deployments/${id}/restart`,
		});
		expect(response.statusCode).toBe(409);
	});
});

describe("settings for one service of a Compose app", () => {
	test("are kept apart by service, and a secret keeps its value per service", async () => {
		const id = await deploymentIn("ready", [
			{ name: "TOKEN", value: SECRET, secret: true, service: "api" },
		]);
		const response = await ctx.inject(
			put(id, [
				{ name: "TOKEN", secret: true, service: "api" },
				{ name: "TOKEN", value: "for-the-web", service: "web" },
				{ name: "MODE", value: "demo" },
			]),
		);
		expect(response.statusCode).toBe(200);
		expect(response.json<Deployment>().env).toEqual([
			{ name: "TOKEN", secret: true, value: null, service: "api" },
			{ name: "TOKEN", secret: false, value: "for-the-web", service: "web" },
			{ name: "MODE", secret: false, value: "demo", service: null },
		]);
		const row = await stored(id);
		expect(
			new SecretBox([secretKey]).decrypt(
				"TOKEN",
				(row.env[0] as { sealed: string }).sealed,
			),
		).toBe(SECRET);
		expect((await lastEvent(id))?.message).toBe(
			"Settings added TOKEN (web), MODE",
		);
	});

	test("a name may be given once per service", async () => {
		const response = await ctx.inject(
			put(await deploymentIn("ready"), [
				{ name: "A", value: "1", service: "web" },
				{ name: "A", value: "2", service: "web" },
			]),
		);
		expect(response.statusCode).toBe(400);
		expect(JSON.stringify(response.json<ErrorResponse>())).toContain(
			"A is given twice for web",
		);
	});
});
