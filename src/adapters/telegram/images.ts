import type { Context } from "grammy";
import type { Message } from "grammy/types";
import type { ImageReference } from "../../types.ts";
export function imageDocumentMimeType(document?: {
	mime_type?: string;
	file_name?: string;
}): string | undefined {
	const mime = document?.mime_type?.toLowerCase();
	if (mime && ["image/jpeg", "image/png", "image/webp"].includes(mime))
		return mime;
	const ext = document?.file_name?.split(".").pop()?.toLowerCase();
	return ext === "jpg" || ext === "jpeg"
		? "image/jpeg"
		: ext === "png"
			? "image/png"
			: ext === "webp"
				? "image/webp"
				: undefined;
}

function imageFromMessage(
	message: Pick<Message, "photo" | "document" | "message_id"> | undefined,
): ImageReference | undefined {
	const photo = message?.photo?.at(-1);
	const mimeType = imageDocumentMimeType(message?.document);
	if (message?.document && mimeType) {
		return {
			fileId: message.document.file_id,
			messageId: message.message_id,
			mimeType,
		};
	}
	return photo && message
		? {
				fileId: photo.file_id,
				messageId: message.message_id,
				dimensions: { width: photo.width, height: photo.height },
			}
		: undefined;
}

export function getMessageAnimation(ctx: Context) {
	const message = ctx.message;
	if (message?.animation) return message.animation;
	const file = message?.document;
	if (
		file?.mime_type?.toLowerCase() === "image/gif" ||
		file?.file_name?.toLowerCase().endsWith(".gif")
	)
		return file;
}

export function getMessageImage(ctx: Context): ImageReference | undefined {
	if (getMessageAnimation(ctx)) return;
	const current = imageFromMessage(ctx.message);
	if (current) return current;
	const reply = ctx.message?.reply_to_message;
	if (!reply || (reply.from && reply.from.id === ctx.me?.id)) return;
	return imageFromMessage(reply);
}

export function getRepliedBotImage(ctx: Context): ImageReference | undefined {
	if (getMessageAnimation(ctx)) return;
	const reply = ctx.message?.reply_to_message;
	return reply?.from && reply.from.id === ctx.me?.id
		? imageFromMessage(reply)
		: undefined;
}
