import { log } from "./logger.ts";
import { withIdentityLock } from "./memory/locks.ts";
import { normalizeName } from "./memory/queries.ts";
import { identitiesSchema } from "./memory/schemas.ts";
import { readStore, writeStore } from "./memory/storage.ts";
import { memoryPath } from "./runtime-paths.ts";

const IDENTITIES_PATH = memoryPath("identities.json");

export interface PersonIdentity {
	userId: number;
	canonicalName: string;
	aliases: string[]; // All known normalized name variants
	username?: string;
	lastSeen: number;
}

export type IdentityStore = Record<string, PersonIdentity>;

export async function loadIdentityStore(): Promise<IdentityStore> {
	return readStore(IDENTITIES_PATH, identitiesSchema, () => ({}));
}

async function saveIdentities(store: IdentityStore): Promise<void> {
	await writeStore(IDENTITIES_PATH, store, identitiesSchema, true);
}

export async function initIdentities(): Promise<void> {
	await saveIdentities(await loadIdentityStore());
}

function normalizeIdentityTerm(name: string): string {
	return normalizeName(name).replace(/\s+/g, " ").trim();
}

function hasWordBoundaryPrefix(full: string, prefix: string): boolean {
	if (prefix.length < 2) return false;
	return full === prefix || full.startsWith(`${prefix} `);
}

function identityTerms(identity: PersonIdentity): string[] {
	const terms = new Set<string>();
	const canonical = normalizeIdentityTerm(identity.canonicalName);
	if (canonical) terms.add(canonical);
	for (const alias of identity.aliases) {
		const normalized = normalizeIdentityTerm(alias);
		if (normalized) terms.add(normalized);
	}
	return [...terms];
}

export function getIdentityByUserIdInStore(
	store: IdentityStore,
	userId: number,
): PersonIdentity | undefined {
	return store[String(userId)];
}

/**
 * Register or update an identity on every message.
 * If the display name changed, the old normalized name is added to aliases.
 * Returns the canonical name for this user.
 */
export function applyIdentityUpdate(
	store: IdentityStore,
	userId: number,
	displayName: string,
	username?: string,
	now = Date.now(),
): string {
	const key = String(userId);
	const normalized = normalizeIdentityTerm(displayName);

	const existing = store[key];
	if (existing) {
		// Name changed — add old normalized name to aliases if not already there
		const oldNormalized = normalizeIdentityTerm(existing.canonicalName);
		if (
			oldNormalized &&
			oldNormalized !== normalized &&
			!existing.aliases.includes(oldNormalized)
		) {
			existing.aliases.push(oldNormalized);
		}
		// Also ensure the new normalized name is in aliases
		if (normalized && !existing.aliases.includes(normalized)) {
			existing.aliases.push(normalized);
		}
		existing.canonicalName = displayName;
		if (username) existing.username = username;
		existing.lastSeen = now;
		return existing.canonicalName;
	}

	// New identity
	store[key] = {
		userId,
		canonicalName: displayName,
		aliases: normalized ? [normalized] : [],
		username,
		lastSeen: now,
	};

	log.debug(`[identities] Registered new identity: ${displayName} (${userId})`);
	return displayName;
}

export async function registerIdentity(
	userId: number,
	displayName: string,
	username?: string,
): Promise<string> {
	return withIdentityLock(async () => {
		const store = await loadIdentityStore();
		const canonical = applyIdentityUpdate(store, userId, displayName, username);
		await saveIdentities(store);
		return canonical;
	});
}

export interface ResolveIdentityOptions {
	/** Prefer resolving against these user IDs (e.g. speakers in the current chunk/chat). */
	preferredUserIds?: number[];
	/** If true, do not fall back to identities outside preferredUserIds. */
	scopeToPreferred?: boolean;
}

function matchIdentityInCandidates(
	candidates: PersonIdentity[],
	normalized: string,
): { identity: PersonIdentity | null; ambiguous: boolean } {
	const bareHandle = normalized.startsWith("@")
		? normalized.slice(1)
		: normalized;

	// Pass 1: exact canonical name, alias, or @username match
	const exact = candidates.filter((identity) => {
		if (identityTerms(identity).includes(normalized)) return true;
		if (
			identity.username &&
			normalizeIdentityTerm(identity.username) === bareHandle
		) {
			return true;
		}
		return false;
	});
	if (exact.length === 1)
		return { identity: exact[0] ?? null, ambiguous: false };
	if (exact.length > 1) return { identity: null, ambiguous: true };

	// Pass 2: word-boundary token prefix match (e.g. "lucia" <-> "lucia ejemplo",
	// never "luis" <-> "luisa" or ambiguous first-name collisions).
	const prefix = candidates.filter((identity) =>
		identityTerms(identity).some(
			(term) =>
				hasWordBoundaryPrefix(term, normalized) ||
				hasWordBoundaryPrefix(normalized, term),
		),
	);
	if (prefix.length === 1)
		return { identity: prefix[0] ?? null, ambiguous: false };
	if (prefix.length > 1) return { identity: null, ambiguous: true };

	return { identity: null, ambiguous: false };
}

/**
 * Resolve an extracted or display name to a unique known identity.
 * Uses exact match first, then word-boundary prefix match, and refuses
 * ambiguous matches instead of guessing the first entry in the store.
 */
export function resolveIdentityInStore(
	store: IdentityStore,
	rawName: string,
	options?: ResolveIdentityOptions,
): PersonIdentity | null {
	const normalized = normalizeIdentityTerm(rawName);
	if (!normalized) return null;

	if (options?.preferredUserIds?.length) {
		const preferred: PersonIdentity[] = [];
		const seen = new Set<number>();
		for (const userId of options.preferredUserIds) {
			if (seen.has(userId)) continue;
			seen.add(userId);
			const identity = getIdentityByUserIdInStore(store, userId);
			if (identity) preferred.push(identity);
		}
		if (preferred.length > 0) {
			const preferredMatch = matchIdentityInCandidates(preferred, normalized);
			if (preferredMatch.identity) return preferredMatch.identity;
			if (preferredMatch.ambiguous || options.scopeToPreferred) return null;
		} else if (options.scopeToPreferred) {
			return null;
		}
	}

	return matchIdentityInCandidates(Object.values(store), normalized).identity;
}

/**
 * Given an LLM-extracted subject name, find the best matching canonical name.
 * Checks exact alias match, then unambiguous word-boundary prefix match
 * (e.g. "Lucía" matches "Lucía Ejemplo", but "Luis" never matches "Luisa"
 * and shared first names return the raw name instead of guessing).
 */
export function resolveCanonicalNameInStore(
	store: IdentityStore,
	rawName: string,
	options?: ResolveIdentityOptions,
): string {
	return (
		resolveIdentityInStore(store, rawName, options)?.canonicalName ?? rawName
	);
}

export async function resolveCanonicalName(
	rawName: string,
	options?: ResolveIdentityOptions,
): Promise<string> {
	const store = await loadIdentityStore();
	return resolveCanonicalNameInStore(store, rawName, options);
}

/**
 * Returns normalized aliases for a specific userId that are NOT shared with
 * any other user in the store (safe for matching legacy subject-only facts).
 */
export function getUniqueAliasesForUserInStore(
	store: IdentityStore,
	userId: number,
): Set<string> {
	const target = getIdentityByUserIdInStore(store, userId);
	if (!target) return new Set();

	const otherTerms = new Set<string>();
	for (const identity of Object.values(store)) {
		if (identity.userId === userId) continue;
		for (const term of identityTerms(identity)) {
			otherTerms.add(term);
		}
	}

	const unique = new Set<string>();
	for (const term of identityTerms(target)) {
		if (!otherTerms.has(term)) unique.add(term);
	}
	return unique;
}

/**
 * Returns all normalized aliases for a given canonical name.
 * Used by getFactsForSubjects() to expand search.
 */
export function getAliasesForCanonicalInStore(
	store: IdentityStore,
	canonicalName: string,
): string[] {
	const normalized = normalizeIdentityTerm(canonicalName);
	if (!normalized) return [];

	const matches = Object.values(store).filter((identity) =>
		identityTerms(identity).includes(normalized),
	);
	if (matches.length === 1 && matches[0]) {
		return [...new Set(matches[0].aliases.map(normalizeIdentityTerm))].filter(
			Boolean,
		);
	}

	return [normalized];
}

export async function getAllAliasesForCanonical(
	canonicalName: string,
): Promise<string[]> {
	const store = await loadIdentityStore();
	return getAliasesForCanonicalInStore(store, canonicalName);
}

export function findMentionedIdentitiesInStore(
	store: IdentityStore,
	text: string,
): PersonIdentity[] {
	const normalizedText = ` ${normalizeName(text).replace(/[^\p{L}\p{N}_@]+/gu, " ")} `;
	const mentioned = new Map<number, PersonIdentity>();

	for (const identity of Object.values(store)) {
		const namesToCheck = [
			identity.canonicalName,
			identity.username,
			identity.username ? `@${identity.username}` : undefined,
			...identity.aliases,
		].filter((name): name is string => !!name);

		for (const name of namesToCheck) {
			const normalized = normalizeName(name)
				.replace(/[^\p{L}\p{N}_@]+/gu, " ")
				.trim();
			if (normalized.length < 3) continue;
			if (normalizedText.includes(` ${normalized} `)) {
				mentioned.set(identity.userId, identity);
				break;
			}
		}
	}

	return [...mentioned.values()];
}

export function findMentionedCanonicalNamesInStore(
	store: IdentityStore,
	text: string,
): string[] {
	return [
		...new Set(
			findMentionedIdentitiesInStore(store, text).map(
				(identity) => identity.canonicalName,
			),
		),
	];
}

export async function findMentionedCanonicalNames(
	text: string,
): Promise<string[]> {
	const store = await loadIdentityStore();
	return findMentionedCanonicalNamesInStore(store, text);
}
