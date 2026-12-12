import { getDateString } from "../bot-time.ts";
import { isGroupId } from "../core/access.ts";
import { cosineSimilarity, getEmbeddingModel } from "../embeddings.ts";
import {
	type IdentityStore,
	loadIdentityStore,
	resolveIdentityInStore,
} from "../identities.ts";
import { log } from "../logger.ts";
import { memoryPath } from "../runtime-paths.ts";
import type { SemanticFact } from "../types.ts";
import { withSemanticLock } from "./locks.ts";
import {
	computeTextScore,
	hasRecallEvidence,
	normalizeName,
} from "./queries.ts";
import { factsSchema } from "./schemas.ts";
import { readStore, writeLoadedStore, writeStore } from "./storage.ts";

export const SEMANTIC_PATH = memoryPath("semantic.json");

const SEMANTIC_DEDUP_THRESHOLD = 0.85;
const CONFIDENCE_DECAY_RATE = 0.02; // Per day
const MIN_CONFIDENCE = 0.1;
const MAX_PROMPT_PERMANENT_FACTS = 25;
const MAX_DEDUP_FACTS = 30;
// Retrieval reinforcement: throttle so an active conversation doesn't rewrite
// the store on every message, and bump gently (dedup reconfirm uses +0.2).
const REINFORCEMENT_MIN_INTERVAL_MS = 60 * 60 * 1000; // 1 hour
const REINFORCEMENT_CONFIDENCE_BUMP = 0.05;
// Retrieval says a fact is *useful*, not that it is *true*: being recalled a
// lot must not turn into certainty. Two guards keep repetition from
// impersonating evidence:
//  1. A ceiling — retrieval alone can only hold a fact at this confidence.
//     Going above it requires genuine reconfirmation in conversation (the
//     dedup merges or explicit user-evidenced confirmations).
//  2. The ceiling itself erodes as that last real confirmation ages, so a fact
//     the bot keeps quoting back to itself still ages into historical
//     archival instead of perpetual routine recall.
export const REINFORCEMENT_CONFIDENCE_CEILING = 0.75;
export const REINFORCEMENT_CEILING_EROSION_PER_DAY = 0.01;

function getEmbeddingDim(fact: SemanticFact): number {
	return fact.embeddingDim ?? fact.embedding.length;
}

function canCompareEmbedding(
	queryEmbedding: number[],
	fact: SemanticFact,
): boolean {
	return queryEmbedding.length === getEmbeddingDim(fact);
}

function inferDefaultScope(fact: SemanticFact): SemanticFact["scope"] {
	if (fact.sourceChatId !== undefined && !isGroupId(fact.sourceChatId))
		return "chat";
	if (fact.scope) return fact.scope;
	if (fact.category === "person") return "person";
	if (fact.sourceChatId !== undefined) return "chat";
	return "global";
}

// Keep facts with unknown provenance apart from facts observed in a chat.
export function semanticFactPartition(fact: SemanticFact): string {
	if (inferDefaultScope(fact) === "chat") return `chat:${fact.sourceChatId}`;
	return fact.sourceChatId === undefined ? "legacy" : "shared";
}

function factVisibleToChat(fact: SemanticFact, chatId?: number): boolean {
	if (inferDefaultScope(fact) === "chat")
		return chatId !== undefined && fact.sourceChatId === chatId;
	return (
		fact.sourceChatId !== undefined ||
		chatId === undefined ||
		!isGroupId(chatId)
	);
}

function normalizeFactShape(fact: SemanticFact): SemanticFact {
	fact.embeddingDim = getEmbeddingDim(fact);
	fact.scope = inferDefaultScope(fact);
	return fact;
}

export function isFactActive(fact: SemanticFact, now = Date.now()): boolean {
	return !fact.supersededBy && (!fact.validUntil || fact.validUntil > now);
}

/**
 * Stable identity key for a fact's subject. Uses userId when present
 * (or uniquely resolvable from identities.json), falling back to normalized
 * name so two users with the same display name never collide.
 */
export function factSubjectKey(
	fact: Pick<SemanticFact, "subject" | "subjectUserId">,
	identities?: IdentityStore,
): string {
	if (fact.subjectUserId !== undefined) return `uid:${fact.subjectUserId}`;
	const raw = fact.subject?.trim();
	if (!raw) return "";
	if (identities) {
		const resolved = resolveIdentityInStore(identities, raw);
		if (resolved) return `uid:${resolved.userId}`;
	}
	return `name:${normalizeName(raw).replace(/\s+/g, " ").trim()}`;
}

export function sameFactSubject(
	a: Pick<SemanticFact, "subject" | "subjectUserId">,
	b: Pick<SemanticFact, "subject" | "subjectUserId">,
	identities?: IdentityStore,
): boolean {
	if (a.subjectUserId !== undefined && b.subjectUserId !== undefined) {
		return a.subjectUserId === b.subjectUserId;
	}
	return factSubjectKey(a, identities) === factSubjectKey(b, identities);
}

export function factEmbeddingText(
	fact: Pick<SemanticFact, "content" | "subject">,
): string {
	const subject = fact.subject?.trim();
	if (!subject) return fact.content;
	if (normalizeName(fact.content).includes(normalizeName(subject))) {
		return fact.content;
	}
	return `${fact.content} (${subject})`;
}

function buildSubjectTargetKeys(
	names: string[],
	userIds: number[] | undefined,
	identities: IdentityStore,
): Set<string> {
	const keys = new Set<string>();
	for (const userId of userIds ?? []) {
		keys.add(`uid:${userId}`);
	}
	for (const name of names) {
		const trimmed = name.trim();
		if (!trimmed) continue;
		const resolved = resolveIdentityInStore(identities, trimmed);
		if (resolved) {
			keys.add(`uid:${resolved.userId}`);
		}
		keys.add(`name:${normalizeName(trimmed).replace(/\s+/g, " ").trim()}`);
	}
	return keys;
}

function applySupersession(
	store: SemanticFact[],
	newFact: SemanticFact,
	replacementId: string,
	now: number,
): void {
	if (!newFact.supersedes?.length) return;
	const supersededIds = new Set(newFact.supersedes);
	for (const existing of store) {
		if (
			!supersededIds.has(existing.id) ||
			existing.permanent ||
			existing.id === replacementId
		)
			continue;
		existing.supersededBy = replacementId;
		existing.validUntil = now;
		existing.confidence = Math.min(existing.confidence, 0.2);
	}
}

function findDedupCandidates(
	store: SemanticFact[],
	newFact: SemanticFact,
	queryText?: string,
	identities?: IdentityStore,
): SemanticFact[] {
	const hasSubject =
		newFact.subjectUserId !== undefined || !!newFact.subject?.trim();
	const sameSubject = hasSubject
		? store.filter(
				(existing) =>
					isFactActive(existing) &&
					existing.category === newFact.category &&
					sameFactSubject(existing, newFact, identities),
			)
		: [];
	if (
		(newFact.category === "person" && hasSubject) ||
		sameSubject.length >= MAX_DEDUP_FACTS
	) {
		return sameSubject
			.sort(
				(a, b) =>
					(queryText
						? computeTextScore(queryText, b.content) -
							computeTextScore(queryText, a.content)
						: 0) ||
					b.importance - a.importance ||
					(b.lastConfirmed ?? b.createdAt) - (a.lastConfirmed ?? a.createdAt),
			)
			.slice(0, MAX_DEDUP_FACTS);
	}

	const sameCategory = store
		.filter(
			(existing) =>
				isFactActive(existing) &&
				existing.category === newFact.category &&
				(newFact.sourceChatId === undefined ||
					existing.sourceChatId === undefined ||
					existing.sourceChatId === newFact.sourceChatId),
		)
		.sort((a, b) => {
			const aTime = a.lastConfirmed ?? a.createdAt;
			const bTime = b.lastConfirmed ?? b.createdAt;
			return (
				(queryText
					? computeTextScore(queryText, b.content) -
						computeTextScore(queryText, a.content)
					: 0) ||
				b.importance - a.importance ||
				bTime - aTime
			);
		})
		.slice(0, MAX_DEDUP_FACTS - sameSubject.length);

	const seen = new Set(sameSubject.map((fact) => fact.id));
	return [
		...sameSubject,
		...sameCategory.filter((fact) => !seen.has(fact.id)),
	].slice(0, MAX_DEDUP_FACTS);
}

export async function loadSemanticStore(): Promise<SemanticFact[]> {
	return (await readStore(SEMANTIC_PATH, factsSchema, () => [])).map(
		normalizeFactShape,
	);
}

export async function saveSemanticStore(facts: SemanticFact[]): Promise<void> {
	await writeStore(SEMANTIC_PATH, facts, factsSchema, true);
}

export async function addSemanticFacts(
	newFacts: SemanticFact[],
): Promise<void> {
	if (!newFacts.length) return;
	await withSemanticLock(async () => {
		const [store, identities] = await Promise.all([
			loadSemanticStore(),
			loadIdentityStore(),
		]);
		const now = Date.now();
		let changed = false;

		for (const rawNewFact of newFacts) {
			const newFact = normalizeFactShape(rawNewFact);
			if (
				store.some(
					(fact) =>
						fact.id === newFact.id || fact.appliedFactIds?.includes(newFact.id),
				)
			)
				continue;
			changed = true;
			const partition = semanticFactPartition(newFact);
			const comparable = store.filter(
				(existing) => semanticFactPartition(existing) === partition,
			);
			const requestedReplacements = new Set(newFact.supersedes ?? []);
			newFact.supersedes = comparable
				.filter(
					(existing) =>
						requestedReplacements.has(existing.id) &&
						existing.id !== newFact.id &&
						!existing.permanent &&
						isFactActive(existing) &&
						existing.category === newFact.category &&
						sameFactSubject(existing, newFact, identities),
				)
				.map((fact) => fact.id);
			newFact.embeddingModel ??= getEmbeddingModel();
			newFact.embeddingDim = newFact.embedding.length;
			const hasSubject =
				!!newFact.subject?.trim() || newFact.subjectUserId !== undefined;

			// The model sees a bounded candidate list; local dedup can check all comparable facts.
			let merged = false;
			const candidates = newFact.supersedes.length
				? []
				: comparable
						.filter(
							(existing) =>
								isFactActive(existing, now) &&
								existing.category === newFact.category &&
								sameFactSubject(existing, newFact, identities) &&
								(hasSubject ||
									existing.sourceChatId === newFact.sourceChatId) &&
								!requestedReplacements.has(existing.id),
						)
						.sort(
							(a, b) =>
								b.importance - a.importance ||
								(b.lastConfirmed ?? b.createdAt) -
									(a.lastConfirmed ?? a.createdAt),
						);
			for (const existing of candidates) {
				if (!canCompareEmbedding(newFact.embedding, existing)) continue;
				const similarity = cosineSimilarity(
					newFact.embedding,
					existing.embedding,
				);
				// Use lower threshold for same-subject person facts (catch more duplicates)
				const isSamePersonSubject =
					newFact.category === "person" &&
					existing.category === "person" &&
					(newFact.subjectUserId !== undefined || !!newFact.subject) &&
					sameFactSubject(existing, newFact, identities);
				const threshold = isSamePersonSubject ? 0.8 : SEMANTIC_DEDUP_THRESHOLD;
				if (similarity >= threshold) {
					existing.appliedFactIds = [
						...(existing.appliedFactIds ?? []),
						newFact.id,
					];
					// Backfill userId and canonical subject when merging onto a legacy fact
					if (
						existing.subjectUserId === undefined &&
						newFact.subjectUserId !== undefined
					) {
						existing.subjectUserId = newFact.subjectUserId;
						if (newFact.subject) existing.subject = newFact.subject;
					}
					// Update existing: refresh confidence and timestamp
					existing.lastConfirmed = now;
					existing.lastDecayedAt = now;
					existing.confidence = Math.min(1, existing.confidence + 0.2);
					// Update content if new fact has higher importance
					if (newFact.importance > existing.importance) {
						existing.content = newFact.content;
						existing.context = newFact.context;
						existing.importance = newFact.importance;
						existing.embedding = newFact.embedding;
						existing.embeddingModel = newFact.embeddingModel;
						existing.embeddingDim = newFact.embeddingDim;
						existing.scope = newFact.scope;
						existing.sourceChatId ??= newFact.sourceChatId;
					}
					applySupersession(store, newFact, existing.id, now);
					if (newFact.permanent) existing.permanent = true;
					delete existing.archivedAt;
					merged = true;
					log.debug(
						`[semantic] Merged duplicate (similarity=${similarity.toFixed(2)})`,
					);
					break;
				}
			}

			if (!merged) {
				store.push(newFact);
				applySupersession(store, newFact, newFact.id, now);
				log.debug(
					`[semantic] Added new ${newFact.permanent ? "permanent " : ""}fact`,
				);
			}
		}

		if (changed)
			await writeLoadedStore(SEMANTIC_PATH, store, factsSchema, true);
	});
}

export async function getRelevantExistingFactsForDedup(
	newFactDrafts: Array<{
		content: string;
		category: SemanticFact["category"];
		subject?: string;
		subjectUserId?: number;
		sourceChatId?: number;
	}>,
	maxCount = MAX_DEDUP_FACTS,
): Promise<SemanticFact[]> {
	const [store, identities] = await Promise.all([
		loadSemanticStore(),
		loadIdentityStore(),
	]);
	const selected = new Map<string, SemanticFact>();

	const perDraftLists = newFactDrafts.map((draft) => {
		const draftFact: SemanticFact = {
			id: "draft",
			content: draft.content,
			category: draft.category,
			subject: draft.subject,
			subjectUserId: draft.subjectUserId,
			embedding: [],
			importance: 1,
			confidence: 1,
			createdAt: Date.now(),
			lastConfirmed: Date.now(),
			sourceChatId: draft.sourceChatId,
		};
		return findDedupCandidates(
			store.filter((fact) => factVisibleToChat(fact, draft.sourceChatId)),
			draftFact,
			draft.content,
			identities,
		).sort(
			(a, b) =>
				computeTextScore(draft.content, b.content) -
					computeTextScore(draft.content, a.content) ||
				b.importance - a.importance,
		);
	});

	// Round-robin across participants and categories so one speaker cannot starve
	// later participants' existing facts in multi-person group chunks.
	const cursors = perDraftLists.map(() => 0);
	let progressed = true;
	while (selected.size < maxCount && progressed) {
		progressed = false;
		for (let i = 0; i < perDraftLists.length && selected.size < maxCount; i++) {
			const list = perDraftLists[i];
			if (!list) continue;
			while ((cursors[i] ?? 0) < list.length) {
				const idx = cursors[i] ?? 0;
				cursors[i] = idx + 1;
				const fact = list[idx];
				if (fact && !selected.has(fact.id)) {
					selected.set(fact.id, fact);
					progressed = true;
					break;
				}
			}
		}
	}

	if (selected.size === 0) {
		return store
			.filter(
				(fact) =>
					isFactActive(fact) &&
					newFactDrafts.some(({ sourceChatId }) =>
						factVisibleToChat(fact, sourceChatId),
					),
			)
			.sort((a, b) => b.importance - a.importance)
			.slice(0, Math.min(10, maxCount));
	}

	return [...selected.values()];
}

export async function getRelevantFacts(
	queryEmbedding: number[],
	options?: {
		category?: SemanticFact["category"];
		subject?: string;
		maxCount?: number;
		queryText?: string;
		chatId?: number;
		snapshot?: Promise<readonly SemanticFact[]>;
	},
): Promise<SemanticFact[]> {
	const store = await (options?.snapshot ?? loadSemanticStore());
	if (store.length === 0) return [];

	const maxCount = options?.maxCount ?? 15;
	const now = Date.now();

	// Exclude permanent facts (they are always included separately)
	let candidates = store.filter(
		(f) =>
			!f.permanent &&
			isFactActive(f, now) &&
			factVisibleToChat(f, options?.chatId),
	);

	// Filter by category if specified
	if (options?.category) {
		candidates = candidates.filter((f) => f.category === options.category);
	}

	// Filter by subject if specified
	if (options?.subject) {
		const normalizedSubject = normalizeName(options.subject);
		candidates = candidates.filter(
			(f) => f.subject && normalizeName(f.subject) === normalizedSubject,
		);
	}

	const scored = candidates.map((fact) => {
		const similarity = canCompareEmbedding(queryEmbedding, fact)
			? cosineSimilarity(queryEmbedding, fact.embedding)
			: 0;
		const keywordScore = options?.queryText
			? computeTextScore(options.queryText, fact.content)
			: 0;
		const importanceScore = (fact.importance - 1) / 4;
		const daysSinceConfirmed = (now - fact.lastConfirmed) / 86_400_000;
		const recencyScore = Math.exp(-daysSinceConfirmed / 14); // Half-life ~10 days

		// 40% semantic similarity, 15% keyword, 20% importance, 15% confidence, 10% recency
		const score =
			0.4 * similarity +
			0.15 * keywordScore +
			0.2 * importanceScore +
			0.15 * fact.confidence +
			0.1 * recencyScore;

		return {
			fact,
			score,
			relevant: hasRecallEvidence(similarity, keywordScore),
		};
	});

	scored.sort((a, b) => b.score - a.score);
	return scored
		.filter(({ fact, relevant }) => !fact.archivedAt || relevant)
		.slice(0, maxCount)
		.map((s) => s.fact);
}

/**
 * Get all facts for specific subjects (for prompt building).
 * Matches by subjectUserId first, then unique resolved aliases from
 * identities.json, so name changes unify and shared display names stay separate.
 */
export async function getFactsForSubjects(
	names: string[],
	maxPerSubject = 10,
	chatId?: number,
	userIds?: number[],
	identities?: IdentityStore,
	snapshot?: Promise<readonly SemanticFact[]>,
): Promise<SemanticFact[]> {
	const [store, identityStore] = await Promise.all([
		snapshot ?? loadSemanticStore(),
		identities ? Promise.resolve(identities) : loadIdentityStore(),
	]);

	const targetKeys = buildSubjectTargetKeys(names, userIds, identityStore);
	if (targetKeys.size === 0) return [];

	const matching = store.filter(
		(f) =>
			isFactActive(f) &&
			factVisibleToChat(f, chatId) &&
			!f.permanent &&
			!f.archivedAt &&
			f.category === "person" &&
			(f.subjectUserId !== undefined || !!f.subject) &&
			targetKeys.has(factSubjectKey(f, identityStore)),
	);

	// Cap per person identity (unifying aliases under one cap, separating distinct userIds)
	const bySubject = new Map<string, SemanticFact[]>();
	for (const fact of matching) {
		const key = factSubjectKey(fact, identityStore);
		const list = bySubject.get(key) ?? [];
		list.push(fact);
		bySubject.set(key, list);
	}

	const result: SemanticFact[] = [];
	for (const facts of bySubject.values()) {
		facts.sort((a, b) => b.importance - a.importance);
		result.push(...facts.slice(0, maxPerSubject));
	}
	return result;
}

/**
 * Highest confidence retrieval alone may push a fact to. Starts at the ceiling
 * and erodes with the age of the last genuine confirmation, so repetition buys
 * a recalled fact time but never permanence.
 */
export function reinforcementCeiling(
	fact: SemanticFact,
	now = Date.now(),
): number {
	const daysSinceConfirmed = Math.max(
		0,
		(now - fact.lastConfirmed) / 86_400_000,
	);
	return Math.max(
		0,
		REINFORCEMENT_CONFIDENCE_CEILING -
			REINFORCEMENT_CEILING_EROSION_PER_DAY * daysSinceConfirmed,
	);
}

/**
 * Apply retrieval reinforcement to the given facts in place: a fact that was
 * actually injected into a prompt gets a small confidence bump, capped by
 * `reinforcementCeiling`, so often-recalled memories fade more slowly without
 * repetition being mistaken for truth. Deliberately does NOT touch
 * `lastConfirmed` or `lastDecayedAt` — daily decay keeps running on recalled
 * facts, and only real reconfirmation resets those clocks.
 * Facts recalled within the last hour are skipped (write throttle).
 * Returns the number of facts changed.
 */
export function applyRetrievalReinforcement(
	store: SemanticFact[],
	factIds: string[],
	now = Date.now(),
): number {
	const ids = new Set(factIds);
	let changed = 0;
	for (const fact of store) {
		if (!ids.has(fact.id) || fact.permanent || !isFactActive(fact, now)) {
			continue;
		}
		const lastRecalled = fact.lastRecalledAt ?? fact.lastConfirmed;
		if (now - lastRecalled < REINFORCEMENT_MIN_INTERVAL_MS) continue;
		const ceiling = reinforcementCeiling(fact, now);
		if (fact.confidence >= ceiling) continue;
		fact.lastRecalledAt = now;
		fact.confidence = Math.min(
			ceiling,
			fact.confidence + REINFORCEMENT_CONFIDENCE_BUMP,
		);
		changed++;
	}
	return changed;
}

export async function reinforceRecalledFacts(factIds: string[]): Promise<void> {
	if (factIds.length === 0) return;
	await withSemanticLock(async () => {
		const store = await loadSemanticStore();
		if (applyRetrievalReinforcement(store, factIds) > 0) {
			await writeLoadedStore(SEMANTIC_PATH, store, factsSchema, true);
		}
	});
}

export async function getPermanentFacts(
	options: {
		maxCount?: number;
		queryText?: string;
		queryEmbedding?: number[];
		subjects?: string[];
		subjectUserIds?: number[];
		/** When true, exclude permanent person facts for uninvolved people (group chats). */
		filterPersonFacts?: boolean;
		identities?: IdentityStore;
		chatId?: number;
		snapshot?: Promise<readonly SemanticFact[]>;
	} = {},
): Promise<SemanticFact[]> {
	const [store, identityStore] = await Promise.all([
		options.snapshot ?? loadSemanticStore(),
		options.identities
			? Promise.resolve(options.identities)
			: loadIdentityStore(),
	]);
	const targetKeys = buildSubjectTargetKeys(
		options.subjects ?? [],
		options.subjectUserIds,
		identityStore,
	);
	const restrictPersons =
		options.filterPersonFacts === true && targetKeys.size > 0;
	const score = (fact: SemanticFact) =>
		(targetKeys.has(factSubjectKey(fact, identityStore)) ? 1 : 0) +
		computeTextScore(options.queryText ?? "", fact.content) +
		(options.queryEmbedding && canCompareEmbedding(options.queryEmbedding, fact)
			? cosineSimilarity(options.queryEmbedding, fact.embedding)
			: 0) +
		fact.importance / 20;
	return store
		.filter(
			(f) =>
				f.permanent &&
				isFactActive(f) &&
				factVisibleToChat(f, options.chatId) &&
				(!restrictPersons ||
					f.category !== "person" ||
					targetKeys.has(factSubjectKey(f, identityStore))),
		)
		.map((fact) => ({ fact, score: score(fact) }))
		.sort((a, b) => b.score - a.score)
		.slice(0, options.maxCount ?? MAX_PROMPT_PERMANENT_FACTS)
		.map(({ fact }) => fact);
}

/** User-evidenced confirmations are checkpointed with the promotion and applied once. */
export async function confirmSemanticFacts(
	ids: string[],
	promotionId: string,
	confirmedAt: number,
	chatId?: number,
): Promise<void> {
	if (!ids.length) return;
	await withSemanticLock(async () => {
		const store = await loadSemanticStore();
		const receipt = `confirmation_${promotionId}`;
		for (const fact of store) {
			if (
				!ids.includes(fact.id) ||
				!factVisibleToChat(fact, chatId) ||
				!isFactActive(fact) ||
				fact.appliedFactIds?.includes(receipt)
			)
				continue;
			fact.appliedFactIds = [...(fact.appliedFactIds ?? []), receipt];
			// A delayed retry must not roll back a newer confirmation or freshness clock.
			if (confirmedAt < fact.lastConfirmed) continue;
			fact.lastConfirmed = confirmedAt;
			fact.lastDecayedAt = Math.max(
				Date.now(),
				confirmedAt,
				fact.lastDecayedAt ?? 0,
			);
			fact.confidence = Math.max(
				fact.confidence,
				Math.max(
					0,
					1 -
						(Math.max(0, Date.now() - confirmedAt) / 86400000) *
							CONFIDENCE_DECAY_RATE,
				),
			);
			if (fact.confidence >= MIN_CONFIDENCE) delete fact.archivedAt;
		}
		await saveSemanticStore(store);
	});
}

let lastDecayDate = "";

export async function decayConfidence(now = Date.now()): Promise<{
	total: number;
	removed: number;
	archived: number;
}> {
	return withSemanticLock(async () => {
		const today = getDateString(now);
		const store = await loadSemanticStore();
		if (lastDecayDate === today)
			return { total: store.length, removed: 0, archived: 0 };
		let archived = 0;

		for (const fact of store) {
			normalizeFactShape(fact);
			if (fact.permanent) continue;
			const decayReference = fact.lastDecayedAt ?? fact.lastConfirmed;
			const daysSinceDecay = Math.max(0, (now - decayReference) / 86_400_000);
			fact.confidence = Math.max(
				0,
				fact.confidence - CONFIDENCE_DECAY_RATE * daysSinceDecay,
			);
			fact.lastDecayedAt = now;
		}

		// Confidence is freshness, not a deletion policy. Preserve historical evidence.
		for (const fact of store) {
			if (
				!fact.permanent &&
				fact.confidence < MIN_CONFIDENCE &&
				!fact.archivedAt
			) {
				fact.archivedAt = now;
				archived++;
			}
		}
		await saveSemanticStore(store);
		lastDecayDate = today;
		return { total: store.length, removed: 0, archived };
	});
}

/**
 * Search active (non-retired, non-archived) semantic facts for owner inspection.
 * When query is omitted, lists permanent facts first so core biographical data
 * can be audited quickly from DM.
 */
export async function searchActiveSemanticFacts(
	query?: string,
	maxCount = 15,
): Promise<SemanticFact[]> {
	const store = await loadSemanticStore();
	const now = Date.now();
	const normalizedQuery = query ? normalizeName(query).trim() : "";

	const active = store.filter(
		(fact) => isFactActive(fact, now) && !fact.archivedAt,
	);
	const filtered = normalizedQuery
		? active.filter((fact) => {
				const haystack = normalizeName(
					`${fact.id} ${fact.subject ?? ""} ${fact.category} ${fact.content}`,
				);
				return haystack.includes(normalizedQuery);
			})
		: active.filter((fact) => fact.permanent);

	return filtered
		.sort(
			(a, b) =>
				Number(b.permanent === true) - Number(a.permanent === true) ||
				b.importance - a.importance ||
				(b.lastConfirmed ?? b.createdAt) - (a.lastConfirmed ?? a.createdAt),
		)
		.slice(0, maxCount);
}

export type RetireFactResult =
	| { status: "retired"; fact: SemanticFact }
	| { status: "not_found" }
	| { status: "ambiguous"; matches: SemanticFact[] };

/**
 * Soft-retire a single active fact (including permanent facts) on explicit
 * owner command. Matches exact id or a unique id prefix (>= 8 chars).
 */
export async function retireSemanticFactByOwner(
	idOrPrefix: string,
	now = Date.now(),
): Promise<RetireFactResult> {
	const needle = idOrPrefix.trim();
	if (!needle) return { status: "not_found" };

	return withSemanticLock(async () => {
		const store = await loadSemanticStore();
		const active = store.filter((fact) => isFactActive(fact, now));
		let matches = active.filter((fact) => fact.id === needle);
		if (matches.length === 0 && needle.length >= 8) {
			matches = active.filter((fact) => fact.id.startsWith(needle));
		}
		if (matches.length === 0) return { status: "not_found" };
		if (matches.length > 1) return { status: "ambiguous", matches };

		const target = matches[0];
		if (!target) return { status: "not_found" };
		target.supersededBy = "owner-retired";
		target.validUntil = now;
		target.confidence = 0;
		await saveSemanticStore(store);
		return { status: "retired", fact: target };
	});
}
