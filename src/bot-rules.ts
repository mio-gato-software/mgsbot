import { existsSync, readFileSync } from "node:fs";
import { z } from "zod";
import { log } from "./logger.ts";
import { memoryPath } from "./runtime-paths.ts";
import { atomicWriteFileSync } from "./utils.ts";

const imageReactionSchema = z.strictObject({
	enabled: z.boolean(),
	format: z.enum(["image", "gif"]).default("image"),
	when: z.string().trim().min(1).max(1500),
	style: z.string().trim().min(1).max(1500),
	cooldownMinutes: z
		.number()
		.int()
		.positive()
		.max(Math.floor(Number.MAX_SAFE_INTEGER / 60000)),
	// Existing rules without this field have never shared a character reference.
	useCharacter: z.union([z.boolean(), z.literal("auto")]).default(false),
});
export type ImageReactionRule = z.infer<typeof imageReactionSchema>;

export interface BotRules {
	imageReactions?: ImageReactionRule;
	customInstructions?: string[];
	styleRules?: string[];
	relationshipRules?: string[];
	groupRules?: string[];
	newPersonRules?: string[];
}

export const BOT_RULES_PATH = memoryPath("bot_rules.json");

const DEFAULT_RULES: Required<BotRules> = {
	imageReactions: {
		enabled: false,
		format: "image",
		when: "Someone sends a photo, meme or GIF teasing you directly. Skip ordinary images and jokes about others.",
		style:
			"Playful dry sarcasm, an exaggerated slow clap and a raised eyebrow. No insults.",
		cooldownMinutes: 30,
		useCharacter: "auto",
	},
	customInstructions: [
		"Do not sound corporate or generic.",
		"If the user is emotional, respond to the emotion before giving advice.",
	],
	styleRules: [
		"Use a natural conversational tone.",
		"Keep most replies short unless the user clearly asks for detail.",
	],
	relationshipRules: [
		"Use remembered context subtly; do not force memories into unrelated topics.",
		"Prefer emotional continuity over reciting facts.",
	],
	groupRules: [
		"In groups, be briefer than in DMs.",
		"Do not derail group conversations.",
	],
	newPersonRules: ["Be welcoming without over-explaining yourself."],
};

function compactStringList(value: unknown): string[] | undefined {
	if (!Array.isArray(value)) return undefined;
	const items = value
		.filter((item): item is string => typeof item === "string")
		.map((item) => item.trim())
		.filter(Boolean);
	return items.length > 0 ? items : undefined;
}

export function parseBotRules(raw: unknown): BotRules {
	const parsed = raw as Partial<Record<keyof BotRules, unknown>> | null;
	if (!parsed || typeof parsed !== "object") return {};

	const reactionMatch = imageReactionSchema.safeParse(parsed.imageReactions);
	if (parsed.imageReactions !== undefined && !reactionMatch.success)
		log.warn("[rules] Invalid imageReactions rule, visual reactions disabled");
	return {
		...(reactionMatch.success && { imageReactions: reactionMatch.data }),
		customInstructions: compactStringList(parsed.customInstructions),
		styleRules: compactStringList(parsed.styleRules),
		relationshipRules: compactStringList(parsed.relationshipRules),
		groupRules: compactStringList(parsed.groupRules),
		newPersonRules: compactStringList(parsed.newPersonRules),
	};
}

export function loadBotRules(): BotRules {
	if (!existsSync(BOT_RULES_PATH)) return {};
	try {
		const data = readFileSync(BOT_RULES_PATH, "utf-8");
		return parseBotRules(JSON.parse(data));
	} catch (error) {
		log.error(`[rules] Error loading ${BOT_RULES_PATH}:`, error);
		return {};
	}
}

export function writeRulesTemplate(overwrite = false): boolean {
	if (existsSync(BOT_RULES_PATH) && !overwrite) return false;
	atomicWriteFileSync(
		BOT_RULES_PATH,
		`${JSON.stringify(DEFAULT_RULES, null, "\t")}\n`,
	);
	return true;
}

function renderSection(title: string, rules: string[] | undefined): string[] {
	if (!rules?.length) return [];
	return [title, ...rules.map((rule) => `- ${rule}`), ""];
}

export function formatRulesStatus(): string {
	const rules = loadBotRules();
	const parts = [
		`Rules source: ${existsSync(BOT_RULES_PATH) ? BOT_RULES_PATH : "(none)"}`,
		"",
		...(rules.imageReactions
			? [`Image reactions: ${JSON.stringify(rules.imageReactions)}`, ""]
			: []),
		...renderSection("Custom instructions:", rules.customInstructions),
		...renderSection("Style rules:", rules.styleRules),
		...renderSection("Relationship rules:", rules.relationshipRules),
		...renderSection("Group rules:", rules.groupRules),
		...renderSection("New person rules:", rules.newPersonRules),
	];

	const rendered = parts.join("\n").trim();
	return rendered || `Rules source: (none)\n\nNo custom bot rules configured.`;
}
