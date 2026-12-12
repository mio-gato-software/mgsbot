import type { Context } from "grammy";
import { processSetupConversation as setup } from "../../setup.ts";
import { telegramTurn } from "./conversation.ts";
export async function processSetupConversation(
	ctx: Context,
	text: string,
	name: string,
) {
	if (ctx.chat) await setup(telegramTurn(ctx, text, name));
}
