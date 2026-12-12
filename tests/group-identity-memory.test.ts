import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import type { Context } from "grammy";
import { observeConversationTurn } from "../src/adapters/telegram/conversation.ts";
import { wrapForwardedContent } from "../src/adapters/telegram/routing.ts";
import {
	type IdentityStore,
	loadIdentityStore,
	registerIdentity,
} from "../src/identities.ts";
import { clusterFactsBySubject } from "../src/janitor.ts";
import { loadWorkingMemory } from "../src/memory/episodes.ts";
import {
	defaultPromotionDependencies,
	drainPromotionSpool,
	type PromotionDependencies,
} from "../src/memory/promotion.ts";
import {
	loadPromotionSpool,
	spoolChunk,
} from "../src/memory/promotion-spool.ts";
import {
	addSemanticFacts,
	getPermanentFacts,
	getRelevantExistingFactsForDedup,
	loadSemanticStore,
	retireSemanticFactByOwner,
	saveSemanticStore,
	searchActiveSemanticFacts,
} from "../src/memory/semantic.ts";
import {
	addMessageToSensory,
	loadSensory,
	SENSORY_DIR,
} from "../src/memory/sensory.ts";
import { buildPromptContext } from "../src/prompt/context.ts";
import { retrieveMemoryContext } from "../src/prompt/retrieval.ts";
import {
	memoryEpisodes,
	memoryPermanentPersons,
	memoryPersons,
} from "../src/prompt/sections/memory.ts";
import { mentionGroupName } from "../src/prompt/sections/mention.ts";
import { rulesGroup } from "../src/prompt/sections/rules.ts";
import type { ConversationMessage, SemanticFact } from "../src/types.ts";

let groupChatId = -100990100;
let savedFacts: SemanticFact[];

beforeEach(async () => {
	groupChatId--;
	savedFacts = await loadSemanticStore();
	await saveSemanticStore([]);
});

afterEach(async () => {
	await saveSemanticStore(savedFacts);
	await rm(join(SENSORY_DIR, `${groupChatId}.json`), { force: true });
});

describe("group person attribution and memory isolation", () => {
	test("keeps two users with identical display names strictly separate across promotion, dedup, janitor, and retrieval", async () => {
		const uid1 = 770101;
		const uid2 = 770102;
		await registerIdentity(uid1, "Carlos", "carlos_uno");
		await registerIdentity(uid2, "Carlos", "carlos_dos");

		const now = Date.now();
		const chunkMessages: ConversationMessage[] = [
			{
				id: "m1",
				role: "user",
				name: "Carlos",
				userId: uid1,
				content: "Me mudé a Valencia para trabajar como arquitecto",
				userText: "Me mudé a Valencia para trabajar como arquitecto",
				userTextVerified: true,
				timestamp: now - 2000,
			},
			{
				id: "m2",
				role: "user",
				name: "Carlos",
				userId: uid2,
				content: "Yo sigo en Quito tocando el violín",
				userText: "Yo sigo en Quito tocando el violín",
				userTextVerified: true,
				timestamp: now - 1000,
			},
		];

		let receivedSpeakers: Array<{ ref: string; name: string }> | undefined;
		let receivedTranscript = "";
		let receivedNarrativeText = "";
		const deps: PromotionDependencies = {
			...defaultPromotionDependencies,
			evaluate: async (recentMessages, _existing, options) => {
				receivedTranscript = recentMessages;
				receivedSpeakers = options?.speakers;
				return {
					summary:
						"Carlos (@carlos_uno) moved to Valencia; Carlos (@carlos_dos) plays violin in Quito",
					importance: 4,
					facts: [
						{
							category: "person",
							subject: "Carlos",
							subjectId: "P1",
							content: "Carlos moved to Valencia to work as an architect",
							importance: 4,
						},
						{
							category: "person",
							subject: "Carlos",
							subjectId: "P2",
							content: "Carlos lives in Quito and plays the violin",
							importance: 4,
						},
					],
				};
			},
			embed: async () => [1, 0, 0],
			narrate: async (input) => {
				receivedNarrativeText = input.recentMessages;
				return {
					relationship: {
						summary: "Friendly group chat",
						tone: "warm",
						notableDynamics: [],
						openThreads: [],
					},
					chapter: {
						title: "Updates",
						summary: "Members shared life updates",
						importance: 3,
					},
				};
			},
		};

		await spoolChunk({
			chatId: groupChatId,
			messages: chunkMessages,
			reason: "overflow",
		});
		await drainPromotionSpool(groupChatId, deps, { flushNarrative: true });

		// Extractor saw distinct P1/P2 speaker refs
		expect(receivedSpeakers?.map((s) => s.ref)).toEqual(["P1", "P2"]);
		expect(receivedTranscript).toContain("Carlos [P1]:");
		expect(receivedTranscript).toContain("Carlos [P2]:");

		// Narrative update preserved [Subject] labels on facts
		expect(receivedNarrativeText).toContain(
			"[Carlos] Carlos moved to Valencia",
		);

		// Both facts survived dedup despite identical embeddings and identical display names
		const stored = await loadSemanticStore();
		expect(stored).toHaveLength(2);
		expect(stored.map((f) => f.subjectUserId).sort()).toEqual([uid1, uid2]);

		// Episode recorded both participantIds
		const wm = await loadWorkingMemory(groupChatId);
		expect(wm.episodes[0]?.participantIds).toEqual([uid1, uid2]);

		// Janitor places them in two separate clusters, never conflating them
		const identities = await loadIdentityStore();
		const clusters = clusterFactsBySubject(stored, Date.now(), identities);
		expect(clusters.size).toBe(2);

		// When only Carlos #1 speaks, Carlos #2's facts are NOT retrieved or rendered
		const singleSpeakerContext = await retrieveMemoryContext(
			{
				chatId: groupChatId,
				messages: [
					{
						role: "user",
						name: "Carlos",
						userId: uid1,
						content: "Hola a todos",
						timestamp: now,
					},
				],
			},
			{
				queryEmbedding: async () => ({
					embedding: [1, 0, 0],
					text: "Hola a todos",
				}),
			},
		);
		const renderedSingle =
			(await memoryPersons.render(buildPromptContext(singleSpeakerContext))) ??
			"";
		expect(renderedSingle).toContain("Valencia");
		expect(renderedSingle).not.toContain("Quito");

		// When both Carloses are active, headings are disambiguated by @username
		const bothSpeakersContext = await retrieveMemoryContext(
			{
				chatId: groupChatId,
				messages: chunkMessages,
			},
			{
				queryEmbedding: async () => ({
					embedding: [1, 0, 0],
					text: "Valencia Quito",
				}),
			},
		);
		const renderedBoth =
			(await memoryPersons.render(buildPromptContext(bothSpeakersContext))) ??
			"";
		expect(renderedBoth).toContain("### Carlos (@carlos_uno)");
		expect(renderedBoth).toContain("### Carlos (@carlos_dos)");
	});

	test("unifies old alias facts under current canonical name without dropping them in memoryPersons", async () => {
		const uid = 770201;
		await registerIdentity(uid, "Elena Vieja", "elena_v");
		await registerIdentity(uid, "Elena Nueva", "elena_v");

		const now = Date.now();
		await addSemanticFacts([
			{
				id: "legacy-elena",
				category: "person",
				subject: "Elena Vieja",
				content: "Elena loves climbing",
				embedding: [1, 0, 0],
				importance: 4,
				confidence: 1,
				createdAt: now,
				lastConfirmed: now,
				sourceChatId: groupChatId,
			},
			{
				id: "new-elena",
				category: "person",
				subject: "Elena Nueva",
				subjectUserId: uid,
				content: "Elena lives in Lisbon",
				embedding: [0, 1, 0],
				importance: 4,
				confidence: 1,
				createdAt: now,
				lastConfirmed: now,
				sourceChatId: groupChatId,
			},
		]);

		const context = await retrieveMemoryContext(
			{
				chatId: groupChatId,
				messages: [
					{
						role: "user",
						name: "Elena Nueva",
						userId: uid,
						content: "Buenas tardes",
						timestamp: now,
					},
				],
			},
			{
				queryEmbedding: async () => ({
					embedding: [0, 0, 1],
					text: "Buenas tardes",
				}),
			},
		);

		const rendered =
			(await memoryPersons.render(buildPromptContext(context))) ?? "";
		expect(rendered).toContain("### Elena Nueva");
		expect(rendered).not.toContain("### Elena Vieja");
		expect(rendered).toContain("Elena loves climbing");
		expect(rendered).toContain("Elena lives in Lisbon");
	});

	test("filters permanent person facts in groups to active/mentioned members while keeping group permanent facts", async () => {
		const uidActive = 770301;
		const uidAbsent = 770302;
		await registerIdentity(uidActive, "Sofía Activa");
		await registerIdentity(uidAbsent, "Mateo Ausente");

		const now = Date.now();
		await addSemanticFacts([
			{
				id: "perm-active",
				category: "person",
				subject: "Sofía Activa",
				subjectUserId: uidActive,
				content: "Sofía Activa was born in Mérida",
				permanent: true,
				embedding: [1, 0, 0],
				importance: 5,
				confidence: 1,
				createdAt: now,
				lastConfirmed: now,
				sourceChatId: groupChatId,
			},
			{
				id: "perm-absent",
				category: "person",
				subject: "Mateo Ausente",
				subjectUserId: uidAbsent,
				content: "Mateo Ausente was born in Lima",
				permanent: true,
				embedding: [0, 1, 0],
				importance: 5,
				confidence: 1,
				createdAt: now,
				lastConfirmed: now,
				sourceChatId: groupChatId,
			},
			{
				id: "perm-group",
				category: "group",
				content: "This is the book club group",
				permanent: true,
				embedding: [0, 0, 1],
				importance: 5,
				confidence: 1,
				createdAt: now,
				lastConfirmed: now,
				sourceChatId: groupChatId,
			},
		]);

		const context = await retrieveMemoryContext(
			{
				chatId: groupChatId,
				messages: [
					{
						role: "user",
						name: "Sofía Activa",
						userId: uidActive,
						content: "Hola!",
						timestamp: now,
					},
				],
			},
			{
				queryEmbedding: async () => ({ embedding: [1, 0, 0], text: "Hola!" }),
			},
		);

		const ids = context.permanentFacts.map((f) => f.id);
		expect(ids).toContain("perm-active");
		expect(ids).toContain("perm-group");
		expect(ids).not.toContain("perm-absent");

		const renderedPerm =
			(await memoryPermanentPersons.render(buildPromptContext(context))) ?? "";
		expect(renderedPerm).toContain("### Sofía Activa");
		expect(renderedPerm).not.toContain("Mateo Ausente");
	});

	test("round-robins dedup candidates across participants without leaking other people's facts", async () => {
		const now = Date.now();
		const facts: SemanticFact[] = [
			...Array.from({ length: 25 }, (_, i) => ({
				id: `p1_${i}`,
				category: "person" as const,
				subject: "Persona Uno",
				subjectUserId: 770401,
				content: `Persona Uno detail ${i}`,
				embedding: [],
				importance: 4,
				confidence: 1,
				createdAt: now,
				lastConfirmed: now,
				sourceChatId: groupChatId,
			})),
			...Array.from({ length: 5 }, (_, i) => ({
				id: `p2_${i}`,
				category: "person" as const,
				subject: "Persona Dos",
				subjectUserId: 770402,
				content: `Persona Dos detail ${i}`,
				embedding: [],
				importance: 4,
				confidence: 1,
				createdAt: now,
				lastConfirmed: now,
				sourceChatId: groupChatId,
			})),
			{
				id: "p3_other",
				category: "person" as const,
				subject: "Persona Tres",
				subjectUserId: 770403,
				content: "Persona Tres unrelated fact",
				embedding: [],
				importance: 5,
				confidence: 1,
				createdAt: now,
				lastConfirmed: now,
				sourceChatId: groupChatId,
			},
		];
		await saveSemanticStore(facts);

		const selected = await getRelevantExistingFactsForDedup(
			[
				{
					content: "Persona Uno",
					category: "person",
					subject: "Persona Uno",
					subjectUserId: 770401,
					sourceChatId: groupChatId,
				},
				{
					content: "Persona Dos",
					category: "person",
					subject: "Persona Dos",
					subjectUserId: 770402,
					sourceChatId: groupChatId,
				},
			],
			10,
		);
		const p1Count = selected.filter((f) => f.subjectUserId === 770401).length;
		const p2Count = selected.filter((f) => f.subjectUserId === 770402).length;
		const p3Count = selected.filter((f) => f.subjectUserId === 770403).length;
		expect(p1Count).toBe(5);
		expect(p2Count).toBe(5);
		expect(p3Count).toBe(0);
	});

	test("group sensory overflows attach recent read-only contextMessages to the next chunk", async () => {
		const buffer = await loadSensory(groupChatId);
		const baseTime = Date.now() - 60_000;
		for (let i = 0; i < 16; i++) {
			await addMessageToSensory(buffer, {
				id: `msg_${i}`,
				role: "user",
				name: i % 2 === 0 ? "Clara" : "Diego",
				userId: i % 2 === 0 ? 770501 : 770502,
				content: `Message number ${i}`,
				userText: `Message number ${i}`,
				userTextVerified: true,
				timestamp: baseTime + i * 1000,
			});
		}

		const spooled = await loadPromotionSpool(groupChatId);
		expect(spooled).toHaveLength(2);
		expect(spooled[0]?.contextMessages).toBeUndefined();
		expect(spooled[1]?.contextMessages?.map((m) => m.id)).toEqual([
			"msg_2",
			"msg_3",
			"msg_4",
		]);

		// Verify earlierContext is passed to evaluate on chunk 2
		let seenEarlierContext: string | undefined;
		await drainPromotionSpool(groupChatId, {
			...defaultPromotionDependencies,
			evaluate: async (_recent, _existing, options) => {
				if (options?.earlierContext) {
					seenEarlierContext = options.earlierContext;
				}
				return { summary: "casual", importance: 1, facts: [] };
			},
			embed: async () => [1, 0, 0],
		});
		expect(seenEarlierContext).toContain("Message number 4");
	});

	test("renders episode participants and anchors current group speaker in rules.group and mention.groupName", async () => {
		const identities: IdentityStore = {
			"1": {
				userId: 1,
				canonicalName: "Roberto Silva",
				aliases: ["roberto silva", "elgato"],
				lastSeen: 1,
			},
		};
		const ctx = buildPromptContext({
			relevantEpisodes: [
				{
					id: "ep_1",
					summary: "Discussed weekend plans",
					participants: ["Roberto Silva", "Lucía Vega"],
					timestamp: Date.now() - 3600_000,
					importance: 3,
					embedding: [],
				},
			],
			relevantFacts: [],
			identities,
			mentionType: "name",
			currentSpeaker: {
				name: "Roberto Silva",
				displayName: "ElGato",
				userId: 1,
			},
			groupParticipants: [
				{ name: "Roberto Silva", displayName: "ElGato", userId: 1 },
				{ name: "Lucía Vega", displayName: "Lucía Vega", userId: 2 },
			],
		});

		const epOut = (await memoryEpisodes.render(ctx)) ?? "";
		expect(epOut).toContain("(Roberto Silva, Lucía Vega)");

		const groupOut = (await rulesGroup.render(ctx)) ?? "";
		expect(groupOut).toContain(
			'Current speaker: Roberto Silva (shown in messages as "ElGato")',
		);
		expect(groupOut).toContain("Other recent participants: Lucía Vega");
		expect(groupOut).toContain("Keep group members strictly distinct");

		const mentionOut = (await mentionGroupName.render(ctx)) ?? "";
		expect(mentionOut).toContain(
			"The latest speaker (Roberto Silva) is addressing you directly",
		);
	});

	test("labels forwarded messages explicitly so they are never attributed to the forwarder", async () => {
		const fakeCtx = {
			chat: { id: groupChatId, type: "supergroup" },
			from: { id: 770601, first_name: "Marta", last_name: "Cruz" },
			message: {
				text: "Me voy a vivir a Japón el mes que viene",
				forward_origin: {
					type: "user",
					date: 1700000000,
					sender_user: {
						id: 770602,
						is_bot: false,
						first_name: "Tomás",
						last_name: "Ríos",
					},
				},
			},
		} as unknown as Context;

		const wrapped = wrapForwardedContent(
			fakeCtx,
			"Marta Cruz",
			"Me voy a vivir a Japón el mes que viene",
		);
		expect(wrapped).toContain(
			"[Forwarded message originally from Tomás Ríos — forwarded by Marta Cruz, NOT written by Marta Cruz]",
		);

		await observeConversationTurn(
			fakeCtx,
			"Me voy a vivir a Japón el mes que viene",
			"Marta Cruz",
		);
		const sensory = await loadSensory(groupChatId);
		const stored = sensory.messages.at(-1);
		expect(stored?.content).toContain("originally from Tomás Ríos");
		expect(stored?.content).toContain("NOT written by Marta Cruz");
		expect(stored?.userText).toBeUndefined();
	});

	test("filters unmentioned group members' permanent facts out of DM prompts unless mentioned", async () => {
		const ownerId = 770701;
		const friendId = 770702;
		await registerIdentity(ownerId, "Luis Dueño");
		await registerIdentity(friendId, "Marcos Amigo");

		const now = Date.now();
		await addSemanticFacts([
			{
				id: "perm-owner",
				category: "person",
				subject: "Luis Dueño",
				subjectUserId: ownerId,
				content: "Luis Dueño tiene una hija llamada Clara",
				permanent: true,
				embedding: [1, 0, 0],
				importance: 5,
				confidence: 1,
				createdAt: now,
				lastConfirmed: now,
				sourceChatId: ownerId,
			},
			{
				id: "perm-friend-group",
				category: "person",
				subject: "Marcos Amigo",
				subjectUserId: friendId,
				content: "Marcos Amigo tiene dos hijos",
				permanent: true,
				scope: "person",
				embedding: [0, 1, 0],
				importance: 5,
				confidence: 1,
				createdAt: now,
				lastConfirmed: now,
				sourceChatId: groupChatId,
			},
		]);

		// In DM without mentioning Marcos, only owner's permanent facts load
		const dmOnlyOwner = await retrieveMemoryContext(
			{
				chatId: ownerId,
				messages: [
					{
						role: "user",
						name: "Luis Dueño",
						userId: ownerId,
						content: "Dime todo lo que recuerdas de mí",
						timestamp: now,
					},
				],
			},
			{
				queryEmbedding: async () => ({
					embedding: [1, 0, 0],
					text: "Dime todo lo que recuerdas de mí",
				}),
			},
		);
		expect(dmOnlyOwner.permanentFacts.map((f) => f.id)).toEqual(["perm-owner"]);

		// Mentioning Marcos in DM brings in Marcos's permanent facts on demand
		const dmMentioningFriend = await retrieveMemoryContext(
			{
				chatId: ownerId,
				messages: [
					{
						role: "user",
						name: "Luis Dueño",
						userId: ownerId,
						content: "¿Cómo está Marcos Amigo?",
						timestamp: now,
					},
				],
			},
			{
				queryEmbedding: async () => ({
					embedding: [0, 1, 0],
					text: "¿Cómo está Marcos Amigo?",
				}),
			},
		);
		expect(dmMentioningFriend.permanentFacts.map((f) => f.id).sort()).toEqual([
			"perm-friend-group",
			"perm-owner",
		]);
	});

	test("owner searchActiveSemanticFacts and retireSemanticFactByOwner can inspect and soft-retire permanent facts", async () => {
		const now = Date.now();
		await addSemanticFacts([
			{
				id: "fact_perm_poison_1234",
				category: "person",
				subject: "Luis Dueño",
				content: "Luis Dueño is Marcos's full name",
				permanent: true,
				embedding: [1, 0, 0],
				importance: 5,
				confidence: 1,
				createdAt: now,
				lastConfirmed: now,
				sourceChatId: groupChatId,
			},
			{
				id: "fact_perm_good_5678",
				category: "person",
				subject: "Luis Dueño",
				content: "Luis Dueño was born in Valparaíso",
				permanent: true,
				embedding: [0, 1, 0],
				importance: 5,
				confidence: 1,
				createdAt: now,
				lastConfirmed: now,
				sourceChatId: groupChatId,
			},
		]);

		const listed = await searchActiveSemanticFacts();
		expect(listed.map((f) => f.id).sort()).toEqual([
			"fact_perm_good_5678",
			"fact_perm_poison_1234",
		]);

		const found = await searchActiveSemanticFacts("Marcos");
		expect(found.map((f) => f.id)).toEqual(["fact_perm_poison_1234"]);

		// Ambiguous prefix refuses to guess
		const ambiguous = await retireSemanticFactByOwner("fact_perm_");
		expect(ambiguous.status).toBe("ambiguous");

		// Unique prefix soft-retires the permanent fact
		const retired = await retireSemanticFactByOwner("fact_perm_poison");
		expect(retired.status).toBe("retired");
		if (retired.status === "retired") {
			expect(retired.fact.supersededBy).toBe("owner-retired");
		}

		// Retired permanent fact is no longer returned by retrieval or owner search
		expect((await getPermanentFacts()).map((f) => f.id)).toEqual([
			"fact_perm_good_5678",
		]);
		expect(await searchActiveSemanticFacts("Marcos")).toHaveLength(0);
	});
});
