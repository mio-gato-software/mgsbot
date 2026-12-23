import {
	deliver,
	type MessageId,
	type MessagingPort,
	sendText,
} from "../contracts/messaging.ts";
import type { BehaviorObservation } from "./behavior-runner.ts";

export interface ScheduledMessage {
	text: string;
	delivery?: "image_only";
	image?: Buffer;
	observation?: BehaviorObservation;
	/** An explanation sent in place of the report, which was not delivered. */
	explanation?: true;
}

export async function deliverScheduledMessage(
	port: MessagingPort,
	chatId: number,
	message: ScheduledMessage,
): Promise<MessageId | undefined> {
	const imageOnly = message.delivery === "image_only";
	const image = port.capabilities.images ? message.image : undefined;
	if (imageOnly && !image) throw new Error("Image-only report has no image");
	let photoId: MessageId | undefined;
	if (image) {
		const caption =
			!imageOnly && message.text.length <= port.capabilities.maxCaptionLength
				? message.text
				: undefined;
		const receipt = await deliver(
			port,
			chatId,
			{
				kind: "image",
				image,
				filename: "report.png",
				caption,
				formatted: !!caption && port.capabilities.markdown,
			},
			"scheduled",
		);
		photoId = receipt.messageId;
		if (imageOnly || caption !== undefined) return photoId;
	}
	await sendText(port, chatId, message.text, "scheduled", { formatted: true });
	return photoId;
}
