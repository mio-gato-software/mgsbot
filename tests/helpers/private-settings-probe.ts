// Isolated CLI test transport. A re-exec must load this preload again.

import { existsSync } from "node:fs";
import { Bot } from "grammy";

const resumed = existsSync(".env.d/telegram-42.json");
const me = { id: 42, is_bot: true, first_name: "Bot", username: "test_bot" };
const owner = { id: 100, is_bot: false, first_name: "Test" };
const chat = { id: 100, type: "private", first_name: "Test" };
let id = 20;
const message = (text: string, from = owner) => ({
	message_id: id++,
	date: Math.floor(Date.now() / 1000),
	from,
	chat,
	text,
});
const queue: object[] = resumed ? [] : [{ message: message("/key") }];
const steps = ["DeepSeek", "Introducir clave", "Confirmar y reiniciar"];
const secret = "private-key-probe-fixture";
const send = (result: unknown) => ({ ok: true, result }) as never;
const init = Bot.prototype.init;
Bot.prototype.init = async function (this: Bot) {
	this.api.config.use(async (_previous, method, payload) => {
		if (method === "getMe") return send(me);
		if (method === "getUpdates") {
			await Bun.sleep(10);
			return send(queue.length ? [{ update_id: ++id, ...queue.shift() }] : []);
		}
		if (method === "deleteMessage" || method === "answerCallbackQuery")
			return send(true);
		if (method !== "sendMessage" && method !== "editMessageText")
			throw new Error("Unexpected request");
		const raw = JSON.stringify(payload);
		if (raw.includes(secret)) process.exit(91);
		const data = JSON.parse(raw);
		const result = {
			...message(data.text, me),
			...(data.message_id ? { message_id: data.message_id } : {}),
		};
		if (
			resumed &&
			data.text.includes("DeepSeek") &&
			process.env.DEEPSEEK_API_KEY === secret
		) {
			console.log("Private setup resumed");
			setTimeout(() => process.kill(process.pid, "SIGTERM"), 20);
		}
		if (data.reply_markup?.force_reply)
			queue.push({ message: { ...message(secret), reply_to_message: result } });
		if (data.reply_markup?.inline_keyboard) {
			const label = steps.shift();
			const button = data.reply_markup.inline_keyboard
				.flat()
				.find((v: { text: string }) => label && v.text.includes(label));
			if (!button) process.exit(92);
			queue.push({
				callback_query: {
					id: String(++id),
					from: owner,
					message: result,
					chat_instance: "fixture",
					data: button.callback_data,
				},
			});
		}
		return send(result);
	});
	return init.call(this);
};
