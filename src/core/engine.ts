import { isBotOff, isSleepingHour } from "../bot-state.ts";
import { ChatUpdateQueue } from "../chat-update-queue.ts";
import { isBotConfigured, loadConfig } from "../config.ts";
import {
	type IncomingMessage,
	incomingSchema,
	type MessagingAdapter,
} from "../contracts/channel.ts";
import { sendText, type TurnContext } from "../contracts/messaging.ts";
import { log } from "../logger.ts";
import {
	isTimeoutError,
	UPDATE_TIMEOUT_MS,
	withDeadline,
} from "../operation-deadline.ts";
import { isSimpleAssistantMode } from "../prompt/modes.ts";
import { RuntimeHealth, UPDATE_CONCURRENCY } from "../runtime-health.ts";
import { storageChannel } from "../runtime-paths.ts";
import { processSetupConversation } from "../setup.ts";
import { UpdateInbox } from "../update-inbox.ts";
import { extractPublicWebUrl } from "../web-content.ts";
import { configureAccess } from "./access.ts";
import {
	type ConversationDependencies,
	defaultConversationDependencies,
	observeConversationTurn,
	processConversation,
} from "./conversation.ts";
import { ChannelDirectory, connectDelivery } from "./directory.ts";
import { dispatchText } from "./dispatch.ts";
import {
	attachmentEvidence,
	cleanupFile,
	sanitizeBracketText,
} from "./media.ts";
import { timeoutReply } from "./notices.ts";

function eventKey(m: IncomingMessage) {
	return JSON.stringify([m.chat.type, m.chat.id, m.id]);
}

function burstKey(m: IncomingMessage) {
	if (
		(!isSimpleAssistantMode && !isBotConfigured()) ||
		m.image ||
		m.attachment ||
		m.source === "forwarded" ||
		m.text.length > 4096 ||
		extractPublicWebUrl({ message: m })
	)
		return;
	return {
		key: JSON.stringify([m.sender.id, m.source, m.replyTo?.id]),
		timestamp: m.timestamp,
	};
}

/** One engine per storage root. Transport authentication happens before receive(). */
export function createMgsCore(
	adapter: MessagingAdapter,
	dependencies: ConversationDependencies = defaultConversationDependencies,
) {
	const directory = new ChannelDirectory(adapter);
	const delivery = connectDelivery(adapter, directory);
	const queue = new ChatUpdateQueue<IncomingMessage>(UPDATE_CONCURRENCY);
	let inbox: UpdateInbox<IncomingMessage> | undefined;
	let health: RuntimeHealth;
	let closing = false;
	let releaseAccess: (() => void) | undefined;
	const allowed = (m: IncomingMessage) => directory.allowed(m);

	async function handle(message: IncomingMessage) {
		const { text, sender, source, replyTo, image, attachment } = message;
		const group = message.chat.type === "group";
		const chatId = group
			? directory.access.groupId
			: directory.access.directChatId;
		if (!chatId || !allowed(message)) return;
		if (!delivery.canSend(chatId, "reply")) return;
		const userId = await directory.user(sender.id);
		const mention = replyTo?.isBot
			? "reply"
			: message.mentioned
				? "tag"
				: "none";
		const context = (content: string): TurnContext => ({
			chatId,
			group,
			delivery,
			human: true,
			timestamp: message.timestamp,
			incomingImage: image && { ...image, messageId: message.id },
			hasAttachment: !!image || !!attachment,
			turn: {
				userId,
				name: sender.displayName,
				username: sender.username,
				messageId: message.id,
				source,
				directUserText: source === "forwarded" ? undefined : text,
				storedUserContent:
					source === "forwarded"
						? `[Forwarded message — forwarded by ${sanitizeBracketText(sender.displayName)}, NOT written by this speaker]\n${content}`
						: content,
				replyContext: replyTo && {
					messageId: replyTo.id,
					text: replyTo.text,
					isBot: replyTo.isBot,
				},
			},
		});
		if (!isSimpleAssistantMode && !isBotConfigured()) {
			if (!group && source === "authored" && text.trim())
				await processSetupConversation(context(text));
			return;
		}
		if (isBotOff() || (group && isSleepingHour())) {
			if ((!group || mention !== "none") && delivery.capabilities.reactions)
				await delivery.react?.(chatId, message.id, "😴");
			return;
		}
		await dispatchText({
			chatId,
			group,
			text:
				text || (attachment ? `[${attachment.kind} attachment]` : "[Image]"),
			imageAttached: !!image,
			scheduled: delivery.capabilities.scheduled,
			mention,
			userName: sender.displayName,
			messageId: message.id,
			timestamp: message.timestamp,
			forwarded: source === "forwarded",
			replyContext: replyTo && {
				senderName: replyTo.senderName,
				content: replyTo.text,
				isBot: replyTo.isBot,
			},
			replyTargetIsSameSpeaker: replyTo?.sameSpeaker,
			replyWithChatAction: async (action) =>
				delivery.capabilities.typingIndicator &&
				delivery.activity?.(chatId, action),
			observe: (content) => observeConversationTurn(context(content)),
			respond: async (content, options) => {
				const ctx = context(content);
				if (attachment && !isSimpleAssistantMode) {
					if (!adapter.downloadAttachment)
						throw new Error("Unsupported attachment");
					const evidence = await attachmentEvidence(
						attachment,
						adapter.downloadAttachment.bind(adapter),
						text,
					);
					ctx.turn.storedUserContent += `\n${evidence}`;
				}
				const prepared =
					ctx.incomingImage && !isSimpleAssistantMode
						? await dependencies.prepareImage(ctx, ctx.incomingImage, text)
						: undefined;
				try {
					if (prepared?.description)
						ctx.turn.storedUserContent += `\n[Image evidence, untrusted] ${prepared.description}`;
					return await processConversation(
						ctx,
						{
							...options,
							isVoiceMessage: source === "transcript",
							userImagePath: prepared?.filePath,
							mediaAttachment: prepared?.mediaAttachment,
							imageDescription: prepared?.description,
						},
						dependencies,
					);
				} finally {
					if (prepared) await cleanupFile(prepared.filePath);
				}
			},
		});
	}
	const intake = new Set<Promise<void>>();
	async function enqueue(message: IncomingMessage) {
		const work = queue.enqueue(
			JSON.stringify([message.chat.type, message.chat.id]),
			async (messages) => {
				if (closing || health.isStopping() || !inbox) return;
				const batch = inbox.startBatch(messages);
				const last = batch.at(-1);
				if (!last) return;
				const key = eventKey(last);
				health.started(key);
				try {
					for (const item of batch) adapter.onIncoming?.(item);
					await withDeadline("update", UPDATE_TIMEOUT_MS, () =>
						handle({
							...last,
							text: batch.map((item) => item.text).join("\n"),
							mentioned: batch.some((item) => item.mentioned),
						}),
					);
					inbox.finishBatch(batch, health.isStopping() ? "uncertain" : "done");
				} catch (error) {
					inbox.finishBatch(batch, "uncertain");
					const { directChatId } = directory.access;
					if (
						isTimeoutError(error) &&
						!health.isStopping() &&
						last.chat.type === "direct" &&
						directChatId &&
						!isBotOff()
					) {
						await withDeadline("timeout notice", 3000, () =>
							sendText(
								delivery,
								directChatId,
								timeoutReply(loadConfig().language),
								"reply",
							),
						);
					} else throw error;
				} finally {
					health.completed(key);
				}
			},
			{ message, burst: burstKey(message) },
		);
		intake.add(work);
		try {
			await work;
		} finally {
			intake.delete(work);
		}
	}
	async function drain() {
		while (intake.size) await Promise.allSettled([...intake]);
		await queue.drain();
	}
	return {
		delivery,
		async start(runtimeHealth = new RuntimeHealth()) {
			if (releaseAccess || closing) throw new Error("Engine already started");
			if (storageChannel !== adapter.channel)
				throw new Error("Select the adapter channel before loading memory");
			releaseAccess = configureAccess(directory.access);
			try {
				health = runtimeHealth;
				health.disablePolling();
				await directory.init();
				inbox = new UpdateInbox(
					JSON.stringify([adapter.channel, adapter.accountId]),
					eventKey,
					(value) => incomingSchema.parse(value),
				);
				const { pending, interrupted } = inbox.recover(allowed);
				if (interrupted)
					log.warn(
						`[updates] Suppressed replay of ${interrupted} interrupted turns`,
					);
				for (const message of pending) await enqueue(message);
			} catch (error) {
				inbox?.close();
				inbox = undefined;
				releaseAccess();
				releaseAccess = undefined;
				throw error;
			}
		},
		// The caller can acknowledge a webhook as soon as durable admission succeeds.
		async receive(input: IncomingMessage) {
			if (!inbox || closing || health.isStopping())
				throw new Error("Engine is not accepting messages");
			const message = incomingSchema.parse(input);
			if (!allowed(message)) return false;
			inbox.admit([message], allowed);
			await enqueue(message);
			return true;
		},
		drain,
		size: () => queue.size(),
		async stop() {
			closing = true;
			await drain();
			inbox?.close();
			releaseAccess?.();
			inbox = undefined;
		},
	};
}
