import { createInterface } from "node:readline";
import { getBotName } from "../../config.ts";
import type {
	ChannelRuntime,
	MessagingAdapter,
} from "../../contracts/channel.ts";
import { textOnly } from "../../contracts/messaging.ts";
import { createMgsCore } from "../../core/engine.ts";

export function consoleAdapter(
	write: (text: string) => void,
): MessagingAdapter {
	return {
		channel: "console",
		accountId: "local",
		ownerId: "operator",
		directChatId: "terminal",
		capabilities: textOnly,
		canSend: (target) => target.type === "direct",
		async send(_target, message, _purpose, signal) {
			signal?.throwIfAborted();
			if (message.kind !== "text") throw new Error("Console requires text");
			write(message.text);
			return { messageId: crypto.randomUUID(), sentAt: Date.now() };
		},
	};
}

export function consoleRuntime(): ChannelRuntime {
	const adapter = consoleAdapter((text) =>
		console.log(`${getBotName()}> ${text}`),
	);
	const engine = createMgsCore(adapter);
	return {
		delivery: engine.delivery,
		async start(health, onReady) {
			await engine.start(health);
			const lines = createInterface({
				input: process.stdin,
				crlfDelay: Infinity,
			});
			if (process.stdin.isTTY)
				console.log("Console ready. Type a message. Ctrl+D to finish.");
			onReady?.();
			const task = (async () => {
				for await (const line of lines) {
					if (health.isStopping()) break;
					if (!line.trim()) continue;
					await engine.receive({
						id: crypto.randomUUID(),
						timestamp: Date.now(),
						chat: { id: adapter.directChatId, type: "direct" },
						sender: {
							id: adapter.ownerId,
							displayName: process.env.CONSOLE_USER_NAME || "User",
						},
						text: line,
						source: "authored",
					});
					await engine.drain();
				}
				await engine.drain();
			})();
			return {
				task: () => task,
				size: engine.size,
				async stop() {
					lines.close();
					await engine.stop();
				},
			};
		},
	};
}
