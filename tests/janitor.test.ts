import { describe, expect, test } from "bun:test";
import {
	applyFactRetirements,
	clusterFactsBySubject,
	runSemanticJanitor,
} from "../src/janitor.ts";
import {
	addSemanticFacts,
	loadSemanticStore,
	saveSemanticStore,
} from "../src/memory/semantic.ts";
import type { SemanticFact } from "../src/types.ts";

function makeFact(
	overrides: Partial<SemanticFact> & { id: string },
): SemanticFact {
	return {
		content: "test fact",
		category: "person",
		subject: "Juan Pérez",
		embedding: [],
		importance: 3,
		confidence: 0.8,
		createdAt: Date.now() - 86_400_000,
		lastConfirmed: Date.now() - 86_400_000,
		...overrides,
	};
}

test("janitor can retry a transient review failure on the same day", async () => {
	const before = await loadSemanticStore();
	const now = Date.parse("2040-01-01T12:00:00Z");
	try {
		await saveSemanticStore(
			Array.from({ length: 6 }, (_, i) => makeFact({ id: `review-${i}` })),
		);
		expect(
			(
				await runSemanticJanitor({
					now,
					review: async () => {
						throw new Error("unavailable");
					},
				})
			).clustersReviewed,
		).toBe(0);
		expect(
			(await runSemanticJanitor({ now, review: async () => [] }))
				.clustersReviewed,
		).toBe(1);
	} finally {
		await saveSemanticStore(before);
	}
});

test("local dedup reaches similar facts outside the model candidate limit", async () => {
	const before = await loadSemanticStore();
	try {
		await saveSemanticStore([
			...Array.from({ length: 30 }, (_, i) =>
				makeFact({
					id: `unrelated-${i}`,
					embedding: [0, 1],
					importance: 5,
				}),
			),
			makeFact({ id: "matching", embedding: [1, 0], importance: 1 }),
		]);
		await addSemanticFacts([
			makeFact({ id: "incoming", embedding: [1, 0], importance: 1 }),
		]);
		const stored = await loadSemanticStore();
		expect(stored).toHaveLength(31);
		expect(
			stored.find((fact) => fact.id === "matching")?.appliedFactIds,
		).toContain("incoming");
	} finally {
		await saveSemanticStore(before);
	}
});

describe("clusterFactsBySubject", () => {
	test("groups active facts by category and normalized subject", () => {
		const store = [
			makeFact({ id: "f1", subject: "Juan Pérez" }),
			makeFact({ id: "f2", subject: "juan pérez" }),
			makeFact({ id: "f3", subject: "Ana" }),
		];
		const clusters = clusterFactsBySubject(store);
		const juanCluster = [...clusters.values()].find((facts) =>
			facts.some((f) => f.id === "f1"),
		);
		expect(juanCluster?.map((f) => f.id).sort()).toEqual(["f1", "f2"]);
	});

	test("skips permanent, retired, and subjectless facts", () => {
		const store = [
			makeFact({ id: "f1", permanent: true }),
			makeFact({ id: "f2", supersededBy: "f9" }),
			makeFact({ id: "f3", subject: undefined, category: "group" }),
			makeFact({ id: "f4" }),
		];
		const clusters = clusterFactsBySubject(store);
		const allIds = [...clusters.values()].flat().map((f) => f.id);
		expect(allIds).toEqual(["f4"]);
	});
});

describe("applyFactRetirements", () => {
	test("retires a contradicted fact and points at its successor", () => {
		const now = Date.now();
		const oldFact = makeFact({ id: "old", content: "works at Acme" });
		const newFact = makeFact({ id: "new", content: "works at Globex" });
		const store = [oldFact, newFact];

		const retired = applyFactRetirements(
			store,
			new Set(["old", "new"]),
			[{ id: "old", supersededBy: "new", reason: "contradicted" }],
			now,
		);

		expect(retired).toBe(1);
		expect(oldFact.supersededBy).toBe("new");
		expect(oldFact.validUntil).toBe(now);
		expect(oldFact.confidence).toBe(0.2);
		expect(newFact.supersededBy).toBeUndefined();
	});

	test("falls back to the janitor sentinel for invalid successors", () => {
		const now = Date.now();
		const fact = makeFact({ id: "dup" });
		const retired = applyFactRetirements(
			[fact],
			new Set(["dup"]),
			[
				// Successor id that doesn't exist, and a self-reference
				{ id: "dup", supersededBy: "ghost", reason: "duplicate" },
			],
			now,
		);
		expect(retired).toBe(1);
		expect(fact.supersededBy).toBe("janitor");
	});

	test("ignores ids outside the reviewed cluster", () => {
		const fact = makeFact({ id: "outside" });
		const retired = applyFactRetirements([fact], new Set(["inside-only"]), [
			{ id: "outside", reason: "hallucinated" },
		]);
		expect(retired).toBe(0);
		expect(fact.supersededBy).toBeUndefined();
	});

	test("never retires permanent facts", () => {
		const fact = makeFact({ id: "perm", permanent: true });
		const retired = applyFactRetirements([fact], new Set(["perm"]), [
			{ id: "perm", reason: "should not happen" },
		]);
		expect(retired).toBe(0);
		expect(fact.supersededBy).toBeUndefined();
	});

	test("does not lower confidence that is already below the floor", () => {
		const fact = makeFact({ id: "weak", confidence: 0.1 });
		applyFactRetirements([fact], new Set(["weak"]), [
			{ id: "weak", reason: "duplicate" },
		]);
		expect(fact.confidence).toBe(0.1);
	});
});

test("unchanged janitor clusters are not re-reviewed on later days", async () => {
	const { runSemanticJanitor } = await import("../src/janitor.ts");
	const { saveSemanticStore } = await import("../src/memory/semantic.ts");
	const now = Date.UTC(2044, 0, 1);
	const facts = Array.from({ length: 6 }, (_, i) => ({
		id: `review-${i}`,
		category: "person" as const,
		subject: "Janitor Fixture",
		content: `Distinct detail ${i}`,
		embedding: [],
		importance: 3,
		confidence: 1,
		createdAt: now,
		lastConfirmed: now,
	}));
	await saveSemanticStore(facts);
	let calls = 0;
	const review = async () => {
		calls++;
		return [];
	};
	await runSemanticJanitor({ now, review });
	await runSemanticJanitor({ now: now + 86400000, review });
	expect(calls).toBe(1);
	const first = facts[0];
	if (!first) throw new Error("Missing fixture");
	first.content = "Changed detail";
	await saveSemanticStore(facts);
	await runSemanticJanitor({ now: now + 2 * 86400000, review });
	expect(calls).toBe(2);
});
