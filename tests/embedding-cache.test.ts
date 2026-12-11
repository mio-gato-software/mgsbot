import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { EmbeddingCache } from "../src/embedding-cache.ts";
import { memoryPath } from "../src/runtime-paths.ts";

test("imports legacy embeddings once and persists recency and eviction", async () => {
	const directory = await mkdtemp(memoryPath("embeddings-"));
	try {
		await writeFile(
			join(directory, "embedding-cache.json"),
			JSON.stringify([
				["a", [0.125, 0.5]],
				["b", [0.25, 0.75]],
			]),
		);
		const initial = await EmbeddingCache.open(directory, 2);
		expect(initial.get("a")).toEqual([0.125, 0.5]);
		initial.close();
		const restarted = await EmbeddingCache.open(directory, 2);
		restarted.set("c", [0, 1]);
		expect(restarted.get("b")).toBeUndefined();
		expect(restarted.get("a")).toEqual([0.125, 0.5]);
		expect(restarted.get("c")).toEqual([0, 1]);
		restarted.clear();
		restarted.close();
		const cleared = await EmbeddingCache.open(directory, 2);
		expect(cleared.get("a")).toBeUndefined();
		cleared.close();
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});
