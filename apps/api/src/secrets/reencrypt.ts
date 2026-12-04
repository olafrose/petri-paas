import {
	type Database,
	deployments,
	type StoredEnvEntry,
	withTransaction,
} from "@petri/database";
import { type SecretBox, sealedKeyId } from "@petri/deployment-core";
import { eq, ne } from "drizzle-orm";

/**
 * Encrypts every stored secret that isn't sealed with the current key
 * (the first of SECRETS_KEY) again with it, so the old keys can go.
 * Values don't change, so apps need no restart. Deleted deployments
 * never start again and are left alone. Returns how many were changed.
 */
export async function reencryptSecrets(
	db: Database,
	box: SecretBox,
): Promise<{ deployments: number; secrets: number }> {
	const current = box.currentKeyId;
	if (!current) throw new Error("SECRETS_KEY is not set");
	const rows = await db
		.select({ id: deployments.id })
		.from(deployments)
		.where(ne(deployments.status, "deleted"));
	const changed = { deployments: 0, secrets: 0 };
	for (const { id } of rows) {
		await withTransaction(db, async (tx) => {
			const [row] = await tx
				.select({ env: deployments.env })
				.from(deployments)
				.where(eq(deployments.id, id))
				.for("update");
			if (!row) return;
			let count = 0;
			const env = row.env.map((entry): StoredEnvEntry => {
				if (!entry.secret || sealedKeyId(entry.sealed) === current) {
					return entry;
				}
				count++;
				const value = box.decrypt(entry.name, entry.sealed);
				return { ...entry, sealed: box.encrypt(entry.name, value) };
			});
			if (count === 0) return;
			await tx.update(deployments).set({ env }).where(eq(deployments.id, id));
			changed.deployments++;
			changed.secrets += count;
		});
	}
	return changed;
}
