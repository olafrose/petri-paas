import { describe, expect, test } from "vitest";
import { StepFailure } from "./app-runtime.ts";
import { ensureFreeSpace, freeBytes } from "./disk.ts";

const GB = 1024 ** 3;

describe("ensureFreeSpace", () => {
	test("lets a build start while every disk has room", async () => {
		await expect(
			ensureFreeSpace(["/", "/work"], 5 * GB, async () => 6 * GB),
		).resolves.toBeUndefined();
	});

	test("refuses it when one disk is almost full, saying how full", async () => {
		const free = async (path: string) =>
			path === "/work" ? 3.2 * GB : 50 * GB;
		const refused = ensureFreeSpace(["/", "/work"], 5 * GB, free);
		await expect(refused).rejects.toBeInstanceOf(StepFailure);
		await expect(refused).rejects.toThrow(
			"petri.'s disk is almost full (3.2 GB free; a build needs 5.0 GB)",
		);
	});

	test("measures a real filesystem", async () => {
		expect(await freeBytes("/")).toBeGreaterThan(0);
	});
});
