import { describe, expect, test } from "bun:test";
import { isFileNotFound, withRateLimitRetry, withRetry } from "../src/utils.ts";

describe("withRetry", () => {
	test("retries a transient connection error inside an SDK wrapper", async () => {
		const cause = Object.assign(new Error("connection reset"), {
			code: "ECONNRESET",
		});
		let attempts = 0;
		expect(
			await withRetry(
				async () => {
					if (++attempts === 1) throw new Error("Connection error", { cause });
					return "ok";
				},
				2,
				1,
			),
		).toBe("ok");
		expect(attempts).toBe(2);
	});

	test("media retry requires a confirmed rate limit", async () => {
		let calls = 0;
		const error = Object.assign(new Error("503 or 429"), { status: 503 });
		await expect(
			withRateLimitRetry(async () => {
				calls++;
				throw error;
			}),
		).rejects.toBe(error);
		expect(calls).toBe(1);
		expect(
			await withRateLimitRetry(async () => {
				if (++calls === 2)
					throw Object.assign(new Error("Rate limited"), { statusCode: 429 });
				return "ok";
			}),
		).toBe("ok");
		expect(calls).toBe(3);
	});
	for (const status of [429, 500, 502, 503, 504]) {
		test(`retries typed HTTP ${status} failures up to the shared limit`, async () => {
			let attempts = 0;
			const error = Object.assign(new Error("Provider unavailable"), {
				status,
			});
			await expect(
				withRetry(
					async () => {
						attempts++;
						throw error;
					},
					3,
					1,
				),
			).rejects.toBe(error);
			expect(attempts).toBe(3);
		});
	}

	test("an explicit permanent status overrides incidental retry numbers in the body", async () => {
		let attempts = 0;
		const error = Object.assign(new Error("Invalid resource 503"), {
			status: 400,
		});
		await expect(
			withRetry(
				async () => {
					attempts++;
					throw error;
				},
				3,
				1,
			),
		).rejects.toBe(error);
		expect(attempts).toBe(1);
	});
	test("returns result on first success", async () => {
		const result = await withRetry(() => Promise.resolve("ok"));
		expect(result).toBe("ok");
	});

	test("retries on 429 and succeeds", async () => {
		let attempt = 0;
		const result = await withRetry(
			() => {
				attempt++;
				if (attempt < 2) throw new Error("429 Too Many Requests");
				return Promise.resolve("ok");
			},
			3,
			10,
		);
		expect(result).toBe("ok");
		expect(attempt).toBe(2);
	});

	test("retries on 503 and succeeds", async () => {
		let attempt = 0;
		const result = await withRetry(
			() => {
				attempt++;
				if (attempt < 2) throw new Error("503 Service Unavailable");
				return Promise.resolve("ok");
			},
			3,
			10,
		);
		expect(result).toBe("ok");
		expect(attempt).toBe(2);
	});

	test("does not retry on non-retryable errors", async () => {
		let attempt = 0;
		try {
			await withRetry(
				() => {
					attempt++;
					throw new Error("400 Bad Request");
				},
				3,
				10,
			);
		} catch (err) {
			expect((err as Error).message).toBe("400 Bad Request");
		}
		expect(attempt).toBe(1);
	});

	test("throws after max attempts on retryable errors", async () => {
		let attempt = 0;
		try {
			await withRetry(
				() => {
					attempt++;
					throw new Error("429 Too Many Requests");
				},
				3,
				10,
			);
		} catch (err) {
			expect((err as Error).message).toBe("429 Too Many Requests");
		}
		expect(attempt).toBe(3);
	});

	test("uses exponential backoff timing", async () => {
		let attempt = 0;
		const start = Date.now();
		try {
			await withRetry(
				() => {
					attempt++;
					throw new Error("503 Service Unavailable");
				},
				3,
				50,
			);
		} catch {
			// expected
		}
		const elapsed = Date.now() - start;
		// First retry: 50ms, second retry: 100ms → total ~150ms
		expect(elapsed).toBeGreaterThanOrEqual(100);
		expect(attempt).toBe(3);
	});
});

describe("isFileNotFound", () => {
	test("returns true for ENOENT errors", () => {
		const err = new Error("not found") as NodeJS.ErrnoException;
		err.code = "ENOENT";
		expect(isFileNotFound(err)).toBe(true);
	});

	test("returns false for other error codes", () => {
		const err = new Error("permission denied") as NodeJS.ErrnoException;
		err.code = "EACCES";
		expect(isFileNotFound(err)).toBe(false);
	});

	test("returns false for errors without code", () => {
		expect(isFileNotFound(new Error("oops"))).toBe(false);
	});

	test("returns false for SyntaxError (corrupt JSON)", () => {
		expect(isFileNotFound(new SyntaxError("Unexpected token"))).toBe(false);
	});

	test("returns false for non-Error values", () => {
		expect(isFileNotFound("string error")).toBe(false);
		expect(isFileNotFound(null)).toBe(false);
		expect(isFileNotFound(undefined)).toBe(false);
	});
});
