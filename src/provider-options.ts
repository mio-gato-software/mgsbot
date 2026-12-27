import { z } from "zod";
import {
	CHAT_PROVIDERS,
	type ChatProviderName,
	IMAGE_PROVIDERS,
	type ProviderOption,
	resolveChatModel,
} from "./ai/catalog.ts";
import {
	AI_PLATFORMS,
	DEEPSEEK_FLASH,
	DEFAULT_OPENAI_STT_MODEL,
	DEFAULT_OPENAI_TTS_MODEL,
	DEFAULT_OPENAI_VIDEO_MODEL,
	DOCUMENT_PLATFORMS,
	EMBEDDING_PLATFORMS,
	hasAnyAiKey,
	openRouterTransport,
	requiredProviderSettings,
	resolveAiPlatform,
	resolveBackgroundModel,
	resolveBackgroundProvider,
	resolveClassifierModel,
	resolveClassifierProvider,
	resolveDefaultChatProviderName,
	resolveDefaultImageProviderName,
	resolveDocumentModel,
	resolveDocumentProvider,
	resolveEmbeddingModel,
	resolveEmbeddingProvider,
	resolveVideoMaxSeconds,
	resolveVideoModel,
	resolveVideoProvider,
	resolveVisionModel,
	resolveVisionProvider,
	supportProviderHasKey,
	useChatVision,
	VIDEO_PLATFORMS,
} from "./ai/platform.ts";

type EnvMap = NodeJS.ProcessEnv;

export {
	CHAT_PROVIDERS,
	type ChatProviderName,
	resolveChatModel,
} from "./ai/catalog.ts";
// Array order defines automatic priority after any preferred platform.
export const TTS_PROVIDERS = [
	{
		name: "openai",
		label: "OpenAI",
		requiredEnv: ["OPENAI_API_KEY"],
		modelEnv: "OPENAI_TTS_MODEL",
		defaultModel: DEFAULT_OPENAI_TTS_MODEL,
		description: "Default voice replies when OPENAI_API_KEY is set.",
	},
	{
		name: "elevenlabs",
		label: "ElevenLabs",
		requiredEnv: ["ELEVENLABS_API_KEY"],
		description: "First dedicated voice provider after OpenAI.",
	},
	{
		name: "inworld",
		label: "Inworld",
		requiredEnv: ["INWORLD_API_KEY", "INWORLD_VOICE_ID"],
		description:
			"Auto-selected after ElevenLabs when both Inworld env vars are set.",
	},
	{
		name: "lemonfox",
		label: "LemonFox",
		requiredEnv: ["LEMON_FOX_API_KEY"],
		description:
			"Auto-selected after ElevenLabs/Inworld when LEMON_FOX_API_KEY is set.",
	},
	{
		name: "fal",
		label: "fal.ai",
		requiredEnv: ["FAL_API_KEY"],
		description: "Automatic fallback with a fal.ai key.",
	},
	{
		name: "cartesia",
		label: "Cartesia",
		requiredEnv: ["CARTESIA_API_KEY", "CARTESIA_VOICE_ID"],
		modelEnv: "CARTESIA_MODEL",
		defaultModel: "sonic-3.6",
		description: "Requires both a Cartesia API key and a voice ID.",
	},
] as const satisfies readonly ProviderOption<string>[];

export const STT_PROVIDERS = [
	{
		name: "openai",
		label: "OpenAI",
		requiredEnv: ["OPENAI_API_KEY"],
		modelEnv: "OPENAI_STT_MODEL",
		defaultModel: DEFAULT_OPENAI_STT_MODEL,
		description: "OpenAI transcription when OPENAI_API_KEY is set.",
	},
	{
		name: "gemini",
		label: "Gemini",
		requiredEnv: ["GOOGLE_API_KEY"],
		description: "Gemini transcription when GOOGLE_API_KEY is set.",
	},
	{
		name: "deepseek",
		label: "DeepSeek",
		requiredEnv: ["DEEPSEEK_API_KEY"],
		description: "Transcribes Ogg Opus and PCM WAV clips up to two minutes.",
	},
	{
		name: "fal",
		label: "fal.ai",
		requiredEnv: ["FAL_API_KEY"],
		description: "Transcription via fal.ai.",
	},
	{
		name: "lemonfox",
		label: "LemonFox",
		requiredEnv: ["LEMON_FOX_API_KEY"],
		description: "Automatic fallback when LEMON_FOX_API_KEY is set.",
	},
] as const satisfies readonly ProviderOption<string>[];

export { IMAGE_PROVIDERS } from "./ai/catalog.ts";
export const FAL_IMAGE_MODELS = [
	{
		name: "gpt-image-2",
		label: "GPT Image 2",
		textEndpoint: "openai/gpt-image-2",
		editEndpoint: "openai/gpt-image-2/edit",
	},
	{
		name: "nano-banana-2.1",
		label: "Nano Banana 2.1",
		textEndpoint: "google/nano-banana-2.1",
		editEndpoint: "google/nano-banana-2.1/edit",
	},
	{
		name: "nano-banana-pro",
		label: "Nano Banana Pro",
		textEndpoint: "fal-ai/nano-banana-pro",
		editEndpoint: "fal-ai/nano-banana-pro/edit",
	},
] as const;

export const FAL_IMAGE_QUALITIES = ["low", "medium", "high"] as const;

export type TtsProviderName = (typeof TTS_PROVIDERS)[number]["name"];
export type SttProviderName = (typeof STT_PROVIDERS)[number]["name"];
export type ImageProviderName = (typeof IMAGE_PROVIDERS)[number]["name"];
export type FalImageModelName = (typeof FAL_IMAGE_MODELS)[number]["name"];
export type FalImageQuality = (typeof FAL_IMAGE_QUALITIES)[number];

type ProviderEnv = EnvMap & {
	[K in keyof typeof PROVIDER_CHOICES]?: (typeof PROVIDER_CHOICES)[K][number];
} & {
	YOUTUBE_PROVIDER?: "gemini" | "openai";
	OPENROUTER_TRANSPORT?: OpenRouterTransport;
	FAL_IMAGE_MODEL?: string;
	FAL_IMAGE_QUALITY?: string;
};

export const CHAT_PROVIDER_NAMES = AI_PLATFORMS;
export const TTS_PROVIDER_NAMES = TTS_PROVIDERS.map(
	(provider) => provider.name,
);
export const STT_PROVIDER_NAMES = STT_PROVIDERS.map(
	(provider) => provider.name,
);
export const IMAGE_PROVIDER_NAMES = IMAGE_PROVIDERS.map(
	(provider) => provider.name,
);

export const OPENROUTER_TRANSPORTS = ["direct", "fal"] as const;
export type OpenRouterTransport = (typeof OPENROUTER_TRANSPORTS)[number];

const blankToUndefined = (value: unknown): unknown => {
	if (typeof value !== "string") return value;
	const trimmed = value.trim();
	return trimmed === "" ? undefined : trimmed;
};

const optionalString = z.preprocess(blankToUndefined, z.string().optional());
const optionalProviderString = (schema: z.ZodEnum) =>
	z.preprocess((value) => {
		const normalized = blankToUndefined(value);
		return typeof normalized === "string"
			? normalized.toLowerCase()
			: normalized;
	}, schema.optional());

// Shared by validation and the optional feature selectors in the setup wizard.
export const PROVIDER_CHOICES = {
	AI_PLATFORM: AI_PLATFORMS,
	CHAT_PROVIDER: AI_PLATFORMS,
	BACKGROUND_PROVIDER: AI_PLATFORMS,
	CLASSIFIER_PROVIDER: [...AI_PLATFORMS, "typesafe", "openai-decisions"],
	VISION_PROVIDER: AI_PLATFORMS,
	DOCUMENT_PROVIDER: DOCUMENT_PLATFORMS,
	VIDEO_PROVIDER: VIDEO_PLATFORMS,
	IMAGE_PROVIDER: IMAGE_PROVIDER_NAMES,
	EMBEDDING_PROVIDER: EMBEDDING_PLATFORMS,
	STT_PROVIDER: STT_PROVIDER_NAMES,
	TTS_PROVIDER: TTS_PROVIDER_NAMES,
} as const;
const ProviderEnvSchema = z.object({
	...Object.fromEntries(
		Object.entries(PROVIDER_CHOICES).map(([name, choices]) => [
			name,
			optionalProviderString(z.enum(choices)),
		]),
	),
	TYPESAFE_API_KEY: optionalString,
	TYPESAFE_MODEL: optionalString,
	YOUTUBE_PROVIDER: optionalProviderString(z.enum(["gemini", "openai"])),
	OPENROUTER_TRANSPORT: optionalProviderString(z.enum(["direct", "fal"])),
	FAL_IMAGE_MODEL: optionalString,
	FAL_IMAGE_QUALITY: optionalString,
	...Object.fromEntries(
		[
			...CHAT_PROVIDERS,
			...TTS_PROVIDERS,
			...STT_PROVIDERS,
			...IMAGE_PROVIDERS,
		].flatMap(({ requiredEnv }) =>
			requiredEnv.map((name) => [name, optionalString]),
		),
	),
});

// Vars read directly via process.env elsewhere in the codebase (not part of
// the provider schema) — included so case typos on them get flagged too.
const CORE_ENV_VARS = [
	"MEMORY_DIR",
	"MESSAGING_CHANNEL",
	"CONSOLE_USER_NAME",
	"WHATSAPP_PHONE_NUMBER_ID",
	"WHATSAPP_OWNER_USER_ID",
	"WHATSAPP_ACCESS_TOKEN",
	"WHATSAPP_VERIFY_TOKEN",
	"WHATSAPP_APP_SECRET",
	"WHATSAPP_PORT",
	"BOT_TOKEN",
	"OWNER_USER_ID",
	"ALLOWED_GROUP_ID",
	"BOT_TIMEZONE",
	"PROVIDER",
	"AI_PLATFORM",
	"GEMINI_MODEL",
	"GEMINI_VISION_MODEL",
	"GEMINI_DOCUMENT_MODEL",
	"GEMINI_STT_MODEL",
	"GEMINI_IMAGE_MODEL",
	"GEMINI_IMAGE_SIZE",
	"BACKGROUND_MODEL",
	"BACKGROUND_PROVIDER",
	"BACKGROUND_FALLBACK_TO_CHAT",
	"CLASSIFIER_MODEL",
	"CLASSIFIER_PROVIDER",
	"EMBEDDING_PROVIDER",
	"EMBEDDING_MODEL",
	"EMBEDDING_DIM",
	"AUTO_REEMBED",
	"VISION_PROVIDER",
	"VISION_MODEL",
	"VIDEO_MODEL",
	"VIDEO_PROVIDER",
	"VIDEO_MAX_DURATION_SECONDS",
	"DOCUMENT_MODEL",
	"DOCUMENT_PROVIDER",
	"YOUTUBE_PROVIDER",
	"OPENAI_MODEL",
	"OPENAI_VISION_MODEL",
	"OPENAI_DOCUMENT_MODEL",
	"OPENAI_STT_MODEL",
	"OPENAI_TTS_MODEL",
	"OPENAI_TTS_VOICE",
	"CARTESIA_LANGUAGE",
	"OPENAI_IMAGE_MODEL",
	"OPENAI_IMAGE_SIZE",
	"OPENAI_IMAGE_QUALITY",
	"OPENAI_REASONING_EFFORT",
	"OPENAI_BACKGROUND_REASONING_EFFORT",
	"OPENAI_CLASSIFIER_REASONING_EFFORT",
	"ELEVENLABS_MODEL",
	"INWORLD_MODEL",
	"OPENROUTER_MODEL",
	"OPENROUTER_HTTP_REFERER",
	"OPENROUTER_TITLE",
	"ELEVENLABS_VOICE_ID",
	"FAL_IMAGE_TIMEOUT_MS",
	"FAL_IMAGE_DOWNLOAD_TIMEOUT_MS",
	"SIMPLE_ASSISTANT_MODE",
	"ENABLE_CHARACTER_PREFERENCES",
	"ENABLE_FOLLOW_UPS",
	"ENABLE_CHECK_INS",
	"CHECK_INS_PER_WEEK",
	"ENABLE_CHAT_LOG",
	"CHAT_LOG_RETENTION_DAYS",
	"CHAT_LOG_DIR",
	"ENABLE_SLEEP_SCHEDULE",
	"ENABLE_GROUP_VOICE_CONTEXT",
	"ENABLE_GROUP_PERSONALITY",
	"GROUP_PASSIVE_VOICE_MAX_SECONDS",
	"GROUP_PASSIVE_VOICE_TRANSCRIPT_MAX_CHARS",
	"GROUP_SPONTANEOUS_COOLDOWN_MINUTES",
	"WEATHER_LATITUDE",
	"WEATHER_LONGITUDE",
	"WEATHER_CITY",
	"SHOW_TRANSCRIPTION",
	"LOG_LEVEL",
	"NODE_ENV",
	// Documented feature switches and integrations read directly by their modules.
	"AGENDA_STABLE_PREFIX",
	"ALLOW_GROUP_TASK_EDITS",
	"BRAVE_API_KEY",
	"BROWSERBASE_API_KEY",
	"BROWSER_PROVIDER",
	"ENABLE_ADAPTIVE_PERSONALITY",
	"ENABLE_BROWSER_READING",
	"ENABLE_COMMITMENTS",
	"ENABLE_GROUP_NEWS",
	"ENABLE_MEMORY_JANITOR",
	"ENABLE_NEWS_CONTEXT",
	"ENABLE_TUTOR_MODE",
	"ENABLE_WEATHER_LOOKUP",
	"ENABLE_WEB_READING",
	"ENABLE_WEB_SEARCH",
	"FAL_VOICE",
	"FULL_ACCESS_MODE",
	"GROUP_NEWS_LOCAL_QUERY",
	"LOCAL_BROWSER_CDP_URL",
	"NEWS_CONTEXT_QUERY",
	"ONGOING_EVENT_TIMEOUT_MINUTES",
	"OPENAI_LOOKUP_PROMPT_CACHE",
	"OPENAI_PROMPT_CACHE",
	"PASSIVE_PROMOTION_MIN_IMPORTANCE",
	"PLUGINS_DIR",
	"PROMOTION_METRICS",
	"PROMOTION_METRICS_RETENTION_MONTHS",
	"PROMOTION_MIN_IMPORTANCE",
	"WEATHER_COUNTRY",
	"WEB_QUOTA_DIR",
	"WEB_READ_DAILY_LIMIT",
	"WEB_SEARCH_DAILY_LIMIT",
] as const;

export function knownEnvVarNames(): Set<string> {
	const names = new Set<string>(CORE_ENV_VARS);
	for (const key of Object.keys(ProviderEnvSchema.shape)) {
		names.add(key);
	}
	const groups: readonly (readonly ProviderOption<string>[])[] = [
		CHAT_PROVIDERS,
		TTS_PROVIDERS,
		STT_PROVIDERS,
		IMAGE_PROVIDERS,
	];
	for (const group of groups) {
		for (const provider of group) {
			for (const required of provider.requiredEnv) {
				names.add(required);
			}
			if (provider.modelEnv) {
				names.add(provider.modelEnv);
			}
		}
	}
	return names;
}

/**
 * Flag .env keys that match a known variable except for letter case
 * (e.g. "FAL_model" vs "FAL_MODEL") — env var names are case-sensitive, so
 * such values are silently ignored and the misconfiguration is invisible.
 */
export function findEnvCaseMismatches(envKeys: Iterable<string>): string[] {
	const known = knownEnvVarNames();
	const byLower = new Map<string, string>();
	for (const name of known) {
		byLower.set(name.toLowerCase(), name);
	}
	const warnings: string[] = [];
	for (const key of envKeys) {
		if (known.has(key)) continue;
		const canonical = byLower.get(key.toLowerCase());
		if (canonical) {
			warnings.push(
				`.env has "${key}" but the bot reads "${canonical}" — env var names are case-sensitive, so this value is being ignored.`,
			);
		}
	}
	return warnings;
}

function parseProviderEnv(env: EnvMap): ProviderEnv {
	const result = safeParseProviderEnv(env);
	if (!result.success) {
		throw new Error(result.error.issues.map(formatZodIssue).join("\n"));
	}
	return result.data as ProviderEnv;
}

function safeParseProviderEnv(env: EnvMap) {
	return ProviderEnvSchema.safeParse(env);
}

function hasRequiredEnv(
	provider: ProviderOption<string>,
	env: ProviderEnv,
): boolean {
	return provider.requiredEnv.every((name) => !!env[name]);
}

function missingRequiredEnv(
	provider: ProviderOption<string>,
	env: ProviderEnv,
): string[] {
	return provider.requiredEnv.filter((name) => !env[name]);
}

function formatZodIssue(issue: z.core.$ZodIssue): string {
	const key = issue.path.join(".") || "environment";
	return `${key}: ${issue.message}`;
}

function getOption<Name extends string>(
	name: Name,
	options: readonly ProviderOption<Name>[],
): ProviderOption<Name> {
	const provider = options.find((option) => option.name === name);
	if (!provider) throw new Error(`Unknown provider metadata: ${name}`);
	return provider;
}

function isProviderName<Name extends string>(
	value: string,
	options: readonly ProviderOption<Name>[],
): value is Name {
	return options.some((provider) => provider.name === value);
}

export function isChatProviderName(value: string): value is ChatProviderName {
	return isProviderName(value, CHAT_PROVIDERS);
}

export function isTtsProviderName(value: string): value is TtsProviderName {
	return isProviderName(value, TTS_PROVIDERS);
}

export function isSttProviderName(value: string): value is SttProviderName {
	return isProviderName(value, STT_PROVIDERS);
}

export function isImageProviderName(value: string): value is ImageProviderName {
	return isProviderName(value, IMAGE_PROVIDERS);
}

export function resolveChatProviderName(
	env: EnvMap = process.env,
): ChatProviderName {
	return (
		parseProviderEnv(env).CHAT_PROVIDER ?? resolveDefaultChatProviderName(env)
	);
}

export function resolveImageProviderName(
	env: EnvMap = process.env,
): ImageProviderName | null {
	return (
		parseProviderEnv(env).IMAGE_PROVIDER ?? resolveDefaultImageProviderName(env)
	);
}

export function resolveOpenRouterTransport(
	env: EnvMap = process.env,
): OpenRouterTransport {
	return openRouterTransport(parseProviderEnv(env));
}

function normalizeFalImageModelName(value?: string): FalImageModelName | null {
	const normalized = value?.trim().toLowerCase();
	if (!normalized) return "nano-banana-pro";

	switch (normalized) {
		case "gpt-image-2":
		case "openai/gpt-image-2":
		case "openai/gpt-image-2/edit":
			return "gpt-image-2";
		case "nano-banana-pro":
		case "fal-ai/nano-banana-pro":
		case "fal-ai/nano-banana-pro/edit":
			return "nano-banana-pro";
		case "nano-banana-2.1":
		case "google/nano-banana-2.1":
		case "google/nano-banana-2.1/edit":
			return "nano-banana-2.1";
		default:
			return null;
	}
}

export function resolveFalImageModelName(
	env: EnvMap = process.env,
): FalImageModelName {
	const model = normalizeFalImageModelName(
		parseProviderEnv(env).FAL_IMAGE_MODEL,
	);
	if (!model) {
		throw new Error(
			"FAL_IMAGE_MODEL must be gpt-image-2, nano-banana-pro, or nano-banana-2.1.",
		);
	}
	return model;
}

function normalizeFalImageQuality(value?: string): FalImageQuality | null {
	const normalized = value?.trim().toLowerCase();
	if (!normalized) return "high";
	return FAL_IMAGE_QUALITIES.includes(normalized as FalImageQuality)
		? (normalized as FalImageQuality)
		: null;
}

export function resolveFalImageQuality(
	env: EnvMap = process.env,
): FalImageQuality {
	const quality = normalizeFalImageQuality(
		parseProviderEnv(env).FAL_IMAGE_QUALITY,
	);
	if (!quality) {
		throw new Error("FAL_IMAGE_QUALITY must be low, medium, or high.");
	}
	return quality;
}

export function resolveExplicitTtsProviderName(
	env: EnvMap = process.env,
): TtsProviderName | null {
	return parseProviderEnv(env).TTS_PROVIDER ?? null;
}

export function resolveTtsProviderName(
	env: EnvMap = process.env,
): TtsProviderName | null {
	const parsed = parseProviderEnv(env);
	const explicit = parsed.TTS_PROVIDER;
	if (explicit) return explicit;
	return (
		TTS_PROVIDERS.find((provider) => hasRequiredEnv(provider, parsed))?.name ??
		null
	);
}

export function resolveExplicitSttProviderName(
	env: EnvMap = process.env,
): SttProviderName | null {
	return parseProviderEnv(env).STT_PROVIDER ?? null;
}

export function resolveSttProviderOrder(
	env: EnvMap = process.env,
): SttProviderName[] {
	const parsed = parseProviderEnv(env);
	const explicit = parsed.STT_PROVIDER;
	if (explicit) return [explicit];

	const platform = resolveAiPlatform(parsed);
	return STT_PROVIDERS.filter((provider) => hasRequiredEnv(provider, parsed))
		.map((provider) => provider.name)
		.sort((a, b) => Number(b === platform) - Number(a === platform));
}

export function validateProviderConfiguration(env: EnvMap = process.env): {
	errors: string[];
	warnings: string[];
} {
	const errors: string[] = [];
	const warnings: string[] = [];
	const parsed = safeParseProviderEnv(env);

	if (!parsed.success) {
		return {
			errors: parsed.error.issues.map(formatZodIssue),
			warnings,
		};
	}

	const providerEnv = parsed.data as ProviderEnv;
	if (
		!hasAnyAiKey(providerEnv) &&
		!providerEnv.CHAT_PROVIDER &&
		!providerEnv.AI_PLATFORM
	) {
		return {
			errors: [
				`Set one chat credential: ${CHAT_PROVIDERS.map((provider) => provider.requiredEnv[0]).join(", ")}.`,
			],
			warnings,
		};
	}
	const chatProvider =
		providerEnv.CHAT_PROVIDER ?? resolveDefaultChatProviderName(providerEnv);
	const imageProvider =
		providerEnv.IMAGE_PROVIDER ?? resolveDefaultImageProviderName(providerEnv);
	const falImageModel = normalizeFalImageModelName(providerEnv.FAL_IMAGE_MODEL);
	const falImageQuality = normalizeFalImageQuality(
		providerEnv.FAL_IMAGE_QUALITY,
	);
	const ttsProvider = resolveTtsProviderName(providerEnv);
	const sttOrder = resolveSttProviderOrder(providerEnv);

	if (
		chatProvider === "deepseek" &&
		!isDeepSeekFlash(resolveChatModel("deepseek", env))
	)
		errors.push(
			"Set DEEPSEEK_MODEL=deepseek-flash or remove the model override.",
		);
	if (chatProvider) {
		const provider = getOption(chatProvider, CHAT_PROVIDERS);
		if (chatProvider === "openrouter") {
			const transport = resolveOpenRouterTransport(providerEnv);
			if (transport === "fal") {
				if (!providerEnv.FAL_API_KEY) {
					errors.push(
						"OpenRouter chat via fal.ai requires FAL_API_KEY when CHAT_PROVIDER=openrouter and OPENROUTER_TRANSPORT=fal.",
					);
				}
			} else if (!providerEnv.OPENROUTER_API_KEY) {
				errors.push(
					"OpenRouter chat requires OPENROUTER_API_KEY, or FAL_API_KEY with OPENROUTER_TRANSPORT=fal, when CHAT_PROVIDER=openrouter.",
				);
			}
		} else {
			const missing = missingRequiredEnv(provider, providerEnv);
			if (missing.length > 0) {
				errors.push(
					`${provider.label} chat requires ${missing.join(", ")} when CHAT_PROVIDER=${provider.name}.`,
				);
			}
		}
	}

	const platform = providerEnv.AI_PLATFORM;
	if (
		platform &&
		platform !== chatProvider &&
		!supportProviderHasKey(platform, providerEnv)
	)
		errors.push(
			`AI_PLATFORM=${platform} requires ${requiredProviderSettings(platform, providerEnv).join(" and ")}.`,
		);
	const duration = resolveVideoMaxSeconds(env);
	if (!Number.isSafeInteger(duration) || duration <= 0)
		errors.push("VIDEO_MAX_DURATION_SECONDS must be a positive integer.");
	const video = resolveVideoProvider(providerEnv);
	if (video === "none")
		warnings.push("Telegram video analysis is unavailable.");
	if (
		video === "openai" &&
		resolveVideoModel(env) !== DEFAULT_OPENAI_VIDEO_MODEL
	)
		errors.push(
			`OpenAI video analysis requires VIDEO_MODEL=${DEFAULT_OPENAI_VIDEO_MODEL} or no override.`,
		);
	if (
		video === "gemini" &&
		resolveVideoModel(env) === DEFAULT_OPENAI_VIDEO_MODEL
	)
		errors.push(
			"Use a Gemini video model or remove VIDEO_MODEL when VIDEO_PROVIDER=gemini.",
		);
	if (resolveDocumentProvider(providerEnv) === "none")
		warnings.push("PDF analysis is unavailable.");
	if (!imageProvider)
		warnings.push("Image generation and editing are disabled.");
	if (resolveEmbeddingProvider(providerEnv) === "none")
		warnings.push("Memory uses text and participants without vector search.");
	if (imageProvider) {
		const provider = getOption(imageProvider, IMAGE_PROVIDERS);
		const missing = missingRequiredEnv(provider, providerEnv);
		if (missing.length > 0) {
			errors.push(
				`${provider.label} images require ${missing.join(", ")} when IMAGE_PROVIDER=${provider.name}.`,
			);
		}
		if (imageProvider === "fal" && !falImageModel) {
			errors.push(
				"fal.ai images require FAL_IMAGE_MODEL to be gpt-image-2, nano-banana-pro, or nano-banana-2.1 when set.",
			);
		}
		if (
			imageProvider === "fal" &&
			falImageModel === "gpt-image-2" &&
			!falImageQuality
		) {
			errors.push(
				"fal.ai images require FAL_IMAGE_QUALITY to be low, medium, or high when set.",
			);
		}
	}

	if (ttsProvider) {
		const provider = getOption(ttsProvider, TTS_PROVIDERS);
		const missing = missingRequiredEnv(provider, providerEnv);
		if (missing.length > 0) {
			errors.push(
				`${provider.label} TTS requires ${missing.join(", ")} when TTS_PROVIDER=${provider.name}.`,
			);
		}
	} else {
		warnings.push(
			"No TTS provider configured; voice replies will be unavailable.",
		);
	}

	if (sttOrder.length > 0) {
		const firstUnavailable = sttOrder
			.map((name) => getOption(name, STT_PROVIDERS))
			.find((provider) => !hasRequiredEnv(provider, providerEnv));
		if (firstUnavailable) {
			errors.push(
				`${firstUnavailable.label} STT requires ${missingRequiredEnv(firstUnavailable, providerEnv).join(", ")} when STT_PROVIDER=${firstUnavailable.name}.`,
			);
		}
	} else {
		warnings.push("No STT provider configured; voice transcription will fail.");
	}

	if (providerEnv.INWORLD_API_KEY && !providerEnv.INWORLD_VOICE_ID) {
		warnings.push(
			"INWORLD_API_KEY is set without INWORLD_VOICE_ID, so Inworld TTS will not auto-select.",
		);
	}

	if (!hasAnyAiKey(providerEnv)) {
		errors.push(
			"Set a chat credential such as DEEPSEEK_API_KEY, OPENAI_API_KEY or GOOGLE_API_KEY.",
		);
	}

	const supportChecks: Array<{
		label: string;
		name: string;
		provider: ChatProviderName | undefined;
	}> = [
		{
			label: "Embeddings",
			name: "EMBEDDING_PROVIDER",
			provider: providerEnv.EMBEDDING_PROVIDER,
		},
		{
			label: "Vision",
			name: "VISION_PROVIDER",
			provider: providerEnv.VISION_PROVIDER,
		},
		{
			label: "Telegram videos",
			name: "VIDEO_PROVIDER",
			provider: providerEnv.VIDEO_PROVIDER,
		},
		{
			label: "Documents",
			name: "DOCUMENT_PROVIDER",
			provider: providerEnv.DOCUMENT_PROVIDER,
		},
		{
			label: "Background work",
			name: "BACKGROUND_PROVIDER",
			provider: providerEnv.BACKGROUND_PROVIDER,
		},
		{
			label: "Classifiers",
			name: "CLASSIFIER_PROVIDER",
			// Typed classifiers fall back to the legacy classifier if unavailable.
			provider:
				providerEnv.CLASSIFIER_PROVIDER === "typesafe" ||
				providerEnv.CLASSIFIER_PROVIDER === "openai-decisions"
					? undefined
					: providerEnv.CLASSIFIER_PROVIDER,
		},
	];
	for (const check of supportChecks) {
		if (!check.provider) continue;
		const required = requiredProviderSettings(check.provider, providerEnv).join(
			" and ",
		);
		if (!supportProviderHasKey(check.provider, providerEnv)) {
			errors.push(
				`${check.label} require ${required} when ${check.name}=${check.provider}.`,
			);
		}
	}

	if (
		providerEnv.CLASSIFIER_PROVIDER === "typesafe" &&
		!providerEnv.TYPESAFE_API_KEY
	)
		warnings.push(
			`TypeSafe requires TYPESAFE_API_KEY. Classifiers will use ${resolveClassifierProvider(providerEnv)}.`,
		);

	if (
		providerEnv.CLASSIFIER_PROVIDER === "openai-decisions" &&
		!providerEnv.OPENAI_API_KEY
	) {
		warnings.push(
			`OpenAI Decision API requires OPENAI_API_KEY. Classifiers will use ${resolveClassifierProvider(providerEnv)}.`,
		);
	}

	if (
		providerEnv.YOUTUBE_PROVIDER === "openai" ||
		!providerEnv.GOOGLE_API_KEY
	) {
		warnings.push(
			"YouTube video analysis is Gemini-only. Without GOOGLE_API_KEY, YouTube links will not be analyzed.",
		);
	}

	return { errors, warnings };
}

export function formatProviderConfigurationFailure(
	validation: { errors: string[] },
	env: EnvMap = process.env,
): string {
	const chatProvider =
		env.CHAT_PROVIDER?.trim() ||
		`${resolveDefaultChatProviderName(env)} (default)`;
	const lines = [
		"Startup blocked: provider configuration is invalid.",
		"",
		`Configured CHAT_PROVIDER: ${chatProvider}`,
		"",
		"Errors:",
		...validation.errors.map((error) => `- ${error}`),
		"",
		"How to fix:",
		"- Add the missing key(s) to .env or the systemd EnvironmentFile.",
		"- If CHAT_PROVIDER=openrouter and you want to use fal.ai, set OPENROUTER_TRANSPORT=fal and FAL_API_KEY.",
		"- If CHAT_PROVIDER=deepseek, set DEEPSEEK_API_KEY and optionally DEEPSEEK_MODEL=deepseek-flash.",
		"- Restart the service after editing env: sudo systemctl restart mgsbot.service",
		"- Full startup logs: sudo journalctl -u mgsbot.service -n 80 --no-pager",
	];

	return lines.join("\n");
}

/** Owner-facing text uses only catalog names, never raw configuration values. */
export function formatAutomaticProviderAlert(
	env: EnvMap = process.env,
): string | null {
	const parsed = parseProviderEnv(env);
	if (parsed.AI_PLATFORM) return null;
	const platform = resolveAiPlatform(parsed);
	if (!supportProviderHasKey(platform, parsed)) return null;
	const selected = getOption(platform, CHAT_PROVIDERS);
	// OpenRouter over fal is a transport choice, not a second independent key.
	const available = CHAT_PROVIDERS.filter(
		({ name }) =>
			supportProviderHasKey(name, parsed) &&
			(name !== "openrouter" || openRouterTransport(parsed) === "direct"),
	);
	const reason =
		available.length === 1
			? "Es el único proveedor de chat con la configuración completa."
			: `Es el primero en el orden de prioridad de los proveedores configurados (${available.map((p) => p.label).join(" → ")}).`;
	const chat = parsed.CHAT_PROVIDER;
	const choices = new Intl.ListFormat("es", { type: "disjunction" }).format(
		available.map(({ name }) => `AI_PLATFORM=${name}`),
	);
	const example =
		available.find((p) => p.name !== (chat ?? platform))?.name ?? platform;
	const lines = [
		`Como no definiste AI_PLATFORM, elegí automáticamente ${selected.label}. ${reason}`,
	];
	if (chat)
		lines.push(
			`El chat sigue usando ${getOption(chat, CHAT_PROVIDERS).label} por CHAT_PROVIDER=${chat}.`,
		);
	lines.push(
		"",
		`Para fijar la plataforma, guarda ${choices} en .env y reinicia el bot.`,
		`Para elegir solo el proveedor del chat, usa CHAT_PROVIDER=${example}.`,
	);
	if ((env.MESSAGING_CHANNEL || "telegram") === "telegram")
		lines.push(
			`Para cambiarlo hasta el próximo reinicio, envía /provider ${example} en este chat.`,
		);
	return lines.join("\n");
}

export function formatProviderStartupSummary(
	env: EnvMap = process.env,
): string[] {
	const chat = resolveChatProviderName(env);
	const chatModel = resolveChatModel(chat, env);
	const videoProvider = resolveVideoProvider(env);
	const documentProvider = resolveDocumentProvider(env);
	const visionModel = useChatVision({ name: chat, model: chatModel }, env)
		? chatModel
		: resolveVisionModel(env);
	const chatTransport =
		chat === "openrouter" ? ` (${resolveOpenRouterTransport(env)})` : "";
	const image = resolveImageProviderName(env);
	const tts = resolveTtsProviderName(env) ?? "none";
	const sttOrder = resolveSttProviderOrder(env);
	const stt = sttOrder.length > 0 ? sttOrder.join(" -> ") : "none";
	const falImageModel = image === "fal" ? resolveFalImageModelName(env) : null;
	const imageSummary =
		image === "fal" && falImageModel === "gpt-image-2"
			? `${image} (${falImageModel}, ${resolveFalImageQuality(env)})`
			: image === "fal"
				? `${image} (${falImageModel})`
				: (image ?? "none");

	return [
		`[startup] AI platform: ${resolveAiPlatform(env)}`,
		`[startup] Chat provider: ${chat}${chatTransport}`,
		`[startup] Chat model: ${chatModel}`,
		`[startup] Vision: ${resolveVisionProvider(env)} (${visionModel})`,
		`[startup] Telegram videos: ${videoProvider}${videoProvider === "none" ? "" : ` (${resolveVideoModel(env)}, ${resolveVideoMaxSeconds(env)}s max)`}`,
		`[startup] PDFs: ${documentProvider}${documentProvider === "none" ? "" : ` (${resolveDocumentModel(env)})`}`,
		`[startup] Embeddings: ${resolveEmbeddingProvider(env)}`,
		`[startup] Background: ${resolveBackgroundProvider(env)}`,
		`[startup] Background model: ${resolveBackgroundModel(env)}`,
		`[startup] Embedding model: ${resolveEmbeddingModel(env)}`,
		`[startup] Classifiers: ${resolveClassifierProvider(env)} (${resolveClassifierModel(env)})`,
		`[startup] STT provider order: ${stt}`,
		`[startup] TTS provider: ${tts}`,
		`[startup] Image provider: ${imageSummary}`,
	];
}

export function formatChatProviderOptions(): string {
	const rows = CHAT_PROVIDERS.map((provider) => {
		const model = provider.modelEnv
			? `${provider.modelEnv} (default: ${provider.defaultModel})`
			: "no model env";
		if (provider.name === "openrouter") {
			return `- ${provider.name}: OPENROUTER_API_KEY direct, or FAL_API_KEY with OPENROUTER_TRANSPORT=fal; ${model}`;
		}
		return `- ${provider.name}: ${provider.requiredEnv.join(" + ")}; ${model}`;
	});

	return rows.join("\n");
}

export function formatProviderCommandStatus(
	current: { provider: string; model: string },
	env: EnvMap = process.env,
): string {
	const tts = resolveTtsProviderName(env) ?? "none";
	const sttOrder = resolveSttProviderOrder(env);
	const stt = sttOrder.length > 0 ? sttOrder.join(" -> ") : "none";
	const image = resolveImageProviderName(env);
	const falImageModel = image === "fal" ? resolveFalImageModelName(env) : null;
	const imageSummary =
		image === "fal" && falImageModel === "gpt-image-2"
			? `${image} (${falImageModel}, ${resolveFalImageQuality(env)})`
			: image === "fal"
				? `${image} (${falImageModel})`
				: (image ?? "none");

	return [
		`Proveedor de chat: ${current.provider}`,
		`Modelo: ${current.model}`,
		"",
		"Proveedores de chat:",
		formatChatProviderOptions(),
		"",
		"Independientes de /provider:",
		`- STT: ${stt} (STT_PROVIDER)`,
		`- TTS: ${tts} (TTS_PROVIDER)`,
		`- Visión: ${resolveVisionProvider(env)} (VISION_PROVIDER)`,
		`- Videos: ${resolveVideoProvider(env)} (${resolveVideoModel(env)}, VIDEO_PROVIDER)`,
		`- PDF: ${resolveDocumentProvider(env)} (DOCUMENT_PROVIDER)`,
		`- Embeddings: ${resolveEmbeddingProvider(env)} (EMBEDDING_PROVIDER)`,
		`- Segundo plano: ${resolveBackgroundProvider(env)} (${resolveBackgroundModel(env)})`,
		`- Clasificadores: ${resolveClassifierProvider(env)} (${resolveClassifierModel(env)})`,
		`- Imágenes: ${imageSummary} (IMAGE_PROVIDER, GEMINI_IMAGE_MODEL, OPENAI_IMAGE_MODEL, FAL_IMAGE_MODEL, FAL_IMAGE_QUALITY)`,
		"",
		"/provider solo cambia el chat. Voz, transcripción e imágenes se combinan aparte por env vars.",
	].join("\n");
}

export function isDeepSeekFlash(model: string) {
	return [
		DEEPSEEK_FLASH,
		"deepseek-v4-flash",
		"deepseek-v4-flash-vision-exp",
	].includes(model);
}
