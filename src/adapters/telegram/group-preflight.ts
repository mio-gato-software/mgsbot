import type { Context } from "grammy";
import { isBotOff, isSleepingHour } from "../../bot-state.ts";
import { loadConfig } from "../../config.ts";
import type { MediaRoute } from "../../core/routing.ts";
import { resolveGroupRequest } from "../../group-autonomy.ts";
import {
	groupMemberTurn,
	groupPersonalityEnabled,
} from "../../group-personality.ts";
import { loadSensory } from "../../memory/sensory.ts";
import {
	getUserDisplayName,
	processConversation,
	telegramTurn,
} from "./conversation.ts";
import { groupFavorEvidence } from "./group-evidence.ts";

/** Attach the decision to this turn so an accepted request is evaluated only once.
 * A refusal or replay is handled before any external read or download. */
export async function preflightGroupWork(
	ctx: Context,
	route: MediaRoute,
	requestKind: "link" | "media" = "media",
): Promise<boolean> {
	if (
		!groupPersonalityEnabled() ||
		!ctx.chat ||
		route.groupQuestion ||
		(route.mentionType === "none" && !route.groupContinuation) ||
		isBotOff() ||
		isSleepingHour()
	)
		return false;
	const userName = getUserDisplayName(ctx);
	const text = ctx.message?.text ?? ctx.message?.caption;
	const content = text || "[Shared attachment]";
	const turn = telegramTurn(ctx, content, userName);
	if (!groupMemberTurn(turn)) return false;
	const decision = await resolveGroupRequest(turn, {
		text,
		requestKind,
		evidence: groupFavorEvidence(ctx, requestKind),
		character: loadConfig().personality,
		recentMessages: (await loadSensory(turn.chatId)).messages,
	});
	route.groupRequestDecision = decision;
	if (decision.kind === "handled") return true;
	if (
		decision.kind !== "decline" &&
		!(decision.kind === "resume" && decision.previous.evidence)
	)
		return false;
	await processConversation(ctx, content, userName, {
		...route,
		botOff: isBotOff(),
		isSleepingHour: isSleepingHour(),
	});
	return true;
}
