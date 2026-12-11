import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { ExtractionParseError } from "../src/ai/evaluation.ts";
import { resetAlertState, setAlertSink } from "../src/alerts.ts";
import { botNow } from "../src/bot-time.ts";
import { getChapterForMonth } from "../src/memory/chapters.ts";
import { loadWorkingMemory } from "../src/memory/episodes.ts";
import {
	defaultPromotionDependencies,
	drainPromotionSpool,
	type PromotionDependencies,
} from "../src/memory/promotion.ts";
import { loadPromotionMetrics } from "../src/memory/promotion-metrics.ts";
import {
	loadPromotionSpool,
	promotionId,
	spoolChunk,
} from "../src/memory/promotion-spool.ts";
import { loadRelationshipMemory } from "../src/memory/relationships.ts";
import {
	loadSemanticStore,
	saveSemanticStore,
} from "../src/memory/semantic.ts";
import {
	addMessageToSensory,
	loadSensory,
	SENSORY_DIR,
	saveSensory,
} from "../src/memory/sensory.ts";
import { retrieveMemoryContext } from "../src/prompt/retrieval.ts";
import { memoryPath } from "../src/runtime-paths.ts";
import type { ConversationMessage } from "../src/types.ts";

let chatId = 800001;
let evaluated = 0;
let embedded = 0;
let narrated = 0;
let dependencies: PromotionDependencies;
const stamp = Date.now() - 7 * 86400000;
const messages: ConversationMessage[] = [
	{
		id: "fixture-message",
		role: "user",
		name: "Ana",
		content:
			"I will move next month. DemoBot, thank you for being so supportive.",
		userText:
			"I will move next month. DemoBot, thank you for being so supportive.",
		userTextVerified: true,
		timestamp: stamp,
	},
];
beforeEach(async () => {
	chatId++;
	evaluated = 0;
	embedded = 0;
	narrated = 0;
	await saveSemanticStore([]);
	dependencies = {
		...defaultPromotionDependencies,
		evaluate: async () => {
			evaluated++;
			return {
				summary: "A move next month",
				importance: 3,
				facts: [
					{
						category: "person",
						subject: "Ana",
						content: "Ana plans to move next month",
						importance: 3,
					},
				],
				personalitySignals: {
					traitChanges: [
						{
							trait: "warmth",
							delta: 0.1,
							reason: "support",
							directToBot: true,
							evidence: "DemoBot, thank you for being so supportive.",
						},
					],
				},
			};
		},
		embed: async () => {
			embedded++;
			return [1, 0, 0];
		},
		narrate: async () => {
			narrated++;
			return {
				relationship: {
					summary: "A supportive conversation",
					tone: "warm",
					notableDynamics: [],
					openThreads: [],
				},
				chapter: { title: "A move", summary: "Planning a move", importance: 3 },
			};
		},
	};
});
afterEach(async () => {
	setAlertSink(null);
	resetAlertState();
	await rm(join(SENSORY_DIR, `${chatId}.json`), { force: true });
});
async function queue() {
	await spoolChunk({ chatId, messages, reason: "overflow" });
}

test("overflow arriving during promotion is drained before the worker exits", async () => {
	await queue();
	const started = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const evaluate = dependencies.evaluate;
	dependencies.evaluate = async (...args) => {
		started.resolve();
		await release.promise;
		return evaluate(...args);
	};
	const draining = drainPromotionSpool(chatId, dependencies, {
		flushNarrative: true,
	});
	await started.promise;
	await spoolChunk({
		chatId,
		messages: [
			{
				role: "user",
				id: "later-overflow",
				content: "A later update",
				timestamp: stamp + 10_000,
			},
		],
		reason: "overflow",
	});
	try {
		await drainPromotionSpool(chatId, dependencies);
	} finally {
		release.resolve();
	}
	await draining;
	expect(evaluated).toBe(2);
	expect(await loadPromotionSpool(chatId)).toEqual([]);
});

test("a promoted fact from a private conversation never enters the group context", async () => {
	await queue();
	await drainPromotionSpool(chatId, dependencies, { flushNarrative: true });
	expect(await loadSemanticStore()).toEqual([
		expect.objectContaining({ scope: "chat", sourceChatId: chatId }),
	]);
	const deps = {
		queryEmbedding: async () => ({ embedding: [1, 0, 0], text: "Ana plans" }),
	};
	expect(
		(await retrieveMemoryContext({ chatId, messages }, deps)).relevantFacts,
	).toHaveLength(1);
	expect(
		(await retrieveMemoryContext({ chatId: -chatId, messages }, deps))
			.relevantFacts,
	).toHaveLength(0);
});

test("failure before all embeddings finish leaves a durable chunk and no partial episode", async () => {
	await queue();
	const embed = dependencies.embed;
	dependencies.embed = async (text) => {
		if (text.startsWith("Ana")) throw new Error("temporary embedding failure");
		return embed(text);
	};
	await drainPromotionSpool(chatId, dependencies, { flushNarrative: true });
	expect((await loadWorkingMemory(chatId)).episodes).toHaveLength(0);
	expect(await loadPromotionSpool(chatId)).toHaveLength(1);
	dependencies.embed = embed;
	await drainPromotionSpool(chatId, dependencies, { flushNarrative: true });
	expect((await loadWorkingMemory(chatId)).episodes).toHaveLength(1);
	expect(await loadPromotionSpool(chatId)).toHaveLength(0);
});

test("a malformed extraction regenerates once and records both attempts without alerting", async () => {
	await queue();
	const alerts: string[] = [];
	setAlertSink(async (alert) => {
		alerts.push(alert);
	});
	const recoveries: boolean[] = [];
	const evaluate = dependencies.evaluate;
	dependencies.evaluate = async (...args) => {
		const recover = args[2]?.recoverMalformed === true;
		recoveries.push(recover);
		if (!recover) throw new ExtractionParseError("fixture-model");
		return evaluate(...args);
	};
	await drainPromotionSpool(chatId, dependencies, { flushNarrative: true });
	expect(recoveries).toEqual([false, true]);
	expect(alerts).toEqual([]);
	expect(await loadPromotionSpool(chatId)).toEqual([]);
	expect((await loadWorkingMemory(chatId)).episodes).toHaveLength(1);
	expect(
		(await loadPromotionMetrics()).filter((metric) => metric.chatId === chatId),
	).toEqual([
		expect.objectContaining({
			model: "fixture-model",
			parseOk: false,
			retried: false,
		}),
		expect.objectContaining({ parseOk: true, retried: true, kept: true }),
	]);
});

test("a second malformed extraction alerts and leaves the original chunk queued", async () => {
	await queue();
	const alerts: string[] = [];
	setAlertSink(async (alert) => {
		alerts.push(alert);
	});
	const recoveries: boolean[] = [];
	dependencies.evaluate = async (_messages, _facts, options) => {
		recoveries.push(options?.recoverMalformed === true);
		throw new ExtractionParseError("fixture-model");
	};
	await drainPromotionSpool(chatId, dependencies);
	expect(recoveries).toEqual([false, true]);
	expect(alerts).toEqual([
		expect.stringContaining("[alert:memory-extraction]"),
	]);
	expect(await loadPromotionSpool(chatId)).toEqual([
		expect.objectContaining({ attempts: 1, messages }),
	]);
	expect((await loadWorkingMemory(chatId)).episodes).toEqual([]);
	await drainPromotionSpool(chatId, dependencies);
	expect(recoveries).toEqual([false, true, true]);
});

test("failure after a fact write replays checkpoints without duplicate episodes, facts, or confirmations", async () => {
	await queue();
	const save = dependencies.saveFacts;
	let fail = true;
	dependencies.saveFacts = async (facts) => {
		await save(facts);
		if (fail) {
			fail = false;
			throw new Error("crash after fact write");
		}
	};
	await drainPromotionSpool(chatId, dependencies, { flushNarrative: true });
	const pending = await loadPromotionSpool(chatId);
	expect(pending[0]?.prepared).toBeDefined();
	await drainPromotionSpool(chatId, dependencies, { flushNarrative: true });
	expect(evaluated).toBe(1);
	expect(embedded).toBe(2);
	expect(narrated).toBe(1);
	const episodes = (await loadWorkingMemory(chatId)).episodes;
	expect(episodes).toHaveLength(1);
	expect(episodes[0]?.timestamp).toBe(stamp);
	expect(await loadSemanticStore()).toHaveLength(1);
	expect((await loadRelationshipMemory(chatId))?.interactionCount).toBe(1);
	expect(
		(await getChapterForMonth(chatId, botNow(stamp).format("YYYY-MM")))
			?.episodeIds,
	).toHaveLength(1);
});

test("a replay after all effects committed keeps personality and narrative unchanged", async () => {
	await queue();
	const narrate = dependencies.narrate;
	dependencies.narrate = async () => {
		throw new Error("narrative unavailable");
	};
	await drainPromotionSpool(chatId, dependencies, { flushNarrative: true });
	const checkpoint = (await loadPromotionSpool(chatId))[0];
	expect(checkpoint?.prepared).toBeDefined();
	dependencies.narrate = narrate;
	await drainPromotionSpool(chatId, dependencies, { flushNarrative: true });
	const personalityBefore = await readFile(
		memoryPath("personality.json"),
		"utf8",
	);
	const relationshipBefore = await loadRelationshipMemory(chatId);
	await mkdir(memoryPath("promotion-spool"), { recursive: true });
	await writeFile(
		memoryPath("promotion-spool", `${chatId}.json`),
		JSON.stringify({ schemaVersion: 1, data: [checkpoint] }),
	);
	await drainPromotionSpool(chatId, dependencies, { flushNarrative: true });
	expect(await readFile(memoryPath("personality.json"), "utf8")).toBe(
		personalityBefore,
	);
	expect(await loadRelationshipMemory(chatId)).toEqual(relationshipBefore);
	expect((await loadWorkingMemory(chatId)).episodes).toHaveLength(1);
});

test("journaled transfers recover if the process stops before removing sensory messages", async () => {
	const buffer = await loadSensory(chatId);
	buffer.messages = messages;
	await saveSensory(buffer);
	await queue();
	await drainPromotionSpool(chatId, dependencies, { flushNarrative: true });
	expect((await loadSensory(chatId)).messages).toHaveLength(0);
	expect((await loadWorkingMemory(chatId)).episodes).toHaveLength(1);
});

test("sensory overflow is durable before its caller starts promotion, including proactive appends", async () => {
	const buffer = await loadSensory(chatId);
	for (let index = 0; index < 11; index++)
		await addMessageToSensory(
			buffer,
			{
				role: index === 10 ? "model" : "user",
				content: `message ${index}`,
				timestamp: Date.now(),
				id: `m-${index}`,
			},
			{ source: "passive", minImportance: 3 },
		);
	const chunks = await loadPromotionSpool(chatId);
	expect(chunks).toHaveLength(1);
	expect(chunks[0]?.source).toBe("passive");
	expect(chunks[0]?.minImportance).toBe(3);
	expect(chunks[0]?.id).toBe(promotionId(chatId, chunks[0]?.messages ?? []));
});

test("exhausted retries retain the original messages for recovery", async () => {
	await queue();
	dependencies.evaluate = async () => {
		throw new Error("provider unavailable");
	};
	for (let i = 0; i < 10; i++)
		await drainPromotionSpool(chatId, dependencies, { flushNarrative: true });
	const chunks = await loadPromotionSpool(chatId);
	expect(chunks).toHaveLength(1);
	expect(chunks[0]?.failed).toBe(true);
	expect(chunks[0]?.messages).toEqual(messages);
});

for (const phase of [
	"episode",
	"relationship",
	"chapter",
	"completion",
] as const) {
	test(`recovery after ${phase} commit does not repeat committed effects`, async () => {
		await queue();
		let fail = true;
		const crash = () => {
			if (fail) {
				fail = false;
				throw new Error(`crash after ${phase}`);
			}
		};
		if (phase === "episode")
			dependencies.saveEpisode = async (...args) => {
				await defaultPromotionDependencies.saveEpisode(...args);
				crash();
			};
		if (phase === "relationship")
			dependencies.saveRelationship = async (...args) => {
				await defaultPromotionDependencies.saveRelationship(...args);
				crash();
			};
		if (phase === "chapter")
			dependencies.saveChapter = async (...args) => {
				await defaultPromotionDependencies.saveChapter(...args);
				crash();
			};
		if (phase === "completion")
			dependencies.complete = async (...args) => {
				crash();
				await defaultPromotionDependencies.complete(...args);
			};
		await drainPromotionSpool(chatId, dependencies, { flushNarrative: true });
		expect(await loadPromotionSpool(chatId)).toHaveLength(1);
		await drainPromotionSpool(chatId, dependencies, { flushNarrative: true });
		expect(await loadPromotionSpool(chatId)).toHaveLength(0);
		expect((await loadWorkingMemory(chatId)).episodes).toHaveLength(1);
		expect(await loadSemanticStore()).toHaveLength(1);
		expect((await loadRelationshipMemory(chatId))?.interactionCount).toBe(1);
		expect(narrated).toBe(1);
		expect(evaluated).toBe(1);
	});
}

for (const phase of ["relationship", "chapter"] as const) {
	test(`a delayed ${phase} retry preserves narrative from later promotions`, async () => {
		await queue();

		const evaluate = dependencies.evaluate;
		dependencies.evaluate = async (...args) => ({
			...(await evaluate(...args)),
			summary: args[0],
		});
		dependencies.narrate = async ({
			existingRelationship,
			existingChapter,
			episode,
		}) => ({
			relationship: {
				summary: `${existingRelationship?.summary ?? ""} | ${episode.summary}`,
				tone: "warm",
				notableDynamics: [],
				openThreads: [],
			},
			chapter: {
				title: "Events",
				importance: 3,
				summary: `${existingChapter?.summary ?? ""} | ${episode.summary}`,
			},
		});
		let fail = true;
		const failOnce = () => {
			if (fail) {
				fail = false;
				throw new Error("temporary narrative write failure");
			}
		};
		if (phase === "relationship")
			dependencies.saveRelationship = async (...args) => {
				failOnce();
				await defaultPromotionDependencies.saveRelationship(...args);
			};
		else
			dependencies.saveChapter = async (...args) => {
				failOnce();
				await defaultPromotionDependencies.saveChapter(...args);
			};
		await drainPromotionSpool(chatId, dependencies, { flushNarrative: true });
		expect(await loadPromotionSpool(chatId)).toHaveLength(1);
		await spoolChunk({
			chatId,
			messages: [
				{
					id: "later-message",
					role: "user",
					name: "Ana",
					timestamp: stamp,
					content: "A new job",
				},
			],
			reason: "overflow",
		});
		await drainPromotionSpool(chatId, dependencies, { flushNarrative: true });
		const relationship = await loadRelationshipMemory(chatId);
		const chapter = await getChapterForMonth(
			chatId,
			botNow(stamp).format("YYYY-MM"),
		);
		for (const summary of [relationship?.summary, chapter?.summary]) {
			expect(summary).toContain("I will move next month");
			expect(summary).toContain("A new job");
		}
		expect(relationship?.interactionCount).toBe(2);
		expect(chapter?.episodeIds).toHaveLength(2);
		expect(await loadPromotionSpool(chatId)).toHaveLength(0);
	});
}

test("a failed journal write does not remove the original sensory messages", async () => {
	const buffer = await loadSensory(chatId);
	for (let i = 0; i < 10; i++)
		await addMessageToSensory(buffer, {
			role: "user",
			content: String(i),
			timestamp: Date.now(),
		});
	await mkdir(memoryPath("promotion-spool"), { recursive: true });
	const path = memoryPath("promotion-spool", `${chatId}.json`);
	await writeFile(path, "{damaged");
	await expect(
		addMessageToSensory(buffer, {
			role: "user",
			content: "new",
			timestamp: Date.now(),
		}),
	).rejects.toThrow();
	expect((await loadSensory(chatId)).messages).toHaveLength(10);
	expect(await readFile(path, "utf8")).toBe("{damaged");
	await rm(path);
});

test("four promotions share one narrative call while facts are saved immediately", async () => {
	for (let i = 0; i < 4; i++) {
		await spoolChunk({
			chatId,
			messages: [
				{
					role: "user",
					name: "Ana",
					id: `batch-${i}`,
					timestamp: Date.now(),
					content: `Plan ${i}`,
				},
			],
			reason: "overflow",
		});
		await drainPromotionSpool(chatId, dependencies);
		expect((await loadWorkingMemory(chatId)).episodes).toHaveLength(i + 1);
		if (i < 3) {
			expect(narrated).toBe(0);
			expect(
				(await loadPromotionSpool(chatId)).every(
					(chunk) => chunk.prepared?.effectsApplied,
				),
			).toBe(true);
		}
	}
	expect(evaluated).toBe(4);
	expect(narrated).toBe(1);
	expect(await loadPromotionSpool(chatId)).toHaveLength(0);
	expect((await loadRelationshipMemory(chatId))?.interactionCount).toBe(4);
});

test("pending narrative survives reload and flush without repeating extraction", async () => {
	await queue();
	await drainPromotionSpool(chatId, dependencies);
	expect(narrated).toBe(0);
	const pending = await loadPromotionSpool(chatId);
	expect(pending[0]?.prepared?.effectsApplied).toBe(true);
	await drainPromotionSpool(chatId, dependencies, { flushNarrative: true });
	expect(evaluated).toBe(1);
	expect(narrated).toBe(1);
	expect(await loadPromotionSpool(chatId)).toHaveLength(0);
});

test("narrative is flushed on inactivity even below the batch threshold", async () => {
	await spoolChunk({ chatId, messages, reason: "inactivity-wipe" });
	await drainPromotionSpool(chatId, dependencies);
	expect(narrated).toBe(1);
	expect(await loadPromotionSpool(chatId)).toHaveLength(0);
});

test("a complete media transcript reaches extraction after overflow and disk reload", async () => {
	const tail = "My favorite hobby is restoring antique clocks";
	const buffer = await loadSensory(chatId);
	await addMessageToSensory(buffer, {
		role: "user",
		name: "Ana",
		content: `[Audio from Ana]: ${"Some introductory words. ".repeat(100)}${tail}`,
		timestamp: Date.now(),
	});
	for (let i = 1; i < 11; i++)
		await addMessageToSensory(buffer, {
			role: "user",
			name: "Ana",
			content: `message ${i}`,
			timestamp: Date.now(),
		});
	let extracted = "";
	const evaluate = dependencies.evaluate;
	dependencies.evaluate = async (...args) => {
		extracted = args[0];
		return evaluate(...args);
	};
	await drainPromotionSpool(chatId, dependencies, { flushNarrative: true });
	expect(extracted).toContain(tail);
	expect(extracted).not.toContain("Previous transcription compacted");
});

test("confirmations require a saved id and evidence from a user, and replay only once", async () => {
	const oldTime = Date.now() - 100 * 86400000;
	await saveSemanticStore([
		{
			id: "hobby",
			subject: "Ana",
			content: "Ana enjoys pottery",
			category: "person",
			importance: 3,
			embedding: [1, 0, 0],
			confidence: 0,
			archivedAt: oldTime,
			createdAt: oldTime,
			lastConfirmed: oldTime,
		},
	]);
	const confirmationTime = Date.now();
	await spoolChunk({
		chatId,
		reason: "overflow",
		messages: [
			{
				id: "user-confirmation",
				role: "user",
				name: "Ana",
				content: "I still enjoy pottery every weekend",
				userText: "I still enjoy pottery every weekend",
				userTextVerified: true,
				timestamp: confirmationTime,
			},
			{
				id: "bot-claim",
				role: "model",
				content: "You enjoy painting every weekend",
				timestamp: confirmationTime,
			},
		],
	});
	dependencies.evaluate = async () => ({
		summary: "A hobby confirmed",
		importance: 1,
		facts: [],
		confirmedFacts: [
			{ id: "hobby", evidence: "I still enjoy pottery every weekend" },
			{ id: "invented", evidence: "I still enjoy pottery every weekend" },
		],
	});
	await drainPromotionSpool(chatId, dependencies);
	await drainPromotionSpool(chatId, dependencies, { flushNarrative: true });
	const stored = await loadSemanticStore();
	expect(stored).toHaveLength(1);
	expect(stored[0]?.lastConfirmed).toBe(confirmationTime);
	expect(stored[0]?.archivedAt).toBeUndefined();
	expect(stored[0]?.appliedFactIds).toHaveLength(1);
	await spoolChunk({
		chatId,
		reason: "overflow",
		messages: [
			{
				id: "question",
				role: "user",
				name: "Ana",
				content: "[Public page] I still enjoy pottery every weekend",
				userText: "What is the weather?",
				userTextVerified: true,
				timestamp: Date.now(),
			},
			{
				id: "bot-only-confirmation",
				role: "model",
				content: "I still enjoy pottery every weekend",
				timestamp: Date.now(),
			},
		],
	});
	await drainPromotionSpool(chatId, dependencies, { flushNarrative: true });
	expect((await loadSemanticStore())[0]?.appliedFactIds).toHaveLength(1);
});

test("a four-episode batch recovers a partial narrative write without repeating model calls", async () => {
	for (let i = 0; i < 4; i++)
		await spoolChunk({
			chatId,
			messages: [
				{
					id: `batch-retry-${i}`,
					role: "user",
					name: "Ana",
					content: `Update ${i}`,
					timestamp: Date.now(),
				},
			],
			reason: "overflow",
		});
	const saveChapter = dependencies.saveChapter;
	let fail = true;
	dependencies.saveChapter = async (...args) => {
		if (fail) {
			fail = false;
			throw new Error("chapter write unavailable");
		}
		return saveChapter(...args);
	};
	await drainPromotionSpool(chatId, dependencies);
	expect((await loadRelationshipMemory(chatId))?.interactionCount).toBe(4);
	expect(await loadPromotionSpool(chatId)).toHaveLength(4);
	await drainPromotionSpool(chatId, dependencies);
	expect(evaluated).toBe(4);
	expect(narrated).toBe(1);
	expect((await loadRelationshipMemory(chatId))?.interactionCount).toBe(4);
	expect(
		(await getChapterForMonth(chatId, botNow().format("YYYY-MM")))?.episodeIds,
	).toHaveLength(4);
	expect(await loadPromotionSpool(chatId)).toHaveLength(0);
});

test("unverifiable personality evidence cannot change the bot through promotion", async () => {
	const { createEmptyState } = await import("../src/personality.ts");
	const path = memoryPath("personality.json");
	await writeFile(path, JSON.stringify(createEmptyState()));
	const before = await readFile(path, "utf8");
	const evaluate = dependencies.evaluate;
	dependencies.evaluate = async (...args) => {
		const result = await evaluate(...args);
		result.personalitySignals = {
			traitChanges: [
				{
					trait: "warmth",
					delta: 0.15,
					reason: "The bot praised itself",
					directToBot: true,
					evidence: "I am such a warm and affectionate bot",
				},
			],
		};
		return result;
	};
	await queue();
	await drainPromotionSpool(chatId, dependencies, { flushNarrative: true });
	expect(await readFile(path, "utf8")).toBe(before);
});
