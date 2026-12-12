import { isGroupId } from "../core/access.ts";
import { generateEmbedding } from "../embeddings.ts";
import {
	findMentionedIdentitiesInStore,
	getIdentityByUserIdInStore,
	type IdentityStore,
	loadIdentityStore,
	resolveIdentityInStore,
} from "../identities.ts";
import {
	getFactsForSubjects,
	getPermanentFacts,
	getQueryEmbedding,
	getRelevantChapters,
	getRelevantEpisodes,
	getRelevantFacts,
	loadRelationshipMemory,
} from "../memory/index.ts";
import { loadSemanticStore } from "../memory/semantic.ts";
import type {
	ConversationMessage,
	Episode,
	MemoryChapter,
	RelationshipMemory,
	SemanticFact,
} from "../types.ts";
import type { PromptSpeaker } from "./types.ts";

export interface RetrievalInput {
	chatId: number;
	messages: ConversationMessage[];
	episodeLimit?: number;
	factLimit?: number;
	participantFactLimit?: number;
	nameWindow?: number;
	relevantOnly?: boolean;
}

export interface RetrievalResult {
	relevantEpisodes: Episode[];
	relevantFacts: SemanticFact[];
	permanentFacts: SemanticFact[];
	relationshipMemory: RelationshipMemory | null;
	recentChapters: MemoryChapter[];
	activeNames: string[];
	mentionedNames: string[];
	activeUserIds?: number[];
	mentionedUserIds?: number[];
	identities?: IdentityStore;
	currentSpeaker?: PromptSpeaker;
	groupParticipants?: PromptSpeaker[];
}

/** Shared memory retrieval for user turns and proactive messages. No side effects. */
export async function retrieveMemoryContext(
	input: RetrievalInput,
	dependencies = { queryEmbedding: getQueryEmbedding },
): Promise<RetrievalResult> {
	const { chatId, messages } = input;
	const latest = messages.findLast((message) => message.role === "user");
	const latestText = latest?.userText || latest?.content;
	const [{ embedding, text }, identities] = await Promise.all([
		messages.length
			? dependencies.queryEmbedding(
					messages,
					input.relevantOnly ? latestText : undefined,
				)
			: generateEmbedding(
					"casual greeting everyday conversation how are you",
				).then((embedding) => ({ embedding, text: "" })),
		loadIdentityStore(),
	]);

	// Resolve recent speakers by userId first, falling back to name lookup
	// only when userId is absent (e.g. legacy sensory entries or fixtures).
	const activeByKey = new Map<string, PromptSpeaker>();
	const recentWindow = messages.slice(-(input.nameWindow ?? 6));
	for (const message of recentWindow) {
		if (message.role !== "user") continue;
		if (message.userId !== undefined) {
			const identity = getIdentityByUserIdInStore(identities, message.userId);
			const canonical = identity?.canonicalName ?? message.name;
			if (canonical) {
				activeByKey.set(`uid:${message.userId}`, {
					name: canonical,
					displayName: message.name,
					userId: message.userId,
					username: identity?.username,
				});
			}
		} else if (message.name) {
			const identity = resolveIdentityInStore(identities, message.name);
			if (identity) {
				activeByKey.set(`uid:${identity.userId}`, {
					name: identity.canonicalName,
					displayName: message.name,
					userId: identity.userId,
					username: identity.username,
				});
			} else {
				activeByKey.set(`name:${message.name}`, {
					name: message.name,
					displayName: message.name,
				});
			}
		}
	}

	const activeSpeakers = [...activeByKey.values()];
	const activeNames = [...new Set(activeSpeakers.map((s) => s.name))];
	const activeUserIds = [
		...new Set(
			activeSpeakers.flatMap((s) => (s.userId !== undefined ? [s.userId] : [])),
		),
	];

	const mentionedIdentities = findMentionedIdentitiesInStore(identities, text);
	const mentionedNames = [
		...new Set(mentionedIdentities.map((identity) => identity.canonicalName)),
	];
	const mentionedUserIds = [
		...new Set(mentionedIdentities.map((identity) => identity.userId)),
	];

	const subjects = [...new Set([...activeNames, ...mentionedNames])];
	const subjectUserIds = [...new Set([...activeUserIds, ...mentionedUserIds])];

	const isGroup = isGroupId(chatId);
	let currentSpeaker: PromptSpeaker | undefined;
	if (isGroup && latest) {
		if (latest.userId !== undefined) {
			const identity = getIdentityByUserIdInStore(identities, latest.userId);
			const canonical = identity?.canonicalName ?? latest.name;
			if (canonical) {
				currentSpeaker = {
					name: canonical,
					displayName: latest.name,
					userId: latest.userId,
					username: identity?.username,
				};
			}
		} else if (latest.name) {
			const identity = resolveIdentityInStore(identities, latest.name);
			currentSpeaker = {
				name: identity?.canonicalName ?? latest.name,
				displayName: latest.name,
				userId: identity?.userId,
				username: identity?.username,
			};
		}
	}

	const snapshot = loadSemanticStore();
	const [
		relevantEpisodes,
		facts,
		participantFacts,
		permanentFacts,
		relationshipMemory,
		recentChapters,
	] = await Promise.all([
		getRelevantEpisodes(
			chatId,
			embedding,
			input.relevantOnly ? (latestText ?? text) : text,
			input.episodeLimit ?? 3,
			input.relevantOnly,
		),
		getRelevantFacts(embedding, {
			queryText: text,
			maxCount: input.factLimit ?? 8,
			chatId,
			snapshot,
		}),
		getFactsForSubjects(
			subjects,
			input.participantFactLimit ?? 3,
			chatId,
			subjectUserIds,
			identities,
			snapshot,
		),
		getPermanentFacts({
			queryText: text,
			queryEmbedding: embedding,
			subjects,
			subjectUserIds,
			filterPersonFacts: subjects.length > 0 || subjectUserIds.length > 0,
			identities,
			chatId,
			snapshot,
		}),
		loadRelationshipMemory(chatId),
		getRelevantChapters(
			chatId,
			(input.relevantOnly ? latestText : latest?.content) ?? text,
			2,
			input.relevantOnly,
		),
	]);
	const byId = new Map(facts.map((fact) => [fact.id, fact]));
	for (const fact of participantFacts)
		if (!byId.has(fact.id)) byId.set(fact.id, fact);
	return {
		relevantEpisodes,
		relevantFacts: [...byId.values()],
		permanentFacts,
		relationshipMemory,
		recentChapters,
		activeNames,
		activeUserIds,
		mentionedNames,
		mentionedUserIds,
		identities,
		currentSpeaker,
		groupParticipants: isGroup ? activeSpeakers : undefined,
	};
}
