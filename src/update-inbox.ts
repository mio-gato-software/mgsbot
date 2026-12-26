import { Database } from "bun:sqlite";
import { closeSync, openSync } from "node:fs";

import { memoryPath } from "./runtime-paths.ts";

type Key = string | number;

export const INBOX_FILE = "update-inbox.sqlite";
const RECEIPT_MS = 48 * 60 * 60 * 1000;

// One process owns the inbox. Only pending rows retain message content.
// A running handler may already have produced external effects when the process dies.
export class UpdateInbox<Update> {
	private readonly db: Database;
	constructor(
		private readonly botId: Key,
		private readonly key: (u: Update) => Key,
		private readonly decode: (value: unknown) => Update,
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
				.query<{ body: string; id: Key }, [Key]>(
					"SELECT body,id FROM inbox WHERE bot=? AND status='pending' ORDER BY seq",
				)
				.all(this.botId)) {
				const update = this.decode(JSON.parse(row.body));
				if (this.key(update) !== row.id)
					throw new Error("Invalid inbox record");
				if (allowed(update)) pending.push(update);
				else this.finish(row.id, "discarded");
			}
			return { pending, interrupted };
		})();
	}
	// Persist admission before acknowledging the batch to the transport.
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
							this.key(update),
							JSON.stringify(update),
							Date.now(),
						);
			}
		})();
	}
	// Preview an unclaimed burst before deciding where to split it. Leave the
	// bodies durable until each resulting turn starts, even during shutdown.
	pendingBatch(updates: Update[]) {
		const pending = this.db.query(
			"SELECT 1 FROM inbox WHERE bot=? AND id=? AND status='pending'",
		);
		const seen = new Set<Key>();
		return updates.filter((update) => {
			const id = this.key(update);
			if (seen.has(id)) return false;
			seen.add(id);
			return !!pending.get(this.botId, id);
		});
	}

	// Claim the entire turn atomically, excluding replayed transport events.
	startBatch(updates: Update[]): Update[] {
		return this.db.transaction(() =>
			updates.filter((update) => this.start(this.key(update))),
		)();
	}

	finishBatch(updates: Update[], status: "done" | "uncertain") {
		this.db.transaction(() => {
			for (const update of updates) this.finish(this.key(update), status);
		})();
	}

	start(id: Key) {
		return (
			this.db
				.query(
					"UPDATE inbox SET status='running',body=NULL,changed=? WHERE bot=? AND id=? AND status='pending'",
				)
				.run(Date.now(), this.botId, id).changes === 1
		);
	}
	finish(id: Key, status: "done" | "uncertain" | "discarded") {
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
