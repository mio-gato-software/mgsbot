import { Bot } from "grammy";
import { alertOwner, errorSummary } from "../../alerts.ts";
import { legacyAccess } from "../../channel-settings.ts";
import type { ChannelRuntime } from "../../contracts/channel.ts";
import { configureAccess } from "../../core/access.ts";
import { log } from "../../logger.ts";
import { telegramBurstKey } from "./bursts.ts";
import { telegramDelivery } from "./delivery.ts";
import { registerHandlers } from "./handlers.ts";
import {
	registerUpdateProcessing,
	startBotRunner,
} from "./update-processing.ts";

export function telegramRuntime(): ChannelRuntime {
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
		async start(health, onReady) {
			registerUpdateProcessing(bot, health);
			registerHandlers(bot);
			bot.catch((err) => {
				if (health.isStopping()) return;
				log.error("[bot.catch] Error in middleware:", err.error);
				alertOwner(
					"bot-middleware",
					`Middleware error: ${errorSummary(err.error)}`,
				);
			});
			return startBotRunner(bot, health, telegramBurstKey, onReady);
		},
	};
}
