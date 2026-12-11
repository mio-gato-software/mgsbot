import { Database } from "bun:sqlite";
import { closeSync, openSync } from "node:fs";
import type { Update } from "grammy/types";
import { memoryPath } from "./runtime-paths.ts";

export const INBOX_FILE = "update-inbox.sqlite";
const RECEIPT_MS = 48 * 60 * 60 * 1000;

// One polling process owns the inbox. Only pending rows retain Telegram content.
// A running handler may already have produced external effects when the process dies.
export class UpdateInbox {
	private readonly db: Database;
	constructor(
		private readonly botId: number,
		path = memoryPath(INBOX_FILE),
	) {
		closeSync(openSync(path, "a", 0o600));
		this.db = new Database(path);
		this.db.exec(`
   PRAGMA synchronous=FULL;
   PRAGMA secure_delete=ON;
   CREATE TABLE IF NOT EXISTS inbox (
    seq INTEGER PRIMARY KEY,
    bot INTEGER NOT NULL,
    id INTEGER NOT NULL,
    status TEXT NOT NULL,
    body TEXT,
    changed INTEGER NOT NULL,
    UNIQUE(bot,id)
   );
   CREATE INDEX IF NOT EXISTS inbox_changed ON inbox(changed);
  `);
	}
	recover(allowed: (u: Update) => boolean) {
		return this.db.transaction(() => {
			const interrupted = this.db
				.query(
					"UPDATE inbox SET status='uncertain', changed=? WHERE bot=? AND status='running'",
				)
				.run(Date.now(), this.botId).changes;
			const pending: Update[] = [];
			for (const row of this.db
				.query<{ body: string; id: number }, [number]>(
					"SELECT body,id FROM inbox WHERE bot=? AND status='pending' ORDER BY seq",
				)
				.all(this.botId)) {
				const update: Update = JSON.parse(row.body);
				if (update.update_id !== row.id)
					throw new Error("Invalid Telegram inbox record");
				if (allowed(update)) pending.push(update);
				else this.finish(row.id, "discarded");
			}
			return { pending, interrupted };
		})();
	}
	// Executed before getUpdates returns to grammY, which advances its offset immediately.
	admit(updates: Update[], allowed: (u: Update) => boolean) {
		if (!updates.length) return;
		return this.db.transaction(() => {
			this.db
				.query(
					"DELETE FROM inbox WHERE changed < ? AND status NOT IN ('pending','running')",
				)
				.run(Date.now() - RECEIPT_MS);
			for (const update of updates) {
				if (allowed(update))
					this.db
						.query(
							"INSERT INTO inbox(bot,id,status,body,changed) VALUES(?,?,'pending',?,?) ON CONFLICT(bot,id) DO NOTHING",
						)
						.run(
							this.botId,
							update.update_id,
							JSON.stringify(update),
							Date.now(),
						);
			}
		})();
	}
	start(id: number) {
		return (
			this.db
				.query(
					"UPDATE inbox SET status='running',body=NULL,changed=? WHERE bot=? AND id=? AND status='pending'",
				)
				.run(Date.now(), this.botId, id).changes === 1
		);
	}
	finish(id: number, status: "done" | "uncertain" | "discarded") {
		this.db
			.query(
				"UPDATE inbox SET status=?,body=NULL,changed=? WHERE bot=? AND id=?",
			)
			.run(status, Date.now(), this.botId, id);
	}
	close() {
		this.db.close();
	}
}
