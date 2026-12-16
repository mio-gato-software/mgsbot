import { createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import type {
	ChannelRuntime,
	IncomingMessage,
	MessagingAdapter,
} from "../../contracts/channel.ts";
import { DeliveryDenied, textOnly } from "../../contracts/messaging.ts";
import { createMgsCore } from "../../core/engine.ts";
import { log } from "../../logger.ts";
import { requestSignal } from "../../operation-deadline.ts";

const configSchema = z.object({
	WHATSAPP_PHONE_NUMBER_ID: z.string().regex(/^\d+$/),
	WHATSAPP_OWNER_USER_ID: z.string().min(1).max(512),
	WHATSAPP_APP_SECRET: z.string().min(1),
	WHATSAPP_ACCESS_TOKEN: z.string().min(1),
	WHATSAPP_VERIFY_TOKEN: z.string().min(1),
	WHATSAPP_PORT: z.coerce.number().int().min(1).max(65535).default(8787),
});
type Config = z.infer<typeof configSchema>;

const textMessage = z.object({
	id: z.string().min(1).max(512),
	from: z.string().optional(),
	from_user_id: z.string().optional(),
	group_id: z.never().optional(),
	timestamp: z.string().regex(/^\d{1,12}$/),
	type: z.literal("text"),
	text: z.object({ body: z.string().min(1).max(64000) }),
	context: z
		.object({
			forwarded: z.boolean().optional(),
			frequently_forwarded: z.boolean().optional(),
			group_id: z.never().optional(),
		})
		.optional(),
});
const notification = z.object({
	object: z.literal("whatsapp_business_account"),
	entry: z.array(
		z.object({
			changes: z.array(z.object({ field: z.string(), value: z.unknown() })),
		}),
	),
});
const batch = z.object({
	messaging_product: z.literal("whatsapp"),
	metadata: z.object({ phone_number_id: z.string() }),
	group_id: z.never().optional(),
	messages: z.array(z.unknown()),
});
const receipt = z.object({
	messages: z.array(z.object({ id: z.string().min(1).max(512) })).nonempty(),
});
const windowMs = 24 * 60 * 60 * 1000;

function equal(a: string, b: string) {
	const actual = Buffer.from(a),
		expected = Buffer.from(b);
	return actual.length === expected.length && timingSafeEqual(actual, expected);
}

export function whatsappClient(
	config: Config,
	transport: typeof fetch = fetch,
	clock = Date.now,
) {
	const { WHATSAPP_OWNER_USER_ID: owner, WHATSAPP_PHONE_NUMBER_ID: account } =
		config;
	const byPhone = /^\d+$/.test(owner);
	let until = 0;
	const adapter: MessagingAdapter = {
		channel: "whatsapp",
		accountId: account,
		ownerId: owner,
		directChatId: owner,
		capabilities: {
			...textOnly,
			maxTextLength: 4000,
			scheduled: false,
			proactive: false,
		},
		onIncoming(message) {
			// Use event time, including after crash recovery. Replaying an old webhook
			// must never open a fresh service window.
			until = Math.max(until, Math.min(message.timestamp, clock()) + windowMs);
		},
		canSend: (target, purpose) =>
			target.type === "direct" &&
			target.id === owner &&
			purpose === "reply" &&
			clock() < until,
		async send(target, message, purpose, signal) {
			if (message.kind !== "text" || !adapter.canSend(target, purpose))
				throw new DeliveryDenied();
			const response = await transport(
				`https://graph.facebook.com/v27.0/${account}/messages`,
				{
					method: "POST",
					redirect: "error",
					signal: signal
						? AbortSignal.any([signal, AbortSignal.timeout(30000)])
						: requestSignal(),
					headers: {
						"Content-Type": "application/json",
						Authorization: `Bearer ${config.WHATSAPP_ACCESS_TOKEN}`,
					},
					body: JSON.stringify({
						messaging_product: "whatsapp",
						recipient_type: "individual",
						...(byPhone ? { to: owner } : { recipient: owner }),
						type: "text",
						text: { preview_url: false, body: message.text },
					}),
				},
			);
			if (!response.ok) {
				await response.body?.cancel();
				throw new Error(`WhatsApp send failed (HTTP ${response.status})`);
			}
			const result = receipt.safeParse(await response.json());
			if (!result.success || !result.data.messages[0])
				throw new Error("Missing WhatsApp acceptance receipt");
			return { messageId: result.data.messages[0].id };
		},
	};
	async function handle(
		request: Request,
		receive: (m: IncomingMessage) => Promise<boolean>,
	) {
		const { pathname, searchParams: params } = new URL(request.url);
		if (pathname !== "/webhook") return new Response(null, { status: 404 });
		if (request.method === "GET") {
			const challenge = params.get("hub.challenge");
			return challenge &&
				params.get("hub.mode") === "subscribe" &&
				equal(
					params.get("hub.verify_token") ?? "",
					config.WHATSAPP_VERIFY_TOKEN,
				)
				? new Response(challenge, { headers: { "Content-Type": "text/plain" } })
				: new Response(null, { status: 403 });
		}
		if (request.method !== "POST") return new Response(null, { status: 405 });
		const raw = await request.bytes();
		const digest = createHmac("sha256", config.WHATSAPP_APP_SECRET)
			.update(raw)
			.digest("hex");
		if (
			!equal(
				request.headers.get("x-hub-signature-256") ?? "",
				`sha256=${digest}`,
			)
		)
			return new Response(null, { status: 403 });
		let payload: unknown;
		try {
			payload = JSON.parse(new TextDecoder().decode(raw));
		} catch {
			return new Response(null, { status: 400 });
		}
		const event = notification.safeParse(payload);
		if (!event.success) return new Response(null, { status: 400 });
		for (const entry of event.data.entry)
			for (const change of entry.changes) {
				if (change.field !== "messages") continue;
				const value = batch.safeParse(change.value);
				if (!value.success || value.data.metadata.phone_number_id !== account)
					continue;
				for (const candidate of value.data.messages) {
					const parsed = textMessage.safeParse(candidate);
					if (!parsed.success) continue;
					const m = parsed.data;
					const timestamp = Number(m.timestamp) * 1000;
					if (
						(byPhone ? m.from : m.from_user_id) !== owner ||
						!m.text.body.trim() ||
						timestamp > clock() + 60000 ||
						timestamp + windowMs <= clock()
					)
						continue;
					await receive({
						id: m.id,
						timestamp,
						chat: { type: "direct", id: owner },
						sender: { id: owner, displayName: "Owner" },
						text: m.text.body,
						source:
							m.context?.forwarded || m.context?.frequently_forwarded
								? "forwarded"
								: "authored",
					});
				}
			}
		return new Response(null, { status: 200 });
	}
	return { adapter, handle };
}

export function whatsappRuntime(): ChannelRuntime {
	const config = configSchema.safeParse(process.env);
	if (!config.success)
		throw new Error(
			"Invalid WhatsApp settings: " +
				config.error.issues.map((issue) => issue.path[0]).join(", "),
		);
	const { adapter, handle } = whatsappClient(config.data);
	const engine = createMgsCore(adapter);
	return {
		delivery: engine.delivery,
		async start(health, onReady) {
			await engine.start(health);
			const server = Bun.serve({
				hostname: "127.0.0.1",
				port: config.data.WHATSAPP_PORT,
				maxRequestBodySize: 1024 * 1024,
				fetch: (request) => handle(request, engine.receive),
				error() {
					log.error("[whatsapp] Webhook admission failed");
					return new Response(null, { status: 503 });
				},
			});
			log.info(
				`[whatsapp] Listening on loopback port ${server.port} at /webhook`,
			);
			onReady?.();
			return {
				size: engine.size,
				task: () => undefined,
				async stop() {
					await server.stop(true);
					await engine.stop();
				},
			};
		},
	};
}
