import { log } from "./logger.ts";

const LIVE_QUIET_MS = 5_000;
const BACKLOG_QUIET_MS = 1_800;
// Telegram reports event times in whole seconds. Check these as well as
// arrival times so a backlog after a restart cannot join unrelated turns.
const MAX_EVENT_GAP_MS = Math.ceil(LIVE_QUIET_MS / 1000) * 1000;
const MAX_WAIT_MS = 10_000;
const MAX_MESSAGES = 10;

export interface BurstKey<T = never> {
	key: string;
	timestamp: number;
	/** Recovered conversation, bounded by the queue capacity instead of live typing gaps. */
	backlog?: boolean;
	/** Dispatch immediately, joining the pending turn only if its parts are compatible. */
	finalPart?: (pending: readonly T[]) => boolean;
}

interface Job<T> {
	work: (messages: T[]) => Promise<void>;
	messages: T[];
	burst?: BurstKey<T>;
	startedAt: number;
	timer?: ReturnType<typeof setTimeout>;
}

/** Waiting turns do not occupy execution slots; each chat keeps its own FIFO. */
export class ChatUpdateQueue<T = never> {
	private readonly chats = new Map<string, Job<T>[]>();
	private readonly activeChats = new Set<string>();
	private readonly capacityWaiters = new Set<() => void>();
	private readonly drainWaiters = new Set<() => void>();
	private pending = 0;

	constructor(
		private readonly concurrency: number,
		private readonly maxPending = 100,
		private readonly onError: (error: unknown) => Promise<unknown> = async (
			error,
		) => {
			log.error("[updates]", error);
		},
	) {
		if (
			!Number.isInteger(concurrency) ||
			concurrency < 1 ||
			!Number.isInteger(maxPending) ||
			maxPending < 1
		)
			throw new Error("Update queue limits must be positive integers");
	}

	size(): number {
		return this.pending;
	}

	async enqueue(
		chat: string,
		work: (messages: T[]) => Promise<void>,
		entry?: { message: T; burst?: BurstKey<T> },
	): Promise<void> {
		while (this.pending >= this.maxPending) {
			await new Promise<void>((resolve) => this.capacityWaiters.add(resolve));
		}
		this.pending++;
		const queue = this.chats.get(chat) ?? [];
		const now = Date.now();
		const tail = queue.at(-1);
		const burst = entry?.burst;
		const limit = burst?.backlog ? this.maxPending : MAX_MESSAGES;
		// Only adjacent pending messages can share a turn. A different event
		// releases the previous turn immediately, including before commands.
		const collecting = tail?.timer;
		if (tail?.timer) {
			clearTimeout(tail.timer);
			tail.timer = undefined;
		}
		let job: Job<T>;
		if (
			burst &&
			collecting &&
			tail?.burst &&
			tail.burst.key === burst.key &&
			burst.backlog === tail.burst.backlog &&
			(burst.backlog ||
				Math.abs(burst.timestamp - tail.burst.timestamp) <= MAX_EVENT_GAP_MS) &&
			now - tail.startedAt < MAX_WAIT_MS &&
			tail.messages.length < limit &&
			(!burst.finalPart || burst.finalPart(tail.messages))
		) {
			job = tail;
		} else {
			job = { work, messages: [], startedAt: now };
			queue.push(job);
		}
		if (entry) job.messages.push(entry.message);
		job.burst = burst;
		if (
			burst &&
			!burst.finalPart &&
			job.messages.length < limit &&
			this.pending < this.maxPending
		) {
			job.timer = setTimeout(
				() => {
					job.timer = undefined;
					this.pump();
				},
				Math.min(
					burst.backlog ? BACKLOG_QUIET_MS : LIVE_QUIET_MS,
					MAX_WAIT_MS - (now - job.startedAt),
				),
			);
		}
		this.chats.set(chat, queue);
		this.pump();
	}

	async drain(): Promise<void> {
		for (const queue of this.chats.values()) {
			const tail = queue.at(-1);
			if (tail?.timer) {
				clearTimeout(tail.timer);
				tail.timer = undefined;
			}
		}
		this.pump();
		while (this.pending)
			await new Promise<void>((resolve) => this.drainWaiters.add(resolve));
	}

	private pump(): void {
		for (const [chat, queue] of this.chats) {
			if (this.activeChats.size >= this.concurrency) return;
			if (this.activeChats.has(chat)) continue;
			if (queue[0]?.timer) continue;
			const job = queue.shift();
			if (!job) {
				this.chats.delete(chat);
				continue;
			}
			const count = job.messages.length || 1;
			this.activeChats.add(chat);
			void Promise.resolve()
				.then(() => job.work(job.messages))
				.catch(this.onError)
				.catch((error) => log.error("[updates] Error handler failed:", error))
				.finally(() => {
					this.activeChats.delete(chat);
					this.pending -= count;
					// Rotate a busy chat behind other ready chats.
					this.chats.delete(chat);
					if (queue.length) this.chats.set(chat, queue);
					for (const resolve of this.capacityWaiters) resolve();
					this.capacityWaiters.clear();
					this.pump();
					if (!this.pending) {
						for (const resolve of this.drainWaiters) resolve();
						this.drainWaiters.clear();
					}
				});
		}
	}
}
