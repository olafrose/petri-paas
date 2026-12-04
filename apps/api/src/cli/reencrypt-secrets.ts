// Encrypts the apps' secrets again with the first key of SECRETS_KEY,
// after a new key was put in front of the old ones:
//   pnpm secrets:reencrypt
// Then the old keys can be removed from SECRETS_KEY.
import { databaseSchema, loadConfigOrExit, secretsSchema } from "@petri/config";
import { createDatabase, migrateDatabase } from "@petri/database";
import { SecretBox } from "@petri/deployment-core";
import { reencryptSecrets } from "../secrets/reencrypt.ts";

const config = loadConfigOrExit(databaseSchema.extend(secretsSchema.shape));
const box = new SecretBox(config.SECRETS_KEY);
if (!box.canEncrypt) {
	console.error("SECRETS_KEY is not set.");
	process.exit(1);
}

const db = createDatabase(config.DATABASE_URL);
try {
	await migrateDatabase(db);
	const changed = await reencryptSecrets(db, box);
	console.log(
		`${changed.secrets} secret(s) of ${changed.deployments} culture(s) encrypted with key ${box.currentKeyId}.`,
	);
	if (config.SECRETS_KEY.length > 1) {
		console.log(
			"The other keys in SECRETS_KEY are no longer needed; remove them and restart the API and worker.",
		);
	}
} catch (error) {
	console.error((error as Error).message);
	process.exitCode = 1;
} finally {
	await db.$client.end();
}
