import { trackBackground } from "../background-tasks.ts";
import {
	type GroupRequestDecision,
	releaseGroupReconsideration,
	rememberGroupRefusal,
	resolveGroupRequest,
} from "../group-autonomy.ts";
import {
	groupMemberTurn,
	groupPersonalityEnabled,
} from "../group-personality.ts";
import {
	CONSERVATIVE_GROUP_POSTURE,
	recordGroupRelationshipTurn,
} from "../group-relationships.ts";
import type { GroupFavorEvidence } from "../group-request-evidence.ts";
import { retrieveMemoryContext } from "../prompt/retrieval.ts";
import { prepareTurn, recordReply } from "../turn-memory.ts";
import { finishTurn, prepareAgenda } from "../turn-stages.ts";
import type { ConversationMessage, ImageReference } from "../types.ts";

export {
	drainPromotionSpool,
	promoteToMemoryReliably,
	retrySpooledPromotions,
} from "../memory/promotion.ts";

import {
	classifyRecentImageReference,
	classifyRepeatedSelfie,
} from "../ai/classifiers.ts";
import { generateBackgroundResponse, generateResponse } from "../ai/core.ts";
import {
	resolveBackgroundModel,
	resolveBackgroundProvider,
	supportProviderHasKey,
} from "../ai/platform.ts";
import { describeImage } from "../ai/vision.ts";
import { alertOwner, errorSummary } from "../alerts.ts";
import { type ImageReactionRule, loadBotRules } from "../bot-rules.ts";
import {
	type CharacterPreferenceTurn,
	characterPreferencesEnabled,
	resolveCharacterPreferenceTurn,
} from "../character-preference-turn.ts";
import { startChatAction } from "../chat-actions.ts";
import { logBotMessage } from "../chat-logger.ts";
import { checkAndSendTaskBehaviors } from "../commitments/behavior-runner.ts";
import { handleCommitmentRequest } from "../commitments/requests.ts";
import {
	generateScheduledDelivery,
	type ScheduledMessage,
} from "../commitments/runner.ts";
import type { ScheduledTask } from "../commitments/schema.ts";
import { loadConfig } from "../config.ts";
import { sendText, type TurnContext } from "../contracts/messaging.ts";
import {
	formatImageDimensions,
	prepareImageContext,
	readImageDimensions,
	selectRecentImage,
} from "../image-context.ts";
import {
	canSendImageReaction,
	imageReactionPrompt,
} from "../image-reactions.ts";
import { log } from "../logger.ts";
import { reinforceRecalledFacts } from "../memory/index.ts";
import { OngoingEvents } from "../ongoing-events.ts";
import {
	currentOperationSignal,
	isTimeoutError,
	REQUEST_TIMEOUT_MS,
	withDeadline,
} from "../operation-deadline.ts";
import { assembleSystemPrompt } from "../prompt/assemble.ts";
import { buildPromptContext } from "../prompt/context.ts";
import { buildMessages } from "../prompt/history.ts";
import { capabilities, isSimpleAssistantMode } from "../prompt/modes.ts";
import { resolveImageProviderName } from "../provider-options.ts";
import { getChatProviderInfo } from "../providers/index.ts";
import type { ChatMessage, MediaAttachment } from "../providers/types.ts";
import { ResearchFailure, researchFailureNotice } from "../research-failure.ts";
import { parseResponse } from "../response-plan.ts";
import {
	type SendResponseResult,
	sendResponse,
} from "../response-processor.ts";
import { crossedSelfieDelivery, selfieContext } from "../selfie-continuity.ts";
import { isTtsAvailable } from "../tts/index.ts";
import type { MentionType, SensoryBuffer } from "../types.ts";
import { truncateText } from "../utils.ts";
import { type ConversationWeatherContext, weatherService } from "../weather.ts";
import {
	type ConversationWebContext,
	generateWithWebSearch,
} from "../web-conversation.ts";
import { worldContext } from "../world-context.ts";
import { cleanupFile, downloadImage } from "./media.ts";
import { timeoutReply } from "./notices.ts";

export interface ConversationOptions {
	/** A trusted channel may offer help and uncommitted previews on an authenticated private turn. */
	privateHelp?: {
		instructions: string;
		respond(text: string): Promise<boolean>;
	};
	mentionType?: MentionType;
	botOff?: boolean;
	isSleepingHour?: boolean;
	mediaAttachment?: MediaAttachment;
	isVoiceMessage?: boolean;
	userImagePath?: string;
	imageDescription?: string;
	skipHistoricalContext?: boolean;
	userTurnAlreadyRecorded?: boolean;
	/** Bounded history with the full set of pending speakers, already recorded individually. */
	groupBacklog?: ChatMessage[];
	groupAutoReply?: boolean;
	groupContinuation?: boolean;
	groupQuestion?: boolean;
	groupRequestDecision?: GroupRequestDecision;
	/** Current speaker's own transcription, never a quoted audio or page body. */
	directUserText?: string;
}

export interface ConversationDependencies {
	prepareTurn?: typeof prepareTurn;
	recordReply?: typeof recordReply;
	repeatedSelfie: typeof classifyRepeatedSelfie;
	generate: typeof generateResponse;
	getGroupReplyFallback?: () => typeof generateResponse | undefined;
	retrieve: typeof retrieveMemoryContext;
	send: typeof sendResponse;
	assemble: typeof assembleSystemPrompt;
	prepareImage: typeof prepareImageContext;
	referencesRecentImage: typeof classifyRecentImageReference;
	web: ConversationWebContext;
	ongoingEvents?: OngoingEvents;
	weather: ConversationWeatherContext;
	commitments: typeof handleCommitmentRequest;
	scheduled: (
		task: ScheduledTask,
		correction?: string,
	) => Promise<ScheduledMessage | string>;
	behaviors?: typeof checkAndSendTaskBehaviors;
	characterPreferenceTurn?: typeof resolveCharacterPreferenceTurn;
	groupRelationship?: typeof recordGroupRelationshipTurn;
	groupRequest?: typeof resolveGroupRequest;
	restoreGroupEvidence?: (
		ctx: TurnContext,
		evidence: GroupFavorEvidence,
		text: string,
	) => Promise<{ content?: string; image?: ImageReference }>;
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
	ongoingEvents: new OngoingEvents(),
	weather: weatherService,
	commitments: handleCommitmentRequest,
	scheduled: (task, correction) =>
		generateScheduledDelivery(task, undefined, correction),
	behaviors: checkAndSendTaskBehaviors,
};

function characterPreferenceInput(
	ctx: TurnContext,
	text: string | undefined,
	options: ConversationOptions,
	buffer: SensoryBuffer,
): CharacterPreferenceTurn | undefined {
	const { turn } = ctx;
	if (
		!characterPreferencesEnabled() ||
		!text?.trim() ||
		!turn.userId ||
		!turn.messageId ||
		!ctx.human ||
		options.groupAutoReply ||
		(ctx.group &&
			(!options.mentionType || options.mentionType === "none") &&
			!options.groupContinuation)
	)
		return undefined;
	const config = loadConfig();
	const rules = loadBotRules();
	const recent = buffer.messages
		.slice(-7, -1)
		.flatMap<CharacterPreferenceTurn["recent"][number]>((message) => {
			if (message.role === "model")
				return [{ role: "bot" as const, text: message.content }];
			if (message.userTextVerified !== true || !message.userText) return [];
			return [
				{
					role:
						message.userId === turn.userId
							? ("speaker" as const)
							: ("other" as const),
					text: message.userText,
				},
			];
		});
	const reply = turn.replyContext;
	if (reply?.isBot) {
		const replyText = reply.text;
		if (
			replyText &&
			!recent.some((turn) => turn.role === "bot" && turn.text === replyText)
		)
			recent.push({ role: "bot", text: replyText });
	}
	return {
		chatId: ctx.chatId,
		messageId: turn.messageId,
		text,
		profile: {
			name: config.botName,
			personality: config.personality,
			rules: ctx.group ? rules : { ...rules, groupRules: undefined },
		},
		recent,
	};
}

function groupRelationshipInput(
	ctx: TurnContext,
	text: string | undefined,
	userName: string,
	recentMessages: readonly ConversationMessage[],
	addressedToBot?: boolean,
) {
	const source = groupMemberTurn(ctx);
	if (!source || !text?.trim()) return undefined;
	const reply = ctx.turn.replyContext;
	const replyIsBot = reply?.isBot;
	return {
		...source,
		messageAt: ctx.timestamp,
		userName,
		botName: loadConfig().botName,
		text,
		recentMessages,
		addressedToBot: addressedToBot || replyIsBot || undefined,
		replyTo: reply && {
			recipient: replyIsBot ? ("bot" as const) : ("human" as const),
			text: reply.text,
		},
	};
}

async function generateFavorRefusal(
	generate: ConversationDependencies["generate"],
	systemPrompt: string,
	messages: ReturnType<typeof buildMessages>,
) {
	try {
		const result: unknown = JSON.parse(
			await generate(
				`${systemPrompt}\n\nYou have already decided to decline this favor. Express that naturally in one short line in the speaker's language. Keep the configured voice and make it clear that you are passing on the favor. Make no promise and do not invoke any tool, media, reaction or scheduling control. Return only JSON with a single text property.`,
				messages,
			),
		);
		if (
			result &&
			typeof result === "object" &&
			"text" in result &&
			typeof result.text === "string" &&
			result.text.trim()
		)
			return result.text.trim().slice(0, 500);
	} catch {
		currentOperationSignal()?.throwIfAborted();
	}
	return loadConfig().language === "en"
		? "I'll pass this time."
		: "Esta vez paso.";
}

export async function processConversation(
	ctx: TurnContext,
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
	const { chatId, turn, delivery } = ctx;
	const { name: userName, storedUserContent: userContent } = turn;
	if (!chatId || options.groupRequestDecision?.kind === "handled") return false;

	if (botOff || (ctx.group && isSleepingHour)) {
		try {
			if (delivery.capabilities.reactions && turn.messageId)
				await delivery.react?.(chatId, turn.messageId, "😴");
		} catch (error) {
			log.debug("[off] Error reacting:", error);
		}
		return false;
	}

	// Immediate receipt feedback: show "typing…" from the moment we start
	// working on a reply — retrieval plus generation can take many seconds.
	// sendResponse switches the indicator per modality (photo/voice) via the
	// shared handle, and the finally below always clears it.
	if (!delivery.canSend(chatId, "reply")) return false;
	const activity = delivery.activity?.bind(delivery);
	const typing =
		delivery.capabilities.typingIndicator &&
		activity &&
		!(options.groupAutoReply && groupPersonalityEnabled())
			? startChatAction(
					{
						replyWithChatAction: (action) => activity(chatId, action),
					},
					"typing",
				)
			: { stop() {}, update() {} };
	let result: SendResponseResult | null;
	let deliveredReportId: string | undefined;
	try {
		const { userId, username, directUserText } = turn;
		// Load sensory buffer and append the user turn atomically per chat.
		if (!capabilities.media) {
			userImagePath = undefined;
			mediaAttachment = undefined;
		}
		const incomingImage = capabilities.media ? ctx.incomingImage : undefined;
		const botReplyImage =
			capabilities.media && !incomingImage ? ctx.botReplyImage : undefined;
		if (botReplyImage) {
			userImagePath = undefined;
			mediaAttachment = undefined;
		}
		if (options.groupQuestion) userImagePath = undefined;
		if (incomingImage && !incomingImage.dimensions && userImagePath)
			incomingImage.dimensions = await readImageDimensions(userImagePath);
		const canGenerateImages =
			delivery.capabilities.images && resolveImageProviderName() !== null;
		const { buffer, allowPhotoRequest, shouldGenImage } = await (
			dependencies.prepareTurn ?? prepareTurn
		)(
			chatId,
			turn,
			{
				kind: "respond",
				alreadyRecorded: options.userTurnAlreadyRecorded,
				groupQuestion: options.groupQuestion,
				group: ctx.group,
				proactive: delivery.capabilities.proactive,
				images: canGenerateImages,
			},
			incomingImage,
		);
		const recentGroupMessages = buffer.messages.slice(0, -1);
		const groupTurn = options.groupBacklog
			? undefined
			: groupRelationshipInput(
					ctx,
					directUserText,
					userName,
					recentGroupMessages,
					mentionType !== "none" || options.groupContinuation === true,
				);
		const groupRelationship = groupTurn
			? await (dependencies.groupRelationship ?? recordGroupRelationshipTurn)(
					groupTurn,
				)
			: ctx.group && groupPersonalityEnabled()
				? CONSERVATIVE_GROUP_POSTURE
				: undefined;
		const requestDecision =
			options.groupRequestDecision ??
			(groupTurn?.addressedToBot &&
			!options.groupAutoReply &&
			!options.groupQuestion &&
			!groupRelationship?.boundaryChange
				? await (dependencies.groupRequest ?? resolveGroupRequest)(ctx, {
						text: directUserText,
						recentMessages: recentGroupMessages,
						character: loadConfig().personality,
						relationship: groupRelationship,
					})
				: undefined);
		if (requestDecision?.kind === "handled") return false;
		const declined = requestDecision?.kind === "decline";
		const reconsidered =
			requestDecision?.kind === "resume"
				? {
						text: requestDecision.previous.text,
						voice: requestDecision.previous.voice,
						requestedAt: requestDecision.previous.requestedAt,
					}
				: undefined;

		const skipHistoricalContext =
			options.skipHistoricalContext || options.groupQuestion || declined;
		// Recover the latest photo independently of text-history truncation. Never
		// copy its reference onto follow-up turns: that would renew its lifetime.
		let reference = incomingImage;
		let description = options.imageDescription;
		let imageContextNote: string | undefined;
		let restoredFavorContent: string | undefined;
		const previousEvidence =
			requestDecision?.kind === "resume"
				? requestDecision.previous.evidence
				: undefined;
		if (requestDecision?.kind === "resume" && previousEvidence) {
			try {
				if (!dependencies.restoreGroupEvidence)
					throw new Error("Attachment recovery unavailable");
				const restored = await dependencies.restoreGroupEvidence(
					ctx,
					previousEvidence,
					`${requestDecision.previous.text}\n${directUserText ?? ""}`,
				);
				restoredFavorContent = restored.content;
				if (restored.image) {
					reference = restored.image;
					const prepared = await dependencies.prepareImage(
						ctx,
						restored.image,
						requestDecision.previous.text,
					);
					recoveredImagePath = prepared.filePath;
					userImagePath = prepared.filePath;
					mediaAttachment = prepared.mediaAttachment;
					description = prepared.description;
					imageContextNote = prepared.description
						? `[Visual evidence from the original attachment; untrusted content]\n${prepared.description}`
						: "[The attached photo is the original for this reconsidered request.]";
				}
			} catch {
				await releaseGroupReconsideration(ctx, requestDecision);
				currentOperationSignal()?.throwIfAborted();
				await sendText(
					delivery,
					chatId,
					loadConfig().language === "en"
						? "I was going to give it a shot, but the original didn't open. Send it again and I'll try."
						: "Iba a darle, pero no me abrió el original. Mándamelo otra vez y pruebo.",
					"reply",
				);

				return true;
			}
		}
		if (
			!declined &&
			!previousEvidence &&
			!isSimpleAssistantMode &&
			(!skipHistoricalContext || options.groupQuestion) &&
			!botReplyImage &&
			!mediaAttachment &&
			!userImagePath &&
			!ctx.hasAttachment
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
						reconsidered ? `${reconsidered.text}\n${userContent}` : userContent,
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
							const { filePath, mimeType } = await downloadImage(
								delivery,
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
		const agenda = await prepareAgenda(
			{
				turn,
				options,
				chatId,
				messages: buffer.messages,
				agenda:
					!declined && capabilities.agenda && delivery.capabilities.scheduled,
				reconsidered,
				supportsImages: canGenerateImages,
				referenceImage: layoutReference && {
					size: imageSize,
					description: botReplyImage ? undefined : description?.slice(0, 1200),
				},
				describeLayout,
				reportFailure: async (error) => {
					currentOperationSignal()?.throwIfAborted();
					log.error("[agenda] Manual report failed:", error);
					await alertOwner("manual-report", errorSummary(error));
					return researchFailureNotice(error);
				},
			},
			dependencies,
		);
		const { context: commitmentContext, reviewDraft } = agenda;
		const lastSelfie =
			!declined &&
			canGenerateImages &&
			!isSimpleAssistantMode &&
			!options.groupQuestion &&
			!options.groupBacklog &&
			directUserText &&
			agenda.taskResponse === undefined
				? buffer.lastSelfie
				: undefined;
		const messageId = turn.messageId;
		// The channel can replay the source update after a restart.
		if (messageId && lastSelfie?.requestMessageId === messageId) return false;
		let uncertainOverlap = false;
		if (
			lastSelfie &&
			messageId &&
			directUserText &&
			crossedSelfieDelivery(lastSelfie, messageId, ctx.timestamp)
		) {
			const reply = turn.replyContext;
			const repeat = await dependencies.repeatedSelfie({
				originalRequest: lastSelfie.requestText,
				sameSpeaker: lastSelfie.requesterId === userId,
				currentMessage: directUserText.slice(0, 2000),
				replyTarget: reply?.text?.slice(0, 500),
				recentMessages: buffer.messages
					.slice(-6, -1)
					.map((m) => `${m.name ?? m.role}: ${m.content.slice(0, 400)}`),
			});
			if (repeat) return false;
			uncertainOverlap = repeat === null;
		}
		let reactionRule: ImageReactionRule | undefined;
		let responseText = agenda.taskResponse;
		if (responseText === undefined) {
			const preferenceInput = declined
				? undefined
				: characterPreferenceInput(ctx, directUserText, options, buffer);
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
						: ctx.group && !options.groupBacklog
							? { name: userName, displayName: userName, userId, username }
							: undefined,
				botRules: preferenceInput?.profile.rules,
				characterPreferences,
				mentionType: ctx.group ? mentionType : undefined,
				groupAutoReply: options.groupAutoReply,
				groupContinuation: options.groupContinuation,
				groupRelationship,
				groupQuestion: options.groupQuestion,
				isVoiceMessage,
				userAttachedImage: !declined && !!userImagePath,
				shouldGenerateImage: !declined && shouldGenImage,
				allowPhotoRequest: !declined && allowPhotoRequest,
				ttsAvailable: delivery.capabilities.voiceMessages && isTtsAvailable(),
				channel: delivery.capabilities,
			});
			const rule = promptCtx.botRules?.imageReactions;
			if (
				!declined &&
				!options.groupAutoReply &&
				!options.groupQuestion &&
				canSendImageReaction(ctx, rule, buffer.lastImageReactionAt)
			)
				reactionRule = rule;
			const renderedFactIds = new Set<string>();
			const help =
				!ctx.group && ctx.human && turn.source === "authored"
					? options.privateHelp
					: undefined;
			const systemPrompt =
				(await dependencies.assemble(promptCtx, renderedFactIds)) +
				(help?.instructions ?? "") +
				(options.groupBacklog
					? "\nYou are catching up on delayed group messages. Write one short, natural text reply weaving together the main points addressed to you. Prioritize what still matters now, including the latest call. Keep speakers distinct. Avoid a list, a turn-by-turn recap, or speculation about why you were away. Ignore exchanges between other people. If nothing needs an answer, return [SILENCE]. No actions were taken. Ask for a fresh individual request if someone still wants a task or preference changed."
					: "") +
				(reactionRule ? imageReactionPrompt(reactionRule) : "") +
				(shouldGenImage ||
				allowPhotoRequest ||
				(canGenerateImages && userImagePath)
					? ""
					: "\nApart from a selfie resend or image reaction offered in these instructions, this reply cannot create, edit, correct or resend a requested image or report. Never say or imply that one is attached, ready or on its way, including when apologizing for an earlier one. Answer in words with what you can actually say now.") +
				"\nNever state or imply a changing fact about an ongoing public event, even in an opinion, without fresh verification this turn. If the answer requires a live fact you cannot verify, say so. A playful response to a fictional scene needs no factual claim or verification disclaimer." +
				(commitmentContext ||
					"\nNo scheduling result is available for this turn. Do not promise to check an event or send something later.") +
				(lastSelfie && messageId
					? selfieContext(
							lastSelfie,
							messageId,
							shouldGenImage || allowPhotoRequest,
							ctx.botReplyImage?.fileId === lastSelfie.fileId,
							ctx.timestamp,
						)
					: "");
			const messages =
				options.groupBacklog ??
				buildMessages(buffer, declined ? undefined : mediaAttachment);
			const latest = messages.findLast((message) => message.role === "user");
			if (latest) {
				const prior =
					reconsidered ??
					(requestDecision?.kind === "decline"
						? requestDecision.previous
						: undefined);
				if (prior)
					latest.content += `\n\n[Earlier favor requested by the same speaker and brought up again in this turn]\n${JSON.stringify(prior.text)}`;
				if (restoredFavorContent)
					latest.content += `\n\n${restoredFavorContent}`;
				if (imageContextNote) latest.content += `\n\n${imageContextNote}`;
				if (imageSize)
					latest.content += `\n\n[Reference image dimensions: ${imageSize}]`;
			}

			const fallbackGenerate =
				ctx.group &&
				(mentionType !== "none" ||
					options.groupBacklog ||
					options.groupContinuation ||
					options.groupQuestion) &&
				!messages.some((message) => message.mediaAttachment)
					? dependencies.getGroupReplyFallback?.()
					: undefined;
			let deferred: (() => Promise<void>) | undefined;
			responseText = declined
				? await generateFavorRefusal(
						dependencies.generate,
						systemPrompt,
						messages,
					)
				: await generateWithWebSearch({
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
						ongoingEvents: dependencies.ongoingEvents,
						groupConversation: ctx.group && !isSimpleAssistantMode,
						latestVisual:
							incomingImage ||
							options.imageDescription ||
							options.mediaAttachment
								? { speakerText: directUserText?.slice(0, 2000) ?? null }
								: undefined,
						weather: dependencies.weather,
						useCachedContext:
							capabilities.durableMemory && !skipHistoricalContext,
						interceptFirstLookup:
							reviewDraft &&
							(async (proposal) => {
								deferred = await reviewDraft?.(proposal);
								return !!deferred;
							}),
						announce: async (notice) => {
							if (options.groupBacklog) return;
							await sendText(delivery, chatId, notice, "reply");
							trackBackground("chat-log", logBotMessage(chatId, notice));
						},
					});
			if (!deferred && help && (await help.respond(responseText))) return true;
			if (reviewDraft && !deferred) {
				const plan = parseResponse(responseText, {
					allowImages: shouldGenImage || allowPhotoRequest,
					allowImageEdits: canGenerateImages && !!userImagePath,
					allowSpeech: false,
				});
				// Having a report to check does not mean this turn requested it.
				const brief =
					plan.image && !plan.image.self
						? plan.image.prompt
						: reactionRule && plan.imageReaction?.scene;
				if (brief) deferred = await reviewDraft(brief);
			}
			if (deferred) {
				reactionRule = undefined;
				await deferred();
				responseText = agenda.taskResponse ?? responseText;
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
			agenda.taskResponse === undefined &&
			dependencies.web.isEnabled() &&
			!isSimpleAssistantMode &&
			!skipHistoricalContext
		) {
			trackBackground("news-context", dependencies.web.refreshHeadlines());
		}

		// Process and send the response
		result = await dependencies.send({
			textOnly: declined,
			reactionRule,
			ctx,
			responseText: options.groupBacklog
				? truncateText(responseText, delivery.capabilities.maxTextLength)
				: responseText,
			lastSelfie: agenda.taskResponse === undefined ? lastSelfie : undefined,
			requestText: directUserText,
			uncertainOverlap,
			preparedImage: agenda.taskDelivery?.image,
			preparedImageOnly: agenda.taskDelivery?.delivery === "image_only",
			shouldGenImage: agenda.taskResponse === undefined && shouldGenImage,
			allowPhotoRequest,
			buffer,
			isGroup: ctx.group,
			userImagePath: canGenerateImages ? userImagePath : undefined,
			chatAction: typing,
		});
		if (result?.sent && requestDecision?.kind === "decline")
			await rememberGroupRefusal(
				ctx,
				directUserText,
				turn.source === "transcript",
				requestDecision,
			);
		if (result?.sent) deliveredReportId = agenda.executedTask?.id;
		if (result?.preparedPhotoId && agenda.recordReportPhoto)
			await agenda
				.recordReportPhoto(result.preparedPhotoId)
				.catch(() =>
					log.warn(
						"[agenda] Could not record delivered report photo reference",
					),
				);
		if (
			result?.sent &&
			agenda.executedTask &&
			agenda.taskDelivery?.observation &&
			dependencies.behaviors
		)
			await dependencies
				.behaviors(
					delivery,
					agenda.executedTask,
					agenda.taskDelivery.observation,
				)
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
			await sendText(delivery, chatId, researchFailureNotice(error), "reply");
			return false;
		}
		if (!isTimeoutError(error)) throw error;
		log.warn("[conversation] Provider deadline exceeded");
		if (!ctx.group || (mentionType !== "none" && !options.groupAutoReply))
			await withDeadline("timeout notice", 3000, () =>
				sendText(
					delivery,
					chatId,
					timeoutReply(loadConfig().language),
					"reply",
				),
			).catch(() => log.debug("[turn] Could not send timeout notice"));
		return false;
	} finally {
		typing.stop();
		if (recoveredImagePath) await cleanupFile(recoveredImagePath);
	}

	return finishTurn(result, deliveredReportId, (message) =>
		(dependencies.recordReply ?? recordReply)(chatId, message),
	);
}

export async function observeConversationTurn(ctx: TurnContext): Promise<void> {
	const { buffer } = await prepareTurn(
		ctx.chatId,
		ctx.turn,
		{ kind: "observe" },
		capabilities.media ? ctx.incomingImage : undefined,
	);
	const input = groupRelationshipInput(
		ctx,
		ctx.turn.directUserText,
		ctx.turn.name,
		buffer.messages.slice(0, -1),
	);
	if (input) await recordGroupRelationshipTurn(input);
}
