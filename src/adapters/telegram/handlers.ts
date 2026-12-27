// Telegram admission, native commands and attachment routing.
import type { Bot, Context, MiddlewareFn } from "grammy";
import { isBotOff, isSleepingHour } from "../../bot-state.ts";
import { withChatAction } from "../../chat-actions.ts";
import { isBotConfigured, loadConfig } from "../../config.ts";
import { dispatchText } from "../../core/dispatch.ts";
import { log } from "../../logger.ts";
import { isTimeoutError } from "../../operation-deadline.ts";
import { isSimpleAssistantMode } from "../../prompt/modes.ts";
import { safeMediaExtension } from "../../utils.ts";
import { telegramBacklog } from "./bursts.ts";
import { registerCommands } from "./commands.ts";
import {
	getUserDisplayName,
	handleTelegramBacklog,
	isGroupChat,
	observeConversationTurn,
	processConversation,
} from "./conversation.ts";
import { handleDocument, registerDocumentHandler } from "./document.ts";
import { preflightGroupWork } from "./group-preflight.ts";
import { getRepliedBotImage } from "./images.ts";
import { downloadAndTranscribeByFileId } from "./media-handlers.ts";
import { handlePhoto, registerPhotoHandler } from "./photo.ts";
import { registerRenewalCallbacks } from "./renewal.ts";
import {
	buildReplyAwareTextContent,
	detectMentionType,
	getTelegramReplyContext,
	getTelegramUserName,
	routingInput,
	sanitizeBracketText,
} from "./routing.ts";
import type { SettingsPanel } from "./settings.ts";
import { processSetupConversation } from "./setup.ts";
import { audioFailureReply } from "./telegram-delivery.ts";
import { handleVideo } from "./video.ts";
import { registerVoiceHandlers } from "./voice.ts";

const ALLOWED_GROUP_ID = Number(process.env.ALLOWED_GROUP_ID);
const OWNER_USER_ID = Number(process.env.OWNER_USER_ID);

// User ids already told they lack access; reply once per id per process.
const notifiedUnauthorizedUsers = new Set<number>();
const MAX_NOTIFIED_UNAUTHORIZED_USERS = 1000;

export { isBotOff, isSleepingHour } from "../../bot-state.ts";
export type { MentionType } from "../../types.ts";
export {
	buildGroupResponseOptions,
	buildPassiveVoiceContent,
	buildReplyAwareTextContent,
	buildUntranscribedVoiceContent,
	buildVoiceContent,
	detectMentionType,
	getTelegramReplyContext,
	isUsableTranscription,
	shouldTranscribePassiveGroupVoice,
	type TelegramReplyContext,
} from "./routing.ts";

// Security: only allow the owner (DMs) and the permitted group
export const securityMiddleware: MiddlewareFn<Context> = async (ctx, next) => {
	const chatId = ctx.chat?.id;
	if (isGroupChat(ctx)) {
		if (chatId !== ALLOWED_GROUP_ID) {
			log.info(`[guard] Unauthorized group ${chatId}, leaving...`);
			if (chatId) {
				await ctx.api
					.leaveChat(chatId)
					.catch((e) => log.error("[guard] Failed to leave:", e));
			}
			return;
		}
	} else if (ctx.from?.id !== OWNER_USER_ID) {
		log.info(`[guard] Unauthorized DM from user ${ctx.from?.id}, ignoring`);
		const userId = ctx.from?.id;
		if (
			userId &&
			ctx.message &&
			!notifiedUnauthorizedUsers.has(userId) &&
			notifiedUnauthorizedUsers.size < MAX_NOTIFIED_UNAUTHORIZED_USERS
		) {
			notifiedUnauthorizedUsers.add(userId);
			await ctx.reply(
				`⚠️ No tienes acceso a este bot.\n\nTu ID de usuario es: \`${userId}\`\n\nComparte este ID con la persona que administra el bot para que te dé acceso.`,
				{ parse_mode: "Markdown" },
			);
		}
		return;
	}

	if (!isBotConfigured()) {
		if (ctx.from?.id === OWNER_USER_ID && !isGroupChat(ctx)) {
			const text = ctx.message?.text;
			if (text) {
				const userName = getUserDisplayName(ctx);
				await processSetupConversation(ctx, text, userName);
			} else {
				const lang = loadConfig().language ?? "es";
				await ctx.reply(
					lang === "en"
						? "Please use text to configure the bot."
						: "Por favor, usa texto para configurar el bot.",
				);
			}
		}
		return;
	}

	await next();
};

export const pausedMessageMiddleware: MiddlewareFn<Context> = async (
	ctx,
	next,
) => {
	const group = isGroupChat(ctx);
	if (!ctx.message || (!isBotOff() && !(group && isSleepingHour()))) {
		await next();
		return;
	}
	if (group && detectMentionType(ctx, ctx.me.id) === "none") return;
	try {
		await ctx.react("😴");
	} catch {
		log.debug("[off] Could not send paused reaction");
	}
};

export function registerHandlers(bot: Bot, panel?: SettingsPanel): void {
	const botToken = bot.token;

	bot.use(securityMiddleware);
	registerRenewalCallbacks(bot);

	// Slash commands
	registerCommands(bot);
	bot.use(pausedMessageMiddleware);

	// Voice messages and audio files
	registerVoiceHandlers(bot, botToken);

	bot.on(["message:video", "message:video_note"], (ctx) =>
		handleVideo(ctx, botToken, ctx.message),
	);

	// Photos
	registerPhotoHandler(bot, botToken);

	// PDF documents and plain-text attachments
	registerDocumentHandler(bot, botToken);

	// Text messages (catch-all)
	bot.on("message", async (ctx) => {
		const text = ctx.message.text;
		if (!text) return;
		if (
			ctx.message.entities?.some(
				(entity) => entity.type === "bot_command" && entity.offset === 0,
			)
		)
			return;
		const backlog = telegramBacklog(ctx);
		if (backlog) return handleTelegramBacklog(ctx, backlog);
		const userName = getUserDisplayName(ctx);
		await dispatchText({
			...routingInput(ctx),
			text,
			userName,
			group: isGroupChat(ctx),
			mention: detectMentionType(ctx, ctx.me.id),
			entities: ctx.message.entities,
			replyWithChatAction: (action) => ctx.replyWithChatAction(action),
			respond: (content, options) =>
				processConversation(ctx, content, userName, {
					...options,
					privateHelp: panel?.help(ctx),
				}),
			observe: (content) => observeConversationTurn(ctx, content, userName),
			preflightLink: (route) => preflightGroupWork(ctx, route, "link"),
			media: async (mediaRoute) => {
				const { mentionType } = mediaRoute;
				const replyContext = getTelegramReplyContext(ctx, ctx.me.id);
				// Process media from the replied message.
				if (!isSimpleAssistantMode) {
					const replyMsg = ctx.message.reply_to_message;
					if (replyMsg?.video || replyMsg?.video_note) {
						await handleVideo(ctx, botToken, replyMsg, mediaRoute);
						return true;
					}
					const replyVoice = replyMsg?.voice;
					const replyAudio = replyMsg?.audio;
					const replyImageIsFromBot = !!getRepliedBotImage(ctx);
					const replyPhoto = replyImageIsFromBot ? undefined : replyMsg?.photo;
					const replyDocument = replyImageIsFromBot
						? undefined
						: replyMsg?.document;

					if (replyDocument) {
						const documentSender = getTelegramUserName(replyMsg?.from);
						const handled = await handleDocument(ctx, botToken, replyDocument, {
							requestText: text,
							route: mediaRoute,
							documentSender,
							messageId: replyMsg?.message_id,
						});
						if (handled) return true;
					}

					if (replyVoice || replyAudio) {
						const audioSender = sanitizeBracketText(
							getTelegramUserName(replyMsg?.from),
						);
						if (
							isGroupChat(ctx) &&
							mentionType === "none" &&
							!mediaRoute.groupContinuation
						) {
							await observeConversationTurn(
								ctx,
								`[Replying to audio from ${audioSender}]: "${text}"`,
								userName,
							);
							return true;
						}

						if (await preflightGroupWork(ctx, mediaRoute)) return true;
						let content: string;
						try {
							const fileId = replyVoice
								? replyVoice.file_id
								: replyAudio?.file_id;
							const replyMessageId = replyMsg?.message_id;
							if (!fileId || replyMessageId === undefined) return true;
							const mimeType = replyVoice
								? "audio/ogg"
								: (replyAudio?.mime_type ?? "audio/mp3");
							const fileExtension = replyVoice
								? "ogg"
								: safeMediaExtension(mimeType.split("/")[1], "mp3");
							const prefix = replyVoice ? "voice_reply" : "audio_reply";

							// Receipt feedback while the replied audio downloads + transcribes
							const transcription = await withChatAction(ctx, "typing", () =>
								downloadAndTranscribeByFileId(
									ctx.api,
									botToken,
									fileId,
									mimeType,
									fileExtension,
									prefix,
									replyMessageId,
								),
							);

							const safeName = sanitizeBracketText(userName);
							const audioContext = `[Audio from ${audioSender}, referenced by ${safeName}]: ${transcription}`;
							content = text
								? `${audioContext}\n\n${safeName}'s message: "${text}"`
								: audioContext;
						} catch (error) {
							if (isTimeoutError(error)) throw error;
							log.error("[reply-to-audio handler] Error:", error);
							await ctx
								.reply(audioFailureReply(loadConfig().language), {
									reply_to_message_id: ctx.message?.message_id,
								})
								.catch(() => {});
							return true;
						}
						await processConversation(
							ctx,
							buildReplyAwareTextContent(content, replyContext),
							userName,
							{
								...mediaRoute,
								botOff: isBotOff(),
								isSleepingHour: isSleepingHour(),
							},
						);
						return true;
					}

					// Explicit replies can retrieve a photo even after recent context expires.
					if (replyPhoto && replyPhoto.length > 0) {
						await handlePhoto(ctx, botToken, text, mediaRoute);
						return true;
					}
				}

				return false;
			},
		});
	});
}
