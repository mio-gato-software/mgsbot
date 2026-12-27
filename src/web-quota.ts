import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { closeSync, openSync, readFileSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { alertOwner } from "./alerts.ts";
import { unwrapVersioned } from "./memory/versioning.ts";
import {
	abortableDelay,
	currentOperationSignal,
} from "./operation-deadline.ts";
import { withPersistenceLock } from "./persistence-coordination.ts";
import { memoryPath } from "./runtime-paths.ts";
import { isFileNotFound } from "./utils.ts";

const DAY = 86400000;
const WINDOW = 31 * DAY;
const schema = z.array(
	z.object({
		at: z.number().finite().nonnegative(),
		count: z.number().int().positive(),
	}),
);
export type WebQuota = "brave" | "browserbase-fetch" | "browserbase-session";
// Reserve 20% of the published free allowance. Sessions reserve their entire
// server-enforced 60-second lifetime, including failures and lost responses.
const limits: Record<WebQuota, number> = {
	brave: 800,
	"browserbase-fetch": 800,
	"browserbase-session": 48,
};

function readLegacyLedger(path: string) {
	try {
		return schema.parse(
			unwrapVersioned(JSON.parse(readFileSync(path, "utf8"))),
		);
	} catch (error) {
		if (isFileNotFound(error)) return [];
		throw error;
	}
}

class AllowanceExhausted extends Error {}

/** SQLite releases transaction locks on process exit. Import each existing JSON ledger
 * in the first successful transaction, so an upgrade carries forward billed usage. */
export async function reserveWebQuota(
	provider: WebQuota,
	key: string,
	options: { directory?: string; now?: () => number; limit?: number } = {},
): Promise<void> {
	const configured = process.env.WEB_QUOTA_DIR;
	const directory =
		options.directory ??
		(configured?.trim() ? configured : memoryPath("web-quotas"));
	const fingerprint = createHash("sha256")
		.update(key)
		.digest("hex")
		.slice(0, 24);
	const ledger = `${provider}-${fingerprint}`;
	const path = join(directory, "quotas.sqlite");
	const signal = currentOperationSignal();
	signal?.throwIfAborted();
	await mkdir(directory, { recursive: true });
	for (let attempt = 0; ; attempt++) {
		try {
			await withPersistenceLock(async () => {
				signal?.throwIfAborted();
				closeSync(openSync(path, "a", 0o600));
				const db = new Database(path, { strict: true });
				try {
					db.transaction(() => {
						db.run(
							"CREATE TABLE IF NOT EXISTS quota (ledger TEXT PRIMARY KEY, entries TEXT NOT NULL)",
						);
						const row = db
							.query<{ entries: string }, [string]>(
								"SELECT entries FROM quota WHERE ledger = ?",
							)
							.get(ledger);
						const now = (options.now ?? Date.now)();
						const saved = row
							? schema.parse(JSON.parse(row.entries))
							: readLegacyLedger(join(directory, `${ledger}.json`));
						const entries = saved.filter((entry) => entry.at > now - WINDOW);
						if (
							entries.reduce((total, entry) => total + entry.count, 0) >=
							(options.limit ?? limits[provider])
						) {
							throw new AllowanceExhausted(
								`Local ${provider} rolling 31-day allowance exhausted`,
							);
						}
						const endOfDay = (Math.floor(now / DAY) + 1) * DAY - 1;
						const existing = entries.find((entry) => entry.at === endOfDay);
						if (existing) existing.count++;
						else entries.push({ at: endOfDay, count: 1 });
						db.run(
							"INSERT INTO quota VALUES (?, ?) ON CONFLICT(ledger) DO UPDATE SET entries = excluded.entries",
							[ledger, JSON.stringify(entries)],
						);
					}).immediate();
				} finally {
					db.close();
				}
			});
			return;
		} catch (error) {
			signal?.throwIfAborted();
			if (error instanceof AllowanceExhausted) throw error;
			if (
				error instanceof Error &&
				"code" in error &&
				error.code === "SQLITE_BUSY" &&
				attempt < 4
			) {
				await abortableDelay(25 * 2 ** attempt, signal);
				continue;
			}
			void alertOwner(
				"web-quota-storage",
				"Web query quota could not be recorded; the provider call was skipped.",
			);
			throw error;
		}
	}
}
