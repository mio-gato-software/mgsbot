import { expect, spyOn, test } from "bun:test";
import { HttpError } from "grammy";
import { downloadTelegramMedia } from "../src/adapters/telegram/media-handlers.ts";
import { log } from "../src/logger.ts";

test("a failed Telegram download keeps its code without the token in the URL", async () => {
	const token = "123456:synthetic-secret-token";
	const fetching = spyOn(globalThis, "fetch").mockImplementation((async (
		url: string,
	) => {
		throw Object.assign(new TypeError("Connection closed"), {
			path: url,
			code: "ECONNRESET",
		});
	}) as unknown as typeof fetch);
	const warn = spyOn(log, "warn").mockImplementation(() => {});
	const error = spyOn(log, "error").mockImplementation(() => {});
	try {
		const failure = await downloadTelegramMedia(
			async () => ({
				file_id: "file",
				file_unique_id: "unique",
				file_path: "photos/file.jpg",
			}),
			token,
			"image",
		).catch((caught: unknown) => caught);
		expect(fetching.mock.calls[0]?.[0]).toContain(token);
		expect(failure).toBeInstanceOf(HttpError);
		expect(Bun.inspect(failure, { depth: 10 })).not.toContain(token);
		expect(error.mock.calls.flat()).toContain("HttpError / ECONNRESET");
	} finally {
		fetching.mockRestore();
		warn.mockRestore();
		error.mockRestore();
	}
});
