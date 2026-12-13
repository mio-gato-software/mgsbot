import { expect, test } from "bun:test";
import { ChatUpdateQueue } from "../src/chat-update-queue.ts";

function deferred() {
	let resolve!: () => void;
	const promise = new Promise<void>((done) => {
		resolve = done;
	});
	return { promise, resolve };
}

test("queue backpressure bounds accepted updates and drain includes newly admitted work", async () => {
	const queue = new ChatUpdateQueue(1, 1);
	const first = deferred();
	const second = deferred();
	const startedSecond = deferred();
	await queue.enqueue("first", () => first.promise);
	let admitted = false;
	const admission = queue
		.enqueue("second", async () => {
			startedSecond.resolve();
			await second.promise;
		})
		.then(() => {
			admitted = true;
		});
	await Promise.resolve();
	expect(admitted).toBe(false);
	expect(queue.size()).toBe(1);
	let drained = false;
	const draining = queue.drain().then(() => {
		drained = true;
	});
	first.resolve();
	await admission;
	await startedSecond.promise;
	expect(queue.size()).toBe(1);
	expect(drained).toBe(false);
	second.resolve();
	await draining;
	expect(queue.size()).toBe(0);
});

test("a failed update releases the chat and execution slot for queued work", async () => {
	const errors: unknown[] = [];
	const queue = new ChatUpdateQueue(1, 10, async (error) => {
		errors.push(error);
	});
	const events: string[] = [];
	await queue.enqueue("chat", async () => {
		events.push("failed");
		throw new Error("provider failed");
	});
	await queue.enqueue("chat", async () => {
		events.push("next");
	});
	await queue.drain();
	expect(events).toEqual(["failed", "next"]);
	expect(errors).toHaveLength(1);
});

test("bursts keep FIFO boundaries and charge capacity per message", async () => {
	const queue = new ChatUpdateQueue<number>(1);
	const batches: number[][] = [];
	const work = async (batch: number[]) => {
		batches.push(batch);
	};
	const enqueue = (message: number, key = "a", timestamp = 1000) =>
		queue.enqueue("room", work, { message, burst: { key, timestamp } });
	for (let i = 0; i < 12; ++i) await enqueue(i);
	await enqueue(12, "b");
	await enqueue(13, "b", 10_000);
	await queue.enqueue("room", work, { message: 14 });
	await enqueue(15);
	await queue.drain();
	expect(batches).toEqual([
		[0, 1, 2, 3, 4, 5, 6, 7, 8, 9],
		[10, 11],
		[12],
		[13],
		[14],
		[15],
	]);
	expect(queue.size()).toBe(0);
});

test("a collecting chat leaves execution slots free and replies after a quiet interval", async () => {
	const queue = new ChatUpdateQueue<number>(1);
	const order: number[][] = [];
	const done = deferred();
	const work = async (batch: number[]) => {
		order.push(batch);
		done.resolve();
	};
	for (const message of [1, 2])
		await queue.enqueue("collecting", work, {
			message,
			burst: { key: "a", timestamp: 1000 },
		});
	expect(queue.size()).toBe(2);
	await queue.enqueue("other", async () => {
		order.push([3]);
	});
	await done.promise;
	await queue.drain();
	expect(order).toEqual([[3], [1, 2]]);
});
