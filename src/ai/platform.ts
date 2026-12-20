import {
	AI_PLATFORMS,
	CHAT_PROVIDERS,
	type ChatProviderName,
	DEEPSEEK_FLASH,
	DEFAULT_OPENAI_CHAT_MODEL,
	DEFAULT_OPENAI_IMAGE_MODEL,
	IMAGE_PROVIDERS,
	resolveChatModel,
} from "./catalog.ts";

export {
	AI_PLATFORMS,
	DEEPSEEK_FLASH,
	DEFAULT_GEMINI_CHAT_MODEL,
	DEFAULT_OPENAI_CHAT_MODEL,
	DEFAULT_OPENAI_IMAGE_MODEL,
} from "./catalog.ts";

type EnvMap = NodeJS.ProcessEnv;
export type AiPlatform = ChatProviderName;
export const EMBEDDING_PLATFORMS = ["openai", "gemini"] as const;
const imagePlatforms = IMAGE_PROVIDERS.map((provider) => provider.name);
export const VIDEO_PLATFORMS = ["openai", "gemini"] as const;
export const DEFAULT_OPENAI_VIDEO_MODEL = "gpt-6.3-astra";
export const DEFAULT_GEMINI_VIDEO_MODEL = "gemini-3.6-flash";
export const DOCUMENT_PLATFORMS = [
	"openai",
	"gemini",
	"deepseek",
	"fal",
	"openrouter",
	"anthropic",
] as const;
export type SupportProviderName = AiPlatform;
export type BackgroundProviderName = AiPlatform;
export type ClassifierProviderName =
	| AiPlatform
	| "typesafe"
	| "openai-decisions";

export const DEFAULT_GEMINI_BACKGROUND_MODEL = "gemini-3.6-flash";
export const DEFAULT_GEMINI_CLASSIFIER_MODEL = "gemini-3.5-flash-lite";
export const DEFAULT_GEMINI_VISION_MODEL = "gemini-3.6-flash";
export const DEFAULT_GEMINI_DOCUMENT_MODEL = "gemini-3.6-flash";
export const DEFAULT_GEMINI_STT_MODEL = "gemini-3.6-flash";
export const DEFAULT_GEMINI_IMAGE_MODEL = "gemini-3-pro-image";
export const DEFAULT_GEMINI_IMAGE_SIZE = "1K";
export const DEFAULT_GEMINI_EMBEDDING_MODEL = "gemini-embedding-2";
export const DEFAULT_GEMINI_EMBEDDING_DIM = 768;

export const DEFAULT_OPENAI_BACKGROUND_MODEL = "gpt-6-luna";
export const DEFAULT_OPENAI_CLASSIFIER_MODEL = "gpt-6-luna";
export const DEFAULT_OPENAI_DECISIONS_MODEL = "gpt-6-luna";
export const DEFAULT_OPENAI_VISION_MODEL = "gpt-6.1-terra";
export const DEFAULT_OPENAI_DOCUMENT_MODEL = DEFAULT_OPENAI_CHAT_MODEL;
export const DEFAULT_OPENAI_STT_MODEL = "gpt-transcribe";
export const DEFAULT_OPENAI_TTS_MODEL = "gpt-audio-1.5";
export const DEFAULT_OPENAI_TTS_VOICE = "coral";

export const DEFAULT_OPENAI_IMAGE_SIZE = "1024x1024";
export const DEFAULT_OPENAI_IMAGE_QUALITY = "high";
export const DEFAULT_OPENAI_EMBEDDING_MODEL = "text-embedding-3-large";
export const DEFAULT_OPENAI_EMBEDDING_DIM = 768;
export const DEFAULT_OPENAI_REASONING_EFFORT = "low";
export const DEFAULT_OPENAI_CLASSIFIER_REASONING_EFFORT = "none";
export const OPENAI_MIN_OUTPUT_TOKENS = 16;
export const OPENAI_CLASSIFIER_REASONING_OUTPUT_HEADROOM = 64;

export const OPENAI_IMAGE_SIZES = [
	"1024x1024",
	"1024x1536",
	"1536x1024",
	"auto",
] as const;
export const OPENAI_IMAGE_QUALITIES = [
	"low",
	"medium",
	"high",
	"auto",
] as const;

export const OPENAI_REASONING_EFFORTS = [
	"none",
	"low",
	"medium",
	"high",
	"xhigh",
	"max",
] as const;

export type OpenAIReasoningEffort = (typeof OPENAI_REASONING_EFFORTS)[number];

function envString(env: EnvMap, name: string): string | undefined {
	const value = env[name]?.trim();
	return value ? value : undefined;
}

export function hasGoogleApiKey(env: EnvMap = process.env): boolean {
	return !!envString(env, "GOOGLE_API_KEY");
}

export function hasOpenAiApiKey(env: EnvMap = process.env): boolean {
	return !!envString(env, "OPENAI_API_KEY");
}

export function hasAnyAiKey(env: EnvMap = process.env): boolean {
	return CHAT_PROVIDERS.some(
		({ requiredEnv }) => !!envString(env, requiredEnv[0]),
	);
}

function selectedPlatform<T extends AiPlatform>(
	env: EnvMap,
	name: string,
	providers: readonly T[],
) {
	const explicit = envString(env, name)?.toLowerCase();
	return providers.find((provider) => provider === explicit);
}

export function resolveAiPlatform(env: EnvMap = process.env): AiPlatform {
	return (
		selectedPlatform(env, "AI_PLATFORM", AI_PLATFORMS) ??
		AI_PLATFORMS.find((provider) => supportProviderHasKey(provider, env)) ??
		CHAT_PROVIDERS.find(({ requiredEnv }) => envString(env, requiredEnv[0]))
			?.name ??
		CHAT_PROVIDERS[0].name
	);
}

// Restrict defaults to platforms that implement the requested capability.
// Explicit feature settings are validated separately and never silently replaced.
function defaultPlatformFor<T extends AiPlatform>(
	env: EnvMap,
	providers: readonly T[],
) {
	const platform = resolveAiPlatform(env);
	return (
		providers.find((provider) => provider === platform) ??
		providers.find((provider) => supportProviderHasKey(provider, env))
	);
}

function resolveSupportProvider(
	env: EnvMap,
	name: string,
	fallback: SupportProviderName,
): SupportProviderName {
	return selectedPlatform(env, name, AI_PLATFORMS) ?? fallback;
}

export function useChatVision(
	provider: { name: string; model: string },
	env: EnvMap = process.env,
) {
	const selected = resolveVisionProvider(env);
	const name =
		provider.name === "openrouter/fal" ? "openrouter" : provider.name;
	if (
		name !== selected &&
		(hasAnyAiKey(env) || envString(env, "VISION_PROVIDER"))
	)
		return false;
	const override =
		envString(env, "VISION_MODEL") ??
		envString(env, `${selected.toUpperCase()}_VISION_MODEL`);
	return !override || resolveVisionModel(env) === provider.model;
}

export function resolveDefaultChatProviderName(
	env: EnvMap = process.env,
): AiPlatform {
	return resolveAiPlatform(env);
}

export function resolveDefaultImageProviderName(env: EnvMap = process.env) {
	return defaultPlatformFor(env, imagePlatforms) ?? null;
}

export function resolveEmbeddingProvider(env: EnvMap = process.env) {
	return (
		selectedPlatform(env, "EMBEDDING_PROVIDER", EMBEDDING_PLATFORMS) ??
		defaultPlatformFor(env, EMBEDDING_PLATFORMS) ??
		"none"
	);
}

export function resolveVisionProvider(
	env: EnvMap = process.env,
): SupportProviderName {
	return resolveSupportProvider(env, "VISION_PROVIDER", resolveAiPlatform(env));
}

export function resolveVideoProvider(env: EnvMap = process.env) {
	return (
		selectedPlatform(env, "VIDEO_PROVIDER", VIDEO_PLATFORMS) ??
		defaultPlatformFor(env, VIDEO_PLATFORMS) ??
		"none"
	);
}

export function resolveVideoModel(env: EnvMap = process.env): string {
	const provider = resolveVideoProvider(env);
	if (provider === "none") return "none";
	return (
		envString(env, "VIDEO_MODEL") ??
		(provider === "openai"
			? DEFAULT_OPENAI_VIDEO_MODEL
			: DEFAULT_GEMINI_VIDEO_MODEL)
	);
}

export function resolveVideoMaxSeconds(env: EnvMap = process.env) {
	return Number(envString(env, "VIDEO_MAX_DURATION_SECONDS") ?? 120);
}

export function resolveDocumentProvider(env: EnvMap = process.env) {
	return (
		selectedPlatform(env, "DOCUMENT_PROVIDER", DOCUMENT_PLATFORMS) ??
		defaultPlatformFor(env, DOCUMENT_PLATFORMS) ??
		"none"
	);
}
export function resolveBackgroundProvider(
	env: EnvMap = process.env,
): BackgroundProviderName {
	return resolveSupportProvider(
		env,
		"BACKGROUND_PROVIDER",
		resolveAiPlatform(env),
	);
}

export function resolveVisionModel(env: EnvMap = process.env) {
	const provider = resolveVisionProvider(env);
	const override = envString(env, "VISION_MODEL");
	if (provider !== "deepseek" && override) return override;
	switch (provider) {
		case "openai":
			return resolveOpenAIVisionModel(env);
		case "gemini":
			return resolveGeminiVisionModel(env);
		case "deepseek":
			return DEEPSEEK_FLASH;
		default:
			return resolveChatModel(provider, env);
	}
}

export function resolveDocumentModel(env: EnvMap = process.env): string {
	const provider = resolveDocumentProvider(env);
	if (provider === "none") return "none";
	if (provider === "deepseek") return DEEPSEEK_FLASH;
	const override = envString(env, "DOCUMENT_MODEL");
	if (override) return override;
	if (provider === "openai") return resolveOpenAIDocumentModel(env);
	if (provider === "gemini") return resolveGeminiDocumentModel(env);
	return resolveChatModel(provider, env);
}

export function resolveClassifierProvider(
	env: EnvMap = process.env,
): ClassifierProviderName {
	const explicit = envString(env, "CLASSIFIER_PROVIDER")?.toLowerCase();
	if (!explicit && resolveAiPlatform(env) === "deepseek") return "deepseek";
	if ((!explicit || explicit === "openai-decisions") && hasOpenAiApiKey(env))
		return "openai-decisions";
	if (explicit === "typesafe" && supportProviderHasKey("typesafe", env))
		return "typesafe";
	return resolveLegacyClassifierProvider(env);
}

export function resolveLegacyClassifierProvider(
	env: EnvMap = process.env,
): SupportProviderName {
	return resolveSupportProvider(
		env,
		"CLASSIFIER_PROVIDER",
		resolveAiPlatform(env),
	);
}

export function resolveYouTubeProvider(
	env: EnvMap = process.env,
): SupportProviderName {
	return (
		selectedPlatform(env, "YOUTUBE_PROVIDER", ["gemini", "openai"]) ?? "gemini"
	);
}

export function resolveEmbeddingModel(env: EnvMap = process.env): string {
	if (resolveEmbeddingProvider(env) === "none") return "none";
	const explicit = envString(env, "EMBEDDING_MODEL");
	if (explicit) return explicit;
	return resolveEmbeddingProvider(env) === "openai"
		? DEFAULT_OPENAI_EMBEDDING_MODEL
		: DEFAULT_GEMINI_EMBEDDING_MODEL;
}

export function resolveEmbeddingDim(env: EnvMap = process.env): number {
	if (resolveEmbeddingProvider(env) === "none") return 0;
	const raw = envString(env, "EMBEDDING_DIM");
	if (raw) {
		const parsed = Number.parseInt(raw, 10);
		if (Number.isFinite(parsed) && parsed > 0) return parsed;
	}
	return resolveEmbeddingProvider(env) === "openai"
		? DEFAULT_OPENAI_EMBEDDING_DIM
		: DEFAULT_GEMINI_EMBEDDING_DIM;
}

export function resolveBackgroundModel(env: EnvMap = process.env): string {
	if (resolveBackgroundProvider(env) === "deepseek") return DEEPSEEK_FLASH;
	const explicit = envString(env, "BACKGROUND_MODEL");
	if (explicit) return explicit;
	if (resolveBackgroundProvider(env) === "fal") return "openai/gpt-6-luna";
	const provider = resolveBackgroundProvider(env);
	if (provider === "gemini") return DEFAULT_GEMINI_BACKGROUND_MODEL;
	if (provider === "openai") return DEFAULT_OPENAI_BACKGROUND_MODEL;
	return resolveChatModel(provider, env);
}

export function resolveClassifierModel(env: EnvMap = process.env): string {
	const provider = resolveClassifierProvider(env);
	if (provider === "openai-decisions") return DEFAULT_OPENAI_DECISIONS_MODEL;
	if (provider === "typesafe") return resolveTypeSafeClassifierModel(env);
	return resolveLegacyClassifierModel(env);
}

export function resolveTypeSafeClassifierModel(
	env: EnvMap = process.env,
): string {
	return envString(env, "TYPESAFE_MODEL") ?? "jev-1.13.0";
}

export function resolveLegacyClassifierModel(
	env: EnvMap = process.env,
): string {
	if (resolveLegacyClassifierProvider(env) === "deepseek")
		return DEEPSEEK_FLASH;
	const explicit = envString(env, "CLASSIFIER_MODEL");
	if (explicit) return explicit;
	const provider = resolveLegacyClassifierProvider(env);
	if (provider === "fal") return "openai/gpt-6-luna";
	if (provider === "gemini") return DEFAULT_GEMINI_CLASSIFIER_MODEL;
	if (provider === "openai") return DEFAULT_OPENAI_CLASSIFIER_MODEL;
	return resolveChatModel(provider, env);
}

export function resolveGeminiVisionModel(env: EnvMap = process.env): string {
	return (
		envString(env, "GEMINI_VISION_MODEL") ??
		envString(env, "GEMINI_MODEL") ??
		DEFAULT_GEMINI_VISION_MODEL
	);
}

export function resolveGeminiDocumentModel(env: EnvMap = process.env): string {
	return (
		envString(env, "GEMINI_DOCUMENT_MODEL") ??
		envString(env, "GEMINI_MODEL") ??
		DEFAULT_GEMINI_DOCUMENT_MODEL
	);
}

export function resolveGeminiSttModel(env: EnvMap = process.env): string {
	return (
		envString(env, "GEMINI_STT_MODEL") ??
		envString(env, "GEMINI_MODEL") ??
		DEFAULT_GEMINI_STT_MODEL
	);
}

export function resolveGeminiImageModel(env: EnvMap = process.env): string {
	return envString(env, "GEMINI_IMAGE_MODEL") ?? DEFAULT_GEMINI_IMAGE_MODEL;
}

export function resolveGeminiImageSize(env: EnvMap = process.env): string {
	return envString(env, "GEMINI_IMAGE_SIZE") ?? DEFAULT_GEMINI_IMAGE_SIZE;
}

export function resolveOpenAIChatModel(env: EnvMap = process.env): string {
	return envString(env, "OPENAI_MODEL") ?? DEFAULT_OPENAI_CHAT_MODEL;
}

export function resolveOpenAIVisionModel(env: EnvMap = process.env): string {
	return (
		envString(env, "OPENAI_VISION_MODEL") ??
		envString(env, "OPENAI_MODEL") ??
		DEFAULT_OPENAI_VISION_MODEL
	);
}

export function resolveOpenAIDocumentModel(env: EnvMap = process.env): string {
	return (
		envString(env, "OPENAI_DOCUMENT_MODEL") ??
		envString(env, "OPENAI_MODEL") ??
		DEFAULT_OPENAI_DOCUMENT_MODEL
	);
}

export function resolveOpenAISttModel(env: EnvMap = process.env): string {
	return envString(env, "OPENAI_STT_MODEL") ?? DEFAULT_OPENAI_STT_MODEL;
}

export function resolveOpenAITtsModel(env: EnvMap = process.env): string {
	return envString(env, "OPENAI_TTS_MODEL") ?? DEFAULT_OPENAI_TTS_MODEL;
}

export function resolveOpenAITtsVoice(env: EnvMap = process.env): string {
	return envString(env, "OPENAI_TTS_VOICE") ?? DEFAULT_OPENAI_TTS_VOICE;
}

export function resolveOpenAIImageModel(env: EnvMap = process.env): string {
	return envString(env, "OPENAI_IMAGE_MODEL") ?? DEFAULT_OPENAI_IMAGE_MODEL;
}

export function resolveOpenAIImageSize(env: EnvMap = process.env): string {
	const value = envString(env, "OPENAI_IMAGE_SIZE");
	if (
		value &&
		OPENAI_IMAGE_SIZES.includes(value as (typeof OPENAI_IMAGE_SIZES)[number])
	) {
		return value;
	}
	return DEFAULT_OPENAI_IMAGE_SIZE;
}

export function resolveOpenAIImageQuality(env: EnvMap = process.env): string {
	const value = envString(env, "OPENAI_IMAGE_QUALITY");
	if (
		value &&
		OPENAI_IMAGE_QUALITIES.includes(
			value as (typeof OPENAI_IMAGE_QUALITIES)[number],
		)
	) {
		return value;
	}
	return DEFAULT_OPENAI_IMAGE_QUALITY;
}

export function openAIModelSupportsReasoning(model: string): boolean {
	const id = model.trim().toLowerCase();
	return !(
		id.startsWith("gpt-4") ||
		id.startsWith("gpt-3") ||
		id.startsWith("chatgpt")
	);
}

export function openaiClassifierMaxOutputTokens(
	requested: number,
	effort: OpenAIReasoningEffort = resolveOpenAIClassifierReasoningEffort(),
): number {
	const outputFloor = Math.max(requested, OPENAI_MIN_OUTPUT_TOKENS);
	if (effort === "none") return outputFloor;
	return outputFloor + OPENAI_CLASSIFIER_REASONING_OUTPUT_HEADROOM;
}

export function resolveOpenAIReasoningEffort(
	env: EnvMap = process.env,
): OpenAIReasoningEffort {
	return normalizeReasoningEffort(
		envString(env, "OPENAI_REASONING_EFFORT"),
		DEFAULT_OPENAI_REASONING_EFFORT,
	);
}

export function resolveOpenAIBackgroundReasoningEffort(
	env: EnvMap = process.env,
): OpenAIReasoningEffort {
	return normalizeReasoningEffort(
		envString(env, "OPENAI_BACKGROUND_REASONING_EFFORT"),
		resolveOpenAIReasoningEffort(env),
	);
}

export function resolveOpenAIClassifierReasoningEffort(
	env: EnvMap = process.env,
): OpenAIReasoningEffort {
	return normalizeReasoningEffort(
		envString(env, "OPENAI_CLASSIFIER_REASONING_EFFORT"),
		DEFAULT_OPENAI_CLASSIFIER_REASONING_EFFORT,
	);
}

function normalizeReasoningEffort(
	value: string | undefined,
	fallback: OpenAIReasoningEffort,
): OpenAIReasoningEffort {
	const normalized = value?.toLowerCase();
	return OPENAI_REASONING_EFFORTS.includes(normalized as OpenAIReasoningEffort)
		? (normalized as OpenAIReasoningEffort)
		: fallback;
}

export function openRouterTransport(env: EnvMap) {
	const explicit = envString(env, "OPENROUTER_TRANSPORT")?.toLowerCase();
	if (explicit === "fal" || explicit === "direct") return explicit;
	return !envString(env, "OPENROUTER_API_KEY") && envString(env, "FAL_API_KEY")
		? "fal"
		: "direct";
}

export function requiredProviderSettings(
	provider: ClassifierProviderName,
	env: EnvMap = process.env,
): readonly string[] {
	if (provider === "openai-decisions") return ["OPENAI_API_KEY"];
	if (provider === "typesafe") return ["TYPESAFE_API_KEY"];
	const name =
		provider === "openrouter" && openRouterTransport(env) === "fal"
			? "fal"
			: provider;
	const option = CHAT_PROVIDERS.find((p) => p.name === name);
	if (!option) throw new Error(`Unknown provider: ${name}`);
	return option.requiredEnv;
}

export function supportProviderHasKey(
	provider: ClassifierProviderName,
	env: EnvMap = process.env,
): boolean {
	return requiredProviderSettings(provider, env).every(
		(key) => !!envString(env, key),
	);
}
