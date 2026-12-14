import { z } from "zod";
import type { TurnInput } from "../turn-stages.ts";
import type { ImageReference } from "../types.ts";

// Numeric receipts remain readable in existing stores. Opaque IDs have no ordering.
export const opaqueIdSchema = z.string().min(1).max(512);
export const messageIdSchema = z.union([
	z.number().int().positive(),
	opaqueIdSchema,
]);
// Older task and character preference records also allowed integer sentinels.
export const legacyMessageIdSchema = z.union([
	z.number().int(),
	opaqueIdSchema,
]);
export type MessageId = z.infer<typeof messageIdSchema>;

export interface ChannelCapabilities {
	scheduled: boolean;
	proactive: boolean;
	reactions: boolean;
	quotedReplies: boolean;
	animations?: boolean;
	images: boolean;
	voiceMessages: boolean;
	typingIndicator: boolean;
	buttons: boolean;
	markdown: boolean;
	maxTextLength: number;
	maxCaptionLength: number;
}

export const textOnly: ChannelCapabilities = {
	scheduled: true,
	proactive: true,
	reactions: false,
	quotedReplies: false,
	images: false,
	voiceMessages: false,
	typingIndicator: false,
	buttons: false,
	markdown: false,
	maxTextLength: 16000,
	maxCaptionLength: 0,
};

export type Activity =
	| "typing"
	| "upload_photo"
	| "record_voice"
	| "upload_voice"
	| "upload_document";
export type Button = { label: string; value: string };
export type OutgoingMessage = (
	| { kind: "text"; text: string; buttons?: Button[][] }
	| {
			kind: "image";
			image: Buffer | string;
			caption?: string;
			filename: string;
	  }
	| { kind: "animation"; gif: Buffer }
	| { kind: "voice"; path: string }
) & { quote?: MessageId; formatted?: boolean };

export interface DeliveryReceipt {
	messageId?: MessageId;
	fileId?: string;
	sentAt?: number;
}

export interface DownloadedMedia {
	filePath: string;
	mimeType: string;
}

export type Purpose = "reply" | "scheduled" | "proactive" | "alert";

// Addresses here are local database keys. Each channel instance owns its
// directory, delivery policy, credentials and mapping to external addresses.
export interface MessagingPort {
	readonly capabilities: ChannelCapabilities;
	canSend(chatId: number, purpose: Purpose): boolean;
	send(
		chatId: number,
		message: OutgoingMessage,
		purpose: Purpose,
	): Promise<DeliveryReceipt>;
	activity?(chatId: number, activity: Activity): Promise<unknown>;
	react?(chatId: number, messageId: MessageId, emoji: string): Promise<unknown>;
	downloadImage?(fileId: string, mimeType?: string): Promise<DownloadedMedia>;
	rejected?(error: unknown): boolean;
}

export interface TurnContext {
	chatId: number;
	group: boolean;
	turn: TurnInput;
	human: boolean;
	timestamp?: number;
	incomingImage?: ImageReference;
	botReplyImage?: ImageReference;
	hasAttachment?: boolean;
	delivery: MessagingPort;
}

export class DeliveryDenied extends Error {
	constructor() {
		super("Channel policy does not permit this delivery");
	}
}

export function deliver(
	port: MessagingPort,
	chatId: number,
	message: OutgoingMessage,
	purpose: Purpose,
) {
	if (!port.canSend(chatId, purpose)) throw new DeliveryDenied();
	return port.send(chatId, message, purpose);
}

export async function sendText(
	port: MessagingPort,
	chatId: number,
	text: string,
	purpose: Purpose,
	options: Pick<
		Extract<OutgoingMessage, { kind: "text" }>,
		"quote" | "formatted" | "buttons"
	> = {},
) {
	const limit = port.capabilities.maxTextLength;
	if (!Number.isSafeInteger(limit) || limit < 2)
		throw new Error("Invalid channel text limit");
	let first: DeliveryReceipt | undefined;
	for (let offset = 0; offset < text.length; ) {
		let end = Math.min(offset + limit, text.length);
		if (end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1] ?? "")) end--;
		const result = await deliver(
			port,
			chatId,
			{
				kind: "text",
				text: text.slice(offset, end),
				formatted: !!options.formatted && port.capabilities.markdown,
				quote: port.capabilities.quotedReplies ? options.quote : undefined,
				buttons:
					end === text.length && port.capabilities.buttons
						? options.buttons
						: undefined,
			},
			purpose,
		);
		first ??= result;
		offset = end;
	}
	return first ?? {};
}
