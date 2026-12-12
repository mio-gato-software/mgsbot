import { expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { whatsappClient } from "../src/adapters/whatsapp/index.ts";
import type { IncomingMessage } from "../src/contracts/channel.ts";
import { DeliveryDenied } from "../src/contracts/messaging.ts";

const config = {
	WHATSAPP_PHONE_NUMBER_ID: "42",
	WHATSAPP_OWNER_USER_ID: "EX.demo",
	WHATSAPP_APP_SECRET: "synthetic-signature-key",
	WHATSAPP_VERIFY_TOKEN: "verify-example",
	WHATSAPP_ACCESS_TOKEN: "test-only",
	WHATSAPP_PORT: 8787,
};
const now = 1_800_000_000_000;
const url = "https://example.com/webhook";
const message = {
	id: "wamid.example",
	timestamp: String(now / 1000),
	from_user_id: "EX.demo",
	type: "text",
	text: { body: "Hola" },
};
function webhook(messages: unknown[], account = "42", valid = true) {
	const body = JSON.stringify({
		object: "whatsapp_business_account",
		entry: [
			{
				changes: [
					{
						field: "messages",
						value: {
							metadata: { phone_number_id: account },
							messaging_product: "whatsapp",
							messages,
						},
					},
				],
			},
		],
	});
	const signature = createHmac("sha256", config.WHATSAPP_APP_SECRET)
		.update(body)
		.digest("hex");
	return new Request(url, {
		method: "POST",
		body: valid ? body : `${body} `,
		headers: { "x-hub-signature-256": `sha256=${signature}` },
	});
}
test("WhatsApp verifies subscription and raw signatures before admitting only authorized private text", async () => {
	const { handle } = whatsappClient(config, fetch, () => now);
	const incoming: IncomingMessage[] = [];
	const receive = async (m: IncomingMessage) => {
		incoming.push(m);
		return true;
	};
	const get = (token: string) =>
		handle(
			new Request(
				`${url}?hub.mode=subscribe&hub.verify_token=${token}&hub.challenge=challenge`,
			),
			receive,
		);
	expect((await get("no")).status).toBe(403);
	expect(await (await get(config.WHATSAPP_VERIFY_TOKEN)).text()).toBe(
		"challenge",
	);
	expect((await handle(webhook([message], "42", false), receive)).status).toBe(
		403,
	);
	await handle(webhook([message], "43"), receive);
	await handle(
		webhook([
			{ ...message, from_user_id: "EX.other" },
			{ ...message, group_id: "private-group" },
			{ ...message, type: "voice" },
			{ ...message, timestamp: String(now / 1000 - 86400) },
		]),
		receive,
	);
	expect(incoming).toBeEmpty();
	const response = await handle(
		webhook([
			message,
			{ ...message, id: "other", context: { frequently_forwarded: true } },
		]),
		receive,
	);
	expect(response.status).toBe(200);
	expect(
		incoming.map((m) => [m.id, m.source, m.sender.id, m.chat.type]),
	).toEqual([
		["wamid.example", "authored", "EX.demo", "direct"],
		["other", "forwarded", "EX.demo", "direct"],
	]);
	await expect(
		handle(webhook([message]), async () => {
			throw new Error("Journal unavailable");
		}),
	).rejects.toThrow("Journal unavailable");
});
for (const owner of ["EX.demo", "12345"]) {
	test(`WhatsApp limits replies to the current window for ${owner}, with no proactive delivery`, async () => {
		let clock = now;
		const sent: unknown[] = [];
		const { adapter, handle } = whatsappClient(
			{ ...config, WHATSAPP_OWNER_USER_ID: owner },
			(async (input, options) => {
				expect(String(input)).toEndWith("/42/messages");
				expect(options?.redirect).toBe("error");
				sent.push(JSON.parse(String(options?.body)));
				return Response.json({ messages: [{ id: "receipt-A" }] });
			}) as typeof fetch,
			() => clock,
		);
		const chat = { id: owner, type: "direct" as const };
		const send = () =>
			adapter.send(chat, { kind: "text", text: "OK" }, "reply");
		await expect(send()).rejects.toBeInstanceOf(DeliveryDenied);
		await handle(webhook([{ ...message, from: "12345" }]), async (m) => {
			adapter.onIncoming?.(m);
			return true;
		});
		expect(adapter.canSend(chat, "scheduled")).toBe(false);
		expect(adapter.canSend(chat, "proactive")).toBe(false);
		expect(adapter.canSend(chat, "alert")).toBe(false);
		expect(adapter.canSend({ ...chat, id: "other" }, "reply")).toBe(false);
		expect((await send()).messageId).toBe("receipt-A");
		expect(sent).toEqual([
			{
				messaging_product: "whatsapp",
				recipient_type: "individual",
				...(owner === "12345" ? { to: owner } : { recipient: owner }),
				type: "text",
				text: { body: "OK", preview_url: false },
			},
		]);
		clock += 86400000;
		await expect(send()).rejects.toBeInstanceOf(DeliveryDenied);
		expect(sent).toHaveLength(1);
	});
}
