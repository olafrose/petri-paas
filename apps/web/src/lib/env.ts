import type { EnvEntry, EnvEntryInput } from "@petri/contracts";

/** One row of the settings editor. */
export interface EnvRow {
	/** Stable across edits, for React. */
	key: string;
	name: string;
	value: string;
	secret: boolean;
	/** A secret that is already set: left empty, it keeps its value. */
	stored: boolean;
	/** A Compose app's service it is for; "" for all. */
	service: string;
}

let next = 0;
const newKey = () => `row-${++next}`;

export function emptyRow(): EnvRow {
	return {
		key: newKey(),
		name: "",
		value: "",
		secret: false,
		stored: false,
		service: "",
	};
}

/** Rows for the settings the API shows (secrets without their value). */
export function rowsFrom(env: readonly EnvEntry[]): EnvRow[] {
	return env.map((entry) => ({
		key: newKey(),
		name: entry.name,
		value: entry.value ?? "",
		secret: entry.secret,
		stored: entry.secret,
		service: entry.service ?? "",
	}));
}

/**
 * The settings to send. Empty rows are left out; a stored secret left
 * empty keeps its value. Names are trimmed, values are sent as typed.
 */
export function envInput(rows: readonly EnvRow[]): EnvEntryInput[] {
	return rows
		.filter((row) => row.name.trim() !== "" || row.value !== "")
		.map((row) => {
			const name = row.name.trim();
			const service = row.service ? { service: row.service } : {};
			if (row.secret && row.stored && row.value === "") {
				return { name, secret: true, ...service };
			}
			return { name, value: row.value, secret: row.secret, ...service };
		});
}
