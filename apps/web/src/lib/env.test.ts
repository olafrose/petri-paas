import { expect, test } from "vitest";
import { emptyRow, envInput, rowsFrom } from "./env.ts";

test("stored secrets left empty keep their value; empty rows are left out", () => {
	const rows = rowsFrom([
		{ name: "GREETING", secret: false, value: "hello", service: null },
		{ name: "WEATHER_KEY", secret: true, value: null, service: null },
	]);
	expect(envInput([...rows, emptyRow()])).toEqual([
		{ name: "GREETING", value: "hello", secret: false },
		{ name: "WEATHER_KEY", secret: true },
	]);
});

test("a new value replaces a stored secret", () => {
	const [row] = rowsFrom([
		{ name: "WEATHER_KEY", secret: true, value: null, service: "api" },
	]);
	if (!row) throw new Error("no row");
	expect(envInput([{ ...row, value: "new" }])).toEqual([
		{ name: "WEATHER_KEY", value: "new", secret: true, service: "api" },
	]);
});

test("a new secret needs its value, which the API asks for", () => {
	expect(envInput([{ ...emptyRow(), name: " TOKEN ", secret: true }])).toEqual([
		{ name: "TOKEN", value: "", secret: true },
	]);
});
