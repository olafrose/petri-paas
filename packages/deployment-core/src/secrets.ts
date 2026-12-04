import {
	createCipheriv,
	createDecipheriv,
	createHash,
	randomBytes,
} from "node:crypto";

/*
 * Secret settings of apps, encrypted at rest with AES-256-GCM. The keys
 * come from the configuration (SECRETS_KEY): the first encrypts, all of
 * them decrypt, so a new key can be put in front and the old ones kept
 * until the secrets are encrypted again (`pnpm secrets:reencrypt`).
 *
 * A sealed value is `v1:<key id>:<iv>:<ciphertext and tag>`, base64url.
 * The key id is the start of the key's SHA-256: it tells which key a
 * value needs without revealing the key. The setting's name is
 * authenticated with it, so a value can't be moved to another name.
 */

const VERSION = "v1";
const IV_BYTES = 12;
const TAG_BYTES = 16;
export const SECRET_KEY_BYTES = 32;

/** A sealed value names a key that isn't configured. */
export class UnknownSecretKeyError extends Error {
	readonly keyId: string;

	constructor(keyId: string) {
		super(
			`A secret was encrypted with key ${keyId}, which SECRETS_KEY doesn't contain`,
		);
		this.name = "UnknownSecretKeyError";
		this.keyId = keyId;
	}
}

/** The short, public id of a key. */
export function secretKeyId(key: Buffer): string {
	return createHash("sha256").update(key).digest("hex").slice(0, 8);
}

/** The key id a sealed value needs, or null if it isn't one. */
export function sealedKeyId(sealed: string): string | null {
	const [version, keyId] = sealed.split(":");
	return version === VERSION && keyId ? keyId : null;
}

export class SecretBox {
	readonly #keys: Map<string, Buffer>;
	readonly #current: { id: string; key: Buffer } | undefined;

	/** The first key encrypts; all of them decrypt. None: nothing does. */
	constructor(keys: readonly Buffer[]) {
		for (const key of keys) {
			if (key.length !== SECRET_KEY_BYTES) {
				throw new Error(`Secret keys must be ${SECRET_KEY_BYTES} bytes`);
			}
		}
		this.#keys = new Map(keys.map((key) => [secretKeyId(key), key]));
		const [first] = keys;
		this.#current = first && { id: secretKeyId(first), key: first };
	}

	/** Whether a key is configured, so secrets can be stored. */
	get canEncrypt(): boolean {
		return this.#current !== undefined;
	}

	/** The id of the key new secrets are encrypted with. */
	get currentKeyId(): string | null {
		return this.#current?.id ?? null;
	}

	knows(keyId: string): boolean {
		return this.#keys.has(keyId);
	}

	encrypt(name: string, value: string): string {
		if (!this.#current) throw new Error("No secret key configured");
		const iv = randomBytes(IV_BYTES);
		const cipher = createCipheriv("aes-256-gcm", this.#current.key, iv);
		cipher.setAAD(Buffer.from(name, "utf8"));
		const encrypted = Buffer.concat([
			cipher.update(value, "utf8"),
			cipher.final(),
			cipher.getAuthTag(),
		]);
		return [
			VERSION,
			this.#current.id,
			iv.toString("base64url"),
			encrypted.toString("base64url"),
		].join(":");
	}

	/** Throws UnknownSecretKeyError, or Node's error if it was altered. */
	decrypt(name: string, sealed: string): string {
		const [version, keyId, iv, data] = sealed.split(":");
		if (version !== VERSION || !keyId || !iv || !data) {
			throw new Error("Not a sealed secret");
		}
		const key = this.#keys.get(keyId);
		if (!key) throw new UnknownSecretKeyError(keyId);
		const bytes = Buffer.from(data, "base64url");
		const decipher = createDecipheriv(
			"aes-256-gcm",
			key,
			Buffer.from(iv, "base64url"),
		);
		decipher.setAAD(Buffer.from(name, "utf8"));
		decipher.setAuthTag(bytes.subarray(bytes.length - TAG_BYTES));
		return Buffer.concat([
			decipher.update(bytes.subarray(0, bytes.length - TAG_BYTES)),
			decipher.final(),
		]).toString("utf8");
	}
}

/** Shorter values are left alone: masking them would garble the output. */
export const MIN_MASKED_LENGTH = 6;

/** Replaces each secret value in the text with `***`. */
export function maskSecrets(text: string, values: readonly string[]): string {
	// Longest first: a secret that contains another is masked whole.
	const masked = values
		.filter((value) => value.length >= MIN_MASKED_LENGTH)
		.sort((a, b) => b.length - a.length);
	let result = text;
	for (const value of masked) result = result.replaceAll(value, "***");
	return result;
}
