import { z } from "zod";
import type { RuntimeHealth } from "../runtime-health.ts";
import type {
	Activity,
	ChannelCapabilities,
	DeliveryReceipt,
	DownloadedMedia,
	MessagingPort,
	OutgoingMessage,
	Purpose,
} from "./messaging.ts";

import { opaqueIdSchema as id } from "./messaging.ts";

const attachmentSchema = z.object({
	kind: z.enum(["text", "pdf", "audio"]),
	fileId: id,
});
export type Attachment = z.infer<typeof attachmentSchema>;
export const incomingSchema = z
	.object({
		id,
		chat: z.object({ id, type: z.enum(["direct", "group"]) }),
		sender: z.object({
			id,
			displayName: z.string().min(1).max(200),
			username: z.string().max(200).optional(),
		}),
		timestamp: z.number().int().nonnegative(),
		text: z.string().max(64000),
		source: z.enum(["authored", "forwarded", "transcript"]),
		mentioned: z.boolean().optional(),
		replyTo: z
			.object({
				id,
				text: z.string().max(4000),
				senderName: z.string().max(200),
				isBot: z.boolean(),
				sameSpeaker: z.boolean().optional(),
			})
			.optional(),
		attachment: attachmentSchema.optional(),
		image: z
			.object({
				fileId: id,
				mimeType: z.enum(["image/jpeg", "image/png", "image/webp"]).optional(),
			})
			.optional(),
	})
	.refine((m) => !(m.attachment && m.image), "One attachment per event")
	.refine(
		(m) => m.text.trim().length > 0 || !!m.image || !!m.attachment,
		"Empty message",
	);
export type IncomingMessage = z.infer<typeof incomingSchema>;
export type ChatAddress = IncomingMessage["chat"];

export interface ChannelAccount {
	channel: string;
	accountId: string;
	ownerId: string;
	directChatId: string;
	groupId?: string;
}
export interface MessagingAdapter extends ChannelAccount {
	capabilities: ChannelCapabilities;
	onIncoming?(message: IncomingMessage): void;
	canSend(target: ChatAddress, purpose: Purpose): boolean;
	send(
		target: ChatAddress,
		message: OutgoingMessage,
		purpose: Purpose,
		signal?: AbortSignal,
	): Promise<DeliveryReceipt>;
	activity?(target: ChatAddress, activity: Activity): Promise<unknown>;
	react?(target: ChatAddress, id: string, emoji: string): Promise<unknown>;
	downloadAttachment?(attachment: Attachment): Promise<DownloadedMedia>;
	downloadImage?(fileId: string, mimeType?: string): Promise<DownloadedMedia>;
	rejected?(error: unknown): boolean;
}

export interface ChannelRunner {
	size(): number;
	stop(): Promise<void>;
	task(): Promise<void> | undefined;
}
export interface ChannelRuntime {
	delivery: MessagingPort;
	/** Signal readiness after channel initialization, including asynchronous recovery. */
	start(
		health: RuntimeHealth,
		onReady?: () => void,
		restart?: () => void,
	): Promise<ChannelRunner>;
}
