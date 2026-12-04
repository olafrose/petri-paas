import { randomUUID } from "node:crypto";
import {
	type DeploymentStatus,
	deployments,
	projects,
	type StoredEnvEntry,
} from "@petri/database";
import { useTestDatabase } from "@petri/database/testing";
import { SecretBox, sealedKeyId, secretKeyId } from "@petri/deployment-core";
import { eq } from "drizzle-orm";
import { expect, test } from "vitest";
import { reencryptSecrets } from "./reencrypt.ts";

const db = useTestDatabase();
const oldKey = Buffer.alloc(32, 1);
const newKey = Buffer.alloc(32, 2);

async function deployment(env: StoredEnvEntry[], status: DeploymentStatus) {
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
			env,
		})
		.returning();
	return row?.id as string;
}

async function envOf(id: string) {
	const [row] = await db
		.select({ env: deployments.env, revision: deployments.envRevision })
		.from(deployments)
		.where(eq(deployments.id, id));
	return row;
}

test("moves secrets to the first key, leaving values and the rest alone", async () => {
	const old = new SecretBox([oldKey]);
	const env: StoredEnvEntry[] = [
		{ name: "PLAIN", secret: false, value: "x" },
		{ name: "A", secret: true, sealed: old.encrypt("A", "value-a") },
	];
	const ready = await deployment(env, "ready");
	const deleted = await deployment(env, "deleted");

	const box = new SecretBox([newKey, oldKey]);
	expect(await reencryptSecrets(db, box)).toEqual({
		deployments: 1,
		secrets: 1,
	});
	const after = await envOf(ready);
	expect(after?.revision).toBe(0);
	const [plain, secret] = after?.env ?? [];
	expect(plain).toEqual(env[0]);
	if (!secret?.secret) throw new Error("not a secret");
	expect(sealedKeyId(secret.sealed)).toBe(secretKeyId(newKey));
	expect(new SecretBox([newKey]).decrypt("A", secret.sealed)).toBe("value-a");
	expect((await envOf(deleted))?.env).toEqual(env);

	// Nothing left to do.
	expect(await reencryptSecrets(db, box)).toEqual({
		deployments: 0,
		secrets: 0,
	});
});
