import { Bot } from "grammy";
import { alertOwner, errorSummary } from "../../alerts.ts";
import { legacyAccess } from "../../channel-settings.ts";
import type { ChannelRuntime } from "../../contracts/channel.ts";
import { configureAccess } from "../../core/access.ts";
import { log } from "../../logger.ts";
import type { SettingsStore } from "../../settings/store.ts";
import { telegramBurstKey } from "./bursts.ts";
import { telegramDelivery } from "./delivery.ts";
import { registerHandlers } from "./handlers.ts";
import { createSettingsPanel, isPrivateOwner } from "./settings.ts";
import {
	registerUpdateProcessing,
	startBotRunner,
} from "./update-processing.ts";

export function telegramRuntime(
	settings?: SettingsStore,
	settingsOnly = false,
): ChannelRuntime {
	const token = process.env.BOT_TOKEN;
	if (!token) throw new Error("BOT_TOKEN environment variable is required");
	const policy = legacyAccess();
	const { ownerId, groupId } = policy;
	if (!ownerId)
		log.warn("[startup] OWNER_USER_ID not set — bot will ignore all DMs");
	if (!groupId)
		log.warn(
			"[startup] ALLOWED_GROUP_ID not set — bot will ignore all group chats",
		);
	configureAccess(policy);
	const bot = new Bot(token, { client: { timeoutSeconds: 45 } });
	return {
		delivery: telegramDelivery(bot.api),
		async start(health, onReady, restart) {
			registerUpdateProcessing(bot, health);
			const panel = settings && createSettingsPanel(settings, restart);
			if (panel) bot.use(panel.middleware);
			if (settingsOnly)
				bot.use(async (ctx) => {
					if (isPrivateOwner(ctx) && ctx.message)
						await ctx.reply(
							"Abre /config para agregar la primera clave de IA. Nunca envíes claves en un mensaje normal.",
						);
				});
			else registerHandlers(bot, panel);
			bot.catch((err) => {
				if (health.isStopping()) return;
				log.error("[bot.catch] Error in middleware:", err.error);
				alertOwner(
					"bot-middleware",
					`Middleware error: ${errorSummary(err.error)}`,
				);
			});
			return startBotRunner(
				bot,
				health,
				telegramBurstKey,
				onReady,
				panel?.intercept,
			);
		},
	};
}
