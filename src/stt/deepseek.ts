import { deepSeekKey } from "../ai/deepseek-client.ts";
import { operationFetch, requestSignal } from "../operation-deadline.ts";
import type { SttProvider } from "./types.ts";

const maxBytes = 8 * 1024 * 1024;
const audioTypes = new Set([
	"audio/ogg",
	"application/ogg",
	"audio/opus",
	"audio/wav",
	"audio/wave",
	"audio/x-wav",
	"audio/vnd.wave",
]);

export class DeepSeekSttProvider implements SttProvider {
	readonly name = "deepseek";
	accepts(mimeType: string, size: number) {
		const type = mimeType.split(";")[0]?.trim().toLowerCase();
		return (
			size <= maxBytes &&
			(!type || type === "application/octet-stream" || audioTypes.has(type))
		);
	}
	async transcribe(filePath: string): Promise<string> {
		const file = Bun.file(filePath);
		if (file.size > maxBytes) throw new Error("DeepSeek audio exceeds 8 MiB");
		const body = new FormData();
		body.append("file", file, "audio");
		const response = await operationFetch(
			"https://api.deepseek.com/v1/tools/asr",
			{
				method: "POST",
				headers: { Authorization: `Bearer ${deepSeekKey()}` },
				body,
				signal: requestSignal(),
			},
		);
		if (!response.ok) {
			await response.body?.cancel();
			throw new Error(
				`DeepSeek transcription failed (HTTP ${response.status})`,
			);
		}
		const data = (await response.json()) as { text?: unknown };
		if (typeof data.text !== "string" || !data.text.trim())
			throw new Error("Missing DeepSeek transcript");
		return data.text.trim();
	}
}
