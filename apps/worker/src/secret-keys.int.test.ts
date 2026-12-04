import { randomUUID } from "node:crypto";
import { type DeploymentStatus, deployments, projects } from "@petri/database";
import { useTestDatabase } from "@petri/database/testing";
import { SecretBox, secretKeyId } from "@petri/deployment-core";
import { describe, expect, test } from "vitest";
import { missingSecretKeys } from "./secret-keys.ts";

const db = useTestDatabase();
const oldKey = Buffer.alloc(32, 1);
const newKey = Buffer.alloc(32, 2);

async function withSecret(
	key: Buffer,
	status: DeploymentStatus = "ready",
): Promise<string> {
	const [project] = await db
		.insert(projects)
		.values({ name: "Demo", slug: `demo-${randomUUID().slice(0, 8)}` })
		.returning();
	const [row] = await db
		.insert(deployments)
		.values({
			projectId: project?.id as string,
			name: "main",
			subdomain: `d-${randomUUID().slice(0, 8)}`,
			source: { type: "zip", uploadId: randomUUID() },
			lifecycleMode: "permanent",
			status,
			env: [
				{
					name: "A",
					secret: true,
					sealed: new SecretBox([key]).encrypt("A", "value"),
				},
			],
		})
		.returning();
	return row?.id as string;
}

describe("missingSecretKeys", () => {
	test("none without secrets, even without keys", async () => {
		expect(await missingSecretKeys(db, new SecretBox([]))).toEqual([]);
	});

	test("names the missing keys and the cultures that need them", async () => {
		const old = await withSecret(oldKey);
		const current = await withSecret(newKey);
		expect(await missingSecretKeys(db, new SecretBox([]))).toEqual(
			expect.arrayContaining([
				{ keyId: secretKeyId(oldKey), deploymentIds: [old] },
				{ keyId: secretKeyId(newKey), deploymentIds: [current] },
			]),
		);
		expect(await missingSecretKeys(db, new SecretBox([newKey]))).toEqual([
			{ keyId: secretKeyId(oldKey), deploymentIds: [old] },
		]);
		expect(
			await missingSecretKeys(db, new SecretBox([newKey, oldKey])),
		).toEqual([]);
	});

	test("deleted deployments don't count", async () => {
		await withSecret(oldKey, "deleted");
		expect(await missingSecretKeys(db, new SecretBox([newKey]))).toEqual([]);
	});
});
