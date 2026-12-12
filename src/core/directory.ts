import { createHash } from "node:crypto";
import { z } from "zod";
import type {
	ChannelAccount,
	ChatAddress,
	IncomingMessage,
	MessagingAdapter,
} from "../contracts/channel.ts";
import { DeliveryDenied, type MessagingPort } from "../contracts/messaging.ts";
import { readStore, writeLoadedStore } from "../memory/storage.ts";
import { currentOperationSignal } from "../operation-deadline.ts";
import { memoryPath } from "../runtime-paths.ts";
import type { AccessPolicy } from "./access.ts";

const directorySchema = z.object({
	channel: z.string().min(1),
	accountId: z.string().min(1),
	ownerId: z.string().min(1).max(512),
	entries: z.array(
		z.object({
			kind: z.enum(["direct", "group", "user"]),
			id: z.string().min(1).max(512),
		}),
	),
});
type Directory = z.infer<typeof directorySchema>;
type Entry = Directory["entries"][number];

// Local keys are stable and never expose external identifiers as filenames.
// Detect collisions before any read, authorization or write by the new principal.
function key(account: ChannelAccount, entry: Entry) {
	const hash = createHash("sha256")
		.update(
			JSON.stringify([
				account.channel,
				account.accountId,
				entry.kind,
				entry.id,
			]),
		)
		.digest();
	return hash.readUIntBE(0, 6) + 1;
}

export class ChannelDirectory {
	private readonly entries = new Map<number, Entry>();
	private readonly path = memoryPath("channel-directory.json");
	private writes = Promise.resolve();
	readonly access: AccessPolicy;
	constructor(private readonly account: ChannelAccount) {
		const { directChatId, groupId, ownerId } = account;
		this.access = {
			ownerId: key(account, { kind: "user", id: ownerId }),
			directChatId: key(account, { kind: "direct", id: directChatId }),
			groupId: groupId
				? key(account, { kind: "group", id: groupId })
				: undefined,
			isGroup: (id) => this.entries.get(id)?.kind === "group",
		};
	}
	private remember(entry: Entry) {
		const local = key(this.account, entry);
		const previous = this.entries.get(local);
		if (previous && (previous.kind !== entry.kind || previous.id !== entry.id))
			throw new Error("Channel directory collision");
		this.entries.set(local, entry);
		return local;
	}
	private snapshot(): Directory {
		const { channel, accountId, ownerId } = this.account;
		return { channel, accountId, ownerId, entries: [...this.entries.values()] };
	}
	async init() {
		const state = await readStore(this.path, directorySchema, () =>
			this.snapshot(),
		);
		const { channel, accountId, directChatId, ownerId, groupId } = this.account;
		if (
			state.channel !== channel ||
			state.accountId !== accountId ||
			state.ownerId !== ownerId
		)
			throw new Error("Memory belongs to a different channel account");
		for (const entry of state.entries) this.remember(entry);
		this.remember({ kind: "user", id: ownerId });
		this.remember({ kind: "direct", id: directChatId });
		if (groupId) this.remember({ kind: "group", id: groupId });
		await writeLoadedStore(this.path, this.snapshot(), directorySchema, true);
	}
	async user(id: string) {
		const entry = { kind: "user" as const, id };
		const local = key(this.account, entry);
		const work = this.writes.then(async () => {
			const exists = this.entries.has(local);
			this.remember(entry);
			if (!exists) {
				try {
					await writeLoadedStore(
						this.path,
						this.snapshot(),
						directorySchema,
						true,
					);
				} catch (error) {
					this.entries.delete(local);
					throw error;
				}
			}
		});
		this.writes = work.catch(() => {});
		await work;
		return local;
	}
	allowed(message: IncomingMessage) {
		const { chat, sender } = message;
		return chat.type === "group"
			? chat.id === this.account.groupId
			: chat.id === this.account.directChatId &&
					sender.id === this.account.ownerId;
	}
	target(id: number): ChatAddress {
		const entry = this.entries.get(id);
		if (
			!entry ||
			entry.kind === "user" ||
			(id !== this.access.directChatId && id !== this.access.groupId)
		)
			throw new DeliveryDenied();
		return { id: entry.id, type: entry.kind };
	}
}

export function connectDelivery(
	adapter: MessagingAdapter,
	directory: ChannelDirectory,
): MessagingPort {
	return {
		capabilities: adapter.capabilities,
		canSend: (id, purpose) => adapter.canSend(directory.target(id), purpose),
		send: (id, message, purpose) => {
			const signal = currentOperationSignal();
			signal?.throwIfAborted();
			return adapter.send(directory.target(id), message, purpose, signal);
		},
		activity:
			adapter.activity &&
			(async (id, action) => adapter.activity?.(directory.target(id), action)),
		react:
			adapter.react &&
			(async (id, message, emoji) =>
				adapter.react?.(directory.target(id), String(message), emoji)),
		downloadImage: adapter.downloadImage?.bind(adapter),
		rejected: adapter.rejected?.bind(adapter),
	};
}
