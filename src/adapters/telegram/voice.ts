// Voice and audio message handlers, including the group router for
// transcribed voice notes.
import { type Bot, Context } from "grammy";
import { isBotOff, isSleepingHour } from "../../bot-state.ts";
import { withChatAction } from "../../chat-actions.ts";
import { loadConfig } from "../../config.ts";
import { log } from "../../logger.ts";
import {
	currentOperationSignal,
	isTimeoutError,
} from "../../operation-deadline.ts";
import { capabilities } from "../../prompt/modes.ts";
import { safeMediaExtension } from "../../utils.ts";
import { telegramAudioParts } from "./bursts.ts";
import {
	getUserDisplayName,
	isGroupChat,
	observeConversationTurn,
	processConversation,
} from "./conversation.ts";
import { preflightGroupWork } from "./group-preflight.ts";
import { downloadAndTranscribe } from "./media-handlers.ts";
import {
	buildPassiveVoiceContent,
	buildReplyAwareTextContent,
	buildUntranscribedVoiceContent,
	buildVoiceContent,
	getTelegramReplyContext,
	isUsableTranscription,
	type MediaRoute,
	resolveMediaRoute,
	sanitizeBracketText,
	shouldTranscribePassiveGroupVoice,
	truncatePassiveVoiceTranscript,
} from "./routing.ts";
import { audioFailureReply } from "./telegram-delivery.ts";

const showTranscription = process.env.SHOW_TRANSCRIPTION === "true";

function transcribeFile(ctx: Context, botToken: string) {
	if (ctx.message?.voice)
		return downloadAndTranscribe(ctx, botToken, "audio/ogg", "ogg", "voice");
	const mime = ctx.message?.audio?.mime_type ?? "audio/mp3";
	return downloadAndTranscribe(
		ctx,
		botToken,
		mime,
		safeMediaExtension(mime.split("/")[1], "mp3"),
		"audio",
	);
}

async function transcribeTurn(ctx: Context, botToken: string) {
	const batch = telegramAudioParts(ctx);
	if (!batch) return transcribeFile(ctx, botToken);
	const transcripts: string[] = [];
	for (const update of batch) {
		currentOperationSignal()?.throwIfAborted();
		if (update.message?.text) {
			transcripts.push(update.message.text);
			continue;
		}
		try {
			const text = await transcribeFile(
				new Context(update, ctx.api, ctx.me),
				botToken,
			);
			if (isUsableTranscription(text)) transcripts.push(text);
		} catch {
			currentOperationSignal()?.throwIfAborted();
			log.warn("[audio] Could not transcribe one file in a burst");
		}
	}
	if (!transcripts.length) throw new Error("No usable audio in burst");
	return transcripts.join("\n");
}

function withMediaCaption(ctx: Context, content: string): string {
	const caption = ctx.message?.caption;
	return caption
		? `${content}\nCaption: ${JSON.stringify(sanitizeBracketText(caption))}`
		: content;
}

async function routeTranscribedVoice(
	ctx: Context,
	transcription: string,
	userName: string,
	initial: MediaRoute,
): Promise<void> {
	const replyContext = getTelegramReplyContext(ctx, ctx.me.id);
	const content = buildReplyAwareTextContent(
		withMediaCaption(ctx, buildVoiceContent(userName, transcription)),
		replyContext,
	);
	const group = isGroupChat(ctx);
	const options = {
		botOff: isBotOff(),
		isSleepingHour: isSleepingHour(),
		isVoiceMessage: true,
		directUserText: [transcription, ctx.message?.caption]
			.filter(Boolean)
			.join("\n"),
	};
	if (
		!group ||
		initial.mentionType !== "none" ||
		initial.groupQuestion ||
		initial.groupContinuation
	) {
		await processConversation(ctx, content, userName, {
			...initial,
			...options,
		});
		return;
	}
	if (!isUsableTranscription(transcription)) {
		await observeConversationTurn(
			ctx,
			`[Voice message from ${userName}: transcription failed]`,
			userName,
		);
		return;
	}
	const route = await resolveMediaRoute(ctx, transcription, userName);
	if (route.mentionType !== "none" || route.groupQuestion) {
		await processConversation(ctx, content, userName, { ...route, ...options });
		return;
	}
	const passive = buildReplyAwareTextContent(
		withMediaCaption(ctx, buildPassiveVoiceContent(userName, transcription)),
		replyContext,
	);
	await observeConversationTurn(
		ctx,
		passive,
		userName,
		truncatePassiveVoiceTranscript(transcription),
	);
	if (route.groupContinuation)
		await processConversation(ctx, passive, userName, {
			...route,
			...options,
			userTurnAlreadyRecorded: true,
		});
}

export function registerVoiceHandlers(bot: Bot, botToken: string): void {
	// Voice messages
	bot.on("message:voice", async (ctx) => {
		if (!capabilities.media) return;
		const userName = getUserDisplayName(ctx);
		const route = await resolveMediaRoute(ctx, ctx.message.caption, userName);
		const isGroup = isGroupChat(ctx);
		const duration = ctx.message.voice.duration;
		const addressed =
			!isGroup ||
			route.mentionType !== "none" ||
			!!route.groupContinuation ||
			!!route.groupQuestion;
		if (!addressed && !shouldTranscribePassiveGroupVoice(duration)) {
			await observeConversationTurn(
				ctx,
				buildUntranscribedVoiceContent(userName, duration),
				userName,
			);
			return;
		}
		let transcription: string;
		try {
			// Receipt feedback while downloading + transcribing — but only when
			// the bot was addressed; passive group listening must stay invisible.
			const transcribe = () => transcribeTurn(ctx, botToken);
			transcription = addressed
				? await withChatAction(ctx, "typing", transcribe)
				: await transcribe();
			if (showTranscription && addressed) {
				await ctx
					.reply(`📝 ${transcription}`, {
						reply_to_message_id: ctx.message?.message_id,
					})
					.catch((err) =>
						log.error("[voice] Failed to show transcription:", err),
					);
			}
		} catch (error) {
			if (isTimeoutError(error) && addressed) throw error;
			log.error("[voice handler] Error:", error);
			if (addressed)
				await ctx
					.reply(audioFailureReply(loadConfig().language), {
						reply_to_message_id: ctx.message?.message_id,
					})
					.catch(() => {});
			return;
		}
		await routeTranscribedVoice(ctx, transcription, userName, route);
	});

	// Audio files
	bot.on("message:audio", async (ctx) => {
		if (!capabilities.media) return;
		const userName = getUserDisplayName(ctx);
		const route = await resolveMediaRoute(ctx, ctx.message.caption, userName);
		if (
			isGroupChat(ctx) &&
			route.mentionType === "none" &&
			!route.groupContinuation &&
			!route.groupQuestion
		) {
			await observeConversationTurn(
				ctx,
				`[Audio file from ${userName}]`,
				userName,
			);
			return;
		}
		if (await preflightGroupWork(ctx, route)) return;
		let transcription: string;
		try {
			transcription = await withChatAction(ctx, "typing", () =>
				transcribeTurn(ctx, botToken),
			);
			if (showTranscription) {
				await ctx
					.reply(`📝 ${transcription}`, {
						reply_to_message_id: ctx.message?.message_id,
					})
					.catch((err) =>
						log.error("[audio] Failed to show transcription:", err),
					);
			}
		} catch (error) {
			if (isTimeoutError(error)) throw error;
			log.error("[audio handler] Error:", error);
			await ctx
				.reply(audioFailureReply(loadConfig().language), {
					reply_to_message_id: ctx.message?.message_id,
				})
				.catch(() => {});
			return;
		}
		const content = buildReplyAwareTextContent(
			withMediaCaption(ctx, `[Audio from ${userName}]: ${transcription}`),
			getTelegramReplyContext(ctx, ctx.me.id),
		);
		await processConversation(ctx, content, userName, {
			...route,
			botOff: isBotOff(),
			isSleepingHour: isSleepingHour(),
		});
	});
}
