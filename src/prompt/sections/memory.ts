import {
	getIdentityByUserIdInStore,
	type IdentityStore,
	resolveIdentityInStore,
} from "../../identities.ts";
import { normalizeName } from "../../memory/queries.ts";
import { factSubjectKey } from "../../memory/semantic.ts";
import type { SemanticFact } from "../../types.ts";
import type { PromptContext, PromptSection } from "../types.ts";

function formatTimeAgo(timestamp: number): string {
	const now = Date.now();
	const diffMs = now - timestamp;
	const diffHours = diffMs / (1000 * 60 * 60);
	const diffDays = diffMs / (1000 * 60 * 60 * 24);

	if (diffHours < 1) return "a moment ago";
	if (diffHours < 24) return `${Math.round(diffHours)} hours ago`;
	if (diffDays < 2) return "yesterday";
	if (diffDays < 7) return `${Math.round(diffDays)} days ago`;
	return `${Math.round(diffDays / 7)} weeks ago`;
}

function formatFactAge(fact: SemanticFact): string {
	const reference = fact.lastConfirmed ?? fact.createdAt;
	if (!reference) return "";
	return ` _(heard ${formatTimeAgo(reference)}${fact.archivedAt ? "; archived historical memory, may no longer be current" : ""})_`;
}

function groupBySubject(
	facts: SemanticFact[],
	identities?: IdentityStore,
): Array<{ displayName: string; facts: SemanticFact[] }> {
	const grouped = new Map<string, SemanticFact[]>();
	const displayNames = new Map<string, string>();
	const userIds = new Map<string, number>();

	for (const fact of facts) {
		const subject = fact.subject ?? "Unknown";
		const key = factSubjectKey(fact, identities) || "name:unknown";
		const existing = grouped.get(key) ?? [];
		existing.push(fact);
		grouped.set(key, existing);

		if (key.startsWith("uid:")) {
			const uid = Number.parseInt(key.slice(4), 10);
			if (Number.isFinite(uid)) {
				userIds.set(key, uid);
				const identity = identities
					? getIdentityByUserIdInStore(identities, uid)
					: undefined;
				if (identity?.canonicalName) {
					displayNames.set(key, identity.canonicalName);
					continue;
				}
			}
		}

		const currentDisplay = displayNames.get(key) ?? "";
		if (subject.length > currentDisplay.length) {
			displayNames.set(key, subject);
		}
	}

	// If two distinct people share the same display name, disambiguate headings
	// using @username (or user id) so the model never merges them.
	const nameCounts = new Map<string, number>();
	for (const name of displayNames.values()) {
		const norm = normalizeName(name).trim();
		nameCounts.set(norm, (nameCounts.get(norm) ?? 0) + 1);
	}

	return Array.from(grouped, ([key, groupFacts]) => {
		const baseName = displayNames.get(key) ?? key;
		const norm = normalizeName(baseName).trim();
		let displayName = baseName;
		if ((nameCounts.get(norm) ?? 0) > 1) {
			const uid = userIds.get(key);
			const identity =
				uid !== undefined && identities
					? getIdentityByUserIdInStore(identities, uid)
					: undefined;
			if (identity?.username) {
				displayName = `${baseName} (@${identity.username})`;
			} else if (uid !== undefined) {
				displayName = `${baseName} (member #${uid})`;
			}
		}
		return { displayName, facts: groupFacts };
	});
}

function buildActiveSubjectKeys(ctx: PromptContext): Set<string> | null {
	const names = [...(ctx.activeNames ?? []), ...(ctx.mentionedNames ?? [])];
	const userIds = [
		...(ctx.activeUserIds ?? []),
		...(ctx.mentionedUserIds ?? []),
	];
	if (names.length === 0 && userIds.length === 0) return null;

	const keys = new Set<string>();
	for (const uid of userIds) keys.add(`uid:${uid}`);
	for (const name of names) {
		const trimmed = name.trim();
		if (!trimmed) continue;
		if (ctx.identities) {
			const resolved = resolveIdentityInStore(ctx.identities, trimmed);
			if (resolved) keys.add(`uid:${resolved.userId}`);
		}
		keys.add(`name:${normalizeName(trimmed).replace(/\s+/g, " ").trim()}`);
	}
	return keys;
}

export const memoryEpisodes: PromptSection = {
	id: "memory.episodes",
	render(ctx: PromptContext) {
		if (ctx.relevantEpisodes.length === 0) return null;
		const episodesText = ctx.relevantEpisodes
			.map((e) => {
				const who = e.participants.length
					? ` (${e.participants.join(", ")})`
					: "";
				return `- [${formatTimeAgo(e.timestamp)}]${who} ${e.summary}`;
			})
			.join("\n");
		return `## Recent memories\nEpisodes from past conversations:\n${episodesText}`;
	},
};

export const memoryRelationship: PromptSection = {
	id: "memory.relationship",
	render(ctx: PromptContext) {
		const memory = ctx.relationshipMemory;
		if (!memory?.summary) return null;

		let section =
			"## Relationship memory\nThis is a living sense of the relationship, not a script. Let it influence tone subtly; don't mention it unless it naturally fits.";
		section += `\nTone: ${memory.tone}`;
		section += `\nSummary: ${memory.summary}`;

		const notableDynamics = memory.notableDynamics ?? [];
		const openThreads = memory.openThreads ?? [];

		if (notableDynamics.length > 0) {
			section += "\nNotable dynamics:";
			for (const dynamic of notableDynamics) {
				section += `\n  - ${dynamic}`;
			}
		}

		if (openThreads.length > 0) {
			section += "\nThreads that still feel alive:";
			for (const thread of openThreads) {
				section += `\n  - ${thread}`;
			}
		}

		return section;
	},
};

export const memoryChapters: PromptSection = {
	id: "memory.chapters",
	render(ctx: PromptContext) {
		if (!ctx.recentChapters?.length) return null;
		const chapters = ctx.recentChapters
			.map(
				(chapter) =>
					`- [${chapter.month}] ${chapter.title}: ${chapter.summary}`,
			)
			.join("\n");
		return `## Long-term chapters\nCompressed narrative memory from recent months. Use it for continuity, not as something to recite.\n${chapters}`;
	},
};

export const memoryPermanentPersons: PromptSection = {
	id: "memory.permanentFacts.persons",
	render(ctx: PromptContext) {
		if (!ctx.permanentFacts?.length) return null;
		const personPermanent = ctx.permanentFacts.filter(
			(f) => f.category === "person",
		);
		if (personPermanent.length === 0) return null;

		let section =
			"## Core facts about people\nThese are permanent biographical facts you must NEVER forget.";
		for (const { displayName, facts } of groupBySubject(
			personPermanent,
			ctx.identities,
		)) {
			section += `\n### ${displayName}`;
			for (const fact of facts) {
				section += `\n  - ${fact.content}`;
			}
		}
		return section;
	},
};

export const memoryPermanentOther: PromptSection = {
	id: "memory.permanentFacts.other",
	render(ctx: PromptContext) {
		if (!ctx.permanentFacts?.length) return null;
		const otherPermanent = ctx.permanentFacts.filter(
			(f) => f.category !== "person",
		);
		if (otherPermanent.length === 0) return null;
		const text = otherPermanent.map((f) => `- ${f.content}`).join("\n");
		return `## Permanent facts\n${text}`;
	},
};

export const memoryPersons: PromptSection = {
	id: "memory.persons",
	render(ctx: PromptContext, recordFactEnd) {
		const personFacts = ctx.relevantFacts.filter(
			(f) => f.category === "person",
		);
		if (personFacts.length === 0) return null;

		const activeKeys = buildActiveSubjectKeys(ctx);
		const filtered = activeKeys
			? personFacts.filter((f) => {
					const key = factSubjectKey(f, ctx.identities);
					return !!key && activeKeys.has(key);
				})
			: personFacts;

		if (filtered.length === 0) return null;

		let section =
			"## What you know about the members\nThis information is CONTEXT, not a script. Each fact is annotated with when you heard it — treat older items skeptically (a plan or activity from days ago is likely no longer current). Only mention a fact if it comes up NATURALLY in the conversation. NEVER force a mention. If the topic has no connection to what you know, don't bring it up.";
		for (const { displayName, facts } of groupBySubject(
			filtered,
			ctx.identities,
		)) {
			section += `\n### ${displayName}`;
			for (const fact of facts) {
				section += `\n  - ${fact.content}${formatFactAge(fact)}`;
				recordFactEnd?.(fact.id, section.length);
			}
		}
		return section;
	},
};

export const memoryGeneralFacts: PromptSection = {
	id: "memory.generalFacts",
	render(ctx: PromptContext, recordFactEnd) {
		const generalFacts = ctx.relevantFacts.filter(
			(f) => f.category !== "person",
		);
		if (generalFacts.length === 0) return null;
		let section =
			"## General facts\nEach fact is annotated with when you heard it — older items may be stale. Only mention these facts if they're relevant to the current conversation topic.";
		for (const fact of generalFacts) {
			section += `\n- ${fact.content}${formatFactAge(fact)}`;
			recordFactEnd?.(fact.id, section.length);
		}
		return section;
	},
};
