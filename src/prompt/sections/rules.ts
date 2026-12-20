import {
	CHARACTER_COHERENCE,
	FOLLOW_UP_REPLY,
} from "../../character-guidance.ts";
import { loadConfig } from "../../config.ts";
import { normalizeName } from "../../memory/queries.ts";
import type { PromptContext, PromptSection, PromptSpeaker } from "../types.ts";

function behaviorBullets(ctx: PromptContext) {
	return [
		"Always respond in the language you are spoken to in.",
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
	"If asked for a photo, dodge it gracefully, unless the system requests it (weekly image or explicit allowed request).";

function groupBullets(ctx: PromptContext) {
	return [
		"In group chats, behave like a regular member of the group, not like a customer-support bot.",
		"You may join naturally when you have something useful, funny, warm, clarifying, or timely to add.",
		"Don't monopolize the conversation. If your reply would be low-value, repetitive, or too eager, respond exactly `[SILENCE]`.",
		ctx.channel?.reactions === false
			? "Respond when tagged or replied to directly."
			: "If tagged or replied to directly: respond unless the best response is a simple reaction.",
		...(ctx.channel?.quotedReplies === false
			? []
			: [
					"Quote control: default to a normal message. Prefix `[QUOTE_REPLY]` only when your answer must be visually attached to the latest message because it responds to a specific quoted, older, or media message and would be ambiguous without the quote.",
				]),
		...(ctx.channel?.reactions === false
			? []
			: [
					"For simple acknowledgment use `[REACT:emoji]`. Emojis: 👍 👎 ❤ 🔥 😁 🤔 😢 🎉 👏 🙏",
				]),
	];
}

function bulletList(heading: string, bullets: string[]): string {
	return `## ${heading}\n\n${bullets.map((b) => `- ${b}`).join("\n")}`;
}

export const rulesBehavior: PromptSection = {
	id: "rules.behavior",
	render(ctx: PromptContext) {
		const customRules = ctx.botRules ?? {};
		const bullets = [CHARACTER_COHERENCE, ...behaviorBullets(ctx)];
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
		else if (!ctx.mode.fullAccess) {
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
		const customRules = ctx.botRules ?? {};
		const speakerBullets = groupSpeakerBullets(ctx);
		if (ctx.groupQuestion) {
			return bulletList("Group Behavior", [
				groupAudience,
				"If the speaker is asking anyone in the group for information or practical help, give a brief, useful answer in your usual voice.",
				"Ask a focused question if you need one detail to identify the answer. Use public lookup when it would help verify the answer and the tool is available.",
				"Use the group exchange and public facts. Keep private memories out of the reply.",
				...speakerBullets,
				...(customRules.groupRules ?? []),
			]);
		}
		if (ctx.groupContinuation) {
			return bulletList("Group Behavior", [
				groupAudience,
				"Check that the latest speaker is continuing an earlier exchange with you, possibly after a pause or across several consecutive messages. If uncertain, return exactly [SILENCE].",
				"Answer the substance or play along briefly with a challenge, joke or disagreement." +
					(ctx.channel?.reactions === false
						? ""
						: " A reaction is enough for a simple acknowledgment."),
				"Keep it brief and conversational.",
				...(ctx.channel?.quotedReplies === false
					? []
					: [
							"Do not use `[QUOTE_REPLY]` for casual continuation unless the latest message would be unclear without a quote.",
						]),
				...speakerBullets,
				...(customRules.groupRules ?? []),
			]);
		}
		if (ctx.groupAutoReply) {
			return bulletList("Group Behavior", [
				groupAudience,
				"Consider whether there is room for you to participate like another member of the group.",
				"Respond only if you can add something useful, funny, warm, clarifying, or timely to the latest exchange.",
				"If answering would feel like interrupting, seeking attention, or adding noise, respond exactly `[SILENCE]`.",
				"Keep it brief and don't reference private memories or long-term history.",
				...(ctx.channel?.quotedReplies === false
					? []
					: [
							"Do not use `[QUOTE_REPLY]` for spontaneous participation unless the latest message would be unclear without a quote.",
						]),
				...speakerBullets,
				...(customRules.groupRules ?? []),
			]);
		}
		return bulletList("Group Behavior", [
			...groupBullets(ctx),
			...speakerBullets,
			...(customRules.groupRules ?? []),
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
