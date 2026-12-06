import { describe, expect, test } from "vitest";
import { KeyRateLimit } from "./rate-limit.ts";

describe("KeyRateLimit", () => {
	const setup = () => {
		let now = 1_000_000;
		const limiter = new KeyRateLimit(
			{ perMinute: 3, changesPerHour: 2 },
			() => now,
		);
		return { limiter, advance: (ms: number) => (now += ms) };
	};

	test("lets requests through up to the limit, then says how long to wait", () => {
		const { limiter, advance } = setup();
		for (let i = 0; i < 3; i++) expect(limiter.take("a", false)).toBeNull();
		advance(20_000);
		expect(limiter.take("a", false)).toBe(40);
		advance(40_000);
		expect(limiter.take("a", false)).toBeNull();
	});

	test("counts changes per hour on top", () => {
		const { limiter, advance } = setup();
		expect(limiter.take("a", true)).toBeNull();
		expect(limiter.take("a", true)).toBeNull();
		advance(60_000);
		expect(limiter.take("a", true)).toBe(3540);
		// Reading goes on.
		expect(limiter.take("a", false)).toBeNull();
		advance(3540_000);
		expect(limiter.take("a", true)).toBeNull();
	});

	test("keys don't share their limits", () => {
		const { limiter } = setup();
		for (let i = 0; i < 3; i++) limiter.take("a", false);
		expect(limiter.take("a", false)).not.toBeNull();
		expect(limiter.take("b", false)).toBeNull();
	});
});
