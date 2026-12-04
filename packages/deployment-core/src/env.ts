import type { StoredEnvEntry } from "@petri/database";
import { type SecretBox, sealedKeyId } from "./secrets.ts";

/*
 * An app's settings: environment variables of its container, set per
 * deployment. Secrets are stored sealed (SecretBox), shown to nobody,
 * and decrypted only by the worker, to create the container.
 */

/** A setting as the owner sends it (see the contracts' `envEntryInput`). */
export interface EnvInput {
	name: string;
	/** Omitted for a secret that is already set: it keeps its value. */
	value?: string | undefined;
	secret: boolean;
	/** Only for this service of a Compose app. */
	service?: string | undefined;
}

/** Tells settings apart: a name may be set once per service. */
const keyOf = (entry: { name: string; service?: string | undefined }) =>
	`${entry.service ?? ""}/${entry.name}`;

/** How the history and messages name a setting. */
const label = (entry: { name: string; service?: string | undefined }) =>
	entry.service ? `${entry.name} (${entry.service})` : entry.name;

/** Settings that can't be stored as given; the message is for the owner. */
export class EnvInputError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "EnvInputError";
	}
}

/**
 * The settings to store: new secrets sealed, secrets sent without a
 * value kept from `existing`.
 */
export function sealEnv(
	input: readonly EnvInput[],
	existing: readonly StoredEnvEntry[],
	box: SecretBox,
): StoredEnvEntry[] {
	return input.map((entry): StoredEnvEntry => {
		const service = entry.service ? { service: entry.service } : {};
		if (!entry.secret) {
			if (entry.value === undefined) {
				throw new EnvInputError(`${label(entry)}: a value is required`);
			}
			return {
				name: entry.name,
				secret: false,
				value: entry.value,
				...service,
			};
		}
		if (entry.value === undefined) {
			const kept = existing.find((stored) => keyOf(stored) === keyOf(entry));
			if (!kept?.secret) {
				throw new EnvInputError(
					`${label(entry)}: a value is required (only a secret that is already set keeps its value)`,
				);
			}
			return kept;
		}
		if (!box.canEncrypt) {
			throw new EnvInputError(
				"Secrets can't be stored: the server has no SECRETS_KEY. Ask its owner to set one, or send the value without `secret`.",
			);
		}
		return {
			name: entry.name,
			secret: true,
			sealed: box.encrypt(entry.name, entry.value),
			...service,
		};
	});
}

/** The settings as anyone allowed to see the deployment may: no secrets. */
export function visibleEnv(entries: readonly StoredEnvEntry[]) {
	return entries.map((entry) => ({
		name: entry.name,
		secret: entry.secret,
		value: entry.secret ? null : entry.value,
		service: entry.service ?? null,
	}));
}

/**
 * The container's environment, and the secret values in it (to mask in
 * the app's output). Throws if a secret can't be decrypted.
 *
 * For a service of a Compose app: the settings for all services, then
 * its own, which win. Without `service`, those of all services only.
 */
export function openEnv(
	entries: readonly StoredEnvEntry[],
	box: SecretBox,
	service?: string,
): { env: Record<string, string>; secrets: string[] } {
	const env: Record<string, string> = {};
	const secrets: string[] = [];
	const forService = [
		...entries.filter((entry) => !entry.service),
		...entries.filter((entry) => service && entry.service === service),
	];
	for (const entry of forService) {
		if (entry.secret) {
			const value = box.decrypt(entry.name, entry.sealed);
			env[entry.name] = value;
			secrets.push(value);
		} else {
			env[entry.name] = entry.value;
		}
	}
	return { env, secrets };
}

/** The keys these settings' secrets were sealed with. */
export function envKeyIds(entries: readonly StoredEnvEntry[]): string[] {
	const ids = new Set<string>();
	for (const entry of entries) {
		if (!entry.secret) continue;
		ids.add(sealedKeyId(entry.sealed) ?? "(unreadable)");
	}
	return [...ids];
}

/** What a change did, by name, for the history: never values. */
export function describeEnvChange(
	before: readonly StoredEnvEntry[],
	after: readonly StoredEnvEntry[],
): string {
	const old = new Map(before.map((entry) => [keyOf(entry), entry]));
	const now = new Map(after.map((entry) => [keyOf(entry), entry]));
	const added = after.filter((e) => !old.has(keyOf(e))).map(label);
	const removed = before.filter((e) => !now.has(keyOf(e))).map(label);
	const changed = after
		.filter((entry) => {
			const previous = old.get(keyOf(entry));
			return previous && JSON.stringify(previous) !== JSON.stringify(entry);
		})
		.map(label);
	const parts = [
		added.length > 0 && `added ${added.join(", ")}`,
		changed.length > 0 && `changed ${changed.join(", ")}`,
		removed.length > 0 && `removed ${removed.join(", ")}`,
	].filter(Boolean);
	return parts.length > 0
		? `Settings ${parts.join("; ")}`
		: "Settings saved unchanged";
}
