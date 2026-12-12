import type { Bot } from "grammy";
import { answerRenewal, renewalChoices } from "../../commitments/renewal.ts";
import { commitmentsEnabled } from "../../commitments/requests.ts";
import type { ScheduledTask } from "../../commitments/schema.ts";
import { commitments } from "../../commitments/store.ts";
import { keyboard } from "./delivery.ts";
export function renewalButtons(task: ScheduledTask) {
	return keyboard(renewalChoices(task));
}
export function registerRenewalCallbacks(
	bot: Bot,
	store = commitments,
	now = Date.now,
): void {
	bot.callbackQuery(/^rn:/, async (ctx) => {
		if (!commitmentsEnabled() || !ctx.chat) {
			await ctx.answerCallbackQuery({
				text: "La agenda no está disponible.",
				show_alert: true,
			});
			return;
		}
		let message: string;
		try {
			message = await answerRenewal(
				store,
				ctx.chat.id,
				ctx.from.id,
				ctx.callbackQuery.data,
				now(),
			);
		} catch (error) {
			await ctx.answerCallbackQuery({
				text:
					error instanceof Error
						? error.message.slice(0, 190)
						: "No pude guardar el cambio.",
				show_alert: true,
			});
			return;
		}
		await ctx
			.answerCallbackQuery({ text: "Respuesta guardada." })
			.catch(() => {});
		await ctx
			.editMessageReplyMarkup({ reply_markup: { inline_keyboard: [] } })
			.catch(() => {});
		await ctx.reply(message);
	});
}
