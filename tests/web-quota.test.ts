import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { memoryPath } from "../src/runtime-paths.ts";
import { reserveWebQuota } from "../src/web-quota.ts";

const roots: string[] = [];
afterEach(async () => {
	await Promise.all(
		roots.splice(0).map((p) => rm(p, { recursive: true, force: true })),
	);
});
async function fixture() {
	const directory = await mkdtemp(join(tmpdir(), "quota-"));
	roots.push(directory);
	return directory;
}
test("concurrent reservations and restart cannot exceed the rolling quota", async () => {
	const directory = await fixture();
	let now = Date.parse("2026-10-24T12:00Z");
	const options = { directory, now: () => now, limit: 3 };
	const results = await Promise.allSettled(
		Array.from({ length: 8 }, () =>
			reserveWebQuota("brave", "test-key", options),
		),
	);
	expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(3);
	await expect(reserveWebQuota("brave", "test-key", options)).rejects.toThrow(
		"allowance exhausted",
	);
	now += 30 * 86400000;
	await expect(reserveWebQuota("brave", "test-key", options)).rejects.toThrow();
	now += 2 * 86400000;
	await reserveWebQuota("brave", "test-key", options);
});
test("an orphaned legacy lock does not strand previously recorded usage", async () => {
	const directory = await fixture();
	const key = "other-key";
	const path = join(
		directory,
		`brave-${createHash("sha256").update(key).digest("hex").slice(0, 24)}.json`,
	);
	await writeFile(path, "damaged");
	await expect(reserveWebQuota("brave", key, { directory })).rejects.toThrow();
	expect(await readFile(path, "utf8")).toBe("damaged");
	await rm(path);
	await writeFile(`${path}.lock`, "");
	const now = Date.parse("2026-10-24T12:00Z");
	await writeFile(path, JSON.stringify([{ at: now, count: 1 }]));
	const options = { directory, limit: 2, now: () => now };
	await reserveWebQuota("brave", key, options);
	await expect(reserveWebQuota("brave", key, options)).rejects.toThrow(
		"allowance exhausted",
	);
});
test("provider resources have independent budgets for the same account key", async () => {
	const directory = await fixture();
	const options = { directory, limit: 1 };
	await reserveWebQuota("browserbase-fetch", "key", options);
	await reserveWebQuota("browserbase-session", "key", options);
	await expect(
		reserveWebQuota("browserbase-fetch", "key", options),
	).rejects.toThrow();
});
test("an empty WEB_QUOTA_DIR falls back to the default quota root", async () => {
	const previous = process.env.WEB_QUOTA_DIR;
	try {
		const key = "blank-directory-key";
		await reserveWebQuota("brave", key, {
			directory: memoryPath("web-quotas"),
			limit: 1,
		});
		for (const value of ["", "   "]) {
			process.env.WEB_QUOTA_DIR = value;
			await expect(reserveWebQuota("brave", key, { limit: 1 })).rejects.toThrow(
				"allowance exhausted",
			);
		}
	} finally {
		if (previous === undefined) delete process.env.WEB_QUOTA_DIR;
		else process.env.WEB_QUOTA_DIR = previous;
	}
});

test("multiple processes reserve from the same rolling ledger", async () => {
	const directory = await fixture();
	const modulePath = new URL("../src/web-quota.ts", import.meta.url).href;
	const script = `
		const { reserveWebQuota } = await import(${JSON.stringify(modulePath)});
		try {
			await reserveWebQuota("brave", "shared-quota", {
				directory: ${JSON.stringify(directory)}, limit: 2,
			});
		} catch (error) {
			process.exit(error.message.includes("allowance exhausted") ? 2 : 3);
		}
	`;
	const results = await Promise.all(
		Array.from(
			{ length: 4 },
			() => Bun.spawn([process.execPath, "-e", script]).exited,
		),
	);
	expect(results.sort()).toEqual([0, 0, 2, 2]);
});
