import { trackBackground } from "./background-tasks.ts";
import { logBotMessage, logUserMessage } from "./chat-logger.ts";
import {
	checkAndCancelResolvedFollowUps,
	detectAndStoreFollowUps,
} from "./follow-ups.ts";
import { registerIdentity } from "./identities.ts";
import { shouldGenerateImageNow } from "./image-scheduler.ts";
import {
	addMessageToSensory,
	loadSensory,
	passivePromotionBar,
	saveSensory,
	withChatLock,
} from "./memory/index.ts";
import { drainPromotionSpool } from "./memory/promotion.ts";
import { capabilities, isFullAccessActive } from "./prompt/modes.ts";
import type { InputRoute, TurnInput } from "./turn-stages.ts";
import type { ConversationMessage } from "./types.ts";
export async function prepareTurn(
	chatId: number,
	turn: TurnInput,
	route: InputRoute,
	incomingImage?: ConversationMessage["image"],
) {
	const {
		userId,
		username,
		directUserText,
		storedUserContent,
		name: userName,
	} = turn;
	if (
		capabilities.durableMemory &&
		userId &&
		(route.kind === "observe" || !route.alreadyRecorded)
	)
		await registerIdentity(userId, userName, username);
	const userTurnAlreadyRecorded =
		route.kind === "respond" && route.alreadyRecorded === true;
	const { buffer, overflow, allowPhotoRequest, shouldGenImage } =
		await withChatLock(chatId, async () => {
			const buf = await loadSensory(chatId);
			const allowPhotoRequest =
				route.kind === "respond" &&
				route.images !== false &&
				!route.groupQuestion &&
				capabilities.media &&
				buf.allowPhotoRequest === true;
			const previousTarget = buf.imageTargetTime;
			const previousWeek = buf.imageTargetDate;
			const shouldGenImage =
				route.kind === "respond" &&
				route.images !== false &&
				!route.groupQuestion &&
				capabilities.media &&
				(isFullAccessActive() || shouldGenerateImageNow(buf));
			if (userTurnAlreadyRecorded) {
				if (
					buf.imageTargetTime !== previousTarget ||
					buf.imageTargetDate !== previousWeek
				) {
					await saveSensory(buf);
				}
				return {
					buffer: buf,
					overflow: null,
					allowPhotoRequest,
					shouldGenImage,
				};
			}
			const userMessage: ConversationMessage = {
				role: "user",
				name: userName,
				userId,
				content: storedUserContent,
				userText: directUserText,
				userTextVerified: directUserText === undefined ? undefined : true,
				timestamp:
					route.kind === "observe"
						? (route.timestamp ?? Date.now())
						: Date.now(),
				image: incomingImage,
			};
			const overflow = await addMessageToSensory(
				buf,
				userMessage,
				route.kind === "observe"
					? { minImportance: passivePromotionBar(), source: "passive" }
					: {},
			);
			return { buffer: buf, overflow, allowPhotoRequest, shouldGenImage };
		});
	if (capabilities.durableMemory && !userTurnAlreadyRecorded) {
		trackBackground(
			"chat-log",
			logUserMessage(chatId, userName, storedUserContent),
		);
	}

	// Promote overflow to memory in background (spooled for retry on failure)
	if (overflow) {
		trackBackground("promotion", drainPromotionSpool(chatId));
	}

	// Follow-up detection and cancellation (DMs only, background)
	if (
		capabilities.proactive &&
		route.kind === "respond" &&
		route.proactive !== false &&
		!route.group &&
		directUserText?.trim()
	) {
		const sourceMessageAt =
			buffer.messages.findLast((m) => m.role === "user")?.timestamp ??
			Date.now();
		trackBackground(
			"follow-up-cancel",
			checkAndCancelResolvedFollowUps(chatId, directUserText, sourceMessageAt),
		);
		const recentText = buffer.messages
			.filter((m) => m.role === "user" && m.userTextVerified === true)
			.map((m) => m.userText)
			.join("\n");
		trackBackground(
			"follow-up-detect",
			detectAndStoreFollowUps(
				chatId,
				recentText,
				directUserText,
				sourceMessageAt,
			),
		);
	}

	return { buffer, allowPhotoRequest, shouldGenImage };
}
export async function recordReply(
	chatId: number,
	botMessage: ConversationMessage,
) {
	// Serialize per chat: a concurrent user turn arriving right now must not
	// race with this append. Reload the buffer under the lock so we don't
	// clobber its state with the stale in-memory copy.
	const botOverflow = await withChatLock(chatId, async () => {
		const fresh = await loadSensory(chatId);
		return addMessageToSensory(fresh, botMessage);
	});
	if (capabilities.durableMemory)
		trackBackground("chat-log", logBotMessage(chatId, botMessage.content));

	// Promote bot overflow too (spooled for retry on failure)
	if (botOverflow) {
		trackBackground("promotion", drainPromotionSpool(chatId));
	}
}
