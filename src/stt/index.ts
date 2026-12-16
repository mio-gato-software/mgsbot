import { log } from "../logger.ts";
import { throwIfOperationCancelled } from "../operation-deadline.ts";
import {
	resolveSttProviderOrder,
	type SttProviderName,
} from "../provider-options.ts";
import { withRateLimitRetry } from "../utils.ts";
import { DeepSeekSttProvider } from "./deepseek.ts";
import { FalSttProvider } from "./fal.ts";
import { GeminiSttProvider } from "./gemini.ts";
import { LemonFoxSttProvider } from "./lemonfox.ts";
import { OpenAISttProvider } from "./openai.ts";
import type { SttProvider } from "./types.ts";

export type { SttProvider } from "./types.ts";

const providers = {
	deepseek: DeepSeekSttProvider,
	fal: FalSttProvider,
	gemini: GeminiSttProvider,
	lemonfox: LemonFoxSttProvider,
	openai: OpenAISttProvider,
} satisfies Record<SttProviderName, new () => SttProvider>;
const cache = new Map<SttProviderName, SttProvider>();

function createSttProvider(audio?: {
	mimeType: string;
	size: number;
}): SttProvider | null {
	// Choose before uploading. An explicit setting restricts the list to one
	// provider and a failed call never forwards the recording to another one.
	for (const name of resolveSttProviderOrder()) {
		let provider = cache.get(name);
		if (!provider) {
			try {
				provider = new providers[name]();
				cache.set(name, provider);
			} catch (error) {
				log.warn(`[stt] Could not initialize ${name}:`, error);
				continue;
			}
		}
		if (
			audio &&
			provider.accepts &&
			!provider.accepts(audio.mimeType, audio.size)
		)
			continue;
		return provider;
	}
	return null;
}

export function isSttAvailable(): boolean {
	return createSttProvider() !== null;
}

export function getSttProviderName(): string | null {
	return createSttProvider()?.name ?? null;
}

export async function transcribeAudio(
	filePath: string,
	mimeType: string,
): Promise<string> {
	const provider = createSttProvider({
		mimeType,
		size: Bun.file(filePath).size,
	});
	if (!provider) {
		log.error("[stt] No compatible STT provider available");
		return "[transcription failed]";
	}
	try {
		const transcribe = () => provider.transcribe(filePath, mimeType);
		return await (provider.name === "gemini"
			? transcribe()
			: withRateLimitRetry(transcribe));
	} catch (error) {
		throwIfOperationCancelled(error);
		log.error(`[stt:${provider.name}] Error:`, error);
		return "[transcription failed]";
	}
}
