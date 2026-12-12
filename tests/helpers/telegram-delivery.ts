import type { Api, Context } from "grammy";
import { telegramTurn } from "../../src/adapters/telegram/conversation.ts";
import { telegramDelivery } from "../../src/adapters/telegram/delivery.ts";
import {
	type ScheduledMessage,
	deliverScheduledMessage as scheduled,
} from "../../src/commitments/delivery.ts";
import {
	type SendResponseOptions as Options,
	type ResponseDependencies,
	sendResponse as respond,
} from "../../src/response-processor.ts";

export { defaultResponseDependencies } from "../../src/response-processor.ts";
export type SendResponseOptions = Omit<Options, "ctx"> & { ctx: Context };
export function sendResponse(
	options: SendResponseOptions,
	deps?: ResponseDependencies,
) {
	return respond(
		{ ...options, ctx: telegramTurn(options.ctx, "", "Test") },
		deps,
	);
}
export function deliverScheduledMessage(
	api: Pick<Api, "sendMessage" | "sendPhoto">,
	chatId: number,
	message: ScheduledMessage,
) {
	return scheduled(telegramDelivery(api as Api), chatId, message);
}
