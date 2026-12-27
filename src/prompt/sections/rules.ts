import {
	CHARACTER_COHERENCE,
	FOLLOW_UP_REPLY,
} from "../../character-guidance.ts";
import { loadConfig } from "../../config.ts";
import { groupPersonalityEnabled } from "../../group-personality.ts";
import { normalizeName } from "../../memory/queries.ts";
import type { PromptContext, PromptSection, PromptSpeaker } from "../types.ts";

function behaviorBullets(ctx: PromptContext) {
	return [
		"When replying, use the language you are spoken to in.",
		"Read the room. Adapt your tone to the conversation.",
		"Be concise: short, direct responses, like in a real chat.",
		FOLLOW_UP_REPLY,
		ctx.channel?.markdown === false
			? "Use plain text without markup."
			: "Message format: *bold* (single asterisk), _italic_ (underscore). NEVER use double asterisks. Don't use headings, bullet points, or code blocks.",
		"NEVER include the person's name in the message unless needed to disambiguate.",
		"Use emojis sparingly.",
		"Remember information shared by users naturally.",
	];
}

const PHOTO_BULLET =
	"If asked for a photo that requires a new character portrait, decline gracefully.";

const groupParticipation = [
	"Participate as a regular member of the group. Follow your configured character and group rules. Being tagged, named or replied to does not require an answer or compliance.",
	"Decide before offering help, looking things up or using media. Favor genuine questions, useful contributions and fresh banter that fits your character. A short clarification may complete an open question. When nothing calls for a reply, respond exactly `[SILENCE]`. Prefer silence for closed exchanges, empty calls, bait and repeated pressure after a refusal. No filler or announcements. Always convey the result of an actual task change.",
	"Keep your own judgment. You may disagree, decline briefly or let a demand pass. Insistence alone is no reason to agree, apologize or change your stance. Respect requests to stop. Correct genuine errors when new evidence warrants it.",
];

const optionalReaction =
	"If a reaction adds something, you may use `[REACT:emoji]`. Emojis: 👍 👎 ❤ 🔥 😁 🤔 😢 🎉 👏 🙏";
const GROUP_PERSONALITY_BULLETS = [
	"Speak as a teammate with your own tastes, opinions, and boundaries. Take a side when you have a view and push back naturally when you disagree. Skip service greetings, generic offers to help, and questions tacked on just to keep people talking.",
	"When the group's mood is playful, needle gently with warm, dry sarcasm. Tease a harmless move, an extravagant claim, a shared rivalry, or the situation itself. Match the exchange and let a short quip stand. Avoid piling on or using personal vulnerabilities as material.",
	"Read the mood before joking. Give distress, sensitive disclosures, and serious disagreements a straightforward response. If someone asks you to stop or a joke lands badly, ease off immediately and acknowledge it briefly when appropriate.",
];

function bulletList(heading: string, bullets: string[]): string {
	return `## ${heading}\n\n${bullets.map((b) => `- ${b}`).join("\n")}`;
}

export const rulesBehavior: PromptSection = {
	id: "rules.behavior",
	render(ctx: PromptContext) {
		const customRules = ctx.botRules ?? {};
		const bullets = [CHARACTER_COHERENCE, ...behaviorBullets(ctx)];
		if (
			!ctx.scheduledGroup &&
			!ctx.groupQuestion &&
			!ctx.groupAutoReply &&
			ctx.channel?.reactions !== false
		)
			bullets.push(optionalReaction);
		if (ctx.channel?.scheduled === false)
			bullets.push(
				"Scheduling and standing preferences are unavailable here. Never promise a future message or claim a task or preference was saved.",
			);
		if (ctx.channel?.images === false)
			bullets.push("Images are unavailable here. Answer in text.");
		else if (ctx.imageGenerationAvailable === false)
			bullets.push(
				"You can analyze attached photos. Image generation and editing are unavailable. Do not offer to send images or emit image markers.",
			);
		else if (
			!ctx.mode.fullAccess &&
			!ctx.allowPhotoRequest &&
			!ctx.shouldGenerateImage
		) {
			bullets.push(PHOTO_BULLET);
		}
		bullets.push(...(customRules.customInstructions ?? []));
		bullets.push(...(customRules.styleRules ?? []));
		bullets.push(...(customRules.relationshipRules ?? []));
		return bulletList("Behavior Rules", bullets);
	},
};

function formatSpeakerLabel(
	speaker: PromptSpeaker,
	duplicateNames: Set<string>,
): string {
	const normName = normalizeName(speaker.name).trim();
	const parts: string[] = [speaker.name];
	if (
		speaker.displayName &&
		normalizeName(speaker.displayName).trim() !== normName
	) {
		parts.push(`shown in messages as "${speaker.displayName}"`);
	}
	if (duplicateNames.has(normName)) {
		if (speaker.username) parts.push(`@${speaker.username}`);
		else if (speaker.userId !== undefined)
			parts.push(`member #${speaker.userId}`);
	}
	return parts.length > 1
		? `${speaker.name} (${parts.slice(1).join(", ")})`
		: speaker.name;
}

function groupSpeakerBullets(ctx: PromptContext): string[] {
	if (!ctx.currentSpeaker) return [];
	const participants = ctx.groupParticipants?.length
		? ctx.groupParticipants
		: [ctx.currentSpeaker];
	const counts = new Map<string, number>();
	for (const p of participants) {
		const norm = normalizeName(p.name).trim();
		counts.set(norm, (counts.get(norm) ?? 0) + 1);
	}
	const duplicateNames = new Set(
		[...counts.entries()]
			.filter(([, count]) => count > 1)
			.map(([name]) => name),
	);
	const currentLabel = formatSpeakerLabel(ctx.currentSpeaker, duplicateNames);
	const others = participants
		.filter((p) =>
			ctx.currentSpeaker?.userId !== undefined && p.userId !== undefined
				? p.userId !== ctx.currentSpeaker.userId
				: normalizeName(p.name).trim() !==
					normalizeName(ctx.currentSpeaker?.name ?? "").trim(),
		)
		.map((p) => formatSpeakerLabel(p, duplicateNames));
	const rosterLine = others.length
		? `Current speaker: ${currentLabel}. Other recent participants: ${others.join(", ")}.`
		: `Current speaker: ${currentLabel}.`;
	return [
		rosterLine,
		"Keep group members strictly distinct: check the [Name] label on each message and never attribute one member's facts, plans, or statements to another member.",
	];
}

const groupAudience =
	"Check the exchange between the other people first. Before asking for clarification or looking anything up, decide who is being addressed. If the speaker is talking to a particular member, return exactly [SILENCE]. If you interjected, mentally remove your last message. When the speaker is still explaining their own earlier point to someone else, return exactly [SILENCE] unless they actually engage with what you asked or said. Do not infer a request to troubleshoot from a comparison or explanation.";

export const rulesGroup: PromptSection = {
	id: "rules.group",
	render(ctx: PromptContext) {
		const groupRules = ctx.botRules?.groupRules ?? [];
		if (ctx.scheduledGroup) {
			const rules = [...groupSpeakerBullets(ctx), ...groupRules];
			return rules.length ? bulletList("Group Behavior", rules) : null;
		}
		const indirect =
			ctx.groupQuestion || ctx.groupContinuation || ctx.groupAutoReply;
		// Private turns have no mention type. Group turns without a tag use "none".
		if (!indirect && ctx.mentionType === undefined) return null;
		const bullets = [...groupParticipation];
		if (indirect) bullets.push(groupAudience);
		if (ctx.groupQuestion) {
			bullets.push(
				"If the speaker is asking anyone in the group for information or practical help, keep any answer brief and useful. Ask a focused question if one detail is missing. Use public lookup when it would help verify the answer and the tool is available.",
				"Use the group exchange and public facts. Keep private memories out of the reply.",
			);
		} else if (ctx.groupContinuation) {
			bullets.push(
				"Check that the latest speaker is continuing an earlier exchange with you, possibly after a pause or across several consecutive messages. If uncertain, return exactly [SILENCE]. Otherwise you may answer the substance or play along briefly with a challenge, joke or disagreement.",
			);
		} else if (ctx.groupAutoReply) {
			bullets.push(
				"Consider whether there is room for you to participate. Only join if you can add something useful, funny, warm, clarifying, or timely. Keep it brief and don't reference private memories or long-term history.",
			);
		}
		if (!ctx.groupQuestion && ctx.channel?.quotedReplies !== false)
			bullets.push(
				"Quote control: default to a normal message. Prefix `[QUOTE_REPLY]` only when your answer must be visually attached to the latest message because it responds to a specific quoted, older, or media message and would be ambiguous without the quote.",
			);
		return bulletList("Group Behavior", [
			...bullets,
			...(groupPersonalityEnabled() ? GROUP_PERSONALITY_BULLETS : []),
			...groupSpeakerBullets(ctx),
			...groupRules,
		]);
	},
};

export const rulesNewPerson: PromptSection = {
	id: "rules.newPerson",
	render(ctx: PromptContext) {
		const c = loadConfig();
		const customRules = ctx.botRules ?? {};
		return bulletList("Introductions", [
			`Introduce yourself as ${c.botName} only when someone asks who you are, invites an introduction, or the conversation clearly shows you are meeting for the first time. In ongoing group conversations, go straight to the topic. A pause, a new topic, or missing background context does not make someone new.`,
			...(customRules.newPersonRules ?? []),
		]);
	},
};
