import { HttpError } from "grammy";

/**
 * Failed requests carry their URL, and Telegram URLs contain the bot token.
 * Keep only the error name and code so nothing downstream can print it.
 */
export function telegramNetworkError(
	message: string,
	cause: unknown,
): HttpError {
	const safe = new Error("Telegram connection failed");
	if (cause instanceof Error) safe.name = cause.name;
	const code =
		cause instanceof Error && "code" in cause && typeof cause.code === "string"
			? { code: cause.code }
			: {};
	return Object.assign(new HttpError(message, Object.assign(safe, code)), code);
}
