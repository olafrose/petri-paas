/**
 * Counts an API key's requests in fixed windows, in memory (one API
 * process). A runaway assistant loop slows down instead of filling the
 * build queue and the disk; a working one never notices.
 */
export interface RateLimits {
	/** Requests of any kind, per minute. */
	perMinute: number;
	/** Changes (anything but GET and HEAD), per hour: they start builds. */
	changesPerHour: number;
}

export const DEFAULT_RATE_LIMITS: RateLimits = {
	perMinute: 600,
	changesPerHour: 60,
};

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

interface Window {
	start: number;
	count: number;
}

export class KeyRateLimit {
	readonly #limits: RateLimits;
	readonly #now: () => number;
	readonly #windows = new Map<string, Window>();

	constructor(limits = DEFAULT_RATE_LIMITS, now = Date.now) {
		this.#limits = limits;
		this.#now = now;
	}

	/**
	 * Counts one request of the key. Returns null if it may proceed, or
	 * the seconds until it may try again.
	 */
	take(keyId: string, change: boolean): number | null {
		const now = this.#now();
		this.#forgetOld(now);
		const all = this.#count(
			`all:${keyId}`,
			MINUTE,
			this.#limits.perMinute,
			now,
		);
		if (all !== null || !change) return all;
		return this.#count(
			`change:${keyId}`,
			HOUR,
			this.#limits.changesPerHour,
			now,
		);
	}

	#count(name: string, length: number, max: number, now: number) {
		let window = this.#windows.get(name);
		if (!window || now - window.start >= length) {
			window = { start: now, count: 0 };
			this.#windows.set(name, window);
		}
		if (window.count >= max) {
			return Math.ceil((window.start + length - now) / 1000);
		}
		window.count++;
		return null;
	}

	/** Windows of keys no longer in use; an hour is the longest. */
	#forgetOld(now: number) {
		if (this.#windows.size < 1000) return;
		for (const [name, window] of this.#windows) {
			if (now - window.start >= HOUR) this.#windows.delete(name);
		}
	}
}
