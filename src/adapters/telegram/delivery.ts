import { type Api, type Context, InputFile } from "grammy";
import type { ReactionTypeEmoji } from "grammy/types";
import type {
	Button,
	MessagingPort,
	OutgoingMessage,
} from "../../contracts/messaging.ts";
import { downloadImageByFileId } from "./media-handlers.ts";
import {
	isTelegramRejection,
	withMarkdownFallback,
} from "./telegram-delivery.ts";

export function keyboard(buttons: Button[][]) {
	return {
		inline_keyboard: buttons.map((row) =>
			row.map(({ label, value }) => ({ text: label, callback_data: value })),
		),
	};
}
export function telegramDelivery(api: Api, ctx?: Context): MessagingPort {
	return {
		capabilities: {
			scheduled: true,
			proactive: true,
			reactions: true,
			quotedReplies: true,
			animations: true,
			images: true,
			voiceMessages: true,
			typingIndicator: true,
			buttons: true,
			markdown: true,
			maxTextLength: 4000,
			maxCaptionLength: 1000,
		},
		canSend: () => true,
		rejected: isTelegramRejection,
		activity: (chatId, action) =>
			ctx?.chat?.id === chatId
				? ctx.replyWithChatAction(action)
				: api.sendChatAction(chatId, action),
		react: (chatId, id, emoji) => {
			if (!ctx || ctx.chat?.id !== chatId || ctx.message?.message_id !== id)
				throw new Error("Invalid reaction target");
			return ctx.react(emoji as ReactionTypeEmoji["emoji"]);
		},
		downloadImage: (fileId, mimeType) =>
			downloadImageByFileId(api, api.token, fileId, mimeType),
		async send(chatId, message: OutgoingMessage, purpose) {
			const reply =
				purpose === "reply" && ctx?.chat?.id === chatId ? ctx : undefined;
			const quote = buildReplyOptions({
				isGroup: true,
				quoteReplyRequested: true,
				messageId:
					typeof message.quote === "number" ? message.quote : undefined,
			});
			const attempt = async (parse_mode?: "Markdown") => {
				const options = { ...quote, ...(parse_mode ? { parse_mode } : {}) };
				if (message.kind === "text") {
					const params = {
						...options,
						...(message.buttons
							? { reply_markup: keyboard(message.buttons) }
							: {}),
					};
					const result = reply
						? await reply.reply(message.text, params)
						: await api.sendMessage(chatId, message.text, params);
					return { messageId: result?.message_id };
				}
				if (message.kind === "animation") {
					const gif = new InputFile(message.gif, "reaction.gif");
					const result = reply
						? await reply.replyWithAnimation(gif, quote)
						: await api.sendAnimation(chatId, gif, quote);
					return { messageId: result.message_id, sentAt: result.date * 1000 };
				}
				if (message.kind === "voice") {
					const audio = new InputFile(message.path);
					const result = reply
						? await reply.replyWithVoice(audio, quote)
						: await api.sendVoice(chatId, audio, quote);
					return { messageId: result?.message_id };
				}
				const image =
					typeof message.image === "string"
						? message.image
						: new InputFile(message.image, message.filename);
				const params = { ...options, caption: message.caption };
				const result = reply
					? await reply.replyWithPhoto(image, params)
					: await api.sendPhoto(chatId, image, params);
				return {
					messageId: result.message_id,
					fileId: result.photo?.at(-1)?.file_id,
					sentAt: result.date * 1000,
				};
			};
			return message.formatted ? withMarkdownFallback(attempt) : attempt();
		},
	};
}
export function buildReplyOptions(input: {
	isGroup: boolean;
	messageId?: number;
	quoteReplyRequested: boolean;
}): {
	reply_parameters?: {
		message_id: number;
		allow_sending_without_reply: true;
	};
} {
	if (!input.isGroup || !input.quoteReplyRequested || !input.messageId) {
		return {};
	}
	return {
		reply_parameters: {
			message_id: input.messageId,
			allow_sending_without_reply: true,
		},
	};
}
