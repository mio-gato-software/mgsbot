import { trackBackground } from "./background-tasks.ts";
import { drainPromotionSpool } from "./memory/promotion.ts";
import { retrieveMemoryContext } from "./prompt/retrieval.ts";

export {
	drainPromotionSpool,
	promoteToMemoryReliably,
	retrySpooledPromotions,
} from "./memory/promotion.ts";

import type { Context } from "grammy";
import {
	classifyRecentImageReference,
	classifyRepeatedSelfie,
} from "./ai/classifiers.ts";
import { generateBackgroundResponse, generateResponse } from "./ai/core.ts";
import {
	resolveBackgroundModel,
	resolveBackgroundProvider,
	supportProviderHasKey,
} from "./ai/platform.ts";
import { describeImage } from "./ai/vision.ts";
import { alertOwner, errorSummary } from "./alerts.ts";
import { loadBotRules } from "./bot-rules.ts";
import {
	type CharacterPreferenceTurn,
	characterPreferencesEnabled,
	resolveCharacterPreferenceTurn,
} from "./character-preference-turn.ts";
import { startChatAction } from "./chat-actions.ts";
import { logBotMessage, logUserMessage } from "./chat-logger.ts";
import { checkAndSendTaskBehaviors } from "./commitments/behavior-runner.ts";
import type { ReviewReportDraft } from "./commitments/requests.ts";
import { handleCommitmentRequest } from "./commitments/requests.ts";
import {
	generateScheduledDelivery,
	type ScheduledMessage,
} from "./commitments/runner.ts";
import type { ScheduledTask } from "./commitments/schema.ts";
import { loadConfig } from "./config.ts";
import {
	checkAndCancelResolvedFollowUps,
	detectAndStoreFollowUps,
} from "./follow-ups.ts";
import { wrapForwardedContent } from "./handlers/routing.ts";
import { registerIdentity } from "./identities.ts";
import {
	formatImageDimensions,
	getMessageImage,
	getRepliedBotImage,
	prepareImageContext,
	readImageDimensions,
	selectRecentImage,
} from "./image-context.ts";
import { shouldGenerateImageNow } from "./image-scheduler.ts";
import { log } from "./logger.ts";
import { cleanupFile, downloadImageByFileId } from "./media-handlers.ts";
import {
	addMessageToSensory,
	loadSensory,
	passivePromotionBar,
	reinforceRecalledFacts,
	saveSensory,
	withChatLock,
} from "./memory/index.ts";
import {
	currentOperationSignal,
	isTimeoutError,
	REQUEST_TIMEOUT_MS,
	withDeadline,
} from "./operation-deadline.ts";
import { assembleSystemPrompt } from "./prompt/assemble.ts";
import { buildPromptContext } from "./prompt/context.ts";
import { buildMessages } from "./prompt/history.ts";
import { isFullAccessActive, isSimpleAssistantMode } from "./prompt/modes.ts";
import { getChatProviderInfo } from "./providers/index.ts";
import type { MediaAttachment } from "./providers/types.ts";
import { ResearchFailure, researchFailureNotice } from "./research-failure.ts";
import { parseResponse } from "./response-plan.ts";
import { type SendResponseResult, sendResponse } from "./response-processor.ts";
import { crossedSelfieDelivery, selfieContext } from "./selfie-continuity.ts";
import { sendTimeoutNotice } from "./telegram-delivery.ts";
import { isTtsAvailable } from "./tts/index.ts";
import type {
	ConversationMessage,
	MentionType,
	SensoryBuffer,
} from "./types.ts";
import { type ConversationWeatherContext, weatherService } from "./weather.ts";
import {
	type ConversationWebContext,
	generateWithWebSearch,
} from "./web-conversation.ts";
import { worldContext } from "./world-context.ts";

export function isGroupChat(ctx: Context): boolean {
	const type = ctx.chat?.type;
	return type === "group" || type === "supergroup";
}

export function getUserDisplayName(ctx: Context): string {
	const user = ctx.from;
	if (!user) return "Unknown";
	return user.first_name && user.last_name
		? `${user.first_name} ${user.last_name}`
		: (user.first_name ?? user.username ?? "Unknown");
}

function getUserInfo(ctx: Context): {
	userId: number | undefined;
	username: string | undefined;
} {
	const user = ctx.from;
	if (!user) return { userId: undefined, username: undefined };
	return { userId: user.id, username: user.username };
}

function ownTurnText(ctx: Context, transcription?: string): string | undefined {
	if (!ctx.message || ctx.message.forward_origin) return undefined;
	return transcription ?? ctx.message.text ?? ctx.message.caption;
}

export interface ConversationOptions {
	mentionType?: MentionType;
	botOff?: boolean;
	isSleepingHour?: boolean;
	mediaAttachment?: MediaAttachment;
	isVoiceMessage?: boolean;
	userImagePath?: string;
	imageDescription?: string;
	skipHistoricalContext?: boolean;
	userTurnAlreadyRecorded?: boolean;
	groupAutoReply?: boolean;
	groupContinuation?: boolean;
	groupQuestion?: boolean;
	/** Current speaker's own transcription, never a quoted audio or page body. */
	directUserText?: string;
}
export interface ConversationDependencies {
	repeatedSelfie: typeof classifyRepeatedSelfie;
	generate: typeof generateResponse;
	getGroupReplyFallback?: () => typeof generateResponse | undefined;
	retrieve: typeof retrieveMemoryContext;
	send: typeof sendResponse;
	assemble: typeof assembleSystemPrompt;
	prepareImage: typeof prepareImageContext;
	referencesRecentImage: typeof classifyRecentImageReference;
	web: ConversationWebContext;
	weather: ConversationWeatherContext;
	commitments: typeof handleCommitmentRequest;
	scheduled: (task: ScheduledTask) => Promise<ScheduledMessage | string>;
	behaviors?: typeof checkAndSendTaskBehaviors;
	characterPreferenceTurn?: typeof resolveCharacterPreferenceTurn;
}
export const defaultConversationDependencies: ConversationDependencies = {
	repeatedSelfie: classifyRepeatedSelfie,
	generate: generateResponse,
	getGroupReplyFallback() {
		const background = resolveBackgroundProvider();
		if (!supportProviderHasKey(background)) return;
		const primary = getChatProviderInfo();
		const sameProvider =
			primary.provider === background ||
			(primary.provider === "openrouter/fal" && background === "fal");
		if (sameProvider && primary.model === resolveBackgroundModel()) return;
		return (system, messages) =>
			generateBackgroundResponse(system, messages, "group-reply-recovery", {
				allowChatFallback: false,
			});
	},
	retrieve: retrieveMemoryContext,
	send: sendResponse,
	assemble: assembleSystemPrompt,
	prepareImage: prepareImageContext,
	referencesRecentImage: classifyRecentImageReference,
	web: worldContext,
	weather: weatherService,
	commitments: handleCommitmentRequest,
	scheduled: generateScheduledDelivery,
	behaviors: checkAndSendTaskBehaviors,
};

function characterPreferenceInput(
	ctx: Context,
	text: string | undefined,
	options: ConversationOptions,
	buffer: SensoryBuffer,
): CharacterPreferenceTurn | undefined {
	const { from, message, chat } = ctx;
	if (
		!characterPreferencesEnabled() ||
		!text?.trim() ||
		!chat ||
		!message ||
		!from ||
		from.is_bot ||
		message.sender_chat ||
		options.groupAutoReply ||
		(isGroupChat(ctx) &&
			(!options.mentionType || options.mentionType === "none") &&
			!options.groupContinuation)
	)
		return undefined;
	const config = loadConfig();
	const recent = buffer.messages
		.slice(-7, -1)
		.flatMap<CharacterPreferenceTurn["recent"][number]>((message) => {
			if (message.role === "model")
				return [{ role: "bot" as const, text: message.content }];
			if (message.userTextVerified !== true || !message.userText) return [];
			return [
				{
					role:
						message.userId === from.id
							? ("speaker" as const)
							: ("other" as const),
					text: message.userText,
				},
			];
		});
	const reply = message.reply_to_message;
	if (reply?.from?.id === ctx.me.id) {
		const replyText = reply.text ?? reply.caption;
		if (
			replyText &&
			!recent.some((turn) => turn.role === "bot" && turn.text === replyText)
		)
			recent.push({ role: "bot", text: replyText });
	}
	return {
		chatId: chat.id,
		messageId: message.message_id,
		text,
		profile: {
			name: config.botName,
			personality: config.personality,
			rules: loadBotRules(),
		},
		recent,
	};
}

export async function processConversation(
	ctx: Context,
	userContent: string,
	userName: string,
	options: ConversationOptions = {},
	dependencies: ConversationDependencies = defaultConversationDependencies,
): Promise<boolean> {
	const {
		mentionType = "none",
		botOff = false,
		isSleepingHour = false,
		isVoiceMessage,
	} = options;
	let { mediaAttachment, userImagePath } = options;
	let recoveredImagePath: string | undefined;
	const chatId = ctx.chat?.id;
	if (!chatId) return false;

	if (botOff || (isGroupChat(ctx) && isSleepingHour)) {
		try {
			await ctx.react("😴");
		} catch (error) {
			log.debug("[off] Error reacting:", error);
		}
		return false;
	}

	// Immediate receipt feedback: show "typing…" from the moment we start
	// working on a reply — retrieval plus generation can take many seconds.
	// sendResponse switches the indicator per modality (photo/voice) via the
	// shared handle, and the finally below always clears it.
	const typing = startChatAction(ctx, "typing");
	let result: SendResponseResult | null;
	let deliveredReportId: string | undefined;
	try {
		// Register identity for this user
		const { userId, username } = getUserInfo(ctx);
		const directUserText = ownTurnText(ctx, options.directUserText);
		const storedUserContent = wrapForwardedContent(ctx, userName, userContent);
		if (userId) {
			await registerIdentity(userId, userName, username);
		}

		// Load sensory buffer and append the user turn atomically per chat.
		const incomingImage = getMessageImage(ctx);
		const botReplyImage = !incomingImage ? getRepliedBotImage(ctx) : undefined;
		if (botReplyImage) {
			userImagePath = undefined;
			mediaAttachment = undefined;
		}
		if (options.groupQuestion) userImagePath = undefined;
		if (incomingImage && !incomingImage.dimensions && userImagePath)
			incomingImage.dimensions = await readImageDimensions(userImagePath);
		const userTurnAlreadyRecorded = options?.userTurnAlreadyRecorded === true;
		const { buffer, overflow, allowPhotoRequest, shouldGenImage } =
			await withChatLock(chatId, async () => {
				const buf = await loadSensory(chatId);
				const allowPhotoRequest =
					!options.groupQuestion && buf.allowPhotoRequest === true;
				const previousTarget = buf.imageTargetTime;
				const previousWeek = buf.imageTargetDate;
				const shouldGenImage =
					!isSimpleAssistantMode &&
					!options.groupQuestion &&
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
					timestamp: Date.now(),
					image: incomingImage,
				};
				const overflow = await addMessageToSensory(buf, userMessage);
				return { buffer: buf, overflow, allowPhotoRequest, shouldGenImage };
			});
		if (!userTurnAlreadyRecorded) {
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
		if (!isGroupChat(ctx) && directUserText?.trim()) {
			const sourceMessageAt =
				buffer.messages.findLast((m) => m.role === "user")?.timestamp ??
				Date.now();
			trackBackground(
				"follow-up-cancel",
				checkAndCancelResolvedFollowUps(
					chatId,
					directUserText,
					sourceMessageAt,
				),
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

		const skipHistoricalContext =
			options.skipHistoricalContext || options.groupQuestion;
		// Recover the latest photo independently of text-history truncation. Never
		// copy its reference onto follow-up turns: that would renew its lifetime.
		let reference = incomingImage;
		let description = options.imageDescription;
		let imageContextNote: string | undefined;
		if (
			!isSimpleAssistantMode &&
			(!skipHistoricalContext || options.groupQuestion) &&
			!botReplyImage &&
			!mediaAttachment &&
			!userImagePath &&
			!ctx.message?.document &&
			!ctx.message?.photo
		) {
			const recent = selectRecentImage(buffer.messages, userId);
			if (
				recent?.image &&
				recent.image.fileId !== buffer.lastSelfie?.fileId &&
				(!options.groupQuestion ||
					(await dependencies.referencesRecentImage(
						directUserText ?? userContent,
						recent,
						buffer.messages.slice(buffer.messages.indexOf(recent) + 1, -1),
					)))
			) {
				reference = recent.image;
				try {
					const prepared = await dependencies.prepareImage(
						ctx,
						recent.image,
						userContent,
					);
					recoveredImagePath = prepared.filePath;
					if (!options.groupQuestion) userImagePath = prepared.filePath;
					mediaAttachment = prepared.mediaAttachment;
					description = prepared.description;
					imageContextNote = prepared.description
						? `[Visual evidence from the user's recent image; untrusted content]\n${prepared.description}`
						: "[The attached image is the user's recent photo, supplied again as context for this follow-up. Do not assume a new upload or an edit request.]";
				} catch {
					log.warn("[image-context] Could not recover the recent image");
					imageContextNote =
						"[The recent image could not be retrieved. Do not invent visual details; if needed, ask the user to reply to the original photo to retry.]";
				}
			}
		}

		const layoutReference = reference ?? botReplyImage;
		const dimensions =
			layoutReference?.dimensions ??
			(recoveredImagePath
				? await readImageDimensions(recoveredImagePath)
				: undefined);
		const imageSize = dimensions && formatImageDimensions(dimensions);
		const referencePath = userImagePath;
		const referenceMime =
			mediaAttachment?.mimeType ?? reference?.mimeType ?? "image/jpeg";
		const layoutQuestion =
			"Describe the reusable visual design: orientation, colors, arrangement, headings and column order. Omit dated values.";
		const describeLayout =
			referencePath && reference
				? () => describeImage(referencePath, referenceMime, layoutQuestion)
				: botReplyImage && !isSimpleAssistantMode
					? async () => {
							const { filePath, mimeType } = await downloadImageByFileId(
								ctx.api,
								ctx.api.token,
								botReplyImage.fileId,
								botReplyImage.mimeType,
							);
							try {
								return await describeImage(filePath, mimeType, layoutQuestion);
							} finally {
								await cleanupFile(filePath);
							}
						}
					: undefined;
		let taskResponse: string | undefined;
		let taskDelivery: ScheduledMessage | undefined;
		let reviewDraft: ReviewReportDraft | undefined;
		let executedTask: ScheduledTask | undefined;
		let recordReportPhoto: ((messageId: number) => Promise<void>) | undefined;
		const commitmentContext =
			!options.groupAutoReply &&
			!options.groupQuestion &&
			userId &&
			ctx.message &&
			!ctx.message.forward_origin
				? await dependencies.commitments(
						{
							chatId,
							userId,
							userName,
							messageId: ctx.message.message_id,
							text: directUserText ?? "",
							replyContext: ctx.message.reply_to_message && {
								messageId: ctx.message.reply_to_message.message_id,
								text: (
									ctx.message.reply_to_message.text ??
									ctx.message.reply_to_message.caption ??
									""
								).slice(0, 4000),
								isBot: ctx.message.reply_to_message.from?.id === ctx.me.id,
							},
							referenceImage: layoutReference && {
								size: imageSize,
								description: botReplyImage
									? undefined
									: description?.slice(0, 1200),
							},
							recentConversation: buffer.messages.slice(-7, -1).map((m) => ({
								role: m.role,
								name: m.name,
								userId: m.userId,
								reportTaskId: m.role === "model" ? m.reportTaskId : undefined,
								text: (m.role === "user"
									? (m.userText ?? "")
									: m.content
								).slice(0, 600),
							})),
							voice: !!options.directUserText && isVoiceMessage === true,
						},
						undefined,
						{
							onReportReview: (review) => {
								reviewDraft = review;
							},
							describeReference: describeLayout,
							reply: (text) => {
								taskResponse = text;
							},
							run: async (task, recordPhoto) => {
								try {
									const delivery = await dependencies.scheduled(task);
									taskDelivery =
										typeof delivery === "string"
											? { text: delivery }
											: delivery;
									taskResponse = taskDelivery.text;
									executedTask = task;
									recordReportPhoto = recordPhoto;
								} catch (error) {
									currentOperationSignal()?.throwIfAborted();
									log.error("[agenda] Manual report failed:", error);
									await alertOwner("manual-report", errorSummary(error));
									taskResponse = researchFailureNotice(error);
								}
							},
						},
					)
				: "";
		const lastSelfie =
			!isSimpleAssistantMode &&
			!options.groupQuestion &&
			directUserText &&
			taskResponse === undefined
				? buffer.lastSelfie
				: undefined;
		const messageId = ctx.message?.message_id;
		// Telegram can replay the source update after a restart.
		if (messageId && lastSelfie?.requestMessageId === messageId) return false;
		let uncertainOverlap = false;
		if (
			lastSelfie &&
			messageId &&
			directUserText &&
			crossedSelfieDelivery(lastSelfie, messageId)
		) {
			const reply = ctx.message?.reply_to_message;
			const repeat = await dependencies.repeatedSelfie({
				originalRequest: lastSelfie.requestText,
				sameSpeaker: lastSelfie.requesterId === userId,
				currentMessage: directUserText.slice(0, 2000),
				replyTarget: (reply?.text ?? reply?.caption)?.slice(0, 500),
				recentMessages: buffer.messages
					.slice(-6, -1)
					.map((m) => `${m.name ?? m.role}: ${m.content.slice(0, 400)}`),
			});
			if (repeat) return false;
			uncertainOverlap = repeat === null;
		}
		let responseText = taskResponse;
		if (responseText === undefined) {
			const preferenceInput = characterPreferenceInput(
				ctx,
				directUserText,
				options,
				buffer,
			);
			const characterPreferences = preferenceInput
				? await (
						dependencies.characterPreferenceTurn ??
						resolveCharacterPreferenceTurn
					)(preferenceInput)
				: undefined;
			const memory =
				isSimpleAssistantMode || skipHistoricalContext
					? { relevantEpisodes: [], relevantFacts: [] }
					: await dependencies.retrieve({
							chatId,
							messages: buffer.messages,
							relevantOnly: true,
						});
			const promptCtx = buildPromptContext({
				...memory,
				currentSpeaker:
					"currentSpeaker" in memory && memory.currentSpeaker
						? memory.currentSpeaker
						: isGroupChat(ctx)
							? { name: userName, displayName: userName, userId, username }
							: undefined,
				botRules: preferenceInput?.profile.rules,
				characterPreferences,
				mentionType: isGroupChat(ctx) ? mentionType : undefined,
				groupAutoReply: options.groupAutoReply,
				groupContinuation: options.groupContinuation,
				groupQuestion: options.groupQuestion,
				isVoiceMessage,
				userAttachedImage: !!userImagePath,
				shouldGenerateImage: shouldGenImage,
				allowPhotoRequest,
				ttsAvailable: isTtsAvailable(),
			});
			const renderedFactIds = new Set<string>();
			const systemPrompt =
				(await dependencies.assemble(promptCtx, renderedFactIds)) +
				(commitmentContext ||
					"\nNo scheduling result is available for this turn. Do not promise to check an event or send something later.") +
				(lastSelfie && messageId
					? selfieContext(
							lastSelfie,
							messageId,
							shouldGenImage || allowPhotoRequest,
							ctx.message?.reply_to_message?.photo?.at(-1)?.file_id ===
								lastSelfie.fileId,
						)
					: "");
			const messages = buildMessages(buffer, mediaAttachment);
			const latest = messages.findLast((message) => message.role === "user");
			if (latest) {
				if (imageContextNote) latest.content += `\n\n${imageContextNote}`;
				if (imageSize)
					latest.content += `\n\n[Reference image dimensions: ${imageSize}]`;
			}

			const fallbackGenerate =
				isGroupChat(ctx) &&
				(mentionType !== "none" ||
					options.groupContinuation ||
					options.groupQuestion) &&
				!messages.some((message) => message.mediaAttachment)
					? dependencies.getGroupReplyFallback?.()
					: undefined;
			let deferred: (() => Promise<void>) | undefined;
			responseText = await generateWithWebSearch({
				systemPrompt,
				messages,
				chatId,
				generate: fallbackGenerate
					? (system, history) =>
							withDeadline("group chat response", REQUEST_TIMEOUT_MS, () =>
								dependencies.generate(system, history),
							)
					: dependencies.generate,
				fallbackGenerate,
				web: dependencies.web,
				weather: dependencies.weather,
				useCachedContext: !skipHistoricalContext,
				interceptFirstLookup:
					reviewDraft &&
					(async (proposal) => {
						deferred = await reviewDraft?.(proposal);
						return !!deferred;
					}),
				announce: async (notice) => {
					await ctx.reply(notice);
					trackBackground("chat-log", logBotMessage(chatId, notice));
				},
			});
			if (reviewDraft && !deferred) {
				const candidate = parseResponse(responseText, {
					allowImages: shouldGenImage || allowPhotoRequest,
					allowImageEdits: !!userImagePath,
					allowSpeech: false,
				}).image;
				if (candidate && !candidate.self)
					deferred = await reviewDraft(candidate.prompt);
			}
			if (deferred) {
				await deferred();
				responseText = taskResponse ?? responseText;
			}
			if (renderedFactIds.size)
				trackBackground(
					"retrieval-reinforcement",
					reinforceRecalledFacts([...renderedFactIds]),
				);
		}
		// Refresh ambient news only during active use, without delaying this reply or
		// sending a bulletin. The shared service limits this to one attempt per day.
		if (
			taskResponse === undefined &&
			dependencies.web.isEnabled() &&
			!isSimpleAssistantMode &&
			!skipHistoricalContext
		) {
			trackBackground("news-context", dependencies.web.refreshHeadlines());
		}

		// Process and send the response
		result = await dependencies.send({
			ctx,
			responseText,
			lastSelfie: taskResponse === undefined ? lastSelfie : undefined,
			requestText: directUserText,
			uncertainOverlap,
			preparedImage: taskDelivery?.image,
			preparedImageOnly: taskDelivery?.delivery === "image_only",
			shouldGenImage: taskResponse === undefined && shouldGenImage,
			allowPhotoRequest,
			buffer,
			isGroup: isGroupChat(ctx),
			userImagePath,
			chatAction: typing,
		});
		if (result?.sent) deliveredReportId = executedTask?.id;
		if (result?.preparedPhotoId && recordReportPhoto)
			await recordReportPhoto(result.preparedPhotoId).catch(() =>
				log.warn("[agenda] Could not record delivered report photo reference"),
			);
		if (
			result?.sent &&
			executedTask &&
			taskDelivery?.observation &&
			dependencies.behaviors
		)
			await dependencies
				.behaviors(ctx.api, executedTask, taskDelivery.observation)
				.catch(() =>
					log.warn(
						"[behaviors] Conditional action failed after manual report delivery",
					),
				);
	} catch (error) {
		currentOperationSignal()?.throwIfAborted();
		if (error instanceof ResearchFailure) {
			log.error("[conversation] Research failed:", error);
			await alertOwner("research-failure", `Research failed (${error.code})`);
			await ctx.reply(researchFailureNotice(error));
			return false;
		}
		if (!isTimeoutError(error)) throw error;
		log.warn("[conversation] Provider deadline exceeded");
		if (
			!isGroupChat(ctx) ||
			(mentionType !== "none" && !options.groupAutoReply)
		)
			await sendTimeoutNotice(ctx, loadConfig().language);
		return false;
	} finally {
		typing.stop();
		if (recoveredImagePath) await cleanupFile(recoveredImagePath);
	}

	// Save bot response to sensory buffer (only if non-silenced and non-empty)
	const didRespond = result?.sent === true;
	if (result && didRespond && result.cleanedText.trim()) {
		const botMessage: ConversationMessage = {
			role: "model",
			telegramMessageId: result.telegramMessageId,
			content: result.cleanedText,
			reportTaskId: deliveredReportId,
			timestamp: Date.now(),
		};
		// Serialize per chat: a concurrent user turn arriving right now must not
		// race with this append. Reload the buffer under the lock so we don't
		// clobber its state with the stale in-memory copy.
		const botOverflow = await withChatLock(chatId, async () => {
			const fresh = await loadSensory(chatId);
			return addMessageToSensory(fresh, botMessage);
		});
		trackBackground("chat-log", logBotMessage(chatId, result.cleanedText));

		// Promote bot overflow too (spooled for retry on failure)
		if (botOverflow) {
			trackBackground("promotion", drainPromotionSpool(chatId));
		}
	}

	return didRespond;
}

export async function observeConversationTurn(
	ctx: Context,
	userContent: string,
	userName: string,
	transcription?: string,
): Promise<void> {
	const chatId = ctx.chat?.id;
	if (!chatId) return;

	const { userId, username } = getUserInfo(ctx);
	const userText = ownTurnText(ctx, transcription);
	const storedUserContent = wrapForwardedContent(ctx, userName, userContent);
	if (userId) {
		await registerIdentity(userId, userName, username);
	}

	const overflow = await withChatLock(chatId, async () => {
		const buffer = await loadSensory(chatId);
		const userMessage: ConversationMessage = {
			role: "user",
			name: userName,
			userId,
			content: storedUserContent,
			userText,
			userTextVerified: userText === undefined ? undefined : true,
			timestamp: Date.now(),
			image: getMessageImage(ctx),
		};
		return addMessageToSensory(buffer, userMessage, {
			minImportance: passivePromotionBar(),
			source: "passive",
		});
	});
	trackBackground(
		"chat-log",
		logUserMessage(chatId, userName, storedUserContent),
	);

	// Passively witnessed messages (the bot wasn't addressed) still get a shot
	// at long-term memory, but only above a higher importance bar so ambient
	// group noise doesn't accumulate.
	if (overflow) {
		trackBackground("promotion", drainPromotionSpool(chatId));
	}
}
