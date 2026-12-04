import { type Database, deployments } from "@petri/database";
import { envKeyIds, type SecretBox } from "@petri/deployment-core";
import { ne } from "drizzle-orm";

/**
 * Keys that stored secrets were encrypted with but the box doesn't have,
 * each with the deployments whose secrets need it. Deleted deployments
 * never start again; they don't count.
 */
export async function missingSecretKeys(
	db: Database,
	box: SecretBox,
): Promise<{ keyId: string; deploymentIds: string[] }[]> {
	const rows = await db
		.select({ id: deployments.id, env: deployments.env })
		.from(deployments)
		.where(ne(deployments.status, "deleted"));
	const missing = new Map<string, string[]>();
	for (const row of rows) {
		for (const keyId of envKeyIds(row.env)) {
			if (box.knows(keyId)) continue;
			missing.set(keyId, [...(missing.get(keyId) ?? []), row.id]);
		}
	}
	return [...missing].map(([keyId, deploymentIds]) => ({
		keyId,
		deploymentIds,
	}));
}
