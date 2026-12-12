import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { whatsappClient } from "../../src/adapters/whatsapp/index.ts";
import { backgroundTasks } from "../../src/background-tasks.ts";
import { defaultConversationDependencies } from "../../src/core/conversation.ts";
import { createMgsCore } from "../../src/core/engine.ts";
import { initMemoryDirs } from "../../src/memory/index.ts";

await initMemoryDirs();
const sent: string[] = [];
globalThis.fetch = Object.assign(
	async () => {
		throw new Error("Unexpected network access");
	},
	{ preconnect: fetch.preconnect },
);
const { adapter, handle } = whatsappClient(
	{
		WHATSAPP_OWNER_USER_ID: "EX.demo",
		WHATSAPP_PHONE_NUMBER_ID: "42",
		WHATSAPP_APP_SECRET: "example",
		WHATSAPP_ACCESS_TOKEN: "example",
		WHATSAPP_PORT: 8787,
		WHATSAPP_VERIFY_TOKEN: "example",
	},
	(async (_url, options) => {
		sent.push(JSON.parse(String(options?.body)).text.body);
		return Response.json({ messages: [{ id: "wamid.receipt" }] });
	}) as typeof fetch,
);
const engine = createMgsCore(adapter, {
	...defaultConversationDependencies,
	generate: async () => "Hola",
	commitments: async () => {
		throw new Error("Agenda unavailable");
	},
});
await engine.start();
const body = JSON.stringify({
	object: "whatsapp_business_account",
	entry: [
		{
			changes: [
				{
					field: "messages",
					value: {
						messaging_product: "whatsapp",
						metadata: { phone_number_id: "42" },
						messages: [
							{
								type: "text",
								timestamp: String(Math.floor(Date.now() / 1000)),
								from_user_id: "EX.demo",
								text: { body: "Buenos días" },
								id: "wamid.incoming",
							},
						],
					},
				},
			],
		},
	],
});
const signature = createHmac("sha256", "example").update(body).digest("hex");
const post = () =>
	handle(
		new Request("https://example.com/webhook", {
			method: "POST",
			headers: { "x-hub-signature-256": `sha256=${signature}` },
			body,
		}),
		engine.receive,
	);
for (const r of await Promise.all([post(), post()]))
	assert.equal(r.status, 200);
await engine.drain();
await engine.stop();
await backgroundTasks.drain();
assert.deepEqual(sent, ["Hola"]);
console.log("WhatsApp probe passed");
