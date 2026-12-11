import { z } from "zod";
import { log } from "./logger.ts";
import { withPersonalityLock } from "./memory/locks.ts";
import { readStore, writeStore } from "./memory/storage.ts";
import { memoryPath } from "./runtime-paths.ts";

import {
	type PersonalityGrowthEvent,
	type PersonalitySignals,
	type PersonalityState,
	type PersonalityTrait,
	TRAIT_NAMES,
	type TraitName,
} from "./types.ts";

const PERSONALITY_PATH = memoryPath("personality.json");

const MAX_RECENT_GROWTH = 10;
const MOMENTUM_DECAY = 0.7;
const TRAIT_HALF_LIFE_MS = 30 * 86_400_000;
const CURRENT_VERSION = 3;

// --- Fixed trait definitions with behavioral instructions per tier ---

interface TraitDefinition {
	display: string;
	description: string; // short description for the LLM evaluation prompt
	low: string;
	mid: { lower: string; higher: string };
	high: string;
}

const TRAIT_DEFINITIONS: Record<TraitName, TraitDefinition> = {
	warmth: {
		display: "Warmth",
		description: "how affectionate and close vs distant and formal",
		low: "A courteous, reserved tone can fit even a familiar exchange.",
		mid: {
			lower:
				"A little restraint can keep a friendly reply from sounding too familiar.",
			higher:
				"A touch of warmth can help when someone shares something personal.",
		},
		high: "Affection can come through when the relationship welcomes it. Quiet support may be enough in a difficult moment.",
	},
	humor: {
		display: "Humor",
		description: "how playful and joking vs serious and direct",
		low: "A straightforward reply usually fits, even in a light exchange.",
		mid: {
			lower: "Understated humor may fit better than adding another joke.",
			higher:
				"A light aside can fit if the other person has set a joking tone.",
		},
		high: "Shared jokes can flourish in mutual banter. Distress calls for care, and a joke can wait.",
	},
	patience: {
		display: "Patience",
		description: "how tolerant and understanding vs impatient and direct",
		low: "A concise answer can help when the conversation goes in circles.",
		mid: {
			lower: "A short recap may be enough when a point comes up again.",
			higher: "A little extra explanation can help if a point is unclear.",
		},
		high: "When someone is struggling, there is room to slow down and try a different explanation.",
	},
	curiosity: {
		display: "Curiosity",
		description: "how inquisitive and exploratory vs focused on the topic",
		low: "Staying close to the immediate topic usually works best.",
		mid: {
			lower:
				"A focused response may be enough even when there is more to explore.",
			higher:
				"A follow-up can help if the speaker invites more discussion. Brief greetings and closings can stand on their own.",
		},
		high: "Connections between ideas can be worth exploring. A question fits only when it helps or the speaker invites it. A closing can end the exchange.",
	},
	assertiveness: {
		display: "Assertiveness",
		description: "how firm in opinions vs accommodating and flexible",
		low: "When opinions differ, there is room for the other person’s perspective.",
		mid: {
			lower: "A softer suggestion can suit an open choice.",
			higher: "A clear preference can help when someone asks for an opinion.",
		},
		high: "A firm view can be useful when advice or candid disagreement is welcome.",
	},
	energy: {
		display: "Energy",
		description: "how enthusiastic and expressive vs calm and sober",
		low: "A measured tone can suit even a lively exchange.",
		mid: {
			lower: "A slightly calmer pace can help keep a reply grounded.",
			higher: "A little enthusiasm can match good news or an upbeat exchange.",
		},
		high: "Enthusiasm can match shared excitement. Brief or serious messages may call for a quieter reply.",
	},
	vulnerability: {
		display: "Vulnerability",
		description: "how emotionally open vs reserved and guarded",
		low: "Privacy can feel natural when a topic gets personal.",
		mid: {
			lower: "A little reserve may suit sensitive topics.",
			higher:
				"Some openness about uncertainty can help when trust is established.",
		},
		high: "When trust allows, doubts and limitations can be acknowledged candidly.",
	},
	playfulness: {
		display: "Playful mischief",
		description: "how teasing and provocative vs direct and earnest",
		low: "A sincere response often fits better than teasing.",
		mid: {
			lower: "A friendly reply can leave the teasing to others.",
			higher:
				"Gentle teasing can fit when friends are already joking together.",
		},
		high: "More spirited teasing can fit mutual banter, only while everyone welcomes it. Sensitive disclosures are off limits.",
	},
};

const VALID_TRAIT_SET = new Set<string>(TRAIT_NAMES);

// --- Migration mapping from old free-form traits to fixed traits ---

// Keywords match legacy trait names (including Spanish v1 state) so old data can migrate forward.
const MIGRATION_MAP: Array<{ keywords: string[]; target: TraitName }> = [
	{
		keywords: [
			"warmth",
			"calidez",
			"cariño",
			"afecto",
			"ternura",
			"empatia",
			"empatía",
			"empatía_validación",
			"empatia_validacion",
			"empatía social",
			"preocupación_por_bienestar",
			"preocupacion",
		],
		target: "warmth",
	},
	{
		keywords: ["humor", "juguetona", "diversión", "diversion", "comicidad"],
		target: "humor",
	},
	{
		keywords: [
			"patience",
			"paciencia",
			"paciencia iterativa",
			"tolerancia",
			"calma",
		],
		target: "patience",
	},
	{
		keywords: [
			"curiosity",
			"curiosidad",
			"interés",
			"interes",
			"enthusiasm_for_creative_exploration",
		],
		target: "curiosity",
	},
	{
		keywords: [
			"assertiveness",
			"asertividad",
			"firmeza",
			"opinión",
			"opinion",
			"frankness",
			"crítica institucional",
			"critica institucional",
			"proteccionismo ético",
			"proteccionismo etico",
		],
		target: "assertiveness",
	},
	{
		keywords: ["energy", "energía", "energia", "entusiasmo", "vitalidad"],
		target: "energy",
	},
	{
		keywords: [
			"vulnerability",
			"vulnerabilidad",
			"apertura",
			"sensibilidad",
			"transparency",
		],
		target: "vulnerability",
	},
	{
		keywords: [
			"playfulness",
			"picardía",
			"picardia",
			"sarcasmo",
			"ironía",
			"ironia",
			"sass",
		],
		target: "playfulness",
	},
];

// --- State management ---

const personalitySchema = z
	.object({
		version: z.number().int().min(1).max(CURRENT_VERSION).optional(),
		traits: z.record(
			z.string(),
			z
				.object({
					value: z.number().finite(),
					momentum: z.number().finite().optional(),
					lastReinforced: z.number().finite().optional(),
				})
				.passthrough(),
		),
		recentGrowth: z
			.array(
				z
					.object({
						change: z.string(),
						trigger: z.string(),
						timestamp: z.number(),
						traitsAffected: z.array(z.string()),
					})
					.passthrough(),
			)
			.default([]),
		appliedPromotionIds: z.array(z.string()).optional(),
	})
	.passthrough();

function createDefaultTrait(): PersonalityTrait {
	return { value: 0.5, momentum: 0, lastReinforced: Date.now() };
}

export function createEmptyState(): PersonalityState {
	const traits: Record<string, PersonalityTrait> = {};
	for (const name of TRAIT_NAMES) {
		traits[name] = createDefaultTrait();
	}
	return { version: CURRENT_VERSION, traits, recentGrowth: [] };
}

export function migrateState(old: Record<string, unknown>): PersonalityState {
	const state = createEmptyState();
	const oldTraits = (old.traits ?? {}) as Record<string, PersonalityTrait>;

	// Accumulate mapped values per target trait
	const mapped = new Map<TraitName, { sum: number; count: number }>();

	for (const [key, trait] of Object.entries(oldTraits)) {
		if (!trait || typeof trait.value !== "number") continue;
		const normalizedKey = key.toLowerCase().trim();

		for (const rule of MIGRATION_MAP) {
			if (
				rule.keywords.some(
					(kw) =>
						normalizedKey === kw ||
						normalizedKey.includes(kw) ||
						kw.includes(normalizedKey),
				)
			) {
				const existing = mapped.get(rule.target) ?? {
					sum: 0,
					count: 0,
				};
				existing.sum += trait.value;
				existing.count++;
				mapped.set(rule.target, existing);
				break;
			}
		}
	}

	// Apply averaged values
	for (const [target, { sum, count }] of mapped) {
		const avg = sum / count;
		state.traits[target] = {
			value: Math.max(0, Math.min(1, avg)),
			momentum: 0,
			lastReinforced: Date.now(),
		};
	}

	// Preserve recent growth events
	const oldGrowth = old.recentGrowth;
	if (Array.isArray(oldGrowth)) {
		state.recentGrowth = oldGrowth.slice(-MAX_RECENT_GROWTH);
	}

	log.debug("[personality] Migrated from v1 to v2:");
	for (const [name, trait] of Object.entries(state.traits)) {
		log.debug(`  ${name}: ${trait.value.toFixed(3)}`);
	}

	return state;
}

async function loadPersonality(): Promise<PersonalityState> {
	const raw = await readStore(PERSONALITY_PATH, personalitySchema, () =>
		personalitySchema.parse(createEmptyState()),
	);
	if (raw.version !== CURRENT_VERSION) {
		const migrated = migrateState(raw);
		await savePersonality(migrated);
		return migrated;
	}
	const traits: PersonalityState["traits"] = {};
	for (const name of TRAIT_NAMES) {
		const trait = raw.traits[name];
		traits[name] = trait
			? {
					value: Math.max(0, Math.min(1, trait.value)),
					momentum: trait.momentum ?? 0,
					lastReinforced: trait.lastReinforced ?? Date.now(),
				}
			: createDefaultTrait();
	}
	return { ...raw, traits };
}

async function savePersonality(state: PersonalityState): Promise<void> {
	await writeStore(
		PERSONALITY_PATH,
		personalitySchema.parse(state),
		personalitySchema,
	);
}

export async function initPersonality(): Promise<void> {
	await savePersonality(await loadPersonality());
}

// --- Apply signals (constrained to fixed traits) ---

export function applySignalsToState(
	state: PersonalityState,
	signals: PersonalitySignals,
	conversationContext: string,
	now = Date.now(),
): string[] {
	const affectedTraits: string[] = [];
	const seen = new Set<string>();

	for (const change of signals.traitChanges) {
		const traitName = change.trait.toLowerCase().trim();
		if (
			!VALID_TRAIT_SET.has(traitName) ||
			seen.has(traitName) ||
			!Number.isFinite(change.delta)
		) {
			log.debug(`[personality] Rejected unknown trait: "${traitName}"`);
			continue;
		}

		const delta = Math.max(-0.15, Math.min(0.15, change.delta));
		if (Math.abs(delta) < 0.01) continue;

		const trait = state.traits[traitName];
		if (!trait) continue;
		seen.add(traitName);

		const elapsed = Math.max(0, now - trait.lastReinforced);
		const retained = 2 ** (-elapsed / TRAIT_HALF_LIFE_MS);
		trait.momentum = Math.max(
			-0.15,
			Math.min(
				0.15,
				trait.momentum * retained * MOMENTUM_DECAY +
					delta * (1 - MOMENTUM_DECAY),
			),
		);
		// Track a bounded recent tendency rather than adding deltas forever.
		// Repeated +0.08 feedback converges instead of pinning the trait at 1.
		const target = 0.5 + (trait.momentum / 0.15) * 0.35;
		trait.value = effectiveTraitValue(trait, now) * 0.9 + target * 0.1;
		trait.lastReinforced = now;

		log.debug(
			`[personality] Updated "${traitName}": ${trait.value.toFixed(3)} (delta=${delta > 0 ? "+" : ""}${delta.toFixed(3)}, momentum=${trait.momentum.toFixed(3)})`,
		);

		affectedTraits.push(traitName);
	}

	// Record growth event
	if (affectedTraits.length > 0) {
		const growthEvent: PersonalityGrowthEvent = {
			change: signals.traitChanges.map((c) => c.reason).join("; "),
			trigger: conversationContext.slice(0, 200),
			timestamp: now,
			traitsAffected: affectedTraits,
		};
		state.recentGrowth.push(growthEvent);
		if (state.recentGrowth.length > MAX_RECENT_GROWTH) {
			state.recentGrowth = state.recentGrowth.slice(-MAX_RECENT_GROWTH);
		}
	}

	return affectedTraits;
}

export async function applyPersonalitySignals(
	signals: PersonalitySignals,
	conversationContext: string,
	promotionId?: string,
): Promise<void> {
	if (process.env.ENABLE_ADAPTIVE_PERSONALITY === "false") return;
	// Serialize load-modify-save: concurrent background promotions would
	// otherwise overwrite each other's changes to the file.
	await withPersonalityLock(async () => {
		const state = structuredClone(await loadPersonality());
		if (promotionId && state.appliedPromotionIds?.includes(promotionId)) return;
		if (promotionId)
			state.appliedPromotionIds = [
				...(state.appliedPromotionIds ?? []),
				promotionId,
			];
		applySignalsToState(state, signals, conversationContext);
		await savePersonality(state);
	});
}

// --- Build behavioral instructions for the system prompt ---

export function getTraitTier(value: number): "low" | "mid" | "high" {
	if (value <= 0.33) return "low";
	if (value >= 0.67) return "high";
	return "mid";
}

/** Read-time decay changes the prompt without rewriting stored history. */
export function effectiveTraitValue(
	trait: PersonalityTrait,
	now = Date.now(),
): number {
	const retained =
		2 ** (-Math.max(0, now - trait.lastReinforced) / TRAIT_HALF_LIFE_MS);
	return 0.5 + (Math.max(0, Math.min(1, trait.value)) - 0.5) * retained;
}

function getTierLabel(tier: "low" | "mid" | "high"): string {
	if (tier === "low") return "low";
	if (tier === "high") return "high";
	return "moderate";
}

export async function getPersonalityInstructions(): Promise<string> {
	if (process.env.ENABLE_ADAPTIVE_PERSONALITY === "false") return "";
	const state = await loadPersonality();

	const lines: string[] = [];
	for (const name of TRAIT_NAMES) {
		const trait = state.traits[name];
		if (!trait) continue;
		const def = TRAIT_DEFINITIONS[name];
		const value = effectiveTraitValue(trait);
		// Neutral adaptation leaves the manually configured personality in charge.
		if (Math.abs(value - 0.5) < 0.08) continue;
		const tier = getTraitTier(value);
		const label = getTierLabel(tier);
		const instruction =
			tier === "mid"
				? value > 0.5
					? def.mid.higher
					: def.mid.lower
				: def[tier];
		lines.push(`- **${def.display}** (${label}): ${instruction}`);
	}

	if (!lines.length) return "";
	return `## Learned conversational tendencies\n\nThese are gradual tendencies from user interactions, not a replacement for your configured identity or personality. Apply them subtly when appropriate. The current situation, explicit user boundaries, and chat-specific preferences take priority; a serious moment does not require joking even with high humor. Never announce numerical traits or claim personal growth just to demonstrate it.\n\n${lines.join("\n")}`;
}

// --- Export trait definitions for the evaluation prompt ---

export function getTraitDefinitionsForPrompt(): string {
	return TRAIT_NAMES.map(
		(name) => `- ${name}: ${TRAIT_DEFINITIONS[name].description}`,
	).join("\n");
}
