import { Database } from "bun:sqlite";
import { closeSync, openSync } from "node:fs";
import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { log, summarizeError } from "./logger.ts";
import { isFileNotFound } from "./utils.ts";

type LegacyEntry = [string, number[]];

async function readLegacy(
	directory: string,
	limit: number,
): Promise<LegacyEntry[]> {
	try {
		const parsed: unknown = JSON.parse(
			await readFile(join(directory, "embedding-cache.json"), "utf8"),
		);
		if (!Array.isArray(parsed)) throw new Error("Invalid embedding cache");
		return parsed
			.slice(-limit)
			.filter(
				(entry): entry is LegacyEntry =>
					Array.isArray(entry) &&
					typeof entry[0] === "string" &&
					Array.isArray(entry[1]) &&
					entry[1].length > 0 &&
					entry[1].every(
						(value: unknown) =>
							typeof value === "number" && Number.isFinite(value),
					),
			);
	} catch (error) {
		if (!isFileNotFound(error))
			log.warn(
				"[embeddings] Could not import the old cache:",
				summarizeError(error),
			);
		return [];
	}
}

export class EmbeddingCache {
	private readonly touched = new Map<string, number>();
	private order = Date.now();

	private constructor(
		private readonly db: Database,
		private readonly limit: number,
	) {}

	static async open(directory: string, limit: number): Promise<EmbeddingCache> {
		await mkdir(directory, { recursive: true });
		const path = join(directory, "embedding-cache.sqlite");
		closeSync(openSync(path, "a", 0o600));
		const db = new Database(path, { strict: true });
		try {
			const version = () =>
				db.query<{ user_version: number }, []>("PRAGMA user_version").get()
					?.user_version ?? 0;
			if (version() > 1) throw new Error("Unsupported embedding cache schema");
			const cache = new EmbeddingCache(db, limit);
			if (version() === 0) {
				const entries = await readLegacy(directory, limit);
				db.transaction(() => {
					if (version() !== 0) return;
					db.run(
						"CREATE TABLE embeddings (key TEXT PRIMARY KEY, vector BLOB NOT NULL, position INTEGER NOT NULL)",
					);
					db.run("CREATE INDEX embeddings_recency ON embeddings (position)");
					for (const [key, vector] of entries) cache.store(key, vector);
					db.run("PRAGMA user_version = 1");
				}).immediate();
			}
			const latest =
				db
					.query<{ position: number }, []>(
						"SELECT position FROM embeddings ORDER BY position DESC LIMIT 1",
					)
					.get()?.position ?? 0;
			cache.order = Math.max(cache.order, latest);
			return cache;
		} catch (error) {
			db.close();
			throw error;
		}
	}

	get(key: string): number[] | undefined {
		const row = this.db
			.query<{ vector: Uint8Array }, [string]>(
				"SELECT vector FROM embeddings WHERE key = ?",
			)
			.get(key);
		if (
			!row?.vector.length ||
			row.vector.length % Float32Array.BYTES_PER_ELEMENT
		)
			return;
		this.touched.set(key, ++this.order);
		return Array.from(new Float32Array(row.vector.slice().buffer));
	}

	set(key: string, vector: number[]): void {
		this.db
			.transaction(() => {
				this.persistTouches();
				this.store(key, vector);
				this.db.run(
					"DELETE FROM embeddings WHERE position < (SELECT position FROM embeddings ORDER BY position DESC LIMIT 1 OFFSET ?)",
					[this.limit - 1],
				);
			})
			.immediate();
		this.touched.clear();
	}

	private store(key: string, vector: number[]) {
		this.db.run(
			"INSERT INTO embeddings VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET vector = excluded.vector, position = excluded.position",
			[key, Float32Array.from(vector), ++this.order],
		);
	}

	private persistTouches(): void {
		const update = this.db.query(
			"UPDATE embeddings SET position = ? WHERE key = ?",
		);
		for (const [key, position] of this.touched) update.run(position, key);
	}

	flush(): void {
		if (!this.touched.size) return;
		this.db.transaction(() => this.persistTouches()).immediate();
		this.touched.clear();
	}

	clear(): void {
		this.db.run("DELETE FROM embeddings");
		this.touched.clear();
	}

	close(): void {
		this.flush();
		this.db.close();
	}
}
